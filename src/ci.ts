/** What `effect-config checks` needs from the shell, Git and GitHub Actions. */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option, Result, Schema } from "effect";
import { gitEnvironment } from "./git-env.ts";
import { parseJsonc } from "./jsonc.ts";

export class CiError extends Schema.TaggedError<
  CiError,
  { readonly brand: unique symbol }
>()("CiError", { message: Schema.String }) {}

/** The folder that a command works in, with the environment it started with. */
export interface Place {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** Runs a Bash command, which finds `args` in "$@". Its errors are always shown. */
const bash = (
  place: Place,
  command: string,
  args: ReadonlyArray<string>,
  output: "inherit" | "pipe",
) =>
  spawnSync("bash", ["-euo", "pipefail", "-c", command, "bash", ...args], {
    cwd: place.cwd,
    env: place.env,
    encoding: "utf8",
    stdio: [output === "pipe" ? "ignore" : "inherit", output, "inherit"],
    maxBuffer: 256 * 1024 * 1024,
  });

/** Runs a Bash command, shows its output and returns its exit code. */
export const runShell = (
  place: Place,
  command: string,
  args: ReadonlyArray<string> = [],
): number =>
  // Without a status, a signal ended the command or Bash did not start.
  bash(place, command, args, "inherit").status ?? 1;

export interface Ended {
  readonly exitCode: number;
  /** What it printed, with the errors where they came. Empty when it was shown at once. */
  readonly output: string;
}

/**
 * Runs a Bash command while other work goes on. It shows its output at once, or
 * with `hold` hands it back in one piece, so that commands side by side don't
 * mix their lines.
 */
export const runShellBeside = (
  place: Place,
  command: string,
  args: ReadonlyArray<string>,
  output: "show" | "hold",
): Effect.Effect<Ended> =>
  Effect.callback((resume) => {
    const isHeld = output === "hold";
    const child = spawn(
      "bash",
      [
        "-euo",
        "pipefail",
        "-c",
        isHeld ? `exec 2>&1\n${command}` : command,
        "bash",
        ...args,
      ],
      {
        cwd: place.cwd,
        env: place.env,
        stdio: isHeld ? ["ignore", "pipe", "inherit"] : "inherit",
      },
    );
    const chunks: Array<Buffer> = [];
    child.stdout?.on("data", (chunk: Buffer) => chunks.push(chunk));
    const end = (exitCode: number) =>
      resume(
        Effect.succeed({
          exitCode,
          output: Buffer.concat(chunks).toString("utf8"),
        }),
      );
    // Without a code, a signal ended the command.
    child.on("close", (code) => end(code ?? 1));
    child.on("error", () => end(1));
    return Effect.sync(() => child.kill());
  });

/** What a Bash command prints. */
export function readShell(
  place: Place,
  command: string,
): Result.Result<string, string> {
  const ran = bash(place, command, [], "pipe");
  return ran.status === 0
    ? Result.succeed(ran.stdout)
    : Result.fail(
        `${command}: ${ran.error?.message ?? `exit code ${ran.status ?? ran.signal}`}`,
      );
}

export function git(
  place: Place,
  ...args: ReadonlyArray<string>
): Result.Result<string, string> {
  const run = spawnSync("git", [...args], {
    cwd: place.cwd,
    env: gitEnvironment(place.env),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
  });
  return run.status === 0
    ? Result.succeed(run.stdout)
    : Result.fail(
        `git ${args.join(" ")}: ${run.error?.message ?? run.stderr.trim()}`,
      );
}

// oxlint-disable-next-line anti-slop/require-excess-property-error -- GitHub's event holds far more than the head
const decodePullRequest = Schema.decodeUnknownResult(
  Schema.Struct({
    pull_request: Schema.Struct({
      head: Schema.Struct({ sha: Schema.String }),
    }),
  }),
  { onExcessProperty: "ignore" },
);

export function isPullRequest(place: Place): boolean {
  return place.env["GITHUB_EVENT_NAME"] === "pull_request";
}

/** The commits of two pull requests that this run tests together, with a space between them. */
export const PAIR = "EFFECT_TESTS_PAIR";

/**
 * The commit that a pull request's run compares with: the first parent of the
 * merge that GitHub checked out. The second parent must be the pull request's
 * head, or the commit that joins it with its partner's. Otherwise HEAD^1 is only the branch's previous commit, and the
 * comparison would miss the rest of the change.
 */
export function pullRequestBase(place: Place): Result.Result<string, string> {
  return Result.gen(function* () {
    const event = yield* Result.try({
      try: () => fs.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
      catch: () => "GITHUB_EVENT_PATH holds no event",
    });
    const { pull_request } = yield* Result.mapError(
      Result.flatMap(parseJsonc(event), decodePullRequest),
      () => "the event names no pull request",
    );
    const parents = yield* Result.mapError(
      git(place, "rev-parse", "--verify", "HEAD^2^{commit}"),
      () =>
        "the checkout is not the pull request's merge with both parents (fetch-depth: 2)",
    );
    const { sha } = pull_request.head;
    const pair = place.env[PAIR] ?? "";
    const isOwn =
      pair === ""
        ? parents.trim() === sha
        : pair.startsWith(`${sha} `) &&
          (yield* git(place, "log", "-1", "--format=%P", "HEAD^2")).trim() ===
            pair;
    if (!isOwn) {
      return yield* Result.fail(
        "the checked-out merge is not one of this pull request's head",
      );
    }
    return (yield* git(
      place,
      "rev-parse",
      "--verify",
      "HEAD^1^{commit}",
    )).trim();
  });
}

const splitNames = (output: string): ReadonlyArray<string> =>
  output.split("\0").filter((name) => name !== "");

/** The files that Git tracks or would add, also those that are gone from disk. */
export const listFiles = (
  place: Place,
): Result.Result<ReadonlyArray<string>, string> =>
  Result.map(
    git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"),
    splitNames,
  );

/** Every path that differs from `base`, relative to the folder, with new files. */
export function changedFiles(
  place: Place,
  base: string,
): Result.Result<ReadonlyArray<string>, string> {
  return Result.gen(function* () {
    const root = (yield* git(place, "rev-parse", "--show-toplevel")).trim();
    const here = fs.realpathSync(place.cwd);
    // --no-renames lists a moved file under its old path too.
    const differ = yield* git(
      place,
      "diff",
      "--name-only",
      "--no-renames",
      "--no-ext-diff",
      "--no-relative",
      "-z",
      base,
      "--",
    );
    const added = yield* git(
      place,
      "ls-files",
      "--others",
      "--exclude-standard",
      "--full-name",
      "-z",
      ":/",
    );
    return [...new Set(splitNames(`${differ}${added}`))]
      .map((file) => path.relative(here, path.join(root, file)))
      .sort();
  });
}

/** Adds to the file where GitHub Actions reads the outputs of a step. */
export function appendToActions(place: Place, text: string): void {
  const file = Option.fromNullishOr(place.env["GITHUB_OUTPUT"]);
  if (Option.isSome(file) && file.value !== "") {
    fs.appendFileSync(file.value, `${text}\n`);
  }
}
