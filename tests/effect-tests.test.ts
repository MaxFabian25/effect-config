import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Result } from "effect";
import { readJunit } from "../src/junit.ts";
import type { Sandbox } from "./sandbox.ts";
import { A, B, C, CONFIG, repository, Runs, testFile } from "./test-runs.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe("commands beside the test files", () => {
  /** Ends only once the others have started, and gives up after 20 seconds. */
  const meets = (own: string, ...others: ReadonlyArray<string>) =>
    [
      `touch .git/${own}`,
      `for i in $(seq 200); do ${others.map((one) => `[ -e .git/${one} ]`).join(" && ")} && break; sleep 0.1; done`,
      ...others.map((one) => `test -e .git/${one}`),
      `echo ${own} >> .git/ran`,
    ].join("; ");
  const waiting = `const { existsSync, writeFileSync } = require("node:fs");
  writeFileSync(".git/file", "");
  while (!existsSync(".git/one")) Bun.sleepSync(50);`;

  test("run at the same time, and start with the files", () => {
    using box = repository(
      { a: waiting },
      {
        also: { one: meets("one", "two", "file"), two: meets("two", "one") },
        alsoAtOnce: 2,
      },
    );
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 0,
      files: ["a", "b", "c", "one", "two"],
      passed: ["one", A, B, C, "two"],
    });
  });

  test("start after the files where there is too little memory for both", () => {
    const files = `const { existsSync, writeFileSync } = require("node:fs");
  Bun.sleepSync(2000);
  if (existsSync(".git/one")) throw new Error("beside");
  writeFileSync(".git/file", "");`;
    const also = {
      one: `test -e .git/file && ${meets("one", "two")}`,
      two: meets("two", "one"),
    };
    using box = repository(
      { a: files },
      { also, alsoAtOnce: 2, alsoBesideFromGiB: 1_000_000 },
    );
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 0,
      files: ["a", "b", "c", "one", "two"],
    });
  });

  test("start with the files where there is enough memory for both", () => {
    using box = repository(
      { a: waiting },
      {
        also: { one: meets("one", "file") },
        alsoAtOnce: 1,
        alsoBesideFromGiB: 0.001,
      },
    );
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 0,
      files: ["a", "b", "c", "one"],
    });
  });

  test("all end after a failure, and only the failed one runs again", () => {
    using box = repository(
      {},
      {
        also: {
          one: "echo one >> .git/ran; echo 1st; echo 2nd >&2; exit 3",
          two: "sleep 1; echo two >> .git/ran",
        },
        alsoAtOnce: 1,
      },
    );
    const runs = new Runs(box);
    const ran = runs.push();
    expect(ran).toMatchObject({
      exitCode: 3,
      files: ["a", "b", "c", "one", "two"],
      passed: [A, B, C, "two"],
    });
    expect(ran.output).toMatch(/\none: echo one .*\n1st\n2nd\n/u);
    expect(ran.output).toContain("one failed.");
    expect(runs.push()).toMatchObject({ exitCode: 3, files: ["one"] });
  });

  test("end with their results when a file fails", () => {
    using box = repository(
      { a: 'throw new Error("no");' },
      { also: { one: "sleep 4; echo one >> .git/ran" }, alsoAtOnce: 2 },
    );
    const ran = new Runs(box).push();
    expect(ran.exitCode).not.toBe(0);
    expect(ran.passed).toEqual(["one", B, C]);
  });
});

