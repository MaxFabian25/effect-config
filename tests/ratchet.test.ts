import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { changes, RATCHET_FILE, totals } from "../src/ratchet.ts";
import { Sandbox } from "./sandbox.ts";

// Each run starts the type-aware linter, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const MODULES = path.resolve(import.meta.dirname, "../node_modules");
const TSCONFIG = JSON.stringify({
  compilerOptions: {
    allowImportingTsExtensions: true,
    lib: ["ESNext"],
    module: "Preserve",
    noEmit: true,
    strict: true,
    target: "ESNext",
    types: ["bun"],
  },
  include: ["src", "tests"],
});

/** One line for each kind of code that the ratchet counts, by the rule that reports it. */
const OLD_STYLE = {
  "async-function": "export async function a() { return 1; }",
  "crypto-random-uuid": "export const a = () => crypto.randomUUID();",
  "global-console": 'export const a = () => { console.log("a"); };',
  "global-date": "export const a = () => Date.now();",
  "global-fetch": 'export const a = () => fetch("https://example.com");',
  "global-json":
    "export const a = (text: string): unknown => JSON.parse(text);",
  "global-random": "export const a = () => Math.random();",
  "global-timers": "export const a = () => setTimeout(() => undefined, 1);",
  "new-promise":
    "export const a = () => new Promise<void>((resolve) => { resolve(); });",
  "node-builtin-import":
    'import { readFileSync } from "node:fs";\nexport const a = () => readFileSync("a");',
  "process-env": 'export const a = () => process.env["HOME"];',
  "schema-sync":
    'import { Schema } from "effect";\nexport const a = Schema.decodeUnknownSync(Schema.String);',
  "no-bun-io-outside-effect": 'export const a = () => Bun.spawnSync(["ls"]);',
  "no-throw-outside-try":
    'export const a = (n: number) => { if (n < 0) throw new Error("a"); return n; };',
};

/** The same work as Effects, and a calculation that can't fail. */
const CONVERTED = `import * as path from "node:path";
import { Clock, Effect, FileSystem, Random, Schema } from "effect";

class Failed extends Schema.TaggedError<Failed>()("Failed", {
  message: Schema.String,
}) {}
const failed = () => new Failed({ message: "failed" });

export const join = (name: string) => path.join("a", name);
export const parse = (text: string) =>
  Effect.try({ try: (): unknown => JSON.parse(text), catch: failed });
export const get = (url: string) =>
  Effect.tryPromise({ try: (signal) => fetch(url, { signal }), catch: failed });
export const list = Effect.try({
  try: () => {
    const run = Bun.spawnSync(["ls"]);
    if (run.exitCode !== 0) throw new Error("ls");
    return run.stdout.toString();
  },
  catch: failed,
});
export const read = Effect.gen(function* () {
  const files = yield* FileSystem.FileSystem;
  yield* Effect.log(String(yield* Clock.currentTimeMillis));
  yield* Effect.log(String(yield* Random.next));
  return yield* files.readFileString("a");
});
`;

function repository(files: Readonly<Record<string, string>>): Sandbox {
  const box = new Sandbox({
    ".gitignore": "node_modules\n",
    "package.json": '{ "name": "sample", "type": "module" }',
    "tsconfig.json": TSCONFIG,
    ...files,
  });
  fs.symlinkSync(MODULES, path.join(box.root, "node_modules"), "dir");
  return box;
}

const saved = (box: Sandbox): unknown => JSON.parse(box.read(RATCHET_FILE));

