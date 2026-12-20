import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  return dirs;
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

export function runBundledEffectTsgo(options: {
  readonly entryUrl: string;
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
}): number {
  const here = path.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path.resolve(here, "..");
  const bundledDirs = resolveBundledNodeModules(pkgRoot);

  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson: unknown = JSON.parse(
    fs.readFileSync(tsgoPkgJsonPath, "utf8"),
  );
  const tsgoBin = path.resolve(
    path.dirname(tsgoPkgJsonPath),
    extractEffectTsgoBin(tsgoPkgJson),
  );

  const nextEnv: NodeJS.ProcessEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }

  const result = spawnSync(process.execPath, [tsgoBin, ...options.args], {
    env: nextEnv,
    stdio: "inherit",
  });

  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}
