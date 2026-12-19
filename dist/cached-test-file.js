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
import { delimiter, join, resolve, sep } from "node:path";
import { createVitest } from "vite-plus/test/node";

// src/cached-tests.ts
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";

// src/cached-test-file.ts
var file = process.argv[2] ?? "";
var root = realpathSync(process.cwd());
var scratch = mkdtempSync(join(realpathSync(tmpdir()), "cached-test-"));
var trace = join(scratch, "trace");
var bin = join(scratch, "bin");
mkdirSync(trace);
mkdirSync(bin);
process.env[CACHED_TEST] = file;
process.env.GIT_TRACE2_EVENT = trace;
delete process.env.FORCE_COLOR;
var searchPath = (process.env.PATH ?? "").split(delimiter);
var git = searchPath.map((dir) => join(dir, "git")).find(existsSync);
if (git !== undefined) {
  writeFileSync(join(bin, "git"), `#!/bin/sh
GIT_TRACE2_EVENT="\${GIT_TRACE2_EVENT:-${trace}}" exec '${git}' "$@"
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
var worktrees = readdirSync(trace).flatMap((name) => [
  ...readFileSync(join(trace, name), "utf8").matchAll(/"event":"def_repo".*"worktree":("(?:[^"\\]|\\.)*")/gu)
].map((match) => String(JSON.parse(match[1] ?? '""'))));
rmSync(scratch, { recursive: true, force: true });
if (worktrees.some((path) => `${root}${sep}`.startsWith(`${path}${sep}`))) {
  readFileSync(GIT_STATE);
}
var passed = testModules.length > 0 && unhandledErrors.length === 0 && testModules.every((module) => module.ok() && module.children.allTests().next().done !== true);
process.exit(passed ? 0 : 1);
