import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import manifest from "../package.json" with { type: "json" };
import { BIN, Sandbox } from "./sandbox.ts";
import {
  evaluate,
  readStep,
  readWorkflow,
  WORKFLOWS as WORKFLOW_FOLDER,
} from "./workflow.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** Both workflows that run tests, with the name of their job. */
const WORKFLOWS = [
  ["effect-verify.yml", "effect-verify"],
  ["run-tests.yml", "test"],
] as const;

/** A command that writes down each try and fails the first `times`. */
const failing = (times: number, code = 3) =>
  `echo try >> .git/tries; [ "$(wc -l < .git/tries)" -gt ${times} ] || exit ${code}`;

describe.each(WORKFLOWS)("%s", (workflow, job) => {
  const definition = () => {
    const found = readWorkflow(workflow).jobs[job];
    if (found === undefined) throw new Error(`${workflow} has no job ${job}`);
    return found;
  };
  const runStep = (
    box: Sandbox,
    name: string,
    env: Readonly<Record<string, string>>,
  ) =>
    box.run(["bash", "-e", "-c", readStep(workflow, job, name).run ?? ""], {
      ...readWorkflow(workflow).env,
      GITHUB_STEP_SUMMARY: `${box.root}/.git/summary`,
      ...env,
    });
  const runTests = (
    box: Sandbox,
    TEST_CMD: string,
    env: Readonly<Record<string, string>> = {},
  ) => {
    const ran = runStep(box, "Run test suite", {
      GITHUB_EVENT_NAME: "push",
      BASE_SHA: "",
      TEST_CMD,
      ...env,
    });
    const tries = box.read(".git/tries").split("\n").length - 1;
    return { ...ran, tries, summary: box.read(".git/summary") };
  };

  test("can only read", () => {
    const own = definition().permissions ?? readWorkflow(workflow).permissions;
    expect(own["contents"]).toBe("read");
    expect(new Set(Object.values(own))).toEqual(new Set(["read"]));
  });

  test("leaves no token behind", () => {
    const checkouts =
      definition().steps?.filter(({ uses }) =>
        uses?.startsWith("actions/checkout@"),
      ) ?? [];
    expect(checkouts.length).toBeGreaterThan(0);
    for (const checkout of checkouts) {
      expect(checkout.with?.["persist-credentials"]).toBe(false);
    }
  });

  test("finds a pull request's base only in GitHub's merge commit", () => {
    const step = "Find what the pull request changes";
    using box = new Sandbox({ a: "" });
    const base = box.commit();
    const env = { GITHUB_OUTPUT: `${box.root}/.git/output` };
    const alone = runStep(box, step, env);
    expect(alone.output).toContain("so the full suite runs");
    expect(box.read(".git/output")).toBe("");
    box.pullRequest({ a: "x" });
    expect(runStep(box, step, env).exitCode).toBe(0);
    expect(box.read(".git/output")).toBe(`sha=${base}\n`);
  });

  test("runs the pull request's command only with a base", () => {
    const { TEST_CMD = "" } =
      readStep(workflow, job, "Run test suite").env ?? {};
    const choose = (sha: string, own: string) =>
      evaluate(TEST_CMD, {
        steps: { base: { outputs: { sha } } },
        inputs: { "test-command": "full", "pull-request-test-command": own },
      });
    expect(choose("abc", "some")).toBe("some");
    // A push, a run by hand and a pull request without a base look the same.
    expect(choose("", "some")).toBe("full");
    expect(choose("", "")).toBe("full");
    const condition = readStep(
      workflow,
      job,
      "Find what the pull request changes",
    ).if;
    const asks = (event_name: string, own: string) =>
      evaluate(condition ?? "", {
        github: { event_name },
        inputs: { "pull-request-test-command": own },
      });
    expect(asks("pull_request", "some")).toBe("true");
    expect(asks("pull_request", "")).toBe("false");
    expect(asks("push", "some")).toBe("false");
    expect(asks("workflow_dispatch", "some")).toBe("false");
  });

  test("turns the shared cache off for the full suite and leaves it to a pull request", () => {
    using box = new Sandbox({ a: "" });
    const command = 'echo "remote=${VP_REMOTE_CACHE-unset} base=$BASE_SHA"';
    const run = (BASE_SHA: string) => runTests(box, command, { BASE_SHA });
    expect(run("").output).toContain("remote=off base=\n");
    expect(run("abc").output).toContain("remote=unset base=abc\n");
  });

  describe("a failing test command", () => {
    test("that passes on the second try passes with a warning", () => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const ran = runTests(box, failing(1));
      expect(ran).toMatchObject({ exitCode: 0, tries: 2 });
      expect(ran.output).toContain("::warning title=Unreliable test::");
      expect(ran.summary).toContain("passed on the second try");
    });

    test("that fails again fails with the second exit code", () => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const command = `${failing(1, 3)}; exit 4`;
      expect(runTests(box, command)).toMatchObject({
        exitCode: 4,
        tries: 2,
        summary: "",
      });
    });

    test("fails when only a part of it fails", () => {
      using box = new Sandbox({ a: "" });
      box.commit();
      expect(runTests(box, "false | cat").exitCode).toBe(1);
      const command = `${failing(1)}; false | cat`;
      expect(runTests(box, command).exitCode).toBe(1);
    });

    test("that passes the first time runs once", () => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const ran = runTests(box, failing(0));
      expect(ran).toMatchObject({ exitCode: 0, tries: 1, summary: "" });
      expect(ran.output).not.toContain("::");
    });

    test.each([
      ["a new file", "echo x > new.snap"],
      ["a changed file", "echo x > a"],
    ])("gets no second try after it leaves %s", (_, change) => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const ran = runTests(box, `${change}; ${failing(1)}`);
      expect(ran).toMatchObject({ exitCode: 3, tries: 1, summary: "" });
      expect(ran.output).toContain("the checkout now holds other files");
    });

    test.each([
      ["tests/report.ts", 1],
      ["app/__tests__/a.tsx", 1],
      ["app/src/queue.test.ts", 1],
      ["app/queue_test.go", 1],
      ["scripts/test_report.py", 1],
      ["AppUITests/Launch.swift", 1],
      ["Sources/QueueTests.swift", 1],
      ["tests/æble.ts", 1],
      ['tests/a "quoted" name.ts', 1],
      ["src/latest/queue.ts", 2],
      ["src/contest.py", 2],
      ["src/spec.ts", 2],
    ])("of a pull request that changes %s gets %d", (file, tries) => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const env = box.pullRequest({ [file]: "x" });
      const ran = runTests(box, failing(1), env);
      expect(ran).toMatchObject({ exitCode: tries === 1 ? 3 : 0, tries });
      if (tries === 1) {
        expect(ran.output).toContain(`this pull request changes ${file}.`);
      }
    });

    test.each([
      ["test_new\ncase.py", 1],
      ["test_new\r\ncase.py", 1],
      ["src/mod\ntests/run.txt", 2],
    ])("keeps a line break inside the changed path %j", (file, tries) => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const ran = runTests(box, failing(1), box.pullRequest({ [file]: "x" }));
      expect(ran).toMatchObject({ exitCode: tries === 1 ? 3 : 0, tries });
    });

    test("keeps the first failure if the test path matcher fails", () => {
      using box = new Sandbox({ a: "" });
      box.commit();
      const env = box.pullRequest({ "test_queue.py": "x" });
      const ran = runTests(box, failing(1), { ...env, TEST_FILES: "[" });
      expect(ran).toMatchObject({ exitCode: 3, tries: 1, summary: "" });
    });

    test("gets no second try when one of several changed files is a test, or a test moved away", () => {
      const tries = (files: Record<string, string>, ...removed: string[]) => {
        using box = new Sandbox({ a: "", "tests/old.ts": "some test\n" });
        box.commit();
        return runTests(box, failing(1), box.pullRequest(files, removed)).tries;
      };
      expect(tries({ "src/a.ts": "x", "src/b.ts": "x" })).toBe(2);
      expect(tries({ "src/a.ts": "x", "tests/b.ts": "x" })).toBe(1);
      expect(tries({ "src/z.ts": "some test\n" }, "tests/old.ts")).toBe(1);
    });

    test.each([
      [
        "the commit has one parent, the branch's previous commit",
        (box: Sandbox) => {
          box.write({ a: "x" });
          box.commit();
        },
      ],
      [
        "the checkout lacks the target branch's files",
        (box: Sandbox) => {
          box.pullRequest({ a: "x" });
          const tree = box.git("rev-parse", "HEAD^1^{tree}");
          fs.rmSync(
            `${box.root}/.git/objects/${tree.slice(0, 2)}/${tree.slice(2)}`,
          );
        },
      ],
    ])("gets no second try when %s", (_, change) => {
      using box = new Sandbox({ a: "" });
      box.commit();
      change(box);
      const env = { GITHUB_EVENT_NAME: "pull_request" };
      const ran = runTests(box, failing(1), env);
      expect(ran).toMatchObject({ exitCode: 3, tries: 1 });
      expect(ran.output).toContain("the pull request's files are unknown");
    });
  });

  test("takes CI_RUNNER, but never for a fork's pull request", () => {
    const expression = definition()["runs-on"] ?? "";
    const runner = (input: string, CI_RUNNER: string, from: string) =>
      evaluate(expression, {
        inputs: { "runs-on": input },
        vars: { CI_RUNNER },
        github: {
          repository: "owner/app",
          event:
            from === ""
              ? {}
              : { pull_request: { head: { repo: { full_name: from } } } },
        },
      });
    expect(runner("", "own", "")).toBe("own");
    expect(runner("", "own", "owner/app")).toBe("own");
    expect(runner("", "own", "someone/app")).toBe("ubuntu-latest");
    expect(runner("", "", "")).toBe("ubuntu-latest");
    expect(runner("macos-26", "own", "owner/app")).toBe("macos-26");
  });

  test("limits the steps that test or download apart from the job, which may have to wait", () => {
    expect(definition()["timeout-minutes"]).toBe(
      "${{ inputs.timeout-minutes }}",
    );
    for (const { name = "", "timeout-minutes": limit } of definition().steps ??
      []) {
      if (
        /^Install|^Set up (?:uv|Node|Bun$)|^Audit locked|actionlint/u.test(name)
      )
        expect(limit).toBe(15);
      if (/test suite|have to run|checks whose|^Set up$/u.test(name))
        expect(limit).toBe(
          workflow === "run-tests.yml" || name === "Set up"
            ? "${{ inputs.test-timeout-minutes }}"
            : "${{ fromJSON(env.TEST_STEP_MINUTES || inputs.test-timeout-minutes) }}",
        );
    }
  });
});

