#!/usr/bin/env node

// src/effect-tsgo-env.ts
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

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
function exitStatus(result) {
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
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
  if (dir.length > 0 && !dirs.includes(dir) && fs.existsSync(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = fs.realpathSync(pkgRoot);
  const candidates = [
    path.join(realPkgRoot, "node_modules"),
    path.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs.existsSync(path.join(dir, "oxlint")) || fs.existsSync(path.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path.join(dir, ...pkg.split("/"));
      if (!fs.existsSync(pkgDir))
        continue;
      const realPkgDir = fs.realpathSync(pkgDir);
      const nestedNodeModules = path.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path.dirname(path.dirname(realPkgDir)) : path.dirname(realPkgDir);
      if (path.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot(pkgRoot, cwd) {
  const realCwd = fs.realpathSync(cwd);
  const realPkgRoot = fs.realpathSync(pkgRoot);
  const sep2 = path.sep;
  const marker = `${sep2}node_modules${sep2}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath(existing, bundledDirs, delimiter2 = path.delimiter) {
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
function bundledEffectTsgo(options) {
  const here = path.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path.resolve(path.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path.join(here, "effect-tsgo-guard.cjs"),
    path.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv
  };
}
function runBundledEffectTsgo(options) {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  return exitStatus(spawnSync(command, args, { cwd, env, stdio: "inherit" }));
}

// src/effect-tsgo-hand-off.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import * as fs2 from "node:fs";
import * as os from "node:os";
import * as path2 from "node:path";
function parseProjectCheck(args) {
  const [tool = "", ...rest] = args;
  const paths = [];
  let asked = false;
  if (tool === "tsc" || tool.startsWith("tsc@")) {
    for (let i = 0;i < rest.length; i += 1) {
      const next = rest[i + 1];
      if (rest[i] === "--noEmit")
        asked = true;
      else if ((rest[i] === "-p" || rest[i] === "--project") && next !== undefined && isPath(next)) {
        paths.push(next);
        i += 1;
      } else
        return;
    }
    return asked ? { tool: "tsc", paths } : undefined;
  }
  if (tool !== "oxlint")
    return;
  for (const arg of rest) {
    if (arg === "--type-aware" || arg === "--type-check")
      asked = true;
    else if (isPath(arg))
      paths.push(arg);
    else
      return;
  }
  return asked ? { tool, paths } : undefined;
}
function isPath(arg) {
  return arg.length > 0 && !/^[-@]/u.test(arg) && !path2.isAbsolute(arg);
}
function fitsInCopy(check, cwd, env) {
  const targets = check.paths.map((target) => path2.resolve(cwd, target));
  const kinds = targets.map((target) => fs2.statSync(target, { throwIfNoEntry: false }));
  if (kinds.includes(undefined))
    return false;
  if (check.tool === "oxlint" && targets.length > 0 && kinds.every((kind) => kind?.isFile())) {
    return false;
  }
  const folderOf = (target, i) => kinds[i]?.isDirectory() ? target : path2.dirname(target);
  const folders = [cwd, ...targets.map(folderOf)];
  const configs = folders.flatMap((folder) => [
    path2.join(folder, "tsconfig.json"),
    path2.join(folder, ".oxlintrc.json")
  ]).filter((file) => fs2.existsSync(file));
  const real = targets.map((target) => fs2.realpathSync(target));
  return ![cwd, ...real.map(folderOf)].some(borrowsFiles) && listsAll(cwd, env, [cwd, ...targets, ...real, ...configs]);
}
function borrowsFiles(start) {
  for (let folder = start;; folder = path2.dirname(folder)) {
    const packages = path2.join(folder, "node_modules");
    if (fs2.lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink() || fs2.existsSync(path2.join(folder, ".gitmodules"))) {
      return true;
    }
    if (folder === path2.dirname(folder) || fs2.existsSync(path2.join(folder, ".git"))) {
      return false;
    }
  }
}
function listsAll(cwd, env, paths) {
  const listed = spawnSync2("git", [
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
function errorCode(error) {
  return error instanceof Error && "code" in error ? error.code : undefined;
}
function settingFile(env) {
  const xdg = env["XDG_CONFIG_HOME"] ?? "";
  const configHome = path2.isAbsolute(xdg) ? xdg : path2.join(env["HOME"] || os.homedir(), ".config");
  return path2.join(configHome, "effect-config", "hand-off.json");
}
function isWord(value) {
  return typeof value === "string" && value.length > 0;
}
function readSetting(env) {
  if (env["EFFECT_CONFIG_HAND_OFF"] === "off")
    return { kind: "none" };
  let file;
  let text;
  try {
    file = settingFile(env);
    text = fs2.readFileSync(file, "utf8");
  } catch {
    return { kind: "none" };
  }
  let content;
  try {
    content = JSON.parse(text);
  } catch (error) {
    return {
      kind: "malformed",
      problem: `effect-tsgo can't read ${file}: ${String(error)}`
    };
  }
  const command = typeof content === "object" && content !== null && "command" in content ? content.command : undefined;
  if (Array.isArray(command) && command.every(isWord)) {
    const [program, ...args] = command;
    if (program !== undefined) {
      return { kind: "command", command: [program, ...args] };
    }
  }
  return {
    kind: "malformed",
    problem: `effect-tsgo can't use ${file}: "command" must be a list with at least one text, and no text may be empty.`
  };
}
function exitStatus2(result) {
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
  const check = parseProjectCheck(args);
  if (check === undefined)
    return;
  const setting = readSetting(env);
  if (setting.kind === "none")
    return;
  if (setting.kind === "malformed") {
    process.stderr.write(`${setting.problem}
`);
    return 1;
  }
  if (!fitsInCopy(check, fs2.realpathSync(cwd), env))
    return;
  const [program, ...before] = setting.command;
  const result = spawnSync2(program, [...before, "effect-tsgo", ...args], {
    cwd,
    env: { ...env, EFFECT_CONFIG_HAND_OFF: "off" },
    stdio: "inherit"
  });
  if (errorCode(result.error) === "ENOENT") {
    process.stderr.write(`effect-tsgo runs here, because "${program}" from ${settingFile(env)} isn't installed.
`);
    return;
  }
  return exitStatus2(result);
}

// src/effect-tsgo.ts
var currentEnv = process.env;
var args = process.argv.slice(2);
process.exitCode = runHandedOff({ args, env: currentEnv, cwd: process.cwd() }) ?? runBundledEffectTsgo({ entryUrl: import.meta.url, args, env: currentEnv });
