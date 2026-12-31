import * as path from "node:path";
import { Effect, Predicate, Result, Schema } from "effect";
import { effectCallKind } from "../oxlint/anti-slop/effect/shared/effect-callbacks.ts";
import { DoctorFileSystem } from "./fs.ts";
import type { DirEntry } from "./fs.ts";
import { parseJsonc } from "./jsonc.ts";
import { isRecord } from "./package-names.ts";
import {
  isIdent,
  isMemberName,
  isPunct,
  opensBracket,
  readTokens,
} from "./source-reader.ts";
import type { Token } from "./source-reader.ts";
import { getStringArray } from "./tsconfig.ts";

export type BoundaryCategory =
  | "raw-json-parse"
  | "raw-throw-native-error"
  | "manual-effect-run-in-test"
  | "data-tagged-error"
  | "strict-boundaries-preset";

export const BOUNDARY_CATEGORIES: ReadonlyArray<BoundaryCategory> = [
  "raw-json-parse",
  "raw-throw-native-error",
  "manual-effect-run-in-test",
  "data-tagged-error",
  "strict-boundaries-preset",
];

export class BoundaryAuditError extends Schema.TaggedError<
  BoundaryAuditError,
  { readonly brand: unique symbol }
>()("BoundaryAuditError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export interface BoundarySite {
  readonly category: BoundaryCategory;
  readonly file: string;
  readonly line: number;
  readonly location: string;
  readonly message: string;
}

export interface RepoBoundaryAudit {
  readonly path: string;
  readonly name: string;
  readonly filesScanned: number;
  readonly counts: Readonly<Record<BoundaryCategory, number>>;
  readonly totalFindings: number;
  readonly sites: ReadonlyArray<BoundarySite>;
}

export interface BoundaryAuditReport {
  readonly repos: ReadonlyArray<RepoBoundaryAudit>;
  readonly totalFindings: number;
  readonly exitCode: number;
}

export interface BoundaryAuditOptions {
  readonly strict?: boolean | undefined;
}

const SKIP_DIRS = new Set<string>([
  "node_modules",
  ".git",
  "dist",
  "target",
  "coverage",
  ".turbo",
  ".next",
  ".svelte-kit",
  ".venv",
  ".sync",
]);

const SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
const DECL_FILE_RE = /\.d\.[cm]?ts$/u;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]sx?)$/u;

