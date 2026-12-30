import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { exitStatus } from "./effect-tsgo-hand-off.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const TOOLCHAIN_PACKAGES = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo",
] as const;

const GUARDED_PACKAGES = new Set<string>(TOOLCHAIN_PACKAGES);
const TYPESCRIPT_PACKAGES = ["typescript", "@typescript/native"] as const;
const TSRS_REPLACEMENT_TARGETS = new Set<string>([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "win32-x64",
  "win32-arm64",
]);

function requireFrom(location: string): NodeJS.Require {
  return createRequire(location);
}

function pathExists(target: string): boolean {
  return fs.existsSync(target);
}

function realPath(target: string): string {
  return fs.realpathSync(target);
}

function safeRealPath(target: string): string {
  try {
    return realPath(target);
  } catch {
    return path.resolve(target);
  }
}

function isWithinDir(candidate: string, dir: string): boolean {
  const rel = path.relative(dir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function addUniqueDir(dirs: Array<string>, dir: string): void {
  if (dir.length > 0 && !dirs.includes(dir) && pathExists(dir)) {
    dirs.push(dir);
  }
}

export function resolveBundledNodeModules(pkgRoot: string): Array<string> {
  const realPkgRoot = realPath(pkgRoot);
  const candidates = [
    path.join(realPkgRoot, "node_modules"),
    path.dirname(realPkgRoot),
  ];
  const dirs: Array<string> = [];
  for (const dir of candidates) {
    if (
      pathExists(path.join(dir, "oxlint")) ||
      pathExists(path.join(dir, "typescript"))
    ) {
      dirs.push(dir);
    }
  }

  // Also include the real node_modules parent of each bundled toolchain package
  // so platform optional dependencies (such as @oxlint-tsgolint/<platform>,
  // @oxlint/binding-<platform>, and @typescript/typescript-<platform>) under
  // Bun's isolated .bun/ store are always discoverable before ancestor walks.
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path.join(dir, ...pkg.split("/"));
      if (!pathExists(pkgDir)) continue;
      const realPkgDir = realPath(pkgDir);
      const nestedNodeModules = path.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@")
        ? path.dirname(path.dirname(realPkgDir))
        : path.dirname(realPkgDir);
      if (path.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }

  return dirs;
}

export function resolveProjectRoot(pkgRoot: string, cwd: string): string {
  const realCwd = realPath(cwd);
  const realPkgRoot = realPath(pkgRoot);

  // If pkgRoot lives inside a node_modules tree (e.g. <repo>/node_modules/effect-config
  // or <repo>/node_modules/.bun/effect-config@.../node_modules/effect-config),
  // the directory owning the outermost node_modules segment containing it is the project root.
  const sep = path.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path.relative(owner, realCwd);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
      return owner;
    }
  }

  return realCwd;
}

