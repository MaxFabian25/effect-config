/**
 * `effect-config ratchet`: finds the code that can fail, or that reads
 * something from outside itself, without being an Effect. It checks the files
 * of a change as they were and as they are, and fails when there is more of it,
 * or more `throw` statements alone.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Effect, Result, Schema } from "effect";
import { branchBase } from "./checks.ts";
import { changedFiles, git, isPullRequest, pullRequestBase } from "./ci.ts";
import type { Place as Project } from "./ci.ts";
import { bundledEffectTsgo } from "./effect-tsgo-env.ts";
import { parseJsonc } from "./jsonc.ts";

export const RATCHET_FILE = ".effect-ratchet.json";

/** A conversion can need another place for a while, but never another `throw`. */
const THROW_RULE = "anti-slop(no-throw-outside-try)";

const CODE = /\.[cm]?[jt]sx?$/u;

/** Paths that never count: tests, and code that nobody writes here. */
const NEVER_COUNTED = [
  "**/*.d.ts",
  "**/*.{test,spec}.*",
  "**/{test,tests,__tests__,e2e}/**",
  "**/{dist,node_modules}/**",
];

/** A file with one place, which has to be in every report. */
const PROBE = "effect-ratchet/probe.ts";
/** An empty list of files to skip. Without it, Oxlint looks for one in the folders above. */
const NOTHING_SKIPPED = "effect-ratchet/skip";
const OWN_FILES = [
  [PROBE, "export async function probe() {}\n"],
  [NOTHING_SKIPPED, ""],
] as const;

export class RatchetError extends Schema.TaggedError<
  RatchetError,
  { readonly brand: unique symbol }
>()("RatchetError", { message: Schema.String }) {}

const Settings = Schema.Struct({
  /** Globs of code that belongs to somebody else, such as vendored files. */
  ignore: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Files that stay outside Effect, each with the reason. */
  exempt: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.String.check(Schema.isPattern(/\S/u))),
  ),
});
type Settings = typeof Settings.Type;

const decodeSettings = Schema.decodeUnknownResult(Settings, {
  onExcessProperty: "error",
});