describe("what runs", () => {
  test("is everything on a push, and what the change affects on a pull request", () => {
    using box = repository();
    const runs = new Runs(box);
    expect(runs.push()).toMatchObject({
      exitCode: 0,
      files: ["a", "b", "c", "plants"],
      passed: ["plants", A, B, C],
    });
    fs.rmSync(path.join(box.root, ".git/earlier"), { recursive: true });
    const env = box.pullRequest({ "src/b.txt": "x" });
    expect(runs.start(env)).toMatchObject({
      exitCode: 0,
      files: ["b"],
      passed: [B],
    });
  });

  test.each([
    ["fails", "exit 3", "the selection failed"],
    ["prints no list", "echo hello", "the selection failed"],
    ["names an unknown test", `echo '["tests/z.test.ts"]'`, "tests/z.test.ts"],
    ["asks for it", `echo '{"everything":"why not"}'`, "why not"],
    ["is missing", undefined, 'has no "select"'],
  ])(
    "is everything when the selection %s",
    (_, select: string | undefined, said) => {
      using box = repository({}, { select });
      const ran = new Runs(box).start(box.pullRequest({ "src/b.txt": "x" }));
      expect(ran.exitCode).toBe(0);
      expect(ran.files).toEqual(["a", "b", "c", "plants"]);
      expect(ran.output).toContain(said);
    },
  );

  test("is nothing for a change that affects no test", () => {
    using box = repository();
    const ran = new Runs(box).start(box.pullRequest({ "docs/a.md": "x" }));
    expect(ran).toMatchObject({ exitCode: 0, files: [], passed: [] });
    expect(ran.output).toContain("0 of 4 to run");
    expect(ran.output).toContain("No test reads what changed: docs/a.md.");
    expect(box.read(".git/summary")).toContain("Nothing to test");
  });

  test("is everything when the selection leaves out a test that the change edits", () => {
    using box = repository({}, { select: "echo '[]'" });
    const ran = new Runs(box).start(
      box.pullRequest({ [B]: testFile("b", "// edited") }),
    );
    expect(ran.files).toEqual(["a", "b", "c", "plants"]);
    expect(ran.output).toContain(`leaves out ${B}`);
  });

  test('is everything, each time, when "inputs" prints nothing', () => {
    using box = repository({}, { inputs: "true" });
    const runs = new Runs(box);
    for (const _ of ["first", "on the same content"]) {
      expect(runs.push()).toMatchObject({
        exitCode: 0,
        files: ["a", "b", "c", "plants"],
        record: "",
      });
    }
  });

  test("is only named with --list", () => {
    using box = repository();
    const ran = new Runs(box).push("--list");
    expect(ran).toMatchObject({ exitCode: 0, files: [], record: "" });
    expect(ran.output).toContain(A);
  });

  describe("with --part", () => {
    const parts = { first: [A, "plants"], second: [B] };
    const failsOnce =
      'if (readFileSync(".git/ran", "utf8").split("a\\n").length <= 2) throw new Error("not yet");';
    const of = (
      box: Sandbox,
      env: Readonly<Record<string, string>>,
      part: string,
    ) => new Runs(box).start(env, "--part", part);

    test("is each test once over all parts, also one that the change edits", () => {
      using box = repository({}, { parts });
      const env = box.pullRequest({
        "src/a.txt": "x",
        [B]: testFile("b", "// edited"),
      });
      for (const [part, files] of [
        ["first", ["a"]],
        ["second", ["b"]],
        ["rest", []],
      ] as const) {
        const ran = of(box, env, part);
        expect(ran, part).toMatchObject({ exitCode: 0, files });
        expect(ran.output).not.toContain("Every test is selected");
        expect(ran.output).not.toContain("No test reads what changed");
      }
    });

    test("is every test of the part when everything is selected", () => {
      using box = repository({}, { parts, select: undefined });
      const env = box.pullRequest({ "src/b.txt": "x" });
      expect(of(box, env, "first").files).toEqual(["a", "plants"]);
      expect(of(box, env, "second").files).toEqual(["b"]);
      expect(of(box, env, "rest").files).toEqual(["c"]);
    });

    test.each([
      ["a part that isn't there", parts, "third", '"parts" has no "third"'],
      ["a pattern for no test", { first: ["x"] }, "rest", "lists x, which"],
      [
        "a test in two parts",
        { first: [A], second: ["tests/*"] },
        "first",
        `${A} is in the parts "first" and "second"`,
      ],
      ["a part called rest", { rest: [A] }, "rest", "can't define"],
    ])("is an error with %s", (_, parts, part, said) => {
      using box = repository({}, { parts });
      const ran = of(box, box.pullRequest({ "src/b.txt": "x" }), part);
      expect(ran).toMatchObject({ exitCode: 2, files: [] });
      expect(ran.output).toContain(said);
    });

    test("is an error when it is there twice", () => {
      using box = repository({}, { parts });
      const env = box.pullRequest({ "src/b.txt": "x" });
      const ran = new Runs(box).start(env, "--part", "x", "--part", "rest");
      expect(ran).toMatchObject({ exitCode: 2, files: [] });
      expect(ran.output).toContain("one --part");
    });

    test("is an error under Vitest, which also runs files with a longer path", () => {
      using box = repository({}, { parts, runner: "vitest" });
      const ran = of(box, box.pullRequest({ "src/b.txt": "x" }), "rest");
      expect(ran).toMatchObject({ exitCode: 2, files: [] });
      expect(ran.output).toContain("only with Bun's runner");
    });

    test.each([
      ["the whole repository", ""],
      ["the folder of the tests", '[test]\nroot = "tests"\n'],
    ])(
      "runs no file whose path contains a chosen one, with %s as root",
      (_, bunfig) => {
        const odd = {
          "tests/a.test.tsx": "longer",
          "tests/tests/a.test.ts": "nested",
          "tests/[id]/tests/A.test.ts": "odd",
          "tests/i/tests/A.test.ts": "plain",
        };
        using box = repository(
          { a: failsOnce },
          {
            files: ["tests/**/*.test.{ts,tsx}"],
            parts: { first: [A, "tests/i/**"] },
            also: {},
          },
        );
        box.write({ "bunfig.toml": bunfig });
        for (const [file, name] of Object.entries(odd)) {
          box.write({ [file]: testFile(name), [`src/${name}.txt`]: "1" });
        }
        box.commit();
        const runs = new Runs(box);
        expect(runs.push("--part", "first")).toMatchObject({
          exitCode: 0,
          files: ["a", "a", "plain"],
        });
        expect(runs.push("--part", "rest")).toMatchObject({
          exitCode: 0,
          files: ["b", "c", "longer", "nested", "odd"],
        });
      },
    );
  });

  test.each([
    ["no configuration", undefined, "ENOENT"],
    ["an unknown key", JSON.stringify({ ...CONFIG, extra: 1 }), "extra"],
    [
      "a daily command that doesn't exist",
      JSON.stringify({ ...CONFIG, daily: ["plant"] }),
      '"daily" names plant',
    ],
    [
      "patterns that match nothing",
      JSON.stringify({ ...CONFIG, files: ["x"] }),
      "matches no file",
    ],
  ])("is an error with %s", (_, text, said) => {
    using box = repository();
    if (text === undefined) {
      fs.rmSync(path.join(box.root, ".effect-tests.json"));
    } else box.write({ ".effect-tests.json": text });
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({ exitCode: 2, files: [] });
    expect(ran.output).toContain(said);
  });
});