export function appendNodePath(
  existing: string | undefined,
  bundledDirs: ReadonlyArray<string>,
  delimiter: string = path.delimiter,
): string | undefined {
  const parts =
    existing === undefined || existing.length === 0
      ? []
      : existing.split(delimiter).filter((entry) => entry.length > 0);
  for (const dir of bundledDirs) {
    if (dir.length > 0 && !parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return parts.length === 0 ? undefined : parts.join(delimiter);
}

function prependRuntimeOption(
  existing: string | undefined,
  option: string,
  marker: string,
): string {
  if (existing === undefined || existing.trim().length === 0) {
    return option;
  }
  if (existing.includes(marker)) {
    return existing;
  }
  return `${option} ${existing}`;
}

export function extractEffectTsgoBin(pkgJson: unknown): string {
  const bin = isRecord(pkgJson) ? pkgJson["bin"] : undefined;
  if (isRecord(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error(
    "@effect/tsgo/package.json does not declare an effect-tsgo bin entry.",
  );
}

interface ProxyInvocation {
  readonly tool: "tsc" | "tsrs" | "oxlint" | "vp";
  readonly version: string | undefined;
  readonly tsrsLint: { readonly version: string | undefined } | undefined;
  readonly args: ReadonlyArray<string>;
}

interface InstalledPkg {
  readonly packageJsonPath: string;
  readonly version: string;
  readonly bin: string | Record<string, unknown> | undefined;
}

interface UpstreamManifest {
  readonly tags: Record<string, Record<string, unknown>>;
  readonly components: Record<string, Record<string, unknown>>;
}

interface OxlintTarget {
  readonly oxlintBinding: string;
  readonly tsgolintExecutable: string;
}

/**
 * Gives Oxlint's own process two threads for a type-aware lint. Each thread
 * keeps memory of its own, and most of the time goes to tsgolint, which is
 * another process with its own threads.
 */
function withFewThreads(args: ReadonlyArray<string>): ReadonlyArray<string> {
  const typed = args.includes("--type-aware") || args.includes("--type-check");
  const chosen = args.some((arg) => /^--threads(?:=|$)/u.test(arg));
  return typed && !chosen ? ["--threads=2", ...args] : args;
}

function parseProxyInvocation(
  argv: ReadonlyArray<string>,
): ProxyInvocation | undefined {
  const arg0 = argv[0];
  let tsrsLint: { readonly version: string | undefined } | undefined;
  if (arg0 === "--tsrs-lint") {
    tsrsLint = { version: undefined };
  } else if (arg0 !== undefined && arg0.startsWith("--tsrs-lint=")) {
    tsrsLint = { version: arg0.slice(12) };
  }
  const [first, ...args] = tsrsLint === undefined ? argv : argv.slice(1);
  if (first === undefined) return undefined;
  const sep = first.indexOf("@");
  const tool = sep === -1 ? first : first.slice(0, sep);
  if (tool !== "tsc" && tool !== "tsrs" && tool !== "oxlint" && tool !== "vp") {
    return undefined;
  }
  return {
    tool,
    version: sep === -1 ? undefined : first.slice(sep + 1),
    tsrsLint,
    args,
  };
}

function isGlibc(): boolean {
  if (process.platform !== "linux") return false;
  const reportApi = process.report;
  const report: unknown =
    typeof reportApi?.getReport === "function"
      ? reportApi.getReport()
      : undefined;
  return (
    isRecord(report) &&
    isRecord(report["header"]) &&
    typeof report["header"]["glibcVersionRuntime"] === "string"
  );
}

function toRecordOfRecords(
  value: unknown,
): Record<string, Record<string, unknown>> | undefined {
  if (!isRecord(value)) return undefined;
  const out: Record<string, Record<string, unknown>> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isRecord(entry)) out[key] = entry;
  }
  return out;
}

function loadJson(requireFn: NodeJS.Require, filePath: string): unknown {
  try {
    return requireFn(filePath);
  } catch {
    return undefined;
  }
}

function loadUpstreamManifest(
  requireFromTsgo: NodeJS.Require,
  platformDir: string,
): UpstreamManifest | undefined {
  const raw = loadJson(
    requireFromTsgo,
    path.join(platformDir, "lib", "upstream.json"),
  );
  if (!isRecord(raw) || raw["schemaVersion"] !== 5) return undefined;
  const tags = toRecordOfRecords(raw["tags"]);
  const components = toRecordOfRecords(raw["components"]);
  if (tags === undefined || components === undefined) return undefined;
  return { tags, components };
}

function selectVersion(
  upstream: UpstreamManifest,
  component: string,
  requested: string | undefined,
  installed: string | undefined,
): string | undefined {
  const compMap = upstream.components[component];
  const tagMap = upstream.tags[component];
  if (compMap === undefined || tagMap === undefined) return undefined;
  if (requested !== undefined) {
    if (requested === "") return undefined;
    const tagVal = Object.hasOwn(tagMap, requested)
      ? tagMap[requested]
      : undefined;
    const resolved = typeof tagVal === "string" ? tagVal : requested;
    return Object.hasOwn(compMap, resolved) ? resolved : undefined;
  }
  if (installed !== undefined && Object.hasOwn(compMap, installed)) {
    return installed;
  }
  const latest = tagMap["latest"];
  return typeof latest === "string" && Object.hasOwn(compMap, latest)
    ? latest
    : undefined;
}

function packagedComponentPath(
  platformDir: string,
  upstream: UpstreamManifest,
  component: string,
  version: string,
  fileName: string,
): string {
  const latestTs = upstream.tags["typescript"]?.["latest"];
  if (component === "typescript" && version === latestTs) {
    return path.join(platformDir, "lib", fileName);
  }
  return path.join(platformDir, "artifacts", component, version, fileName);
}

function toExecutablePath(filePath: string): string {
  return process.platform === "win32" && filePath.length >= 248
    ? path.win32.toNamespacedPath(filePath)
    : filePath;
}

function ensureExecutable(filePath: string): boolean {
  if (!pathExists(filePath)) return false;
  if (process.platform === "win32") return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    try {
      fs.chmodSync(filePath, 0o755);
      return true;
    } catch {
      return false;
    }
  }
}

function isTrustedResolution(
  resolved: string,
  realProjectRoot: string,
  realBundledDirs: ReadonlyArray<string>,
): boolean {
  const resolvedAbs = path.resolve(resolved);
  const resolvedReal = safeRealPath(resolved);
  if (
    realProjectRoot.length > 0 &&
    (isWithinDir(resolvedAbs, realProjectRoot) ||
      isWithinDir(resolvedReal, realProjectRoot))
  ) {
    return true;
  }
  for (const dir of realBundledDirs) {
    if (isWithinDir(resolvedAbs, dir) || isWithinDir(resolvedReal, dir)) {
      return true;
    }
  }
  return false;
}

/** Throws for a file that can't be read, so that @effect/tsgo's own command reports it. */
function readInstalledPkg(packageJsonPath: string): InstalledPkg {
  const parsed: unknown = requireFrom(packageJsonPath)(packageJsonPath);
  if (!isRecord(parsed) || typeof parsed["version"] !== "string") {
    throw new Error(`${packageJsonPath} does not contain a version.`);
  }
  const binRaw = parsed["bin"];
  const bin =
    typeof binRaw === "string" || isRecord(binRaw) ? binRaw : undefined;
  return { packageJsonPath, version: parsed["version"], bin };
}

/** The `node_modules` folders that Node.js searches from `from`, nearest first. */
function nodeModulesAbove(from: string): Array<string> {
  const dirs: Array<string> = [];
  for (let dir = from; ; dir = path.dirname(dir)) {
    if (path.basename(dir) !== "node_modules") {
      dirs.push(path.join(dir, "node_modules"));
    }
    if (dir === path.dirname(dir)) return dirs;
  }
}

function findPackageJson(
  dirs: ReadonlyArray<string>,
  pkgName: string,
): string | undefined {
  const found = dirs
    .map((dir) => path.join(dir, pkgName, "package.json"))
    .find(pathExists);
  return found === undefined ? undefined : realPath(found);
}

/**
 * Looks on disk only. In a folder without packages, `require.resolve` makes Bun
 * download the package, and it can't see the NODE_PATH that only the child gets.
 */
function resolvePackage(
  from: string,
  pkgName: string,
  nodePath: ReadonlyArray<string>,
  realProjectRoot: string,
  bundledDirs: ReadonlyArray<string>,
  realBundledDirs: ReadonlyArray<string>,
): InstalledPkg | undefined {
  const found = findPackageJson(
    [...nodeModulesAbove(from), ...nodePath],
    pkgName,
  );
  if (found === undefined) return undefined;
  const trusted =
    !GUARDED_PACKAGES.has(pkgName) ||
    isTrustedResolution(found, realProjectRoot, realBundledDirs);
  return readInstalledPkg(
    trusted ? found : (findPackageJson(bundledDirs, pkgName) ?? found),
  );
}

function packageBinPath(
  installed: InstalledPkg,
  binName: string,
): string | undefined {
  const raw =
    typeof installed.bin === "string"
      ? installed.bin
      : isRecord(installed.bin)
        ? installed.bin[binName]
        : undefined;
  if (typeof raw !== "string" || raw.length === 0) return undefined;
  return path.resolve(path.dirname(installed.packageJsonPath), raw);
}

function isNativeTypescriptVersion(version: string): boolean {
  const match = /^\s*(\d+)/u.exec(version);
  return match !== null && Number(match[1]) >= 7;
}

function oxlintPlatformTarget(glibc: boolean): OxlintTarget | undefined {
  const { platform, arch } = process;
  if (arch !== "x64" && arch !== "arm64") return undefined;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return undefined;
  }
  const packageTarget = `${platform}-${arch}`;
  const codeTarget =
    platform === "linux"
      ? `${packageTarget}-${glibc ? "gnu" : "musl"}`
      : packageTarget;
  const oxlintTarget = platform === "win32" ? `${codeTarget}-msvc` : codeTarget;
  return {
    oxlintBinding: `oxlint.${oxlintTarget}.node`,
    tsgolintExecutable: platform === "win32" ? "tsgolint.exe" : "tsgolint",
  };
}

