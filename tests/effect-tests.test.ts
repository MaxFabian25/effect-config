import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Result, Schema } from "effect";
import { readJunit } from "../src/junit.ts";
import { Sandbox } from "./sandbox.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** Writes its name down each time it runs. */
const testFile = (name: string, body = "") =>
  `import { test } from "bun:test";
import { appendFileSync, readFileSync } from "node:fs";
test("${name}", () => {
  appendFileSync(".git/ran", "${name}\\n");
  readFileSync("src/${name}.txt");
  ${body}
});
`;

/** src/a.txt belongs to tests/a.test.ts, and "shared" to every test. */
const SELECT = `if ! git diff --quiet "$BASE_SHA" -- shared; then echo '{"everything":"shared changed"}'; exit; fi
names="$(git diff --name-only "$BASE_SHA" -- src tests | sed 's#^src/\\(.*\\).txt$#tests/\\1.test.ts#' | sort -u | sed 's/.*/"&"/')"
if ! git diff --quiet "$BASE_SHA" -- plants; then names="$names"$'\\n"plants"'; fi
printf '[%s]' "$(sed '/^$/d' <<< "$names" | paste -sd,)"
`;

const CONFIG = {
  files: ["tests/*.test.ts"],
  run: "bun --no-env-file test --parallel=2",
  select: "bash select.sh",
  also: { plants: "echo plants >> .git/ran; test ! -e plants/broken" },
};

const repository = (
  bodies: Readonly<Record<string, string>> = {},
  config: object = {},
) => {
  const box = new Sandbox({
    ".effect-tests.json": JSON.stringify({ ...CONFIG, ...config }),
    "select.sh": SELECT,
    shared: "",
    "plants/list": "",
    ...Object.fromEntries(
      ["a", "b", "c"].flatMap((name) => [
        [`src/${name}.txt`, ""],
        [`tests/${name}.test.ts`, testFile(name, bodies[name])],
      ]),
    ),
  });
  box.commit();
  return box;
};

/** What a workflow passes on. Each record is the newest one until the next. */
class Runs {
  readonly box: Sandbox;
  #records = 0;

  constructor(box: Sandbox) {
    this.box = box;
  }

  start(env: Readonly<Record<string, string>>, ...args: ReadonlyArray<string>) {
    const { box } = this;
    fs.rmSync(path.join(box.root, ".git/ran"), { force: true });
    const record = path.join(box.root, ".git/record.json");
    fs.rmSync(record, { force: true });
    const ran = box.cli(["tests", ...args], {
      EFFECT_TESTS_EARLIER: path.join(box.root, ".git/earlier"),
      EFFECT_TESTS_RECORD: record,
      GITHUB_STEP_SUMMARY: path.join(box.root, ".git/summary"),
      ...env,
    });
    const text = box.read(".git/record.json");
    this.#records += 1;
    if (text !== "") {
      box.write({ [`.git/earlier/${1000 - this.#records}.json`]: text });
    }
    return {
      ...ran,
      files: box.read(".git/ran").split("\n").filter(Boolean).sort(),
      passed: text === "" ? undefined : decodeRecord(text).passed,
      record: text,
    };
  }

  push = (...args: ReadonlyArray<string>) =>
    this.start({ GITHUB_EVENT_NAME: "push" }, ...args);

  /** Another push to the pull request, which GitHub merges into `base` again. */
  pushAgain(
    base: string,
    files: Readonly<Record<string, string>>,
  ): Readonly<Record<string, string>> {
    const { box } = this;
    box.git("switch", "-q", "topic");
    box.write(files);
    const sha = box.commit();
    box.git("switch", "-q", "-C", "main", base);
    box.git("merge", "-q", "--no-ff", "--no-edit", "topic");
    const event = path.join(box.root, ".git", "event.json");
    fs.writeFileSync(
      event,
      JSON.stringify({ pull_request: { head: { sha } } }),
    );
    return {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
    };
  }
}

// oxlint-disable-next-line anti-slop/require-excess-property-error -- the tests look at one key of the record
const decodeRecord = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ passed: Schema.Array(Schema.String) })),
  { onExcessProperty: "ignore" },
);

const A = "tests/a.test.ts";
const B = "tests/b.test.ts";
const C = "tests/c.test.ts";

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

  test.each([
    ["no configuration", undefined, "ENOENT"],
    ["an unknown key", JSON.stringify({ ...CONFIG, extra: 1 }), "extra"],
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
  const start = (first: Readonly<Record<string, string>>) => {
    const box = repository();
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

  test("under Vitest may hide an uncaught error of another file, so all run again", () => {
    using box = repository(
      {},
      { run: "bash vitest.sh", runner: "vitest", also: {} },
    );
    // Vitest ends with 1 for the error, and its report names only the test that failed.
    box.write({
      "vitest.sh": `report="\${3#--outputFile.junit=}"
shift 3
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