describe("main after a pull request", () => {
  /** Merges the pull request, whose content main then holds, and runs main. */
  const afterMerge = (
    change: (box: Sandbox) => void = () => {},
    event = "push",
    config: object = {},
    env: Readonly<Record<string, string>> = {},
  ) => {
    using box = repository({}, config);
    const runs = new Runs(box);
    expect(runs.start(box.pullRequest({ "src/b.txt": "x" })).passed).toEqual([
      B,
    ]);
    box.git("commit", "-q", "--allow-empty", "-m", "squashed");
    change(box);
    return runs.start({ GITHUB_EVENT_NAME: event, ...env });
  };

  test("runs only what has not run on the same content, and records all of it", () => {
    expect(afterMerge()).toMatchObject({
      exitCode: 0,
      files: ["a", "c", "plants"],
      passed: ["plants", A, B, C],
    });
  });

  test("runs everything when its content differs by one file that no selection knows", () => {
    const ran = afterMerge((box) => {
      box.write({ "docs/a.md": "x" });
      box.commit();
    });
    expect(ran.files).toEqual(["a", "b", "c", "plants"]);
  });

  test("runs everything when someone starts it by hand", () => {
    expect(afterMerge(() => {}, "workflow_dispatch").files).toEqual([
      "a",
      "b",
      "c",
      "plants",
    ]);
  });

  test("runs everything when what the tests read outside the checkout changed", () => {
    const inputs = { inputs: 'echo "${OTHER_REPOSITORY:-first}"' };
    expect(afterMerge(() => {}, "push", inputs).files).not.toContain("b");
    expect(
      afterMerge(() => {}, "push", inputs, { OTHER_REPOSITORY: "second" })
        .files,
    ).toContain("b");
  });

  test("runs everything when a pull request passed on another system", () => {
    const ran = afterMerge((box) => {
      const file = ".git/earlier/999.json";
      const text = box.read(file);
      const other = text.replace(process.platform, "another");
      expect(other).not.toBe(text);
      box.write({ [file]: other });
    });
    expect(ran.files).toContain("b");
  });

  test.each<[string, string, string | undefined, boolean]>([
    ["counts for a test that the list names", "", `echo '["${B}"]'`, false],
    ["doesn't count for another test", "", `echo '["${A}"]'`, true],
    ["doesn't count without a list", "", undefined, true],
    ["doesn't count when the list fails", "", "exit 3", true],
    [
      "doesn't count from another operating system",
      "another-",
      `echo '["${B}"]'`,
      true,
    ],
  ])(
    "a pass on another processor %s",
    (_, platform, anyProcessor, runsAgain) => {
      const ran = afterMerge(
        (box) => {
          const file = ".git/earlier/999.json";
          const text = box.read(file);
          const here = `${process.platform}-${process.arch}`;
          const other = text.replace(
            here,
            `${platform || `${process.platform}-`}other`,
          );
          expect(other).not.toBe(text);
          box.write({ [file]: other });
        },
        "push",
        { anyProcessor },
      );
      expect(ran.exitCode).toBe(0);
      expect(ran.files.includes("b")).toBe(runsAgain);
    },
  );

  test("runs everything when the record can't be read", () => {
    const ran = afterMerge((box) =>
      box.write({ ".git/earlier/999.json": '{"tree":"' }),
    );
    expect(ran).toMatchObject({
      exitCode: 0,
      files: ["a", "b", "c", "plants"],
    });
  });

  test("trusts nothing and records nothing when the checkout holds a change", () => {
    const ran = afterMerge((box) => box.write({ "src/a.txt": "uncommitted" }));
    expect(ran.files).toEqual(["a", "b", "c", "plants"]);
    expect(ran.record).toBe("");
  });
});