function tsrsReplacementPath(
  platformDir: string,
  upstream: UpstreamManifest,
  version: string,
  env: NodeJS.ProcessEnv,
  glibc: boolean,
): string | undefined {
  const { platform, arch } = process;
  if (platform === "linux" && !glibc) return undefined;
  const target =
    platform === "linux" ? `${platform}-${arch}-gnu` : `${platform}-${arch}`;
  if (!TSRS_REPLACEMENT_TARGETS.has(target)) return undefined;
  const exeName = platform === "win32" ? "tsrs.exe" : "tsrs";
  const overrideDir = env["EFFECT_TSGO_TSRS_DIR"];
  if (overrideDir !== undefined && overrideDir.length > 0) {
    if (!path.isAbsolute(overrideDir)) return undefined;
  }
  const exe =
    overrideDir !== undefined && overrideDir.length > 0
      ? path.join(overrideDir, version, exeName)
      : packagedComponentPath(platformDir, upstream, "tsrs", version, exeName);
  if (!pathExists(path.join(path.dirname(exe), "lib.d.ts"))) return undefined;
  if (!ensureExecutable(exe)) return undefined;
  return toExecutablePath(exe);
}

function normalizePreload(filePath: string): string | undefined {
  const normalized =
    process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
  return /["\\]/u.test(normalized) ? undefined : normalized;
}

function resolveDirectProxy(options: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly bundledDirs: ReadonlyArray<string>;
  readonly projectRoot: string;
  readonly tsgoPkgJsonPath: string;
}):
  | {
      readonly command: string;
      readonly args: ReadonlyArray<string>;
      readonly cwd: string;
      readonly env: NodeJS.ProcessEnv;
    }
  | undefined {
  const invocation = parseProxyInvocation(options.args);
  if (invocation === undefined) return undefined;

  const requireFromTsgo = requireFrom(options.tsgoPkgJsonPath);
  const platformPkgName = `@effect/tsgo-${process.platform}-${process.arch}`;
  let platformPkgJsonPath: string;
  try {
    platformPkgJsonPath = requireFromTsgo.resolve(
      `${platformPkgName}/package.json`,
    );
  } catch {
    return undefined;
  }
  const platformDir = path.dirname(platformPkgJsonPath);
  const upstream = loadUpstreamManifest(requireFromTsgo, platformDir);
  if (upstream === undefined) return undefined;

  const realProjectRoot = safeRealPath(options.projectRoot);
  const realBundledDirs = options.bundledDirs.map(safeRealPath);
  const cwdScope = safeRealPath(options.cwd);
  const nodePath = (options.env["NODE_PATH"] ?? "")
    .split(path.delimiter)
    .filter((dir) => dir.length > 0);

  const findInScope = (scope: string, pkgName: string) =>
    resolvePackage(
      scope,
      pkgName,
      nodePath,
      realProjectRoot,
      options.bundledDirs,
      realBundledDirs,
    );

  if (invocation.tool === "tsc") {
    if (invocation.tsrsLint !== undefined) return undefined;
    let installedTs: string | undefined;
    if (invocation.version === undefined) {
      for (const pkgName of TYPESCRIPT_PACKAGES) {
        const found = findInScope(cwdScope, pkgName);
        if (found !== undefined && isNativeTypescriptVersion(found.version)) {
          installedTs = found.version;
          break;
        }
      }
    }
    const ver = selectVersion(
      upstream,
      "typescript",
      invocation.version,
      installedTs,
    );
    if (ver === undefined) return undefined;
    const exeName = process.platform === "win32" ? "tsc.exe" : "tsc";
    const exe = packagedComponentPath(
      platformDir,
      upstream,
      "typescript",
      ver,
      exeName,
    );
    if (!ensureExecutable(exe)) return undefined;
    return {
      command: toExecutablePath(exe),
      args: invocation.args,
      cwd: options.cwd,
      env: options.env,
    };
  }

  const glibc = isGlibc();
  const vitePlusPkg = findInScope(cwdScope, "vite-plus");
  const scopes =
    vitePlusPkg === undefined
      ? [cwdScope]
      : [cwdScope, path.dirname(vitePlusPkg.packageJsonPath)];

  const findInstalledTsrs = (vitePlusFirst: boolean): string | undefined => {
    const ordered = vitePlusFirst ? [...scopes].reverse() : scopes;
    for (const scope of ordered) {
      const found = findInScope(scope, "tsrs");
      if (found !== undefined) return found.version;
    }
    return undefined;
  };

  if (invocation.tool === "tsrs") {
    if (invocation.tsrsLint !== undefined) return undefined;
    const installedTsrs =
      invocation.version === undefined ? findInstalledTsrs(false) : undefined;
    const ver = selectVersion(
      upstream,
      "tsrs",
      invocation.version,
      installedTsrs,
    );
    if (ver === undefined) return undefined;
    const exe = tsrsReplacementPath(
      platformDir,
      upstream,
      ver,
      options.env,
      glibc,
    );
    if (exe === undefined) return undefined;
    return {
      command: exe,
      args: invocation.args,
      cwd: options.cwd,
      env: options.env,
    };
  }

  // oxlint or vp
  if (invocation.version !== undefined) return undefined;
  if (process.platform === "linux" && !glibc) return undefined;
  const target = oxlintPlatformTarget(glibc);
  if (target === undefined) return undefined;

  if (invocation.tool === "vp" && vitePlusPkg === undefined) return undefined;

  let oxlintPkg: InstalledPkg | undefined;
  let tsgolintPkg: InstalledPkg | undefined;
  for (const scope of scopes) {
    const foundOxlint = findInScope(scope, "oxlint");
    if (foundOxlint !== undefined) {
      oxlintPkg = foundOxlint;
      tsgolintPkg = findInScope(scope, "oxlint-tsgolint");
      break;
    }
  }
  if (oxlintPkg === undefined) return undefined;

  const oxlintComp = upstream.components["oxlint"];
  if (
    oxlintComp === undefined ||
    !Object.hasOwn(oxlintComp, oxlintPkg.version)
  ) {
    return undefined;
  }
  const binding = packagedComponentPath(
    platformDir,
    upstream,
    "oxlint",
    oxlintPkg.version,
    target.oxlintBinding,
  );
  if (!pathExists(binding)) return undefined;

  const installedTsrs = findInstalledTsrs(invocation.tool === "vp");
  const tsrsIsLinter =
    invocation.tsrsLint === undefined &&
    tsgolintPkg === undefined &&
    installedTsrs !== undefined;

  let tsrsBinary: string | undefined;
  if (installedTsrs !== undefined) {
    const tsrsComp = upstream.components["tsrs"];
    if (tsrsComp !== undefined && Object.hasOwn(tsrsComp, installedTsrs)) {
      tsrsBinary = tsrsReplacementPath(
        platformDir,
        upstream,
        installedTsrs,
        options.env,
        glibc,
      );
    }
    if (tsrsIsLinter && tsrsBinary === undefined) return undefined;
  }

  let linter:
    | { readonly kind: "tsgolint" | "tsrs"; readonly executable: string }
    | undefined;
  if (invocation.tsrsLint !== undefined) {
    if (invocation.tsrsLint.version === "") return undefined;
    const ver = selectVersion(
      upstream,
      "tsrs",
      invocation.tsrsLint.version,
      invocation.tsrsLint.version === undefined
        ? findInstalledTsrs(false)
        : undefined,
    );
    if (ver === undefined) return undefined;
    const exe = tsrsReplacementPath(
      platformDir,
      upstream,
      ver,
      options.env,
      glibc,
    );
    if (exe === undefined) return undefined;
    linter = { kind: "tsrs", executable: exe };
  } else if (tsrsIsLinter && tsrsBinary !== undefined) {
    linter = { kind: "tsrs", executable: tsrsBinary };
  } else if (tsgolintPkg !== undefined) {
    const tsgolintComp = upstream.components["oxlint-tsgolint"];
    if (
      tsgolintComp === undefined ||
      !Object.hasOwn(tsgolintComp, tsgolintPkg.version)
    ) {
      return undefined;
    }
    const exe = packagedComponentPath(
      platformDir,
      upstream,
      "oxlint-tsgolint",
      tsgolintPkg.version,
      target.tsgolintExecutable,
    );
    if (!ensureExecutable(exe)) return undefined;
    linter = { kind: "tsgolint", executable: toExecutablePath(exe) };
  }

  let bridgePath: string;
  try {
    bridgePath = requireFromTsgo.resolve("@effect/tsgo/oxlint-bridge");
  } catch {
    return undefined;
  }
  const normalizedBridge = normalizePreload(bridgePath);
  if (normalizedBridge === undefined) return undefined;

  const targetBin =
    invocation.tool === "vp"
      ? vitePlusPkg !== undefined
        ? packageBinPath(vitePlusPkg, "vp")
        : undefined
      : packageBinPath(oxlintPkg, "oxlint");
  if (targetBin === undefined) return undefined;

  const nextEnv: NodeJS.ProcessEnv = { ...options.env };
  // tsgolint has four checkers, and each one works out types for itself. By
  // default any of them lints a file, so with `--type-check` most types are
  // worked out twice. With "affinity", the checker that has a file's types also
  // lints the file.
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
  nextEnv["NODE_OPTIONS"] = prependRuntimeOption(
    nextEnv["NODE_OPTIONS"],
    `--require "${normalizedBridge}"`,
    normalizedBridge,
  );
  nextEnv["BUN_OPTIONS"] = prependRuntimeOption(
    nextEnv["BUN_OPTIONS"],
    `"--preload=${normalizedBridge}"`,
    normalizedBridge,
  );

  return {
    command: process.execPath,
    args: [
      targetBin,
      ...(invocation.tool === "oxlint"
        ? withFewThreads(invocation.args)
        : invocation.args),
    ],
    cwd: options.cwd,
    env: nextEnv,
  };
}

