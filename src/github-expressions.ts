/**
 * Works out what a GitHub Actions expression can become, as far as the
 * repository's own files tell. An event, a secret or an output stays unknown,
 * so an expression can have several values.
 */
import { Array as Arr, Data, Equal, Option, Predicate, Schema } from "effect";
import { isRecord } from "./package-names.ts";

export type Value = Data.TaggedEnum<{
  Known: { readonly value: unknown };
  /** A repository variable. Its value stands in GitHub's settings. */
  Variable: { readonly name: string };
  Unknown: {};
}>;
export const Value = Data.taggedEnum<Value>();
export const isKnown = Value.$is("Known");

/** Values by lower-case name, because GitHub ignores case in names. */
export type Values = ReadonlyMap<string, ReadonlyArray<Value>>;

export interface Scope {
  /** Undefined where nothing is known about them. A missing name is null. */
  readonly inputs: Values | undefined;
  readonly matrix: Values | undefined;
  /** What the caller knows about the run. Any other name stays unknown. */
  readonly run?: Readonly<Record<"github" | "needs", Values>>;
}

export const known = (value: unknown): Value => Value.Known({ value });
export const UNKNOWN: Value = Value.Unknown();

/** More values than this count as unknown. */
const MAX_VALUES = 64;
const MAX_ROWS = 256;

const TOKEN_RE =
  /\s*(?:('(?:[^']|'')*')|(-?(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?))|([a-z_][\w-]*)|(\|\||&&|[=!<>]=|[<>!()[\],.*]))/iy;
const EXPRESSION_RE = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/gu;

const Json = Schema.fromJsonString(Schema.Unknown);
export const parseJson = Schema.decodeUnknownOption(Json, {
  onExcessProperty: "error",
});
const printJson = Schema.encodeUnknownOption(Json);

type Token =
  | { readonly kind: "literal"; readonly value: unknown }
  | { readonly kind: "name" | "sign"; readonly text: string };

const CONSTANTS: ReadonlyMap<string, unknown> = new Map<string, unknown>([
  ["true", true],
  ["false", false],
  ["null", null],
]);

function tokenize(source: string): ReadonlyArray<Token> | undefined {
  const text = source.trimEnd();
  const tokens: Array<Token> = [];
  let at = 0;
  while (at < text.length) {
    TOKEN_RE.lastIndex = at;
    const match = TOKEN_RE.exec(text);
    if (match === null) return undefined;
    at = TOKEN_RE.lastIndex;
    const [, string, number, name, sign] = match;
    if (string !== undefined) {
      const value = string.slice(1, -1).replaceAll("''", "'");
      tokens.push({ kind: "literal", value });
    } else if (number !== undefined) {
      tokens.push({ kind: "literal", value: Number(number) });
    } else if (name !== undefined) {
      tokens.push({ kind: "name", text: name.toLowerCase() });
    } else {
      tokens.push({ kind: "sign", text: sign ?? "" });
    }
  }
  return tokens;
}

/** Whether a value counts as true, or undefined where nobody can tell. */
function truth(value: Value): boolean | undefined {
  return isKnown(value) ? Boolean(value.value) : undefined;
}

function toNumber(value: unknown): number {
  if (value === null) return 0;
  if (Predicate.isString(value) || Predicate.isBoolean(value)) {
    return Number(value);
  }
  return Predicate.isNumber(value) ? value : Number.NaN;
}

/** GitHub ignores case in strings and compares different types as numbers. */
function areEqual(left: Value, right: Value): Value {
  if (!isKnown(left) || !isKnown(right)) return UNKNOWN;
  const [a, b] = [left.value, right.value];
  if (Predicate.isString(a) && Predicate.isString(b)) {
    return known(a.toLowerCase() === b.toLowerCase());
  }
  return known(toNumber(a) === toNumber(b));
}

function distinct(values: ReadonlyArray<Value>): ReadonlyArray<Value> {
  const kept = Arr.dedupe(values);
  return kept.length > MAX_VALUES ? [UNKNOWN] : kept;
}

const isValue = (item: unknown): item is Value =>
  isKnown(item) || Value.$is("Variable")(item) || Value.$is("Unknown")(item);
/** An item of a list or an object, which can itself be a value that nobody can tell. */
const asValue = (item: unknown): Value => (isValue(item) ? item : known(item));

