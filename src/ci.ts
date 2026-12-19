/** What `effect-config test` and `effect-config checks` share: shell, Git and GitHub. */
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option, Result, Schema } from "effect";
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

export interface Finished {
  readonly exitCode: number;
  /** What the command wrote to stderr, which this also shows. */
  readonly stderr: string;
}

/** Runs a Bash command and shows its output. `args` become `"$@"`. */
export const runShell = (
  place: Place,
  command: string,
  args: ReadonlyArray<string> = [],
): Effect.Effect<Finished, CiError> =>
  Effect.callback((resume, signal) => {
    const bin = path.join(place.cwd, "node_modules", ".bin");
    const child = spawn(
      "bash",
      ["-euo", "pipefail", "-c", command, "bash", ...args],
      {
        cwd: place.cwd,
        // `bun run` finds a package's commands, so a rerun without it must too.
        env: {
          ...place.env,
          PATH: `${bin}${path.delimiter}${place.env["PATH"] ?? ""}`,
        },
        stdio: ["inherit", "inherit", "pipe"],
        signal,
      },
    );
    const chunks: Array<Buffer> = [];
    child.stderr.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      process.stderr.write(chunk);
    });
    child.once("error", (error) => {
      resume(Effect.fail(new CiError({ message: error.message })));
    });
    const finish = (code: number | null) => {
      // A program that the command left running can hold stderr open.
      child.stderr.destroy();
      const stderr = Buffer.concat(chunks).toString("utf8");
      resume(Effect.succeed({ exitCode: code ?? 1, stderr }));
    };
    child.once("exit", (code) => setTimeout(finish, 2_000, code).unref());
    child.once("close", finish);
  });

export function git(
  place: Place,
  ...args: ReadonlyArray<string>
): Result.Result<string, string> {
  const run = spawnSync("git", [...args], {
    cwd: place.cwd,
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

/**
 * The commit that a pull request's run compares with: the first parent of the
 * merge that GitHub checked out. The second parent must be the pull request's
 * head. Otherwise HEAD^1 is only the branch's previous commit, and the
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
    if (parents.trim() !== pull_request.head.sha) {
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
    const files = `${differ}${added}`.split("\0").filter((file) => file !== "");
    return [...new Set(files)]
      .map((file) => path.relative(here, path.join(root, file)))
      .sort();
  });
}

/** Adds to a file that GitHub Actions reads, such as the job summary. */
export function appendToActions(
  place: Place,
  name: "GITHUB_STEP_SUMMARY" | "GITHUB_OUTPUT",
  text: string,
): void {
  const file = Option.fromNullishOr(place.env[name]);
  if (Option.isSome(file) && file.value !== "") {
    fs.appendFileSync(file.value, `${text}\n`);
  }
}
