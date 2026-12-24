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

function addUniqueDir(dirs: Array<string>, dir: string): void {
  if (dir.length > 0 && !dirs.includes(dir) && fs.existsSync(dir)) {
    dirs.push(dir);
  }
}

export function resolveBundledNodeModules(pkgRoot: string): Array<string> {
  const realPkgRoot = fs.realpathSync(pkgRoot);
  const candidates = [
    path.join(realPkgRoot, "node_modules"),
    path.dirname(realPkgRoot),
  ];
  const dirs: Array<string> = [];
  for (const dir of candidates) {
    if (dirs.includes(dir)) continue;
    if (
      fs.existsSync(path.join(dir, "oxlint")) ||
      fs.existsSync(path.join(dir, "typescript"))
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
      if (!fs.existsSync(pkgDir)) continue;
      const realPkgDir = fs.realpathSync(pkgDir);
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
  const realCwd = fs.realpathSync(cwd);
  const realPkgRoot = fs.realpathSync(pkgRoot);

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
  throw new Error(
    "@effect/tsgo/package.json does not declare an effect-tsgo bin entry.",
  );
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

  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson: unknown = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path.resolve(
    path.dirname(tsgoPkgJsonPath),
    extractEffectTsgoBin(tsgoPkgJson),
  );

  const nextEnv: NodeJS.ProcessEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }

  const guardCandidates = [
    path.join(here, "effect-tsgo-guard.cjs"),
    path.join(pkgRoot, "dist", "effect-tsgo-guard.cjs"),
  ];
  const guardPath = guardCandidates.find((candidate) =>
    fs.existsSync(candidate),
  );
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard =
      process.platform === "win32"
        ? guardPath.replaceAll("\\", "/")
        : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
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

  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv,
  };
}

export function runBundledEffectTsgo(options: BundledRun): number {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  return exitStatus(spawnSync(command, args, { cwd, env, stdio: "inherit" }));
}
