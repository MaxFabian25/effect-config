import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const PASSES = `import { expect, test } from "vite-plus/test";
test("passes", () => { expect(1).toBe(1); });
`;
const FAILS = `import { expect, test } from "vite-plus/test";
test("planted failure", () => { expect(1).toBe(2); });
`;
const FILES = {
  ".gitignore": "node_modules\n",
  "package.json": JSON.stringify({
    name: "sample",
    type: "module",
    packageManager: "bun@1.4.5",
    workspaces: ["packages/*"],
  }),
  "vite.config.ts": `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests(
  { test: { include: ["{src,tests}/**/*.test.ts"], exclude: ["**/old/**"] } },
  { folder: import.meta.dirname, alwaysRun: ["tests/always.test.ts"] },
);
`,
  "src/add.ts": "export const add = (a: number, b: number) => a + b;\n",
  "src/add.test.ts": `import { expect, test } from "vite-plus/test";
import { add } from "./add.ts";
test("adds", () => { expect(add(1, 2)).toBe(3); });
`,
  "data.txt": "one\n",
  "tests/child.test.ts": `import { execFileSync } from "node:child_process";
import { expect, test } from "vite-plus/test";
test("a child process reads a file", () => {
  expect(execFileSync("cat", ["data.txt"], { encoding: "utf8" })).toMatch(/^(one|two)$/mu);
});
`,
  "tests/git.test.ts": `import { execFileSync } from "node:child_process";
import { expect, test } from "vite-plus/test";
test("Git lists files, with an environment of its own", () => {
  const env = { PATH: process.env.PATH ?? "" };
  expect(execFileSync("git", ["ls-files"], { encoding: "utf8", env })).not.toContain("secret");
});
`,
  "tests/clone.test.ts": `import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vite-plus/test";
test("Git clones the project", () => {
  const folder = mkdtempSync(join(tmpdir(), "clone-"));
  execFileSync("git", ["clone", "-q", ".", folder]);
  expect(readdirSync(folder)).toContain("src");
  rmSync(folder, { recursive: true });
});
`,
  "tests/environment.test.ts": `import { expect, test } from "vite-plus/test";
test("has the environment of Vitest's own command", () => {
  expect([process.env.NODE_ENV, process.env.VITEST, process.env.TEST]).toEqual(["test", "true", "true"]);
});
`,
  "tests/always.test.ts": PASSES,
  "tests/.hidden/it's $HOME & more.test.ts": PASSES,
  "tests/old/broken.test.ts": FAILS,
  "elsewhere/linked.test.ts": PASSES,
  "other/linked.test.ts": PASSES,
  "packages/inner/package.json": JSON.stringify({
    name: "inner",
    type: "module",
  }),
};

let project = "";

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
  fs.writeFileSync(path.join(project, file), text);
};

const git = (...args: ReadonlyArray<string>) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    { cwd: project, encoding: "utf8" },
  );

/** Commits every change, so that the checkout is clean again. */
const commit = () => {
  git("add", "-A");
  git("commit", "-qm", "change", "--allow-empty");
};

/** Runs the tests that the last change can affect, and names those that ran. */
const affected = (
  folder = ".",
  options: {
    readonly args?: ReadonlyArray<string>;
    readonly env?: Record<string, string>;
  } = {},
) => {
  // Without what the Vitest around this test has set, because the sample has to set it itself.
  const env =
    options.env === undefined
      ? Object.fromEntries(
          Object.entries(process.env).filter(
            ([name]) => !/^(?:CACHED_TEST|NODE_ENV|TEST|VITEST.*)$/u.test(name),
          ),
        )
      : { PATH: process.env.PATH, HOME: process.env.HOME, ...options.env };
  const command = path.join(ROOT, "node_modules/.bin/vp");
  const args = options.args ?? [];
  const result = spawnSync(
    "bun",
    ["--bun", command, "run", "--no-bail", ...args, "affected-tests"],
    {
      cwd: path.join(project, folder),
      encoding: "utf8",
      env: { ...env, NO_COLOR: "1" },
    },
  );
  const output = result.stdout + result.stderr;
  const ran = [
    ...output.matchAll(/cached-test-file\.[jt]s' '((?:[^']|'\\'')+)'(.*)/gu),
  ]
    .filter((match) => !(match[2] ?? "").includes("cache hit"))
    .map((match) => (match[1] ?? "").replaceAll(`'\\''`, "'"));
  return { exit: result.status, ran: [...new Set(ran)].sort(), output };
};

beforeAll(() => {
  project = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "cached-tests-"),
  );
  for (const [file, text] of Object.entries(FILES)) write(file, text);
  fs.symlinkSync("../elsewhere", path.join(project, "tests/linked"));
  fs.mkdirSync(path.join(project, "node_modules"));
  fs.symlinkSync(ROOT, path.join(project, "node_modules/effect-config"));
  for (const name of ["vite-plus", "vitest", "vite"]) {
    fs.symlinkSync(
      path.join(ROOT, "node_modules", name),
      path.join(project, "node_modules", name),
    );
  }
  git("init", "-q");
  commit();
});

