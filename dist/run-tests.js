#!/usr/bin/env node
// @bun

// src/run-tests.ts
import { spawnSync } from "child_process";
var currentEnv = process.env;
var mode = currentEnv["NODE_ENV"] ?? "test";
var inheritedOptions = currentEnv["BUN_TEST_OPTIONS"] || currentEnv["BUN_OPTIONS"];
var nextEnv = {
  ...currentEnv,
  BUN_TEST_CALLER_MODE: mode,
  BUN_OPTIONS: "--no-env-file",
  NODE_ENV: mode
};
if (inheritedOptions === undefined)
  delete nextEnv["BUN_TEST_OPTIONS"];
else
  nextEnv["BUN_TEST_OPTIONS"] = inheritedOptions;
var bunBin = typeof process.versions["bun"] === "string" ? process.execPath : "bun";
var result = spawnSync(bunBin, ["--bun", "vp", "test", "run", ...process.argv.slice(2)], {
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