/** The value below a known one. An undefined name could be any. */
function dig(value: Value, names: ReadonlyArray<string | undefined>): Value {
  let current = value;
  for (const name of names) {
    if (!isKnown(current) || name === undefined) return UNKNOWN;
    const parent = current.value;
    const entries = Predicate.isObjectOrArray(parent)
      ? Object.entries(parent)
      : [];
    const entry = entries.find(([key]) => key.toLowerCase() === name);
    current = asValue(entry?.[1] ?? null);
  }
  return current;
}

function lookUp(
  context: string,
  names: ReadonlyArray<string | undefined>,
  scope: Scope,
): ReadonlyArray<Value> {
  const [name, ...rest] = names;
  if (name === undefined) return [UNKNOWN];
  if (context === "vars") {
    return [Value.Variable({ name: name.toUpperCase() })];
  }
  // The caller asks about steps only once it knows that the runner is self-hosted.
  if (context === "runner" && name === "environment") {
    return [known("self-hosted")];
  }
  if (context === "github" || context === "needs") {
    const values = scope.run?.[context].get(name) ?? [UNKNOWN];
    return values.map((value) => dig(value, rest));
  }
  if (context !== "inputs" && context !== "matrix") return [UNKNOWN];
  const values = scope[context];
  if (values === undefined) return [UNKNOWN];
  return (values.get(name) ?? [known(null)]).map((value) => dig(value, rest));
}

/** GitHub's `format('{0}', …)`, with a `?` in place of what nobody can tell. */
function formatText(
  args: ReadonlyArray<ReadonlyArray<Value>>,
): ReadonlyArray<Value> {
  const [templates = [UNKNOWN], ...parts] = args;
  return templates.map((template) =>
    isKnown(template)
      ? known(
          toText(template.value).replaceAll(/\{(\d+)\}/gu, (_, index) => {
            const [part, ...others] = parts[Number(index)] ?? [];
            return part !== undefined && isKnown(part) && others.length === 0
              ? toText(part.value)
              : "?";
          }),
        )
      : template,
  );
}

const isText = Predicate.not(Predicate.isObjectOrArray);

/** GitHub's functions that ask about a text, or about the items of a list. */
function ask(name: string, left: Value, right: Value): Value {
  if (!isKnown(left) || !isKnown(right)) return UNKNOWN;
  if (name === "contains" && Array.isArray(left.value)) {
    const answers = left.value.map((item) => areEqual(asValue(item), right));
    if (answers.some((answer) => truth(answer) === true)) return known(true);
    return answers.every(isKnown) ? known(false) : UNKNOWN;
  }
  if (!isText(left.value) || !isText(right.value)) return known(false);
  const text = toText(left.value).toLowerCase();
  const part = toText(right.value).toLowerCase();
  if (name === "contains") return known(text.includes(part));
  return known(
    name === "startswith" ? text.startsWith(part) : text.endsWith(part),
  );
}

