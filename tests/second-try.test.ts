import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { parseCommand, readReport } from "../src/second-try.ts";
import { Sandbox } from "./sandbox.ts";

// These start processes, which a busy computer slows down.
setDefaultTimeout(30_000);

/** A statement that fails only the first time it runs on this computer. */
const failsOnce = (id: string) => `
  const mark = import.meta.dir + "/${id}.mark";
  if (!require("node:fs").existsSync(mark)) {
    require("node:fs").writeFileSync(mark, "");
    throw new Error("first time");
  }`;
const file = (body: string) =>
  `import { beforeAll, describe, expect, test } from "bun:test";\n${body}\n`;

const UNRELIABLE = file(
  `describe("the queue", () => { describe("under load", () => { test("drains", () => {${failsOnce("a")}}); }); });
   test("is sound", () => {});`,
);
const SOUND = file(`test("is sound", () => {});`);
const BROKEN = file(`test("adds", () => { expect(1 + 1).toBe(3); });`);

describe("effect-config test", () => {
  test("a test that passes on the second try is named and does not fail the run", () => {
    using box = new Sandbox({ "a.test.ts": UNRELIABLE, "b.test.ts": SOUND });
    const ran = box.cli(["test", "bun test"], {
      GITHUB_ACTIONS: "true",
      GITHUB_STEP_SUMMARY: `${box.root}/summary.md`,
    });
    expect(ran.exitCode).toBe(0);
    const name = "a.test.ts: the queue > under load > drains";
    expect(ran.output).toContain(`::warning title=Unreliable test::${name}`);
    expect(ran.output).toContain("Ran 2 tests across 1 file.");
    expect(box.read("summary.md")).toContain(
      "- `a.test.ts`: the queue > under load > drains",
    );
    expect(box.read("summary.md")).not.toContain("is sound");
  });

  test("a test that fails twice fails the run, next to an unreliable one", () => {
    using box = new Sandbox({ "a.test.ts": UNRELIABLE, "b.test.ts": BROKEN });
    const ran = box.cli(["test", "bun test"], {
      GITHUB_STEP_SUMMARY: `${box.root}/summary.md`,
    });
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain("Second try for a.test.ts, b.test.ts.");
    expect(box.read("summary.md")).toBe("");
  });

  test("a test that timed out and a beforeAll that failed get a second try", () => {
    using box = new Sandbox({
      "slow.test.ts": file(`test("answers", async () => {
        try {${failsOnce("slow")}} catch { await Bun.sleep(2000); }
      }, 100);`),
      "hook.test.ts": file(
        `beforeAll(() => {${failsOnce("hook")}}); test("is ready", () => {});`,
      ),
    });
    const ran = box.cli(["test", "bun test"]);
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain("- slow.test.ts: answers");
    expect(ran.output).toContain("- hook.test.ts: ");
  });

  test("a file that does not load fails the run, also next to an unreliable test", () => {
    using box = new Sandbox({
      "a.test.ts": UNRELIABLE,
      "load.test.ts": file(failsOnce("load")),
    });
    const ran = box.cli(["test", "bun test"]);
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain(
      "No second try, because something outside a test failed.",
    );
  });

  test("a runner that dies fails the run", () => {
    using box = new Sandbox({
      "a.test.ts": file(`test("dies", () => { process.exit(7); });`),
    });
    const ran = box.cli(["test", "bun test"]);
    expect(ran.exitCode).toBe(7);
    expect(ran.output).toContain("stopped without a report");
  });

  test("follows a script, reruns only the failed file, and runs the rest of the command", () => {
    using box = new Sandbox({
      "package.json": JSON.stringify({
        scripts: { test: "bun --no-env-file test --timeout 4000 ./tests" },
      }),
      "tests/a.test.ts": UNRELIABLE,
      "tests/b.test.ts": SOUND,
      "other/c.test.ts": BROKEN,
    });
    const ran = box.cli(["test", "bun run test && echo $0-finished"]);
    expect(ran.output).toContain("No second try");
    const chained = box.cli(["test", "bun run test && echo finished"]);
    expect(chained.exitCode).toBe(0);
    expect(chained.output).toContain("finished");
    box.remove("tests/a.mark");
    const again = box.cli(["test"]);
    expect(again.exitCode).toBe(0);
    expect(again.output).toContain("Ran 2 tests across 1 file.");
  });

  test("a part that fails stops the command with its exit code", () => {
    using box = new Sandbox({ "a.test.ts": SOUND });
    const ran = box.cli(["test", "bun test && false && echo unreached"]);
    expect(ran.exitCode).toBe(1);
    expect(ran.output).not.toContain("unreached");
  });

  test("a pull request gets no second try for a test file that it changes", () => {
    using box = new Sandbox({ "a.test.ts": UNRELIABLE, "src.ts": "" });
    box.commit();
    const own = box.pullRequest({ "a.test.ts": `${UNRELIABLE}\n` });
    const ran = box.cli(["test", "bun test"], own);
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain("this pull request changes a.test.ts");
  });

  test("a pull request gets one for a test file that it leaves alone", () => {
    using box = new Sandbox({ "a.test.ts": UNRELIABLE, "src.ts": "" });
    box.commit();
    const other = box.pullRequest({ "src.ts": "export {};" });
    const ran = box.cli(["test", "bun test"], other);
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain("drains");
  });

  test("a pull request whose files are unknown gets none", () => {
    using box = new Sandbox({ "a.test.ts": UNRELIABLE });
    const ran = box.cli(["test", "bun test"], {
      GITHUB_EVENT_NAME: "pull_request",
    });
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain("the pull request's files are unknown");
  });
});