describe("a later push to a pull request", () => {
  const start = (
    first: Readonly<Record<string, string>>,
    config: object = {},
  ) => {
    const box = repository({}, config);
    const base = box.git("rev-parse", "HEAD");
    const runs = new Runs(box);
    const before = runs.start(box.pullRequest(first));
    return { box, base, runs, before };
  };

  test("leaves out what passed and can't be affected since", () => {
    const { box, base, runs, before } = start({
      "src/a.txt": "x",
      "src/b.txt": "x",
    });
    using _ = box;
    expect(before.files).toEqual(["a", "b"]);
    const second = runs.start(runs.pushAgain(base, { "src/b.txt": "y" }));
    // Only what ran on this content counts for main.
    expect(second).toMatchObject({ exitCode: 0, files: ["b"], passed: [B] });
    const third = runs.start(runs.pushAgain(base, { "src/c.txt": "z" }));
    expect(third.files).toEqual(["c"]);
    box.git("commit", "-q", "--allow-empty", "-m", "squashed");
    expect(runs.push().files).toEqual(["a", "b", "plants"]);
  });

  test("runs what changed on main in the meantime", () => {
    const { box, base, runs } = start({ "src/a.txt": "x", "src/b.txt": "x" });
    using _ = box;
    box.git("switch", "-q", "-C", "main", base);
    box.write({ "src/a.txt": "" });
    box.write({ "src/c.txt": "other" });
    const newer = box.commit();
    const env = runs.pushAgain(newer, { "docs/a.md": "x" });
    // The pull request affects a and b against the newer main. Neither differs from what passed.
    expect(runs.start(env).files).toEqual([]);
    box.git("switch", "-q", "-C", "main", newer);
    box.write({ shared: "x" });
    const shared = box.commit();
    const again = runs.start(runs.pushAgain(shared, { "docs/b.md": "x" }));
    expect(again.files).toEqual(["a", "b"]);
  });

  test("runs what select names for a change outside the checkout, if it can", () => {
    const { box, base, runs } = start(
      { "src/a.txt": "x", "src/b.txt": "x" },
      {
        inputs: 'echo "${OTHER_REPOSITORY:-first}"',
        selectInputs: true,
        select: `if [ "$BASE_INPUTS" = first ]; then echo '["${A}"]'; else bash select.sh; fi`,
      },
    );
    using _ = box;
    const env = {
      ...runs.pushAgain(base, {}),
      OTHER_REPOSITORY: "second",
    };
    expect(runs.start(env)).toMatchObject({ files: ["a"], passed: [A] });
    // Without a push, this content passed with the other repository of now.
    expect(runs.start(env).files).toEqual([]);
  });

  test("runs everything it selected when the earlier content can't be made again", () => {
    const { box, base, runs } = start({ "src/a.txt": "x", "src/b.txt": "x" });
    using _ = box;
    const file = ".git/earlier/999.json";
    const text = box.read(file);
    const other = text.replace(/"head":"\w+"/u, `"head":"${base}"`);
    expect(other).not.toBe(text);
    box.write({ [file]: other });
    // Nothing that a test reads has changed since, so only the doubt runs them.
    const env = runs.pushAgain(base, { "docs/a.md": "x" });
    expect(runs.start(env).files).toEqual(["a", "b"]);
  });

  test("runs a file again that failed before", () => {
    using box = repository({ a: 'throw new Error("broken")' });
    const base = box.git("rev-parse", "HEAD");
    const runs = new Runs(box);
    const first = runs.start(
      box.pullRequest({ "src/a.txt": "x", "src/b.txt": "x" }),
    );
    expect(first).toMatchObject({ exitCode: 1, passed: [B] });
    const env = runs.pushAgain(base, {
      "tests/a.test.ts": testFile("a"),
    });
    expect(runs.start(env)).toMatchObject({ exitCode: 0, files: ["a"] });
  });
});