/** Every value that the source between `${{` and `}}` can have. */
export function evaluateExpression(
  source: string,
  scope: Scope,
): ReadonlyArray<Value> {
  const tokens = tokenize(source);
  if (tokens === undefined) return [UNKNOWN];
  let at = 0;
  let isBroken = false;

  const take = (sign: string): boolean => {
    const token = tokens[at];
    if (token?.kind !== "sign" || token.text !== sign) return false;
    at += 1;
    return true;
  };

  const expect = (sign: string): void => {
    if (!take(sign)) isBroken = true;
  };

  /** Reads `.name`, `['name']` and `.*` after a value. */
  const readNames = (): ReadonlyArray<string | undefined> => {
    const names: Array<string | undefined> = [];
    for (;;) {
      if (take(".")) {
        const token = tokens[at];
        at += 1;
        names.push(token?.kind === "name" ? token.text : undefined);
      } else if (take("[")) {
        const [index, ...others] = readOr();
        expect("]");
        names.push(
          index !== undefined && isKnown(index) && others.length === 0
            ? toText(index.value).toLowerCase()
            : undefined,
        );
      } else {
        return names;
      }
    }
  };

  const readCall = (name: string): ReadonlyArray<Value> => {
    const args: Array<ReadonlyArray<Value>> = [];
    if (!take(")")) {
      do args.push(readOr());
      while (take(","));
      expect(")");
    }
    if (name === "format") return formatText(args);
    const [first = [UNKNOWN], second = [UNKNOWN]] = args;
    if (/^(?:contains|startswith|endswith)$/u.test(name)) {
      return distinct(
        first.flatMap((left) => second.map((right) => ask(name, left, right))),
      );
    }
    if (name !== "fromjson") return [UNKNOWN];
    return first.map((value) =>
      isKnown(value)
        ? Option.match(parseJson(value.value), {
            onNone: () => UNKNOWN,
            onSome: known,
          })
        : value,
    );
  };

  const readPrimary = (): ReadonlyArray<Value> => {
    if (take("(")) {
      const values = readOr();
      expect(")");
      const names = readNames();
      return values.map((value) => dig(value, names));
    }
    const token = tokens[at];
    at += 1;
    if (token === undefined || token.kind === "sign") {
      isBroken = true;
      return [UNKNOWN];
    }
    if (token.kind === "literal") return [known(token.value)];
    if (take("(")) {
      const values = readCall(token.text);
      const names = readNames();
      return values.map((value) => dig(value, names));
    }
    if (CONSTANTS.has(token.text)) return [known(CONSTANTS.get(token.text))];
    return lookUp(token.text, readNames(), scope);
  };

  const readNot = (): ReadonlyArray<Value> => {
    if (!take("!")) return readPrimary();
    return readNot().map((value) => {
      const isTrue = truth(value);
      return isTrue === undefined ? UNKNOWN : known(!isTrue);
    });
  };

  const readComparison = (): ReadonlyArray<Value> => {
    let left = readNot();
    for (;;) {
      const isEqual = take("==");
      if (isEqual || take("!=")) {
        const right = readNot();
        left = distinct(
          left.flatMap((a) =>
            right.map((b) => {
              const equal = areEqual(a, b);
              return isKnown(equal)
                ? known((equal.value === true) === isEqual)
                : equal;
            }),
          ),
        );
      } else if (["<", ">", "<=", ">="].some(take)) {
        readNot();
        left = [UNKNOWN];
      } else {
        return left;
      }
    }
  };

  const readAnd = (): ReadonlyArray<Value> => {
    let left = readComparison();
    while (take("&&")) {
      const right = readComparison();
      left = distinct(
        left.flatMap((value) => {
          const isTrue = truth(value);
          if (isTrue === undefined) return [...right, known(false)];
          return isTrue ? right : [value];
        }),
      );
    }
    return left;
  };

  const readOr = (): ReadonlyArray<Value> => {
    let left = readAnd();
    while (take("||")) {
      const right = readAnd();
      left = distinct(
        left.flatMap((value) => {
          const isTrue = truth(value);
          if (isTrue === undefined) return [value, ...right];
          return isTrue ? [value] : right;
        }),
      );
    }
    return left;
  };

  const values = readOr();
  return isBroken || at < tokens.length ? [UNKNOWN] : values;
}

export function toText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (Predicate.isString(value)) return value;
  return Option.getOrElse(printJson(value), () => "");
}

interface Filled {
  /** Has a `?` in place of each part that nobody can tell. */
  readonly text: string;
  readonly gap: Value | undefined;
}

/** Every text that comes out when GitHub fills in the expressions. */
function fill(text: string, scope: Scope): ReadonlyArray<Filled> {
  let results: ReadonlyArray<Filled> = [{ text: "", gap: undefined }];
  let end = 0;
  for (const match of text.matchAll(EXPRESSION_RE)) {
    const before = text.slice(end, match.index);
    end = match.index + match[0].length;
    const values = evaluateExpression(match[1] ?? "", scope);
    const usable =
      results.length * values.length > MAX_VALUES ? [UNKNOWN] : values;
    results = results.flatMap((result) =>
      usable.map((value) => ({
        text: `${result.text}${before}${isKnown(value) ? toText(value.value) : "?"}`,
        gap: result.gap ?? (isKnown(value) ? undefined : value),
      })),
    );
  }
  const rest = text.slice(end);
  return results.map((result) => ({ ...result, text: result.text + rest }));
}

export function fillTexts(text: string, scope: Scope): ReadonlyArray<string> {
  return fill(text, scope).map((filled) => filled.text);
}

/** The source of an expression that is the whole text. */
function wholeExpression(text: string): string | undefined {
  const [match, ...others] = text.trim().matchAll(EXPRESSION_RE);
  return others.length === 0 && match?.[0] === text.trim()
    ? match[1]
    : undefined;
}

/** Every value of a setting in a workflow. Expressions inside a list or an object stay as they are. */
export function evaluate(setting: unknown, scope: Scope): ReadonlyArray<Value> {
  if (!Predicate.isString(setting)) return [asValue(setting)];
  const source = wholeExpression(setting);
  if (source !== undefined) return evaluateExpression(source, scope);
  return fill(setting, scope).map(({ text, gap }) => gap ?? known(text));
}

