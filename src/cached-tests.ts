import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { UserConfig } from "vite-plus";

/** Holds the one test file that a cached task runs. */
export const CACHED_TEST = "CACHED_TEST";

/** Changes with every commit, branch and staged file, because the cache can't see Git's own data. */
export const GIT_STATE = "node_modules/.git-state";

const git = (...args: ReadonlyArray<string>) =>
  execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "ignore"],
  });

const digest = (text: string) =>
  createHash("sha256").update(text).digest("hex").slice(0, 16);

const isGitCheckout = () => {
  try {
    return git("rev-parse", "--verify", "HEAD") !== "";
  } catch {
    return false;
  }
};

const find = (
  patterns: ReadonlyArray<string>,
  exclude: ReadonlyArray<string> = [],
) =>
  globSync([...patterns], {
    exclude: ["**/node_modules/**", "**/.git/**", ...exclude],
  })
    .map((file) => file.replaceAll("\\", "/"))
    .sort();

const testTasks = (
  test: NonNullable<UserConfig["test"]>,
  alwaysRun: ReadonlyArray<string>,
) => {
  const index = git("ls-files", "--stage");
  mkdirSync("node_modules", { recursive: true });
  writeFileSync(
    GIT_STATE,
    digest([git("rev-parse", "HEAD"), git("for-each-ref"), index].join("\n")),
  );
  // The cache ignores which files may run as programs, so the host names them.
  const programs = index
    .split("\n")
    .filter((line) => line.startsWith("100755"));
  const paths = programs.map((line) => line.split("\t")[1]).join("\n");
  const host = [
    process.platform,
    process.arch,
    process.versions.bun ?? process.version,
    digest(paths),
  ].join("-");
  const runner = relative(
    process.cwd(),
    fileURLToPath(
      new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url),
    ),
  ).replaceAll("\\", "/");
  const files = find(test.include ?? [], test.exclude);
  const uncached = new Set(find(alwaysRun));
  return {
    ...Object.fromEntries(
      files.map((file) => [
        `test:${file}`,
        {
          command: `TEST_HOST=${host} bun --no-env-file ${runner} ${file}`,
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
 * Name a test file in `alwaysRun` when it depends on something that Vite+ can't record, such as a file outside the
 * project or an answer from the network.
 */
export const cachedTests = (
  config: UserConfig & { readonly test: { readonly include: Array<string> } },
  options: { readonly alwaysRun?: ReadonlyArray<string> } = {},
): UserConfig => {
  // Oxlint ignores .oxlintrc.json when it inherits this variable from vp, so a test that runs it would always pass.
  delete process.env.VP_VERSION;
  // A search for tests lists their folders, and a new test would then count as a change for every other test.
  // oxlint-disable-next-line effecttsgo/process-env -- Vite loads its config outside any Effect
  if (process.env[CACHED_TEST] !== undefined) {
    return { ...config, test: { ...config.test, include: [] } };
  }
  if (!isGitCheckout()) {
    return config;
  }
  return {
    ...config,
    run: {
      ...config.run,
      tasks: {
        ...config.run?.tasks,
        ...testTasks(config.test, options.alwaysRun ?? []),
      },
    },
  };
};
