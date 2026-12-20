#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendNodePath,
  extractEffectTsgoBin,
  resolveBundledNodeModules,
} from "./effect-tsgo-env.ts";

// Forward bundled @effect/tsgo, oxlint, oxlint-tsgolint, and typescript via NODE_PATH
// so isolated workspace linkers resolve the bundled static toolchain without shadowing
// direct project dependencies.
const here = path.dirname(fileURLToPath(import.meta.url));
const pkgRoot = path.resolve(here, "..");
const bundledDirs = resolveBundledNodeModules(pkgRoot);

const requireFromHere = createRequire(import.meta.url);
const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
const tsgoPkgJson: unknown = JSON.parse(
  fs.readFileSync(tsgoPkgJsonPath, "utf8"),
);
const tsgoBin = path.resolve(
  path.dirname(tsgoPkgJsonPath),
  extractEffectTsgoBin(tsgoPkgJson),
);

const currentEnv = process.env;
const nextEnv: NodeJS.ProcessEnv = { ...currentEnv };
const nextNodePath = appendNodePath(currentEnv["NODE_PATH"], bundledDirs);
if (nextNodePath !== undefined) {
  nextEnv["NODE_PATH"] = nextNodePath;
}

const result = spawnSync(
  process.execPath,
  [tsgoBin, ...process.argv.slice(2)],
  {
    env: nextEnv,
    stdio: "inherit",
  },
);

if (result.error !== undefined) {
  throw result.error;
}
if (result.signal !== null) {
  process.kill(process.pid, result.signal);
}
process.exitCode = result.status ?? 1;