describe("a test file that fails", () => {
  /** Fails until it has run this often. */
  const flaky = (times: number) =>
    `if (readFileSync(".git/ran", "utf8").split("a\\n").length <= ${times + 1}) throw new Error("not yet");`;

  test("and passes on the second try runs alone and passes with a warning", () => {
    using box = repository({ a: flaky(1) });
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({
      exitCode: 0,
      files: ["a", "a", "b", "c", "plants"],
      passed: ["plants", A, B, C],
    });
    expect(ran.output).toContain("::warning title=Unreliable test::");
    expect(box.read(".git/summary")).toContain(A);
  });

  test("twice fails the run, which keeps the passes of the others", () => {
    using box = repository({ a: flaky(9) });
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({
      exitCode: 1,
      files: ["a", "a", "b", "c"],
      passed: [B, C],
    });
    expect(box.read(".git/summary")).toBe("");
  });

  test("gets no second try when the pull request changes it", () => {
    using box = repository({ a: flaky(1) });
    const own = box.pullRequest({
      "tests/a.test.ts": testFile("a", `${flaky(1)} //`),
    });
    const ran = new Runs(box).start(own);
    expect(ran).toMatchObject({ exitCode: 1, files: ["a"] });
    expect(ran.output).toContain(`this pull request changes ${A}`);
  });

  test("gets a second try when the pull request changes another test", () => {
    using box = repository({ a: flaky(1) });
    const env = box.pullRequest({
      "src/a.txt": "x",
      "tests/b.test.ts": testFile("b", "//"),
    });
    expect(new Runs(box).start(env)).toMatchObject({
      exitCode: 0,
      files: ["a", "a", "b"],
    });
  });

  test("gets no second try after the run left another file", () => {
    using box = repository({
      a: `require("node:fs").writeFileSync("new.snap", ""); ${flaky(1)}`,
    });
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({
      exitCode: 1,
      files: ["a", "b", "c"],
      passed: [B, C],
    });
    expect(ran.output).toContain("the checkout now holds other files");
  });

  test.each([
    ["ends its process", "process.exit(0);"],
    [
      "fails after its test",
      '}); require("bun:test").afterAll(() => { throw new Error("late");',
    ],
  ])("because it %s never counts as passed", (_, body) => {
    using box = repository({ a: body });
    const ran = new Runs(box).push();
    expect(ran.exitCode).not.toBe(0);
    expect(ran.passed).toEqual([B, C]);
  });

  test("because of something else proves nothing about any file", () => {
    using box = repository(
      {},
      { run: "bash launcher.sh bun test --parallel=2", also: {} },
    );
    box.write({ "launcher.sh": '"$@"\nexit 9\n' });
    box.commit();
    const runs = new Runs(box);
    const files = ["a", "a", "b", "b", "c", "c"];
    for (const _ of ["first", "on the same content"]) {
      expect(runs.push()).toMatchObject({ exitCode: 9, files, passed: [] });
    }
  });

  /** The same three files under the real Vitest, which takes half a minute to start on a busy computer. */
  const underVitest = (a: string, b = "") => {
    const box = repository(
      { a, b },
      {
        run: "node_modules/.bin/vp test run",
        runner: "vitest",
        also: {},
      },
    );
    fs.symlinkSync(
      path.join(import.meta.dirname, "../node_modules"),
      path.join(box.root, "node_modules"),
      "junction",
    );
    box.write({
      ".gitignore": "node_modules\n",
      "package.json": '{ "name": "sandbox", "private": true }\n',
      "vite.config.ts":
        'export default { test: { include: ["tests/*.test.ts"] } };\n',
      ...Object.fromEntries(
        [A, B, C].map((file) => [
          file,
          box.read(file).replace("bun:test", "vite-plus/test"),
        ]),
      ),
    });
    box.commit();
    return box;
  };

  test("under Vitest keeps the passes of the other files", () => {
    using box = underVitest(`throw new Error("no");`);
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 1,
      files: ["a", "a", "b", "c"],
      passed: [B, C],
    });
  }, 180_000);

  test("under Vitest proves nothing beside an uncaught error of another file", () => {
    using box = underVitest(
      `throw new Error("no");`,
      `setTimeout(() => { throw new Error("late"); }, 0);
}); test("waits", async () => {
  await new Promise((done) => setTimeout(done, 200));`,
    );
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({
      exitCode: 1,
      files: ["a", "a", "b", "b", "c", "c"],
      passed: [],
    });
    expect(ran.output).toContain("late");
  }, 180_000);

  test("under Vitest proves nothing when no reporter says that all errors were caught", () => {
    using box = repository(
      {},
      { run: "bash vitest.sh", runner: "vitest", also: {} },
    );
    box.write({
      "vitest.sh": `report="\${3#--outputFile.junit=}"
shift 4
printf '%s\\n' "$@" >> .git/ran
{
  echo '<testsuites failures="1">'
  for file in "$@"; do
    case "$file" in *a.test.ts) failed=1 ;; *) failed=0 ;; esac
    printf '<testsuite name="%s" failures="%s"></testsuite>\\n' "\${file#./}" "$failed"
  done
  echo '</testsuites>'
} > "$report"
exit 1
`,
    });
    box.commit();
    const files = [A, B, C].flatMap((file) => [`./${file}`, `./${file}`]);
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 1,
      files,
      passed: [],
    });
  });

  test("while it loads never counts as passed", () => {
    using box = repository();
    box.write({ "tests/a.test.ts": 'throw new Error("load");\n' });
    box.commit();
    const ran = new Runs(box).push();
    expect(ran).toMatchObject({ exitCode: 1, passed: [B, C] });
  });
});

