import { describe, expect, it } from "@effect/vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { Duration, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { BUN_TEST_PATTERN, bunVitest } from "../src/vitest.ts";
import { Sandbox } from "./sandbox.ts";

const root = path.resolve(import.meta.dirname, "..");

describe("effect-config/vitest preset", () => {
  it.effect("works with @effect/vitest TestClock and scoped fibers", () =>
    Effect.gen(function* () {
      let fired = false;
      const fiber = yield* Effect.sleep(Duration.hours(1)).pipe(
        Effect.andThen(
          Effect.sync(() => {
            fired = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust(Duration.minutes(59));
      expect(fired).toBe(false);
      yield* TestClock.adjust(Duration.minutes(1));
      yield* Fiber.join(fiber);
      expect(fired).toBe(true);
    }),
  );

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
    const oxc = cfg.oxc;
    expect(typeof oxc).toBe("object");
    if (typeof oxc === "object" && oxc !== null) {
      expect(oxc.define).toEqual({
        "import.meta.dir": "import.meta.dirname",
        "import.meta.path": "import.meta.filename",
      });
    }
  });

  it("built dist/run-tests.js and dist/vitest.js run an isolated consumer suite", () => {
    const distRunner = path.join(root, "dist", "run-tests.js");
    const distPreset = path.join(root, "dist", "vitest.js");
    expect(fs.existsSync(distRunner)).toBe(true);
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
    const modules = path.join(project.root, "node_modules");
    fs.mkdirSync(modules);
    for (const name of [".bin", "vite-plus", "vite", "vitest"]) {
      fs.symlinkSync(
        path.join(root, "node_modules", name),
        path.join(modules, name),
        "junction",
      );
    }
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
    const modules = path.join(project.root, "node_modules");
    fs.mkdirSync(modules);
    for (const name of [".bin", "vite-plus", "vite", "vitest"]) {
      fs.symlinkSync(
        path.join(root, "node_modules", name),
        path.join(modules, name),
        "junction",
      );
    }
    const res = project.run([process.execPath, "run", "test"], {
      NODE_ENV: "staging",
      NO_COLOR: "1",
    });
    expect(res.exitCode, res.output).toBe(0);
    expect(res.output).toMatch(/Tests\s+1 passed/);
  });
});