describe("the checks whose paths changed", () => {
  const step = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Run the checks whose paths changed",
  );
  const run = (files: Readonly<Record<string, string>>) => {
    using box = new Sandbox(files);
    box.commit();
    fs.mkdirSync(`${box.root}/node_modules/.bin`, { recursive: true });
    fs.symlinkSync(BIN, `${box.root}/node_modules/.bin/effect-config`);
    fs.chmodSync(`${box.root}/bin/node`, 0o755);
    return box.run(["bash", "-e", "-c", step.run ?? ""], {
      ...step.env,
      BASE_SHA: "",
      GITHUB_EVENT_NAME: "push",
      PATH: `${box.root}/bin:${box.env["PATH"] ?? ""}`,
    });
  };
  const files = {
    ".gitignore": "node_modules\n",
    "bin/node": "#!/bin/sh\necho the real node\n",
  };

  test("find the computer's own Node.js", () => {
    const checks = [{ name: "node", paths: ["bin/**"], run: "node" }];
    const ran = run({
      ...files,
      ".effect-checks.json": JSON.stringify({ checks }),
    });
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain("the real node");
  });

  test("are none without a configuration", () => {
    expect(run(files)).toEqual({ exitCode: 0, output: "" });
  });
});

test.each([
  ["Linux", "actionlint_1.7.12_linux_arm64.tar.gz"],
  ["Darwin", "run-actionlint: false"],
])("a %s runner without actionlint gets %s", (system, expected) => {
  const step = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Validate GitHub Actions workflows with actionlint",
  );
  using box = new Sandbox({
    "bin/uname": `#!/bin/sh\n[ "$1" = -s ] && echo ${system} || echo arm64\n`,
    "bin/curl": "#!/bin/sh\necho curl $*\nexit 1\n",
  });
  fs.chmodSync(`${box.root}/bin/uname`, 0o755);
  fs.chmodSync(`${box.root}/bin/curl`, 0o755);
  const bash = Bun.which("bash") ?? "bash";
  const ran = box.run([bash, "-e", "-c", step.run ?? ""], {
    PATH: `${box.root}/bin`,
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.output).toContain(expected);
  expect(ran.output.includes("curl")).toBe(system === "Linux");
});

