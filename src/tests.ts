/**
 * `effect-config tests`: runs the test files in `.effect-tests.json` that have
 * to run now. A pull request runs those that its change can affect, and every
 * other run all of them. Both leave out what has already passed on exactly this
 * content. A pull request also leaves out what an earlier push passed, when the
 * difference between the two can't affect it. Any doubt runs the test.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Console, Effect, Option, Result, Schema } from "effect";
import type { Scope } from "effect";
import type { ChecksOptions } from "./checks.ts";
import { findBase, Globs, matches } from "./checks.ts";
import {
  changedFiles,
  CiError,
  git,
  isPullRequest,
  listFiles,
  readShell,
  runShell,
} from "./ci.ts";
import type { Place } from "./ci.ts";
import { parseJsonc } from "./jsonc.ts";
import { readJunit } from "./junit.ts";

export const TESTS_FILE = ".effect-tests.json";

const TestsConfig = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  /** Every test file. */
  files: Globs,
  /** Gets the options for the report and the paths of the test files added at its end. */
  run: Schema.NonEmptyString,
  runner: Schema.optional(Schema.Literals(["bun", "vitest"])),
  /** Prints the names that the difference from $BASE_SHA can affect. */
  select: Schema.optional(Schema.NonEmptyString),
  /** Commands that run after the test files, such as the planted errors. `select` can name them too. */
  also: Schema.optional(
    Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
  ),
  /** Prints what the tests read outside the checkout, such as the commit of another repository. */
  inputs: Schema.optional(Schema.NonEmptyString),
});
type TestsConfig = typeof TestsConfig.Type;

const decodeConfig = Schema.decodeUnknownResult(TestsConfig, {
  onExcessProperty: "error",
});

/** `everything` holds the reason why each test has to run. */
const Selection = Schema.Union([
  Schema.Array(Schema.String),
  Schema.Struct({ everything: Schema.String }),
]);
type Selection = typeof Selection.Type;

const decodeSelection = Schema.decodeUnknownResult(Selection, {
  onExcessProperty: "error",
});

/** What ran and passed on one content. `base` is there for a pull request. */
const Passed = Schema.Struct({
  tree: Schema.String,
  base: Schema.optional(Schema.String),
  head: Schema.String,
  system: Schema.String,
  inputs: Schema.String,
  passed: Schema.Array(Schema.String),
});
type Passed = typeof Passed.Type;

const decodePassed = Schema.decodeUnknownResult(Passed, {
  onExcessProperty: "error",
});

/** Where the workflow puts the records of earlier runs, and where it picks up the one of this run. */
const EARLIER = "EFFECT_TESTS_EARLIER";
const RECORD = "EFFECT_TESTS_RECORD";

const REPORT: Readonly<
  Record<"bun" | "vitest", (file: string) => ReadonlyArray<string>>
> = {
  bun: (file) => ["--reporter=junit", `--reporter-outfile=${file}`],
  vitest: (file) => [
    "--reporter=default",
    "--reporter=junit",
    `--outputFile.junit=${file}`,
  ],
};

const failWith = (message: string) => new CiError({ message });

const readText = (file: string) =>
  Effect.try({
    try: () => fs.readFileSync(file, "utf8"),
    catch: (error) => failWith(String(error)),
  });
const encodePassed = Schema.encodeEffect(Schema.fromJsonString(Passed));

export const parseTests = (text: string): Result.Result<TestsConfig, string> =>
  Result.mapError(
    Result.flatMap(parseJsonc(text), (value) =>
      Result.mapError(decodeConfig(value), (error) => error.message),
    ),
    (message) => `${TESTS_FILE}: ${message}`,
  );

/** Every command that `effect-config tests` can start. */
export const listCommands = ({
  also,
  inputs = "",
  run,
  select = "",
}: TestsConfig): ReadonlyArray<string> => [
  run,
  select,
  inputs,
  ...Object.values(also ?? {}),
];

