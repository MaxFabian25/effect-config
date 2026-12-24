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
import { DoctorFileSystem, DoctorFsError } from "../src/fs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

function makeMemoryFs(files: Readonly<Record<string, string>>) {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(files)) {
    normalized.set(path.resolve(key), value);
  }

  return DoctorFileSystem.of({
    exists: (filePath) => {
      const resolved = path.resolve(filePath);
      if (normalized.has(resolved)) return Effect.succeed(true);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      for (const key of normalized.keys()) {
        if (key.startsWith(prefix)) return Effect.succeed(true);
      }
      return Effect.succeed(false);
    },
    readText: (filePath) => {
      const content = normalized.get(path.resolve(filePath));
      return content !== undefined
        ? Effect.succeed(content)
        : Effect.fail(new DoctorFsError({ path: filePath, message: "ENOENT" }));
    },
    listDir: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const names = new Set<string>();
      for (const key of normalized.keys()) {
        if (!key.startsWith(prefix)) continue;
        const first = key.slice(prefix.length).split(path.sep)[0];
        if (first !== undefined && first.length > 0) names.add(first);
      }
      return Effect.succeed([...names].sort());
    },
    readDirEntries: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const entries = new Map<string, boolean>();
      for (const key of normalized.keys()) {
        if (!key.startsWith(prefix)) continue;
        const segments = key.slice(prefix.length).split(path.sep);
        const first = segments[0];
        if (first === undefined || first.length === 0) continue;
        const isDir = segments.length > 1;
        entries.set(first, (entries.get(first) ?? false) || isDir);
      }
      return Effect.succeed(
        [...entries.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, isDirectory]) => ({
            name,
            isDirectory,
            isSymbolicLink: false,
          })),
      );
    },
    gitFiles: () => Effect.undefined,
    resolve: (...segments) => path.resolve(...segments),
  });
}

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
    ["a backtick in a tag", "const a = <p>the ` key</p>;"],
    ["the start of a comment in a tag", "const a = <p>src/*.ts files</p>;"],
    ["a backtick in a nested tag", "const a = <p>{b && <i>it`s</i>}</p>;"],
    ["a regular expression after if", "if (a.b(c)) /`/.test(d);"],
    ["an apostrophe in a tag", "const a = <p>don't</p>;"],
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