describe("the check that a pull request adds no code outside Effect", () => {
  const step = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Check that a pull request adds no code outside Effect",
  );

  test("runs on pull requests, unless the caller leaves it out", () => {
    const { workflow_call } = readWorkflow("effect-verify.yml").on;
    const input = workflow_call?.inputs?.["run-ratchet"]?.default;
    const runs = (event_name: string, on: unknown) =>
      evaluate(step.if ?? "", {
        github: { event_name },
        inputs: { "run-ratchet": on },
      });
    expect(runs("pull_request", input)).toBe("true");
    expect(runs("pull_request", false)).toBe("false");
    expect(runs("push", input)).toBe("false");
    expect(runs("merge_group", input)).toBe("false");
    expect(step["continue-on-error"]).toBeUndefined();
  });

  test("runs in this repository only where there is something to compare with", () => {
    const scripts: Readonly<Record<string, string>> = manifest.scripts;
    const reaches = (command: string): boolean =>
      /\bratchet\b/u.test(command) ||
      [...command.matchAll(/\bbun run ([\w:-]+)/gu)].some(([, name = ""]) =>
        reaches(scripts[name] ?? ""),
      );
    expect(reaches("bun run verify")).toBe(true);
    const events = ["push", "workflow_dispatch", "merge_group"];
    const wrong = fs.readdirSync(WORKFLOW_FOLDER).flatMap((file) =>
      Object.values(readWorkflow(file).jobs)
        .flatMap(({ steps = [] }) => steps)
        .filter(({ run = "" }) => reaches(run))
        .filter((found) =>
          events.some(
            (event_name) =>
              evaluate(found.if ?? "true", {
                github: { event_name },
                inputs: { "run-ratchet": true },
              }) !== "false",
          ),
        )
        .map(({ name }) => `${file}: ${name}`),
    );
    expect(wrong).toEqual([]);
  });

  test.each([
    ["an async function", "export async function a() {}\n", 1],
    ["a calculation", "export const a = (b: number) => b + 1;\n", 0],
  ])("gives a pull request with %s the right exit code", (_, code, status) => {
    using box = new Sandbox({ ".gitignore": "node_modules\n" });
    box.commit();
    fs.mkdirSync(`${box.root}/node_modules/.bin`, { recursive: true });
    fs.symlinkSync(BIN, `${box.root}/node_modules/.bin/effect-config`);
    const env = box.pullRequest({ "src/a.ts": code });
    const ran = box.run(["bash", "-e", "-c", step.run ?? ""], env);
    expect(ran.exitCode, ran.output).toBe(status);
    expect(ran.output).toContain(`${status} place(s) in the changed files`);
  });
});

