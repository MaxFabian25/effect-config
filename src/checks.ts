/**
 * `effect-config checks`: runs the commands in `.effect-checks.json` whose
 * paths a change touches. They are the steps that the test command doesn't
 * cover, such as Rust, Swift, Python, browsers and containers. Any doubt runs
 * them all.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { Console, Effect, Result, Schema } from "effect";
import {
  appendToActions,
  changedFiles,
  CiError,
  git,
  isPullRequest,
  listFiles,
  pullRequestBase,
  runShell,
} from "./ci.ts";
import type { Place } from "./ci.ts";
import { parseJsonc } from "./jsonc.ts";

export const CHECKS_FILE = ".effect-checks.json";

// Node.js and Bun read a leading "!" differently, and in "ignore" it could skip every check. Both read "!(docs)/**" alike.
export const Globs = Schema.Array(
  Schema.NonEmptyString.check(
    Schema.makeFilter((glob) =>
      /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined,
    ),
  ),
);

const ChecksConfig = Schema.Struct({
  $schema: Schema.optional(Schema.String),
  checks: Schema.Array(
    Schema.Struct({
      name: Schema.NonEmptyString,
      /** What the check reads. */
      paths: Globs,
      /** Without a command, a job of its own runs the check. */
      run: Schema.optional(Schema.NonEmptyString),
    }),
  ),
  /** What none of the checks reads. */
  ignore: Schema.optional(Globs),
});
type ChecksConfig = typeof ChecksConfig.Type;

export interface Selected {
  /** Each check that has to run with the reason. */
  readonly reasons: ReadonlyMap<string, string>;
  readonly everything: boolean;
}

/** Files that shape every check, wherever they are. */
const GLOBAL =
  /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;

export function matches(globs: ReadonlyArray<string>) {
  return (file: string) =>
    globs.some((glob) => path.posix.matchesGlob(file, glob));
}

const decodeConfig = Schema.decodeUnknownResult(ChecksConfig, {
  onExcessProperty: "error",
});

export function parseChecks(text: string): Result.Result<ChecksConfig, string> {
  return Result.mapError(
    Result.flatMap(parseJsonc(text), (value) =>
      Result.mapError(decodeConfig(value), (error) => error.message),
    ),
    (message) => `${CHECKS_FILE}: ${message}`,
  );
}

/** A glob that matches nothing would silently stop selecting its check. */
export function findDeadGlobs(
  config: ChecksConfig,
  files: ReadonlyArray<string>,
): ReadonlyArray<string> {
  const names = config.checks.map(({ name }) => name);
  return [
    ...config.checks.flatMap(({ name, paths }) =>
      paths
        .filter((glob) => !files.some(matches([glob])))
        .map((glob) => `${name} lists ${glob}, which matches no file`),
    ),
    ...names
      .filter((name, index) => names.indexOf(name) !== index)
      .map((name) => `two checks are called ${name}`),
  ];
}

export function selectAll(config: ChecksConfig, reason: string): Selected {
  return {
    reasons: new Map(config.checks.map(({ name }) => [name, reason])),
    everything: true,
  };
}

export function selectChecks(
  config: ChecksConfig,
  changed: ReadonlyArray<string>,
): Selected {
  const shared = changed.find((file) => GLOBAL.test(file));
  if (shared !== undefined) return selectAll(config, `${shared} changed`);
  const known = matches([
    ...(config.ignore ?? []),
    ...config.checks.flatMap(({ paths }) => paths),
  ]);
  const unknown = changed.find((file) => !known(file));
  if (unknown !== undefined) {
    return selectAll(
      config,
      `${unknown} changed, and neither a check nor "ignore" lists it`,
    );
  }
  const reasons = new Map<string, string>();
  for (const { name, paths } of config.checks) {
    const file = changed.find(matches(paths));
    if (file !== undefined) reasons.set(name, `${file} changed`);
  }
  return { reasons, everything: false };
}

export interface ChecksOptions {
  /** Compares with the point where HEAD left this revision. */
  readonly base: string | undefined;
  readonly all: boolean;
  /** Only prints the choice and writes it to GITHUB_OUTPUT. */
  readonly list: boolean;
  /** Only for `tests`: runs the chosen names of this part, and another job runs the others. */
  readonly part?: string | undefined;
}

/** The commit where HEAD left `revision`. */
const forkPoint = (
  place: Place,
  revision: string,
): Result.Result<string, string> =>
  Result.map(git(place, "merge-base", revision, "HEAD"), (commit) =>
    commit.trim(),
  );

/** The commit where HEAD left the default branch. */
export const branchBase = (place: Place): Result.Result<string, string> =>
  // A clone without origin/HEAD is common in a worktree made by a tool.
  Result.orElse(forkPoint(place, "origin/HEAD"), () =>
    forkPoint(place, "origin/main"),
  );

/** The commit to compare with, or why there is none. */
export function findBase(
  place: Place,
  { all, base }: Pick<ChecksOptions, "all" | "base">,
): Result.Result<string, string> {
  if (all) return Result.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place)) return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result.fail(`a ${event} run checks everything`);
    }
  }
  return base === undefined ? branchBase(place) : forkPoint(place, base);
}

export const runChecks = Effect.fn("runChecks")(function* (
  place: Place,
  options: ChecksOptions,
): Effect.fn.Return<number, CiError> {
  const file = path.join(place.cwd, CHECKS_FILE);
  if (!fs.existsSync(file)) {
    yield* Console.log(`No ${CHECKS_FILE}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect.fromResult(
    Result.mapError(
      parseChecks(fs.readFileSync(file, "utf8")),
      (message) => new CiError({ message }),
    ),
  );
  const listed = yield* Effect.fromResult(
    Result.mapError(listFiles(place), (message) => new CiError({ message })),
  );
  const present = listed.filter((name) =>
    fs.existsSync(path.join(place.cwd, name)),
  );
  const dead = findDeadGlobs(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE}: ${dead.join("; ")}`,
    });
  }

  const base = findBase(place, options);
  const changed = Result.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result.isSuccess(changed)
    ? selectChecks(config, changed.success)
    : selectAll(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console.log(
      reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`,
    );
  }
  appendToActions(
    place,
    `checks=${JSON.stringify([...selected.reasons.keys()])}`,
  );
  if (options.list) return 0;

  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result.getOrElse(base, () => ""),
  };
  for (const { name, run } of config.checks) {
    if (!selected.reasons.has(name)) continue;
    if (run === undefined) {
      yield* Console.log(`\n${name} has no command here. Its own job runs it.`);
      continue;
    }
    yield* Console.log(`\n${name}: ${run}`);
    const exitCode = runShell({ ...place, env }, run);
    if (exitCode !== 0) {
      yield* Console.error(`The check ${name} failed.`);
      return exitCode;
    }
  }
  return 0;
});
