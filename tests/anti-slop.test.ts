import { describe, expect, test } from "vite-plus/test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const ANTI_SLOP_INDEX = path.join(ROOT, "oxlint", "anti-slop", "index.ts");
const OXLINT_BIN = path.join(ROOT, "node_modules", ".bin", "oxlint");

interface LintOutcome {
  readonly exitCode: number;
  readonly output: string;
}

async function runOxlintFixture(
  files: Readonly<Record<string, string>>,
  parentSubdir?: string,
  rules: Readonly<Record<string, unknown>> = {},
): Promise<LintOutcome> {
  const baseTmp = await fs.mkdtemp(
    path.join(os.tmpdir(), "effect-config-antislop-"),
  );
  const tmpDir =
    parentSubdir !== undefined ? path.join(baseTmp, parentSubdir) : baseTmp;
  try {
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, ".oxlintrc.json"),
      JSON.stringify(
        {
          jsPlugins: [{ name: "anti-slop", specifier: ANTI_SLOP_INDEX }],
          rules: {
            "anti-slop/require-try-promise-abort-signal": "error",
            "anti-slop/require-excess-property-error": "error",
            "anti-slop/no-cloud-sdk-in-src": "error",
            "anti-slop/require-disable-comment-reason": "error",
            "anti-slop/no-raw-json-parse": "error",
            "anti-slop/no-throw-in-effect": "error",
            "anti-slop/no-run-promise-in-effect-test": "error",
            ...rules,
          },
        },
        null,
        2,
      ),
      "utf8",
    );

    const targets: Array<string> = [];
    for (const [relPath, content] of Object.entries(files)) {
      const fullPath = path.join(tmpDir, relPath);
      await fs.mkdir(path.dirname(fullPath), { recursive: true });
      await fs.writeFile(fullPath, content, "utf8");
      targets.push(relPath);
    }

    // Oxlint's default format depends on where it runs.
    const proc = Bun.spawn([OXLINT_BIN, "--format=unix", ...targets], {
      cwd: tmpDir,
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await proc.exited;
    const stdout = await new Response(proc.stdout).text();
    const stderr = await new Response(proc.stderr).text();
    return { exitCode, output: `${stdout}\n${stderr}` };
  } finally {
    await fs.rm(baseTmp, { recursive: true, force: true });
  }
}

