// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { globSync } from "tinyglobby";
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";
var OTHER_SEARCHES = [
  "dir",
  "includeSource",
  "projects",
  "root",
  "typecheck"
];
var git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "ignore"]
});
var digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
var shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
var hasCommit = (folder) => {
  try {
    return git(folder, "rev-parse", "--verify", "HEAD") !== "";
  } catch {
    return false;
  }
};
var find = (folder, patterns, ignore = ["**/node_modules/**", "**/.git/**"]) => globSync([...patterns], {
  cwd: folder,
  dot: true,
  expandDirectories: false,
  ignore: [...ignore]
}).sort();
var separateFiles = (folder, config) => {
  const test = config.test ?? {};
  return process.platform === "linux" && hasCommit(folder) && config.root === undefined && OTHER_SEARCHES.every((name) => test[name] === undefined) ? find(folder, test.include ?? [], test.exclude) : [];
};
var testTasks = (folder, files, alwaysRun) => {
  const checkout = git(folder, "rev-parse", "--show-toplevel").trimEnd();
  const index = git(checkout, "ls-files", "--stage");
  const state = join(folder, GIT_STATE);
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(state, digest([
    git(checkout, "rev-parse", "HEAD"),
    git(checkout, "for-each-ref"),
    index
  ].join(`
`)));
  const programs = index.split(`
`).filter((line) => line.startsWith("100755")).map((line) => line.split("\t")[1]);
  const host = [
    process.arch,
    process.versions.bun ?? process.version,
    digest(programs.join(`
`))
  ].join("-");
  const runner = relative(folder, fileURLToPath(new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url)));
  const uncached = new Set(alwaysRun.flatMap((pattern) => {
    const found = find(folder, [pattern]);
    if (found.length === 0) {
      throw new Error(`alwaysRun: no file matches "${pattern}".`);
    }
    return found;
  }));
  return {
    ...Object.fromEntries(files.map((file) => [
      `test:${file}`,
      {
        command: `TEST_HOST=${host} bun --no-env-file ${shellQuote(runner)} ${shellQuote(file)}`,
        cache: uncached.has(file) ? false : { input: [{ auto: true }], output: [] }
      }
    ])),
    "affected-tests": {
      command: "bun --version",
      cache: false,
      dependsOn: files.map((file) => `test:${file}`)
    }
  };
};
var cachedTests = (config, { folder, alwaysRun = [] }) => {
  delete process.env.VP_VERSION;
  if (process.env[CACHED_TEST] !== undefined) {
    return { ...config, test: { ...config.test, include: [] } };
  }
  const files = separateFiles(folder, config);
  const tasks = files.length === 0 ? { "affected-tests": { command: "vp test run", cache: false } } : testTasks(folder, files, alwaysRun);
  return {
    ...config,
    run: { ...config.run, tasks: { ...config.run?.tasks, ...tasks } }
  };
};
export {
  CACHED_TEST,
  GIT_STATE,
  cachedTests,
  git
};
