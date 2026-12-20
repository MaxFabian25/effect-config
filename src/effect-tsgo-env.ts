import * as fs from "node:fs";
import * as path from "node:path";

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
