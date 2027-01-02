/**
 * `effect-config tests`: runs the test files in `.effect-tests.json` that have
 * to run now. A pull request runs those that its change can affect, and every
 * other run all of them. Both leave out what has already passed on exactly this
 * content. A pull request also leaves out what an earlier push passed, when the
 * difference between the two can't affect it. A push to main does the same with
 * earlier commits of main when the workflow hands over their records. Any doubt
 * runs the test. For main, a merged pull request's own run counts as such a
 * record too.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gzipSync } from "node:zlib";
import { Clock, Console, Effect, Fiber, Option, Result, Schema } from "effect";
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
  runShellBeside,
  PAIR,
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
  /** Commands that run after the test files, such as a check of the built pages. `select` can name them too. */
  also: Schema.optional(
    Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
  ),
  /** So many commands of `also` run at the same time, and they start together with the test files. */
  alsoAtOnce: Schema.optional(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  ),
  /** With less memory than this, the commands of `alsoAtOnce` start after the test files. */
  alsoBesideFromGiB: Schema.optional(
    Schema.Finite.check(Schema.isGreaterThan(0)),
  ),
  /** Names of `also` that a push to main leaves to the daily run, unless they fail there. */
  daily: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  /**
   * Patterns for the names that a job of its own runs with `--part`. What no
   * part lists belongs to the part "rest".
   */
  parts: Schema.optional(Schema.Record(Schema.NonEmptyString, Globs)),
  /** Prints what the tests read outside the checkout, such as the commit of another repository. */
  inputs: Schema.optional(Schema.NonEmptyString),
  /**
   * `select` also names what a change of `inputs` can affect. Then $BASE_INPUTS
   * holds what `inputs` printed before, and else nothing. Without this key, such
   * a change runs everything.
   */
  selectInputs: Schema.optional(Schema.Boolean),
  /**
   * All runs on one system have the same tools, as on GitHub's own machines. So
   * a test that a pull request skipped would be skipped on main too, and its
   * file counts as passed.
   */
  sameMachines: Schema.optional(Schema.Boolean),
  /** Why tests in these files may be skipped, or why such a file may hold none. */
  skipped: Schema.optional(
    Schema.Array(
      Schema.Struct({
        files: Globs,
        /** The systems on which that holds. Without it, on all. */
        on: Schema.optional(
          Schema.NonEmptyArray(Schema.Literals(["darwin", "linux", "win32"])),
        ),
        why: Schema.NonEmptyString,
      }),
    ),
  ),
  /** What a skipped test does that `skipped` doesn't explain. It only warns when this key is missing. */
  unexplainedSkips: Schema.optional(Schema.Literals(["fail", "warn"])),
  /**
   * Prints a JSON list of the names whose pass on one processor, such as ARM,
   * also counts on another with the same operating system. When it fails, none does.
   */
  anyProcessor: Schema.optional(Schema.NonEmptyString),
});
type TestsConfig = typeof TestsConfig.Type;

const decodeConfig = Schema.decodeUnknownResult(TestsConfig, {
  onExcessProperty: "error",
});

