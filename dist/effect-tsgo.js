#!/usr/bin/env node
// @bun

// src/effect-tsgo.ts
import { spawnSync } from "child_process";
import * as fs2 from "fs";
import { createRequire } from "module";
import * as path2 from "path";
import { fileURLToPath } from "url";

// src/effect-tsgo-env.ts
import * as fs from "node:fs";
import * as path from "node:path";
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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
  return dirs;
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

// src/effect-tsgo.ts
var here = path2.dirname(fileURLToPath(import.meta.url));
var pkgRoot = path2.resolve(here, "..");
var bundledDirs = resolveBundledNodeModules(pkgRoot);
var requireFromHere = createRequire(import.meta.url);
var tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
var tsgoPkgJson = JSON.parse(fs2.readFileSync(tsgoPkgJsonPath, "utf8"));
var tsgoBin = path2.resolve(path2.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
var currentEnv = process.env;
var nextEnv = { ...currentEnv };
var nextNodePath = appendNodePath(currentEnv["NODE_PATH"], bundledDirs);
if (nextNodePath !== undefined) {
  nextEnv["NODE_PATH"] = nextNodePath;
}
var result = spawnSync(process.execPath, [tsgoBin, ...process.argv.slice(2)], {
  env: nextEnv,
  stdio: "inherit"
});
if (result.error !== undefined) {
  throw result.error;
}
if (result.signal !== null) {
  process.kill(process.pid, result.signal);
}
process.exitCode = result.status ?? 1;
