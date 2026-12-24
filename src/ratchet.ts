/**
 * `effect-config ratchet`: counts the code that can fail, or that reads
 * something from outside itself, without being an Effect. The counts are saved
 * per file and rule, and from then on they may only fall.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Effect, Result, Schema } from "effect";
import ratchetRules from "../oxlint/ratchet.json" with { type: "json" };
import { branchBase } from "./checks.ts";
import { changedFiles, git, isPullRequest, pullRequestBase } from "./ci.ts";
import { bundledEffectTsgo } from "./effect-tsgo-env.ts";
import { parseJsonc } from "./jsonc.ts";

export const RATCHET_FILE = ".effect-ratchet.json";

/** Paths that never count: tests, and code that nobody writes here. */
const NEVER_COUNTED = [
  "**/*.d.ts",
  "**/*.{test,spec}.*",
  "**/{test,tests,__tests__,e2e}/**",
  "**/{dist,node_modules}/**",
];

export class RatchetError extends Schema.TaggedError<
  RatchetError,
  { readonly brand: unique symbol }
>()("RatchetError", { message: Schema.String }) {}

/** Reported for a comment that turns one of the rules off. */
const TURNED_OFF = "rule-turned-off";

const RULES: ReadonlySet<string> = new Set(
  Object.keys(ratchetRules.rules).map((name) => name.replace(/^.*\//u, "")),
);
/** `async-function` is `asyncFunction` in a comment for Effect's own tool. */
const DIAGNOSTICS: ReadonlySet<string> = new Set(
  [...RULES].map((name) => name.replaceAll("-", "")),
);

const Count = Schema.Int.check(Schema.isGreaterThan(0));
const Counts = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Count),
);

const RatchetFile = Schema.Struct({
  /** Globs of code that belongs to somebody else, such as vendored files. */
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Files that stay outside Effect, each with the reason. */
  exempt: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/\S/u))),
  ),
  /** File, rule, and how often the rule still reports there. */
  files: Counts,
});
export type RatchetFile = typeof RatchetFile.Type;
export type Counts = typeof Counts.Type;

const decodeRatchetFile = Schema.decodeUnknownResult(RatchetFile, {
  onExcessProperty: "error",
});

// oxlint-disable-next-line anti-slop/require-excess-property-error -- Oxlint's report holds far more than these fields
const decodeReport = Schema.decodeUnknownResult(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        // A file that Oxlint can't parse has a message without a code.
        code: Schema.optionalKey(Schema.String),
        message: Schema.String,
        filename: Schema.String,
        labels: Schema.Array(
          Schema.Struct({ span: Schema.Struct({ line: Schema.Int }) }),
        ),
      }),
    ),
  }),
  { onExcessProperty: "ignore" },
);

export interface Place {
  readonly file: string;
  readonly rule: string;
  readonly line: number;
  readonly message: string;
}

export interface Change {
  readonly file: string;
  readonly rule: string;
  readonly was: number;
  readonly now: number;
}

const ownText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/** `no-console` or `typescript/no-explicit-any`, without a reason stuck to it. */
const RULE_NAME = /^@?[a-z][\w-]*(?:\/[a-z][\w-]*)*$/iu;

