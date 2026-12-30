/**
 * `effect-config audit`: asks `bun audit` for the published security notices
 * about the locked packages, and fails for those that the change brings in.
 * The list changes at any hour, so a notice that the base has too is printed
 * and fails nothing. Otherwise it would stop every change at once.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Console, Effect, Result, Schedule, Schema } from "effect";
import { branchBase } from "./checks.ts";
import { git, isPullRequest, pullRequestBase } from "./ci.ts";
import type { Place } from "./ci.ts";
import { parseJsonc } from "./jsonc.ts";

const LOCK = "bun.lock";
/** They can name another registry, which the lock file of the base needs too. */
const REGISTRY_SETTINGS = [".npmrc", "bunfig.toml"];

export const LEVELS = ["low", "moderate", "high", "critical"] as const;
export type Level = (typeof LEVELS)[number];

export class AuditError extends Schema.TaggedError<
  AuditError,
  { readonly brand: unique symbol }
>()("AuditError", { message: Schema.String }) {}

export interface AuditOptions {
  readonly level: Level;
  /** Milliseconds before the first retry of a list that can't be read. */
  readonly retryAfter?: number;
}

interface Notice {
  readonly package: string;
  readonly url: string;
  readonly title: string;
  readonly severity: string;
}

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the registry's records hold more than these fields
const decodeNotices = Schema.decodeUnknownResult(
  Schema.Record(
    Schema.String,
    Schema.Array(
      Schema.Struct({
        url: Schema.String,
        title: Schema.String,
        severity: Schema.String,
      }),
    ),
  ),
  { onExcessProperty: "ignore" },
);

const failed = (message: string) => new AuditError({ message });

/** A severity that this list doesn't know counts, so that no notice gets lost. */
const reaches = (severity: string, level: Level): boolean => {
  const rank = LEVELS.findIndex((one) => one === severity);
  return rank === -1 || rank >= LEVELS.indexOf(level);
};

