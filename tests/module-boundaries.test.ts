import { describe, expect, it, test } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  canonicalizeCycle,
  checkModuleBoundaries,
  extractModuleImports,
} from "../src/module-boundaries.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

async function makeFixture(
  files: Readonly<Record<string, string>>,
): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ec-mod-boundaries-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, content, "utf8");
  }
  return dir;
}

describe("effect-boundaries / module-boundaries", () => {
  test("canonicalizeCycle starts from lexicographically smallest node regardless of rotation", () => {
    const a = canonicalizeCycle(["c.ts", "a.ts", "b.ts", "c.ts"]);
    const b = canonicalizeCycle(["b.ts", "c.ts", "a.ts", "b.ts"]);
    expect(a).toEqual(b);
    expect(a.key).toBe("a.ts -> b.ts -> c.ts -> a.ts");
  });

  test("extractModuleImports distinguishes type-only imports from mixed runtime imports", () => {
    const imports = extractModuleImports(
      [
        'import type { Foo } from "./type-only";',
        'import { type Bar, type Baz } from "./all-inline-type";',
        'import { type Quux, runtimeVal } from "./mixed-runtime";',
        'export type { Out } from "./reexport-type";',
        'export { runtimeOut } from "./reexport-runtime";',
        'const dyn = import("./dynamic");',
        "void runtimeVal; void dyn;",
      ].join("\n"),
      "src/example.ts",
    );
    expect(imports).toEqual([
      { specifier: "./type-only", kind: "import-type" },
      { specifier: "./all-inline-type", kind: "import-type" },
      { specifier: "./mixed-runtime", kind: "import-statement" },
      { specifier: "./reexport-type", kind: "export-type" },
      { specifier: "./reexport-runtime", kind: "export-from" },
      { specifier: "./dynamic", kind: "dynamic-import" },
    ]);
  });

  it.effect(
    "supports object-form workspaces, nested globs, and JSONC tsconfig.json wildcard paths",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          makeFixture({
            "package.json": JSON.stringify({
              name: "ws-root",
              private: true,
              workspaces: {
                packages: ["packages/*", "apps/*/*"],
              },
            }),
            // JSONC with UTF-8 BOM, comments, trailing commas, and wildcard path aliases.
            "tsconfig.json": [
              "\uFEFF{",
              "  // Path aliases with comments and trailing commas",
              '  "compilerOptions": {',
              '    "baseUrl": ".",',
              '    "paths": {',
              '      "@core": ["packages/core/src/index.ts"],',
              '      "@core/*": ["packages/core/src/*"],',
              "    },",
              "  },",
              "}",
            ].join("\n"),
            "packages/core/package.json": JSON.stringify({
              name: "@acme/core",
              exports: { ".": "./src/index.ts" },
            }),
            "packages/core/src/index.ts":
              'export { secret } from "./internal.ts";\n',
            "packages/core/src/internal.ts": "export const secret = 42;\n",
            "packages/billing/package.json": JSON.stringify({
              name: "@acme/billing",
              exports: { ".": "./src/index.ts" },
            }),
            "packages/billing/src/index.ts": "export const bill = 1;\n",
            "apps/web/portal/package.json": JSON.stringify({
              name: "@acme/portal",
              dependencies: { "@acme/core": "workspace:*" },
            }),
            "apps/web/portal/src/ok.ts":
              'import { secret } from "@acme/core";\nexport const ok = secret;\n',
            "apps/web/portal/src/bad.ts": [
              'import { secret as deepAlias } from "@core/internal";',
              'import { secret as deepRel } from "../../../../packages/core/src/internal.ts";',
              'import { bill } from "@acme/billing";',
              "export const bad = deepAlias + deepRel + bill;",
              "",
            ].join("\n"),
          }),
        );

        try {
          const report = yield* checkModuleBoundaries(dir, { strict: true });
          expect(report.workspacesDetected).toBe(3);
          expect(report.exitCode).toBe(1);
          const rules = report.violations.map(
            (v) => `${v.rule}:${v.specifier}`,
          );
          expect(rules).toContain("no-deep-internal-import:@core/internal");
          expect(rules).toContain(
            "no-deep-internal-import:../../../../packages/core/src/internal.ts",
          );
          expect(rules).toContain("no-cross-seam-leak:@acme/billing");
          // Allowed declared export via @acme/core produces no violation.
          expect(
            report.violations.some((v) => v.specifier === "@acme/core"),
          ).toBe(false);
        } finally {
          yield* Effect.promise(() =>
            fs.rm(dir, { recursive: true, force: true }),
          );
        }
      }),
  );

  it.effect(
    "reports Tarjan SCCs + canonicalized elementary cycles and supports --runtime-only for type-only cycles",
    () =>
      Effect.gen(function* () {
        const dir = yield* Effect.promise(() =>
          makeFixture({
            "package.json": JSON.stringify({ name: "cycle-repo" }),
            "src/z.ts":
              'import { a } from "./a.ts";\nexport const z = a + 1;\n',
            "src/a.ts":
              'import type { ZType } from "./z.ts";\nexport const a = 1;\nexport type AType = ZType;\n',
            "src/m1.ts":
              'import { type M2T, m2 } from "./m2.ts";\nexport const m1 = m2;\nexport type M1T = M2T;\n',
            "src/m2.ts":
              'import { m1 } from "./m1.ts";\nexport const m2 = m1;\nexport type M2T = number;\n',
          }),
        );

        try {
          const allEdges = yield* checkModuleBoundaries(dir, {
            runtimeOnly: false,
          });
          expect(allEdges.exitCode).toBe(1);
          expect(allEdges.cycles.map((c) => c.key)).toEqual([
            "src/a.ts -> src/z.ts -> src/a.ts",
            "src/m1.ts -> src/m2.ts -> src/m1.ts",
          ]);
          expect(allEdges.sccs.map((s) => s.key)).toEqual([
            "src/a.ts | src/z.ts",
            "src/m1.ts | src/m2.ts",
          ]);

          const runtimeOnly = yield* checkModuleBoundaries(dir, {
            runtimeOnly: true,
          });
          expect(runtimeOnly.exitCode).toBe(1);
          // Type-only cycle (a -> z -> a) is ignored; mixed runtime cycle (m1 -> m2 -> m1) is still caught.
          expect(runtimeOnly.cycles.map((c) => c.key)).toEqual([
            "src/m1.ts -> src/m2.ts -> src/m1.ts",
          ]);
        } finally {
          yield* Effect.promise(() =>
            fs.rm(dir, { recursive: true, force: true }),
          );
        }
      }),
  );

  test("CLI baseline ratchet supports --write-baseline, --baseline pass/fail, and --update-baseline via dist/module-boundaries.js", async () => {
    const dir = await makeFixture({
      "package.json": JSON.stringify({ name: "ratchet-repo" }),
      "src/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
      "src/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
    });
    const baselinePath = path.join(dir, ".module-boundaries-baseline.json");
    const binPath = path.join(ROOT, "dist", "module-boundaries.js");

    try {
      // 1. Fails without baseline.
      const initial = spawnSync(process.execPath, [binPath, "--strict", dir], {
        cwd: ROOT,
        encoding: "utf8",
      });
      expect(initial.status).toBe(1);
      expect(initial.stderr).toContain("src/a.ts -> src/b.ts -> src/a.ts");

      // 2. Write baseline succeeds.
      const writeRes = spawnSync(
        process.execPath,
        [binPath, "--write-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(writeRes.status, writeRes.stdout + writeRes.stderr).toBe(0);

      // 3. Re-checking against baseline passes with 0 new issues.
      const passRes = spawnSync(
        process.execPath,
        [binPath, "--baseline", baselinePath, "--strict", dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(passRes.status, passRes.stdout + passRes.stderr).toBe(0);
      expect(passRes.stdout).toContain("0 new cycles");

      // 4. Adding a new cycle fails ratchet AND --update-baseline refuses to weaken ratchet.
      await fs.writeFile(
        path.join(dir, "src", "c.ts"),
        'import { d } from "./d.ts";\nexport const c = d;\n',
      );
      await fs.writeFile(
        path.join(dir, "src", "d.ts"),
        'import { c } from "./c.ts";\nexport const d = c;\n',
      );
      const regressRes = spawnSync(
        process.execPath,
        [binPath, "--baseline", baselinePath, "--strict", dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(regressRes.status).toBe(1);
      expect(regressRes.stderr).toContain("src/c.ts -> src/d.ts -> src/c.ts");

      const refuseWeaken = spawnSync(
        process.execPath,
        [binPath, "--update-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(refuseWeaken.status).toBe(1);

      // 5. Fixing all cycles lets --update-baseline tighten the baseline to empty.
      await fs.rm(path.join(dir, "src", "c.ts"));
      await fs.rm(path.join(dir, "src", "d.ts"));
      await fs.writeFile(
        path.join(dir, "src", "b.ts"),
        "export const b = 1;\n",
      );
      const tighten = spawnSync(
        process.execPath,
        [binPath, "--update-baseline", baselinePath, dir],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(tighten.status, tighten.stdout + tighten.stderr).toBe(0);
      const updated = await fs.readFile(baselinePath, "utf8");
      expect(updated).toContain('"cycles": []');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
