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
import { delimiter, join as join2, relative as relative2, resolve } from "node:path";
import { createVitest } from "vite-plus/test/node";

// src/cached-tests.ts
import { execFileSync } from "node:child_process";
import { dirname, extname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
var CACHED_TEST = "CACHED_TEST";
var GIT_STATE = "node_modules/.git-state";
var SCRIPT = fileURLToPath(new URL(`./cached-test-file${extname(import.meta.url)}`, import.meta.url));
var git = (folder, ...args) => execFileSync("git", ["-C", folder, ...args], {
  encoding: "utf8",
  maxBuffer: 1 << 28,
  stdio: ["ignore", "pipe", "ignore"]
});
var snapshotUpdate = (mode) => {
  if (mode === "all" || mode === "new" || mode === "none")
    return mode;
  throw new Error("Invalid Vitest snapshot update mode.");
};

// src/cached-test-file.ts
process.env.TEST = "true";
process.env.VITEST = "true";
process.env.NODE_ENV ??= "test";
var openVitest = (options) => createVitest({
  watch: false,
  cache: false,
  fsModuleCache: false,
  ...options
});
var list = async () => {
  const vitest = await openVitest();
  const root = vitest.getRootProject();
  const found = await vitest.globTestSpecifications();
  await vitest.close();
  const named = found.every(({ pool, project }) => project === root && pool !== "typescript");
  const files = named ? found.map(({ moduleId }) => moduleId) : [];
  const names = files.map((file) => relative2(process.cwd(), file)).sort();
  const { allowOnly, snapshotOptions } = vitest.config;
  const update = snapshotOptions.updateSnapshot;
  process.stdout.write(`
__CACHED_TEST_LIST__\x00${[String(allowOnly), String(update), ...names].join("\x00")}\x00__END_CACHED_TEST_LIST__
`);
};
var run = async (file, policy) => {
  const checkout = git(".", "rev-parse", "--show-toplevel").trimEnd();
  const scratch = mkdtempSync(join2(realpathSync(tmpdir()), "cached-test-"));
  const trace = join2(scratch, "trace");
  const bin = join2(scratch, "bin");
  mkdirSync(trace);
  mkdirSync(bin);
  process.env[CACHED_TEST] = file;
  process.env.GIT_TRACE2_EVENT = trace;
  delete process.env.FORCE_COLOR;
  const searchPath = (process.env.PATH ?? "").split(delimiter);
  const program = searchPath.map((dir) => join2(dir, "git")).find(existsSync);
  if (program !== undefined) {
    writeFileSync(join2(bin, "git"), `#!/bin/sh
GIT_TRACE2_EVENT="\${GIT_TRACE2_EVENT:-${trace}}" exec '${program}' "$@"
`, { mode: 493 });
    process.env.PATH = [bin, ...searchPath].join(delimiter);
  }
  const vitest = await openVitest(policy);
  await vitest.standalone();
  const { testModules } = await vitest.runTestSpecifications([
    vitest.getRootProject().createSpecification(resolve(file))
  ]);
  await vitest.close();
  const asked = readdirSync(trace).some((name) => readFileSync(join2(trace, name), "utf8").includes(JSON.stringify(checkout).slice(1, -1)));
  rmSync(scratch, { recursive: true, force: true });
  if (asked)
    readFileSync(GIT_STATE);
  process.exit(testModules.length === 0 ? 1 : undefined);
};
var [file, allowOnly, update] = process.argv.slice(2);
if (file === undefined)
  await list();
else {
  if (allowOnly !== "true" && allowOnly !== "false")
    throw new Error("Invalid Vitest allowOnly setting.");
  await run(file, {
    allowOnly: allowOnly === "true",
    update: snapshotUpdate(update)
  });
}