describe("effect-config ratchet", () => {
  test("counts every kind of code that can fail outside Effect, and nothing that is converted", () => {
    using box = repository({
      ...Object.fromEntries(
        Object.entries(OLD_STYLE).map(([rule, line]) => [
          `src/${rule}.ts`,
          `${line}\n`,
        ]),
      ),
      "src/converted.ts": CONVERTED,
      "src/async.test.ts": `${OLD_STYLE["async-function"]}\n`,
      "tests/helper.ts": `${OLD_STYLE["async-function"]}\n`,
    });
    expect(box.cli(["ratchet", "--write"]).output).toContain(
      "Saved .effect-ratchet.json: 14 place(s) in 14 file(s)",
    );
    expect(saved(box)).toEqual({
      files: Object.fromEntries(
        Object.keys(OLD_STYLE)
          .sort()
          .map((rule) => [`src/${rule}.ts`, { [rule]: 1 }]),
      ),
    });
    expect(box.cli(["ratchet"])).toEqual({
      exitCode: 0,
      output:
        "PASS effect-ratchet: 14 place(s) in 14 file(s) are outside Effect.\n",
    });
  });

  test("fails when a count changes, and saves only lower totals", () => {
    const one = `${OLD_STYLE["async-function"]}\n`;
    const two = `${one}export async function b() { return 2; }\n`;
    using box = repository({ "src/a.ts": one, "src/b.ts": one });
    expect(box.cli(["ratchet"]).exitCode).toBe(2);
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    const start = box.read(RATCHET_FILE);

    box.write({ "src/a.ts": two });
    const more = box.cli(["ratchet"]);
    expect(more.exitCode).toBe(1);
    expect(more.output).toContain("src/a.ts: async-function 1 -> 2");
    expect(more.output).toContain("src/a.ts:2 ");
    const refused = box.cli(["ratchet", "--write"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("async-function 2 -> 3");
    expect(box.read(RATCHET_FILE)).toBe(start);

    // Code that moves to another file leaves the total as it was.
    box.write({ "src/b.ts": "export const b = 1;\n" });
    expect(box.cli(["ratchet"]).exitCode).toBe(1);
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    expect(saved(box)).toEqual({
      files: { "src/a.ts": { "async-function": 2 } },
    });

    box.write({ "src/a.ts": one });
    const fewer = box.cli(["ratchet"]);
    expect(fewer.exitCode).toBe(1);
    expect(fewer.output).toContain("effect-config ratchet --write");
    expect(box.cli(["ratchet", "--write"]).output).toContain(
      "1 place(s) in 1 file(s) are outside Effect, before 2.",
    );
    expect(box.cli(["ratchet"]).exitCode).toBe(0);

    box.write({ "src/a.ts": two });
    expect(box.cli(["ratchet", "--raise"]).exitCode).toBe(0);
    expect(box.cli(["ratchet"]).exitCode).toBe(0);
  });

  test("leaves out other people's code and files with a reason, and keeps both lists", () => {
    const line = `${OLD_STYLE["async-function"]}\n`;
    const lists = {
      ignore: ["vendor/**"],
      exempt: { "src/preload.ts": "Runs before Effect can load." },
    };
    using box = repository({
      "src/a.ts": line,
      "src/preload.ts": line,
      "vendor/b.ts": line,
      [RATCHET_FILE]: JSON.stringify({ ...lists, files: {} }),
    });
    expect(box.cli(["ratchet", "--raise"]).exitCode).toBe(0);
    expect(saved(box)).toEqual({
      ...lists,
      files: { "src/a.ts": { "async-function": 1 } },
    });
  });

  test.each([
    ["isn't JSON", "{"],
    ["has an unknown field", '{ "files": {}, "extra": 1 }'],
    ["counts below one", '{ "files": { "a.ts": { "async-function": 0 } } }'],
  ])("refuses a saved file that %s", (_, text) => {
    using box = repository({ [RATCHET_FILE]: text });
    const ran = box.cli(["ratchet"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain("isn't valid");
  });

  test.each([
    ["a file with a syntax error", "src/a.ts", "export const = 1;\n"],
    ["an invalid tsconfig.json", "tsconfig.json", '{ "extends": "./no.json" }'],
  ])("saves nothing when the project has %s", (_, file, text) => {
    using box = repository({
      "src/b.ts": `${OLD_STYLE["async-function"]}\n`,
      [file]: text,
    });
    const ran = box.cli(["ratchet", "--write"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain(`Oxlint couldn't check ${file}`);
    expect(box.read(RATCHET_FILE)).toBe("");
  });

  test("sorts changes and totals the same way everywhere", () => {
    expect(
      changes(
        { "b.ts": { x: 1 }, "a.ts": { x: 2, y: 1 } },
        { "a.ts": { x: 1, y: 1 }, "c.ts": { x: 1 } },
      ),
    ).toEqual([
      { file: "a.ts", rule: "x", was: 2, now: 1 },
      { file: "b.ts", rule: "x", was: 1, now: 0 },
      { file: "c.ts", rule: "x", was: 0, now: 1 },
    ]);
    expect(totals({ "a.ts": { x: 1, y: 3 }, "b.ts": { x: 1 } })).toEqual({
      y: 3,
      x: 2,
    });
  });
});