const EFFECT_RUN_METHODS = new Set<string>(["runPromise", "runSync"]);
const NATIVE_ERROR_NAMES = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
]);
const TEST_HOOK_NAMES = new Set<string>([
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach",
]);
const VITEST_IMPORT_SOURCES = new Set<string>([
  "vitest",
  "vite-plus/test",
  "@effect/vitest",
]);
function toPosix(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isInsideSrc(relPosix: string): boolean {
  return relPosix.startsWith("src/") || relPosix.includes("/src/");
}

type FunctionRole = "effect-body-fn" | "effect-try-fn" | "plain-fn";

type DelimRole =
  | FunctionRole
  /** It changes nothing about who runs a function in it, such as `(a)` or an object. */
  | "other"
  /** Something else than an Effect gets the function, such as a call or a list. */
  | "keeps"
  | "effect-body-call"
  | "effect-try-call"
  | "effect-try-obj"
  | "pipe-call"
  | "test-call"
  | "hook-call";

interface DelimFrame {
  readonly open: "(" | "{" | "[";
  readonly role: DelimRole;
  /** An arrow function without braces, such as `(a) => b(a)`, up to the next comma. */
  arrow?: FunctionRole | undefined;
}

const nameOf = (tok: Token | undefined): string | undefined =>
  tok?.kind === "ident" ? tok.value : undefined;

/** Leads from each round or square bracket to the one that closes or opens it. */
type Partners = ReadonlyMap<number, number>;

function pairBrackets(tokens: ReadonlyArray<Token>): Partners {
  const partners = new Map<number, number>();
  const round: Array<number> = [];
  const square: Array<number> = [];
  for (const [at, tok] of tokens.entries()) {
    if (tok.kind !== "punct") continue;
    const open = isPunct(tok, "[") || isPunct(tok, "]") ? square : round;
    if (opensBracket(tok) || isPunct(tok, "[")) open.push(at);
    else if (isPunct(tok, ")") || isPunct(tok, "]")) {
      const from = open.pop();
      if (from === undefined) continue;
      partners.set(from, at);
      partners.set(at, from);
    }
  }
  return partners;
}

/** Where the `(` is that follows `<A, B>`, when the `<` at `openIdx` opens the types of a call. */
function parenAfterTypes(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
): number | undefined {
  let angles = 0;
  let brackets = 0;
  for (let k = openIdx; k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (opensBracket(tok) || isPunct(tok, "{") || isPunct(tok, "[")) {
      brackets += 1;
    } else if (isPunct(tok, ")") || isPunct(tok, "}") || isPunct(tok, "]")) {
      brackets -= 1;
      if (brackets < 0) return undefined;
    } else if (brackets > 0) {
      continue;
    } else if (isPunct(tok, ";")) {
      return undefined;
    } else if (isPunct(tok, "<")) {
      angles += 1;
    } else if (isPunct(tok, ">")) {
      angles -= 1;
      if (angles === 0) return isPunct(tokens[k + 1], "(") ? k + 1 : undefined;
    }
  }
  return undefined;
}

/** A bracket after one of these groups a value and calls nothing. */
const WORDS_BEFORE_VALUE: ReadonlySet<string> = new Set([
  "await",
  "case",
  "default",
  "else",
  "in",
  "instanceof",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

/** `typesOf` leads from the `(` of a call to the `<` of its types, as in `it.each<A>(…)`. */
function classifyCallBeforeParen(
  tokens: ReadonlyArray<Token>,
  parenIdx: number,
  partners: Partners,
  typesOf: ReadonlyMap<number, number>,
): DelimRole {
  // A value in a template or a tag
  if (!isPunct(tokens[parenIdx], "(")) return "keeps";

  const nameIdx = (typesOf.get(parenIdx) ?? parenIdx) - 1;
  const last = tokens[nameIdx];
  const name = nameOf(last);

  // Pattern 1: Effect.<method>(...), or another module of Effect
  const module = nameOf(tokens[nameIdx - 2]);
  if (
    name !== undefined &&
    module !== undefined &&
    isPunct(tokens[nameIdx - 1], ".") &&
    !isMemberName(tokens, nameIdx - 2)
  ) {
    const kind = effectCallKind(module, name);
    if (kind === "runs") return "effect-body-call";
    if (kind === "catches") return "effect-try-call";
  }

  // Pattern 2: Effect.fn("traceName")(...)
  if (isPunct(last, ")")) {
    const openIdx = partners.get(nameIdx);
    if (
      openIdx !== undefined &&
      classifyCallBeforeParen(tokens, openIdx, partners, typesOf) ===
        "effect-body-call"
    ) {
      return "effect-body-call";
    }
  }

  // Pattern 3: value.pipe(...) and pipe(value, ...)
  if (name === "pipe") return "pipe-call";

  // Pattern 4: test(...), it(...), test.only(...), test.each(...)(...), beforeAll(...)
  let cursor = nameIdx;
  while (cursor >= 0) {
    const t = tokens[cursor];
    if (isPunct(t, ")")) {
      const matched = partners.get(cursor);
      if (matched === undefined) break;
      cursor = (typesOf.get(matched) ?? matched) - 1;
      continue;
    }
    if (isIdent(t) && cursor >= 1 && isPunct(tokens[cursor - 1], ".")) {
      cursor -= 2;
      continue;
    }
    if (t !== undefined && t.kind === "ident") {
      if (TEST_HOOK_NAMES.has(t.value)) return "hook-call";
      if (t.value === "test" || t.value === "it") return "test-call";
    }
    break;
  }

  const isCalled =
    name === undefined
      ? last?.kind === "string" || isPunct(last, ")") || isPunct(last, "]")
      : isMemberName(tokens, nameIdx) || !WORDS_BEFORE_VALUE.has(name);
  return isCalled ? "keeps" : "other";
}

function hasVitestImport(tokens: ReadonlyArray<Token>): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isIdent(tok, "from") && !isPunct(tokens[i - 1], ".")) {
      const next = tokens[i + 1];
      if (next?.kind === "string" && VITEST_IMPORT_SOURCES.has(next.value)) {
        return true;
      }
    }
  }
  return false;
}