/** What the difference from `base` can affect. A selection that fails or names something unknown selects everything. */
function select(
  place: Place,
  command: string | undefined,
  base: string,
  known: ReadonlySet<string>,
): Selection {
  if (command === undefined) {
    return { everything: `${TESTS_FILE} has no "select"` };
  }
  const selection = Result.gen(function* () {
    const said = yield* readShell(
      { ...place, env: { ...place.env, BASE_SHA: base } },
      command,
    );
    return yield* Result.mapError(
      Result.flatMap(parseJsonc(said), decodeSelection),
      (error) => (typeof error === "string" ? error : error.message),
    );
  });
  if (Result.isFailure(selection)) {
    return { everything: `the selection failed: ${selection.failure}` };
  }
  const names = selection.success;
  if ("everything" in names) return names;
  const unknown = names.find((name) => !known.has(name));
  return unknown === undefined
    ? names
    : { everything: `the selection names ${unknown}, which is no test here` };
}

interface Content {
  readonly tree: string;
  readonly base: string | undefined;
  readonly head: string;
  readonly system: string;
  readonly inputs: string;
}

/** Names what the tests see, or says why it has no name. */
function nameContent(
  place: Place,
  config: TestsConfig,
): Result.Result<Content, string> {
  return Result.gen(function* () {
    const left = yield* git(place, "status", "--porcelain");
    if (left !== "") {
      return yield* Result.fail("the checkout holds changes without a commit");
    }
    const commit = (name: string) =>
      Result.map(git(place, "rev-parse", "--verify", name), (sha) =>
        sha.trim(),
      );
    const inputs =
      config.inputs === undefined
        ? ""
        : (yield* readShell(place, config.inputs)).trim();
    if (config.inputs !== undefined && inputs === "") {
      return yield* Result.fail(`"inputs" printed nothing`);
    }
    return {
      tree: yield* commit("HEAD^{tree}"),
      base: isPullRequest(place) ? yield* commit("HEAD^1^{commit}") : undefined,
      head: yield* commit(
        isPullRequest(place) ? "HEAD^2^{commit}" : "HEAD^{commit}",
      ),
      system: `${process.platform}-${process.arch}`,
      inputs,
    };
  });
}

/** The records of earlier runs, the newest first. One that can't be read counts as missing. */
const readEarlier = Effect.fnUntraced(function* (
  place: Place,
): Effect.fn.Return<ReadonlyArray<Passed>> {
  const folder = place.env[EARLIER] ?? "";
  if (folder === "") return [];
  const names = yield* Effect.try({
    try: () => fs.readdirSync(folder),
    catch: (error) => failWith(String(error)),
  }).pipe(Effect.orElseSucceed(() => []));
  const records = yield* Effect.forEach(
    names
      .filter((name) => name.endsWith(".json"))
      .sort((a, b) => a.localeCompare(b, "en", { numeric: true })),
    (name) =>
      readText(path.join(folder, name)).pipe(
        Effect.flatMap((text) =>
          Effect.fromResult(Result.flatMap(parseJsonc(text), decodePassed)),
        ),
        Effect.option,
      ),
    { concurrency: 1 },
  );
  return records.flatMap(Option.toArray);
});

/**
 * A commit with the content that a pull request's earlier run tested, for a
 * selection to compare with. Git merges the same two commits to the same tree.
 */
function rebuild(
  place: Place,
  { base, head, tree }: Passed,
): Result.Result<string, string> {
  return Result.gen(function* () {
    if (base === undefined) return yield* Result.fail("it has no base");
    const merged = yield* git(place, "merge-tree", "--write-tree", base, head);
    if (merged.trim() !== tree) {
      return yield* Result.fail("its content can't be made again");
    }
    const identity = ["user.name=tests", "user.email=tests@localhost"];
    return (yield* git(
      place,
      ...identity.flatMap((pair) => ["-c", pair]),
      "commit-tree",
      tree,
      "-m",
      "Content of an earlier run",
    )).trim();
  });
}

interface Plan {
  readonly run: ReadonlyArray<string>;
  /** Names that ran and passed on this very content. */
  readonly same: ReadonlySet<string>;
  /** Names that passed for an earlier push and that the change since can't affect. */
  readonly carried: ReadonlySet<string>;
}