afterAll(() => {
  fs.rmSync(project, { recursive: true, force: true });
});

describe.runIf(process.platform === "linux")("a cached run", () => {
  const add = "src/add.test.ts";
  const always = "tests/always.test.ts";
  const child = "tests/child.test.ts";
  const clones = "tests/clone.test.ts";
  const asksGit = "tests/git.test.ts";
  // These run after every commit.
  const each = [always, clones, asksGit];
  const all = [
    add,
    always,
    child,
    clones,
    asksGit,
    "tests/environment.test.ts",
    "tests/.hidden/it's $HOME & more.test.ts",
    "tests/linked/linked.test.ts",
  ];

  const steps: ReadonlyArray<{
    readonly name: string;
    readonly change?: () => void;
    readonly ran: ReadonlyArray<string>;
    readonly exit: number;
  }> = [
    {
      name: "runs every test file when nothing is saved",
      ran: all,
      exit: 0,
    },
    {
      name: "runs only the tests that always run when nothing changed",
      ran: [always],
      exit: 0,
    },
    {
      name: "runs the tests that import a changed file",
      change: () => {
        write("src/add.ts", `${FILES["src/add.ts"]}// changed\n`);
      },
      ran: [add, ...each],
      exit: 0,
    },
    {
      name: "runs the tests whose child process read a changed file",
      change: () => {
        write("data.txt", "two\n");
      },
      ran: [child, ...each],
      exit: 0,
    },
    {
      name: "runs the tests that asked Git after a commit",
      change: () => {
        write("src/notes.md", "notes\n");
      },
      ran: each,
      exit: 0,
    },
    {
      name: "runs a new test file without the others",
      change: () => {
        write("tests/new.test.ts", PASSES);
      },
      ran: ["tests/new.test.ts", ...each],
      exit: 0,
    },
    {
      name: "fails on a mistake",
      change: () => {
        write("src/add.ts", "export const add = () => 4;\n");
      },
      ran: [add, ...each],
      exit: 1,
    },
    {
      name: "fails again, because it saves no failure",
      ran: [add, always],
      exit: 1,
    },
    {
      name: "runs everything when a file becomes a program",
      change: () => {
        write("src/add.ts", FILES["src/add.ts"]);
        fs.chmodSync(path.join(project, "data.txt"), 0o755);
      },
      ran: [...all, "tests/new.test.ts"],
      exit: 0,
    },
    {
      name: "runs everything when a link points elsewhere",
      change: () => {
        fs.unlinkSync(path.join(project, "tests/linked"));
        fs.symlinkSync("../other", path.join(project, "tests/linked"));
      },
      ran: [...all, "tests/new.test.ts"],
      exit: 0,
    },
  ];

  // Each step builds on the saved results of the one before.
  for (const step of steps) {
    test(step.name, () => {
      if (step.change) {
        step.change();
        commit();
      }
      const { exit, ran, output } = affected();
      expect({ exit, ran }, output).toEqual({
        exit: step.exit,
        ran: [...step.ran].sort(),
      });
    });
  }

  test("runs a package's own tests from the workspace root", () => {
    write(
      "packages/inner/vite.config.ts",
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ test: { include: ["*.test.ts"] } }, { folder: import.meta.dirname });
`,
    );
    write("packages/inner/inner.test.ts", FAILS);
    commit();
    const { exit, ran, output } = affected(".", { args: ["-r"] });
    expect({ exit, ran }, output).toEqual({
      exit: 1,
      ran: ["inner.test.ts", ...each].sort(),
    });
  });

  test("stops when alwaysRun names no file", () => {
    write(
      "packages/inner/vite.config.ts",
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests(
  { test: { include: ["*.test.ts"] } },
  { folder: import.meta.dirname, alwaysRun: ["typo.test.ts"] },
);
`,
    );
    write("packages/inner/inner.test.ts", PASSES);
    commit();
    const { exit, output } = affected("packages/inner");
    expect(exit, output).not.toBe(0);
    expect(output).toContain('Vitest has no test file "typo.test.ts"');
  });

  test("runs the whole suite while a change isn't committed", () => {
    fs.chmodSync(path.join(project, "data.txt"), 0o644);
    const { ran, output } = affected();
    expect(ran, output).toEqual([]);
    expect(output).toMatch(/Test Files\s+9 passed/u);
    commit();
  });

  test("notices executable bits and link targets even in ignored build output", () => {
    const folder = "packages/metadata";
    write(`${folder}/package.json`, '{"name":"metadata","type":"module"}');
    write(
      `${folder}/vite.config.ts`,
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ test: { include: ["*.test.ts"] } }, { folder: import.meta.dirname });
`,
    );
    write(`${folder}/.gitignore`, "generated/\n");
    write(`${folder}/generated/a`, "same");
    write(`${folder}/generated/b`, "same");
    const tool = path.join(project, folder, "generated/a");
    const link = path.join(project, folder, "generated/link");
    fs.chmodSync(tool, 0o755);
    fs.symlinkSync("a", link);
    write(
      `${folder}/metadata.test.ts`,
      `import { accessSync, constants, readlinkSync } from "node:fs";
import { expect, test } from "vite-plus/test";
test("can execute", () => accessSync("generated/a", constants.X_OK));
test("points to a", () => expect(readlinkSync("generated/link")).toBe("a"));
`,
    );
    commit();
    expect(affected(folder).exit).toBe(0);
    expect(affected(folder).ran).toEqual([]);
    fs.chmodSync(tool, 0o644);
    const mode = affected(folder);
    expect(mode.exit, mode.output).toBe(1);
    expect(mode.output).toContain("EACCES");
    fs.chmodSync(tool, 0o755);
    fs.unlinkSync(link);
    fs.symlinkSync("b", link);
    const target = affected(folder);
    expect(target.exit, target.output).toBe(1);
    expect(target.output).toContain("points to a");
  });

  test("rejects a focused test when Vitest detects CI from the provider or the CI flag", () => {
    const folder = "packages/focused";
    write(`${folder}/package.json`, '{"name":"focused","type":"module"}');
    write(
      `${folder}/vite.config.ts`,
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ test: { include: ["*.test.ts"] } }, { folder: import.meta.dirname });
`,
    );
    write(`${folder}/focused.test.ts`, PASSES.replace("test(", "test.only("));
    commit();
    const local = affected(folder, { env: { CI: "" } });
    expect(local.exit, local.output).toBe(0);
    for (const ci of [
      affected(folder, { env: { CI: "", GITHUB_ACTIONS: "true" } }),
      affected(folder, { env: { CI: "1" } }),
    ]) {
      expect(ci.exit, ci.output).toBe(1);
      expect(ci.output).toContain("Unexpected .only");
    }
  });

  const obsoleteSnapshot = (name: string, update?: "new") => {
    const folder = `packages/${name}`;
    const settings = { include: ["*.test.ts"], allowOnly: false, update };
    write(`${folder}/package.json`, JSON.stringify({ name, type: "module" }));
    write(
      `${folder}/vite.config.ts`,
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ test: ${JSON.stringify(settings)} }, { folder: import.meta.dirname });
`,
    );
    write(`${folder}/ordinary.test.ts`, PASSES);
    write(
      `${folder}/__snapshots__/ordinary.test.ts.snap`,
      '// Vitest Snapshot v1, https://vitest.dev/guide/snapshot.html\n\nexports[`removed 1`] = `"old"`;\n',
    );
    commit();
    return folder;
  };

  test("rejects obsolete snapshots when only the provider indicates CI", () => {
    const folder = obsoleteSnapshot("provider");
    const ci = affected(folder, { env: { GITHUB_ACTIONS: "true" } });
    expect(ci.exit, ci.output).toBe(1);
    expect(ci.output).toContain("Obsolete snapshots found");
    expect(ci.output).toContain("removed 1");
  });

  test("rejects obsolete snapshots on CI after a cached local pass with allowOnly fixed", () => {
    const folder = obsoleteSnapshot("reuse");
    const local = affected(folder, { env: {} });
    expect(local.exit, local.output).toBe(0);
    expect(local.ran).toEqual(["ordinary.test.ts"]);
    expect(local.output).toContain("removed 1");
    const cached = affected(folder, { env: {} });
    expect(cached.exit, cached.output).toBe(0);
    expect(cached.ran).toEqual([]);
    const ci = affected(folder, { env: { CI: "1" } });
    expect(ci.exit, ci.output).toBe(1);
    expect(ci.output).toContain("Obsolete snapshots found");
    expect(ci.output).toContain("removed 1");
  });

  test("allows obsolete snapshots with an explicit update policy on CI", () => {
    const folder = obsoleteSnapshot("override", "new");
    const ci = affected(folder, { env: { CI: "1" } });
    expect(ci.exit, ci.output).toBe(0);
    expect(ci.output).toContain("removed 1");
  });
});

describe("a config that finds tests in its own way", () => {
  // Every config but the last also finds a test that passes, so a list of files that misses the failing one looks complete.
  const settings = {
    "another folder": `test: { include: ["*.test.ts"], dir: "unit" }`,
    "another root for the tests": `test: { include: ["*.test.ts"], root: "unit" }`,
    "another root": `root: "unit", test: { include: ["*.test.ts"] }`,
    "tests inside source files": `test: { include: ["*.test.ts"], includeSource: ["unit/*.ts"] }`,
    "a project of its own": `test: { include: ["*.test.ts"], projects: [{ test: { include: ["unit/project.ts"], env: { PROJECT: "1" } } }] }`,
    "type tests": `test: { include: ["*.test.ts"], typecheck: { enabled: true, checker: "false", include: ["unit/types.ts"] } }`,
    "a plugin that adds tests": `plugins: [{ name: "adds", config: () => ({ test: { include: ["unit/*.test.ts"] } }) }], test: { include: ["*.test.ts"] }`,
    "more tests under Vitest": `test: { include: process.env.VITEST ? ["**/*.test.ts"] : ["*.test.ts"] }`,
    "a teardown that fails": `test: { include: ["*.test.ts"], globalSetup: "unit/setup.ts" }`,
    "no test file": `test: { include: ["none"] }`,
  };
  for (const [name, setting] of Object.entries(settings)) {
    test(`fails with ${name}`, () => {
      write(
        "packages/inner/vite.config.ts",
        `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ ${setting} }, { folder: import.meta.dirname });