const RETURN_TYPE_OBJECT_PREFIX_PUNCT = new Set([
  ":",
  "|",
  "&",
  "=>",
  "?",
  ",",
]);

const RETURN_TYPE_OBJECT_PREFIX_IDENTS = new Set([
  "extends",
  "is",
  "asserts",
  "readonly",
  "keyof",
  "typeof",
  "infer",
]);

function skipBalanced(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
  [open, close]: readonly [string, string],
): number {
  let depth = 0;
  let j = openIdx;
  while (j < tokens.length) {
    if (isPunct(tokens[j], open)) depth += 1;
    else if (isPunct(tokens[j], close)) {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
    j += 1;
  }
  return j;
}

/**
 * Given the token index of `function` or the name of a short method,
 * return the token index of its body opening `{`, skipping parameter lists (including
 * inline object types and destructured defaults) and TypeScript return type annotations.
 */
function findFunctionBodyBraceIndex(
  tokens: ReadonlyArray<Token>,
  startIdx: number,
  partners: Partners,
): number | undefined {
  let j = startIdx + 1;
  if (isPunct(tokens[j], "*")) j += 1;
  if (isIdent(tokens[startIdx], "function") && tokens[j]?.kind === "ident") {
    j += 1;
  }

  // Optional generic parameter list `<T extends { ... }>`
  if (isPunct(tokens[j], "<")) j = skipBalanced(tokens, j, ["<", ">"]);

  if (!isPunct(tokens[j], "(")) return undefined;
  const closeIdx = partners.get(j);
  if (closeIdx === undefined) return undefined;
  j = closeIdx + 1;

  if (isPunct(tokens[j], "{")) return j;
  if (!isPunct(tokens[j], ":")) return undefined;

  // Walk return type annotation until the function body `{` at depth 0.
  j += 1;
  let depth = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (opensBracket(tok) || isPunct(tok, "[") || isPunct(tok, "<")) {
      depth += 1;
    } else if (isPunct(tok, ")") || isPunct(tok, "]") || isPunct(tok, ">")) {
      depth -= 1;
      if (depth < 0) return undefined;
    } else if (
      isPunct(tok, "}") ||
      (depth === 0 && (isPunct(tok, ";") || isPunct(tok, ",")))
    ) {
      // The type ends, and no body came: a method in an interface, or a value after `? … :`
      return undefined;
    } else if (isPunct(tok, "{")) {
      const prev = tokens[j - 1];
      const startsTypeLiteral =
        depth > 0 ||
        (prev?.kind === "punct" &&
          RETURN_TYPE_OBJECT_PREFIX_PUNCT.has(prev.value)) ||
        (prev?.kind === "ident" &&
          RETURN_TYPE_OBJECT_PREFIX_IDENTS.has(prev.value));
      if (!startsTypeLiteral) return j;
      j = skipBalanced(tokens, j, ["{", "}"]);
      continue;
    }
    j += 1;
  }
  return undefined;
}

/** Words that a bracket and a block can follow without a method. */
const NO_METHOD_NAMES: ReadonlySet<string> = new Set([
  "await",
  "catch",
  "for",
  "function",
  "if",
  "switch",
  "while",
  "with",
]);

const METHOD_MODIFIERS: ReadonlySet<string> = new Set([
  "async",
  "get",
  "override",
  "private",
  "protected",
  "public",
  "set",
  "static",
]);

/**
 * Where the body opens of a short method such as `plain() { … }`, whose name ends
 * at `nameIdx` right inside an object or a class.
 */
