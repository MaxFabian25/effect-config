// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { globSync, mkdirSync, writeFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { fileURLToPath } from "node:url";
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";
var git = (...args) => execFileSync("git", args, {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "ignore"]
});
var digest = (text) => createHash("sha256").update(text).digest("hex").slice(0, 16);
var isGitCheckout = () => {
  try {
    return git("rev-parse", "--verify", "HEAD") !== "";
  } catch {
    return false;
  }
};
var find = (patterns, exclude = []) => globSync([...patterns], {
  exclude: ["**/node_modules/**", "**/.git/**", ...exclude]
}).map((file) => file.replaceAll("\\", "/")).sort();
var testTasks = (test, alwaysRun) => {
  const index = git("ls-files", "--stage");
  mkdirSync("node_modules", { recursive: true });
  writeFileSync(GIT_STATE, digest([git("rev-parse", "HEAD"), git("for-each-ref"), index].join(`
`)));
  const programs = index.split(`
`).filter((line) => line.startsWith("100755"));
  const paths = programs.map((line) => line.split("\t")[1]).join(`
`);
  const host = [
    process.platform,
    process.arch,
    process.versions.bun ?? process.version,
    digest(paths)
  ].join("-");
  const runner = relative(process.cwd(), fileURLToPath(new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url))).replaceAll("\\", "/");
  const files = find(test.include ?? [], test.exclude);
  const uncached = new Set(find(alwaysRun));
  return {
    ...Object.fromEntries(files.map((file) => [
      `test:${file}`,
      {
        command: `TEST_HOST=${host} bun --no-env-file ${runner} ${file}`,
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
var cachedTests = (config, options = {}) => {
  delete process.env.VP_VERSION;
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
        ...testTasks(config.test, options.alwaysRun ?? [])
      }
    }
  };
};
export {
  CACHED_TEST,
  GIT_STATE,
  cachedTests
};
