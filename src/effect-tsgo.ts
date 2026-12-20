#!/usr/bin/env bun
import { runBundledEffectTsgo } from "./effect-tsgo-env.ts";

// Forward bundled @effect/tsgo, oxlint, oxlint-tsgolint, and typescript via NODE_PATH
// so isolated workspace linkers resolve the bundled static toolchain without shadowing
// direct project dependencies.
const currentEnv = process.env;
process.exitCode = runBundledEffectTsgo({
  entryUrl: import.meta.url,
  args: process.argv.slice(2),
  env: currentEnv,
});