test("a file with a skipped test passes, and runs again on the same content", () => {
  using box = repository({ a: '}); test.skip("needs a tool", () => {' });
  const runs = new Runs(box);
  expect(runs.push()).toMatchObject({
    exitCode: 0,
    files: ["a", "b", "c", "plants"],
    passed: ["plants", B, C],
  });
  expect(runs.push()).toMatchObject({ exitCode: 0, files: ["a"] });
});

test("a file with a skipped test runs once where every run has the same tools", () => {
  using box = repository(
    { a: '}); test.skip("needs a tool", () => {' },
    { sameMachines: true },
  );
  const runs = new Runs(box);
  expect(runs.push()).toMatchObject({
    exitCode: 0,
    passed: ["plants", A, B, C],
  });
  expect(runs.push()).toMatchObject({ exitCode: 0, files: [] });
  box.write({
    "tests/a.test.ts": testFile(
      "a",
      '}); test.skip("x", () => {}); test("y", () => { throw new Error("no");',
    ),
  });
  box.commit();
  expect(runs.push()).toMatchObject({ exitCode: 1, passed: [B, C] });
});

test("a file that registers no test passes, and runs again on the same content", () => {
  using box = repository();
  box.write({
    "tests/a.test.ts": `import { test } from "bun:test";
import { appendFileSync } from "node:fs";
appendFileSync(".git/ran", "a\\n");
if (process.env.TOOL) test("a", () => {});
`,
  });
  box.commit();
  const runs = new Runs(box);
  expect(runs.push()).toMatchObject({
    exitCode: 0,
    files: ["a", "b", "c", "plants"],
    passed: ["plants", B, C],
  });
  expect(runs.push()).toMatchObject({ exitCode: 0, files: ["a"] });
});

