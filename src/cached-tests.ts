import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { globSync } from "tinyglobby";
import type { UserConfig } from "vite-plus";

/** Holds the one test file that a cached task runs. */
export const CACHED_TEST = "CACHED_TEST";

/** Changes with every commit, branch and staged file, because the cache can't see Git's own data. */
export const GIT_STATE = "node_modules/.git-state";

/** Settings that make Vitest look for tests beyond `include`, so that only Vitest can name every file. */
const OTHER_SEARCHES = [
  "dir",
  "includeSource",
  "projects",
  "root",
  "typecheck",
] as const;

interface Options {
  /** The config's own folder, `import.meta.dirname`. Vite+ can load the config from another folder. */
  readonly folder: string;
  /** Test files that depend on something that Vite+ can't record. */
  readonly alwaysRun?: ReadonlyArray<string>;
}

export const git = (folder: string, ...args: ReadonlyArray<string>) =>
  execFileSync("git", ["-C", folder, ...args], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

const shellQuote = (text: string) => `'${text.replaceAll("'", `'\\''`)}'`;

const hasCommit = (folder: string) => {
  try {
    return git(folder, "rev-parse", "--verify", "HEAD") !== "";
  } catch {
    return false;
  }
};

/** Finds files the way Vitest does. */
const find = (
  folder: string,
  patterns: ReadonlyArray<string>,
  ignore: ReadonlyArray<string> = ["**/node_modules/**", "**/.git/**"],
) =>
  globSync([...patterns], {
    cwd: folder,
    dot: true,
    expandDirectories: false,
    ignore: [...ignore],
  }).sort();

/** The test files that can each have a task of their own, or none when the whole suite has to run. */
const separateFiles = (folder: string, config: UserConfig) => {
  const test = config.test ?? {};
  // On macOS, Vite+ can't record what Apple's own programs read, such as /usr/bin/git and /usr/bin/grep.
  return process.platform === "linux" &&
    hasCommit(folder) &&
    config.root === undefined &&
    OTHER_SEARCHES.every((name) => test[name] === undefined)
    ? find(folder, test.include ?? [], test.exclude)
    : [];
};

const testTasks = (
  folder: string,
  files: ReadonlyArray<string>,
  alwaysRun: ReadonlyArray<string>,
) => {
  const checkout = git(folder, "rev-parse", "--show-toplevel").trimEnd();
  const index = git(checkout, "ls-files", "--stage");
  const state = join(folder, GIT_STATE);
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(
    state,
    digest(
      [
        git(checkout, "rev-parse", "HEAD"),
        git(checkout, "for-each-ref"),
        index,
      ].join("\n"),
    ),
  );
  // The cache ignores which files may run as programs, so the host names them.
  const programs = index
    .split("\n")
    .filter((line) => line.startsWith("100755"))
    .map((line) => line.split("\t")[1]);
  const host = [
    process.arch,
    process.versions.bun ?? process.version,
    digest(programs.join("\n")),
  ].join("-");
  const runner = relative(
    folder,
    fileURLToPath(
      new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url),
    ),
  );
  const uncached = new Set(
    alwaysRun.flatMap((pattern) => {
      const found = find(folder, [pattern]);
      if (found.length === 0) {
        throw new Error(`alwaysRun: no file matches "${pattern}".`);
      }
      return found;
    }),
  );
  return {
    ...Object.fromEntries(
      files.map((file) => [
        `test:${file}`,
        {
          command: `TEST_HOST=${host} bun --no-env-file ${shellQuote(runner)} ${shellQuote(file)}`,
          cache: uncached.has(file)
            ? (false as const)
            : { input: [{ auto: true as const }], output: [] },
        },
      ]),
    ),
    "affected-tests": {
      command: "bun --version",
      cache: false as const,
      dependsOn: files.map((file) => `test:${file}`),
    },
  };
};

/**
 * Gives every test file its own Vite+ task, so that `vp run affected-tests` runs only the tests that read a changed
 * file. Vite+ records what each test reads, including the files that its child processes read.
 *
 * `affected-tests` runs the whole suite wherever that record would have gaps. Name a test file in `alwaysRun` when it
 * depends on something else that Vite+ can't record, such as a file outside the project or an answer from the network.
 */
export const cachedTests = (
  config: UserConfig & { readonly test: { readonly include: Array<string> } },
  { folder, alwaysRun = [] }: Options,
): UserConfig => {
  // Oxlint ignores .oxlintrc.json when it inherits this variable from vp, so a test that runs it would always pass.
  delete process.env.VP_VERSION;
  // A search for tests lists their folders, and a new test would then count as a change for every other test.
  // oxlint-disable-next-line effecttsgo/process-env -- Vite loads its config outside any Effect
  if (process.env[CACHED_TEST] !== undefined) {
    return { ...config, test: { ...config.test, include: [] } };
  }
  const files = separateFiles(folder, config);
  const tasks =
    files.length === 0
      ? { "affected-tests": { command: "vp test run", cache: false as const } }
      : testTasks(folder, files, alwaysRun);
  return {
    ...config,
    run: { ...config.run, tasks: { ...config.run?.tasks, ...tasks } },
  };
};
