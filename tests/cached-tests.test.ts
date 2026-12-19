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
  "tests/always.test.ts": PASSES,
  "tests/.hidden/it's $HOME & more.test.ts": PASSES,
  "tests/old/broken.test.ts": FAILS,
  "elsewhere/linked.test.ts": PASSES,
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

const vp = (folder: string, ...args: ReadonlyArray<string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete env.CACHED_TEST;
  const command = path.join(ROOT, "node_modules/.bin/vp");
  const result = spawnSync("bun", ["--bun", command, ...args], {
    cwd: path.join(project, folder),
    encoding: "utf8",
    env,
  });
  return { exit: result.status, output: result.stdout + result.stderr };
};

/** Runs the tests that the last change can affect, and names those that ran. */
const affected = (folder = ".", ...args: ReadonlyArray<string>) => {
  const { exit, output } = vp(
    folder,
    "run",
    "--no-bail",
    ...args,
    "affected-tests",
  );
  const ran = [
    ...output.matchAll(/cached-test-file\.[jt]s' '((?:[^']|'\\'')+)'(.*)/gu),
  ]
    .filter((match) => !(match[2] ?? "").includes("cache hit"))
    .map((match) => (match[1] ?? "").replaceAll(`'\\''`, "'"));
  return { exit, ran: [...new Set(ran)].sort(), output };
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
  git("add", "-A");
  git("commit", "-qm", "first");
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
  const all = [
    add,
    always,
    child,
    clones,
    asksGit,
    "tests/.hidden/it's $HOME & more.test.ts",
    "tests/linked/linked.test.ts",
  ];

  const steps: ReadonlyArray<{
    readonly name: string;
    readonly change: () => void;
    readonly ran: ReadonlyArray<string>;
    readonly exit: number;
  }> = [
    {
      name: "runs every test file when nothing is saved",
      change: () => {},
      ran: all,
      exit: 0,
    },
    {
      name: "runs only the tests that always run when nothing changed",
      change: () => {},
      ran: [always],
      exit: 0,
    },
    {
      name: "runs the tests that import a changed file",
      change: () => {
        write("src/add.ts", `${FILES["src/add.ts"]}// changed\n`);
      },
      ran: [add, always],
      exit: 0,
    },
    {
      name: "runs the tests whose child process read a changed file",
      change: () => {
        write("data.txt", "two\n");
      },
      ran: [always, child],
      exit: 0,
    },
    {
      name: "runs the tests that asked Git when a file is staged",
      change: () => {
        write("src/notes.md", "notes\n");
        git("add", "src/notes.md");
      },
      ran: [always, clones, asksGit],
      exit: 0,
    },
    {
      name: "runs a new test file without the others",
      change: () => {
        write("tests/new.test.ts", PASSES);
      },
      ran: [always, "tests/new.test.ts"],
      exit: 0,
    },
    {
      name: "fails on a mistake",
      change: () => {
        write("src/add.ts", "export const add = () => 4;\n");
      },
      ran: [add, always],
      exit: 1,
    },
    {
      name: "fails again, because it saves no failure",
      change: () => {},
      ran: [add, always],
      exit: 1,
    },
    {
      name: "runs everything when a file becomes a program",
      change: () => {
        write("src/add.ts", FILES["src/add.ts"]);
        git("update-index", "--chmod=+x", "data.txt");
      },
      ran: [...all, "tests/new.test.ts"],
      exit: 0,
    },
  ];

  // Each step builds on the saved results of the one before.
  for (const step of steps) {
    test(step.name, () => {
      step.change();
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
    const { exit, ran, output } = affected(".", "-r");
    expect({ exit, ran }, output).toEqual({
      exit: 1,
      ran: ["inner.test.ts", always],
    });
    fs.rmSync(path.join(project, "packages/inner/inner.test.ts"));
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
    const { exit, output } = affected("packages/inner");
    expect(exit, output).not.toBe(0);
    expect(output).toContain('no file matches "typo.test.ts"');
    fs.rmSync(path.join(project, "packages/inner/inner.test.ts"));
  });
});

describe("a run of the whole suite", () => {
  // Every `include` but the last also matches a test that passes, so a list of files made without Vitest looks complete.
  const settings = {
    "another folder": `test: { include: ["*.test.ts"], dir: "unit" }`,
    "another root for the tests": `test: { include: ["*.test.ts"], root: "unit" }`,
    "another root": `root: "unit", test: { include: ["*.test.ts"] }`,
    "tests inside source files": `test: { include: ["*.test.ts"], includeSource: ["unit/*.ts"] }`,
    projects: `test: { include: ["*.test.ts"], projects: [{ test: { include: ["unit/*.test.ts"] } }] }`,
    "type tests": `test: { include: ["*.test.ts"], typecheck: { enabled: true, checker: "false", include: ["unit/*.test.ts"] } }`,
    "no test file": `test: { include: ["none"] }`,
  };
  for (const [name, setting] of Object.entries(settings)) {
    test(`follows a config with ${name}`, () => {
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
      const { exit, output } = affected("packages/inner");
      expect(exit, output).toBe(1);
      expect(output).toMatch(
        /planted failure|Typecheck Error|No test files found/u,
      );
    });
  }

  test("works outside Git", () => {
    fs.rmSync(path.join(project, ".git"), { recursive: true });
    write("tests/always.test.ts", FAILS);
    const { exit, output } = affected();
    expect(exit, output).toBe(1);
    // The planted failure, and the two tests that ask Git.
    expect(output).toMatch(/Test Files\s+3 failed/u);
  });
});
