import { describe, expect, test, vi } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  appendNodePath,
  bundledEffectTsgo,
  extractEffectTsgoBin,
  isRecord,
  resolveBundledNodeModules,
} from "../src/effect-tsgo-env.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST_BIN = path.join(ROOT, "dist", "effect-tsgo.js");

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function makeTempDir(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function linkDir(target: string, linkPath: string): void {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(
    target,
    linkPath,
    process.platform === "win32" ? "junction" : "dir",
  );
}

/**
 * Simulates Bun's isolated layout: `node_modules` has only direct dependencies,
 * while the toolchain lies beside effect-config in `node_modules/.bun`.
 */
function installIsolated(workspace: string): void {
  const modules = path.join(workspace, "node_modules");
  const store = path.join(
    modules,
    ".bun",
    "effect-config@test",
    "node_modules",
  );
  const installed = path.join(store, "effect-config");
  fs.mkdirSync(installed, { recursive: true });
  for (const entry of [
    "package.json",
    "dist",
    "oxlint",
    "tsconfig",
    "vscode",
  ]) {
    fs.cpSync(path.join(ROOT, entry), path.join(installed, entry), {
      recursive: true,
    });
  }
  for (const pkg of [
    "@effect/tsgo",
    "@oxlint/plugins",
    "oxlint",
    "oxlint-tsgolint",
    "typescript",
  ]) {
    linkDir(path.join(ROOT, "node_modules", pkg), path.join(store, pkg));
  }
  linkDir(installed, path.join(modules, "effect-config"));
  linkDir(
    path.join(ROOT, "node_modules", "effect"),
    path.join(modules, "effect"),
  );
}

function runLauncher(
  workspace: string,
  runtime: string,
  args: ReadonlyArray<string>,
  script = "effect-tsgo.js",
) {
  const installed = path.join(workspace, "node_modules", "effect-config");
  return spawnSync(runtime, [path.join(installed, "dist", script), ...args], {
    cwd: workspace,
    env: { ...process.env, NODE_PATH: undefined },
    encoding: "utf8",
    timeout: 30_000,
  });
}

function bundledVersions(component: string): Array<string> {
  const fromTsgo = createRequire(
    import.meta.resolve("@effect/tsgo/package.json"),
  );
  const manifest: unknown = fromTsgo(
    `@effect/tsgo-${process.platform}-${process.arch}/lib/upstream.json`,
  );
  const components = isRecord(manifest) ? manifest["components"] : undefined;
  const builds = isRecord(components) ? components[component] : undefined;
  const versions = isRecord(builds) ? Object.keys(builds) : [];
  if (versions.length === 0) {
    throw new Error(`No ${component} builds found in upstream.json`);
  }
  return versions;
}

describe("effect-tsgo bundled launcher", () => {
  test("appendNodePath preserves caller order, deduplicates, and supports platform delimiters", () => {
    expect(appendNodePath(undefined, ["/a", "/b"], ":")).toBe("/a:/b");
    expect(appendNodePath("", ["/a"], ":")).toBe("/a");
    expect(appendNodePath("/existing:/a", ["/a", "/b"], ":")).toBe(
      "/existing:/a:/b",
    );
    expect(appendNodePath("C:\\caller", ["C:\\bundled"], ";")).toBe(
      "C:\\caller;C:\\bundled",
    );
    expect(appendNodePath(undefined, [], ":")).toBeUndefined();
  });

  test("extractEffectTsgoBin reads the effect-tsgo bin entry and rejects malformed manifests", () => {
    expect(
      extractEffectTsgoBin({ bin: { "effect-tsgo": "dist/effect-tsgo.cjs" } }),
    ).toBe("dist/effect-tsgo.cjs");
    expect(() => extractEffectTsgoBin(null)).toThrow();
    expect(() => extractEffectTsgoBin({ bin: {} })).toThrow();
  });

  test("resolveBundledNodeModules locates bundled dependencies in repo root and isolated store layouts", () => {
    expect(resolveBundledNodeModules(ROOT)).toContain(
      path.join(ROOT, "node_modules"),
    );

    const tmp = makeTempDir("ec-tsgo-resolve-");
    try {
      const storeNm = path.join(tmp, ".bun", "effect-config@1", "node_modules");
      const ecDir = path.join(storeNm, "effect-config");
      fs.mkdirSync(path.join(storeNm, "oxlint"), { recursive: true });
      fs.mkdirSync(ecDir, { recursive: true });
      const linked = path.join(tmp, "node_modules", "effect-config");
      linkDir(ecDir, linked);

      expect(resolveBundledNodeModules(linked)).toEqual([storeNm]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("dist/effect-tsgo.js works in an isolated Bun workspace without hoisted toolchain devDeps and catches planted errors", () => {
    const tmp = makeTempDir("ec-isolated-ws-");
    try {
      installIsolated(tmp);
      linkDir(
        path.join(ROOT, "node_modules", "@types", "bun"),
        path.join(tmp, "node_modules", "@types", "bun"),
      );

      // Workspace package layout with zero hoisted toolchain packages.
      fs.mkdirSync(path.join(tmp, "packages", "app", "src"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(tmp, "package.json"),
        JSON.stringify(
          {
            name: "isolated-consumer",
            private: true,
            type: "module",
            workspaces: ["packages/*"],
            packageManager: "bun@1.5.0",
            dependencies: { effect: "4.2.1" },
            devDependencies: {
              "@types/bun": "1.5.0",
              "effect-config": "0.2.0",
            },
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(tmp, "packages", "app", "package.json"),
        JSON.stringify({ name: "@iso/app", private: true }),
      );
      fs.writeFileSync(path.join(tmp, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(
        path.join(tmp, "tsconfig.json"),
        JSON.stringify(
          {
            $schema:
              "./node_modules/effect-config/dist/effect-tsgo/schema.json",
            extends: "effect-config/tsconfig/base.json",
            compilerOptions: { types: ["bun"] },
            include: ["packages/app/src"],
          },
          null,
          2,
        ),
      );
      fs.writeFileSync(
        path.join(tmp, ".oxlintrc.json"),
        JSON.stringify(
          {
            $schema:
              "./node_modules/effect-config/dist/effect-tsgo/oxlint-schema.json",
            extends: ["./node_modules/effect-config/oxlint/base.json"],
          },
          null,
          2,
        ),
      );

      const appFile = path.join(tmp, "packages", "app", "src", "index.ts");
      const cleanCode = [
        'import { Schema } from "effect";',
        "const Payload = Schema.Struct({ ok: Schema.Boolean });",
        "export const run = (raw: unknown) =>",
        '  Schema.decodeUnknownEffect(Payload, { onExcessProperty: "error" })(raw);',
        "",
      ].join("\n");
      fs.writeFileSync(appFile, cleanCode);

      // 1. Clean combined oxlint --type-aware --type-check passes under Bun, Node, and collision-free `effect-config tsgo`.
      const cleanBun = runLauncher(tmp, process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(cleanBun.status, cleanBun.stdout + cleanBun.stderr).toBe(0);

      const cleanSubcommand = runLauncher(
        tmp,
        process.execPath,
        ["tsgo", "oxlint", "--type-aware", "--type-check"],
        "bin.js",
      );
      expect(
        cleanSubcommand.status,
        cleanSubcommand.stdout + cleanSubcommand.stderr,
      ).toBe(0);

      const cleanTsc = runLauncher(tmp, process.execPath, ["tsc", "--noEmit"]);
      expect(cleanTsc.status, cleanTsc.stdout + cleanTsc.stderr).toBe(0);

      const nodeBin = Bun.which("node");
      if (nodeBin !== null) {
        const cleanNode = runLauncher(tmp, nodeBin, [
          "oxlint",
          "--type-aware",
          "--type-check",
        ]);
        expect(cleanNode.status, cleanNode.stdout + cleanNode.stderr).toBe(0);
      }

      // 2. Planted floating-effect (from bundled @effect/tsgo recommended.json via oxlint/base.json) is caught.
      fs.writeFileSync(
        appFile,
        [
          'import { Effect } from "effect";',
          "export const broken = Effect.gen(function* () {",
          '  Effect.log("floating");',
          "  return yield* Effect.succeed(1);",
          "});",
          "",
        ].join("\n"),
      );
      const floating = runLauncher(tmp, process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(floating.status).not.toBe(0);
      expect(floating.stdout + floating.stderr).toContain("floating-effect");

      // 3. Planted anti-slop rule (from oxlint/base.json) is caught.
      fs.writeFileSync(
        appFile,
        [
          'import { Schema } from "effect";',
          "const Payload = Schema.Struct({ ok: Schema.Boolean });",
          "export const badDecode = (raw: unknown) => Schema.decodeUnknownSync(Payload)(raw);",
          "",
        ].join("\n"),
      );
      const antiSlop = runLauncher(tmp, process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(antiSlop.status).not.toBe(0);
      expect(antiSlop.stdout + antiSlop.stderr).toContain(
        "require-excess-property-error",
      );

      // 4. Planted TS2322 type error is caught.
      fs.writeFileSync(appFile, 'export const bad: number = "wrong";\n');
      const typeErr = runLauncher(tmp, process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(typeErr.status).not.toBe(0);
      expect(typeErr.stdout + typeErr.stderr).toContain("TS2322");

      // 5. Phantom import of bundled-only dependency (@oxlint/plugins) is STILL rejected with TS2307.
      fs.writeFileSync(
        appFile,
        'import { defineRule } from "@oxlint/plugins";\nexport const r = defineRule;\n',
      );
      const phantom = runLauncher(tmp, process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(phantom.status).not.toBe(0);
      expect(phantom.stdout + phantom.stderr).toContain("TS2307");

      // 6. Direct dist/effect-tsgo.js from repo root handles --version.
      const ver = spawnSync(process.execPath, [DIST_BIN, "--version"], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(ver.status, ver.stdout + ver.stderr).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("ancestor node_modules/@oxlint-tsgolint and oxlint-tsgolint cannot shadow bundled toolchain under isolated linker", () => {
    const tmp = makeTempDir("ec-ancestor-shadow-");
    try {
      const plat = `${process.platform}-${process.arch}`;
      // Poison an ancestor directory above the workspace with incompatible
      // @oxlint-tsgolint/<platform>, oxlint-tsgolint, and oxlint packages.
      const ancestorNative = path.join(
        tmp,
        "node_modules",
        "@oxlint-tsgolint",
        plat,
      );
      fs.mkdirSync(ancestorNative, { recursive: true });
      fs.writeFileSync(
        path.join(ancestorNative, "package.json"),
        JSON.stringify({
          name: `@oxlint-tsgolint/${plat}`,
          version: "0.0.1",
        }),
      );
      fs.writeFileSync(
        path.join(ancestorNative, "tsgolint"),
        "#!/bin/sh\necho SHADOWED_BY_ANCESTOR >&2\nexit 99\n",
        { mode: 0o755 },
      );

      const ancestorTsgolint = path.join(
        tmp,
        "node_modules",
        "oxlint-tsgolint",
      );
      fs.mkdirSync(ancestorTsgolint, { recursive: true });
      fs.writeFileSync(
        path.join(ancestorTsgolint, "package.json"),
        JSON.stringify({ name: "oxlint-tsgolint", version: "0.0.1" }),
      );

      const ancestorOxlint = path.join(tmp, "node_modules", "oxlint");
      fs.mkdirSync(ancestorOxlint, { recursive: true });
      fs.writeFileSync(
        path.join(ancestorOxlint, "package.json"),
        JSON.stringify({ name: "oxlint", version: "1.0.0" }),
      );

      const child = path.join(tmp, "child-workspace");
      installIsolated(child);
      fs.mkdirSync(path.join(child, "src"), { recursive: true });
      fs.writeFileSync(path.join(child, ".gitignore"), "node_modules/\n");
      fs.writeFileSync(
        path.join(child, "package.json"),
        JSON.stringify({ name: "child-ws", private: true, type: "module" }),
      );
      fs.writeFileSync(
        path.join(child, "tsconfig.json"),
        JSON.stringify({
          extends: "effect-config/tsconfig/base.json",
          include: ["src"],
        }),
      );
      fs.writeFileSync(
        path.join(child, ".oxlintrc.json"),
        JSON.stringify({
          extends: [
            "./node_modules/effect-config/oxlint/strict-boundaries.json",
          ],
        }),
      );
      fs.writeFileSync(
        path.join(child, "src", "index.ts"),
        "export const ok: number = 42;\n",
      );

      const oxlintRes = runLauncher(child, process.execPath, [
        "oxlint",
        "--type-aware",
      ]);
      expect(oxlintRes.status, oxlintRes.stdout + oxlintRes.stderr).toBe(0);
      expect(oxlintRes.stderr).not.toContain("SHADOWED_BY_ANCESTOR");

      const tsrsRes = runLauncher(child, process.execPath, [
        "tsrs@7.1.0",
        "--noEmit",
      ]);
      expect(tsrsRes.status, tsrsRes.stdout + tsrsRes.stderr).toBe(0);

      const tsrsLintRes = runLauncher(child, process.execPath, [
        "--tsrs-lint",
        "oxlint",
        "--type-aware",
      ]);
      expect(tsrsLintRes.status, tsrsLintRes.stdout + tsrsLintRes.stderr).toBe(
        0,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("bundledEffectTsgo dispatches proxy commands directly and falls back for non-proxy or invalid commands", () => {
    const entryUrl = pathToFileURL(DIST_BIN).href;

    const tsc = bundledEffectTsgo({
      entryUrl,
      args: ["tsc", "--noEmit"],
      env: process.env,
      cwd: ROOT,
    });
    expect(path.basename(tsc.command)).toMatch(/^tsc(?:\.exe)?$/u);
    expect(tsc.args).toEqual(["--noEmit"]);

    const tscTagged = bundledEffectTsgo({
      entryUrl,
      args: ["tsc@latest", "--version"],
      env: process.env,
      cwd: ROOT,
    });
    expect(path.basename(tscTagged.command)).toMatch(/^tsc(?:\.exe)?$/u);
    expect(tscTagged.args).toEqual(["--version"]);

    const tsrs = bundledEffectTsgo({
      entryUrl,
      args: ["tsrs", "--noEmit"],
      env: process.env,
      cwd: ROOT,
    });
    expect(path.basename(tsrs.command)).toMatch(/^tsrs(?:\.exe)?$/u);
    expect(tsrs.args).toEqual(["--noEmit"]);

    const oxlint = bundledEffectTsgo({
      entryUrl,
      args: ["oxlint", "--type-aware"],
      env: process.env,
      cwd: ROOT,
    });
    expect(oxlint.command).toBe(process.execPath);
    expect(oxlint.args[0]).toContain(`${path.sep}oxlint${path.sep}`);
    expect(oxlint.args[0]).not.toContain("effect-tsgo.cjs");
    expect(oxlint.args.slice(1)).toEqual(["--threads=2", "--type-aware"]);
    expect(oxlint.env["EFFECT_TSGO_OXLINT_BINDING"]).toBeDefined();
    expect(oxlint.env["EFFECT_TSGO_TSGOLINT_PATH"]).toBeDefined();
    expect(oxlint.env["NODE_OPTIONS"]).toContain("oxlint-bridge.cjs");
    expect(oxlint.env["BUN_OPTIONS"]).toContain("oxlint-bridge.cjs");

    const tsrsLint = bundledEffectTsgo({
      entryUrl,
      args: ["--tsrs-lint", "oxlint", "--type-aware"],
      env: process.env,
      cwd: ROOT,
    });
    expect(tsrsLint.env["EFFECT_TSGO_TSGOLINT_MODE"]).toBe("tsrs");
    expect(tsrsLint.env["EFFECT_TSGO_TSGOLINT_PATH"]).toMatch(
      /tsrs(?:\.exe)?$/u,
    );

    const vp = bundledEffectTsgo({
      entryUrl,
      args: ["vp", "check"],
      env: process.env,
      cwd: ROOT,
    });
    expect(vp.command).toBe(process.execPath);
    expect(vp.args[0]).toContain("vite-plus");
    expect(vp.args[0]).not.toContain("effect-tsgo.cjs");
    expect(vp.args.slice(1)).toEqual(["check"]);
    expect(vp.env["EFFECT_TSGO_OXLINT_BINDING"]).toBeDefined();

    // Non-proxy commands and unsupported versions fall back to @effect/tsgo's CLI.
    for (const fallbackArgs of [
      ["--version"],
      ["patch", "--typescript"],
      ["tsc@0.0.0-unsupported", "--noEmit"],
      ["--tsrs-lint", "tsc", "--noEmit"],
      ["oxlint@1.0.0", "--version"],
    ]) {
      const fallback = bundledEffectTsgo({
        entryUrl,
        args: fallbackArgs,
        env: process.env,
        cwd: ROOT,
      });
      expect(fallback.command).toBe(process.execPath);
      expect(fallback.args[0]).toContain("effect-tsgo.cjs");
      expect(fallback.args.slice(1)).toEqual(fallbackArgs);
    }
  });

  describe("direct start matches @effect/tsgo", () => {
    // Supply both tuning options so our local defaults don't affect parity.
    const options = {
      entryUrl: pathToFileURL(DIST_BIN).href,
      cwd: ROOT,
      env: { OXLINT_TSGOLINT_CHECKER_SCHEDULING: "stealing" },
    };
    const lintArgs = ["oxlint", "--type-aware", "--threads=3"];

    function upstreamStart(args: ReadonlyArray<string>): unknown {
      // No proxy arguments gives us the installed CLI and the guard environment
      // before any tool has been selected.
      const cli = bundledEffectTsgo({ ...options, args: [] });
      const preload = path.join(import.meta.dirname, "capture-tsgo.ts");
      const upstream = spawnSync(
        cli.command,
        ["--no-env-file", "--preload", preload, ...cli.args, ...args],
        { cwd: cli.cwd, env: cli.env, encoding: "utf8", timeout: 30_000 },
      );
      expect(upstream.status, upstream.stderr).toBe(0);
      return JSON.parse(upstream.stdout);
    }

    function selectedBinary(start: unknown, lint: boolean): string {
      if (!isRecord(start) || !isRecord(start["env"])) {
        throw new Error("Missing CLI launch or environment");
      }
      const binary = lint
        ? start["env"]["EFFECT_TSGO_TSGOLINT_PATH"]
        : start["command"];
      if (typeof binary !== "string") throw new Error("Missing CLI binary");
      return binary;
    }

    function checkDirectStart(args: ReadonlyArray<string>, expected: unknown) {
      const direct = bundledEffectTsgo({ ...options, args });
      expect(
        {
          command: direct.command,
          argv: [direct.command, ...direct.args],
          env: direct.env,
        },
        args.join(" "),
      ).toEqual(expected);
    }

    for (const args of [
      ["tsc", "--noEmit"],
      ["tsc@latest", "--version"],
      ["tsrs", "--noEmit"],
      lintArgs,
      ["--tsrs-lint", ...lintArgs],
      ["vp", "lint", "src"],
    ]) {
      test(args.join(" "), () => {
        checkDirectStart(args, upstreamStart(args));
      });
    }

    for (const tool of ["tsc", "tsrs", "--tsrs-lint"]) {
      test(`${tool} with a non-default version`, ({ skip }) => {
        const component = tool === "tsc" ? "typescript" : "tsrs";
        const versions = bundledVersions(component);
        if (versions.length === 1) {
          skip(
            `@effect/tsgo ships only one ${component} version (${versions[0]})`,
          );
        }

        // Ask the CLI which build it uses by default, without assuming "latest".
        const lint = tool === "--tsrs-lint";
        const args = lint ? lintArgs : ["--version"];
        const separator = lint ? "=" : "@";
        const baseline = selectedBinary(upstreamStart([tool, ...args]), lint);
        for (const version of versions) {
          const request = [`${tool}${separator}${version}`, ...args];
          const expected = upstreamStart(request);
          if (selectedBinary(expected, lint) === baseline) continue;
          checkDirectStart(request, expected);
          return;
        }
        throw new Error(
          `Every bundled ${component} version produced the same launch for ${tool}`,
        );
      });
    }
  });

  test("a type-aware lint gets fewer threads and keeps each file with its checker, unless the caller chose", () => {
    const { OXLINT_TSGOLINT_CHECKER_SCHEDULING: _, ...env } = process.env;
    const start = (args: ReadonlyArray<string>, more: NodeJS.ProcessEnv = {}) =>
      bundledEffectTsgo({
        entryUrl: pathToFileURL(DIST_BIN).href,
        args,
        env: { ...env, ...more },
        cwd: ROOT,
      });
    const scheduling = "OXLINT_TSGOLINT_CHECKER_SCHEDULING";

    const checked = start(["oxlint", "--type-check", "src"]);
    expect(checked.args.slice(1)).toEqual([
      "--threads=2",
      "--type-check",
      "src",
    ]);
    expect(checked.env[scheduling]).toBe("affinity");
    const vp = start(["vp", "lint", "--type-aware"]);
    expect(vp.env[scheduling]).toBe("affinity");
    expect(vp.args.slice(1)).toEqual(["lint", "--type-aware"]);

    for (const chosen of [["--threads=8"], ["--threads", "8"]]) {
      const args = [...chosen, "--type-aware"];
      expect(start(["oxlint", ...args]).args.slice(1)).toEqual(args);
    }
    expect(start(["oxlint", "src"]).args.slice(1)).toEqual(["src"]);
    // An empty value leaves tsgolint at its own default.
    for (const chosen of ["stealing", ""]) {
      const lint = start(["oxlint", "--type-aware"], { [scheduling]: chosen });
      expect(lint.env[scheduling]).toBe(chosen);
    }
  });

  test("downloads nothing in a folder without packages", () => {
    const tmp = makeTempDir("ec-tsgo-empty-");
    try {
      const cwd = path.join(tmp, "project");
      const cache = path.join(tmp, "cache");
      fs.mkdirSync(cwd);
      fs.mkdirSync(cache);
      for (const args of [
        ["tsc", "--version"],
        ["tsrs", "--version"],
        ["oxlint", "--version"],
      ]) {
        const run = spawnSync(process.execPath, [DIST_BIN, ...args], {
          cwd,
          env: {
            ...process.env,
            NODE_PATH: undefined,
            BUN_INSTALL_CACHE_DIR: cache,
          },
          encoding: "utf8",
          timeout: 60_000,
        });
        expect(run.status, run.stdout + run.stderr).toBe(0);
        expect(fs.readdirSync(cache), args.join(" ")).toEqual([]);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("lets @effect/tsgo report an installed package.json that is cut off", () => {
    const tmp = makeTempDir("ec-tsgo-cut-off-");
    try {
      const pkg = path.join(tmp, "node_modules", "typescript");
      fs.mkdirSync(pkg, { recursive: true });
      fs.writeFileSync(path.join(tmp, "package.json"), "{}");
      fs.writeFileSync(path.join(pkg, "package.json"), '{ "version": "7.');
      const run = bundledEffectTsgo({
        entryUrl: pathToFileURL(DIST_BIN).href,
        args: ["tsc", "--noEmit"],
        env: process.env,
        cwd: tmp,
      });
      expect(run.args[0]).toContain("effect-tsgo.cjs");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
