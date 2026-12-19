import { describe, expect, setDefaultTimeout, test } from "bun:test";
import * as fs from "node:fs";
import { runInNewContext } from "node:vm";
import { Sandbox } from "./sandbox.ts";
import { readStep, readWorkflow } from "./workflow.ts";

// These start processes, which a busy computer slows down.
setDefaultTimeout(30_000);

/** Both workflows that run tests, with the name of their job. */
const WORKFLOWS = [
  ["effect-verify.yml", "effect-verify"],
  ["run-tests.yml", "test"],
] as const;

/**
 * Evaluates a GitHub expression as JavaScript. The operators that these
 * workflows use mean the same in both.
 */
function evaluate(expression: string, context: object): string {
  const source = expression
    .replace(/^\$\{\{|\}\}$/gu, "")
    .replaceAll(/\.([a-z]+(?:-[a-z]+)+)/gu, '["$1"]');
  return String(runInNewContext(source, { ...context }));
}

const FAKE_BUNX = (help: string) => `#!/usr/bin/env bash
if [ "\${*: -1}" = --help ]; then echo "${help}"; exit 0; fi
echo "bunx $* remote=\${VP_REMOTE_CACHE-unset} base=$BASE_SHA"
`;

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
      ...env,
      PATH: `${box.root}/bin:${box.env["PATH"] ?? ""}`,
    });

  test("can only read", () => {
    expect(readWorkflow(workflow).permissions).toEqual({ contents: "read" });
    expect(definition().permissions).toBeUndefined();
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
    using box = new Sandbox({ "bin/bunx": FAKE_BUNX("effect-config docs") });
    fs.chmodSync(`${box.root}/bin/bunx`, 0o755);
    const TEST_CMD = 'echo "remote=${VP_REMOTE_CACHE-unset} base=$BASE_SHA"';
    const run = (BASE_SHA: string) =>
      runStep(box, "Run test suite", { TEST_CMD, BASE_SHA }).output;
    expect(run("")).toContain("remote=off base=\n");
    expect(run("abc")).toContain("remote=unset base=abc\n");
  });

  test("fails when any part of the test command fails", () => {
    using box = new Sandbox({ "bin/bunx": FAKE_BUNX("effect-config docs") });
    fs.chmodSync(`${box.root}/bin/bunx`, 0o755);
    const env = { TEST_CMD: "false | cat", BASE_SHA: "" };
    expect(runStep(box, "Run test suite", env).exitCode).not.toBe(0);
  });

  test("takes CI_RUNNER, but never for a fork's pull request", () => {
    const expression = definition()["runs-on"] ?? "";
    const runner = (input: string, CI_RUNNER: string, from: string) =>
      evaluate(expression, {
        inputs: { "runs-on": input },
        vars: { CI_RUNNER },
        github: {
          event_name: from === "" ? "push" : "pull_request",
          repository: "owner/app",
          event: { pull_request: { head: { repo: { full_name: from } } } },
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
      if (/^Install|^Set up uv|bun audit|actionlint/u.test(name))
        expect(limit).toBe(15);
      if (/test suite|checks whose|planted-fault|^Set up$/u.test(name))
        expect(limit).toBe("${{ inputs.test-timeout-minutes }}");
    }
  });
});

describe("the second try in effect-verify.yml", () => {
  test("runs only with an effect-config that has it", () => {
    const run = (help: string) => {
      using box = new Sandbox({ "bin/bunx": FAKE_BUNX(help) });
      fs.chmodSync(`${box.root}/bin/bunx`, 0o755);
      const step = readStep(
        "effect-verify.yml",
        "effect-verify",
        "Run test suite",
      );
      return box.run(["bash", "-e", "-c", step.run ?? ""], {
        TEST_CMD: "echo plain",
        BASE_SHA: "",
        PATH: `${box.root}/bin:${box.env["PATH"] ?? ""}`,
      }).output;
    };
    expect(run("effect-config test [command]")).toContain(
      "bunx --no-install --bun effect-config test echo plain remote=off",
    );
    expect(run("effect-config docs")).toContain("Update it.\nplain\n");
  });
});
