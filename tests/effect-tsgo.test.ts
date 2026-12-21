import { describe, expect, test } from "vite-plus/test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendNodePath,
  extractEffectTsgoBin,
  resolveBundledNodeModules,
} from "../src/effect-tsgo-env.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST_BIN = path.join(ROOT, "dist", "effect-tsgo.js");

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

  test("extractEffectTsgoBin reads string or map bin entries and rejects malformed manifests", () => {
    expect(extractEffectTsgoBin({ bin: "./cli.js" })).toBe("./cli.js");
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
      // Simulate Bun's isolated workspace layout: root node_modules has only direct deps
      // (effect, effect-config, @types/bun) while transitive toolchain deps live alongside
      // effect-config inside node_modules/.bun/effect-config@test/node_modules/.
      const storeNm = path.join(
        tmp,
        "node_modules",
        ".bun",
        "effect-config@test",
        "node_modules",
      );
      const ecStoreDir = path.join(storeNm, "effect-config");
      fs.mkdirSync(ecStoreDir, { recursive: true });
      for (const entry of [
        "package.json",
        "dist",
        "oxlint",
        "tsconfig",
        "vscode",
      ]) {
        fs.cpSync(path.join(ROOT, entry), path.join(ecStoreDir, entry), {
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
        linkDir(path.join(ROOT, "node_modules", pkg), path.join(storeNm, pkg));
      }

      // Root node_modules only exposes direct dependencies.
      linkDir(ecStoreDir, path.join(tmp, "node_modules", "effect-config"));
      linkDir(
        path.join(ROOT, "node_modules", "effect"),
        path.join(tmp, "node_modules", "effect"),
      );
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

      const launcher = path.join(
        tmp,
        "node_modules",
        "effect-config",
        "dist",
        "effect-tsgo.js",
      );
      const runLauncher = (runtime: string, args: ReadonlyArray<string>) =>
        spawnSync(runtime, [launcher, ...args], {
          cwd: tmp,
          env: {
            ...process.env,
            NODE_PATH: undefined,
          },
          encoding: "utf8",
          timeout: 30_000,
        });

      // 1. Clean combined oxlint --type-aware --type-check passes under Bun, Node, and collision-free `effect-config tsgo`.
      const cleanBun = runLauncher(process.execPath, [
        "oxlint",
        "--type-aware",
        "--type-check",
      ]);
      expect(cleanBun.status, cleanBun.stdout + cleanBun.stderr).toBe(0);

      const binLauncher = path.join(
        tmp,
        "node_modules",
        "effect-config",
        "dist",
        "bin.js",
      );
      const cleanSubcommand = spawnSync(
        process.execPath,
        [binLauncher, "tsgo", "oxlint", "--type-aware", "--type-check"],
        {
          cwd: tmp,
          env: {
            ...process.env,
            NODE_PATH: undefined,
          },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(
        cleanSubcommand.status,
        cleanSubcommand.stdout + cleanSubcommand.stderr,
      ).toBe(0);

      const cleanTsc = runLauncher(process.execPath, ["tsc", "--noEmit"]);
      expect(cleanTsc.status, cleanTsc.stdout + cleanTsc.stderr).toBe(0);

      const nodeBin = Bun.which("node");
      if (nodeBin !== null) {
        const cleanNode = runLauncher(nodeBin, [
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
      const floating = runLauncher(process.execPath, [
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
      const antiSlop = runLauncher(process.execPath, [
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
      const typeErr = runLauncher(process.execPath, [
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
      const phantom = runLauncher(process.execPath, [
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
      const storeNm = path.join(
        child,
        "node_modules",
        ".bun",
        "effect-config@test",
        "node_modules",
      );
      const ecStoreDir = path.join(storeNm, "effect-config");
      fs.mkdirSync(ecStoreDir, { recursive: true });
      for (const entry of ["package.json", "dist", "oxlint", "tsconfig"]) {
        fs.cpSync(path.join(ROOT, entry), path.join(ecStoreDir, entry), {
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
        linkDir(path.join(ROOT, "node_modules", pkg), path.join(storeNm, pkg));
      }
      linkDir(ecStoreDir, path.join(child, "node_modules", "effect-config"));
      linkDir(
        path.join(ROOT, "node_modules", "effect"),
        path.join(child, "node_modules", "effect"),
      );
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

      const launcher = path.join(
        child,
        "node_modules",
        "effect-config",
        "dist",
        "effect-tsgo.js",
      );

      const oxlintRes = spawnSync(
        process.execPath,
        [launcher, "oxlint", "--type-aware"],
        {
          cwd: child,
          env: { ...process.env, NODE_PATH: undefined },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(oxlintRes.status, oxlintRes.stdout + oxlintRes.stderr).toBe(0);
      expect(oxlintRes.stderr).not.toContain("SHADOWED_BY_ANCESTOR");

      const tsrsRes = spawnSync(
        process.execPath,
        [launcher, "tsrs@7.1.0", "--noEmit"],
        {
          cwd: child,
          env: { ...process.env, NODE_PATH: undefined },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(tsrsRes.status, tsrsRes.stdout + tsrsRes.stderr).toBe(0);

      const tsrsLintRes = spawnSync(
        process.execPath,
        [launcher, "--tsrs-lint", "oxlint", "--type-aware"],
        {
          cwd: child,
          env: { ...process.env, NODE_PATH: undefined },
          encoding: "utf8",
          timeout: 30_000,
        },
      );
      expect(tsrsLintRes.status, tsrsLintRes.stdout + tsrsLintRes.stderr).toBe(
        0,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