describe("the tools that run-tests.yml installs", () => {
  const steps = readWorkflow("run-tests.yml").jobs["test"]?.steps ?? [];
  const before = steps.findIndex(({ name }) => name === "Set up");

  test.each([
    ["Set up uv and Python", "python-version"],
    ["Set up Node.js", "node-version"],
    ["Set up Bun", "bun-version"],
  ])("%s runs only when asked, before the setup command", (name, input) => {
    const index = steps.findIndex((step) => step.name === name);
    const step = steps[index];
    const runs = (version: string) =>
      evaluate(step?.if ?? "", { inputs: { [input]: version } });
    expect(runs("1")).toBe("true");
    expect(runs("")).toBe("false");
    expect(step?.with?.[input]).toBe(`\${{ inputs.${input} }}`);
    expect(index).toBeLessThan(before);
  });

  test("no tool is on unless a caller names it, and Node.js caches nothing", () => {
    const { workflow_call } = readWorkflow("run-tests.yml").on;
    const off = ["python-version", "node-version", "bun-version", "lfs"].map(
      (input) => workflow_call?.inputs?.[input]?.default,
    );
    expect(off).toEqual(["", "", "", false]);
    const node = steps.find(({ name }) => name === "Set up Node.js");
    expect(node?.with?.["package-manager-cache"]).toBe(false);
  });

  test("Git LFS is there before the checkout that needs it", () => {
    const names = steps.map(({ name }) => name);
    expect(names.slice(0, 3)).toEqual([
      "Install Git LFS",
      "Check out repository",
      "Replace leftover Git LFS pointers",
    ]);
    // The job's folder doesn't exist before the checkout, and holds only a part of the repository after it.
    for (const step of [steps[0], steps[2]]) {
      expect(step?.if).toBe("${{ inputs.lfs }}");
      expect(step?.["working-directory"]).toBe(".");
    }
    expect(steps[1]?.with?.["lfs"]).toBe("${{ inputs.lfs }}");
    using box = new Sandbox({
      "bin/git-lfs": "#!/bin/sh\n",
      "bin/sudo": "#!/bin/sh\necho sudo $*\n",
    });
    fs.chmodSync(`${box.root}/bin/git-lfs`, 0o755);
    fs.chmodSync(`${box.root}/bin/sudo`, 0o755);
    const bash = Bun.which("bash") ?? "bash";
    const run = (PATH: string) =>
      box.run([bash, "-e", "-c", steps[0]?.run ?? ""], { PATH });
    expect(run(`${box.root}/bin`).output).toBe("");
    fs.rmSync(`${box.root}/bin/git-lfs`);
    // A self-hosted runner's image holds no package lists.
    expect(run(`${box.root}/bin`).output).toBe(
      "sudo apt-get update -qq\nsudo apt-get install -y -qq git-lfs\n",
    );
  });

  test.skipIf(Bun.which("git-lfs") === null)(
    "a pointer that an earlier job left becomes the stored file",
    () => {
      using box = new Sandbox({
        ".gitattributes": "*.bin filter=lfs diff=lfs merge=lfs -text\n",
        a: "",
      });
      box.commit();
      box.git("lfs", "install", "--local");
      box.write({ "data.bin": "stored content" });
      box.commit();
      fs.rmSync(path.join(box.root, "data.bin"));
      box.run(["git", "checkout", "-q", "--", "data.bin"], {
        GIT_LFS_SKIP_SMUDGE: "1",
      });
      expect(box.read("data.bin")).toContain("git-lfs.github.com");
      expect(box.git("status", "--porcelain")).toBe("");
      const ran = box.run(["bash", "-e", "-c", steps[2]?.run ?? ""]);
      expect(ran.exitCode).toBe(0);
      expect(box.read("data.bin")).toBe("stored content");
      expect(box.git("status", "--porcelain")).toBe("");
    },
  );
});