function findMethodBodyBraceIndex(
  tokens: ReadonlyArray<Token>,
  nameIdx: number,
  partners: Partners,
): number | undefined {
  const next = tokens[nameIdx + 1];
  if (!isPunct(next, "(") && !isPunct(next, "<")) return undefined;
  const last = tokens[nameIdx];
  const isCalculated = isPunct(last, "]");
  if (last === undefined || (last.kind === "punct" && !isCalculated)) {
    return undefined;
  }
  let before = (isCalculated ? (partners.get(nameIdx) ?? 0) : nameIdx) - 1;
  if (isPunct(tokens[before], "#")) before -= 1;
  else if (NO_METHOD_NAMES.has(nameOf(last) ?? "")) return undefined;
  if (isPunct(tokens[before], ".") || isIdent(tokens[before], "extends")) {
    return undefined;
  }
  const paramsIdx = isPunct(next, "(")
    ? nameIdx + 1
    : parenAfterTypes(tokens, nameIdx + 1);
  const closeIdx = partners.get(paramsIdx ?? -1);
  if (closeIdx === undefined) return undefined;
  if (isPunct(tokens[closeIdx + 1], "{")) return closeIdx + 1;
  if (!isPunct(tokens[closeIdx + 1], ":")) return undefined;
  // `b(c): d {` also stands in `a ? b(c) : d` with a block after it.
  while (
    isPunct(tokens[before], "*") ||
    METHOD_MODIFIERS.has(nameOf(tokens[before]) ?? "")
  ) {
    before -= 1;
  }
  const isFirst = ["{", "}", ",", ";"].some((mark) =>
    isPunct(tokens[before], mark),
  );
  return isFirst
    ? findFunctionBodyBraceIndex(tokens, nameIdx, partners)
    : undefined;
}

