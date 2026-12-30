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
var GUARDED_PACKAGES = new Set(TOOLCHAIN_PACKAGES);
var TYPESCRIPT_PACKAGES = ["typescript", "@typescript/native"];
var TSRS_REPLACEMENT_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "win32-x64",
  "win32-arm64"
]);
function requireFrom(location) {
  return createRequire(location);
}
function pathExists(target) {
  return fs.existsSync(target);
}
function realPath(target) {
  return fs.realpathSync(target);
}
function safeRealPath(target) {
  try {
    return realPath(target);
  } catch {
    return path.resolve(target);
  }
}
function isWithinDir(candidate, dir) {
  const rel = path.relative(dir, candidate);
  return rel === "" || !rel.startsWith("..") && !path.isAbsolute(rel);
}
function addUniqueDir(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && pathExists(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = realPath(pkgRoot);
  const candidates = [
    path.join(realPkgRoot, "node_modules"),
    path.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (pathExists(path.join(dir, "oxlint")) || pathExists(path.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path.join(dir, ...pkg.split("/"));
      if (!pathExists(pkgDir))
        continue;
      const realPkgDir = realPath(pkgDir);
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
  const realCwd = realPath(cwd);
  const realPkgRoot = realPath(pkgRoot);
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
  const bin = isRecord(pkgJson) ? pkgJson["bin"] : undefined;
  if (isRecord(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function withFewThreads(args) {
  const typed = args.includes("--type-aware") || args.includes("--type-check");
  const chosen = args.some((arg) => /^--threads(?:=|$)/u.test(arg));
  return typed && !chosen ? ["--threads=2", ...args] : args;
}
function parseProxyInvocation(argv) {
  const arg0 = argv[0];
  let tsrsLint;
  if (arg0 === "--tsrs-lint") {
    tsrsLint = { version: undefined };
  } else if (arg0 !== undefined && arg0.startsWith("--tsrs-lint=")) {
    tsrsLint = { version: arg0.slice(12) };
  }
  const [first, ...args] = tsrsLint === undefined ? argv : argv.slice(1);
  if (first === undefined)
    return;
  const sep = first.indexOf("@");
  const tool = sep === -1 ? first : first.slice(0, sep);
  if (tool !== "tsc" && tool !== "tsrs" && tool !== "oxlint" && tool !== "vp") {
    return;
  }
  return {
    tool,
    version: sep === -1 ? undefined : first.slice(sep + 1),
    tsrsLint,
    args
  };
}
function isGlibc() {
  if (process.platform !== "linux")
    return false;
  const reportApi = process.report;
  const report = typeof reportApi?.getReport === "function" ? reportApi.getReport() : undefined;
  return isRecord(report) && isRecord(report["header"]) && typeof report["header"]["glibcVersionRuntime"] === "string";
}
function toRecordOfRecords(value) {
  if (!isRecord(value))
    return;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isRecord(entry))
      out[key] = entry;
  }
  return out;
}
function loadJson(requireFn, filePath) {
  try {
    return requireFn(filePath);
  } catch {
    return;
  }
}
function loadUpstreamManifest(requireFromTsgo, platformDir) {
  const raw = loadJson(requireFromTsgo, path.join(platformDir, "lib", "upstream.json"));
  if (!isRecord(raw) || raw["schemaVersion"] !== 5)
    return;
  const tags = toRecordOfRecords(raw["tags"]);
  const components = toRecordOfRecords(raw["components"]);
  if (tags === undefined || components === undefined)
    return;
  return { tags, components };
}
function selectVersion(upstream, component, requested, installed) {
  const compMap = upstream.components[component];
  const tagMap = upstream.tags[component];
  if (compMap === undefined || tagMap === undefined)
    return;
  if (requested !== undefined) {
    if (requested === "")
      return;
    const tagVal = Object.hasOwn(tagMap, requested) ? tagMap[requested] : undefined;
    const resolved = typeof tagVal === "string" ? tagVal : requested;
    return Object.hasOwn(compMap, resolved) ? resolved : undefined;
  }
  if (installed !== undefined && Object.hasOwn(compMap, installed)) {
    return installed;
  }
  const latest = tagMap["latest"];
  return typeof latest === "string" && Object.hasOwn(compMap, latest) ? latest : undefined;
}
function packagedComponentPath(platformDir, upstream, component, version, fileName) {
  const latestTs = upstream.tags["typescript"]?.["latest"];
  if (component === "typescript" && version === latestTs) {
    return path.join(platformDir, "lib", fileName);
  }
  return path.join(platformDir, "artifacts", component, version, fileName);
}
function toExecutablePath(filePath) {
  return process.platform === "win32" && filePath.length >= 248 ? path.win32.toNamespacedPath(filePath) : filePath;
}
function ensureExecutable(filePath) {
  if (!pathExists(filePath))
    return false;
  if (process.platform === "win32")
    return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    try {
      fs.chmodSync(filePath, 493);
      return true;
    } catch {
      return false;
    }
  }
}
function isTrustedResolution(resolved, realProjectRoot, realBundledDirs) {
  const resolvedAbs = path.resolve(resolved);
  const resolvedReal = safeRealPath(resolved);
  if (realProjectRoot.length > 0 && (isWithinDir(resolvedAbs, realProjectRoot) || isWithinDir(resolvedReal, realProjectRoot))) {
    return true;
  }
  for (const dir of realBundledDirs) {
    if (isWithinDir(resolvedAbs, dir) || isWithinDir(resolvedReal, dir)) {
      return true;
    }
  }
  return false;
}
function readInstalledPkg(packageJsonPath) {
  const parsed = requireFrom(packageJsonPath)(packageJsonPath);
  if (!isRecord(parsed) || typeof parsed["version"] !== "string") {
    throw new Error(`${packageJsonPath} does not contain a version.`);
  }
  const binRaw = parsed["bin"];
  const bin = typeof binRaw === "string" || isRecord(binRaw) ? binRaw : undefined;
  return { packageJsonPath, version: parsed["version"], bin };
}
function nodeModulesAbove(from) {
  const dirs = [];
  for (let dir = from;; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      dirs.push(path.join(dir, "node_modules"));
    }
    if (dir === path.dirname(dir))
      return dirs;
  }
}
function findPackageJson(dirs, pkgName) {
  const found = dirs.map((dir) => path.join(dir, pkgName, "package.json")).find(pathExists);
  return found === undefined ? undefined : realPath(found);
}
function resolvePackage(from, pkgName, nodePath, realProjectRoot, bundledDirs, realBundledDirs) {
  const found = findPackageJson([...nodeModulesAbove(from), ...nodePath], pkgName);
  if (found === undefined)
    return;
  const trusted = !GUARDED_PACKAGES.has(pkgName) || isTrustedResolution(found, realProjectRoot, realBundledDirs);
  return readInstalledPkg(trusted ? found : findPackageJson(bundledDirs, pkgName) ?? found);
}
function packageBinPath(installed, binName) {
  const raw = typeof installed.bin === "string" ? installed.bin : isRecord(installed.bin) ? installed.bin[binName] : undefined;
  if (typeof raw !== "string" || raw.length === 0)
    return;
  return path.resolve(path.dirname(installed.packageJsonPath), raw);
}
function isNativeTypescriptVersion(version) {
  const match = /^\s*(\d+)/u.exec(version);
  return match !== null && Number(match[1]) >= 7;
}
function oxlintPlatformTarget(glibc) {
  const { platform, arch } = process;
  if (arch !== "x64" && arch !== "arm64")
    return;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return;
  }
  const packageTarget = `${platform}-${arch}`;
  const codeTarget = platform === "linux" ? `${packageTarget}-${glibc ? "gnu" : "musl"}` : packageTarget;
  const oxlintTarget = platform === "win32" ? `${codeTarget}-msvc` : codeTarget;
  return {
    oxlintBinding: `oxlint.${oxlintTarget}.node`,
    tsgolintExecutable: platform === "win32" ? "tsgolint.exe" : "tsgolint"
  };
}
function tsrsReplacementPath(platformDir, upstream, version, env, glibc) {
  const { platform, arch } = process;
  if (platform === "linux" && !glibc)
    return;
  const target = platform === "linux" ? `${platform}-${arch}-gnu` : `${platform}-${arch}`;
  if (!TSRS_REPLACEMENT_TARGETS.has(target))
    return;
  const exeName = platform === "win32" ? "tsrs.exe" : "tsrs";
  const overrideDir = env["EFFECT_TSGO_TSRS_DIR"];
  if (overrideDir !== undefined && overrideDir.length > 0) {
    if (!path.isAbsolute(overrideDir))
      return;
  }
  const exe = overrideDir !== undefined && overrideDir.length > 0 ? path.join(overrideDir, version, exeName) : packagedComponentPath(platformDir, upstream, "tsrs", version, exeName);
  if (!pathExists(path.join(path.dirname(exe), "lib.d.ts")))
    return;
  if (!ensureExecutable(exe))
    return;
  return toExecutablePath(exe);
}
function normalizePreload(filePath) {
  const normalized = process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
  return /["\\]/u.test(normalized) ? undefined : normalized;
}
function resolveDirectProxy(options) {
  const invocation = parseProxyInvocation(options.args);
  if (invocation === undefined)
    return;
  const requireFromTsgo = requireFrom(options.tsgoPkgJsonPath);
  const platformPkgName = `@effect/tsgo-${process.platform}-${process.arch}`;
  let platformPkgJsonPath;
  try {
    platformPkgJsonPath = requireFromTsgo.resolve(`${platformPkgName}/package.json`);
  } catch {
    return;
  }
  const platformDir = path.dirname(platformPkgJsonPath);
  const upstream = loadUpstreamManifest(requireFromTsgo, platformDir);
  if (upstream === undefined)
    return;
  const realProjectRoot = safeRealPath(options.projectRoot);
  const realBundledDirs = options.bundledDirs.map(safeRealPath);
  const cwdScope = safeRealPath(options.cwd);
  const nodePath = (options.env["NODE_PATH"] ?? "").split(path.delimiter).filter((dir) => dir.length > 0);
  const findInScope = (scope, pkgName) => resolvePackage(scope, pkgName, nodePath, realProjectRoot, options.bundledDirs, realBundledDirs);
  if (invocation.tool === "tsc") {
    if (invocation.tsrsLint !== undefined)
      return;
    let installedTs;
    if (invocation.version === undefined) {
      for (const pkgName of TYPESCRIPT_PACKAGES) {
        const found = findInScope(cwdScope, pkgName);
        if (found !== undefined && isNativeTypescriptVersion(found.version)) {
          installedTs = found.version;
          break;
        }
      }
    }
    const ver = selectVersion(upstream, "typescript", invocation.version, installedTs);
    if (ver === undefined)
      return;
    const exeName = process.platform === "win32" ? "tsc.exe" : "tsc";
    const exe = packagedComponentPath(platformDir, upstream, "typescript", ver, exeName);
    if (!ensureExecutable(exe))
      return;
    return {
      command: toExecutablePath(exe),
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  const glibc = isGlibc();
  const vitePlusPkg = findInScope(cwdScope, "vite-plus");
  const scopes = vitePlusPkg === undefined ? [cwdScope] : [cwdScope, path.dirname(vitePlusPkg.packageJsonPath)];
  const findInstalledTsrs = (vitePlusFirst) => {
    const ordered = vitePlusFirst ? [...scopes].reverse() : scopes;
    for (const scope of ordered) {
      const found = findInScope(scope, "tsrs");
      if (found !== undefined)
        return found.version;
    }
    return;
  };
  if (invocation.tool === "tsrs") {
    if (invocation.tsrsLint !== undefined)
      return;
    const installedTsrs = invocation.version === undefined ? findInstalledTsrs(false) : undefined;
    const ver = selectVersion(upstream, "tsrs", invocation.version, installedTsrs);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    return {
      command: exe,
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  if (invocation.version !== undefined)
    return;
  if (process.platform === "linux" && !glibc)
    return;
  const target = oxlintPlatformTarget(glibc);
  if (target === undefined)
    return;
  if (invocation.tool === "vp" && vitePlusPkg === undefined)
    return;
  let oxlintPkg;
  let tsgolintPkg;
  for (const scope of scopes) {
    const foundOxlint = findInScope(scope, "oxlint");
    if (foundOxlint !== undefined) {
      oxlintPkg = foundOxlint;
      tsgolintPkg = findInScope(scope, "oxlint-tsgolint");
      break;
    }
  }
  if (oxlintPkg === undefined)
    return;
  const oxlintComp = upstream.components["oxlint"];
  if (oxlintComp === undefined || !Object.hasOwn(oxlintComp, oxlintPkg.version)) {
    return;
  }
  const binding = packagedComponentPath(platformDir, upstream, "oxlint", oxlintPkg.version, target.oxlintBinding);
  if (!pathExists(binding))
    return;
  const installedTsrs = findInstalledTsrs(invocation.tool === "vp");
  const tsrsIsLinter = invocation.tsrsLint === undefined && tsgolintPkg === undefined && installedTsrs !== undefined;
  let tsrsBinary;
  if (installedTsrs !== undefined) {
    const tsrsComp = upstream.components["tsrs"];
    if (tsrsComp !== undefined && Object.hasOwn(tsrsComp, installedTsrs)) {
      tsrsBinary = tsrsReplacementPath(platformDir, upstream, installedTsrs, options.env, glibc);
    }
    if (tsrsIsLinter && tsrsBinary === undefined)
      return;
  }
  let linter;
  if (invocation.tsrsLint !== undefined) {
    if (invocation.tsrsLint.version === "")
      return;
    const ver = selectVersion(upstream, "tsrs", invocation.tsrsLint.version, invocation.tsrsLint.version === undefined ? findInstalledTsrs(false) : undefined);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    linter = { kind: "tsrs", executable: exe };
  } else if (tsrsIsLinter && tsrsBinary !== undefined) {
    linter = { kind: "tsrs", executable: tsrsBinary };
  } else if (tsgolintPkg !== undefined) {
    const tsgolintComp = upstream.components["oxlint-tsgolint"];
    if (tsgolintComp === undefined || !Object.hasOwn(tsgolintComp, tsgolintPkg.version)) {
      return;
    }
    const exe = packagedComponentPath(platformDir, upstream, "oxlint-tsgolint", tsgolintPkg.version, target.tsgolintExecutable);
    if (!ensureExecutable(exe))
      return;
    linter = { kind: "tsgolint", executable: toExecutablePath(exe) };
  }
  let bridgePath;
  try {
    bridgePath = requireFromTsgo.resolve("@effect/tsgo/oxlint-bridge");
  } catch {
    return;
  }
  const normalizedBridge = normalizePreload(bridgePath);
  if (normalizedBridge === undefined)
    return;
  const targetBin = invocation.tool === "vp" ? vitePlusPkg !== undefined ? packageBinPath(vitePlusPkg, "vp") : undefined : packageBinPath(oxlintPkg, "oxlint");
  if (targetBin === undefined)
    return;
  const nextEnv = { ...options.env };
  nextEnv["OXLINT_TSGOLINT_CHECKER_SCHEDULING"] ||= "affinity";
  if (linter !== undefined) {
    delete nextEnv["EFFECT_TSGO_TSGOLINT_MODE"];
    nextEnv["EFFECT_TSGO_TSGOLINT_PATH"] = linter.executable;
    if (linter.kind === "tsrs") {
      nextEnv["EFFECT_TSGO_TSGOLINT_MODE"] = "tsrs";
    }
  }
  nextEnv["EFFECT_TSGO_OXLINT_BINDING"] = binding;
  if (tsrsBinary !== undefined) {
    nextEnv["TSRS_BINARY"] = tsrsBinary;
  }
  nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedBridge}"`, normalizedBridge);
  nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedBridge}"`, normalizedBridge);
  return {
    command: process.execPath,
    args: [
      targetBin,
      ...invocation.tool === "oxlint" ? withFewThreads(invocation.args) : invocation.args
    ],
    cwd: options.cwd,
    env: nextEnv
  };
}
function bundledEffectTsgo(options) {
  const here = path.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = requireFrom(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path.join(here, "effect-tsgo-guard.cjs"),
    path.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find(pathExists);
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = normalizePreload(guardPath);
    if (normalizedGuard !== undefined) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  let direct;
  try {
    direct = resolveDirectProxy({
      args: options.args,
      cwd,
      env: nextEnv,
      bundledDirs,
      projectRoot,
      tsgoPkgJsonPath
    });
  } catch {}
  if (direct !== undefined) {
    return direct;
  }
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path.resolve(path.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv
  };
}
function runBundledEffectTsgo(options) {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  if (process.platform !== "win32" && options.cwd === undefined && typeof process.execve === "function") {
    try {
      process.execve(command, [command, ...args], env);
    } catch {}
  }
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
