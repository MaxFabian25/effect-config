import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import type { Sandbox } from "./sandbox.ts";
import { A, B, C, CONFIG, repository, Runs } from "./test-runs.ts";

// These start processes, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe("a push to main with the records of its earlier commits", () => {
  class Main extends Runs {
    /** The commits whose run failed without a record. */
    lost: ReadonlyArray<string> = [];
    /** Changes what the workflow hands over to the next run. */
    change = () => {};
    #count = 0;

    override start(
      env: Readonly<Record<string, string>>,
      ...args: ReadonlyArray<string>
    ) {
      const { box } = this;
      // Each run here has a content of its own, so only the records of main count.
      const folder = path.join(box.root, ".git/earlier");
      for (const name of fs.existsSync(folder) ? fs.readdirSync(folder) : []) {
        if (name !== "main") fs.rmSync(path.join(folder, name));
      }
      box.write({
        ".git/earlier/main/lost": this.lost.map((sha) => `${sha}\n`).join(""),
      });
      this.change();
      const ran = super.start(env, ...args);
      this.#count += 1;
      if (ran.record !== "") {
        box.write({
          [`.git/earlier/main/${1000 - this.#count}.json`]: ran.record,
        });
      }
      return ran;
    }

    merge(files: Readonly<Record<string, string>>) {
      this.box.write(files);
      this.box.commit();
      return this.push();
    }

    /** The same, after every test has passed on this content before, such as in the pull request. */
    mergePassed(
      files: Readonly<Record<string, string>>,
      env: Readonly<Record<string, string>> = {},
    ) {
      const { box } = this;
      box.write(files);
      box.commit();
      const tree = box.git("rev-parse", "HEAD^{tree}");
      const passed = box
        .read(FIRST)
        .replace(/"tree":"\w+"/u, `"tree":"${tree}"`)
        .replace(/,"kept":.*/su, "}");
      this.change = () => box.write({ ".git/earlier/1.json": passed });
      const ran = this.start({ GITHUB_EVENT_NAME: "push", ...env });
      this.change = () => {};
      return ran;
    }

    /** Runs an older commit, and then goes back to main. */
    at(commit: string, event: string) {
      const { box } = this;
      box.git("checkout", "-q", "--detach", commit);
      const ran = this.start({ GITHUB_EVENT_NAME: event });
      box.git("switch", "-q", "main");
      return ran;
    }
  }
  const EVERYTHING = ["a", "b", "c", "plants"];
  const FIRST = ".git/earlier/main/999.json";
  /** Test a also reads a file that the selection knows nothing about. */
  const HIDDEN =
    'if (readFileSync("hidden", "utf8") === "broken") throw new Error("broken");';
  const start = (a = HIDDEN, config: object = {}) => {
    const box = repository({ a }, config);
    box.write({ hidden: "" });
    box.commit();
    const main = new Main(box);
    const files = "daily" in config ? ["a", "b", "c"] : EVERYTHING;
    expect(main.push()).toMatchObject({ exitCode: 0, files });
    return { box, main };
  };

  test("takes the named passes of another processor, and each of its failures", () => {
    using box = repository({}, { anyProcessor: `echo '["${A}","${B}"]'` });
    const main = new Main(box);
    main.change = () => {
      const folder = path.join(box.root, ".git/earlier/main");
      for (const name of fs.readdirSync(folder)) {
        const file = `.git/earlier/main/${name}`;
        box.write({
          [file]: box
            .read(file)
            .replace(
              `"${process.platform}-${process.arch}"`,
              `"${process.platform}-other"`,
            ),
        });
      }
    };
    expect(main.push().files).toEqual(["a", "b", "c", "plants"]);
    expect(main.merge({ "src/a.txt": "x" }).files).toEqual([
      "a",
      "c",
      "plants",
    ]);
    // Without src/b.txt its test fails.
    fs.rmSync(path.join(box.root, "src/b.txt"));
    expect(main.merge({}).exitCode).toBe(1);
    expect(main.merge({ "src/a.txt": "y" }).files).toContain("b");
  });

  test("runs what changed since each test last passed", () => {
    const { box, main } = start();
    using _ = box;
    expect(main.merge({ "src/b.txt": "x" })).toMatchObject({
      exitCode: 0,
      files: ["b"],
      // The others didn't run on this content, so no other run may rely on it.
      passed: [B],
    });
    // The workflow hands over only the newest records, so each has to pass on what the older ones said.
    fs.rmSync(path.join(box.root, FIRST));
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
    expect(main.merge({ "src/a.txt": "x", "plants/list": "x" }).files).toEqual([
      "a",
      "plants",
    ]);
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
    expect(main.merge({ shared: "x" }).files).toEqual(EVERYTHING);
  });

  test("runs everything daily and by hand", () => {
    const { box, main } = start();
    using _ = box;
    for (const event of ["schedule", "workflow_dispatch"]) {
      const ran = main.start({ GITHUB_EVENT_NAME: event });
      expect(ran.files).toEqual(EVERYTHING);
    }
  });

  test("leaves out a file with a skipped test, because the same computer skips it again", () => {
    const { box, main } = start('}); test.skip("needs a tool", () => {');
    using _ = box;
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
  });

  test.each<[string, (box: Sandbox) => void]>([
    [
      "GitHub's answer has no end",
      (box) => fs.rmSync(path.join(box.root, ".git/earlier/main/lost")),
    ],
    [
      "one of the records can't be read",
      (box) => box.write({ ".git/earlier/main/1.json": '{"tree":"' }),
    ],
    [
      "one of them is from a version of this package that names no failures",
      (box) =>
        box.write({ [FIRST]: box.read(FIRST).replace(',"failed":[]', "") }),
    ],
    [
      "the tests passed on another system",
      (box) =>
        box.write({
          [FIRST]: box.read(FIRST).replace(process.platform, "another"),
        }),
    ],
    [
      "they passed more than 30 hours ago",
      (box) =>
        box.write({
          [FIRST]: box
            .read(FIRST)
            .replaceAll(
              /"at":(\d+)/gu,
              (_, at) => `"at":${Number(at) - 30 * 60 * 60 * 1000}`,
            ),
        }),
    ],
  ])("runs everything when %s", (_, change) => {
    const { box, main } = start();
    using _box = box;
    main.change = () => change(box);
    const ran = main.merge({ "docs/a.md": "x" });
    expect(ran).toMatchObject({ exitCode: 0, files: EVERYTHING });
  });

  test("runs everything when what the tests read outside the checkout changed", () => {
    const { box, main } = start(HIDDEN, { inputs: "cat .git/other || echo 1" });
    using _ = box;
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
    box.write({ ".git/other": "2" });
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual(EVERYTHING);
  });

  test("runs what select names for a change outside the checkout, if it can", () => {
    const { box, main } = start(HIDDEN, {
      inputs: "cat .git/other || echo 1",
      selectInputs: true,
      // Only test a reads the other repository.
      select: `if [ "$BASE_INPUTS" = 1 ]; then echo '["${A}"]'; else bash select.sh; fi`,
    });
    using _ = box;
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
    box.write({ ".git/other": "2" });
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual(["a"]);
    expect(main.merge({ "docs/a.md": "z" }).files).toEqual([]);
    box.write({ ".git/other": "3", "docs/a.md": "x" });
    box.commit();
    // `select` knows nothing about the checks before the tests.
    const other = { EFFECT_TESTS_SETTINGS: "2", GITHUB_EVENT_NAME: "push" };
    expect(main.start(other).files).toEqual(EVERYTHING);
  });

  test("runs everything when the repository starts to name what lies outside", () => {
    const { box, main } = start();
    using _ = box;
    const config = { ...CONFIG, inputs: "echo 1", selectInputs: true };
    expect(
      main.merge({ ".effect-tests.json": JSON.stringify(config) }).files,
    ).toEqual(EVERYTHING);
  });

  test("asks select once, however often a test has changed", () => {
    const { box, main } = start(HIDDEN, {
      select: "echo asked >> .git/asked; bash select.sh",
    });
    using _ = box;
    for (const text of ["x", "y", "z"]) {
      expect(main.merge({ "src/a.txt": text }).files).toEqual(["a"]);
    }
    expect(box.read(".git/asked")).toBe("asked\n".repeat(3));
  });

  test("asks about a newer commit too when an older one's run ended last", () => {
    const { box, main } = start();
    using _ = box;
    const older = box.git("rev-parse", "HEAD");
    expect(main.merge({ shared: "x" }).files).toEqual(EVERYTHING);
    expect(main.at(older, "schedule").exitCode).toBe(0);
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
  });

  test("repeats what failed until it passes, although no change reaches it", () => {
    const { box, main } = start();
    using _ = box;
    // The daily run is what finds this.
    expect(main.merge({ hidden: "broken" })).toMatchObject({
      exitCode: 0,
      files: [],
    });
    const daily = main.start({ GITHUB_EVENT_NAME: "schedule" });
    expect(daily).toMatchObject({ exitCode: 1, files: ["a", "a", "b", "c"] });
    // The planted errors come after the tests, so they have not run either.
    for (const text of ["x", "y"]) {
      expect(main.merge({ "docs/a.md": text })).toMatchObject({
        exitCode: 1,
        files: ["a", "a"],
      });
    }
    expect(main.merge({ hidden: "" })).toMatchObject({
      exitCode: 0,
      files: ["a", "plants"],
    });
    expect(main.merge({ "docs/a.md": "z" }).files).toEqual([]);
  });

  test("counts what a pull request passed on the same content, now and for later pushes", () => {
    const { box, main } = start();
    using _ = box;
    expect(main.mergePassed({ shared: "x" })).toMatchObject({
      exitCode: 0,
      files: [],
    });
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
  });

  describe("after a pull request whose own run passed, and another merge", () => {
    /** Merges a change to b that its pull request tested on `base`, after main got `meanwhile`. */
    const land = (
      { box, main }: ReturnType<typeof start>,
      meanwhile: Readonly<Record<string, string>>,
      {
        base = box.git("rev-parse", "main"),
        files = { "src/b.txt": "x" },
        handedOver = {},
        passed = [B],
      }: {
        readonly base?: string;
        readonly files?: Readonly<Record<string, string>>;
        /** What the workflow hands over besides the pull request's record. */
        readonly handedOver?: Readonly<Record<string, string>>;
        readonly passed?: ReadonlyArray<string>;
      } = {},
    ) => {
      box.git("switch", "-q", "-c", "topic", base);
      box.write(files);
      box.commit();
      const [head, tree] = [
        box.git("rev-parse", "HEAD"),
        box.git("rev-parse", "HEAD^{tree}"),
      ];
      box.git("switch", "-q", "main");
      box.write(meanwhile);
      box.commit();
      box.git("merge", "-q", "--squash", "topic");
      box.commit();
      const record = box
        .read(FIRST)
        .replace(/"tree":"\w+"/u, `"tree":"${tree}","base":"${base}"`)
        .replace(/"head":"\w+"/u, `"head":"${head}"`)
        .replace(/"passed":.*/su, `"passed":${JSON.stringify(passed)}}`);
      main.change = () =>
        box.write({
          ".git/earlier/1.json": record,
          ...handedOver,
        });
      const ran = main.push();
      main.change = () => {};
      return ran;
    };

    test("leaves out what the other merge can't affect, now and for later pushes", () => {
      const started = start();
      using _ = started.box;
      const ran = land(started, { "src/a.txt": "x" });
      expect(ran).toMatchObject({ exitCode: 0, files: ["a"] });
      expect(ran.output).toContain(B);
      expect(started.main.merge({ "docs/a.md": "x" }).files).toEqual([]);
      expect(started.main.merge({ "src/b.txt": "y" }).files).toEqual(["b"]);
    });

    /** Checks out main with two pull requests, as the workflow does. */
    const join = (box: Sandbox) => {
      const base = box.git("rev-parse", "HEAD");
      const heads = ["b", "c"].map((name) => {
        box.git("switch", "-q", "-c", `topic-${name}`, base);
        box.write({ [`src/${name}.txt`]: "x" });
        return box.commit();
      });
      // The run joins both in a commit that nobody else gets, and names them in its record.
      box.git("switch", "-q", "--detach", heads[0] ?? "");
      box.git("merge", "-q", "--no-edit", heads[1] ?? "");
      box.git("switch", "-q", "-c", "tested", base);
      const joined = box.git("rev-parse", "HEAD@{1}");
      box.git("merge", "-q", "--no-ff", "--no-edit", joined);
      const event = path.join(box.root, ".git", "event.json");
      fs.writeFileSync(
        event,
        JSON.stringify({ pull_request: { head: { sha: heads[0] } } }),
      );
      const run = (pair: string) =>
        new Runs(box).start({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: event,
          EFFECT_TESTS_PAIR: pair,
        });
      return { base, heads, joined, run };
    };

    test("selects what two pull requests can affect together", () => {
      const { box } = start();
      using _ = box;
      const { base, heads, run } = join(box);
      const ran = run(heads.join(" "));
      expect(ran.files).toEqual(["b", "c"]);
      expect(ran.record).toContain(`"pair":["${heads.join('","')}"]`);
      fs.rmSync(path.join(box.root, ".git/earlier"), { recursive: true });
      // The checkout holds another change than the one that the workflow names.
      expect(run(`${heads[0]} ${base}`).files).toEqual(EVERYTHING);
    });

    test("leaves out what two pull requests passed together", () => {
      const { box, main } = start();
      using _ = box;
      const { heads, joined, run } = join(box);
      const record = run(heads.join(" ")).record.replaceAll(
        joined,
        "0".repeat(40),
      );
      box.git("switch", "-q", "main");
      box.write({ "src/a.txt": "x" });
      box.commit();
      for (const head of heads) box.git("cherry-pick", head);
      main.change = () => box.write({ ".git/earlier/1.json": record });
      expect(main.push()).toMatchObject({ exitCode: 0, files: ["a"] });
    });

    test("runs what both can affect", () => {
      const started = start();
      using _ = started.box;
      expect(land(started, { shared: "x" }).files).toEqual(EVERYTHING);
    });

    test("runs what the pull request's run never passed", () => {
      const started = start();
      using _ = started.box;
      expect(land(started, { "src/a.txt": "x" }, { passed: [] }).files).toEqual(
        ["a", "b"],
      );
    });

    test.each([
      ["before", 1],
      ["after", 0],
    ])(
      "repeats what fails on main, although a pull request from %s the failure passed it",
      (_, back) => {
        const started = start();
        using _box = started.box;
        started.main.merge({ hidden: "broken" });
        const base = started.box.git("rev-parse", `main~${back}`);
        expect(
          started.main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode,
        ).toBe(1);
        const ran = land(
          started,
          { "docs/a.md": "x" },
          { base, passed: [A, B] },
        );
        expect(ran).toMatchObject({ exitCode: 1, files: ["a", "a"] });
      },
    );

    test("takes no pass from before a failure on main, also once that is repaired", () => {
      const started = start();
      using _ = started.box;
      const { box, main } = started;
      const base = box.git("rev-parse", "main");
      main.merge({ hidden: "broken" });
      expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
      expect(main.merge({ hidden: "" }).files).toEqual(["a", "plants"]);
      const files = { "src/a.txt": "x" };
      const passed = [A];
      expect(
        land(started, { "docs/a.md": "x" }, { base, files, passed }).files,
      ).toEqual(["a"]);
    });

    test("forgets a failure that main answered with another version, also over a reused pass", () => {
      const started = start();
      using _ = started.box;
      const { box, main } = started;
      for (const [version, hidden] of [
        ["2", "broken"],
        ["3", ""],
      ] as const) {
        box.write({ hidden });
        box.commit();
        const ran = main.start({
          EFFECT_TESTS_SETTINGS: version,
          GITHUB_EVENT_NAME: "push",
        });
        expect(ran.exitCode).toBe(hidden === "" ? 0 : 1);
      }
      const passed = [A, B, C, "plants"];
      expect(land(started, { "docs/a.md": "x" }, { passed }).files).toEqual([]);
      // Later the workflow no longer hands over the run that passed.
      fs.rmSync(path.join(box.root, ".git/earlier/main/997.json"));
      expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
    });

    test("runs everything when the records of main can't be read", () => {
      const started = start();
      using _ = started.box;
      const handedOver = { ".git/earlier/main/1.json": '{"tree":"' };
      expect(land(started, { "src/a.txt": "x" }, { handedOver }).files).toEqual(
        EVERYTHING,
      );
    });
  });

  test("repeats what failed, although it once passed on the same content", () => {
    const { box, main } = start(
      'if (process.env.DOWN) throw new Error("down");',
    );
    using _ = box;
    const DOWN = { DOWN: "1" };
    const push = { ...DOWN, GITHUB_EVENT_NAME: "push" };
    const daily = main.start({ ...DOWN, GITHUB_EVENT_NAME: "schedule" });
    expect(daily.exitCode).toBe(1);
    box.write({ "src/b.txt": "x" });
    box.commit();
    expect(main.start(push).exitCode).toBe(1);
    // This brings back the content on which every test had passed.
    expect(main.mergePassed({ "src/b.txt": "" }, DOWN)).toMatchObject({
      exitCode: 1,
      files: ["a", "a"],
    });
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual(["a", "plants"]);
  });

  test("repeats what an older commit failed after a newer one had reused a pass", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ hidden: "broken" });
    const older = box.git("rev-parse", "HEAD");
    expect(main.mergePassed({ hidden: "" }).files).toEqual([]);
    expect(main.at(older, "schedule").exitCode).toBe(1);
    expect(main.merge({ "docs/a.md": "x" })).toMatchObject({
      exitCode: 0,
      files: ["a", "plants"],
    });
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
  });

  test("remembers over a reused pass that the test has run since the failure", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ hidden: "broken" });
    expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
    expect(main.merge({ hidden: "" }).files).toEqual(["a", "plants"]);
    expect(main.mergePassed({ "src/a.txt": "x" }).files).toEqual([]);
    // Of the older runs, the workflow hands over only the one that failed.
    for (const old of [999, 998, 996]) {
      fs.rmSync(path.join(box.root, `.git/earlier/main/${old}.json`));
    }
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
  });

  test("repeats what failed in a run with another version of the workflow", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ hidden: "broken" });
    const newer = main.start({
      EFFECT_TESTS_SETTINGS: "2",
      GITHUB_EVENT_NAME: "push",
    });
    // No pass of the other version counts, so this ran everything.
    expect(newer).toMatchObject({ exitCode: 1, files: ["a", "a", "b", "c"] });
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual(["a", "a"]);
  });

  test("forgets a failure once the test has passed later, whatever the version of the workflow was", () => {
    const { box, main } = start();
    using _ = box;
    const version = (EFFECT_TESTS_SETTINGS: string) => ({
      EFFECT_TESTS_SETTINGS,
      GITHUB_EVENT_NAME: "push",
    });
    box.write({ hidden: "broken" });
    box.commit();
    expect(main.start(version("2")).exitCode).toBe(1);
    box.write({ hidden: "" });
    box.commit();
    expect(main.start(version("3"))).toMatchObject({
      exitCode: 0,
      files: EVERYTHING,
    });
    expect(main.mergePassed({ "src/a.txt": "x" }).files).toEqual([]);
    // Later the workflow no longer hands over the run that passed.
    fs.rmSync(path.join(box.root, ".git/earlier/main/997.json"));
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual([]);
  });

  test("forgets a failure that a later commit answered, although the failed one passed again after that", () => {
    const { box, main } = start(
      'if (process.getBuiltinModule("node:fs").existsSync(".git/down")) throw new Error("down");',
    );
    using _ = box;
    box.write({ ".git/down": "" });
    expect(main.merge({ "src/a.txt": "x" }).exitCode).toBe(1);
    const failed = box.git("rev-parse", "HEAD");
    fs.rmSync(path.join(box.root, ".git/down"));
    expect(main.merge({ "docs/a.md": "x" })).toMatchObject({
      exitCode: 0,
      files: ["a"],
    });
    expect(main.at(failed, "schedule").exitCode).toBe(0);
    expect(main.mergePassed({ "src/a.txt": "y" }).files).toEqual([]);
    // Later the workflow no longer hands over the newer commit's run.
    fs.rmSync(path.join(box.root, ".git/earlier/main/997.json"));
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
  });

  test("repeats what failed here, although it has passed later on another system", () => {
    const { box, main } = start();
    using _ = box;
    box.write({ hidden: "broken" });
    box.commit();
    expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
    box.write({ hidden: "" });
    box.commit();
    expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(0);
    const later = ".git/earlier/main/997.json";
    box.write({
      [later]: box
        .read(later)
        .replace(/"system":"[^"]+"/u, '"system":"elsewhere-x64"'),
    });
    expect(main.mergePassed({ "docs/a.md": "x" }).files).toEqual([
      "a",
      "plants",
    ]);
  });

  test("repeats a failed command after the tests", () => {
    const { box, main } = start();
    using _ = box;
    expect(main.merge({ "plants/broken": "" }).exitCode).toBe(1);
    expect(main.merge({ "docs/a.md": "x" })).toMatchObject({
      exitCode: 1,
      files: ["plants"],
    });
  });

  describe("with a command that only the daily run needs", () => {
    const DAILY = {
      also: { plants: "echo plants >> .git/ran; test ! -e .git/down" },
      daily: ["plants"],
    };

    test("leaves it out where nothing carries it over, and doesn't call it passed", () => {
      const { box, main } = start(HIDDEN, DAILY);
      using _ = box;
      expect(main.merge({ shared: "x", "plants/list": "x" })).toMatchObject({
        exitCode: 0,
        files: ["a", "b", "c"],
        passed: [A, B, C],
      });
      const newVersion = main.start({
        EFFECT_TESTS_SETTINGS: "2",
        GITHUB_EVENT_NAME: "push",
      });
      expect(newVersion.files).toEqual(["a", "b", "c"]);
      expect(newVersion.output).toContain("Left to the daily run (1)\nplants");
      expect(newVersion.output).toContain(
        "3 of 4 to run, 0 passed before, 1 left to the daily run, 0 not affected.",
      );
      expect(newVersion.record).not.toContain("plants");
      for (const event of ["schedule", "workflow_dispatch"]) {
        const ran = main.start({ GITHUB_EVENT_NAME: event });
        expect(ran.files, event).toEqual(EVERYTHING);
      }
    });

    test("repeats it from its failure to its next pass, over pushes that left it out", () => {
      const { box, main } = start(HIDDEN, DAILY);
      using _ = box;
      expect(main.merge({ shared: "x" }).files).toEqual(["a", "b", "c"]);
      box.write({ ".git/down": "" });
      expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
      for (const text of ["x", "y"]) {
        expect(main.merge({ "docs/a.md": text })).toMatchObject({
          exitCode: 1,
          files: ["plants"],
        });
      }
      fs.rmSync(path.join(box.root, ".git/down"));
      expect(main.merge({ "docs/a.md": "z" })).toMatchObject({
        exitCode: 0,
        files: ["plants"],
      });
      expect(main.merge({ shared: "y" }).files).toEqual(["a", "b", "c"]);
    });

    test("runs it when the records can't say whether it failed, unless it passed on the same content", () => {
      const { box, main } = start(HIDDEN, DAILY);
      using _ = box;
      const unreadable = () =>
        fs.rmSync(path.join(box.root, ".git/earlier/main/lost"));
      main.change = unreadable;
      const ran = main.merge({ shared: "x" });
      expect(ran.files).toEqual(EVERYTHING);
      main.change = () => {
        unreadable();
        box.write({ ".git/earlier/1.json": ran.record });
      };
      expect(main.push().files).toEqual([]);
    });
  });

  test("repeats a failure that stands alone, and says why", () => {
    const { box, main } = start(HIDDEN, {
      also: { plants: "echo plants >> .git/ran; test ! -e .git/down" },
    });
    using _ = box;
    box.write({ ".git/down": "" });
    expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
    const ran = main.merge({ "docs/a.md": "x" });
    expect(ran).toMatchObject({ exitCode: 1, files: ["plants"] });
    expect(ran.output).toContain(
      "Failed on main, and not passed on a later commit",
    );
  });

  test("repeats what an older commit failed after newer ones had passed", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ hidden: "broken" });
    const older = box.git("rev-parse", "HEAD");
    expect(main.merge({ "docs/a.md": "x" })).toMatchObject({
      exitCode: 0,
      files: [],
    });
    expect(main.at(older, "schedule").exitCode).toBe(1);
    expect(main.merge({ "docs/a.md": "y" })).toMatchObject({
      exitCode: 1,
      files: ["a", "a"],
    });
  });

  test("forgets an older commit's failure once the test has passed on a newer one", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ hidden: "broken" });
    const older = box.git("rev-parse", "HEAD");
    expect(main.merge({ hidden: "", "src/a.txt": "x" }).files).toEqual(["a"]);
    // Its run ends last.
    expect(main.at(older, "schedule").exitCode).toBe(1);
    expect(main.merge({ "docs/a.md": "x" })).toMatchObject({
      exitCode: 0,
      files: ["plants"],
    });
  });

  test("runs a test again when its repair is reverted, although it once held on that content", () => {
    const { box, main } = start(
      'if (readFileSync("hidden", "utf8") + readFileSync("src/a.txt", "utf8") === "broken") throw new Error("broken");',
    );
    using _ = box;
    // The push leaves test a out and records that it holds here.
    expect(main.merge({ hidden: "broken" }).files).toEqual([]);
    expect(main.start({ GITHUB_EVENT_NAME: "schedule" }).exitCode).toBe(1);
    expect(main.merge({ "src/a.txt": " repaired" })).toMatchObject({
      exitCode: 0,
      files: ["a", "plants"],
    });
    expect(main.merge({ "src/a.txt": "" })).toMatchObject({
      exitCode: 1,
      files: ["a", "a"],
    });
  });

  test("repeats a test that both passed and failed on one commit", () => {
    const { box, main } = start(
      'if (process.env.UNRELIABLE) throw new Error("now and then");',
    );
    using _ = box;
    const env = { GITHUB_EVENT_NAME: "schedule" };
    expect(main.start({ ...env, UNRELIABLE: "1" }).exitCode).toBe(1);
    expect(main.start(env).exitCode).toBe(0);
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual(["a", "plants"]);
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
  });

  test("takes nothing from a newer commit when an older one runs again", () => {
    const { box, main } = start();
    using _ = box;
    main.merge({ "src/b.txt": "x" });
    const older = box.git("rev-parse", "HEAD");
    main.merge({ "src/b.txt": "y" });
    fs.rmSync(path.join(box.root, FIRST));
    fs.rmSync(path.join(box.root, ".git/earlier/main/998.json"));
    expect(main.at(older, "push").files).toEqual(EVERYTHING);
  });

  test("runs everything after a failed run that left no record, until it has passed", () => {
    const { box, main } = start();
    using _ = box;
    main.lost = [box.git("rev-parse", "HEAD")];
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual(EVERYTHING);
    expect(main.merge({ "docs/a.md": "y" }).files).toEqual([]);
  });

  test("repeats what a run had to test when something stopped it midway", () => {
    const { box, main } = start(HIDDEN, {
      run: `if [ -e .git/stop ]; then kill -9 "$PPID"; exit 1; fi; ${CONFIG.run}`,
    });
    using _ = box;
    box.write({ ".git/stop": "" });
    const daily = main.start({ GITHUB_EVENT_NAME: "schedule" });
    expect(daily).toMatchObject({ exitCode: -1, files: [], passed: [] });
    fs.rmSync(path.join(box.root, ".git/stop"));
    expect(main.merge({ "docs/a.md": "x" }).files).toEqual(EVERYTHING);
  });
});