function scanFileBoundaries(
  relPosix: string,
  source: string,
): ReadonlyArray<BoundarySite> {
  const tokens = readTokens(source, relPosix);
  const sites: Array<BoundarySite> = [];
  const inSrc = isInsideSrc(relPosix);
  const inVitestTest = TEST_FILE_RE.test(relPosix) && hasVitestImport(tokens);

  const stack: Array<DelimFrame> = [];
  const fnBodyRoles = new Map<number, DelimRole>();
  const partners = pairBrackets(tokens);
  const typesOf = new Map<number, number>();
  let signatureSkipUntil = -1;
  let pendingTryKey: "try" | "catch" | undefined;

  const report = (at: number, category: BoundaryCategory, message: string) => {
    const line = source.slice(0, at).split("\n").length;
    const location = `${relPosix}:${String(line)}`;
    sites.push({ category, file: relPosix, line, location, message });
  };

  const isInsideAnyEffect = (): boolean =>
    stack
      .flatMap(({ role, arrow }) => [role, arrow])
      .some((role) => role === "effect-body-fn" || role === "effect-try-fn");

  const nearestFunctionRole = (): DelimRole | undefined =>
    stack.findLast(
      ({ role }) =>
        role === "effect-body-fn" ||
        role === "effect-try-fn" ||
        role === "plain-fn",
    )?.role;

  const isInsideTestCall = (): boolean =>
    stack.findLast(({ role }) => role === "hook-call" || role === "test-call")
      ?.role === "test-call";

  /** Who runs a function that starts here. `fateOf` answers the same for the lint rules. */
  const enclosingCallRole = (): FunctionRole => {
    for (const { role, arrow } of stack.toReversed()) {
      if (arrow !== undefined) return "plain-fn";
      if (role === "other") continue;
      if (role === "effect-body-call") return "effect-body-fn";
      if (role === "effect-try-call") return "effect-try-fn";
      if (role === "effect-try-obj" && pendingTryKey === "try") {
        return "effect-try-fn";
      }
      if (role === "effect-try-obj" && pendingTryKey === "catch") {
        return "effect-body-fn";
      }
      return "plain-fn";
    }
    return "plain-fn";
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;

    // Detect `try:` / `catch:` properties and shorthand `try() {}` / `catch() {}` methods
    // inside `Effect.try({ ... })` / `Effect.tryPromise({ ... })`.
    if (stack.at(-1)?.role === "effect-try-obj") {
      const keyName =
        (tok.kind === "ident" || tok.kind === "string") &&
        (tok.value === "try" || tok.value === "catch")
          ? tok.value
          : undefined;
      if (keyName !== undefined && isPunct(tokens[i + 1], ":")) {
        pendingTryKey = keyName;
      } else if (
        keyName !== undefined &&
        (isPunct(tokens[i + 1], "(") || isPunct(tokens[i + 1], "<"))
      ) {
        const bodyIdx = findFunctionBodyBraceIndex(tokens, i, partners);
        if (bodyIdx !== undefined) {
          fnBodyRoles.set(
            bodyIdx,
            keyName === "try" ? "effect-try-fn" : "effect-body-fn",
          );
          signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
        }
      } else if (isPunct(tok, ",")) {
        pendingTryKey = undefined;
      }
    }

    // Track function keywords and arrow functions so we distinguish direct Effect bodies
    // from nested non-Effect functions and Effect.try callbacks.
    if (isIdent(tok, "function") && i > signatureSkipUntil) {
      const role = enclosingCallRole();
      const bodyIdx = findFunctionBodyBraceIndex(tokens, i, partners);
      if (bodyIdx !== undefined) {
        fnBodyRoles.set(bodyIdx, role);
        signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
      }
      continue;
    }
    if (isPunct(tok, "=>") && i > signatureSkipUntil) {
      if (isPunct(tokens[i + 1], "{")) {
        fnBodyRoles.set(i + 1, enclosingCallRole());
      } else {
        const frame = stack.at(-1);
        if (frame !== undefined) frame.arrow = enclosingCallRole();
      }
      continue;
    }
    // This comes before the look for a method, which can have the name `[a]`.
    if (isPunct(tok, "]")) {
      const s = stack.findLastIndex(({ open }) => open === "[");
      if (s >= 0) stack.splice(s);
    }
    if (stack.at(-1)?.open === "{" && i > signatureSkipUntil) {
      const bodyIdx = findMethodBodyBraceIndex(tokens, i, partners);
      if (bodyIdx !== undefined) {
        fnBodyRoles.set(bodyIdx, enclosingCallRole());
        signatureSkipUntil = bodyIdx - 1;
      }
    }
    if (isPunct(tok, ",")) {
      const frame = stack.at(-1);
      if (frame !== undefined) frame.arrow = undefined;
      continue;
    }

    // The commas in `a<B, C>(…)` separate no arguments.
    if (isPunct(tok, "<") && tokens[i - 1]?.kind === "ident") {
      const parenIdx = parenAfterTypes(tokens, i);
      if (parenIdx !== undefined) {
        typesOf.set(parenIdx, i);
        i = parenIdx - 1;
      }
      continue;
    }

    if (opensBracket(tok)) {
      const callRole = classifyCallBeforeParen(tokens, i, partners, typesOf);
      stack.push({ open: "(", role: callRole });
      continue;
    }

    if (isPunct(tok, ")")) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]?.open === "(") {
          stack.splice(s);
          break;
        }
      }
      continue;
    }

    if (isPunct(tok, "[")) {
      stack.push({ open: "[", role: "keeps" });
      continue;
    }

    if (isPunct(tok, "{")) {
      let role: DelimRole = "other";
      const mappedRole = fnBodyRoles.get(i);
      if (mappedRole !== undefined) {
        role = mappedRole;
        fnBodyRoles.delete(i);
      } else if (stack.at(-1)?.role === "effect-try-call") {
        role = "effect-try-obj";
        pendingTryKey = undefined;
      }
      stack.push({ open: "{", role });
      continue;
    }

    if (isPunct(tok, "}")) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]?.open === "{") {
          stack.splice(s);
          break;
        }
      }
      if (stack.at(-1)?.role === "effect-try-obj") {
        pendingTryKey = undefined;
      }
      continue;
    }

    if (tok.kind !== "ident" || isMemberName(tokens, i)) continue;
    const next = tokens[i + 1];
    const member = isPunct(next, ".") ? nameOf(tokens[i + 2]) : undefined;

    // 1. raw-json-parse: JSON.parse(...) or JSON["parse"](...)
    if (tok.value === "JSON") {
      const key = tokens[i + 2];
      const parses =
        (member === "parse" && isPunct(tokens[i + 3], "(")) ||
        (isPunct(next, "[") &&
          key?.kind === "string" &&
          key.value === "parse" &&
          isPunct(tokens[i + 3], "]") &&
          isPunct(tokens[i + 4], "("));
      if (parses && (inSrc || isInsideAnyEffect())) {
        report(
          tok.at,
          "raw-json-parse",
          "Raw JSON.parse(...) in src/ or Effect callback; decode with Schema.fromJsonString instead.",
        );
      }
      continue;
    }

    // 2. raw-throw-native-error: throw new <NativeError>(...) directly inside Effect body
    if (tok.value === "throw") {
      const thrown = isIdent(next, "new") ? nameOf(tokens[i + 2]) : undefined;
      if (
        thrown !== undefined &&
        NATIVE_ERROR_NAMES.has(thrown) &&
        nearestFunctionRole() === "effect-body-fn"
      ) {
        report(
          tok.at,
          "raw-throw-native-error",
          `Raw \`throw new ${thrown}(...)\` inside an Effect body creates an untyped Defect; yield a Schema.TaggedError instead.`,
        );
      }
      continue;
    }

    // 3. manual-effect-run-in-test: Effect.runPromise(...), Effect.runSync(...) or value.pipe(Effect.runPromise) inside test/it in Vitest test files
    if (tok.value === "Effect") {
      const after = tokens[i + 3];
      const isPiped =
        stack.at(-1)?.role === "pipe-call" &&
        (isPunct(tokens[i - 1], "(") || isPunct(tokens[i - 1], ",")) &&
        (isPunct(after, ")") || isPunct(after, ","));
      if (
        inVitestTest &&
        member !== undefined &&
        EFFECT_RUN_METHODS.has(member) &&
        (isPunct(after, "(") || isPiped) &&
        isInsideTestCall()
      ) {
        report(
          tok.at,
          "manual-effect-run-in-test",
          `Manual \`Effect.${member}\` inside a test callback; use \`it.effect\` or \`it.live\` from \`@effect/vitest\`.`,
        );
      }
      continue;
    }

    // 4. data-tagged-error: Data.TaggedError(...)
    if (tok.value === "Data" && member === "TaggedError") {
      const after = tokens[i + 3];
      let hasCall = isPunct(after, "(");
      if (!hasCall && isPunct(after, "<")) {
        // Generic form: Data.TaggedError("Tag")<{ ... }> or Data.TaggedError<T>("Tag")
        hasCall = isPunct(tokens[skipBalanced(tokens, i + 3, ["<", ">"])], "(");
      }
      if (hasCall) {
        report(
          tok.at,
          "data-tagged-error",
          "Uses `Data.TaggedError`; prefer `Schema.TaggedError` for serializable, schema-backed typed errors.",
        );
      }
    }
  }

  return sites;
}

