// src/cached-test-file.ts
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createVitest } from "vite-plus/test/node";

// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { globSync } from "tinyglobby";
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";
var git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "ignore"]
});

// src/cached-test-file.ts
var file = process.argv[2] ?? "";
var checkout = git(".", "rev-parse", "--show-toplevel").trimEnd();
var scratch = mkdtempSync(join(realpathSync(tmpdir()), "cached-test-"));
var trace = join(scratch, "trace");
var bin = join(scratch, "bin");
mkdirSync(trace);
mkdirSync(bin);
process.env[CACHED_TEST] = file;
process.env.GIT_TRACE2_EVENT = trace;
delete process.env.FORCE_COLOR;
var searchPath = (process.env.PATH ?? "").split(delimiter);
var program = searchPath.map((dir) => join(dir, "git")).find(existsSync);
if (program !== undefined) {
  writeFileSync(join(bin, "git"), `#!/bin/sh
GIT_TRACE2_EVENT="\${GIT_TRACE2_EVENT:-${trace}}" exec '${program}' "$@"
`, { mode: 493 });
  process.env.PATH = [bin, ...searchPath].join(delimiter);
}
var vitest = await createVitest({
  watch: false,
  cache: false,
  fsModuleCache: false
});
await vitest.standalone();
var { testModules, unhandledErrors } = await vitest.runTestSpecifications([
  vitest.getRootProject().createSpecification(resolve(file))
]);
await vitest.close();
var asked = readdirSync(trace).some((name) => readFileSync(join(trace, name), "utf8").includes(JSON.stringify(checkout).slice(1, -1)));
rmSync(scratch, { recursive: true, force: true });
if (asked) {
  readFileSync(GIT_STATE);
}
var passed = testModules.length > 0 && unhandledErrors.length === 0 && testModules.every((module) => module.ok() && module.children.allTests().next().done !== true);
process.exit(passed ? 0 : 1);