const plan = Effect.fnUntraced(function* (
  place: Place,
  config: TestsConfig,
  wanted: ReadonlyArray<string>,
  known: ReadonlySet<string>,
  content: Result.Result<Content, string>,
): Effect.fn.Return<Plan> {
  const same = new Set<string>();
  const carried = new Set<string>();
  // Someone who starts a run by hand wants to see every test run.
  const reuses = ["pull_request", "push"].includes(
    place.env["GITHUB_EVENT_NAME"] ?? "",
  );
  if (reuses && Result.isSuccess(content)) {
    const { inputs, system, tree } = content.success;
    const earlier = (yield* readEarlier(place)).filter(
      (record) => record.system === system && record.inputs === inputs,
    );
    for (const record of earlier) {
      if (record.tree !== tree) continue;
      for (const name of record.passed) if (known.has(name)) same.add(name);
    }
    // The full run on main is what finds the tests that a selection misses, so it trusts no selection itself.
    if (isPullRequest(place)) {
      for (const record of earlier) {
        const open = new Set(
          wanted.filter((name) => !same.has(name) && !carried.has(name)),
        );
        if (record.tree === tree || !record.passed.some((n) => open.has(n))) {
          continue;
        }
        const commit = rebuild(place, record);
        if (Result.isFailure(commit)) continue;
        const since = select(place, config.select, commit.success, known);
        if ("everything" in since) continue;
        const affected = new Set(since);
        for (const name of record.passed) {
          if (open.has(name) && !affected.has(name)) carried.add(name);
        }
      }
    }
  }
  return {
    run: wanted.filter((name) => !same.has(name) && !carried.has(name)),
    same,
    carried,
  };
});

interface Ran {
  /** Files in which every test ran and passed. */
  readonly passed: ReadonlySet<string>;
  readonly failed: ReadonlyArray<string>;
  readonly exitCode: number;
}

/**
 * Runs these files once. When the report doesn't explain how the command
 * ended, the failure may come from any file, so all of them count as failed.
 */
const runFiles = Effect.fnUntraced(function* (
  place: Place,
  config: TestsConfig,
  files: ReadonlyArray<string>,
): Effect.fn.Return<Ran, CiError, Scope.Scope> {
  const folder = yield* Effect.acquireRelease(
    Effect.try({
      try: () => fs.mkdtempSync(path.join(os.tmpdir(), "effect-tests-")),
      catch: (error) => failWith(String(error)),
    }),
    (made) =>
      Effect.sync(() => fs.rmSync(made, { recursive: true, force: true })),
  );
  const report = path.join(folder, "report.xml");
  const exitCode = runShell(place, `${config.run} "$@"`, [
    ...REPORT[config.runner ?? "bun"](report),
    ...files.map((file) => `./${file}`),
  ]);
  const results = yield* readText(report).pipe(
    Effect.mapError(() => "the tests left no report"),
    Effect.flatMap((text) => Effect.fromResult(readJunit(text, place.cwd))),
    Effect.result,
  );
  const unexplained: Ran = {
    passed: new Set(),
    failed: files,
    exitCode: exitCode === 0 ? 1 : exitCode,
  };
  if (Result.isFailure(results)) {
    yield* Console.error(`::error::After the tests: ${results.failure}.`);
    return unexplained;
  }
  const { incomplete, passed } = results.success;
  const failed = files.filter((file) => !passed.has(file));
  if (exitCode === 0 && failed.length > 0) {
    yield* Console.error(
      `::error::The test command ended with 0, but its report shows no pass for ${failed.join(", ")}.`,
    );
    return unexplained;
  }
  // Vitest's report leaves out an error that no test caught.
  if (exitCode !== 0 && (failed.length === 0 || config.runner === "vitest")) {
    return unexplained;
  }
  return { passed: passed.difference(incomplete), failed, exitCode };
}, Effect.scoped);

/** Why the failed files get no second try, if they don't. */
function whyNoSecondTry(
  place: Place,
  base: Result.Result<string, string>,
  failed: ReadonlyArray<string>,
  before: Result.Result<string, string>,
): string | undefined {
  const after = git(place, "status", "--porcelain");
  if (Result.isFailure(before) || Result.isFailure(after)) {
    return "Git can't read the checkout";
  }
  if (before.success !== after.success) {
    return "the checkout now holds other files";
  }
  if (!isPullRequest(place)) return undefined;
  const changed = Result.flatMap(base, (commit) => changedFiles(place, commit));
  if (Result.isFailure(changed)) return "the pull request's files are unknown";
  const own = changed.success.find((file) => failed.includes(file));
  return own === undefined ? undefined : `this pull request changes ${own}`;
}

const appendSummary = Effect.fnUntraced(function* (place: Place, text: string) {
  const file = place.env["GITHUB_STEP_SUMMARY"] ?? "";
  if (file === "") return;
  yield* Effect.try({
    try: () => fs.appendFileSync(file, `${text}\n`),
    catch: (error) => failWith(String(error)),
  });
});