test("run-tests.yml checks out a pull request's merge and both its parents", () => {
  const checkout = readStep("run-tests.yml", "test", "Check out repository");
  expect(checkout.with?.["fetch-depth"]).toBe(2);
});

test("every step with a second try runs the same script", () => {
  const steps = [
    readStep("effect-verify.yml", "effect-verify", "Run test suite"),
    readStep(
      "effect-verify.yml",
      "effect-verify",
      "Run the checks whose paths changed",
    ),
    readStep("run-tests.yml", "test", "Run test suite"),
  ];
  expect(new Set(steps.map(({ run }) => run)).size).toBe(1);
  expect(readWorkflow("run-tests.yml").env).toEqual(
    readWorkflow("effect-verify.yml").env,
  );
});

describe("this repository's ci.yml", () => {
  const { concurrency, jobs } = readWorkflow("ci.yml");
  const group = String(concurrency?.["group"]);

  test.each([
    ["pull_request", 1, true, true],
    ["pull_request", 2, false, false],
    ["push", 1, true, false],
    ["push", 2, false, false],
    ["workflow_dispatch", 1, false, false],
    ["workflow_dispatch", 2, false, false],
  ] as const)(
    "%s attempt %i can replace a waiting run: %s, and a running one: %s",
    (event_name, run_attempt, replaces, cancels) => {
      const ref =
        event_name === "pull_request" ? "refs/pull/3/merge" : "refs/heads/main";
      const github = { event_name, run_attempt, run_id: 7, ref };
      expect(evaluate(group.slice(group.indexOf("$")), { github })).toBe(
        replaces ? ref : "7",
      );
      expect(
        evaluate(String(concurrency?.["cancel-in-progress"]), { github }),
      ).toBe(String(cancels));
    },
  );

  test("reports on every job, after a failure too", () => {
    expect(jobs["main"]?.if).toBe("always()");
    expect(jobs["main"]?.needs).toBe("verify");
    expect(Object.keys(jobs)).toEqual(["verify", "main"]);
  });

  test("has the lines that the README tells others to copy", async () => {
    const readme = await Bun.file(
      path.resolve(import.meta.dirname, "../README.md"),
    ).text();
    for (const line of [
      `  group: ${group}`,
      `  cancel-in-progress: ${String(concurrency?.["cancel-in-progress"])}`,
      "    if: always()",
    ]) {
      expect(readme).toContain(`${line}\n`);
    }
  });

  test("ci.yml and release.yml read Bun from package.json instead of hardcoding a version", () => {
    for (const [wfName, jobName] of [
      ["ci.yml", "verify"],
      ["release.yml", "pack"],
    ] as const) {
      const setupBun = readStep(wfName, jobName, "Set up Bun");
      expect(setupBun.with?.["bun-version"]).toBeUndefined();
      expect(setupBun.with?.["bun-version-file"]).toBe("package.json");
    }
  });
});