/** Like `evaluate`, with the expressions inside a list or an object worked out. */
function evaluateDeep(
  setting: unknown,
  scope: Scope,
  parents: ReadonlyArray<unknown> = [],
): ReadonlyArray<Value> {
  if (!Array.isArray(setting) && !isRecord(setting)) {
    return evaluate(setting, scope);
  }
  // An alias in YAML can stand inside its own anchor.
  if (parents.includes(setting)) return [UNKNOWN];
  let results: ReadonlyArray<ReadonlyArray<readonly [string, unknown]>> = [[]];
  for (const [key, item] of Object.entries(setting)) {
    const values = evaluateDeep(item, scope, [...parents, setting]);
    const usable =
      results.length * values.length > MAX_VALUES ? [UNKNOWN] : values;
    results = results.flatMap((entries) =>
      usable.map((value) => [
        ...entries,
        [key, isKnown(value) ? value.value : value] as const,
      ]),
    );
  }
  return results.map((entries) =>
    known(
      Array.isArray(setting)
        ? entries.map(([, item]) => item)
        : Object.fromEntries(entries),
    ),
  );
}

/** False only for an `if` that no run can meet. */
export function canRun(condition: unknown, scope: Scope): boolean {
  if (condition === undefined || condition === null) return true;
  const source = Predicate.isString(condition)
    ? (wholeExpression(condition) ?? condition)
    : undefined;
  // GitHub fills in the text first, and any text counts as true.
  if (source?.includes("${{") === true) return true;
  const values =
    source === undefined
      ? [known(condition)]
      : evaluateExpression(source, scope);
  return values.some((value) => truth(value) !== false);
}

function readRecords(
  setting: unknown,
  scope: Scope,
): ReadonlyArray<ReadonlyMap<string, ReadonlyArray<Value>>> {
  return evaluate(setting, scope).flatMap((value) =>
    isKnown(value) && Array.isArray(value.value)
      ? value.value
          .filter(isRecord)
          .map(
            (entry) =>
              new Map(
                Object.entries(entry).map(
                  ([key, item]) =>
                    [key.toLowerCase(), evaluateDeep(item, scope)] as const,
                ),
              ),
          )
      : [],
  );
}

/** The matrix of each job that a `strategy` starts, or undefined for one that nobody can tell. */
export function matrixRows(
  strategy: unknown,
  scope: Scope,
): ReadonlyArray<Values | undefined> {
  const setting = isRecord(strategy) ? strategy["matrix"] : undefined;
  if (setting === undefined || setting === null) return [new Map()];
  return evaluate(setting, scope).flatMap((matrix) => {
    if (!isKnown(matrix) || !isRecord(matrix.value)) return [undefined];
    const { include, exclude, ...axes } = matrix.value;

    let rows: ReadonlyArray<Values> = [new Map()];
    for (const [key, setting] of Object.entries(axes)) {
      const items = evaluate(setting, scope).flatMap(
        (value): ReadonlyArray<ReadonlyArray<Value>> =>
          isKnown(value) && Array.isArray(value.value)
            ? value.value.map((item: unknown) => evaluateDeep(item, scope))
            : [[UNKNOWN]],
      );
      const choices =
        rows.length * items.length > MAX_ROWS ? [items.flat()] : items;
      rows = rows.flatMap((row) =>
        choices.map((choice) => new Map([...row, [key.toLowerCase(), choice]])),
      );
    }

    const names = new Set(Object.keys(axes).map((key) => key.toLowerCase()));
    const excluded = readRecords(exclude, scope);
    const jobs: Array<{ readonly row: Values; all: Values }> =
      names.size === 0
        ? []
        : rows
            .filter(
              (row) =>
                !excluded.some((entry) =>
                  [...entry].every(([key, item]) =>
                    Equal.equals(row.get(key), item),
                  ),
                ),
            )
            .map((row) => ({ row, all: row }));
    for (const entry of readRecords(include, scope)) {
      let isAdded = false;
      for (const job of jobs) {
        if (job.row.size === 0) continue;
        const fits = [...entry].every(
          ([key, item]) =>
            !names.has(key) || Equal.equals(job.row.get(key), item),
        );
        if (!fits) continue;
        job.all = new Map([...job.all, ...entry]);
        isAdded = true;
      }
      if (!isAdded) jobs.push({ row: new Map(), all: entry });
    }
    // A list that only a run knows can add any job.
    const isOpen =
      include !== undefined &&
      evaluate(include, scope).some((value) => !isKnown(value));
    return [...jobs.map(({ all }) => all), ...(isOpen ? [undefined] : [])];
  });
}
