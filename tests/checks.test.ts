import { describe, expect, test, vi } from "vite-plus/test";
import { Schema } from "effect";
import { Sandbox } from "./sandbox.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const CONFIG = {
  checks: [
    { name: "rust", paths: ["crates/**"], run: "echo ran-rust" },
    { name: "python", paths: ["tools/**/*.py"], run: "echo ran-python" },
    { name: "ios", paths: ["app/**"] },
  ],
  ignore: ["src/**", "**/*.md"],
};
const FILES = {
  ".effect-checks.json": JSON.stringify(CONFIG),
  "README.md": "",
  "src/index.ts": "",
  "crates/core/lib.rs": "pub fn add(a: u8, b: u8) -> u8 { a + b }\n",
  "crates/core/build.rs": "",
  "tools/report/make.py": "",
  "app/Main.swift": "",
  "data.bin": "",
};

/** The checks that a pull request with these changes runs. */
function selected(
  change: (box: Sandbox) => Readonly<Record<string, string>>,
): ReadonlyArray<string> {
  using box = new Sandbox(FILES);
  box.commit();
  const env = box.pullRequest(change(box));
  const output = `${box.root}/.git/output`;
  const ran = box.cli(["checks", "--list"], { ...env, GITHUB_OUTPUT: output });
  expect(ran.exitCode).toBe(0);
  const line = box
    .read(".git/output")
    .trim()
    .replace(/^checks=/u, "");
  return Schema.decodeSync(Schema.fromJsonString(Schema.Array(Schema.String)), {
    onExcessProperty: "error",
  })(line);
}

describe("the checks that a pull request runs", () => {
  test("are those whose paths it changes", () => {
    expect(selected(() => ({ "crates/core/new.rs": "x" }))).toEqual(["rust"]);
    expect(
      selected(() => ({ "tools/a.py": "x", "app/Main.swift": "x" })),
    ).toEqual(["python", "ios"]);
    expect(selected(() => ({ "src/index.ts": "x", "docs/a.md": "x" }))).toEqual(
      [],
    );
  });

  test("count the old path of a moved file", () => {
    const moved = selected((box) => {
      box.git("mv", "crates/core/lib.rs", "src/lib.rs");
      return {};
    });
    expect(moved).toEqual(["rust"]);
  });

  test.each([
    "data.bin",
    "tools/report/make.sh",
    // The rest is under folders that the configuration ignores.
    "src/.github/workflows/ci.yml",
    "src/package.json",
    "src/bun.lock",
    "src/uv.lock",
    "src/Package.resolved",
    "src/Cargo.toml",
    "src/Cargo.lock",
    "src/pyproject.toml",
    "src/requirements.txt",
    "src/.github/actions/setup/action.yml",
    "src/tsconfig.build.json",
  ])("are all of them when %s changes", (file) => {
    expect(selected(() => ({ [file]: "x" }))).toEqual([
      "rust",
      "python",
      "ios",
    ]);
  });

  test("are all of them when the configuration changes", () => {
    const config = JSON.stringify({ ...CONFIG, ignore: ["src/**", ".*.json"] });
    const all = selected(() => ({ ".effect-checks.json": config }));
    expect(all).toEqual(["rust", "python", "ios"]);
  });
});

