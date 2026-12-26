import { describe, expect, it } from "@effect/vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { BUN_TEST_PATTERN, bunVitest } from "../src/vitest.ts";
import { Sandbox } from "./sandbox.ts";

const root = path.resolve(import.meta.dirname, "..");

function linkTestPackages(project: Sandbox): void {
  const modules = path.join(project.root, "node_modules");
  fs.mkdirSync(modules);
  for (const name of [".bin", "vite-plus", "vite", "vitest"]) {
    fs.symlinkSync(
      path.join(root, "node_modules", name),
      path.join(modules, name),
      "junction",
    );
  }
}

describe("effect-config/vitest preset", () => {
  it("preserves web-app Vite build settings when VITEST is not set", () => {
    const fakePlugin = { name: "fake-web-plugin" };
    const cfg = bunVitest(
      {
        plugins: [fakePlugin],
        server: { port: 5173 },
      },
      { env: {}, execArgv: [] },
    );
    expect(cfg.plugins).toEqual([fakePlugin]);
    expect(cfg.server).toEqual({ port: 5173 });
    expect(cfg.envDir).toBeUndefined();
    expect(cfg.envPrefix).toBeUndefined();
    expect(cfg.oxc).toBeUndefined();
    expect(cfg.test?.pool).toBe("forks");
    expect(cfg.test?.include).toEqual([BUN_TEST_PATTERN]);

    // Direct `vp test run` (VITEST set, no effect-test launcher) also keeps Vite envDir intact.
    const direct = bunVitest({}, { env: { VITEST: "true" }, execArgv: [] });
    expect(direct.envDir).toBeUndefined();
    expect(direct.test?.pool).toBe("forks");
  });

  it("enables bunPool and disables Vite envDir when launched by effect-test", () => {
    const cfg = bunVitest(
      { plugins: [{ name: "fake-web-plugin" }] },
      {
        env: { BUN_TEST_CALLER_MODE: "production", BUN_TEST_OPTIONS: "" },
        execArgv: [],
      },
    );
    expect(cfg.envDir).toBe(false);
    expect(cfg.envPrefix).toEqual([]);
    expect(typeof cfg.test?.pool).toBe("object");
    expect(cfg.oxc).toBeDefined();
  });

  it("supports isolated mode and bunMetaAliases while preserving caller test options", () => {
    const cfg = bunVitest(
      { test: { maxWorkers: 2, execArgv: ["--smol"] } },
      {
        envMode: "isolated",
        bunMetaAliases: true,
        env: {
          VITEST: "true",
          TEST_BUN_OPTIONS: "--preload=./x.ts",
        },
        execArgv: [],
      },
    );
    expect(cfg.envDir).toBe(false);
    expect(cfg.envPrefix).toEqual([]);
    expect(cfg.test?.maxWorkers).toBe(2);
    expect(cfg.test?.execArgv).toEqual(["--no-env-file", "--smol"]);
    expect(cfg.test?.env).toEqual({ BUN_OPTIONS: "--preload=./x.ts" });

    // Under effect-test launcher, BUN_TEST_OPTIONS wins over the launcher's --no-env-file BUN_OPTIONS.
    const launchedWithPreload = bunVitest(
      {},
      {
        envMode: "isolated",
        env: {
          BUN_TEST_CALLER_MODE: "test",
          BUN_TEST_OPTIONS: "--preload=./caller.ts",
          BUN_OPTIONS: "--no-env-file",
        },
        execArgv: [],
      },
    );
    expect(launchedWithPreload.test?.env).toEqual({
      BUN_OPTIONS: "--preload=./caller.ts",
    });

    // Under effect-test with no caller BUN_OPTIONS, do not leak the launcher's --no-env-file.
    const launchedEmpty = bunVitest(
      {},
      {
        envMode: "isolated",
        env: {
          BUN_TEST_CALLER_MODE: "test",
          BUN_OPTIONS: "--no-env-file",
        },
        execArgv: [],
      },
    );
    expect(launchedEmpty.test?.env).toEqual({ BUN_OPTIONS: "" });

    const oxc = cfg.oxc;
    expect(typeof oxc).toBe("object");
    if (typeof oxc === "object" && oxc !== null) {
      expect(oxc.define).toEqual({
        "import.meta.dir": "import.meta.dirname",
        "import.meta.path": "import.meta.filename",
      });
    }
  });

  it("built dist/vitest.js runs an isolated consumer suite without the launcher", () => {
    const distPreset = path.join(root, "dist", "vitest.js");
    expect(fs.existsSync(distPreset)).toBe(true);

    using project = new Sandbox({
      ".env": "SECRET_LEAK=from-file\n",
      ".env.test": "TEST_LEAK=from-test-file\n",
      "package.json": JSON.stringify({
        name: "consumer",
        type: "module",
        scripts: {
          test: 'TEST_BUN_OPTIONS="$BUN_OPTIONS" BUN_OPTIONS="$BUN_OPTIONS --no-env-file" bun --no-env-file ./node_modules/.bin/vp test run',
        },
      }),
      "vite.config.ts": `import { defineConfig } from "vite-plus";
import { bunVitest } from ${JSON.stringify(distPreset)};
export default defineConfig(bunVitest({}, { envMode: "isolated" }));
`,
      "isolated.test.ts": `import { expect, test } from "vite-plus/test";
test("blocks local .env files and clears VP_VERSION while preserving shell env", () => {
  expect(process.env["SECRET_LEAK"]).toBeUndefined();
  expect(process.env["TEST_LEAK"]).toBeUndefined();
  expect(process.env["VP_VERSION"]).toBeUndefined();
  expect(process.env["EXPLICIT_SHELL"]).toBe("kept");
});
`,
    });
    linkTestPackages(project);
    const res = project.run(
      [process.execPath, "--no-env-file", "run", "test"],
      {
        EXPLICIT_SHELL: "kept",
        NO_COLOR: "1",
      },
    );
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });

  it("built dist/run-tests.js preserves Bun .env.test loading and caller NODE_ENV", () => {
    const distRunner = path.join(root, "dist", "run-tests.js");
    const distPreset = path.join(root, "dist", "vitest.js");

    using project = new Sandbox({
      ".env.test": "APP_PROFILE=test/$NODE_ENV\n",
      "package.json": JSON.stringify({
        name: "consumer-bun-env",
        type: "module",
        scripts: {
          test: `export BUN_TEST_OPTIONS="$BUN_OPTIONS"; [ -z "$BUN_OPTIONS" ] || export BUN_OPTIONS=; env bun --no-env-file ${JSON.stringify(distRunner)}`,
        },
      }),
      "vite.config.ts": `import { defineConfig } from "vite-plus";
import { bunVitest } from ${JSON.stringify(distPreset)};
export default defineConfig(bunVitest());
`,
      "bun-env.test.ts": `import { expect, test } from "vite-plus/test";
test("expands .env.test with caller NODE_ENV", () => {
  expect(process.env["APP_PROFILE"]).toBe("test/staging");
  expect(process.env["VP_VERSION"]).toBeUndefined();
});
`,
    });
    linkTestPackages(project);
    const res = project.run([process.execPath, "run", "test"], {
      NODE_ENV: "staging",
      NO_COLOR: "1",
    });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });

  it("built dist/run-tests.js --mode loads every name of that mode's .env files", () => {
    const distRunner = path.join(root, "dist", "run-tests.js");
    const distPreset = path.join(root, "dist", "vitest.js");

    using project = new Sandbox({
      ".env": "DATABASE_URL=from-env\nBASE_ONLY=from-env\n",
      ".env.review": [
        "DATABASE_URL=from-review/$NODE_ENV",
        "VITE_API=from-review",
        "FROM_SHELL=from-review",
        "VITE_FROM_CONFIG=from-review",
        "BROWSER=from-review",
        "BUN_OPTIONS=--smol",
        "",
      ].join("\n"),
      "package.json": JSON.stringify({
        name: "consumer-mode-env",
        type: "module",
      }),
      "vite.config.ts": `import { defineConfig } from "vite-plus";
import { bunVitest } from ${JSON.stringify(distPreset)};
export default defineConfig(bunVitest({ test: { env: { VITE_FROM_CONFIG: "from-config" } } }));
`,
      "mode-env.test.ts": `import { expect, test } from "vite-plus/test";
test("reads .env.review", () => {
  const names = ["DATABASE_URL", "BASE_ONLY", "VITE_API", "FROM_SHELL", "VITE_FROM_CONFIG", "BROWSER", "BUN_OPTIONS"];
  expect(Object.fromEntries(names.map((name) => [name, process.env[name]]))).toEqual({
    DATABASE_URL: "from-review/test",
    BASE_ONLY: "from-env",
    VITE_API: "from-review",
    FROM_SHELL: "from-shell",
    VITE_FROM_CONFIG: "from-config",
    BROWSER: "from-review",
    BUN_OPTIONS: undefined,
  });
});
`,
    });
    linkTestPackages(project);
    const res = project.run(
      [process.execPath, "--no-env-file", distRunner, "--mode", "review"],
      { FROM_SHELL: "from-shell", NO_COLOR: "1" },
    );
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });

  it("isolated mode with documented effect-test launcher restores caller BUN_OPTIONS preload for worker and child", () => {
    const distRunner = path.join(root, "dist", "run-tests.js");
    const distPreset = path.join(root, "dist", "vitest.js");

    using project = new Sandbox({
      ".env": "SECRET_LEAK=from-env\n",
      ".env.test": "TEST_LEAK=from-env-test\n",
      ".env.custom": "CUSTOM_VAL=loaded-explicit\n",
      "preload.ts": 'process.env["PRELOAD_MARK"] = "loaded";\n',
      "package.json": JSON.stringify({
        name: "consumer-isolated-preload",
        type: "module",
        scripts: {
          test: `export BUN_TEST_OPTIONS="$BUN_OPTIONS"; [ -z "$BUN_OPTIONS" ] || export BUN_OPTIONS=; env bun --no-env-file ${JSON.stringify(distRunner)}`,
        },
      }),
      "vite.config.ts": `import { defineConfig } from "vite-plus";
import { bunVitest } from ${JSON.stringify(distPreset)};
export default defineConfig(bunVitest({ test: { execArgv: ["--env-file=.env.custom"] } }, { envMode: "isolated" }));
`,
      "isolated-preload.test.ts": `import { expect, test } from "vite-plus/test";
test("worker and child keep caller preload and custom env file while blocking default .env files", () => {
  expect(process.env["SECRET_LEAK"]).toBeUndefined();
  expect(process.env["TEST_LEAK"]).toBeUndefined();
  expect(process.env["CUSTOM_VAL"]).toBe("loaded-explicit");
  expect(process.env["PRELOAD_MARK"]).toBe("loaded");
  expect(process.env["BUN_OPTIONS"]).toBe("--preload=./preload.ts");
  const child = Bun.spawnSync([process.execPath, "-e", "console.log(JSON.stringify([process.env.PRELOAD_MARK ?? null, process.env.BUN_OPTIONS ?? null]))"]);
  expect(child.exitCode).toBe(0);
  expect(JSON.parse(child.stdout.toString())).toEqual(["loaded", "--preload=./preload.ts"]);
});
`,
    });
    linkTestPackages(project);
    const res = project.run(
      [
        "bash",
        "-c",
        `export BUN_TEST_OPTIONS="$BUN_OPTIONS"; [ -z "$BUN_OPTIONS" ] || export BUN_OPTIONS=; env ${JSON.stringify(process.execPath)} --no-env-file ${JSON.stringify(distRunner)}`,
      ],
      {
        BUN_OPTIONS: "--preload=./preload.ts",
        NO_COLOR: "1",
      },
    );
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });

  it("built dist/run-tests.js runs cleanly when invoked via node", () => {
    const nodeBin = Bun.which("node");
    if (nodeBin === null) return;
    const distRunner = path.join(root, "dist", "run-tests.js");
    const distPreset = path.join(root, "dist", "vitest.js");

    using project = new Sandbox({
      "package.json": JSON.stringify({
        name: "consumer-node-bin",
        type: "module",
      }),
      "vite.config.ts": `import { defineConfig } from "vite-plus";
import { bunVitest } from ${JSON.stringify(distPreset)};
export default defineConfig(bunVitest());
`,
      "node-bin.test.ts": `import { expect, test } from "vite-plus/test";
test("runs under node-invoked effect-test bin", () => {
  expect(typeof Bun.version).toBe("string");
});
`,
    });
    linkTestPackages(project);
    const res = project.run([nodeBin, distRunner, "node-bin.test.ts"], {
      NO_COLOR: "1",
    });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });
});