describe("parseCommand", () => {
  const scripts = {
    test: "vitest run ./src --project unit",
    all: "bun test && x",
  };
  const parse = (command: string) =>
    parseCommand(command, scripts, (name) => ["src", "tests"].includes(name));

  test("keeps options and drops paths for the second try", () => {
    expect(
      parse("bun --env-file=.env test --timeout 9000 ./tests a*.ts"),
    ).toEqual([
      {
        kind: "tests",
        command: "bun --env-file=.env test --timeout 9000 ./tests a*.ts",
        runner: "bun",
        rerun: "bun --env-file=.env test --timeout 9000",
      },
    ]);
    expect(parse("bun run test")).toEqual([
      {
        kind: "tests",
        command: "bun run test",
        runner: "vitest",
        rerun: "vitest run --project unit",
      },
    ]);
  });

  test("leaves everything else to Bash in one piece", () => {
    for (const command of [
      "out=$(bun run pack) && bun test",
      "cd app && bun test",
      "bun test; true",
      "bun test | tail",
      "bun test || true",
      "bun run all",
      "bun run verify:affected --base abc",
      "bun test --reporter=dots",
      "bunx playwright test",
    ]) {
      expect(parse(command)).toEqual([{ kind: "plain", command }]);
    }
  });
});

describe("readReport for Vitest", () => {
  const report = (errors: number, cases: string) =>
    `<?xml version="1.0"?><testsuites name="vitest tests" tests="2" failures="1" errors="${errors}" time="0.1">${cases}</testsuites>`;
  const failing =
    '<testcase classname="t/a.test.ts" name="outer &gt; x &lt; y" time="1"><failure message="a > b">no</failure></testcase><testcase classname="t/a.test.ts" name="fine" time="1">\n</testcase>';

  test("reads the failed tests", () => {
    expect(readReport("vitest", report(0, failing), "")).toEqual({
      files: new Set(["t/a.test.ts"]),
      failed: [{ file: "t/a.test.ts", name: "outer > x < y" }],
      loose: false,
    });
  });

  test("an unhandled error belongs to no test", () => {
    expect(readReport("vitest", report(1, failing), "").loose).toBe(true);
  });
});