describe.each([
  ["effect-verify.yml", "effect-verify"],
  ["effect-verify.yml", "main"],
  ["effect-verify-pairs.yml", "pair"],
] as const)("the folders that %s keeps between runs in %s", (workflow, job) => {
  const step = (name: string) => readStep(workflow, job, name);
  const save = "Save the build results of the main branch";
  const saves = (event_name: string, ref: string, hit: string) =>
    evaluate(step(save).if ?? "", {
      inputs: { "build-cache": "store", branch: "main" },
      github: { event_name, ref },
      steps: { "build-cache": { outputs: { "cache-hit": hit } } },
    });

  test("are none unless the caller names them", () => {
    const inputs = { "tool-cache": "", "build-cache": "", branch: "main" };
    const context = {
      inputs,
      github: { event_name: "push", ref: "refs/heads/main" },
      steps: { "build-cache": { outputs: {} } },
    };
    for (const name of [
      "Keep downloaded tools between runs",
      "Fetch the build results of the main branch",
      save,
    ])
      expect(evaluate(step(name).if ?? "", context)).toBe("false");
  });

  test("take build results from a run on main only", () => {
    expect(saves("push", "refs/heads/main", "false")).toBe("true");
    expect(saves("workflow_dispatch", "refs/heads/main", "")).toBe("true");
    expect(saves("push", "refs/heads/main", "true")).toBe("false");
    expect(saves("push", "refs/heads/other", "false")).toBe("false");
    expect(saves("pull_request", "refs/pull/1/merge", "false")).toBe("false");
    // Its ref is main, but it can hold a stranger's code.
    expect(saves("pull_request_target", "refs/heads/main", "false")).toBe(
      "false",
    );
  });

  test("save build results only after the tests", () => {
    const names = readWorkflow(workflow).jobs[job]?.steps?.map(
      ({ name }) => name,
    );
    expect(names?.indexOf(save)).toBeGreaterThan(
      names?.indexOf("Run test suite") ?? Infinity,
    );
  });
});