/** `bun audit` ends with 1 for a notice and for a list that it can't read, so only its output tells them apart. */
const readNotices = (
  place: Place,
  cwd: string,
  { level, retryAfter = 5000 }: AuditOptions,
): Effect.Effect<ReadonlyArray<Notice>, AuditError> =>
  Effect.callback<{ stdout: string; stderr: string }, AuditError>((resume) => {
    const child = spawn("bun", ["audit", "--json"], {
      cwd,
      env: place.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
    child.on("error", (error) => resume(Effect.fail(failed(error.message))));
    child.on("close", () => resume(Effect.succeed({ stdout, stderr })));
    return Effect.sync(() => child.kill());
  }).pipe(
    Effect.flatMap(({ stderr, stdout }) =>
      Effect.fromResult(
        Result.mapError(Result.flatMap(parseJsonc(stdout), decodeNotices), () =>
          failed(stderr.trim() || "bun audit gave no list"),
        ),
      ),
    ),
    Effect.retry({ schedule: Schedule.exponential(retryAfter, 3), times: 2 }),
    Effect.map((found) =>
      Object.entries(found).flatMap(([name, notices]) =>
        notices
          .filter(({ severity }) => reaches(severity, level))
          .map((notice) => ({ package: name, ...notice })),
      ),
    ),
  );

// oxlint-disable-next-line anti-slop/require-excess-property-error -- GitHub's event holds far more than this commit
const decodePush = Schema.decodeUnknownResult(
  Schema.Struct({ before: Schema.String }),
  { onExcessProperty: "ignore" },
);

/** The commit to compare with, or undefined where nothing says what the change is. */
const findBase = Effect.fnUntraced(function* (
  place: Place,
): Effect.fn.Return<string | undefined, AuditError> {
  if (isPullRequest(place)) {
    return yield* Effect.fromResult(
      Result.mapError(pullRequestBase(place), (reason) =>
        failed(`There is no commit to compare with: ${reason}`),
      ),
    );
  }
  if (place.env["GITHUB_EVENT_NAME"] !== "push") {
    return Result.getOrUndefined(branchBase(place));
  }
  const commit = (revision: string) =>
    Result.map(
      git(place, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`),
      (text) => text.trim(),
    );
  const before = yield* Effect.try({
    try: () => fs.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
    catch: () => failed("GITHUB_EVENT_PATH holds no event"),
  }).pipe(
    Effect.map((text) =>
      Result.flatMap(
        Result.flatMap(parseJsonc(text), decodePush),
        ({ before: sha }) => commit(sha),
      ),
    ),
  );
  // A shallow checkout can lack the commit from before the push.
  return Result.getOrUndefined(Result.orElse(before, () => commit("HEAD^1")));
});

/** The lock file of a commit, or undefined when the commit has none. */
const lockAt = (place: Place, base: string) =>
  Result.gen(function* () {
    const listed = yield* git(
      place,
      "ls-tree",
      "--name-only",
      base,
      "--",
      LOCK,
    );
    if (listed.trim() === "") return undefined;
    return yield* git(place, "show", `${base}:./${LOCK}`);
  }).pipe(Result.mapError(failed));

/** The notices about a lock file that isn't in the checkout. */
const readNoticesOf = (place: Place, lock: string, options: AuditOptions) =>
  Effect.acquireUseRelease(
    Effect.sync(() =>
      fs.mkdtempSync(path.join(os.tmpdir(), "effect-config-audit-")),
    ),
    (folder) =>
      Effect.sync(() => {
        fs.writeFileSync(path.join(folder, LOCK), lock);
        // Without this file, `bun audit` finds nothing and says so without an error.
        fs.writeFileSync(path.join(folder, "package.json"), "{}");
        for (const name of REGISTRY_SETTINGS) {
          const file = path.join(place.cwd, name);
          if (fs.existsSync(file)) {
            fs.copyFileSync(file, path.join(folder, name));
          }
        }
      }).pipe(Effect.andThen(readNotices(place, folder, options))),
    (folder) =>
      Effect.sync(() => fs.rmSync(folder, { recursive: true, force: true })),
  );

const keyOf = (notice: Notice) => `${notice.package} ${notice.url}`;
const lineOf = (notice: Notice) =>
  `  ${notice.package}: ${notice.title} (${notice.severity}) ${notice.url}`;

export const runAudit = Effect.fn("runAudit")(function* (
  place: Place,
  options: AuditOptions,
): Effect.fn.Return<number, AuditError> {
  for (const name of ["package.json", LOCK]) {
    if (!fs.existsSync(path.join(place.cwd, name))) {
      return yield* failed(`This folder has no ${name}, so nothing is locked`);
    }
  }
  const lock = fs.readFileSync(path.join(place.cwd, LOCK), "utf8");
  const base = yield* findBase(place);
  const before =
    base === undefined ? lock : yield* Effect.fromResult(lockAt(place, base));

  if (before === lock) {
    // The same packages have the same notices, whatever the list says now.
    const found = yield* Effect.result(readNotices(place, place.cwd, options));
    const why =
      base === undefined
        ? "There is no commit to compare with, so this fails for no notice"
        : `This change leaves ${LOCK} as it is, so it brings in no notice`;
    if (Result.isFailure(found)) {
      yield* Console.log(
        `${why}. The list can't be read now: ${found.failure.message}`,
      );
      return 0;
    }
    yield* Console.log(
      [
        `${why}. Published notices about the locked packages: ${found.success.length}`,
        ...found.success.map(lineOf),
      ].join("\n"),
    );
    return 0;
  }

  const [now, old] = yield* Effect.all(
    [
      readNotices(place, place.cwd, options),
      before === undefined
        ? Effect.succeed([])
        : readNoticesOf(place, before, options),
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.mapError(({ message }) =>
      failed(
        `This change moves ${LOCK}, and the list of notices can't be read: ${message}`,
      ),
    ),
  );
  const known = new Set(old.map(keyOf));
  const added = now.filter((notice) => !known.has(keyOf(notice)));
  const shared = now.filter((notice) => known.has(keyOf(notice)));
  if (shared.length > 0) {
    yield* Console.log(
      ["The base has these notices too:", ...shared.map(lineOf)].join("\n"),
    );
  }
  if (added.length === 0) {
    yield* Console.log("This change brings in no new notice.");
    return 0;
  }
  yield* Console.error(
    [
      "This change brings in packages with these notices:",
      ...added.map(lineOf),
      "Take a version without them. `bun audit fix` looks for one.",
    ].join("\n"),
  );
  return 1;
});
