import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const ANTI_SLOP_INDEX = path.join(ROOT, "oxlint", "anti-slop", "index.ts");
const OXLINT_BIN = path.join(ROOT, "node_modules", ".bin", "oxlint");

interface LintOutcome {
  readonly exitCode: number;
  readonly output: string;
}

async function runOxlintFixture(
  files: Readonly<Record<string, string>>,
  parentSubdir?: string,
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

    const proc = Bun.spawn([OXLINT_BIN, ...targets], {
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
  test("clean fixture exercising all four rules passes with zero diagnostics", async () => {
    const res = await runOxlintFixture({
      "src/clean.ts": [
        'import { Effect, Schema } from "effect";',
        "",
        "const User = Schema.Struct({ id: Schema.String });",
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
      ].join("\n"),
      "infra/deploy.ts": [
        "// Outside src/, cloud/infra SDK specifiers are allowed.",
        'export const providerName = "alchemy";',
        "",
      ].join("\n"),
    });

    expect(res.exitCode).toBe(0);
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

  test("require-try-promise-abort-signal accepts every way of piping into Effect.uninterruptible", async () => {
    const piped = await runOxlintFixture({
      "src/clean.ts": [
        'import { Effect, pipe } from "effect";',
        "declare const save: () => Promise<void>;",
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

  test("require-try-promise-abort-signal still reports work piped into anything else", async () => {
    const res = await runOxlintFixture({
      "src/bad.ts": [
        'import { Effect, pipe } from "effect";',
        "declare const save: () => Promise<void>;",
        "declare const other: { readonly pipe: (...steps: ReadonlyArray<unknown>) => void };",
        "export const timed = Effect.tryPromise(() => save()).pipe(Effect.timeout(1000));",
        "export const called = pipe(Effect.tryPromise(() => save()), Effect.interruptible);",
        "export const argument = other.pipe(Effect.tryPromise(() => save()), Effect.uninterruptible);",
        "",
      ].join("\n"),
    });
    expect(res.exitCode).toBe(1);
    expect(
      res.output.split("anti-slop(require-try-promise-abort-signal)").length -
        1,
    ).toBe(3);
  });

  test("require-excess-property-error catches Schema.decode* calls omitting onExcessProperty", async () => {
    const res = await runOxlintFixture({
      "src/bad.ts": [
        'import { Schema } from "effect";',
        "const User = Schema.Struct({ id: Schema.String });",
        "export const bad = (raw: unknown) => Schema.decodeUnknownSync(User)(raw);",
        "",
      ].join("\n"),
    });
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain("require-excess-property-error");
  });

  test("no-cloud-sdk-in-src catches cloud vendor and alchemy imports inside src/ but allows them in infra/", async () => {
    const bad = await runOxlintFixture({
      "src/bad.ts": [
        'import type { S3Client } from "@aws-sdk/client-s3";',
        "export type Client = S3Client;",
        "",
      ].join("\n"),
    });
    expect(bad.exitCode).toBe(1);
    expect(bad.output).toContain("no-cloud-sdk-in-src");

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

  test("require-disable-comment-reason catches bare oxlint-disable comments without `-- reason`", async () => {
    const res = await runOxlintFixture({
      "src/bad.ts": [
        "// oxlint-disable-next-line eqeqeq",
        "export const x = 1;",
        "",
      ].join("\n"),
    });
    expect(res.exitCode).toBe(1);
    expect(res.output).toContain("require-disable-comment-reason");
  });
});
