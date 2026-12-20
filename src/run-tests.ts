#!/usr/bin/env bun
import { spawnSync } from "node:child_process";

// Defer Bun's file loading and preloads to the Vitest workers.
const currentEnv = process.env;
const mode = currentEnv["NODE_ENV"] ?? "test";
const inheritedOptions =
  currentEnv["BUN_TEST_OPTIONS"] || currentEnv["BUN_OPTIONS"];

const nextEnv: NodeJS.ProcessEnv = {
  ...currentEnv,
  BUN_TEST_CALLER_MODE: mode,
  BUN_OPTIONS: "--no-env-file",
  NODE_ENV: mode,
};
if (inheritedOptions === undefined) delete nextEnv["BUN_TEST_OPTIONS"];
else nextEnv["BUN_TEST_OPTIONS"] = inheritedOptions;

const bunBin =
  typeof process.versions["bun"] === "string" ? process.execPath : "bun";

const result = spawnSync(
  bunBin,
  ["--bun", "vp", "test", "run", ...process.argv.slice(2)],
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
