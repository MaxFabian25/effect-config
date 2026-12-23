#!/usr/bin/env bun
import { runBundledEffectTsgo } from "./effect-tsgo-env.ts";
import { runHandedOff } from "./effect-tsgo-hand-off.ts";

// Forward bundled @effect/tsgo, oxlint, oxlint-tsgolint, and typescript via NODE_PATH
// so isolated workspace linkers resolve the bundled static toolchain without shadowing
// direct project dependencies.
const currentEnv = process.env;
const args = process.argv.slice(2);
process.exitCode =
  runHandedOff({ args, env: currentEnv, cwd: process.cwd() }) ??
  runBundledEffectTsgo({ entryUrl: import.meta.url, args, env: currentEnv });
