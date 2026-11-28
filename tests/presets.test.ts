import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Predicate, Result } from "effect";
import antiSlopPlugin from "../oxlint/anti-slop/index.ts";
import { parseJsonc } from "../src/jsonc.ts";

const ROOT = path.resolve(import.meta.dir, "..");

function expectRecord(value: unknown): Record<string, unknown> {
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    throw new Error("Expected JSON object");
  }
  return value;
}

function expectRecordArray(
  value: unknown,
): ReadonlyArray<Record<string, unknown>> {
  if (!Array.isArray(value)) {
    throw new Error("Expected JSON array");
  }
  return value.map((item) => expectRecord(item));
}

async function readJson(relPath: string): Promise<Record<string, unknown>> {
  const text = await fs.readFile(path.join(ROOT, relPath), "utf8");
  const parsed = parseJsonc(text);
  if (Result.isFailure(parsed)) {
    throw new Error(`Invalid JSON in ${relPath}: ${parsed.failure}`);
  }
  return expectRecord(parsed.success);
}

describe("effect-config presets", () => {
  test("tsconfig/base.json enables all required strict TS 7 flags and @effect/language-service", async () => {
    const base = await readJson("tsconfig/base.json");
    const opts = expectRecord(base.compilerOptions);
    expect(opts.strict).toBe(true);
    expect(opts.exactOptionalPropertyTypes).toBe(true);
    expect(opts.noUncheckedIndexedAccess).toBe(true);
    expect(opts.verbatimModuleSyntax).toBe(true);
    expect(opts.isolatedModules).toBe(true);
    expect(opts.erasableSyntaxOnly).toBe(true);
    expect(opts.moduleDetection).toBe("force");
    expect(opts.noFallthroughCasesInSwitch).toBe(true);
    expect(opts.noImplicitOverride).toBe(true);
    expect(opts.noErrorTruncation).toBe(true);
    expect(opts.skipLibCheck).toBe(true);
    expect(opts.noEmit).toBe(true);

    const plugins = expectRecordArray(opts.plugins);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]?.name).toBe("@effect/language-service");
    expect(plugins[0]?.includeSuggestionsInTsc).toBe(false);
    expect(plugins[0]?.allowedUnstableApis).toEqual([
      "effect/http",
      "effect/sql",
      "@effect/sql-pg",
    ]);
  });

  test("tsconfig/ui.json extends base.json and declares full plugin allowlists", async () => {
    const ui = await readJson("tsconfig/ui.json");
    expect(ui.extends).toBe("./base.json");
    const opts = expectRecord(ui.compilerOptions);
    expect(opts.lib).toEqual(["ESNext", "DOM", "DOM.Iterable"]);

    const plugins = expectRecordArray(opts.plugins);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]?.allowedExperimentalApis).toEqual([
      "@effect/ui",
      "@effect/ui-kit",
      "@effect/ui-devtools",
    ]);
    expect(plugins[0]?.allowedUnstableApis).toEqual([
      "effect/http",
      "effect/sql",
      "@effect/sql-pg",
    ]);
  });

  test("tsconfig/lib.json extends base.json and enables declaration outputs", async () => {
    const lib = await readJson("tsconfig/lib.json");
    expect(lib.extends).toBe("./base.json");
    const opts = expectRecord(lib.compilerOptions);
    expect(opts.declaration).toBe(true);
    expect(opts.declarationMap).toBe(true);
    expect(opts.sourceMap).toBe(true);
  });

  test("oxlint/base.json enables Wave 1 @effect/tsgo rules and the 10-rule curated anti-slop plugin", async () => {
    const base = await readJson("oxlint/base.json");
    const rules = expectRecord(base.rules);

    const requiredRules = [
      "typescript/no-explicit-any",
      "effecttsgo/any-unknown-in-error-context",
      "effecttsgo/unsafe-effect-type-assertion",
      "effecttsgo/effect-try-without-catch",
      "effecttsgo/process-env-in-effect",
      "effecttsgo/global-console-in-effect",
      "effecttsgo/global-date-in-effect",
      "effecttsgo/global-timers-in-effect",
      "effecttsgo/promise-all-in-effect",
      "effecttsgo/promise-race-in-effect",
      "effecttsgo/new-promise",
      "effecttsgo/extends-native-error",
      "anti-slop/no-chained-type-assertions",
      "anti-slop/no-cloud-sdk-in-src",
      "anti-slop/require-disable-comment-reason",
      "anti-slop/require-safety-comment-for-type-assertion",
      "anti-slop/no-manual-effect-error-tag",
      "anti-slop/no-manual-tag-comparison",
      "anti-slop/no-manual-tagged-construction",
      "anti-slop/prefer-effect-match",
      "anti-slop/require-excess-property-error",
      "anti-slop/require-try-promise-abort-signal",
    ];

    for (const rule of requiredRules) {
      expect(rules[rule]).toBe("error");
    }

    expect(rules["anti-slop/no-service-constructor-imports"]).toBeUndefined();
  });

  test("anti-slop plugin exports exactly the 10 curated rules without no-service-constructor-imports", () => {
    const exportedRules = Object.keys(antiSlopPlugin.rules ?? {}).sort();
    expect(exportedRules).toEqual([
      "no-chained-type-assertions",
      "no-cloud-sdk-in-src",
      "no-manual-effect-error-tag",
      "no-manual-tag-comparison",
      "no-manual-tagged-construction",
      "prefer-effect-match",
      "require-disable-comment-reason",
      "require-excess-property-error",
      "require-safety-comment-for-type-assertion",
      "require-try-promise-abort-signal",
    ]);
  });
});