`,
      );
      write("packages/inner/passes.test.ts", PASSES);
      write("packages/inner/unit/inner.test.ts", FAILS);
      write(
        "packages/inner/unit/source.ts",
        `if (import.meta.vitest) { import.meta.vitest.test("planted failure", () => { throw new Error("no"); }); }\n`,
      );
      // These two pass when they run as plain tests.
      write(
        "packages/inner/unit/project.ts",
        `import { expect, test } from "vite-plus/test";
test("planted failure", () => { expect(process.env.PROJECT).toBeUndefined(); });
`,
      );
      write("packages/inner/unit/types.ts", PASSES);
      write(
        "packages/inner/unit/setup.ts",
        `export const teardown = () => { throw new Error("planted failure"); };\n`,
      );
      commit();
      const { exit, output } = affected("packages/inner");
      expect(exit, output).toBe(1);
      expect(output).toMatch(
        /planted failure|Typecheck Error|No test files found/u,
      );
    });
  }

  test("fails with a config file that only Vitest reads", () => {
    write(
      "packages/inner/vite.config.ts",
      `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests({ test: { include: ["*.test.ts"] } }, { folder: import.meta.dirname });
`,
    );
    const file = "packages/inner/vitest.config.ts";
    write(file, `export default { test: { include: ["unit/*.test.ts"] } };\n`);
    commit();
    const { exit, output } = affected("packages/inner");
    expect(exit, output).toBe(1);
    expect(output).toContain("planted failure");
  });

  test("works outside Git", () => {
    fs.rmSync(path.join(project, ".git"), { recursive: true });
    write("tests/always.test.ts", FAILS);
    const { exit, output } = affected();
    expect(exit, output).toBe(1);
    // The planted failure, and the two tests that ask Git.
    expect(output).toMatch(/Test Files\s+3 failed/u);
  });
});
