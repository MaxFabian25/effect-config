import { expect, test } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Sandbox } from "./sandbox.ts";

const root = path.resolve(import.meta.dirname, "..");

test.each([
  ["default", {}, "test/test"],
  ["production", { NODE_ENV: "production" }, "test/production"],
  ["disabled", { BUN_OPTIONS: "--no-env-file" }, ""],
  ["chosen", { BUN_OPTIONS: "--env-file=.env.review" }, "chosen"],
] as const)("the test command respects %s settings", (_, env, value) => {
  using project = new Sandbox({
    ".env.test": "VITE_PROFILE=test/$NODE_ENV\n",
    ".env.local": "VITE_PROFILE=local\n",
    ".env.review": "VITE_PROFILE=chosen\n",
    "settings.test.ts": `import { expect, test } from "vite-plus/test";
test("worker and child see the chosen profile", () => {
  const child = Bun.spawnSync([process.execPath, "-e", "console.log(process.env.VITE_PROFILE ?? '')"]);
  expect(child.exitCode).toBe(0);
  expect([process.env.VITE_PROFILE ?? "", import.meta.env.VITE_PROFILE ?? "", child.stdout.toString().trim()]).toEqual(${JSON.stringify([value, value, value])});
});
`,
  });
  for (const file of [
    "package.json",
    "bunfig.toml",
    "vite.config.ts",
    "scripts",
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
  const result = project.run([process.execPath, "run", "test"], {
    ...env,
    NO_COLOR: "1",
  });
  expect(result.exitCode, result.output).toBe(0);
  expect(result.output).toMatch(/Tests\s+1 passed/);
});
