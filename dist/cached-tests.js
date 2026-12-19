// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";
var SCRIPT = fileURLToPath(new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url));
var git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "ignore"]
});
var digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
var shellQuote = (text) => `'${text.replaceAll("'", `'\\''`)}'`;
var isCleanCheckout = (folder) => {
  try {
    git(folder, "rev-parse", "--verify", "HEAD");
    return git(folder, "status", "--porcelain") === "";
  } catch {
    return false;
  }
};
var separateFiles = (folder) => {
  const printed = execFileSync("bun", ["--no-env-file", SCRIPT], {
    cwd: folder,
    encoding: "utf8",
    env: { ...process.env, [CACHED_TEST]: "" },
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"]
  });
  const files = JSON.parse(printed.trimEnd().split(`
`).at(-1) ?? "");
  if (!Array.isArray(files))
    throw new Error("Vitest listed no test files.");
  return files.map(String);
};
var testTasks = (folder, files, alwaysRun) => {
  const unknown = alwaysRun.find((file) => !files.includes(file));
  if (unknown !== undefined) {
    throw new Error(`alwaysRun: Vitest has no test file "${unknown}".`);
  }
  const checkout = git(folder, "rev-parse", "--show-toplevel").trimEnd();
  const state = join(folder, GIT_STATE);
  mkdirSync(dirname(state), { recursive: true });
  writeFileSync(state, digest([
    git(checkout, "rev-parse", "HEAD"),
    git(checkout, "rev-parse", "--symbolic-full-name", "HEAD"),
    git(checkout, "for-each-ref")
  ].join(`
`)));
  const programsAndLinks = git(checkout, "ls-files", "--stage").split(`
`).flatMap((line) => {
    if (line.startsWith("120000"))
      return [line];
    return line.startsWith("100755") ? [line.split("\t")[1]] : [];
  });
  const host = [
    process.arch,
    process.versions.bun ?? process.version,
    process.env.CI === undefined ? "local" : "ci",
    digest(programsAndLinks.join(`
`))
  ].join("-");
  const runner = shellQuote(relative(folder, SCRIPT));
  return {
    ...Object.fromEntries(files.map((file) => [
      `test:${file}`,
      {
        command: `TEST_HOST=${host} bun --no-env-file ${runner} ${shellQuote(file)}`,
        cache: alwaysRun.includes(file) ? false : { input: [{ auto: true }], output: [] }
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
  const cachedTest = process.env[CACHED_TEST];
  if (cachedTest === "")
    return config;
  if (cachedTest !== undefined) {
    return { ...config, test: { ...config.test, include: [] } };
  }
  const files = process.platform === "linux" && isCleanCheckout(folder) ? separateFiles(folder) : [];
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