const walkSourceFiles = Effect.fn("walkBoundarySourceFiles")(function* (
  repoDir: string,
  currentDir: string,
): Effect.fn.Return<ReadonlyArray<string>, never, DoctorFileSystem> {
  const fsSvc = yield* DoctorFileSystem;
  const entries = yield* fsSvc
    .readDirEntries(currentDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<DirEntry> => []));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const files: Array<string> = [];
  // A nested `.git` marks another checkout, such as a worktree or a submodule.
  if (currentDir !== repoDir && entries.some((e) => e.name === ".git")) {
    return files;
  }

  for (const entry of sorted) {
    if (entry.isSymbolicLink) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const nested = yield* walkSourceFiles(repoDir, full);
      files.push(...nested);
    } else if (
      SOURCE_FILE_RE.test(entry.name) &&
      !DECL_FILE_RE.test(entry.name)
    ) {
      files.push(full);
    }
  }
  return files;
});

function hasStrictBoundariesExtend(oxlintConfig: unknown): boolean {
  if (!isRecord(oxlintConfig)) return false;
  const ext = oxlintConfig["extends"];
  const entries = Predicate.isString(ext) ? [ext] : getStringArray(ext);
  return entries.some((entry) =>
    entry.replaceAll("\\", "/").endsWith("strict-boundaries.json"),
  );
}

const loadRepoName = Effect.fn("loadBoundaryRepoName")(function* (
  repoDir: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path.join(repoDir, "package.json");
  const textResult = yield* Effect.result(fsSvc.readText(pkgPath));
  if (Result.isSuccess(textResult)) {
    const parsed = parseJsonc(textResult.success);
    if (
      Result.isSuccess(parsed) &&
      isRecord(parsed.success) &&
      Predicate.isString(parsed.success["name"]) &&
      parsed.success["name"].length > 0
    ) {
      return parsed.success["name"];
    }
  }
  return path.basename(repoDir);
});