describe("new anti-slop rules (real effect-tsgo oxlint planted faults + clean controls)", () => {
  test("clean fixture passes with zero diagnostics", async () => {
    const res = await runOxlintFixture({
      "src/clean.ts": [
        'import { Effect, Schema, SchemaGetter } from "effect";',
        "",
        "const User = Schema.Struct({ id: Schema.String });",
        "",
        "export const Trimmed = Schema.String.pipe(",
        "  Schema.decode({",
        "    decode: SchemaGetter.transform((s) => s.trim()),",
        "    encode: SchemaGetter.transform((s) => s.trim()),",
        "  }),",
        ");",
        "",
        "export const fetchUser = (url: string) =>",
        "  Effect.tryPromise((signal) => fetch(url, { signal }));",
        "",
        "export const uninterruptibleWork = Effect.uninterruptible(",
        "  Effect.tryPromise(() => Promise.resolve(42)),",
        ");",
        "",
        "export const decodeDirect = (raw: unknown) =>",
        '  Schema.decodeUnknownSync(User, { onExcessProperty: "error" })(raw);',
        "",
        "export const decodeCurried = (raw: unknown) =>",
        '  Schema.decodeUnknownSync(User)(raw, { onExcessProperty: "error" });',
        "",
        "// oxlint-disable-next-line eqeqeq -- explicit reason included",
        "export const same = (a: unknown, b: unknown) => a === b;",
        "",
        "// oxlint-disable-next-line -- a reason without the name of a rule",
        "export const equal = (a: unknown, b: unknown) => a == b;",
        "",
      ].join("\n"),
    });

    expect(res.exitCode, res.output).toBe(0);
  });

  test("require-try-promise-abort-signal catches missing and unused signal params", async () => {
    const missing = await runOxlintFixture({
      "src/bad.ts": [
        'import { Effect } from "effect";',
        "export const bad = Effect.tryPromise(() => fetch('https://example.com'));",
        "",
      ].join("\n"),
    });
    expect(missing.exitCode).toBe(1);
    expect(missing.output).toContain("require-try-promise-abort-signal");

    const unused = await runOxlintFixture({
      "src/bad.ts": [
        'import { Effect } from "effect";',
        "export const bad = Effect.tryPromise((_signal) => fetch('https://example.com'));",
        "",
      ].join("\n"),
    });
    expect(unused.exitCode).toBe(1);
    expect(unused.output).toContain("require-try-promise-abort-signal");
  });

  test("require-try-promise-abort-signal accepts work before Effect.uninterruptible in a pipeline", async () => {
    const piped = await runOxlintFixture({
      "src/clean.ts": [
        'import { Effect, flow, pipe } from "effect";',
        "declare const save: () => Promise<void>;",
        "declare const other: Effect.Effect<void>;",
        "export const flatMap = other.pipe(Effect.flatMap(() => Effect.tryPromise(() => save())), Effect.uninterruptible);",
        "export const tap = other.pipe(Effect.tap(() => Effect.tryPromise(() => save())), Effect.asVoid, Effect.uninterruptible);",
        "export const laterStep = pipe(other, Effect.andThen(Effect.tryPromise(() => save())), Effect.uninterruptible);",
        "export const flowed = flow(() => Effect.tryPromise(() => save()), Effect.uninterruptible);",
        "export const traced = Effect.fn('traced')(function* () {",
        "  yield* Effect.tryPromise(() => save());",
        "}, Effect.uninterruptible);",
        "export const untraced = Effect.fnUntraced(function* () {",
        "  yield* Effect.tryPromise(() => save());",
        "}, Effect.uninterruptible);",
        "export const timedOutside = Effect.tryPromise(() => save()).pipe(Effect.uninterruptible, Effect.timeout(1000));",
        "export const fallback = other.pipe(",
        "  Effect.timeoutOrElse({ duration: 1000, orElse: () => Effect.tryPromise(() => save()) }),",
        "  Effect.uninterruptible,",
        ");",
        "export const method = Effect.tryPromise(() => save()).pipe(Effect.uninterruptible);",
        "export const later = Effect.tryPromise(() => save()).pipe(Effect.asVoid, Effect.uninterruptible);",
        "export const chained = Effect.tryPromise(() => save()).pipe(Effect.asVoid).pipe(Effect.uninterruptible);",
        "export const called = pipe(Effect.tryPromise(() => save()), Effect.uninterruptible);",
        "export const inside = Effect.gen(function* () {",
        "  yield* Effect.tryPromise(() => save());",
        "}).pipe(Effect.uninterruptible);",
        "",
      ].join("\n"),
    });
    expect(piped.output).not.toContain("require-try-promise-abort-signal");
    expect(piped.exitCode).toBe(0);
  });

  test("require-try-promise-abort-signal still reports work that can be interrupted", async () => {
    const reported = [
      "Effect.tryPromise(() => save()).pipe(Effect.timeout(1000))",
      "pipe(Effect.tryPromise(() => save()), Effect.interruptible)",
      "other.pipe(Effect.uninterruptible, Effect.flatMap(() => Effect.tryPromise(() => save())))",
      "Effect.tryPromise(() => save()).pipe(Effect.timeout(1000), Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.timeoutOption(1000)).pipe(Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.timeoutOrElse({ duration: 1000, orElse: () => other }), Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.race(other), Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.raceFirst(other), Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.forkChild, Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.forkDetach, Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.forkIn(other), Effect.uninterruptible)",
      "Effect.tryPromise(() => save()).pipe(Effect.forkScoped({ startImmediately: true }), Effect.uninterruptible)",
      "Effect.uninterruptible(Effect.timeout(Effect.tryPromise(() => save()), 1000))",
      "Effect.uninterruptible(Effect.raceAll([Effect.tryPromise(() => save()), other]))",
      "Effect.uninterruptible(Effect.raceAllFirst([Effect.tryPromise(() => save()), other]))",
      "Effect.uninterruptible(Effect.interruptible(Effect.tryPromise(() => save())))",
      "Effect.uninterruptible(Effect.interruptibleMask(() => Effect.tryPromise(() => save())))",
      "Effect.fn('late')(function* () { yield* Effect.tryPromise(() => save()); }, Effect.timeout(1000), Effect.uninterruptible)",
      "other.map(() => Effect.tryPromise(() => save()), Effect.uninterruptible)",
    ];
    const res = await runOxlintFixture({
      "src/bad.ts": [
        'import { Effect, pipe } from "effect";',
        "declare const save: () => Promise<void>;",
        "declare const other: any;",
        ...reported.map(
          (work, index) => `export const work${String(index)} = ${work};`,
        ),
        "",
      ].join("\n"),
    });
    expect(res.exitCode).toBe(1);
    const lines = [...res.output.matchAll(/src\/bad\.ts:(\d+):\d+/g)].map(
      (match) => Number(match[1]) - 4,
    );
    expect(lines.toSorted((a, b) => a - b)).toEqual(
      reported.map((_, index) => index),
    );
  });

  test("no-cloud-sdk-in-src catches cloud vendor and alchemy imports inside src/ but allows them in infra/", async () => {
    const bad = await runOxlintFixture({
      "src/bad.ts": [
        'import type { S3Client } from "@aws-sdk/client-s3";',
        "export type Client = S3Client;",
        'export * as Cloudflare from "alchemy/Cloudflare";',
        "",
      ].join("\n"),
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("no-cloud-sdk-in-src");
    expect(bad.output).toContain("src/bad.ts:3:");

    const okOutsideSrc = await runOxlintFixture({
      "infra/adapter.ts": [
        'import type { S3Client } from "@aws-sdk/client-s3";',
        "export type Client = S3Client;",
        "",
      ].join("\n"),
    });
    expect(okOutsideSrc.exitCode).toBe(0);

    const okWhenParentDirNamedSrc = await runOxlintFixture(
      {
        "infra/alchemy.run.ts": [
          'import * as Alchemy from "alchemy";',
          "export const app = Alchemy;",
          "",
        ].join("\n"),
      },
      "src/example-repo",
    );
    expect(okWhenParentDirNamedSrc.exitCode).toBe(0);

    const badNestedSrcUnderSrcParent = await runOxlintFixture(
      {
        "apps/web/src/bad.ts": [
          'import * as Alchemy from "alchemy";',
          "export const app = Alchemy;",
          "",
        ].join("\n"),
      },
      "src/example-repo",
    );
    expect(badNestedSrcUnderSrcParent.exitCode).toBe(1);
    expect(badNestedSrcUnderSrcParent.output).toContain("no-cloud-sdk-in-src");
  });

  test("require-excess-property-error accepts local const options binding and catches decodeUnknownResult", async () => {
    const okConstBinding = await runOxlintFixture({
      "src/clean.ts": [
        'import { Schema } from "effect";',
        'const strict = { onExcessProperty: "error" } as const;',
        "const User = Schema.Struct({ id: Schema.String });",
        "export const decodeDirect = (raw: unknown) => Schema.decodeUnknownSync(User)(raw, strict);",
        "export const decodeResult = (raw: unknown) => Schema.decodeUnknownResult(User)(raw, strict);",
        "",
      ].join("\n"),
    });
    expect(okConstBinding.exitCode).toBe(0);

    const badResult = await runOxlintFixture({
      "src/bad.ts": [
        'import { Schema } from "effect";',
        "const User = Schema.Struct({ id: Schema.String });",
        "export const bad = (raw: unknown) => Schema.decodeUnknownResult(User)(raw);",
        "",
      ].join("\n"),
    });
    expect(badResult.exitCode).toBe(1);
    expect(badResult.output).toContain("require-excess-property-error");
  });

  test("no-raw-json-parse flags JSON.parse in src/** and Effect callbacks, allows JSON.stringify and non-src plain scripts", async () => {
    const badInSrc = await runOxlintFixture({
      "src/bad.ts": [
        "export const parse = (s: string) => JSON.parse(s);",
        "",
      ].join("\n"),
    });
    expect(badInSrc.exitCode).toBe(1);
    expect(badInSrc.output).toContain("no-raw-json-parse");
    expect(badInSrc.output).toContain(
      "Schema.decodeUnknownEffect(Schema.fromJsonString(...))",
    );

    const badInEffectOutsideSrc = await runOxlintFixture({
      "scripts/bad.ts": [
        'import { Effect } from "effect";',
        "export const load = (s: string) => Effect.gen(function* () { return JSON.parse(s); });",
        "export const syncLoad = (s: string) => Effect.sync(() => JSON.parse(s));",
        "export const fnLoad = Effect.fn('load')(function* (s: string) { return JSON.parse(s); });",
        "export const each = Effect.forEach(['1'], (s) => Effect.succeed(JSON.parse(s)));",
        "",
      ].join("\n"),
    });
    expect(badInEffectOutsideSrc.exitCode).toBe(1);
    expect(badInEffectOutsideSrc.output).toContain("scripts/bad.ts:5:");
    expect(badInEffectOutsideSrc.output).toContain("in an Effect callback");
    expect(badInEffectOutsideSrc.output).toContain("no-raw-json-parse");

    // Parent dir named `src/example-repo` must NOT false-positive on scripts/ outside repo src/.
    const okOutsideSrcUnderSrcParent = await runOxlintFixture(
      {
        "scripts/helper.ts": [
          "export const okParse = (s: string) => JSON.parse(s);",
          "export const okStringify = (v: unknown) => JSON.stringify(v);",
          "",
        ].join("\n"),
        "src/stringify-only.ts": [
          "export const encode = (v: unknown) => JSON.stringify(v);",
          "",
        ].join("\n"),
      },
      "src/example-repo",
    );
    expect(okOutsideSrcUnderSrcParent.exitCode).toBe(0);
  });

  test("no-raw-json-parse checks the folders that the option names", async () => {
    const parse = "export const parse = (s: string) => JSON.parse(s);\n";
    const files = {
      "scripts/a.ts": parse,
      "packages/b/scripts/c.ts": parse,
      "other/d.ts": parse,
      "src/e.ts": parse,
    };
    const lint = (folders: ReadonlyArray<string>) =>
      runOxlintFixture(files, undefined, {
        "anti-slop/no-raw-json-parse": ["error", { folders }],
      });
    const [named, everywhere, pattern] = await Promise.all([
      lint(["./scripts/"]),
      lint(["."]),
      lint(["scripts/**"]),
    ]);
    const found = (output: string) =>
      [...output.matchAll(/^(\S+\.ts):\d+/gmu)]
        .map((match) => String(match[1]))
        .toSorted((a, b) => a.localeCompare(b));
    expect(found(named.output)).toEqual([
      "packages/b/scripts/c.ts",
      "scripts/a.ts",
      "src/e.ts",
    ]);
    expect(named.output).toContain("in `./scripts/` because");
    expect(found(everywhere.output)).toHaveLength(4);
    expect(pattern.exitCode).not.toBe(0);
    expect(pattern.output).toContain(
      "Options validation failed for rule 'anti-slop/no-raw-json-parse'",
    );
  });

  test("no-throw-in-effect flags a throw in every callback that a call into Effect runs", async () => {
    const thrown = '{ throw new Error("x"); }';
    const refused = [
      `Effect.forEach(items, () => ${thrown})`,
      `Effect.catchTag("A", () => ${thrown})`,
      `Effect.match({ onFailure: () => ${thrown}, onSuccess() ${thrown} })`,
      `Effect.map(items, ok ? () => ${thrown} : f)`,
      `Stream.map(() => ${thrown})`,
      `Layer.effect(Tag)(Effect.promise(async () => ${thrown}))`,
      `Effect.try({ try: f, catch: () => ${thrown} })`,
    ];
    const allowed = [
      `Effect.try({ try: () => ${thrown}, catch: f })`,
      `Effect.succeed({ read: () => ${thrown} })`,
      `Layer.succeed(Tag)({ read() ${thrown} })`,
      `Effect.provideService(Tag, { read: () => ${thrown} })`,
      `Effect.map(items, (a) => ({ read: () => ${thrown} }))`,
      `Effect.forEach(items.map(() => ${thrown}), f)`,
      `Effect.map(items, () => { function g() ${thrown} return g; })`,
      `Option.map(() => ${thrown})`,
    ];
    const res = await runOxlintFixture({
      "lib/a.ts": [...refused, ...allowed].join(";\n"),
    });
    const lines = [...res.output.matchAll(/a\.ts:(\d+):.*no-throw-in-effect/gu)]
      .map((match) => Number(match[1]))
      .toSorted((a, b) => a - b);
    expect([...new Set(lines)], res.output).toEqual(
      refused.map((_, index) => index + 1),
    );
    // One line has two callbacks.
    expect(lines).toHaveLength(refused.length + 1);
    expect(res.output).toContain("inside `Effect.forEach` creates");
    expect(res.output).toContain("inside `Stream.map` creates");
  });

  test("no-throw-in-effect flags direct throw inside Effect bodies but allows Effect.try, Effect.tryPromise, and nested plain functions", async () => {
    const bad = await runOxlintFixture({
      "src/bad.ts": [
        'import { Effect } from "effect";',
        "export const inGen = Effect.gen(function* () {",
        '  throw new Error("defect");',
        "});",
        "export const inFn = Effect.fn('inFn')(function* () {",
        '  throw new Error("defect-fn");',
        "});",
        "export const inSync = Effect.sync(() => {",
        '  throw new Error("defect-sync");',
        "});",
        "",
      ].join("\n"),
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("no-throw-in-effect");
    expect(bad.output).toContain("Schema.TaggedError");

    const allowed = await runOxlintFixture({
      "src/clean.ts": [
        'import { Effect } from "effect";',
        "export const inTryDirect = Effect.try(() => {",
        '  throw new Error("caught");',
        "});",
        "export const inTryObj = Effect.try({",
        "  try: () => {",
        '    throw new Error("caught-obj");',
        "  },",
        "  catch: (e) => e,",
        "});",
        "export const inTryPromise = Effect.tryPromise({",
        "  try: async (signal) => {",
        "    if (signal.aborted) throw new Error('aborted');",
        "    return 'ok';",
        "  },",
        "  catch: (e) => e,",
        "});",
        "export const nestedHelper = Effect.gen(function* () {",
        "  const helper = () => {",
        '    throw new Error("plain-helper");',
        "  };",
        "  return yield* Effect.try({ try: () => helper(), catch: (e) => e });",
        "});",
        "",
      ].join("\n"),
    });
    expect(allowed.exitCode, allowed.output).toBe(0);
  });

  test("no-run-promise-in-effect-test flags Effect.runPromise/runSync inside Vitest test/it callbacks, allows bun:test, lifecycle hooks, and non-test scripts", async () => {
    const bad = await runOxlintFixture({
      "tests/sample.test.ts": [
        'import { Effect } from "effect";',
        'import { it, test } from "vitest";',
        'test("a", () => Effect.runPromise(Effect.succeed(1)));',
        'it("b", () => Effect.runSync(Effect.succeed(2)));',
        "",
      ].join("\n"),
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("no-run-promise-in-effect-test");
    expect(bad.output).toContain("it.effect");
    // @effect/vitest 4 has no `it.scoped`, because `it.effect` is scoped.
    expect(bad.output).not.toContain("it.scoped");

    const piped = await runOxlintFixture({
      "tests/piped.test.ts": [
        'import { Effect, pipe } from "effect";',
        'import { test } from "vitest";',
        'test("a", () => Effect.succeed(1).pipe(Effect.runPromise));',
        'test("b", () => pipe(Effect.succeed(1), Effect.runSync));',
        "",
      ].join("\n"),
    });
    expect(piped.exitCode).toBe(1);
    expect(piped.output).toContain("piped.test.ts:3:");
    expect(piped.output).toContain("piped.test.ts:4:");

    const allowed = await runOxlintFixture({
      "tests/hooks.test.ts": [
        'import { Effect } from "effect";',
        'import { afterAll, beforeAll, test } from "vite-plus/test";',
        "beforeAll(() => Effect.runPromise(Effect.void));",
        "afterAll(() => Effect.runSync(Effect.void));",
        "beforeAll(() => Effect.void.pipe(Effect.runPromise));",
        'test("passes the function on", () => use(Effect.runPromise));',
        "export const helper = () => Effect.runPromise(Effect.void);",
        "",
      ].join("\n"),
      "tests/native-bun.test.ts": [
        'import { test } from "bun:test";',
        'import { Effect } from "effect";',
        'test("native bun:test is excluded", () => Effect.runPromise(Effect.void));',
        "",
      ].join("\n"),
      "scripts/main.ts": [
        'import { Effect } from "effect";',
        "export const run = () => Effect.runPromise(Effect.void);",
        "",
      ].join("\n"),
    });
    expect(allowed.exitCode, allowed.output).toBe(0);
  });
});