const isRatchetRule = (word: string): boolean =>
  RULES.has(word.replace(/^.*\//u, ""));

const isOtherRule = (word: string): boolean =>
  RULE_NAME.test(word) && !word.includes("--") && !isRatchetRule(word);

/** The comments that hide code from the ratchet, each with its line. */
export function hidingComments(
  text: string,
): ReadonlyArray<{ readonly line: number; readonly comment: string }> {
  const lint =
    /(?:\/\/|\/\*)[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?![\w-])/gu;
  const linted = [...text.matchAll(lint)].flatMap(({ 0: start, index }) => {
    const end = text.indexOf(
      start.startsWith("//") ? "\n" : "*/",
      index + start.length,
    );
    const comment = text.slice(index, end === -1 ? undefined : end);
    const names = comment
      .slice(start.length)
      .split(/\s--+(?:\s|$)/u, 1)
      .join("")
      .trim();
    // A string such as "// oxlint-disable-line no-console\nconst a" goes on after the comment.
    const own = names.split(String.raw`\n`, 1).join("");
    // Without the name of a rule, the comment turns off every rule.
    const hides =
      names.split(/[\s,]+/u).some(isRatchetRule) ||
      !own.split(/[\s,]+/u).every(isOtherRule);
    return hides ? [{ index, comment }] : [];
  });
  const effect = /@effect-diagnostics(?:-next-line)?[ \t][^\n]*/gu;
  const diagnosed = [...text.matchAll(effect)].flatMap(
    ({ 0: comment, index }) =>
      [...comment.matchAll(/([\w*]+):(?:off|skip-file)\b/giu)].some(
        ([, name = ""]) => name === "*" || DIAGNOSTICS.has(name.toLowerCase()),
      )
        ? [{ index, comment }]
        : [],
  );
  return [...linted, ...diagnosed]
    .sort((a, b) => a.index - b.index)
    .map(({ index, comment }) => ({
      line: text.slice(0, index).split("\n").length,
      comment: comment.replace(/\s+/gu, " ").trim(),
    }));
}

/** `effecttsgo(async-function)` is `async-function`, and another tool's code is undefined. */
const ruleName = (code = ""): string | undefined =>
  /^(?:effecttsgo|anti-slop)\((.+)\)$/u.exec(code)?.[1];

export function count(places: ReadonlyArray<Place>): Counts {
  const files: Record<string, Record<string, number>> = {};
  const sorted = [...places].sort(
    (a, b) => compareText(a.file, b.file) || compareText(a.rule, b.rule),
  );
  for (const { file, rule } of sorted) {
    const rules = (files[file] ??= {});
    rules[rule] = (rules[rule] ?? 0) + 1;
  }
  return files;
}

// The same order on every computer, whatever its language.
const compareText = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

export function changes(was: Counts, now: Counts): ReadonlyArray<Change> {
  const files = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  return files.sort(compareText).flatMap((file) => {
    const before = was[file] ?? {};
    const after = now[file] ?? {};
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .sort(compareText)
      .map((rule) => ({
        file,
        rule,
        was: before[rule] ?? 0,
        now: after[rule] ?? 0,
      }))
      .filter((change) => change.was !== change.now);
  });
}

/** How often each rule reports in all files together. */
export function totals(counts: Counts): Readonly<Record<string, number>> {
  const sums: Record<string, number> = {};
  for (const rules of Object.values(counts)) {
    for (const [rule, times] of Object.entries(rules)) {
      sums[rule] = (sums[rule] ?? 0) + times;
    }
  }
  return Object.fromEntries(
    Object.entries(sums).sort(([a, x], [b, y]) => y - x || compareText(a, b)),
  );
}

const parseRatchetFile = (text: string): Result.Result<RatchetFile, string> =>
  Result.flatMap(Result.mapError(parseJsonc(text), String), (value) =>
    Result.mapError(decodeRatchetFile(value), String),
  );

const readRatchetFile = Effect.fn("readRatchetFile")(function* (
  target: string,
) {
  if (!(yield* Effect.sync(() => fs.existsSync(target)))) return undefined;
  const decoded = parseRatchetFile(yield* readText(target));
  if (Result.isFailure(decoded)) {
    return yield* new RatchetError({
      message: `${target} isn't valid: ${decoded.failure}`,
    });
  }
  return decoded.success;
});

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Runs the linter with only the ratchet's rules. */
const runOxlint = Effect.fn("runOxlint")(function* (
  dir: string,
  env: NodeJS.ProcessEnv,
  saved: RatchetFile,
  output: string,
) {
  return yield* Effect.try({
    try: () => {
      const {
        command,
        args,
        cwd,
        env: toolEnv,
      } = bundledEffectTsgo({
        entryUrl: import.meta.url,
        args: [
          "oxlint",
          "--type-aware",
          `--config=${path.join(packageRoot, "oxlint", "ratchet.json")}`,
          output,
          ...[...NEVER_COUNTED, ...(saved.ignore ?? [])].map(
            (glob) => `--ignore-pattern=${glob}`,
          ),
          ".",
        ],
        env,
        cwd: dir,
      });
      return spawnSync(command, args, {
        cwd,
        env: toolEnv,
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 1024,
      });
    },
    catch: (cause) =>
      new RatchetError({ message: `Cannot run Oxlint: ${ownText(cause)}` }),
  });
});

/** Reads Oxlint's report, which other text can precede, such as a note about an update. */
export const readReport = (stdout: string) =>
  Result.flatMap(
    Result.mapError(
      parseJsonc(
        stdout.slice(Math.max(0, stdout.search(/\{\s*"diagnostics"/u))),
      ),
      String,
    ),
    (value) => Result.mapError(decodeReport(value), String),
  );

const unix = (file: string): string => file.replaceAll("\\", "/");

const readText = Effect.fn("readText")(function* (target: string) {
  return yield* Effect.try({
    try: () => fs.readFileSync(target, "utf8"),
    catch: (cause) =>
      new RatchetError({ message: `Cannot read ${target}: ${ownText(cause)}` }),
  });
});

/** The files that the linter checks, without those in `exempt`. */
const findFiles = Effect.fn("findFiles")(function* (
  dir: string,
  env: NodeJS.ProcessEnv,
  saved: RatchetFile,
) {
  const run = yield* runOxlint(dir, env, saved, "--debug=files");
  const files = run.stdout
    .split(/\r?\n/u)
    .filter((file) => file !== "" && fs.existsSync(path.join(dir, file)))
    .map(unix);
  if (files.length === 0) {
    return yield* new RatchetError({
      message: `Oxlint found no files to check in ${dir}${run.status === 0 ? ". Does Git ignore the folder?" : `: ${run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000))}`}`,
    });
  }
  const exempt = new Set(Object.keys(saved.exempt ?? {}));
  const gone = [...exempt].filter((file) => !files.includes(file));
  if (gone.length > 0) {
    return yield* new RatchetError({
      message: `\`exempt\` in ${RATCHET_FILE} names ${gone.join(", ")}, which the ratchet doesn't check. Remove or repair the path.`,
    });
  }
  return files.filter((file) => !exempt.has(file));
});

/** Every place outside Effect, and every comment that hides one. */
const findPlaces = Effect.fn("findPlaces")(function* (
  dir: string,
  env: NodeJS.ProcessEnv,
  saved: RatchetFile,
) {
  const files = yield* findFiles(dir, env, saved);
  const places: Array<Place> = [];
  for (const file of files) {
    const text = yield* readText(path.join(dir, file));
    for (const { line, comment } of hidingComments(text)) {
      places.push({
        file,
        rule: TURNED_OFF,
        line,
        message: `\`${comment}\` hides code from the count. Remove it, or list the file with a reason under \`exempt\`.`,
      });
    }
  }
  const run = yield* runOxlint(dir, env, saved, "--format=json");
  const report = readReport(run.stdout);
  if (Result.isFailure(report)) {
    return yield* new RatchetError({
      message: `Oxlint gave no report: ${run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || report.failure)}`,
    });
  }
  for (const { code, message, filename, labels } of report.success
    .diagnostics) {
    const rule = ruleName(code);
    if (rule === undefined) {
      return yield* new RatchetError({
        message: `Oxlint couldn't check ${filename}: ${message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE} when it isn't code of this repository.`,
      });
    }
    const file = unix(filename);
    if (saved.exempt?.[file] !== undefined) continue;
    places.push({ file, rule, line: labels[0]?.span.line ?? 1, message });
  }
  return places;
});

/**
 * Tells whether the current change touches a file, or only its saved counts.
 * Without a base to compare with, every file counts as touched.
 */
const findTouched = (
  dir: string,
  env: NodeJS.ProcessEnv,
  saved: Counts,
): ((file: string) => boolean) => {
  const place = { cwd: dir, env };
  const touched = Result.gen(function* () {
    const base = yield* isPullRequest(place)
      ? pullRequestBase(place)
      : branchBase(place);
    const files = (yield* changedFiles(place, base)).map(unix);
    if (!files.includes(RATCHET_FILE)) return new Set(files);
    // A count that somebody raised by hand would let new code in.
    const before = Result.flatMap(
      git(place, "show", `${base}:./${RATCHET_FILE}`),
      parseRatchetFile,
    );
    const counts = Result.isSuccess(before) ? before.success.files : {};
    return new Set([
      ...files,
      ...changes(counts, saved).map(({ file }) => file),
    ]);
  });
  return Result.isFailure(touched)
    ? () => true
    : (file) => touched.success.has(file);
};

/** The folder above `dir` in the same repository that already has saved counts. */
const findParent = (dir: string): string | undefined => {
  let current = dir;
  while (!fs.existsSync(path.join(current, ".git"))) {
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
    if (fs.existsSync(path.join(current, RATCHET_FILE))) return current;
  }
  return undefined;
};

const describeChange = ({ file, rule, was, now }: Change): string =>
  `  ${file}: ${rule} ${String(was)} -> ${String(now)}`;

const sum = (counts: Counts): number =>
  Object.values(totals(counts)).reduce((a, b) => a + b, 0);

const describeState = (counts: Counts): string =>
  `${String(sum(counts))} place(s) in ${String(Object.keys(counts).length)} file(s) are outside Effect`;

export interface RatchetOptions {
  readonly dir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly write: boolean;
  readonly raise: boolean;
}

/** Compares a repository with its saved counts, or saves lower ones. Returns the exit status. */
export const runRatchet = Effect.fn("runRatchet")(function* (
  options: RatchetOptions,
) {
  const dir = path.resolve(options.dir);
  const target = path.join(dir, RATCHET_FILE);
  const saved = yield* readRatchetFile(target);
  if (saved === undefined) {
    const parent = yield* Effect.sync(() => findParent(dir));
    if (parent !== undefined || !options.write) {
      return yield* new RatchetError({
        message:
          parent === undefined
            ? `${target} is missing. Create it with \`effect-config ratchet --write\`.`
            : `The counts for this folder are in ${parent}. Run the command there.`,
      });
    }
  }
  const before: RatchetFile = saved ?? { files: {} };
  const places = yield* findPlaces(dir, options.env, before);
  const now = count(places);

  if (options.write) {
    const limit = totals(before.files);
    const risen = Object.entries(totals(now)).filter(
      ([rule, times]) => times > (limit[rule] ?? 0),
    );
    if (saved !== undefined && !options.raise && risen.length > 0) {
      yield* Console.log(
        [
          "FAIL effect-ratchet: these rules report more than before, so nothing was saved:",
          ...risen.map(
            ([rule, times]) =>
              `  ${rule} ${String(limit[rule] ?? 0)} -> ${String(times)}`,
          ),
          "Make the new code an Effect. Use `--raise` only when the rules themselves changed, such as after an update of effect-config.",
        ].join("\n"),
      );
      return 1;
    }
    yield* Effect.try({
      try: () => {
        fs.writeFileSync(
          target,
          `${JSON.stringify({ ...before, files: now }, null, 2)}\n`,
        );
      },
      catch: (cause) =>
        new RatchetError({
          message: `Cannot write ${target}: ${ownText(cause)}`,
        }),
    });
    yield* Console.log(
      `Saved ${RATCHET_FILE}: ${describeState(now)}${saved === undefined ? "" : `, before ${String(sum(before.files))}`}.`,
    );
    return 0;
  }

  const different = changes(before.files, now);
  if (different.length === 0) {
    yield* Console.log(`PASS effect-ratchet: ${describeState(now)}.`);
    return 0;
  }
  const touched = yield* Effect.sync(() =>
    findTouched(dir, options.env, before.files),
  );
  const rose = different.filter((change) => change.now > change.was);
  const fell = different.filter((change) => change.now < change.was);
  const own = fell.filter(({ file }) => touched(file));
  // Two pull requests can each lower a count in one file, and then neither saved the result.
  const others = fell.filter(({ file }) => !touched(file));
  const failed = rose.length > 0 || own.length > 0;
  const lines = [
    `${failed ? "FAIL" : "PASS"} effect-ratchet: ${describeState(now)}.`,
  ];
  if (rose.length > 0) {
    lines.push(
      "",
      `More than ${RATCHET_FILE} allows. Make the new code an Effect with a typed error:`,
      ...rose.flatMap((change) => [
        describeChange(change),
        ...places
          .filter(
            ({ file, rule }) => file === change.file && rule === change.rule,
          )
          .map(
            ({ file, line, message }) =>
              `    ${file}:${String(line)} ${message}`,
          ),
      ]),
    );
  }
  if (own.length > 0) {
    lines.push(
      "",
      "Fewer than before. Save the lower numbers with `effect-config ratchet --write`:",
      ...own.map(describeChange),
    );
  }
  if (others.length > 0) {
    lines.push(
      "",
      "Also fewer in files that this change doesn't touch. The next `effect-config ratchet --write` saves them:",
      ...others.map(describeChange),
    );
  }
  yield* Console.log(lines.join("\n"));
  return failed ? 1 : 0;
});
