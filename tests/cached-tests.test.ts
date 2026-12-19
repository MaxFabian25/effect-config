import { afterAll, beforeAll, describe, expect, test } from "vite-plus/test";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const FILES = {
  ".gitignore": "node_modules\n",
  "package.json": JSON.stringify({
    name: "sample",
    type: "module",
    packageManager: "bun@1.4.5",
  }),
  "vite.config.ts": `import { cachedTests } from "effect-config/cached-tests";
export default cachedTests(
  { test: { include: ["{src,tests}/**/*.test.ts"], exclude: ["**/old/**"] } },
  { alwaysRun: ["tests/always.test.ts"] },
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
  "tests/always.test.ts": `import { expect, test } from "vite-plus/test";
test("depends on something outside the project", () => { expect(1).toBe(1); });
`,
  "tests/old/broken.test.ts": `throw new Error("excluded");\n`,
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

const vp = (...args: ReadonlyArray<string>) => {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1" };
  delete env.CACHED_TEST;
  const command = path.join(ROOT, "node_modules/.bin/vp");
  const result = spawnSync("bun", ["--bun", command, ...args], {
    cwd: project,
    encoding: "utf8",
    env,
  });
  return { exit: result.status, output: result.stdout + result.stderr };
};

/** Runs the tests that the last change can affect, and names those that ran. */
const affected = () => {
  const { exit, output } = vp("run", "--no-bail", "affected-tests");
  const ran = [...output.matchAll(/cached-test-file\.[jt]s (\S+)(.*)/gu)]
    .filter((match) => !(match[2] ?? "").includes("cache hit"))
    .map((match) => match[1] ?? "");
  return { exit, ran: [...new Set(ran)].sort(), output };
};

describe("cachedTests", () => {
  const add = "src/add.test.ts";
  const always = "tests/always.test.ts";
  const child = "tests/child.test.ts";
  const asksGit = "tests/git.test.ts";

  beforeAll(() => {
    project = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "cached-tests-"),
    );
    for (const [file, text] of Object.entries(FILES)) write(file, text);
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

  const steps: ReadonlyArray<{
    readonly name: string;
    readonly change: () => void;
    readonly ran: ReadonlyArray<string>;
    readonly exit: number;
  }> = [
    {
      name: "runs every test file that Vitest finds when nothing is saved",
      change: () => {},
      ran: [add, always, child, asksGit],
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
      ran: [always, asksGit],
      exit: 0,
    },
    {
      name: "runs a new test file without the others",
      change: () => {
        write("tests/new.test.ts", FILES["tests/child.test.ts"]);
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
      ran: [add, always, child, asksGit, "tests/new.test.ts"],
      exit: 0,
    },
  ];

  // Each step builds on the saved results of the one before.
  for (const step of steps) {
    test(step.name, () => {
      step.change();
      const { exit, ran, output } = affected();
      expect({ exit, ran }, output).toEqual({ exit: step.exit, ran: step.ran });
    });
  }

  test("gives a task to the same files that Vitest runs", () => {
    const listed = vp("test", "list", "--filesOnly").output;
    const found = [...listed.matchAll(/^(\S+\.test\.ts)$/gmu)];
    expect(found.map((match) => match[1] ?? "").sort(), listed).toEqual([
      add,
      always,
      child,
      asksGit,
      "tests/new.test.ts",
    ]);
  });
});