const listNames = Effect.fnUntraced(function* (
  title: string,
  names: Iterable<string>,
) {
  const all = [...names].sort();
  if (all.length === 0) return;
  yield* Console.log(`::group::${title} (${all.length})\n${all.join("\n")}`);
  yield* Console.log("::endgroup::");
});

export const runTests = Effect.fn("runTests")(function* (
  place: Place,
  options: ChecksOptions,
): Effect.fn.Return<number, CiError> {
  const config = yield* readText(path.join(place.cwd, TESTS_FILE)).pipe(
    Effect.flatMap((text) =>
      Effect.fromResult(Result.mapError(parseTests(text), failWith)),
    ),
  );
  const listed = yield* Effect.fromResult(
    Result.mapError(listFiles(place), failWith),
  );
  const files = listed
    .filter(matches(config.files))
    .filter((file) => fs.existsSync(path.join(place.cwd, file)))
    .sort();
  if (files.length === 0) {
    return yield* failWith(`${TESTS_FILE}: "files" matches no file`);
  }
  const also = Object.entries(config.also ?? {});
  const known = new Set([...files, ...also.map(([name]) => name)]);

  const base = findBase(place, options);
  const selection: Selection = Result.isSuccess(base)
    ? select(place, config.select, base.success, known)
    : { everything: base.failure };
  const chosen = "everything" in selection ? known : new Set(selection);
  const wanted = [...known].filter((name) => chosen.has(name));
  if ("everything" in selection) {
    yield* Console.log(`Every test is selected: ${selection.everything}.`);
  }
  const content = nameContent(place, config);
  if (Result.isFailure(content) && isPullRequest(place)) {
    yield* Console.log(`Every pass counts only here: ${content.failure}.`);
  }
  const { carried, run, same } = yield* plan(
    place,
    config,
    wanted,
    known,
    content,
  );
  yield* listNames(
    "Passed on exactly this content",
    wanted.filter((name) => same.has(name)),
  );
  yield* listNames(
    "Passed for an earlier push, and the change since can't affect them",
    carried,
  );
  yield* listNames("To run", run);
  yield* Console.log(
    `${run.length} of ${known.size} to run, ${wanted.length - run.length} passed before, ${known.size - wanted.length} not affected.`,
  );
  if (options.list) return 0;

  const passed = new Set(same);
  const keep = Effect.fnUntraced(function* () {
    const file = place.env[RECORD] ?? "";
    if (file === "" || Result.isFailure(content)) return;
    const record = yield* encodePassed({
      ...content.success,
      passed: [...passed].sort(),
    }).pipe(Effect.mapError((error) => failWith(error.message)));
    yield* Effect.try({
      try: () => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${record}\n`);
      },
      catch: (error) => failWith(String(error)),
    });
  });

  const now = run.filter((name) => files.includes(name));
  if (now.length > 0) {
    const before = git(place, "status", "--porcelain");
    const first = yield* runFiles(place, config, now);
    for (const file of first.passed) if (known.has(file)) passed.add(file);
    yield* keep();
    if (first.exitCode !== 0) {
      const again = first.failed;
      const reason = whyNoSecondTry(place, base, again, before);
      if (reason !== undefined) {
        yield* Console.log(`::notice::No second try, because ${reason}.`);
        return first.exitCode;
      }
      yield* Console.log(
        `::notice::${again.length} test file(s) failed and run once more: ${again.join(", ")}`,
      );
      const second = yield* runFiles(place, config, again);
      for (const file of second.passed) if (known.has(file)) passed.add(file);
      yield* keep();
      if (second.exitCode !== 0) return second.exitCode;
      const said = `failed, and passed on the second try: ${again.join(", ")}`;
      yield* Console.log(
        `::warning title=Unreliable test::These files ${said}. The log of the first try names the failure.`,
      );
      yield* appendSummary(place, `**Unreliable:** ${said}`);
    }
  }
  yield* keep();
  for (const [name, command] of also) {
    if (!run.includes(name)) continue;
    yield* Console.log(`\n${name}: ${command}`);
    const exitCode = runShell(place, command);
    if (exitCode !== 0) {
      yield* Console.error(`${name} failed.`);
      return exitCode;
    }
    passed.add(name);
    yield* keep();
  }
  return 0;
});
