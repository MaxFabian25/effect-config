#!/usr/bin/env node

// src/effect-tsgo-env.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import * as fs2 from "node:fs";
import { createRequire } from "node:module";
import * as path2 from "node:path";
import { fileURLToPath } from "node:url";

// src/effect-tsgo-hand-off.ts
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

// src/git-env.ts
var GIT_LOCATION_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX"
]);
function gitEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_LOCATION_VARIABLES.has(name)));
}

// src/effect-tsgo-hand-off.ts
var LOCAL_TSC_OPTIONS = new Set("watch w version v help h ? all init showconfig lsp api".split(" "));
var LOCAL_OXLINT_OPTIONS = new Set("--help -h --version -V --lsp --init --fix --fix-suggestions --fix-dangerously --no-ignore".split(" "));
var OXLINT_OPTIONS_WITH_VALUE = new Set("-c --config --tsconfig -A --allow -W --warn -D --deny --ignore-path --ignore-pattern --max-warnings -f --format --debug --threads --report-unused-disable-directives-severity".split(" "));
function possiblePaths(args) {
  return args.flatMap((arg) => {
    if (arg.startsWith("@"))
      return [arg, arg.slice(1)];
    if (!arg.startsWith("-"))
      return [arg];
    if (arg.includes("="))
      return [arg.slice(arg.indexOf("=") + 1)];
    return arg.startsWith("--") ? [] : [arg.slice(2)];
  }).filter((candidate) => candidate.length > 0);
}
function parseProjectRun(args) {
  const [tool = "", ...rest] = args;
  if (tool === "tsc" || tool.startsWith("tsc@")) {
    const options = rest.map((arg) => arg.startsWith("-") ? arg.replace(/^--?/u, "").toLowerCase() : undefined);
    const noEmit = options.lastIndexOf("noemit");
    const writes = noEmit === -1 || rest[noEmit + 1]?.toLowerCase() === "false";
    const local = options.some((option) => option !== undefined && LOCAL_TSC_OPTIONS.has(option));
    return writes || local ? undefined : { targets: [], mentions: possiblePaths(rest) };
  }
  if (tool !== "oxlint")
    return;
  const targets = [];
  let typeAware = false;
  for (let i = 0;i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    const [option = ""] = arg.split("=", 1);
    if (LOCAL_OXLINT_OPTIONS.has(option))
      return;
    if (arg === "--type-aware" || arg === "--type-check")
      typeAware = true;
    else if (OXLINT_OPTIONS_WITH_VALUE.has(arg))
      i += 1;
    else if (!arg.startsWith("-"))
      targets.push(arg);
  }
  return typeAware ? { targets, mentions: possiblePaths(rest) } : undefined;
}
function decide(args, run, facts) {
  if (facts.setting === "malformed") {
    return { kind: "stop", problem: facts.problem };
  }
  if (facts.setting !== "present") {
    return { kind: "run-here", reason: facts.setting };
  }
  const { existing } = facts;
  if (run.targets.length > 0 && run.targets.every((target) => existing.get(target) === "file")) {
    return { kind: "run-here", reason: "names-only-files" };
  }
  if ([...existing.keys()].some((mention) => path.isAbsolute(mention))) {
    return { kind: "run-here", reason: "absolute-path" };
  }
  if (facts.linkedPackages) {
    return { kind: "run-here", reason: "linked-packages" };
  }
  if (!facts.listedByGit) {
    return { kind: "run-here", reason: "not-listed-by-git" };
  }
  return {
    kind: "hand-off",
    argv: [...facts.command, "effect-tsgo", ...args]
  };
}
function errorCode(error) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
function settingFile(env) {
  const configHome = env["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config");
  return path.join(configHome, "effect-config", "hand-off.json");
}
function isWord(value) {
  return typeof value === "string" && value.length > 0;
}
function readSetting(env) {
  if (env["EFFECT_CONFIG_HAND_OFF"] === "off")
    return { setting: "off" };
  const file = settingFile(env);
  let content;
  try {
    content = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return errorCode(error) === "ENOENT" ? { setting: "absent" } : {
      setting: "malformed",
      problem: `effect-tsgo can't read ${file}: ${String(error)}`
    };
  }
  const command = typeof content === "object" && content !== null && "command" in content ? content.command : undefined;
  if (Array.isArray(command) && command.every(isWord)) {
    const [program, ...args] = command;
    if (program !== undefined) {
      return { setting: "present", command: [program, ...args] };
    }
  }
  return {
    setting: "malformed",
    problem: `effect-tsgo can't use ${file}: "command" must be a list with at least one text, and no text may be empty.`
  };
}
function linksPackages(cwd) {
  for (let folder = cwd;; folder = path.dirname(folder)) {
    const packages = path.join(folder, "node_modules");
    if (fs.lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return true;
    }
    if (folder === path.dirname(folder) || fs.existsSync(path.join(folder, ".git"))) {
      return false;
    }
  }
}
function listsAll(cwd, env, paths) {
  const listed = spawnSync("git", [
    "--literal-pathspecs",
    "ls-files",
    "--cached",
    "--others",
    "--exclude-standard",
    "--error-unmatch",
    "--",
    ...paths
  ], { cwd, env: gitEnvironment(env), stdio: "ignore" });
  return listed.status === 0;
}
function readFacts(run, env, cwd) {
  const setting = readSetting(env);
  if (setting.setting !== "present")
    return setting;
  const existing = new Map;
  const realPaths = [fs.realpathSync(cwd)];
  for (const mention of run.mentions) {
    const target = path.resolve(cwd, mention);
    const found = fs.statSync(target, { throwIfNoEntry: false });
    if (found === undefined)
      continue;
    existing.set(mention, found.isDirectory() ? "directory" : "file");
    realPaths.push(fs.realpathSync(target));
  }
  return {
    ...setting,
    existing,
    linkedPackages: linksPackages(cwd),
    listedByGit: listsAll(cwd, env, realPaths)
  };
}
function exitStatus(result) {
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}
function runHandedOff(options) {
  const { args, env, cwd } = options;
  const run = parseProjectRun(args);
  if (run === undefined)
    return;
  const decision = decide(args, run, readFacts(run, env, cwd));
  if (decision.kind === "run-here")
    return;
  if (decision.kind === "stop") {
    process.stderr.write(`${decision.problem}
`);
    return 1;
  }
  const [program, ...rest] = decision.argv;
  const result = spawnSync(program, rest, {
    cwd,
    env: { ...env, EFFECT_CONFIG_HAND_OFF: "off" },
    stdio: "inherit"
  });
  if (errorCode(result.error) === "ENOENT") {
    process.stderr.write(`effect-tsgo runs here, because "${program}" from ${settingFile(env)} isn't installed.
`);
    return;
  }
  return exitStatus(result);
}

