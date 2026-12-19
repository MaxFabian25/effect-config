import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite-plus";

/** Holds the one test file that a cached task runs. It is empty while Vitest lists every test file. */
export const CACHED_TEST = "CACHED_TEST";

/** Changes with every commit and branch, because the cache can't see Git's own data. */
export const GIT_STATE = "node_modules/.git-state";

const SCRIPT = fileURLToPath(
  new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url),
);

interface Options {
  /** The config's own folder, `import.meta.dirname`. Vite+ can load the config from another folder. */
  readonly folder: string;
  /** Test files that depend on something that Vite+ can't record, as paths from `folder`. */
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

/** Whether the last commit says everything about the files here, as it does in a fresh checkout on CI. */
const isCleanCheckout = (folder: string) => {
  try {
    git(folder, "rev-parse", "--verify", "HEAD");
    return git(folder, "status", "--porcelain") === "";
  } catch {
    return false;
  }
};

/** The test files that can each have a task of their own. Vitest names them, because plugins and other configs add some. */
const separateFiles = (folder: string): ReadonlyArray<string> => {
  const printed = execFileSync("bun", ["--no-env-file", SCRIPT], {
    cwd: folder,
    encoding: "utf8",
    env: { ...process.env, [CACHED_TEST]: "" },
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"],
  });
  const files: unknown = JSON.parse(printed.trimEnd().split("\n").at(-1) ?? "");
  if (!Array.isArray(files)) throw new Error("Vitest listed no test files.");
  return files.map(String);
};

const testTasks = (
  folder: string,
  files: ReadonlyArray<string>,
  alwaysRun: ReadonlyArray<string>,
) => {
  const unknown = alwaysRun.find((file) => !files.includes(file));
  if (unknown !== undefined) {
    throw new Error(`alwaysRun: Vitest has no test file "${unknown}".`);
  }
  const checkout = git(folder, "rev-parse", "--show-toplevel").trimEnd();
  const state = join(folder, GIT_STATE);
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(
    state,
    digest(
      [
        git(checkout, "rev-parse", "HEAD"),
        git(checkout, "rev-parse", "--symbolic-full-name", "HEAD"),
        git(checkout, "for-each-ref"),
      ].join("\n"),
    ),
  );
  // The cache sees what a file holds, but not that it may run as a program or where a link points.
  const programsAndLinks = git(checkout, "ls-files", "--stage")
    .split("\n")
    .flatMap((line) => {
      if (line.startsWith("120000")) return [line];
      return line.startsWith("100755") ? [line.split("\t")[1]] : [];
    });
  const host = [
    process.arch,
    process.versions.bun ?? process.version,
    // oxlint-disable-next-line effecttsgo/process-env -- Vitest itself behaves differently on CI
    process.env.CI === undefined ? "local" : "ci",
    digest(programsAndLinks.join("\n")),
  ].join("-");
  const runner = shellQuote(relative(folder, SCRIPT));
  return {
    ...Object.fromEntries(
      files.map((file) => [
        `test:${file}`,
        {
          command: `TEST_HOST=${host} bun --no-env-file ${runner} ${shellQuote(file)}`,
          cache: alwaysRun.includes(file)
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
  config: UserConfig,
  { folder, alwaysRun = [] }: Options,
): UserConfig => {
  // Oxlint ignores .oxlintrc.json when it inherits this variable from vp, so a test that runs it would always pass.
  delete process.env.VP_VERSION;
  // oxlint-disable-next-line effecttsgo/process-env -- Vite loads its config outside any Effect
  const cachedTest = process.env[CACHED_TEST];
  if (cachedTest === "") return config;
  // A search for tests lists their folders, and a new test would then count as a change for every other test.
  if (cachedTest !== undefined) {
    return { ...config, test: { ...config.test, include: [] } };
  }
  // On macOS, Vite+ can't record what Apple's own programs read, such as /usr/bin/git and /usr/bin/grep.
  const files =
    process.platform === "linux" && isCleanCheckout(folder)
      ? separateFiles(folder)
      : [];
  const tasks =
    files.length === 0
      ? { "affected-tests": { command: "vp test run", cache: false as const } }
      : testTasks(folder, files, alwaysRun);
  return {
    ...config,
    run: { ...config.run, tasks: { ...config.run?.tasks, ...tasks } },
  };
};