describe("a skipped test where skips need a reason", () => {
  const other = process.platform === "win32" ? "linux" : "win32";
  const SKIPS = '}); test.skip("needs a tool", () => {';
  const start = (
    skipped?: ReadonlyArray<object>,
    body = SKIPS,
    more: object = {},
  ) => {
    const box = repository(
      { a: body },
      { unexplainedSkips: "fail", ...(skipped && { skipped }), ...more },
    );
    return { box, runs: new Runs(box) };
  };
  const row = { files: [A], why: "a needs a tool" };

  test("fails the run without one, keeps the other passes, and runs again", () => {
    const { box, runs } = start();
    using _ = box;
    const ran = runs.push();
    expect(ran).toMatchObject({
      exitCode: 1,
      // The others still say what they find, and the file gets no second try.
      files: ["a", "b", "c", "plants"],
      passed: ["plants", B, C],
    });
    expect(ran.output).toContain("::error title=Tests that did not run::");
    expect(ran.output).toContain(`hold none here: ${A}.`);
    expect(ran.record).toContain(`"failed":["${A}"]`);
    expect(runs.push()).toMatchObject({ exitCode: 1, files: ["a"] });
  });

  test("fails it also where every run has the same tools", () => {
    const { box, runs } = start(undefined, SKIPS, { sameMachines: true });
    using _ = box;
    expect(runs.push()).toMatchObject({
      exitCode: 1,
      passed: ["plants", B, C],
    });
  });

  test("fails it when the file holds no test at all", () => {
    const { box, runs } = start();
    using _ = box;
    box.write({ [A]: "export {};\n" });
    box.commit();
    expect(runs.push()).toMatchObject({ exitCode: 1 });
  });

  test("fails it when only the second try skips", () => {
    const { box, runs } = start(
      undefined,
      `}); const { existsSync } = await import("node:fs");
test.skipIf(existsSync(".git/again"))("once", () => {
  appendFileSync(".git/again", ""); throw new Error("no");`,
    );
    using _ = box;
    expect(runs.push()).toMatchObject({
      exitCode: 1,
      files: ["a", "a", "b", "c", "plants"],
      passed: ["plants", B, C],
    });
  });

  test.each([
    ["on every system", {}, 0],
    ["on this one", { on: [process.platform] }, 0],
    ["on another", { on: [other] }, 1],
    ["for another file too", { files: ["tests/{a,b}.test.ts"] }, 0],
    ["for another file only", { files: [B] }, 1],
  ])("with a reason %s", (_, more, exitCode) => {
    const { box, runs } = start([{ ...row, ...more }]);
    using _box = box;
    expect(runs.push()).toMatchObject({ exitCode });
  });

  test("only warns without the setting", () => {
    using box = repository({ a: SKIPS });
    const ran = new Runs(box).push();
    expect(ran.exitCode).toBe(0);
    expect(ran.output).toContain("::warning title=Tests that did not run::");
  });

  test("stops at a reason for a file that is gone", () => {
    const { box, runs } = start([row, { ...row, files: ["tests/z.test.ts"] }]);
    using _ = box;
    const ran = runs.push();
    expect(ran).toMatchObject({ exitCode: 2, files: [] });
    expect(ran.output).toContain("tests/z.test.ts, which matches no test file");
  });
});