describe("effect-config checks", () => {
  test("runs the selected commands and says why", () => {
    using box = new Sandbox(FILES);
    box.commit();
    const env = box.pullRequest({ "crates/core/lib.rs": "x" });
    const ran = box.cli(["checks"], env);
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain("run rust: crates/core/lib.rs changed");
    expect(ran.output).toContain("skip python");
    expect(ran.output).toContain("ran-rust");
    expect(ran.output).not.toContain("ran-python");
  });

  test.each([
    ["a push", { GITHUB_EVENT_NAME: "push" }, "a push run checks everything"],
    [
      "a pull request without an event",
      { GITHUB_EVENT_NAME: "pull_request" },
      "GITHUB_EVENT_PATH holds no event",
    ],
    ["a folder without origin", {}, "git merge-base"],
  ])("runs everything for %s", (_, env, reason) => {
    using box = new Sandbox(FILES);
    box.commit();
    const ran = box.cli(["checks"], env);
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain(reason);
    expect(ran.output).toContain("ran-rust");
    expect(ran.output).toContain("ran-python");
    expect(ran.output).toContain("ios has no command here");
  });

  test("runs everything when the checkout is not this pull request's merge", () => {
    using box = new Sandbox(FILES);
    box.commit();
    const env = box.pullRequest({ "crates/core/lib.rs": "x" });
    // The head itself, a merge of main into the branch, has the wrong parents.
    box.git("switch", "-q", "topic");
    box.write({ "src/more.ts": "" });
    box.commit();
    expect(box.cli(["checks"], env).output).toContain("with both parents");
    box.git("switch", "-q", "main");
    box.git("merge", "-q", "--no-ff", "--no-edit", "topic");
    const ran = box.cli(["checks"], env);
    expect(ran.output).toContain("not one of this pull request's head");
    expect(ran.output).toContain("ran-python");
  });

  test("compares local work, new files included, with --base", () => {
    using box = new Sandbox(FILES);
    const base = box.commit();
    box.write({ "src/index.ts": "x" });
    box.commit();
    box.write({ "tools/new.py": "" });
    const ran = box.cli(["checks", "--base", base]);
    expect(ran.output).toContain("run python: tools/new.py changed");
    expect(ran.output).toContain("skip rust");
    expect(box.cli(["checks", "--base", "gone"]).output).toContain("ran-rust");
  });

  test("gives a check the base, and an empty one when everything runs", () => {
    const check = { name: "a", paths: ["a"], run: 'echo "base=[$BASE_SHA]"' };
    using box = new Sandbox({
      ".effect-checks.json": JSON.stringify({ checks: [check] }),
      a: "",
    });
    const base = box.commit();
    const env = box.pullRequest({ a: "x" });
    expect(box.cli(["checks"], env).output).toContain(`base=[${base}]`);
    expect(box.cli(["checks", "--all"], env).output).toContain("base=[]");
  });

  test("fails with the check that failed and starts no further one", () => {
    using box = new Sandbox({
      ".effect-checks.json": JSON.stringify({
        checks: [
          { name: "first", paths: ["a"], run: "exit 5" },
          { name: "second", paths: ["a"], run: "echo unreached" },
        ],
      }),
      a: "",
    });
    box.commit();
    const ran = box.cli(["checks", "--all"]);
    expect(ran.exitCode).toBe(5);
    expect(ran.output).toContain("The check first failed.");
    expect(ran.output).not.toContain("unreached\n");
  });

  test.each([
    ["any part of a check's command fails", "false | cat"],
    ["a check is killed", "kill -9 $$"],
  ])("fails when %s", (_, run) => {
    const check = { name: "a", paths: ["a"], run };
    using box = new Sandbox({
      ".effect-checks.json": JSON.stringify({ checks: [check] }),
      a: "",
    });
    box.commit();
    expect(box.cli(["checks", "--all"]).exitCode).toBe(1);
  });

  test("accepts everything except a folder, which Node.js and Bun read alike", () => {
    const check = { name: "a", paths: ["!(docs)/**"], run: "echo ran" };
    using box = new Sandbox({
      ".effect-checks.json": JSON.stringify({
        checks: [check],
        ignore: ["docs/**"],
      }),
      "docs/a": "",
      "src/a": "",
    });
    box.commit();
    const listed = (file: string) =>
      box.cli(["checks"], box.pullRequest({ [file]: "x" })).output;
    expect(listed("docs/a")).not.toContain("ran\n");
    box.git("switch", "-q", "main");
    box.git("branch", "-q", "-D", "topic");
    expect(listed("src/a")).toContain("ran\n");
  });

  test.each([
    [{ checks: [{ name: "a", paths: ["gone/**"] }] }, "gone/**, which matches"],
    [{ checks: [{ name: "a", paths: ["a"], command: "b" }] }, "command"],
    [{ checks: [{ name: "a", paths: ["!b"] }] }, "can't start with !"],
    [{ checks: [], ignore: ["!b"] }, "can't start with !"],
    [
      {
        checks: [
          { name: "a", paths: ["a"] },
          { name: "a", paths: ["a"] },
        ],
      },
      "two checks are called a",
    ],
  ])("rejects a wrong configuration", (config, message) => {
    using box = new Sandbox({
      ".effect-checks.json": JSON.stringify(config),
      a: "",
    });
    box.commit();
    const ran = box.cli(["checks", "--all"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain(message);
  });

  test("has nothing to do without a configuration", () => {
    using box = new Sandbox({ a: "" });
    expect(box.cli(["checks"]).exitCode).toBe(0);
    expect(box.cli(["checks", "--bsae"]).exitCode).toBe(2);
  });
});
