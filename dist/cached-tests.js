// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readlinkSync, writeFileSync } from "node:fs";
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
var snapshotUpdate = (mode) => {
  if (mode === "all" || mode === "new" || mode === "none")
    return mode;
  throw new Error("Invalid Vitest snapshot update mode.");
};
var isCleanCheckout = (folder) => {
  try {
    git(folder, "rev-parse", "--verify", "HEAD");
    return git(folder, "status", "--porcelain") === "";
  } catch {
    return false;
  }
};
var LIST_START = "__CACHED_TEST_LIST__\x00";
var LIST_END = "\x00__END_CACHED_TEST_LIST__";
var separateFiles = (folder) => {
  const printed = execFileSync("bun", ["--no-env-file", SCRIPT], {
    cwd: folder,
    encoding: "utf8",
    env: { ...process.env, [CACHED_TEST]: "" },
    maxBuffer: 1 << 28,
    stdio: ["ignore", "pipe", "inherit"]
  });
  const startIdx = printed.lastIndexOf(LIST_START);
  const endIdx = printed.lastIndexOf(LIST_END);
  if (startIdx < 0 || endIdx < startIdx + LIST_START.length) {
    throw new Error("Invalid test list from Vitest.");
  }
  const fields = printed.slice(startIdx + LIST_START.length, endIdx).split("\x00");
  const [rawAllowOnly, rawUpdate, ...files] = fields;
  if (rawAllowOnly !== "true" && rawAllowOnly !== "false") {
    throw new Error("Invalid test list from Vitest.");
  }
  return {
    files,
    allowOnly: rawAllowOnly === "true",
    update: snapshotUpdate(rawUpdate)
  };
};
var executableAndLinkState = (checkout) => {
  const files = git(checkout, "ls-files", "-z", "--cached", "--others", "--exclude=node_modules/");
  const state = [];
  for (const file of files.split("\x00")) {
    if (!file)
      continue;
    const path = join(checkout, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat?.isSymbolicLink())
      state.push([file, readlinkSync(path)]);
    else if (stat?.isFile() && (stat.mode & 73) !== 0)
      state.push([file, stat.mode]);
  }
  return digest(JSON.stringify(state));
};
var testTasks = (folder, { files, allowOnly, update }, alwaysRun) => {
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
  const host = [
    process.arch,
    process.versions.bun ?? process.version,
    executableAndLinkState(checkout)
  ].join("-");
  const runner = shellQuote(relative(folder, SCRIPT));
  return {
    ...Object.fromEntries(files.map((file) => [
      `test:${file}`,
      {
        command: `TEST_HOST=${host} bun --no-env-file ${runner} ${shellQuote(file)} ${allowOnly} ${update}`,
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
  const discovery = process.platform === "linux" && isCleanCheckout(folder) ? separateFiles(folder) : undefined;
  const tasks = discovery === undefined || discovery.files.length === 0 ? { "affected-tests": { command: "vp test run", cache: false } } : testTasks(folder, discovery, alwaysRun);
  return {
    ...config,
    run: { ...config.run, tasks: { ...config.run?.tasks, ...tasks } }
  };
};
export {
  CACHED_TEST,
  GIT_STATE,
  cachedTests,
  git,
  snapshotUpdate
};