describe("a test command that hides something", () => {
  test.each([
    ["the exit code", '"$@" || true'],
    ["the first file", '"${@:1:4}" "${@:6}"'],
    ["the last file", '"${@:1:$#-1}"'],
    ["the report", '"$1" "$2" "${@:5}"'],
    // Each file gets a run and a report of its own, and only the last one's exit code counts.
    [
      "all but the last run",
      'code=0; for f in "${@:5}"; do code=0; "${@:1:4}" "$f" || code=$?; done; exit "$code"',
    ],
  ])("such as %s fails the run", (_, launcher) => {
    using box = repository(
      { a: 'throw new Error("broken")' },
      { run: "bash launcher.sh bun test --parallel=2", also: {} },
    );
    // The two options of the report come after the command that starts Bun.
    box.write({
      "launcher.sh": `set -- "$1" "$2" "$4" "$5" "\${@:6}"\n${launcher}\n`,
    });
    box.commit();
    const ran = new Runs(box).push();
    expect(ran.exitCode, ran.output).not.toBe(0);
    expect(ran.passed ?? []).not.toContain(A);
  });

  test("passes when it hides nothing", () => {
    using box = repository(
      {},
      { run: "bash launcher.sh bun test --parallel=2", also: {} },
    );
    box.write({ "launcher.sh": '"$@"\n' });
    box.commit();
    expect(new Runs(box).push()).toMatchObject({
      exitCode: 0,
      passed: [A, B, C],
    });
  });
});

test("a command after the tests runs when selected, and fails the run without counting as passed", () => {
  using box = repository();
  const runs = new Runs(box);
  const broken = runs.start(box.pullRequest({ "plants/broken": "" }));
  expect(broken).toMatchObject({ exitCode: 1, files: ["plants"], passed: [] });
  expect(broken.output).toContain("plants failed.");
});

test("a report from Windows names its files as Git does", () => {
  const xml = `<testsuites><testsuite name="a" file="packages\\a\\a.test.ts"><testcase name="x" file="packages\\a\\a.test.ts"/></testsuite><testsuite name="D:\\work\\b.test.ts"><testcase name="y"><failure/></testcase></testsuite></testsuites>`;
  expect(readJunit(xml, "D:\\work", path.win32)).toEqual(
    Result.succeed({
      passed: new Set(["packages/a/a.test.ts"]),
      failed: new Set(["b.test.ts"]),
      incomplete: new Set(),
    }),
  );
});

describe("the report of Vitest", () => {
  const suite = (name: string, failures: number, body: string) =>
    `<testsuite name="${name}" tests="2" failures="${failures}" errors="0">${body}</testsuite>`;
  const report = (failures: number, ...suites: ReadonlyArray<string>) =>
    `<?xml version="1.0"?>\n<testsuites name="vitest tests" failures="${failures}" errors="0">${suites.join("")}</testsuites>\n`;
  const read = (xml: string) =>
    Result.map(readJunit(xml, "/work"), ({ failed, passed }) => ({
      failed: [...failed],
      passed: [...passed],
    }));

  test("names each file by its suite", () => {
    const xml = report(
      1,
      suite("src/a.test.ts", 0, '<testcase classname="x" name="y"/>'),
      suite(
        "src/b.test.ts",
        1,
        `<testcase name="z"><failure message="&lt;/testsuites&gt;">text</failure></testcase>`,
      ),
    );
    expect(read(xml)).toEqual(
      Result.succeed({ failed: ["src/b.test.ts"], passed: ["src/a.test.ts"] }),
    );
  });

  test("takes a failed test at its word when the suite counts none", () => {
    const failed =
      '<testcase name="z"><failure message="no">no</failure></testcase>';
    expect(read(report(0, suite("a.test.ts", 0, failed)))).toEqual(
      Result.succeed({ failed: ["a.test.ts"], passed: [] }),
    );
  });

  test("ignores tags inside quoted output", () => {
    const xml = report(
      0,
      suite(
        "a.test.ts",
        0,
        '<system-out><![CDATA[<testsuite name="z"><failure>]]></system-out>',
      ),
    );
    expect(read(xml)).toEqual(
      Result.succeed({ failed: [], passed: ["a.test.ts"] }),
    );
  });

  test("counts for nothing without its end, or when it hides which file failed", () => {
    const whole = report(0, suite("a.test.ts", 0, ""));
    expect(Result.isFailure(read(whole.slice(0, -9)))).toBe(true);
    expect(Result.isFailure(read(report(2, suite("a.test.ts", 0, ""))))).toBe(
      true,
    );
  });
});
