/**
 * Runs one file with `bun cached-test-file.ts <file> <allowOnly> <update>`.
 * Without a file it prints Vitest's settings and the files that can each have a task.
 */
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
import { delimiter, join, relative, resolve } from "node:path";
import { createVitest } from "vite-plus/test/node";
import { CACHED_TEST, GIT_STATE, git, snapshotUpdate } from "./cached-tests.ts";

// Vitest's own command sets these three before it reads the config.
process.env.TEST = "true";
process.env.VITEST = "true";
process.env.NODE_ENV ??= "test";

interface TestPolicy {
  readonly allowOnly: boolean;
  readonly update: ReturnType<typeof snapshotUpdate>;
}

// Vitest's own caches would change while other tests run, and each change would count as a change for this test.
const openVitest = (options?: TestPolicy) =>
  createVitest({
    watch: false,
    cache: false,
    fsModuleCache: false,
    ...options,
  });

const list = async () => {
  const vitest = await openVitest();
  const root = vitest.getRootProject();
  const found = await vitest.globTestSpecifications();
  await vitest.close();
  // A file of another project, or a type test, needs more than its name to run. The whole suite runs then.
  const named = found.every(
    ({ pool, project }) => project === root && pool !== "typescript",
  );
  const files = named ? found.map(({ moduleId }) => moduleId) : [];
  const names = files.map((file) => relative(process.cwd(), file)).sort();
  const { allowOnly, snapshotOptions } = vitest.config;
  const update = snapshotOptions.updateSnapshot;
  process.stdout.write(
    `\n__CACHED_TEST_LIST__\0${[String(allowOnly), String(update), ...names].join("\0")}\0__END_CACHED_TEST_LIST__\n`,
  );
};

const run = async (file: string, policy: TestPolicy) => {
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

  // Cached tasks can lose the provider flags that Vitest used to detect CI during discovery.
  const vitest = await openVitest(policy);
  await vitest.standalone();
  const { testModules } = await vitest.runTestSpecifications([
    vitest.getRootProject().createSpecification(resolve(file)),
  ]);
  await vitest.close();

  // Git's trace names the checkout that each command worked in, or cloned. A test that asked about this one depends on
  // its Git state, so reading that file makes it an input of the test.
  const asked = readdirSync(trace).some((name) =>
    readFileSync(join(trace, name), "utf8").includes(
      JSON.stringify(checkout).slice(1, -1),
    ),
  );
  rmSync(scratch, { recursive: true, force: true });
  if (asked) readFileSync(GIT_STATE);

  // Vitest has set the exit status of the run by now, also for an error outside a test.
  process.exit(testModules.length === 0 ? 1 : undefined);
};

const [file, allowOnly, update] = process.argv.slice(2);
if (file === undefined) await list();
else {
  if (allowOnly !== "true" && allowOnly !== "false")
    throw new Error("Invalid Vitest allowOnly setting.");
  await run(file, {
    allowOnly: allowOnly === "true",
    update: snapshotUpdate(update),
  });
}
