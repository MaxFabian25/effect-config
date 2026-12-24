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

const Count = Schema.Int.check(Schema.isGreaterThan(0));
const Counts = Schema.Record(
  Schema.String,
  Schema.Record(Schema.String, Count),
);

const RatchetFile = Schema.Struct({
  /** Globs of code that belongs to somebody else, such as vendored files. */
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Files that stay outside Effect, each with the reason. */
  exempt: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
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

const readRatchetFile = Effect.fn("readRatchetFile")(function* (
  target: string,
) {
  if (!(yield* Effect.sync(() => fs.existsSync(target)))) return undefined;
  const text = yield* Effect.try({
    try: () => fs.readFileSync(target, "utf8"),
    catch: (cause) =>
      new RatchetError({ message: `Cannot read ${target}: ${ownText(cause)}` }),
  });
  const decoded = Result.flatMap(
    Result.mapError(parseJsonc(text), String),
    (value) => Result.mapError(decodeRatchetFile(value), String),
  );
  if (Result.isFailure(decoded)) {
    return yield* new RatchetError({
      message: `${target} isn't valid: ${decoded.failure}`,
    });
  }
  return decoded.success;
});

/** Runs the linter with only the ratchet's rules and returns each place that they report. */
const findPlaces = Effect.fn("findPlaces")(function* (
  dir: string,
  env: NodeJS.ProcessEnv,
  saved: RatchetFile,
) {
  const packageRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
  );
  const run = yield* Effect.try({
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
          "--format=json",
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
  // Text in front of the report, such as a note about an update, isn't part of it.
  const report = Result.flatMap(
    Result.mapError(
      parseJsonc(run.stdout.slice(Math.max(0, run.stdout.indexOf("{")))),
      String,
    ),
    (value) => Result.mapError(decodeReport(value), String),
  );
  if (Result.isFailure(report)) {
    return yield* new RatchetError({
      message: `Oxlint gave no report: ${run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || report.failure)}`,
    });
  }
  const places: Array<Place> = [];
  for (const { code, message, filename, labels } of report.success
    .diagnostics) {
    const rule = ruleName(code);
    if (rule === undefined) {
      return yield* new RatchetError({
        message: `Oxlint couldn't check ${filename}: ${message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE} when it isn't code of this repository.`,
      });
    }
    // Calculating with paths can't fail and reads nothing.
    if (rule === "node-builtin-import" && message.includes("`path` module")) {
      continue;
    }
    const file = filename.replaceAll("\\", "/");
    if (saved.exempt?.[file] !== undefined) continue;
    places.push({ file, rule, line: labels[0]?.span.line ?? 1, message });
  }
  return places;
});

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
  if (saved === undefined && !options.write) {
    return yield* new RatchetError({
      message: `${target} is missing. Create it with \`effect-config ratchet --write\`.`,
    });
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
  const rose = different.filter((change) => change.now > change.was);
  const fell = different.filter((change) => change.now < change.was);
  const lines = [`FAIL effect-ratchet: ${describeState(now)}.`];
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
  if (fell.length > 0) {
    lines.push(
      "",
      "Fewer than before. Save the lower numbers with `effect-config ratchet --write`:",
      ...fell.map(describeChange),
    );
  }
  yield* Console.log(lines.join("\n"));
  return 1;
});
