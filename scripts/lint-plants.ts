/**
 * One faulty file for every rule that the Oxlint presets turn on by name. A
 * repository leaves these rules to effect-config, so each has to report its own
 * file. `verify-faults.ts` fails when a rule has no plant here.
 */

interface LintPlant {
  readonly code: string;
  /** The folder of the file, when the rule depends on it. */
  readonly folder?: "src" | "tests";
}

const effect = 'import { Effect } from "effect";\n';
const inGen = (line: string) =>
  `${effect}export const program = Effect.gen(function* () {\n  yield* Effect.void;\n  ${line}\n});\n`;

export const LINT_PLANTS: Readonly<Record<string, LintPlant>> = {
  eqeqeq: { code: "export const f = (a: string, b: string) => a == b;\n" },
  "import/no-self-import": {
    code: 'import * as self from "./import-no-self-import.ts";\nexport const f = () => self;\n',
  },
  "import/consistent-type-specifier-style": {
    code: 'import { type Effect } from "effect";\nexport type E = Effect.Effect<void>;\n',
  },
  "no-eval": { code: 'export const f = () => {\n  eval("1");\n};\n' },
  "no-promise-executor-return": {
    code: "export const f = () => new Promise((resolve) => setTimeout(resolve, 1));\n",
  },
  "oxc/no-accumulating-spread": {
    code: "export const f = (xs: ReadonlyArray<string>) =>\n  xs.reduce<ReadonlyArray<string>>((all, x) => [...all, x], []);\n",
  },
  "typescript/consistent-type-imports": {
    code: 'import { Effect } from "effect";\nexport type E = Effect.Effect<void>;\n',
  },
  "typescript/no-confusing-non-null-assertion": {
    code: "export const f = (a: string | undefined, b: string) => a! == b;\n",
  },
  "typescript/no-explicit-any": { code: "export type A = any;\n" },
  "typescript/no-floating-promises": {
    code: "export const f = (load: () => Promise<void>) => {\n  load();\n};\n",
  },
  "typescript/no-misused-promises": {
    code: "export const f = (load: () => Promise<boolean>) => (load() ? 1 : 2);\n",
  },
  "typescript/no-non-null-assertion": {
    code: "export const f = (a: string | undefined) => a!;\n",
  },
  "typescript/no-unnecessary-type-assertion": {
    code: "export const f = (a: string) => a as string;\n",
  },
  "typescript/no-unsafe-argument": {
    code: "declare const a: any;\ndeclare const g: (x: string) => void;\nexport const f = () => g(a);\n",
  },
  "typescript/no-unsafe-assignment": {
    code: "declare const a: any;\nexport const f = () => {\n  const b = a;\n  return String(b);\n};\n",
  },
  "typescript/no-unsafe-call": {
    code: "declare const a: any;\nexport const f = () => {\n  a();\n};\n",
  },
  "typescript/no-unsafe-member-access": {
    code: "declare const a: any;\nexport const f = () => String(a.b);\n",
  },
  "typescript/no-unsafe-return": {
    code: "declare const a: any;\nexport const f = (): string => a;\n",
  },
  "typescript/no-unsafe-type-assertion": {
    code: "export const f = (a: unknown) => a as string;\n",
  },
  "typescript/only-throw-error": {
    code: 'export const f = () => {\n  throw "a";\n};\n',
  },
  "typescript/switch-exhaustiveness-check": {
    code: 'export const f = (a: "x" | "y") => {\n  switch (a) {\n    case "x":\n      return 1;\n  }\n  return 2;\n};\n',
  },
  "typescript/unbound-method": {
    code: "class A {\n  n = 1;\n  m() {\n    return this.n;\n  }\n}\nexport const f = new A().m;\n",
  },
  "typescript/use-unknown-in-catch-callback-variable": {
    code: "export const f = (load: Promise<void>) =>\n  load.catch((error) => String(error));\n",
  },
  "unicorn/prefer-set-has": {
    code: 'const names = ["a", "b", "c"];\nexport const f = (xs: ReadonlyArray<string>) => {\n  for (const x of xs) if (names.includes(x)) return x;\n  return names.includes("d") ? "d" : undefined;\n};\n',
  },
  "effecttsgo/any-unknown-in-error-context": {
    code: `${effect}export const f = (a: unknown) => Effect.fail(a);\n`,
  },
  "effecttsgo/unsafe-effect-type-assertion": {
    code: `${effect}declare const e: Effect.Effect<number, string>;\nexport const f = e as Effect.Effect<number>;\n`,
  },
  "effecttsgo/effect-try-without-catch": {
    code: `${effect}export const f = Effect.try(() => 1);\n`,
  },
  "effecttsgo/process-env-in-effect": {
    code: inGen("return process.env.A;"),
  },
  "effecttsgo/global-console-in-effect": { code: inGen('console.log("a");') },
  "effecttsgo/global-date-in-effect": { code: inGen("return Date.now();") },
  "effecttsgo/global-timers-in-effect": {
    code: inGen("setTimeout(() => undefined, 1);"),
  },
  "effecttsgo/promise-all-in-effect": {
    code: `${effect}declare const ids: ReadonlyArray<string>;\ndeclare const load: (id: string) => Promise<string>;\nexport const f = Effect.promise(() => Promise.all(ids.map((id) => load(id))));\n`,
  },
  "effecttsgo/promise-race-in-effect": {
    code: `${effect}declare const ids: ReadonlyArray<string>;\ndeclare const load: (id: string) => Promise<string>;\nexport const f = Effect.promise(() => Promise.race(ids.map((id) => load(id))));\n`,
  },
  "effecttsgo/new-promise": {
    code: "export const f = () =>\n  new Promise<void>((resolve) => {\n    resolve();\n  });\n",
  },
  "effecttsgo/extends-native-error": {
    code: "export class A extends Error {}\n",
  },
  "effecttsgo/service-not-as-class": {
    code: 'import { Context } from "effect";\nexport const A = Context.Service<{ readonly n: number }>("A");\n',
  },
  "effecttsgo/global-random-in-effect": {
    code: inGen("return Math.random();"),
  },
  "effecttsgo/nested-effect-gen-yield": {
    code: inGen(
      "return yield* Effect.gen(function* () {\n    return yield* Effect.succeed(1);\n  });",
    ),
  },
  "effecttsgo/global-fetch-in-effect": {
    code: `${effect}export const f = Effect.promise(() => fetch("https://example.com"));\n`,
  },
  "effecttsgo/prefer-schema-type-property": {
    code: 'import { Schema } from "effect";\nconst A = Schema.Struct({ a: Schema.String });\nexport type A = Schema.Schema.Type<typeof A>;\n',
  },
  "effecttsgo/missing-concurrency-option": {
    code: `${effect}export const f = Effect.all([Effect.succeed(1), Effect.succeed(2)]);\n`,
  },
  "effecttsgo/crypto-random-uuid-in-effect": {
    code: inGen("return crypto.randomUUID();"),
  },
  "effecttsgo/deterministic-keys": {
    code: 'import { Context } from "effect";\nexport class A extends Context.Service<A, { readonly n: number }>()("Other") {}\n',
  },
  "effecttsgo/sql-tagged-row-type-to-sql-schema": {
    code: `${effect}import { SqlClient } from "effect/sql";\nexport const program = Effect.gen(function* () {\n  const sql = yield* SqlClient.SqlClient;\n  return yield* sql<{ readonly id: string }>\`SELECT id FROM a\`;\n});\n`,
  },
  "anti-slop/no-chained-type-assertions": {
    code: "export const f = (a: string) => a as unknown as number;\n",
  },
  "anti-slop/no-cloud-sdk-in-src": {
    code: 'import type { S3Client } from "@aws-sdk/client-s3";\nexport type A = S3Client;\n',
  },
  "anti-slop/require-disable-comment-reason": {
    code: "// oxlint-disable-next-line eqeqeq\nexport const f = (a: string, b: string) => a == b;\n",
  },
  "anti-slop/require-safety-comment-for-type-assertion": {
    code: "export const f = (a: unknown) => a as string;\n",
  },
  "anti-slop/no-manual-tag-comparison": {
    code: 'export const f = (a: { readonly _tag: string }) => a._tag === "A";\n',
  },
  "anti-slop/no-manual-tagged-construction": {
    code: 'export const f = () => ({ _tag: "A", n: 1 });\n',
  },
  "anti-slop/prefer-effect-match": {
    code: 'export const f = (a: string) => (a === "x" ? 1 : a === "y" ? 2 : 3);\n',
  },
  "anti-slop/require-excess-property-error": {
    code: 'import { Schema } from "effect";\nconst A = Schema.Struct({ a: Schema.String });\nexport const f = (raw: unknown) => Schema.decodeUnknownSync(A)(raw);\n',
  },
  "anti-slop/require-try-promise-abort-signal": {
    code: `${effect}export const f = (load: () => Promise<string>) =>\n  Effect.tryPromise({ try: () => load(), catch: () => "failed" });\n`,
  },
  "effecttsgo/process-env": {
    code: "export const f = () => process.env.A;\n",
  },
  "effecttsgo/global-console": {
    code: 'export const f = () => {\n  console.log("a");\n};\n',
  },
  "effecttsgo/strict-effect-provide": {
    code: 'import { Context, Effect, Layer } from "effect";\nclass A extends Context.Service<A, { readonly n: number }>()("A") {}\nexport const f = Effect.void.pipe(Effect.provide(Layer.succeed(A, { n: 1 })));\n',
  },
  "anti-slop/no-raw-json-parse": {
    code: "export const f = (text: string): unknown => JSON.parse(text);\n",
  },
  "anti-slop/no-throw-in-effect": {
    code: inGen('if (Math.PI > 3) throw new Error("a");'),
  },
  "anti-slop/no-run-promise-in-effect-test": {
    folder: "tests",
    code: `${effect}import { test } from "vite-plus/test";\ntest("a", () => Effect.runPromise(Effect.succeed(1)));\n`,
  },
  "effecttsgo/prefer-schema-tagged-error": {
    code: 'import { Data } from "effect";\nexport class A extends Data.TaggedError("A")<{ readonly n: number }> {}\n',
  },
};
