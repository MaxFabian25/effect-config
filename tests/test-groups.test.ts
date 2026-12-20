import { expect, test } from "vite-plus/test";
import { chmodSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { Sandbox } from "./sandbox.ts";
import { evaluate, readStep, readWorkflow } from "./workflow.ts";

const groups = JSON.stringify([
  { paths: ["README.md"] },
  { paths: ["one", "both", "tests/one"], run: "echo first" },
  { paths: ["two", "both"], run: "echo second" },
]);

interface Change {
  readonly files?: Readonly<Record<string, string>>;
  readonly removed?: ReadonlyArray<string>;
  readonly event?: string;
  readonly config?: string;
  readonly quick?: string;
  readonly stale?: boolean;
  readonly missingBase?: boolean;
  readonly executable?: boolean;
  readonly failDiff?: boolean;
}

async function run({
  files = { one: "new" },
  removed = [],
  event = "pull_request",
  config = groups,
  quick = "echo quick",
  stale = false,
  missingBase = false,
  executable = false,
  failDiff = false,
}: Change) {
  using box = new Sandbox({
    one: "",
    two: "",
    both: "",
    "tests/one": "",
    "README.md": "",
    "one\ntwo": "",
    unknown: "",
  });
  const sha = box.commit();
  if (executable) chmodSync(`${box.root}/one`, 0o755);
  box.pullRequest(files, removed);
  const github = { event_name: event };
  const inputs = {
    "test-command": "echo full",
    "pull-request-test-command": quick,
    "pull-request-test-groups": config,
  };
  const step = (name: string) => readStep("run-tests.yml", "test", name);
  const base = step("Find what the pull request changes");
  const steps = {
    base: {
      outputs: {
        sha:
          !missingBase && evaluate(base.if ?? "", { github, inputs }) === "true"
            ? sha
            : "",
      },
    },
    groups: { outputs: { result: "" } },
  };
  const env = (name: string) =>
    Object.fromEntries(
      Object.entries(step(name).env ?? {}).map(([key, expr]) => [
        key,
        evaluate(expr, { inputs, steps, github }),
      ]),
    );
  const workflow = readWorkflow("run-tests.yml");
  const selector = workflow.jobs["test"]?.steps?.find(
    (part) => part.id === "groups",
  );
  if (
    selector &&
    evaluate(selector.if ?? "", { inputs, steps, github }) === "true"
  ) {
    const script = selector.with?.["script"];
    if (typeof script !== "string") throw new Error("Missing test selector");
    expect(selector.with?.["result-encoding"]).toBe("string");
    const context = {
      sha: box.git("rev-parse", "HEAD"),
      payload: {
        pull_request: {
          base: { sha },
          head: { sha: stale ? sha : box.git("rev-parse", "HEAD^2") },
        },
      },
    };
    const exec = {
      getExecOutput(program: string, args: ReadonlyArray<string>) {
        const { exitCode, output } = box.run([program, ...args]);
        if (failDiff && args.includes("diff"))
          return { exitCode: 1, stdout: output };
        return { exitCode, stdout: output };
      },
    };
    const result: unknown = await runInNewContext(
      `(async () => { ${script} })()`,
      { exec, context, process: { env: env(selector.name ?? "") } },
    );
    if (typeof result !== "string") throw new Error("Missing test command");
    steps.groups.outputs.result = result;
  }
  const suite = step("Run test suite");
  const command = env("Run test suite");
  expect(command["BASE_SHA"]).toBe(
    command["TEST_CMD"] === inputs["test-command"] ? "" : sha,
  );
  return box.run(["bash", "-e", "-c", suite.run ?? ""], {
    ...workflow.env,
    ...command,
    GITHUB_EVENT_NAME: event,
  });
}

async function commands(change: Change) {
  const ran = await run(change);
  expect(ran.exitCode).toBe(0);
  return ran.output.trim().split("\n");
}

test.each([
  ["quick check", "grep -q '^ok$' tests/one && echo quick", "echo first"],
  ["first group", "echo quick", "grep -q '^ok$' tests/one && echo first"],
  ["group after exec", "exec echo quick", "false"],
  ["group after exit", "exit 0", "false"],
])("preserves a failing %s before a passing group", async (_, quick, first) => {
  const paths = ["tests/one"];
  const ran = await run({
    files: { "tests/one": "bad" },
    quick,
    config: JSON.stringify([
      { paths, run: first },
      { paths, run: "echo last" },
    ]),
  });
  expect(ran.exitCode).toBe(1);
  expect(ran.output).not.toContain("last");
  expect(ran.output).toContain("this pull request changes tests/one");
});

test("keeps quoting, newlines and shell settings local to each command", async () => {
  expect(
    await commands({
      quick: "cd tests\nprintf '%s\\n' \"it's quick\"",
      config: JSON.stringify([{ paths: ["one"], run: "cat one" }]),
    }),
  ).toEqual(["it's quick", "new"]);
});

test("runs the quick check and every affected group once in declaration order", async () => {
  expect(await commands({ files: { "README.md": "x" } })).toEqual(["quick"]);
  expect(await commands({ files: { "tests/one": "x" } })).toEqual([
    "quick",
    "first",
  ]);
  expect(await commands({ files: { both: "x", one: "x" } })).toEqual([
    "quick",
    "first",
    "second",
  ]);
  expect(await commands({ files: { one: "x", two: "x" } })).toEqual([
    "quick",
    "first",
    "second",
  ]);
});

test.each<[string, Change]>([
  ["a push", { event: "push" }],
  ["a manual run", { event: "workflow_dispatch" }],
  ["an empty diff", { files: {} }],
  ["an unknown path among known paths", { files: { one: "x", unknown: "x" } }],
  ["a name with a newline", { files: { "one\ntwo": "x" } }],
  ["a deletion", { files: {}, removed: ["one"] }],
  [
    "a move",
    {
      files: { new: "" },
      removed: ["one"],
      config: '[{"paths":["one","new"]}]',
    },
  ],
  ["a stale merge", { stale: true }],
  ["a missing base", { missingBase: true }],
  ["a failed comparison with partial output", { failDiff: true }],
  [
    "a new listed path",
    { files: { added: "x" }, config: '[{"paths":["added"]}]' },
  ],
  ["a changed file mode", { executable: true }],
  ["broken JSON", { config: "[" }],
  [
    "a null byte in a command",
    { config: JSON.stringify([{ paths: ["one"], run: "echo\0oops" }]) },
  ],
  ["a misspelled command", { config: '[{"paths":["one"],"runs":"echo one"}]' }],
])("uses full discovery for %s", async (_, change) => {
  expect(await commands(change)).toEqual(["full"]);
});
