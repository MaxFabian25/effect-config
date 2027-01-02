/**
 * `effect-config ratchet`: finds the code that can fail, or that reads
 * something from outside itself, without being an Effect. It checks the files
 * of a change as they were and as they are, and fails when there is more of it,
 * or more `throw` statements alone.
 */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { Console, Effect, Result, Schema } from "effect";
import { branchBase } from "./checks.ts";
import {
  changedFiles,
  git,
  isPullRequest,
  listFiles,
  pullRequestBase,
} from "./ci.ts";
import type { Place as Project } from "./ci.ts";
import { bundledEffectTsgo } from "./effect-tsgo-env.ts";
import { gitEnvironment } from "./git-env.ts";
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
      Effect.gen(function* () {
        const command = yield* attempt("prepare Oxlint copies", () => {
          for (const [file, text] of [...files, ...OWN_FILES]) {
            const target = path.join(copies, file);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(
              target,
              text.replace(/(?<=\b(?:eslint|oxlint)-)disable/gu, "ignored"),
            );
          }
          return bundledEffectTsgo({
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
        });
        return yield* Effect.tryPromise({
          try: (signal) => {
            const { promise, resolve } = Promise.withResolvers<{
              readonly stdout: string;
              readonly stderr: string;
              readonly error: Error | undefined;
            }>();
            const proc = spawn(command.command, [...command.args], {
              cwd: command.cwd,
              env: command.env,
              signal,
              stdio: ["ignore", "pipe", "pipe"],
            });
            const outChunks: Array<Buffer> = [];
            const errChunks: Array<Buffer> = [];
            proc.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
            proc.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
            proc.once("error", (error) => {
              resolve({
                stdout: Buffer.concat(outChunks).toString("utf8"),
                stderr: Buffer.concat(errChunks).toString("utf8"),
                error,
              });
            });
            proc.once("close", () => {
              resolve({
                stdout: Buffer.concat(outChunks).toString("utf8"),
                stderr: Buffer.concat(errChunks).toString("utf8"),
                error: undefined,
              });
            });
            return promise;
          },
          catch: (cause) =>
            new RatchetError({
              message: `Cannot run Oxlint: ${ownText(cause)}`,
            }),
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
export const readNow = (root: string, files: ReadonlyArray<string>) =>
  attempt("read the changed files", (): Files => {
    const isFile = (file: string) =>
      fs.lstatSync(path.join(root, file), { throwIfNoEntry: false })?.isFile();
    return new Map(
      files
        .filter(isFile)
        .map((file) => [file, fs.readFileSync(path.join(root, file), "utf8")]),
    );
  });

const CAT_FILE_HEADER_RE = /^[0-9a-f]{40,} (\S+) (\d+)$/u;

/** Parses `git cat-file --batch` binary output in byte offsets so multi-byte UTF-8 stays intact. */
function parseCatFileBatch(
  files: ReadonlyArray<string>,
  output: Buffer,
): Map<string, string> {
  const result = new Map<string, string>();
  let offset = 0;
  for (const file of files) {
    if (offset >= output.length) break;
    const nl = output.indexOf(0x0a, offset);
    if (nl === -1) break;
    const header = output.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const match = CAT_FILE_HEADER_RE.exec(header);
    if (match === null) continue;
    const type = match[1];
    const size = Number(match[2]);
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      offset + size > output.length
    ) {
      break;
    }
    if (type === "blob") {
      result.set(file, output.subarray(offset, offset + size).toString("utf8"));
    }
    offset += size + 1;
  }
  return result;
}

/** The files as they were in the commit `base`. */
export const readBefore = (
  project: Project,
  base: string,
  files: ReadonlyArray<string>,
): Effect.Effect<Files> =>
  Effect.try({
    try: (): Files => {
      if (files.length === 0) return new Map();
      // `git cat-file --batch` splits each input line on whitespace, so paths with whitespace use `git show`.
      const batchable = files.filter((file) => !/\s/u.test(file));
      const fallback = files.filter((file) => /\s/u.test(file));
      const out = new Map<string, string>();
      let remaining: ReadonlyArray<string> = fallback;
      if (batchable.length > 0) {
        const ran = spawnSync("git", ["cat-file", "--batch"], {
          cwd: project.cwd,
          env: gitEnvironment(project.env),
          input: batchable.map((file) => `${base}:${file}\n`).join(""),
          maxBuffer: 256 * 1024 * 1024,
        });
        if (ran.status === 0 && Buffer.isBuffer(ran.stdout)) {
          for (const [file, text] of parseCatFileBatch(batchable, ran.stdout)) {
            out.set(file, text);
          }
        } else {
          remaining = files;
        }
      }
      for (const file of remaining) {
        const text = git(project, "show", `${base}:${file}`);
        if (Result.isSuccess(text)) out.set(file, text.success);
      }
      return out;
    },
    catch: () => new Map<string, string>(),
  }).pipe(Effect.orElseSucceed((): Files => new Map()));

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
    const listed = yield* orFail(listFiles(project), "Cannot list the files");
    const files = [...new Set(listed)].filter(counts);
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
  const beforeFiles = yield* readBefore(project, base, files);
  const nowFiles = yield* readNow(root, files);
  const [before, now] = yield* Effect.all(
    [lint(beforeFiles, settings, env), lint(nowFiles, settings, env)],
    { concurrency: 2 },
  );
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