// src/effect-tsgo-env.ts
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var TOOLCHAIN_PACKAGES = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
];
function addUniqueDir(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && fs2.existsSync(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = fs2.realpathSync(pkgRoot);
  const candidates = [
    path2.join(realPkgRoot, "node_modules"),
    path2.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs2.existsSync(path2.join(dir, "oxlint")) || fs2.existsSync(path2.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path2.join(dir, ...pkg.split("/"));
      if (!fs2.existsSync(pkgDir))
        continue;
      const realPkgDir = fs2.realpathSync(pkgDir);
      const nestedNodeModules = path2.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path2.dirname(path2.dirname(realPkgDir)) : path2.dirname(realPkgDir);
      if (path2.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot(pkgRoot, cwd) {
  const realCwd = fs2.realpathSync(cwd);
  const realPkgRoot = fs2.realpathSync(pkgRoot);
  const sep2 = path2.sep;
  const marker = `${sep2}node_modules${sep2}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path2.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path2.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath(existing, bundledDirs, delimiter2 = path2.delimiter) {
  const parts = existing === undefined || existing.length === 0 ? [] : existing.split(delimiter2).filter((entry) => entry.length > 0);
  for (const dir of bundledDirs) {
    if (dir.length > 0 && !parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return parts.length === 0 ? undefined : parts.join(delimiter2);
}
function prependRuntimeOption(existing, option, marker) {
  if (existing === undefined || existing.trim().length === 0) {
    return option;
  }
  if (existing.includes(marker)) {
    return existing;
  }
  return `${option} ${existing}`;
}
function extractEffectTsgoBin(pkgJson) {
  if (!isRecord(pkgJson)) {
    throw new Error("@effect/tsgo/package.json root must be a JSON object.");
  }
  const bin = pkgJson["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    return bin;
  }
  if (isRecord(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function runBundledEffectTsgo(options) {
  const here = path2.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path2.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const handedOff = runHandedOff({
    args: options.args,
    env: options.env,
    cwd
  });
  if (handedOff !== undefined)
    return handedOff;
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path2.resolve(path2.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path2.join(here, "effect-tsgo-guard.cjs"),
    path2.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs2.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path2.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  const result = spawnSync2(process.execPath, [tsgoBin, ...options.args], {
    cwd,
    env: nextEnv,
    stdio: "inherit"
  });
  return exitStatus(result);
}

// src/effect-tsgo.ts
var currentEnv = process.env;
process.exitCode = runBundledEffectTsgo({
  entryUrl: import.meta.url,
  args: process.argv.slice(2),
  env: currentEnv
});
