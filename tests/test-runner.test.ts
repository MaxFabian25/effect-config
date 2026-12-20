import { expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Sandbox } from "./sandbox.ts";

const root = path.resolve(import.meta.dirname, "..");

test.each([
  ["default", {}, [], "test/test", "yes"],
  ["production", { NODE_ENV: "production" }, [], "test/production", "yes"],
  ["disabled", { BUN_OPTIONS: "--no-env-file" }, [], "", ""],
  ["chosen", { BUN_OPTIONS: "--env-file=.env.review" }, [], "chosen", ""],
  ["worker opt-out", {}, ["--execArgv=--no-env-file"], "", ""],
  ["worker file", {}, ["--execArgv=--env-file=.env.review"], "chosen", ""],
  ["mode", {}, ["--mode", "review"], "chosen", ""],
  [
    "disabled mode",
    { BUN_OPTIONS: "--no-env-file" },
    ["--mode=review"],
    "",
    "",
  ],
  [
    "preload",
    { VITE_PROFILE: "caller", BUN_OPTIONS: "--preload=./preload.ts" },
    [],
    "preloaded",
    "yes",
  ],
  [
    "selected preload",
    { BUN_OPTIONS: "--env-file=.env.review --preload=./preload.ts" },
    [],
    "preloaded",
    "",
  ],
] as const)(
  "the test command respects %s settings",
  (_, env, args, value, marker) => {
    using project = new Sandbox({
      ".env.test": "VITE_PROFILE=test/$NODE_ENV\nVITE_TEST_ONLY=yes\n",
      ".env.local": "VITE_PROFILE=local\n",
      ".env.review": "VITE_PROFILE=chosen\n",
      "preload.ts": 'process.env.VITE_PROFILE = "preloaded";\n',
      "settings.test.ts": `import { expect, test } from "vite-plus/test";
test("worker and child see the chosen profile", () => {
  const child = Bun.spawnSync([process.execPath, "--no-env-file", "-e", "console.log(JSON.stringify([process.env.VITE_PROFILE ?? '', process.env.VITE_TEST_ONLY ?? '']))"]);
  expect(child.exitCode).toBe(0);
  const expected = ${JSON.stringify([value, marker])};
  expect([process.env.VITE_PROFILE ?? "", process.env.VITE_TEST_ONLY ?? ""]).toEqual(expected);
  expect([import.meta.env.VITE_PROFILE ?? "", import.meta.env.VITE_TEST_ONLY ?? ""]).toEqual(expected);
  expect(JSON.parse(child.stdout.toString())).toEqual(expected);
});
`,
    });
    for (const file of [
      "package.json",
      "bunfig.toml",
      "vite.config.ts",
      "src/run-tests.ts",
      "src/vitest.ts",
      "src/cached-tests.ts",
      "src/cached-test-file.ts",
    ]) {
      fs.cpSync(path.join(root, file), path.join(project.root, file), {
        recursive: true,
      });
    }
    const modules = path.join(project.root, "node_modules");
    fs.mkdirSync(modules);
    for (const name of [".bin", "vite-plus", "vite", "vitest"]) {
      fs.symlinkSync(
        path.join(root, "node_modules", name),
        path.join(modules, name),
        "junction",
      );
    }
    const result = project.run([process.execPath, "run", "test", ...args], {
      ...env,
      NO_COLOR: "1",
    });
    expect(result.exitCode, result.output).toBe(0);
    expect(result.output).toMatch(/Tests\s+1 passed/);
  },
);