export const inspectRepoBoundaries = Effect.fn("inspectRepoBoundaries")(
  function* (repoPath: string) {
    const fsSvc = yield* DoctorFileSystem;
    const resolvedDir = fsSvc.resolve(repoPath);
    const repoName = yield* loadRepoName(resolvedDir);
    const sites: Array<BoundarySite> = [];

    if (!(yield* fsSvc.exists(resolvedDir))) {
      return yield* new BoundaryAuditError({
        path: resolvedDir,
        message: `Directory does not exist: ${resolvedDir}`,
      });
    }

    // 5. strict-boundaries-preset check in .oxlintrc.json
    const oxlintPath = path.join(resolvedDir, ".oxlintrc.json");
    const oxlintConfig = (yield* fsSvc.exists(oxlintPath))
      ? parseJsonc(
          yield* fsSvc
            .readText(oxlintPath)
            .pipe(Effect.orElseSucceed(() => "")),
        )
      : undefined;
    if (
      oxlintConfig === undefined ||
      Result.isFailure(oxlintConfig) ||
      !hasStrictBoundariesExtend(oxlintConfig.success)
    ) {
      sites.push({
        category: "strict-boundaries-preset",
        file: ".oxlintrc.json",
        line: 1,
        location: ".oxlintrc.json:1",
        message:
          oxlintConfig === undefined
            ? "Missing `.oxlintrc.json` extending `effect-config/oxlint/strict-boundaries.json`."
            : "`.oxlintrc.json` does not extend `oxlint/strict-boundaries.json`.",
      });
    }

    const sourceFiles = yield* walkSourceFiles(resolvedDir, resolvedDir);
    let filesScanned = 0;
    for (const fullPath of sourceFiles) {
      const relPosix = toPosix(path.relative(resolvedDir, fullPath));
      // Skip vendored or plugin AST rule source files outside src/tests when named anti-slop
      if (relPosix.startsWith("oxlint/anti-slop/")) continue;
      const textResult = yield* Effect.result(fsSvc.readText(fullPath));
      if (Result.isFailure(textResult)) continue;
      filesScanned += 1;
      sites.push(...scanFileBoundaries(relPosix, textResult.success));
    }

    sites.sort(
      (a, b) =>
        a.category.localeCompare(b.category) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line,
    );

    const counts: Record<BoundaryCategory, number> = {
      "raw-json-parse": 0,
      "raw-throw-native-error": 0,
      "manual-effect-run-in-test": 0,
      "data-tagged-error": 0,
      "strict-boundaries-preset": 0,
    };
    for (const site of sites) {
      counts[site.category] += 1;
    }

    const audit: RepoBoundaryAudit = {
      path: resolvedDir,
      name: repoName,
      filesScanned,
      counts,
      totalFindings: sites.length,
      sites,
    };
    return audit;
  },
);

export const inspectBoundaryRepositories = Effect.fn(
  "inspectBoundaryRepositories",
)(function* (dirs: ReadonlyArray<string>, options: BoundaryAuditOptions = {}) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos: Array<RepoBoundaryAudit> = [];
  for (const dir of targets) {
    repos.push(yield* inspectRepoBoundaries(dir));
  }
  const totalFindings = repos.reduce((sum, r) => sum + r.totalFindings, 0);
  const strict = options.strict === true;
  const report: BoundaryAuditReport = {
    repos,
    totalFindings,
    exitCode: strict && totalFindings > 0 ? 1 : 0,
  };
  return report;
});

export function formatBoundaryAuditReport(report: BoundaryAuditReport): string {
  const lines: Array<string> = [];

  for (const repo of report.repos) {
    const status = repo.totalFindings > 0 ? "FAIL" : "OK  ";
    lines.push(
      `${status} ${repo.name} (${repo.path}) [${String(repo.filesScanned)} file(s), ${String(repo.totalFindings)} finding(s)]`,
    );
    const summaryParts = BOUNDARY_CATEGORIES.map(
      (cat) => `${cat}=${String(repo.counts[cat])}`,
    );
    lines.push(`  Counts: ${summaryParts.join(", ")}`);
    if (repo.sites.length === 0) {
      lines.push("  No boundary hygiene findings.");
    } else {
      for (const site of repo.sites) {
        lines.push(`  [${site.category}] ${site.location}: ${site.message}`);
      }
    }
    lines.push("");
  }

  lines.push(
    `Summary: ${String(report.repos.length)} repo(s), ${String(report.totalFindings)} boundary finding(s).`,
  );

  return lines.join("\n");
}