/** What the computer has, or the limit of the container when that is less. */
const memoryInGiB = Effect.sync(() => {
  const all = os.totalmem();
  // Node says 0 or a huge number where nothing limits the process.
  const limit = process.constrainedMemory();
  return (limit > 0 ? Math.min(limit, all) : all) / 2 ** 30;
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

/** The newest commit of main that a name counts as passed on, and since when, in milliseconds. */
const Kept = Schema.Struct({
  head: Schema.String,
  at: Schema.Finite,
  /**
   * The newest commit of main on which it ran and passed. Only that answers a
   * failure: a pass that it reused on `head` can be older than the failure,
   * when a revert brings back the content.
   */
  ran: Schema.optional(Schema.String),
});

/** What ran and passed on one content. `base` is there for a pull request. */
const Passed = Schema.Struct({
  tree: Schema.String,
  base: Schema.optional(Schema.String),
  head: Schema.String,
  /** The commits of two pull requests that ran together. Only that run had the commit `head`, which joins them. */
  pair: Schema.optional(Schema.Array(Schema.String)),
  system: Schema.String,
  inputs: Schema.String,
  passed: Schema.Array(Schema.String),
  /** Outside a pull request: the names that passed here or earlier, and that no change since can affect. */
  kept: Schema.optional(Schema.Record(Schema.String, Kept)),
  /** Outside a pull request: the names that had to run here and have not passed. */
  failed: Schema.optional(Schema.Array(Schema.String)),
});
type Passed = typeof Passed.Type;

const decodePassed = Schema.decodeUnknownResult(Passed, {
  onExcessProperty: "error",
});

/** Where the workflow puts the records of earlier runs. */
const EARLIER = "EFFECT_TESTS_EARLIER";
/** The name under which this run writes its record into the log, where the workflow of a later run finds it. */
const RECORD = "EFFECT_TESTS_RECORD";
/** Its version and settings, which say what ran before the tests. */
const SETTINGS = "EFFECT_TESTS_SETTINGS";

/** A pass on main counts for a day, with some time for a daily run that starts late. */
const LONGEST = 30 * 60 * 60 * 1000;

const REPORT: Readonly<
  Record<
    "bun" | "vitest",
    (file: string, reporter: string) => ReadonlyArray<string>
  >
> = {
  bun: (file) => ["--reporter=junit", `--reporter-outfile=${file}`],
  vitest: (file, reporter) => [
    "--reporter=default",
    "--reporter=junit",
    `--outputFile.junit=${file}`,
    `--reporter=${reporter}`,
  ],
};

const NO_UNCAUGHT = "no-uncaught-error";
/**
 * A reporter for Vitest, whose JUnit report leaves out the errors that no test
 * caught. It leaves a file beside itself when the run ended without one.
 */
const REPORTER = `import { writeFileSync } from "node:fs";
export default class {
  onTestRunEnd(files, errors, reason) {
    if (errors.length === 0 && reason !== "interrupted")
      writeFileSync(new URL("${NO_UNCAUGHT}", import.meta.url), "");
  }
}
`;

const failWith = (message: string) => new CiError({ message });

const readText = (file: string) =>
  Effect.try({
    try: () => fs.readFileSync(file, "utf8"),
    catch: (error) => failWith(String(error)),
  });
const encodePassed = Schema.encodeEffect(Schema.fromJsonString(Passed));

export const parseTests = (text: string): Result.Result<TestsConfig, string> =>
  Result.mapError(
    Result.gen(function* () {
      const value = yield* parseJsonc(text);
      const config = yield* Result.mapError(
        decodeConfig(value),
        (error) => error.message,
      );
      const { also = {}, daily = [] } = config;
      const unknown = daily.find((name) => !Object.hasOwn(also, name));
      return unknown === undefined
        ? config
        : yield* Result.fail(`"daily" names ${unknown}, which "also" lacks`);
    }),
    (message) => `${TESTS_FILE}: ${message}`,
  );

/** Every command that `effect-config tests` can start. */
export const listCommands = ({
  also,
  anyProcessor = "",
  inputs = "",
  run,
  select = "",
}: TestsConfig): ReadonlyArray<string> => [
  run,
  select,
  inputs,
  anyProcessor,
  ...Object.values(also ?? {}),
];

/**
 * What the difference from `base` can affect, and from `baseInputs` unless it is
 * empty. A selection selects everything when it fails, names something unknown
 * or leaves out a test file that differs, because it can't be right then.
 */
function select(
  place: Place,
  command: string | undefined,
  base: string,
  known: ReadonlySet<string>,
  baseInputs = "",
): Selection {
  if (command === undefined) {
    return { everything: `${TESTS_FILE} has no "select"` };
  }
  const selection = Result.gen(function* () {
    const said = yield* readShell(
      {
        ...place,
        env: { ...place.env, BASE_SHA: base, BASE_INPUTS: baseInputs },
      },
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
  if (unknown !== undefined) {
    return {
      everything: `the selection names ${unknown}, which is no test here`,
    };
  }
  const changed = changedFiles(place, base);
  if (Result.isFailure(changed)) return { everything: changed.failure };
  const missed = changed.success.find(
    (file) => known.has(file) && !names.includes(file),
  );
  return missed === undefined
    ? names
    : { everything: `the selection leaves out ${missed}, which changed` };
}

/** The part that holds every name that no other part lists. */
const REST = "rest";

/**
 * The names of one part. Each name has to be in exactly one, because a test
 * that no job runs would go unnoticed, and so would a pattern for a file that
 * is gone.
 */
function namesOf(
  parts: Readonly<Record<string, ReadonlyArray<string>>>,
  part: string,
  known: ReadonlySet<string>,
): Result.Result<ReadonlySet<string>, string> {
  const fail = (message: string) => Result.fail(`${TESTS_FILE}: ${message}`);
  if (Object.hasOwn(parts, REST)) {
    return fail(`"parts" can't define "${REST}", which holds all other tests`);
  }
  const owners = new Map<string, string>();
  for (const [owner, globs] of Object.entries(parts)) {
    for (const glob of globs) {
      const found = [...known].filter(matches([glob]));
      if (found.length === 0) {
        return fail(`the part "${owner}" lists ${glob}, which matches no test`);
      }
      for (const name of found) {
        const other = owners.get(name) ?? owner;
        if (other !== owner) {
          return fail(`${name} is in the parts "${other}" and "${owner}"`);
        }
        owners.set(name, owner);
      }
    }
  }
  if (part !== REST && !Object.hasOwn(parts, part)) {
    return fail(`"parts" has no "${part}"`);
  }
  return Result.succeed(
    new Set([...known].filter((name) => (owners.get(name) ?? REST) === part)),
  );
}

interface Content {
  readonly tree: string;
  readonly base: string | undefined;
  readonly head: string;
  readonly pair?: ReadonlyArray<string>;
  readonly system: string;
  /** The workflow's settings in the first line, and what `inputs` printed after it. */
  readonly inputs: string;
}

/**
 * Whether a pass of the record can count for this content, if `select` says so.
 * One from before `inputs` existed can't, because nothing says what it read.
 */
const comparable =
  ({ selectInputs = false }: TestsConfig, { inputs, system }: Content) =>
  (record: Passed): boolean =>
    record.system === system &&
    (record.inputs === inputs ||
      (selectInputs &&
        !record.inputs.endsWith("\n") &&
        record.inputs.split("\n", 1)[0] === inputs.split("\n", 1)[0]));

const decodeNames = Schema.decodeUnknownResult(Schema.Array(Schema.String), {
  onExcessProperty: "error",
});

/**
 * Takes a record from the same operating system on another processor as one from
 * here, with the passes that `anyProcessor` names. Its failures all stay.
 */
function acrossProcessors(
  place: Place,
  { anyProcessor }: TestsConfig,
  { system }: Content,
): (record: Passed) => Passed {
  if (anyProcessor === undefined) return (record) => record;
  const platform = (name: string) => name.split("-", 1)[0];
  let names: ReadonlySet<string> | undefined;
  return (record) => {
    if (
      record.system === system ||
      platform(record.system) !== platform(system)
    ) {
      return record;
    }
    names ??= new Set(
      Result.getOrElse(
        Result.flatMap(
          Result.flatMap(readShell(place, anyProcessor), parseJsonc),
          decodeNames,
        ),
        () => [],
      ),
    );
    const counts = (name: string) => names?.has(name) === true;
    return {
      ...record,
      system,
      passed: record.passed.filter(counts),
      ...(record.kept && {
        kept: Object.fromEntries(
          Object.entries(record.kept).filter(([name]) => counts(name)),
        ),
      }),
    };
  };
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
    const pair = place.env[PAIR] ?? "";
    return {
      ...(pair !== "" && { pair: pair.split(" ") }),
      tree: yield* commit("HEAD^{tree}"),
      base: isPullRequest(place) ? yield* commit("HEAD^1^{commit}") : undefined,
      head: yield* commit(
        isPullRequest(place) ? "HEAD^2^{commit}" : "HEAD^{commit}",
      ),
      system: `${process.platform}-${process.arch}`,
      inputs: `${place.env[SETTINGS] ?? ""}\n${inputs}`,
    };
  });
}

/** The records in a folder, the newest first, with nothing in place of one that can't be read. */
const readRecords = Effect.fnUntraced(function* (
  folder: string,
): Effect.fn.Return<ReadonlyArray<Option.Option<Passed>>> {
  const names = yield* Effect.try({
    try: () => fs.readdirSync(folder),
    catch: (error) => failWith(String(error)),
  }).pipe(Effect.orElseSucceed(() => []));
  return yield* Effect.forEach(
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
});

/**
 * A commit with the content that a pull request's earlier run tested, for a
 * selection to compare with. Git merges the same commits to the same tree.
 */
function rebuild(
  place: Place,
  { base, head, pair, tree }: Passed,
): Result.Result<string, string> {
  const merge = (one: string, other: string) =>
    Result.map(git(place, "merge-tree", "--write-tree", one, other), (merged) =>
      merged.trim(),
    );
  const commit = (content: string, ...parents: ReadonlyArray<string>) =>
    Result.map(
      git(
        place,
        "-c",
        "user.name=tests",
        "-c",
        "user.email=tests@localhost",
        "commit-tree",
        content,
        ...parents.flatMap((parent) => ["-p", parent]),
        "-m",
        "Content of an earlier run",
      ),
      (sha) => sha.trim(),
    );
  return Result.gen(function* () {
    if (base === undefined) return yield* Result.fail("it has no base");
    const [first, second] = pair ?? [];
    const tested =
      first === undefined || second === undefined
        ? head
        : yield* commit(yield* merge(first, second), first, second);
    if ((yield* merge(base, tested)) !== tree) {
      return yield* Result.fail("its content can't be made again");
    }
    return yield* commit(tree);
  });
}

/** Names that passed for this record, and a commit with the content that they passed on. */
interface Source {
  readonly record: Passed;
  readonly names: ReadonlyArray<string>;
  readonly commit: () => Result.Result<string, string>;
}

/** The names that a source passed and that the change since can't affect, each with its newest source. */
function carry(
  place: Place,
  config: TestsConfig,
  wanted: ReadonlyArray<string>,
  known: ReadonlySet<string>,
  { inputs }: Content,
  sources: ReadonlyArray<Source>,
): ReadonlyMap<string, Passed> {
  const carried = new Map<string, Passed>();
  const left = new Set(wanted);
  const refused: Array<{
    readonly head: string;
    readonly names: ReadonlySet<string>;
  }> = [];
  for (const { commit, names, record } of sources) {
    // What changed since a commit has also changed since the ones before it. Records come in the order in which their runs ended.
    const later = refused.filter(({ head }) =>
      Result.isSuccess(
        git(place, "merge-base", "--is-ancestor", record.head, head),
      ),
    );
    const open = names.filter(
      (name) =>
        left.has(name) && !later.some((refusal) => refusal.names.has(name)),
    );
    if (open.length === 0) continue;
    const from = commit();
    if (Result.isFailure(from)) continue;
    const since = select(
      place,
      config.select,
      from.success,
      known,
      record.inputs === inputs
        ? ""
        : record.inputs.slice(record.inputs.indexOf("\n") + 1),
    );
    const affected = "everything" in since ? known : new Set(since);
    refused.push({ head: record.head, names: affected });
    for (const name of open) {
      if (affected.has(name)) continue;
      carried.set(name, record);
      left.delete(name);
    }
  }
  return carried;
}

/**
 * What earlier runs on main say. A name fails until it runs on a later commit
 * and passes, however old the commit is that failed and whenever its run ended.
 * A pass on the same commit answers nothing, because the test is then unreliable.
 */
const readMain = Effect.fnUntraced(function* (
  place: Place,
  config: TestsConfig,
  folder: string,
  content: Content,
  wanted: ReadonlyArray<string>,
  across: (record: Passed) => Passed,
): Effect.fn.Return<{
  readonly failed: ReadonlySet<string>;
  readonly sources: ReadonlyArray<Source>;
  /** Whether `failed` is complete. */
  readonly complete: boolean;
  /** Whether a pass on this commit, or on a change to it, came after every failure of the name that these runs know. */
  readonly isAfterFailures: (name: string, commit: string) => boolean;
  /** The commit of main on which each name last ran and passed. */
  readonly ran: ReadonlyMap<string, string>;
}> {
  const failed = new Set<string>();
  const failures: Array<{
    readonly head: string;
    readonly names: ReadonlySet<string>;
    readonly later: ReadonlySet<string>;
  }> = [];
  // The commits whose run failed without a record that says what did. The workflow writes this file last.
  const lost = yield* readText(path.join(folder, "lost")).pipe(Effect.option);
  // A record of an older version of this package says nothing about failures.
  const records = (yield* readRecords(folder)).map(
    Option.filter((record) => record.failed !== undefined),
  );
  // A failure may stand in what is missing.
  if (Option.isNone(lost) || records.some(Option.isNone)) {
    return {
      failed,
      sources: [],
      complete: false,
      isAfterFailures: () => false,
      ran: new Map(),
    };
  }
  const contains = (later: string, earlier: string) =>
    Result.isSuccess(git(place, "merge-base", "--is-ancestor", earlier, later));
  const all = records.flatMap(Option.toArray);
  const here = all
    .map(across)
    .filter(
      ({ head, system }) =>
        system === content.system && contains(content.head, head),
    );
  const usable = here.filter(comparable(config, content));
  // Also from other settings and inputs. A failure counts from any of them, so a later pass answers it from any too.
  const passes = here.flatMap(({ kept = {} }) =>
    Object.entries(kept).flatMap(([name, { ran }]) =>
      ran === undefined ? [] : [{ name, head: ran }],
    ),
  );
  for (const { head, names } of [
    ...all.map((record) => ({ head: record.head, names: record.failed ?? [] })),
    ...lost.value
      .split("\n")
      .filter((sha) => sha !== "")
      .map((sha) => ({ head: sha, names: wanted })),
  ]) {
    if (names.length === 0) continue;
    const later = new Set(
      [...new Set(passes.map((pass) => pass.head))].filter(
        (sha) => sha !== head && contains(sha, head),
      ),
    );
    const answered = new Set(
      passes.filter((pass) => later.has(pass.head)).map(({ name }) => name),
    );
    for (const name of names) if (!answered.has(name)) failed.add(name);
    failures.push({ head, names: new Set(names), later });
  }
  const now = yield* Clock.currentTimeMillis;
  return {
    failed,
    sources: usable.map((record) => ({
      record,
      names: Object.entries(record.kept ?? {})
        .filter(
          ([name, { at, ran = "" }]) =>
            now - at < LONGEST &&
            // An older pass says nothing about content that has failed since.
            failures.every(
              ({ later, names }) => !names.has(name) || later.has(ran),
            ),
        )
        .map(([name]) => name),
      commit: () => Result.succeed(record.head),
    })),
    complete: true,
    isAfterFailures: (name, commit) =>
      failures.every(
        ({ head, names }) => !names.has(name) || contains(commit, head),
      ),
    // The newest record comes first, and the last entry of a name stays. That record can belong to a failed commit that ran again.
    ran: new Map(
      passes
        .filter(({ head, name }) =>
          failures.every(
            ({ later, names }) => !names.has(name) || later.has(head),
          ),
        )
        .map(({ head, name }) => [name, head] as const)
        .reverse(),
    ),
  };
});

interface Plan {
  readonly run: ReadonlyArray<string>;
  /** Names that ran and passed on this very content. */
  readonly same: ReadonlySet<string>;
  /** The commit of main on which each name last ran and passed, unless it has failed since. */
  readonly ran: ReadonlyMap<string, string>;
  /** Names that passed for an earlier push, or in a merged pull request, and that the change since can't affect. */
  readonly carried: ReadonlyMap<string, Passed>;
  /** Names that failed on main and have not passed on a later commit. */
  readonly failed: ReadonlySet<string>;
  /** Names that this push neither runs nor counts as passed. */
  readonly leftToDaily: ReadonlySet<string>;
}

const plan = Effect.fnUntraced(function* (
  place: Place,
  config: TestsConfig,
  wanted: ReadonlyArray<string>,
  known: ReadonlySet<string>,
  content: Result.Result<Content, string>,
): Effect.fn.Return<Plan> {
  // Someone who starts a run by hand wants to see every test run.
  const reuses = ["pull_request", "push"].includes(
    place.env["GITHUB_EVENT_NAME"] ?? "",
  );
  const folder = place.env[EARLIER] ?? "";
  if (!reuses || folder === "" || Result.isFailure(content)) {
    return {
      run: wanted,
      same: new Set(),
      ran: new Map(),
      carried: new Map(),
      failed: new Set(),
      leftToDaily: new Set(),
    };
  }
  const { inputs, tree } = content.success;
  const isSame = (record: Passed) =>
    record.tree === tree && record.inputs === inputs;
  const across = acrossProcessors(place, config, content.success);
  const earlier = (yield* readRecords(folder))
    .flatMap(Option.toArray)
    .map(across)
    .filter(comparable(config, content.success));
  const passed = new Set(
    earlier
      .filter(isSame)
      .flatMap((record) => record.passed)
      .filter((name) => known.has(name)),
  );
  const pulls = earlier
    .filter((record) => !isSame(record))
    .map((record) => ({
      record,
      names: record.passed,
      commit: () => rebuild(place, record),
    }));
  const { complete, failed, isAfterFailures, ran, sources } = isPullRequest(
    place,
  )
    ? {
        complete: false,
        failed: new Set<string>(),
        isAfterFailures: () => true,
        ran: new Map<string, string>(),
        sources: [],
      }
    : yield* readMain(
        place,
        config,
        path.join(folder, "main"),
        content.success,
        wanted,
        across,
      );
  const same = passed.difference(failed);
  const carried = carry(
    place,
    config,
    wanted.filter((name) => !same.has(name)),
    known,
    content.success,
    [
      ...sources,
      ...pulls.map((pull) => ({
        ...pull,
        names: pull.names.filter(
          (name) =>
            !failed.has(name) && isAfterFailures(name, pull.record.base ?? ""),
        ),
      })),
    ],
  );
  const open = wanted.filter((name) => !same.has(name) && !carried.has(name));
  const leftToDaily = new Set(
    complete
      ? open.filter((name) => config.daily?.includes(name) && !failed.has(name))
      : [],
  );
  return {
    run: open.filter((name) => !leftToDaily.has(name)),
    same,
    ran,
    carried,
    failed,
    leftToDaily,
  };
});

interface Ran {
  /** Files with a skipped test or without any, although `skipped` gives no reason for this system. */
  readonly unexplained: ReadonlyArray<string>;
  /** Files in which every test ran and passed. With `sameMachines`, also those with a skipped test or without any. */
  readonly passed: ReadonlySet<string>;
  readonly failed: ReadonlyArray<string>;
  readonly exitCode: number;
}

const maySkip = ({ skipped = [] }: TestsConfig, file: string): boolean =>
  skipped.some(
    ({ files, on }) =>
      matches(files)(file) &&
      (on === undefined || on.some((system) => system === process.platform)),
  );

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
  const reporter = path.join(folder, "reporter.mjs");
  const noUncaught = path.join(folder, NO_UNCAUGHT);
  if (config.runner === "vitest") {
    yield* Effect.try({
      try: () => fs.writeFileSync(reporter, REPORTER),
      catch: (error) => failWith(String(error)),
    });
  }
  const { exitCode } = yield* runShellBeside(
    place,
    `${config.run} "$@"`,
    [
      ...REPORT[config.runner ?? "bun"](report, reporter),
      ...files.map((file) => `./${file}`),
    ],
    "show",
  );
  const results = yield* readText(report).pipe(
    Effect.mapError(() => "the tests left no report"),
    Effect.flatMap((text) => Effect.fromResult(readJunit(text, place.cwd))),
    Effect.result,
  );
  const unclear: Ran = {
    unexplained: [],
    passed: new Set(),
    failed: files,
    exitCode: exitCode === 0 ? 1 : exitCode,
  };
  if (Result.isFailure(results)) {
    yield* Console.error(`::error::After the tests: ${results.failure}.`);
    return unclear;
  }
  const { incomplete, passed } = results.success;
  const failed = files.filter((file) => !passed.has(file));
  if (exitCode === 0 && failed.length > 0) {
    yield* Console.error(
      `::error::The test command ended with 0, but its report shows no pass for ${failed.join(", ")}.`,
    );
    return unclear;
  }
  const mayHideError = config.runner === "vitest" && !fs.existsSync(noUncaught);
  if (exitCode !== 0 && (failed.length === 0 || mayHideError)) {
    return unclear;
  }
  const unexplained = files.filter(
    (file) => incomplete.has(file) && !maySkip(config, file),
  );
  const isRefused = config.unexplainedSkips === "fail";
  if (unexplained.length > 0) {
    yield* Console.log(
      `::${isRefused ? "error" : "warning"} title=Tests that did not run::These files skipped a test or hold none here: ${unexplained.join(", ")}. The tests need something that this machine lacks, or nobody meant to skip them. When that is right on ${process.platform}, give the reason under "skipped" in ${TESTS_FILE}.`,
    );
  }
  return {
    unexplained: isRefused ? unexplained : [],
    passed: (config.sameMachines
      ? passed
      : passed.difference(incomplete)
    ).difference(new Set(isRefused ? unexplained : [])),
    failed,
    exitCode,
  };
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
  if (options.part !== undefined && config.runner === "vitest") {
    return yield* failWith(
      "--part works only with Bun's runner. Vitest also runs each file whose path contains a chosen one, so a test could run in two parts",
    );
  }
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
  // A reason for files that are gone would excuse the next file of that name.
  const dead = (config.skipped ?? [])
    .flatMap((row) => row.files)
    .find((glob) => !files.some(matches([glob])));
  if (dead !== undefined) {
    return yield* failWith(
      `${TESTS_FILE}: "skipped" lists ${dead}, which matches no test file`,
    );
  }
  const also = Object.entries(config.also ?? {});
  const known = new Set([...files, ...also.map(([name]) => name)]);

  const own =
    options.part === undefined
      ? known
      : yield* Effect.fromResult(
          Result.mapError(
            namesOf(config.parts ?? {}, options.part, known),
            failWith,
          ),
        );

  const base = findBase(place, options);
  const selection: Selection = Result.isSuccess(base)
    ? select(place, config.select, base.success, known)
    : { everything: base.failure };
  const chosen = "everything" in selection ? known : new Set(selection);
  // The selection has to name each changed test, also one of another part. So the part counts only now.
  const wanted = [...own].filter((name) => chosen.has(name));
  if ("everything" in selection) {
    yield* Console.log(`Every test is selected: ${selection.everything}.`);
  }
  const content = nameContent(place, config);
  if (Result.isFailure(content) && isPullRequest(place)) {
    yield* Console.log(`Every pass counts only here: ${content.failure}.`);
  }
  const { carried, failed, leftToDaily, ran, run, same } = yield* plan(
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
    "Passed for an earlier push or in a merged pull request, and the change since can't affect them",
    carried.keys(),
  );
  yield* listNames("Failed on main, and not passed on a later commit", failed);
  yield* listNames("Left to the daily run", leftToDaily);
  yield* listNames("To run", run);
  yield* Console.log(
    `${run.length} of ${own.size} to run, ${wanted.length - run.length - leftToDaily.size} passed before, ${leftToDaily.size} left to the daily run, ${own.size - wanted.length} not affected.`,
  );
  if (chosen.size === 0) {
    const changed = Result.flatMap(base, (commit) =>
      changedFiles(place, commit),
    );
    const names = Result.getOrElse(changed, () => []);
    const said = `No test reads what changed: ${names.slice(0, 20).join(", ") || "no file"}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`;
    yield* Console.log(`::notice title=Nothing to test::${said}`);
    yield* appendSummary(place, `**Nothing to test:** ${said}`);
  }
  if (options.list) return 0;

  const passed = new Set(same);
  const kept = new Map(
    [...carried].flatMap(([name, record]) => {
      const pass = record.kept?.[name];
      return pass === undefined ? [] : [[name, pass] as const];
    }),
  );
  const inPulls = [...carried.keys()].filter((name) => !kept.has(name));
  /** Files in which a test was skipped count here too, because the runs on main see the same computer. */
  const passesNow = Effect.fnUntraced(function* (
    names: Iterable<string>,
    reused?: Plan["ran"],
  ) {
    if (Result.isFailure(content)) return;
    const { head } = content.success;
    const at = yield* Clock.currentTimeMillis;
    for (const name of names) {
      kept.set(name, { head, at, ran: reused ? reused.get(name) : head });
    }
  });
  yield* passesNow(same, ran);
  // A pass from a merged pull request counts for the later pushes too. Only an earlier run on main answers a failure there.
  if (!isPullRequest(place)) yield* passesNow(inPulls, ran);
  const keep = Effect.fnUntraced(function* () {
    const name = place.env[RECORD] ?? "";
    if (name === "" || Result.isFailure(content)) return;
    const record = yield* encodePassed({
      ...content.success,
      passed: [...passed].sort(),
      ...(!isPullRequest(place) && {
        kept: Object.fromEntries(kept),
        failed: run.filter((name) => !kept.has(name)),
      }),
    }).pipe(Effect.mapError((error) => failWith(error.message)));
    const packed = gzipSync(record).toString("base64");
    yield* Console.log(
      `::group::Results for later runs\neffect-tests-record ${name} ${packed}\n::endgroup::`,
    );
  });

  // When something stops this run, the next push to main still learns what it had to run.
  yield* keep();
  const checks = also.filter(([name]) => run.includes(name));
  const runCheck = Effect.fnUntraced(function* (
    [name, command]: readonly [string, string],
    output: "show" | "hold",
  ) {
    const title = `\n${name}: ${command}`;
    if (output === "show") yield* Console.log(title);
    const ended = yield* runShellBeside(place, command, [], output);
    if (output === "hold") yield* Console.log(`${title}\n${ended.output}`);
    if (ended.exitCode === 0) {
      passed.add(name);
      yield* passesNow([name]);
      yield* keep();
    } else yield* Console.error(`${name} failed.`);
    return ended.exitCode;
  });
  // Each one runs to its end, also after a failure, so that the next run repeats only what failed.
  const together =
    config.alsoAtOnce === undefined
      ? undefined
      : Effect.forEach(checks, (check) => runCheck(check, "hold"), {
          concurrency: config.alsoAtOnce,
        });
  const startsBeside = (yield* memoryInGiB) >= (config.alsoBesideFromGiB ?? 0);
  const beside =
    together !== undefined && startsBeside
      ? yield* Effect.forkChild(together)
      : undefined;
  const now = run.filter((name) => files.includes(name));
  const unexplained = new Set<string>();
  const runAllFiles = Effect.fnUntraced(function* () {
    if (now.length === 0) return 0;
    const before = git(place, "status", "--porcelain");
    const first = yield* runFiles(place, config, now);
    for (const file of first.passed) if (known.has(file)) passed.add(file);
    for (const file of first.unexplained) unexplained.add(file);
    yield* passesNow(
      now.filter(
        (file) => !first.failed.includes(file) && !unexplained.has(file),
      ),
    );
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
      for (const file of second.unexplained) unexplained.add(file);
      yield* passesNow(
        again.filter(
          (file) => !second.failed.includes(file) && !unexplained.has(file),
        ),
      );
      yield* keep();
      if (second.exitCode !== 0) return second.exitCode;
      const said = `failed, and passed on the second try: ${again.join(", ")}`;
      yield* Console.log(
        `::warning title=Unreliable test::These files ${said}. The log of the first try names the failure.`,
      );
      yield* appendSummary(place, `**Unreliable:** ${said}`);
    }
    return 0;
  });
  const ofFiles = yield* runAllFiles();
  if (together !== undefined) {
    const ofChecks = yield* beside === undefined
      ? together
      : Fiber.join(beside);
    const failure = [ofFiles, ...ofChecks].find((exitCode) => exitCode !== 0);
    if (failure !== undefined) return failure;
  } else {
    if (ofFiles !== 0) return ofFiles;
    for (const check of checks) {
      const exitCode = yield* runCheck(check, "show");
      if (exitCode !== 0) return exitCode;
    }
  }
  return unexplained.size > 0 ? 1 : 0;
});
