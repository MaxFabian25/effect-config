/** Runs the one test file that a cached task names: `bun cached-test-file.ts <file>`. */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { createVitest } from "vite-plus/test/node";
import { CACHED_TEST, GIT_STATE, git } from "./cached-tests.ts";

const file = process.argv[2] ?? "";
const checkout = git(".", "rev-parse", "--show-toplevel").trimEnd();
const scratch = mkdtempSync(join(realpathSync(tmpdir()), "cached-test-"));
const trace = join(scratch, "trace");
const bin = join(scratch, "bin");
mkdirSync(trace);
mkdirSync(bin);
process.env[CACHED_TEST] = file;
process.env.GIT_TRACE2_EVENT = trace;
// vp sets this for its tasks. A test that reads what a program prints would then also get colour codes.
delete process.env.FORCE_COLOR;

// A test that gives Git an environment of its own drops the variable above. Such a test still finds this `git` first.
// oxlint-disable-next-line effecttsgo/process-env -- the tests read this process's own environment
const searchPath = (process.env.PATH ?? "").split(delimiter);
const program = searchPath.map((dir) => join(dir, "git")).find(existsSync);
if (program !== undefined) {
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nGIT_TRACE2_EVENT="\${GIT_TRACE2_EVENT:-${trace}}" exec '${program}' "$@"\n`,
    { mode: 0o755 },
  );
  process.env.PATH = [bin, ...searchPath].join(delimiter);
}

// Vitest's own caches would change while other tests run, and each change would count as a change for this test.
const vitest = await createVitest({
  watch: false,
  cache: false,
  fsModuleCache: false,
});
await vitest.standalone();
const { testModules, unhandledErrors } = await vitest.runTestSpecifications([
  vitest.getRootProject().createSpecification(resolve(file)),
]);
await vitest.close();

// Git's trace names the checkout that each command worked in, or cloned. A test that asked about this one depends on its
// Git state, so reading that file makes it an input of the test.
const asked = readdirSync(trace).some((name) =>
  readFileSync(join(trace, name), "utf8").includes(
    JSON.stringify(checkout).slice(1, -1),
  ),
);
rmSync(scratch, { recursive: true, force: true });
if (asked) {
  readFileSync(GIT_STATE);
}

const passed =
  testModules.length > 0 &&
  unhandledErrors.length === 0 &&
  testModules.every(
    (module) => module.ok() && module.children.allTests().next().done !== true,
  );
process.exit(passed ? 0 : 1);
