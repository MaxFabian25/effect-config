import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as path from "node:path";
import { parseCommand, passedIn, readReport } from "../src/second-try.ts";
import { Sandbox } from "./sandbox.ts";
import { evaluate, readWorkflow } from "./workflow.ts";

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
    // First the failed file alone, then everything.
    expect(ran.output).toContain("Ran 2 tests across 1 file.");
    expect(ran.output.match(/Ran 3 tests across 2 files/gu)).toHaveLength(2);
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
    expect(ran.output).toContain(
      "Not passed on the second try:\n- b.test.ts: adds\n",
    );
    expect(ran.output).not.toContain("the whole command runs once more");
    expect(box.read("summary.md")).toBe("");
  });

  describe("a real failure that the unreliable test hid the first time fails the run", () => {
    test("a file that --bail did not reach", () => {
      using box = new Sandbox({ "a.test.ts": UNRELIABLE, "b.test.ts": BROKEN });
      expect(box.cli(["test", "bun test --bail"]).exitCode).toBe(1);
    });

    test("a posttest script", () => {
      using box = new Sandbox({
        "package.json": JSON.stringify({
          scripts: { test: "bun test", posttest: "exit 9" },
        }),
        "a.test.ts": UNRELIABLE,
      });
      expect(box.cli(["test", "bun run test"]).exitCode).toBe(9);
    });

    test("too little coverage", () => {
      using box = new Sandbox({
        "bunfig.toml": "[test]\ncoverageThreshold = 0.9\n",
        "src.ts":
          "export const used = () => 1;\nexport const unused = () => {\n  const a = 1;\n  const b = 2;\n  return a + b;\n};\n",
        "a.test.ts": UNRELIABLE,
        "b.test.ts": `import { used } from "./src.ts";\n${file('test("uses", () => { expect(used()).toBe(1); });')}`,
      });
      const ran = box.cli(["test", "bun test --coverage"]);
      expect(ran.output).toContain("the whole command runs once more");
      expect(ran.exitCode).toBe(1);
    });
  });

  test("a test that is skipped the second time has not passed", () => {
    using box = new Sandbox({
      "a.test.ts": file(`
        const ran = require("node:fs").existsSync(import.meta.dir + "/skip.mark");
        test.skipIf(ran)("adds", () => {${failsOnce("skip")}});
        test("is sound", () => {});`),
    });
    const ran = box.cli(["test", "bun test"]);
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain("second try:\n- a.test.ts: adds");
  });

  test("a helper that a test leaves running does not hold the command", () => {
    using box = new Sandbox({
      "a.test.ts": file(
        `test("starts", () => { Bun.spawn(["sleep", "25"], { stdio: ["ignore", "inherit", "inherit"] }).unref(); });`,
      ),
    });
    const start = performance.now();
    const ran = box.run(
      [
        "bash",
        "-c",
        '"$@" > out.txt 2>&1',
        "bash",
        process.execPath,
        "--no-env-file",
        path.resolve(import.meta.dir, "../src/bin.ts"),
        "test",
        "bun test",
      ],
      {},
    );
    expect(ran.exitCode).toBe(0);
    expect(box.read("out.txt")).toContain("1 pass");
    expect(performance.now() - start).toBeLessThan(20_000);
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
    expect(ran.output).toContain("- hook.test.ts: (setup)");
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

  test("also when the runner names that file from another folder", () => {
    const report = `<testsuites errors="0"><testcase classname="a.test.ts" name="adds"><failure/></testcase></testsuites>`;
    using box = new Sandbox({
      "app/a.test.ts": "",
      "node_modules/.bin/vitest": `#!/usr/bin/env bash\nfor word in "$@"; do case "$word" in --outputFile.junit=*) echo '${report}' > "${"$"}{word#*=}";; esac; done\nexit 1\n`,
    });
    box.run(["chmod", "+x", "node_modules/.bin/vitest"]);
    box.commit();
    const own = box.pullRequest({ "app/a.test.ts": "// changed" });
    const ran = box.cli(["test", "vitest run --root app"], own);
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
    // The folder src is the value of an option here.
    const [step] = parse("vitest run tests --root src a.test.ts");
    expect(step).toMatchObject({ rerun: "vitest run --root src a.test.ts" });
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
      tests: [
        { file: "t/a.test.ts", name: "outer > x < y", result: "failed" },
        { file: "t/a.test.ts", name: "fine", result: "passed" },
      ],
      loose: false,
    });
  });

  test("an unhandled error belongs to no test", () => {
    expect(readReport("vitest", report(1, failing), "").loose).toBe(true);
    // Vitest 3 and 4 only print it.
    const printed = "\u001B[31m⎯⎯⎯⎯⎯⎯\u001B[39m Unhandled Errors ⎯⎯⎯⎯⎯⎯\n";
    expect(readReport("vitest", report(0, failing), printed).loose).toBe(true);
  });
});

describe("passedIn", () => {
  const passes = (name: string, ...tests: ReadonlyArray<[string, string]>) =>
    passedIn(
      readReport(
        "vitest",
        `<testsuites errors="0">${tests
          .map(
            ([test, body]) =>
              `<testcase classname="a.test.ts" name="${test}">${body}</testcase>`,
          )
          .join("")}</testsuites>`,
        "",
      ),
      { file: "a.test.ts", name },
    );

  test("asks for the test itself", () => {
    expect(passes("adds", ["adds", ""])).toBe(true);
    expect(passes("adds", ["adds", "<skipped/>"])).toBe(false);
    expect(passes("adds", ["subtracts", ""])).toBe(false);
    expect(passes("adds")).toBe(false);
    // Two tests can have one name.
    expect(passes("adds", ["adds", ""], ["adds", "<skipped/>"])).toBe(false);
  });

  test("asks for a test behind a hook, which is in the report only when it fails", () => {
    expect(passes("sums", ["sums > adds", ""])).toBe(true);
    expect(passes("sums", ["sums > adds", "<skipped/>"])).toBe(false);
    expect(passes("sums > (setup)", ["other > adds", ""])).toBe(false);
    expect(passes("(setup)", ["adds", ""], ["later", "<skipped/>"])).toBe(true);
    expect(passes("(setup)", ["later", "<skipped/>"])).toBe(false);
  });
});

describe("the concurrency group in ci.yml", () => {
  const group = String(readWorkflow("ci.yml").concurrency?.["group"]);
  const groupOf = (run_attempt: string, run_id: string) =>
    evaluate(group.slice(group.indexOf("$")), {
      github: { run_attempt, run_id, ref: "refs/heads/main" },
    });

  test("keeps a run that someone starts again from dropping the one that waits", () => {
    expect(groupOf("1", "7")).toBe("refs/heads/main");
    expect(groupOf("2", "7")).toBe("7");
  });

  test("is the one in the README", async () => {
    const readme = await Bun.file(
      path.resolve(import.meta.dir, "../README.md"),
    ).text();
    expect(readme).toContain(`  group: ${group}\n`);
  });
});