export interface BundledRun {
  readonly entryUrl: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd?: string;
}

/** The command that runs the bundled effect-tsgo with its own toolchain. */
export function bundledEffectTsgo(options: BundledRun): {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
} {
  const here = path.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);

  const requireFromHere = requireFrom(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");

  const nextEnv: NodeJS.ProcessEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }

  const guardCandidates = [
    path.join(here, "effect-tsgo-guard.cjs"),
    path.join(pkgRoot, "dist", "effect-tsgo-guard.cjs"),
  ];
  const guardPath = guardCandidates.find(pathExists);
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = normalizePreload(guardPath);
    if (normalizedGuard !== undefined) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(
        path.delimiter,
      );
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(
        nextEnv["NODE_OPTIONS"],
        `--require "${normalizedGuard}"`,
        normalizedGuard,
      );
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(
        nextEnv["BUN_OPTIONS"],
        `"--preload=${normalizedGuard}"`,
        normalizedGuard,
      );
    }
  }

  let direct: ReturnType<typeof resolveDirectProxy>;
  try {
    direct = resolveDirectProxy({
      args: options.args,
      cwd,
      env: nextEnv,
      bundledDirs,
      projectRoot,
      tsgoPkgJsonPath,
    });
  } catch {
    // @effect/tsgo's own command reports what can't be read.
  }
  if (direct !== undefined) {
    return direct;
  }

  const tsgoPkgJson: unknown = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path.resolve(
    path.dirname(tsgoPkgJsonPath),
    extractEffectTsgoBin(tsgoPkgJson),
  );

  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv,
  };
}

export function runBundledEffectTsgo(options: BundledRun): number {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  if (
    process.platform !== "win32" &&
    options.cwd === undefined &&
    typeof process.execve === "function"
  ) {
    try {
      process.execve(command, [command, ...args], env);
    } catch {
      // Fall through to spawnSync when execve is unavailable or fails.
    }
  }
  return exitStatus(spawnSync(command, args, { cwd, env, stdio: "inherit" }));
}