describe.each([
  ["effect-verify.yml", "effect-verify"],
  ["effect-verify.yml", "main"],
  ["effect-verify-pairs.yml", "pair"],
] as const)("the caller's check after the tests in %s, %s", (workflow, job) => {
  const NAME = "${{ inputs.after-tests-name }}";
  const SETUP = `Set up "${NAME}"`;
  const setup = readStep(workflow, job, SETUP);
  const check = readStep(workflow, job, NAME);
  const steps = readWorkflow(workflow).jobs[job]?.steps ?? [];
  const sets = (
    outcomes: Readonly<Record<string, string>> = {},
    command = "check",
    cancelled = false,
  ) => {
    const ended = {
      packages: "success",
      first: "skipped",
      setup: "success",
      ...outcomes,
    };
    const context = {
      inputs: { "after-tests-command": command },
      steps: Object.fromEntries(
        Object.entries(ended).map(([id, outcome]) => [id, { outcome }]),
      ),
    };
    return evaluate(setup.if ?? "", context, cancelled);
  };

  test("starts whatever the checks and tests said, but not without what it needs", () => {
    // GitHub skips a step after a failure unless its condition names a status function.
    expect(setup.if).toContain("!cancelled()");
    expect(sets()).toBe("true");
    expect(sets({ first: "success", setup: "skipped" })).toBe("true");
    expect(sets({ packages: "failure" })).toBe("false");
    expect(sets({ packages: "skipped" })).toBe("false");
    expect(sets({ first: "failure" })).toBe("false");
    expect(sets({ setup: "failure" })).toBe("false");
    expect(sets({}, "")).toBe("false");
    expect(sets({}, "check", true)).toBe("false");
    for (const [id, name] of [
      ["packages", "Install locked dependencies"],
      ["first", "Run the first command of a pull request"],
      ["setup", "Set up"],
    ] as const)
      expect(steps.find((own) => own.id === id)?.name).toBe(name);
  });

  test("runs unless its own setup failed, was skipped or left it out", () => {
    const runs = (outcome: string, needed: string, cancelled = false) =>
      evaluate(
        check.if ?? "",
        { steps: { "after-tests-setup": { outcome, outputs: { needed } } } },
        cancelled,
      );
    expect(check.if).toContain("!cancelled()");
    expect(runs("success", "")).toBe("true");
    expect(runs("success", "true")).toBe("true");
    expect(runs("success", "false")).toBe("false");
    expect(runs("failure", "")).toBe("false");
    expect(runs("skipped", "")).toBe("false");
    expect(runs("success", "", true)).toBe("false");
  });

  test("comes after the tests, and before the build results are saved", () => {
    const at = (wanted: string) =>
      steps.findIndex(({ name }) => name === wanted);
    expect(at(SETUP)).toBeGreaterThan(at("Run test suite"));
    expect(at(NAME)).toBe(at(SETUP) + 1);
    expect(at(NAME)).toBeLessThan(
      at("Save the build results of the main branch"),
    );
  });

  test("fails the run when a part of either command fails", () => {
    using box = new Sandbox({});
    const env = { BEFORE: "failure", GITHUB_OUTPUT: `${box.root}/output` };
    for (const [step, variable] of [
      [setup, "AFTER_TESTS_SETUP_CMD"],
      [check, "AFTER_TESTS_CMD"],
    ] as const) {
      const run = (command: string) =>
        box.run(["bash", "-e", "-c", step.run ?? ""], {
          ...env,
          [variable]: command,
        }).exitCode;
      expect(run("")).toBe(0);
      expect(run("false | cat")).toBe(1);
      expect(run("exit 7")).toBe(7);
      expect(step["continue-on-error"]).toBeUndefined();
    }
    expect(box.read("output")).toMatch(/^before=failure\n/u);
  });

  test("keeps the secret out of every other step", () => {
    const readers = steps.filter((own) =>
      JSON.stringify(own).includes("secrets"),
    );
    expect(readers.map(({ name }) => name)).toEqual([NAME]);
    expect(check.env?.["AFTER_TESTS_SECRET"]).toBe(
      "${{ secrets.after-tests-secret }}",
    );
    expect(
      JSON.stringify(readWorkflow(workflow).jobs[job]?.env ?? {}),
    ).not.toContain("secrets");
  });
});