// oxlint-disable-next-line anti-slop/require-excess-property-error -- Oxlint's report holds far more than these fields
const decodeReport = Schema.decodeUnknownResult(
  Schema.Struct({
    diagnostics: Schema.Array(
      Schema.Struct({
        // The rule, or TypeScript's number for a mistake that keeps the rules from running, or nothing.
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

/** A place outside Effect. */
interface Found {
  readonly file: string;
  readonly line: number;
  readonly message: string;
  readonly isThrow: boolean;
  /** The line itself, which tells an old place from a new one. */
  readonly text: string;
}

/** The text of each file, by its path from the top of the repository. */
type Files = ReadonlyMap<string, string>;

const ownText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

const attempt = <A>(what: string, run: () => A) =>
  Effect.try({
    try: run,
    catch: (cause) =>
      new RatchetError({ message: `Cannot ${what}: ${ownText(cause)}` }),
  });

const orFail = <A>(result: Result.Result<A, string>, what: string) =>
  Effect.fromResult(
    Result.mapError(
      result,
      (reason) => new RatchetError({ message: `${what}: ${reason}` }),
    ),
  );

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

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

/** Checks copies in which no comment can turn a rule off. */
const lint = Effect.fn("lint")(function* (
  files: Files,
  settings: Settings,
  env: Project["env"],
) {
  if (files.size === 0) return { found: [], unreadable: [] };
  const run = yield* Effect.acquireUseRelease(
    attempt("make a folder for copies", () =>
      fs.mkdtempSync(path.join(os.tmpdir(), "effect-ratchet-")),
    ),
    (copies) =>
      attempt("run Oxlint", () => {
        for (const [file, text] of [...files, ...OWN_FILES]) {
          const target = path.join(copies, file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(
            target,
            text.replace(/(?<=\b(?:eslint|oxlint)-)disable/gu, "ignored"),
          );
        }
        const command = bundledEffectTsgo({
          entryUrl: import.meta.url,
          args: [
            "oxlint",
            `--config=${path.join(packageRoot, "oxlint", "ratchet.json")}`,
            "--format=json",
            "--no-error-on-unmatched-pattern",
            // A temporary folder can lie in one that Git ignores.
            "--no-ignore=vcs",
            `--ignore-path=${NOTHING_SKIPPED}`,
            ...[...NEVER_COUNTED, ...(settings.ignore ?? [])].map(
              (glob) => `--ignore-pattern=${glob}`,
            ),
            ".",
          ],
          env,
          cwd: copies,
        });
        return spawnSync(command.command, command.args, {
          cwd: command.cwd,
          env: command.env,
          encoding: "utf8",
          maxBuffer: 1024 * 1024 * 1024,
        });
      }),
    (copies) =>
      Effect.sync(() => fs.rmSync(copies, { recursive: true, force: true })),
  );
  const report = yield* orFail(
    Result.mapError(
      readReport(run.stdout),
      (reason) =>
        run.error?.message ??
        (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || reason),
    ),
    "Oxlint gave no report",
  );
  const all = report.diagnostics
    .map(({ code, message, filename, labels }) => {
      const file = filename.replaceAll("\\", "/");
      const line = labels[0]?.span.line ?? 1;
      const text = files.get(file)?.split("\n")[line - 1]?.trim() ?? "";
      const isThrow = code === THROW_RULE;
      return { code, found: { file, line, message, isThrow, text } };
    })
    // Oxlint reports the files in another order each time.
    .sort(({ found: a }, { found: b }) =>
      a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1,
    );
  if (!all.some(({ found }) => found.file === PROBE)) {
    return yield* new RatchetError({
      message: `Oxlint skipped the file that shows whether it works. Look for a glob under \`ignore\` in ${RATCHET_FILE} that covers every file.`,
    });
  }
  const places = (isPlace: boolean): ReadonlyArray<Found> =>
    all
      .filter(
        ({ code, found }) =>
          found.file !== PROBE &&
          (code?.startsWith("anti-slop(") ?? false) === isPlace,
      )
      .map(({ found }) => found);
  return { found: places(true), unreadable: places(false) };
});

const readSettings = Effect.fn("readSettings")(function* (root: string) {
  const target = path.join(root, RATCHET_FILE);
  const text = yield* attempt(`read ${target}`, () =>
    fs.existsSync(target) ? fs.readFileSync(target, "utf8") : "{}",
  );
  const settings = yield* orFail(
    Result.flatMap(Result.mapError(parseJsonc(text), String), (value) =>
      Result.mapError(decodeSettings(value), String),
    ),
    `${target} isn't valid`,
  );
  const gone = yield* attempt("look for files", () =>
    Object.keys(settings.exempt ?? {}).filter(
      (file) => !fs.existsSync(path.join(root, file)),
    ),
  );
  if (gone.length > 0) {
    return yield* new RatchetError({
      message: `\`exempt\` in ${RATCHET_FILE} names ${gone.join(", ")}, which is gone. Remove or repair the path.`,
    });
  }
  return settings;
});

/** The files as they are now. */
const readNow = (root: string, files: ReadonlyArray<string>) =>
  attempt("read the changed files", (): Files => {
    const isFile = (file: string) =>
      fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile();
    return new Map(
      files
        .filter(isFile)
        .map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
    );
  });

/** The files as they were in the commit `base`. */
const readBefore = (
  project: Project,
  base: string,
  files: ReadonlyArray<string>,
) =>
  Effect.sync(
    (): Files =>
      new Map(
        files.flatMap((file) => {
          const text = git(project, "show", `${base}:${file}`);
          return Result.isSuccess(text) ? [[file, text.success]] : [];
        }),
      ),
  );

/** Pairs each place in `now` with one in `before` that has the same key. Returns the places without a partner. */
function unpaired(
  before: ReadonlyArray<Found>,
  now: ReadonlyArray<Found>,
  key: (place: Found) => string,
) {
  const left = new Map<string, Found[]>();
  for (const place of before) {
    left.set(key(place), [...(left.get(key(place)) ?? []), place]);
  }
  const added = now.filter(
    (place) => left.get(key(place))?.pop() === undefined,
  );
  return { before: [...left.values()].flat(), now: added };
}

/** The places in `now` that are new or changed, and didn't come from another file. */
function newPlaces(
  before: ReadonlyArray<Found>,
  now: ReadonlyArray<Found>,
): ReadonlyArray<Found> {
  const code = ({ message, text }: Found) => `${message}\n${text}`;
  const inFile = unpaired(
    before,
    now,
    (place) => `${place.file}\n${code(place)}`,
  );
  return unpaired(inFile.before, inFile.now, code).now;
}

/** Prints how many places each file has, the most first. */
const showAll = Effect.fn("showAll")(function* (found: ReadonlyArray<Found>) {
  const files = new Map<string, number>();
  for (const { file } of found) files.set(file, (files.get(file) ?? 0) + 1);
  yield* Console.log(
    [
      `${String(found.length)} place(s) in ${String(files.size)} file(s) are outside Effect.`,
      ...[...files]
        .sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
        .map(([file, times]) => `${String(times).padStart(6)} ${file}`),
    ].join("\n"),
  );
  return 0;
});

/** Compares the changed files with what they were, or counts in every file. Returns the exit status. */
export const runRatchet = Effect.fn("runRatchet")(function* (
  { cwd, env }: Project,
  { all }: { readonly all: boolean },
) {
  const root = (yield* orFail(
    git({ cwd, env }, "rev-parse", "--show-toplevel"),
    "This isn't a Git repository",
  )).trim();
  const project: Project = { cwd: root, env };
  const settings = yield* readSettings(root);
  const counts = (file: string): boolean =>
    CODE.test(file) && settings.exempt?.[file] === undefined;

  if (all) {
    const listed = yield* orFail(
      git(
        project,
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
      ),
      "Cannot list the files",
    );
    const files = [...new Set(listed.split("\0"))].filter(counts);
    const { found, unreadable } = yield* lint(
      yield* readNow(root, files),
      settings,
      env,
    );
    for (const { file, message } of unreadable) {
      yield* Console.error(`Oxlint can't read ${file}: ${message}`);
    }
    return yield* showAll(found);
  }

  const base = yield* orFail(
    isPullRequest(project) ? pullRequestBase(project) : branchBase(project),
    "There is no commit to compare with",
  );
  const changed = yield* orFail(
    changedFiles(project, base),
    "Cannot list the changed files",
  );
  const files = changed
    .map((file) => file.replaceAll("\\", "/"))
    .filter(counts);
  const before = yield* lint(
    yield* readBefore(project, base, files),
    settings,
    env,
  );
  const now = yield* lint(yield* readNow(root, files), settings, env);
  const broken = now.unreadable[0];
  if (broken !== undefined) {
    return yield* new RatchetError({
      message: `Oxlint couldn't check ${broken.file}: ${broken.message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE} when it isn't code of this repository.`,
    });
  }
  const was = before.found;
  const is = now.found;
  const throws = (places: ReadonlyArray<Found>) =>
    places.filter(({ isThrow }) => isThrow).length;
  const hasNewThrow = throws(is) > throws(was);
  const isPass = is.length <= was.length && !hasNewThrow;
  const added = newPlaces(was, is).map(
    ({ file, line, message }) => `  ${file}:${String(line)} ${message}`,
  );
  yield* Console.log(
    [
      `${isPass ? "PASS" : "FAIL"} effect-ratchet: ${String(is.length)} place(s) in the changed files are outside Effect, before ${String(was.length)} (${base.slice(0, 9)}).`,
      ...(hasNewThrow
        ? [
            `\`throw\` statements: ${String(throws(is))}, before ${String(throws(was))}. This number can only fall, whatever else the change converts.`,
          ]
        : []),
      ...(added.length > 0
        ? ["These places are new or changed:", ...added]
        : []),
      ...(isPass
        ? []
        : [
            `Make the new code an Effect with a typed error. A file that can't use Effect belongs under \`exempt\` in ${RATCHET_FILE}, with the reason.`,
          ]),
    ].join("\n"),
  );
  return isPass ? 0 : 1;
});
