import { describe, expect, it, test } from "@effect/vitest";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import {
  formatBoundaryAuditReport,
  inspectBoundaryRepositories,
} from "../src/boundaries.ts";
import { DoctorFileSystem } from "../src/fs.ts";
import { makeMemoryFs } from "./memory-fs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

describe("effect-config boundaries audit", () => {
  it.effect(
    "clean repository extending strict-boundaries passes with zero findings and ignores comments/strings/Effect.try",
    () =>
      Effect.gen(function* () {
        const report = yield* inspectBoundaryRepositories(["/clean"], {
          strict: true,
        });
        expect(report.exitCode).toBe(0);
        expect(report.totalFindings).toBe(0);
        expect(report.repos[0]?.counts).toEqual({
          "raw-json-parse": 0,
          "raw-throw-native-error": 0,
          "manual-effect-run-in-test": 0,
          "data-tagged-error": 0,
          "strict-boundaries-preset": 0,
        });
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/clean/package.json": JSON.stringify({ name: "clean-repo" }),
            "/clean/.oxlintrc.json": JSON.stringify({
              extends: [
                "./node_modules/effect-config/oxlint/strict-boundaries.json",
              ],
            }),
            "/clean/src/app.ts": [
              'import { Effect, Schema } from "effect";',
              "// JSON.parse(raw) inside a comment must be ignored",
              'const doc = "throw new Error() and Data.TaggedError()";',
              "export const encode = (v: unknown) => JSON.stringify(v);",
              "export const safeTry = Effect.try({",
              "  try: () => {",
              '    throw new Error("caught into typed error");',
              "  },",
              "  catch: (e) => e,",
              "});",
              "export const syncHelper = () => {",
              '  throw new Error("outside Effect");',
              "};",
              "export { doc };",
              "",
            ].join("\n"),
            "/clean/tests/app.test.ts": [
              'import { Effect } from "effect";',
              'import { beforeAll } from "vitest";',
              "beforeAll(() => Effect.runPromise(Effect.void));",
              "",
            ].join("\n"),
            "/clean/tests/native-bun.test.ts": [
              'import { test } from "bun:test";',
              'import { Effect } from "effect";',
              'test("bun:test excluded", () => Effect.runPromise(Effect.void));',
              "",
            ].join("\n"),
          }),
        ),
      ),
  );

  it.effect(
    "reports exact counts and file:line sites for all five boundary hygiene categories",
    () =>
      Effect.gen(function* () {
        const report = yield* inspectBoundaryRepositories(["/dirty"], {
          strict: true,
        });
        expect(report.exitCode).toBe(1);
        expect(report.totalFindings).toBe(5);
        const repo = report.repos[0];
        expect(repo?.counts).toEqual({
          "raw-json-parse": 1,
          "raw-throw-native-error": 1,
          "manual-effect-run-in-test": 1,
          "data-tagged-error": 1,
          "strict-boundaries-preset": 1,
        });
        expect(repo?.sites.map((s) => `${s.category}@${s.location}`)).toEqual([
          "data-tagged-error@src/errors.ts:2",
          "manual-effect-run-in-test@tests/app.test.ts:4",
          "raw-json-parse@src/app.ts:2",
          "raw-throw-native-error@src/app.ts:5",
          "strict-boundaries-preset@.oxlintrc.json:1",
        ]);
        const formatted = formatBoundaryAuditReport(report);
        expect(formatted).toContain("src/app.ts:2");
        expect(formatted).toContain("tests/app.test.ts:4");
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/dirty/package.json": JSON.stringify({ name: "dirty-repo" }),
            "/dirty/.oxlintrc.json": JSON.stringify({
              extends: ["./node_modules/effect-config/oxlint/base.json"],
            }),
            "/dirty/src/errors.ts": [
              'import { Data } from "effect";',
              'export class LegacyErr extends Data.TaggedError("LegacyErr")<{}> {}',
              "",
            ].join("\n"),
            "/dirty/src/app.ts": [
              'import { Effect } from "effect";',
              "export const parse = (s: string) => JSON.parse(s);",
              "export const prog = Effect.gen(function* () {",
              "  const ok = 1;",
              '  throw new Error("boom");',
              "  return ok;",
              "});",
              "",
            ].join("\n"),
            "/dirty/tests/app.test.ts": [
              'import { Effect } from "effect";',
              'import { test } from "vitest";',
              'test("runs manually", () => {',
              "  return Effect.runPromise(Effect.void);",
              "});",
              "",
            ].join("\n"),
          }),
        ),
      ),
  );

  test("CLI supports boundaries --json and --strict end-to-end", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "ec-boundaries-cli-"));
    try {
      await fs.mkdir(path.join(tmp, "src"), { recursive: true });
      await fs.writeFile(
        path.join(tmp, "package.json"),
        JSON.stringify({ name: "cli-fixture" }),
      );
      await fs.writeFile(
        path.join(tmp, ".oxlintrc.json"),
        JSON.stringify({ extends: ["./oxlint/base.json"] }),
      );
      await fs.writeFile(
        path.join(tmp, "src", "index.ts"),
        "export const p = (s: string) => JSON.parse(s);\n",
      );

      const nonStrict = spawnSync(
        process.execPath,
        [path.join(ROOT, "src", "bin.ts"), "boundaries", "--json", tmp],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(nonStrict.status).toBe(0);
      expect(nonStrict.stdout).toContain('"raw-json-parse": 1');

      const strict = spawnSync(
        process.execPath,
        [path.join(ROOT, "src", "bin.ts"), "boundaries", "--strict", tmp],
        { cwd: ROOT, encoding: "utf8" },
      );
      expect(strict.status).toBe(1);
      expect(strict.stdout).toContain("[raw-json-parse]");
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it.effect(
    "classifies throws accurately with typed function signatures, nested helpers, shorthand try(), and catch blocks",
    () =>
      Effect.gen(function* () {
        const report = yield* inspectBoundaryRepositories(["/typed"], {
          strict: true,
        });
        const repo = report.repos[0];
        expect(repo?.filesScanned).toBe(1);
        expect(repo?.counts["raw-throw-native-error"]).toBe(3);
        expect(repo?.sites.map((s) => `${s.category}@${s.location}`)).toEqual([
          "raw-throw-native-error@src/typed.ts:3",
          "raw-throw-native-error@src/typed.ts:6",
          "raw-throw-native-error@src/typed.ts:17",
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/typed/package.json": JSON.stringify({ name: "typed-repo" }),
            "/typed/.oxlintrc.json": JSON.stringify({
              extends: [
                "./node_modules/effect-config/oxlint/strict-boundaries.json",
              ],
            }),
            "/typed/oxlint/anti-slop/skipped.ts":
              'export const ignored = () => JSON.parse("{}");\n',
            "/typed/src/typed.ts": [
              'import { Effect } from "effect";',
              'export const a = Effect.fn("a")(function* (opts: { readonly id: string }) {',
              "  throw new Error(opts.id);",
              "});",
              "export const b = Effect.gen(function* (): Effect.Effect<{ ok: boolean }> {",
              '  throw new Error("return type object");',
              "});",
              "export const c = Effect.gen(function* () {",
              "  function helper(x: { a: number }) {",
              "    throw new Error(String(x.a));",
              "  }",
              "  return yield* Effect.try({",
              "    try() {",
              "      return helper({ a: 1 });",
              "    },",
              "    catch: (e) => {",
              "      throw new Error(String(e));",
              "    },",
              "  });",
              "});",
              "",
            ].join("\n"),
          }),
        ),
      ),
  );

  it.effect(
    "leaves out nested checkouts but still scans a checkout whose own root holds .git",
    () =>
      Effect.gen(function* () {
        const report = yield* inspectBoundaryRepositories(["/main"], {
          strict: false,
        });
        const repo = report.repos[0];
        expect(repo?.filesScanned).toBe(1);
        expect(repo?.sites.map((s) => `${s.category}@${s.location}`)).toEqual([
          "raw-json-parse@src/app.ts:1",
        ]);
      }).pipe(
        Effect.provideService(
          DoctorFileSystem,
          makeMemoryFs({
            "/main/.git": "gitdir: /elsewhere/.git/worktrees/main\n",
            "/main/package.json": JSON.stringify({ name: "main-repo" }),
            "/main/.oxlintrc.json": JSON.stringify({
              extends: [
                "./node_modules/effect-config/oxlint/strict-boundaries.json",
              ],
            }),
            "/main/src/app.ts":
              "export const p = (s: string) => JSON.parse(s);\n",
            "/main/.worktrees/issue-1/.git":
              "gitdir: /main/.git/worktrees/issue-1\n",
            "/main/.worktrees/issue-1/src/app.ts":
              "export const p = (s: string) => JSON.parse(s);\n",
            "/main/tasks/review/.git/HEAD": "ref: refs/heads/main\n",
            "/main/tasks/review/src/app.ts":
              "export const p = (s: string) => JSON.parse(s);\n",
          }),
        ),
      ),
  );

  const scan = (file: string, source: string) =>
    inspectBoundaryRepositories(["/repo"]).pipe(
      Effect.map((report) =>
        (report.repos[0]?.sites ?? [])
          .filter((site) => site.category !== "strict-boundaries-preset")
          .map((site) => `${site.category}@${site.location}`),
      ),
      Effect.provideService(
        DoctorFileSystem,
        makeMemoryFs({ "/repo/package.json": "{}", [`/repo/${file}`]: source }),
      ),
    );

  it.effect.each<[string, string]>([
    ["a backtick in a nested tag", "const a = <p>{b && <i>it`s</i>}</p>;"],
    ["a tag over two lines", "const a = <p>\n  ` {b}\n</p>;"],
    ["a template over two lines", "const a = `\n${b}\n`;"],
    ["a line for the shell", "#!/bin/sh -c `x"],
    ["a regular expression after three dots", "const a = [.../[`]/.exec(s)];"],
    ["a slash in square brackets", "const a = /[/`]/;"],
  ])("finds code below %s", ([_name, code]) =>
    Effect.gen(function* () {
      const line = code.split("\n").length + 1;
      expect(
        yield* scan("src/a.tsx", `${code}\nconst z = JSON.parse(raw);\n`),
      ).toEqual([`raw-json-parse@src/a.tsx:${String(line)}`]);
    }),
  );

  it.effect.each<[string, string]>([
    ["in a value of a tag", "const a = <p>{JSON.parse(raw)}</p>;"],
    ["in a template", "const a = `${JSON.parse(raw)}`;"],
    ["after three dots", "const a = { ...JSON.parse(raw) };"],
    [
      "after a type that looks like a tag",
      "const a = function* <T>(b: T) { JSON.parse(raw); };",
    ],
  ])("finds code %s", ([_name, code]) =>
    Effect.gen(function* () {
      expect(yield* scan("src/a.tsx", code)).toEqual([
        "raw-json-parse@src/a.tsx:1",
      ]);
    }),
  );

  it.effect.each<[string, string]>([
    ["text in a tag", "const a = <p>Call JSON.parse(raw) here</p>;"],
    ["a member called JSON", "a.JSON.parse(raw);"],
  ])("takes %s for no finding", ([_name, code]) =>
    Effect.gen(function* () {
      expect(yield* scan("src/a.tsx", code)).toEqual([]);
    }),
  );

  it.effect.each<[string, string, string]>([
    [
      "with a template as its name",
      'Effect.fn(`n.${b}`)(function* () { throw new Error("x"); });',
      "raw-throw-native-error",
    ],
    [
      "after three dots",
      "const a = [...Effect.map(b, () => JSON.parse(raw))];",
      "raw-json-parse",
    ],
  ])("knows an Effect %s", ([_name, code, category]) =>
    Effect.gen(function* () {
      expect(yield* scan("lib/a.ts", code)).toEqual([`${category}@lib/a.ts:1`]);
    }),
  );

  it.effect(
    "keeps the function that a throw belongs to around templates and tags",
    () =>
      Effect.gen(function* () {
        const source = [
          "export const a = Effect.gen(function* () {",
          "  const b = `${c} ${d(e)}`;",
          "  const f = <p on={() => { g(); }}>{h} text</p>;",
          '  throw new Error("in the Effect");',
          "});",
          "export const i = Effect.gen(function* () {",
          "  function j(k = `${l}`): { m: `n${string}` } {",
          '    throw new Error("in a plain function");',
          "  }",
          "});",
        ].join("\n");
        expect(yield* scan("src/a.tsx", source)).toEqual([
          "raw-throw-native-error@src/a.tsx:4",
        ]);
      }),
  );

  const thrown = 'throw new Error("x");';
  const inGen = (code: string) => `Effect.gen(function* () { ${code} });`;

  it.effect.each<[string, string]>([
    ["a short method", `return { plain() { ${thrown} } };`],
    ["a method after a value", `return { a: 1, plain() { ${thrown} } };`],
    ["a method with a type", `return { a<T>(b: T): { c: T } { ${thrown} } };`],
    ["an async generator", `return { async *a() { ${thrown} } };`],
    ["a getter", `return { get a() { ${thrown} } };`],
    ["a method with a text as its name", `return { "a-b"() { ${thrown} } };`],
    ["a calculated name", `return { [Symbol.iterator]() { ${thrown} } };`],
    ["a class", `class A { b = 1; constructor() { ${thrown} } }`],
    ["a private method", `class A { static #b(): void { ${thrown} } }`],
    ["a method after a method", `return { a() {}, b() { ${thrown} } };`],
  ])("takes a throw in %s for one in a plain function", ([_name, code]) =>
    Effect.gen(function* () {
      expect(yield* scan("src/a.ts", inGen(code))).toEqual([]);
    }),
  );

  it.effect.each<[string, string]>([
    ["if", `if (a) { ${thrown} }`],
    ["for", `for (const a of b) { ${thrown} }`],
    ["for await", `for await (const a of b) { ${thrown} }`],
    ["while", `while (a) { ${thrown} }`],
    ["with", `with (a) { ${thrown} }`],
    ["switch", `switch (a) { case b(c): { ${thrown} } }`],
    ["catch", `try { a(); } catch (b) { ${thrown} }`],
    ["a choice", `const a = b ? c(d) : e\n if (f) { ${thrown} }`],
    [
      "a choice between two Effects",
      `b ? yield* c(d) : yield* e(f)\n if (g) { ${thrown} }`,
    ],
    ["a type", `type A = { b(): string }\n if (c) { ${thrown} }`],
    ["a short method", `const a = { b() { c(); } }; ${thrown}`],
    ["a call of a method", `a.b()\n { ${thrown} }`],
    ["a value in brackets", `a = (b)\n { ${thrown} }`],
    ["a class made by a call", `class A extends b(c) { static { ${thrown} } }`],
    ["a method without a body", `class A { b(): C; static { ${thrown} } }`],
  ])("finds a throw in an Effect in or after %s", ([_name, code]) =>
    Effect.gen(function* () {
      const source = inGen(code);
      const line = source.slice(0, source.indexOf("throw")).split("\n").length;
      expect(yield* scan("src/a.ts", source)).toEqual([
        `raw-throw-native-error@src/a.ts:${String(line)}`,
      ]);
    }),
  );

  it.effect.each<[string, string]>([
    ["another function", `Effect.forEach(a, () => { ${thrown} });`],
    ["another module", `Stream.map(a, () => { ${thrown} });`],
    ["types", `Effect.map<A, B>(a, () => { ${thrown} });`],
    ["an object", `Effect.match({ onFailure: () => { ${thrown} } });`],
    ["a method", `Effect.match({ onFailure() { ${thrown} } });`],
    ["a method called catch", `Effect.try({ catch() { ${thrown} } });`],
    ["an argument after an arrow", `Effect.a(() => b, () => { ${thrown} });`],
    ["a value in brackets", `Effect.map(a, (b ?? (() => { ${thrown} })));`],
  ])("finds a throw in a callback of an Effect with %s", ([_name, code]) =>
    Effect.gen(function* () {
      expect(yield* scan("src/a.ts", code)).toEqual([
        "raw-throw-native-error@src/a.ts:1",
      ]);
    }),
  );

  it.effect.each<[string, string]>([
    ["is kept", `Effect.succeed({ a: () => { ${thrown} } });`],
    ["is kept in a layer", `Layer.succeed(A)({ a() { ${thrown} } });`],
    ["another call gets", `Effect.forEach(a.map(() => { ${thrown} }), b);`],
    ["a plain call gets", `Effect.map(a(() => { ${thrown} }), b);`],
    ["a call after brackets gets", `Effect.map(a[b](() => { ${thrown} }), c);`],
    ["a call of a result gets", `Effect.map(a()(() => { ${thrown} }), b);`],
    ["a call after a module gets", `[Effect, map(() => { ${thrown} })];`],
    ["a member with that name gets", `a.Effect.map(() => { ${thrown} });`],
    ["a template gets", `Effect.map(a\`${"${"}() => { ${thrown} }}\`, b);`],
    [
      "a layer in it keeps",
      `Effect.provide(Layer.succeed(A, { a() { ${thrown} } }));`,
    ],
    ["is in a list", `Effect.forEach([() => { ${thrown} }], b);`],
    ["a function returns", `Effect.map(a, () => ({ b() { ${thrown} } }));`],
    [
      "a function returns after types",
      `Effect.map(a, () => b<C, D>({ e() { ${thrown} } }));`,
    ],
    ["an unknown module runs", `Option.map(a, () => { ${thrown} });`],
  ])("takes a throw in a function that %s for no finding", ([_name, code]) =>
    Effect.gen(function* () {
      expect(yield* scan("src/a.ts", code)).toEqual([]);
    }),
  );

  it.effect.each<[string, string, number]>([
    ["in an arrow function", "Effect.sync(() => JSON.parse(a));", 1],
    ["after a list", "Effect.sync(() => [a, JSON.parse(b)]);", 1],
    ["after types", "Effect.sync(() => new Map<A, B>(JSON.parse(b)));", 1],
    ["in an object", "Effect.match({ a: () => JSON.parse(b) });", 1],
    ["in Effect.try", "Effect.try(() => JSON.parse(a));", 1],
    ["as an argument", "Effect.forEach(JSON.parse(a), b);", 0],
    ["after a function", "Effect.map(() => b, JSON.parse(a));", 0],
  ])("knows JSON.parse %s outside src/", ([_name, code, count]) =>
    Effect.gen(function* () {
      expect(yield* scan("lib/a.ts", code)).toHaveLength(count);
    }),
  );

  it.effect("finds a manual run at the end of a pipe in a test", () =>
    Effect.gen(function* () {
      const source = [
        'import { beforeAll, it } from "vitest";',
        'it("a", () => Effect.void.pipe(Effect.runPromise));',
        'it("b", () => pipe(Effect.void, Effect.runSync));',
        "beforeAll(() => Effect.void.pipe(Effect.runPromise));",
        'it("c", () => use(Effect.runPromise));',
        'it("d", () => pipe(a, [Effect.runPromise]));',
        'it.each<[A, B]>([])("e", () => Effect.runPromise(b));',
      ].join("\n");
      expect(yield* scan("tests/a.test.ts", source)).toEqual([
        "manual-effect-run-in-test@tests/a.test.ts:2",
        "manual-effect-run-in-test@tests/a.test.ts:3",
        "manual-effect-run-in-test@tests/a.test.ts:7",
      ]);
    }),
  );

  it.effect("finds a manual run in a test with a table", () =>
    Effect.gen(function* () {
      const source = [
        'import { it } from "vitest";',
        "it.each`a\n${1}\n${2}`('runs', () => Effect.runPromise(b));",
      ].join("\n");
      expect(yield* scan("tests/a.test.ts", source)).toEqual([
        "manual-effect-run-in-test@tests/a.test.ts:4",
      ]);
    }),
  );
});