describe("effect-verify.yml Bun version resolution and combined-type-check", () => {
  const workflow = readWorkflow("effect-verify.yml");
  const inputs = workflow.on.workflow_call?.inputs ?? {};
  const setupBun = readStep("effect-verify.yml", "effect-verify", "Set up Bun");
  const verifyBun = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Verify pinned Bun version",
  );
  const singlePass = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Check Effect types and lint (single pass)",
  );
  const tscStep = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Check Effect types",
  );
  const lintStep = readStep(
    "effect-verify.yml",
    "effect-verify",
    "Lint with Oxlint and @effect/tsgo",
  );

  test("defaults bun-version to empty and points setup-bun at working-directory/package.json", () => {
    expect(inputs["bun-version"]?.default).toBe("");
    expect(setupBun.with?.["bun-version"]).toBe("${{ inputs.bun-version }}");
    expect(setupBun.with?.["bun-version-file"]).toBe(
      "${{ inputs.bun-version == '' && format('{0}/package.json', inputs.working-directory) || '' }}",
    );
    expect(verifyBun.if).toBe("${{ inputs.bun-version == '' }}");
  });

  test("Verify pinned Bun version passes on matching packageManager and fails closed on missing, range, non-Bun, or mismatched pins", () => {
    const runCheck = (packageJson: Record<string, unknown>) => {
      using box = new Sandbox({
        "package.json": JSON.stringify(packageJson),
      });
      return box.run(["bash", "-e", "-c", verifyBun.run ?? ""]);
    };

    const currentBun = Bun.version;
    expect(runCheck({ packageManager: `bun@${currentBun}` }).exitCode).toBe(0);

    const missing = runCheck({ name: "no-pm" });
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain(
      'Expected exact packageManager "bun@X.Y.Z"',
    );

    const nonBun = runCheck({ packageManager: "pnpm@12.30.1" });
    expect(nonBun.exitCode).toBe(1);
    expect(nonBun.output).toContain(
      'Expected exact packageManager "bun@X.Y.Z"',
    );

    const range = runCheck({ packageManager: `bun@^${currentBun}` });
    expect(range.exitCode).toBe(1);
    expect(range.output).toContain('Expected exact packageManager "bun@X.Y.Z"');

    const wrong = runCheck({ packageManager: "bun@0.0.1" });
    expect(wrong.exitCode).toBe(1);
    expect(wrong.output).toContain("Bun version mismatch");
  });

  test("combined-type-check defaults to false, prefers effect-config tsgo when bundled, and switches between two-step and single-pass checks", () => {
    expect(inputs["combined-type-check"]?.default).toBe(false);
    expect(singlePass.run).toContain(
      "effect-tsgo oxlint --type-aware --type-check",
    );
    expect(lintStep.run).toContain("effect-config tsgo oxlint --type-aware");

    const evalIf = (
      step: { readonly if?: string | undefined },
      combined: boolean,
      own = "",
      same = "false",
    ) =>
      evaluate(step.if ?? "true", {
        inputs: { "combined-type-check": combined, "check-command": own },
        steps: { passed: { outputs: { same } } },
      });

    expect(evalIf(singlePass, false)).toBe("false");
    expect(evalIf(tscStep, false)).toBe("true");
    expect(evalIf(lintStep, false)).toBe("true");

    expect(evalIf(singlePass, true)).toBe("true");
    expect(evalIf(tscStep, true)).toBe("false");
    expect(evalIf(lintStep, true)).toBe("false");
    for (const step of [singlePass, tscStep, lintStep]) {
      for (const combined of [true, false]) {
        // The caller's own command replaces them, and the same content has passed them.
        expect(evalIf(step, combined, "bun run check")).toBe("false");
        expect(evalIf(step, combined, "", "true")).toBe("false");
      }
    }

    // Execute the exact workflow dispatch shell logic with a stub bunx binary in both bundled
    // (root and nested working-directory) and legacy (no dist/effect-tsgo.js) repositories.
    using box = new Sandbox({
      "bin/bunx": '#!/usr/bin/env bash\nprintf "%s\\n" "$*"\n',
      "bundled/node_modules/effect-config/dist/effect-tsgo.js": "",
      "bundled/apps/web/package.json": "",
      "legacy/package.json": "",
    });
    fs.chmodSync(`${box.root}/bin/bunx`, 0o755);
    const dispatch = (folder: string, script = "") =>
      box.run(["bash", "-euo", "pipefail", "-c", `cd ${folder}\n${script}`], {
        PATH: `${box.root}/bin:${box.env["PATH"] ?? ""}`,
      });
    expect(dispatch("bundled", singlePass.run)).toEqual({
      exitCode: 0,
      output:
        "--no-install --bun effect-config tsgo oxlint --type-aware --type-check\n",
    });
    expect(dispatch("bundled/apps/web", tscStep.run)).toEqual({
      exitCode: 0,
      output: "--no-install --bun effect-config tsgo tsc --noEmit\n",
    });
    expect(dispatch("legacy", lintStep.run)).toEqual({
      exitCode: 0,
      output: "--bun effect-tsgo oxlint --type-aware\n",
    });
  });
});
