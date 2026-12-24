import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Result } from "effect";
import {
  changes,
  hidingComments,
  RATCHET_FILE,
  readReport,
  totals,
} from "../src/ratchet.ts";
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
  "no-throw-outside-try":
    'export const a = (n: number) => { if (n < 0) throw new Error("a"); return n; };',
  "require-effect":
    'import { readFileSync } from "node:fs";\nexport const a = () => readFileSync("a");',
};

/** The same work as Effects, and calculations that can't fail. */
const CONVERTED = `import type { ChildProcess } from "node:child_process";
import * as child from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { ReadStream } from "node:fs";
import * as path from "node:path";
import { Clock, Effect, FileSystem, Random, Schema, Stream } from "effect";

class Failed extends Schema.TaggedError<Failed>()("Failed", {
  message: Schema.String,
}) {}
const failed = () => new Failed({ message: "failed" });

export type Child = ChildProcess | fs.Stats | typeof fs.rmSync;
export interface Entry extends fs.Stats {
  readonly name: string;
}
export const isChild = (value: unknown) =>
  value instanceof child.ChildProcess || value instanceof ReadStream;
export const join = (name: string) => path.join("a", name);
export const hash = (text: string) =>
  createHash("sha256").update(Bun.stripANSI(text)).digest("hex");
export const system = typeof Bun === "undefined" ? "" : process.platform;
export const remove = Effect.try({ try: () => fs.rmSync("a"), catch: failed });
export const text = Effect.promise(() => Bun.file("a").text());
export const serve = Effect.fn("serve")(function* () {
  yield* Effect.callback<string>((resume) => {
    const server = Bun.serve({ fetch: () => new Response("a") });
    resume(Effect.succeed(server.url.href));
  });
});
export const input = Stream.fromReadableStream({
  evaluate: () => Bun.stdin.stream(),
  onError: failed,
});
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

/** What the rule `require-effect` reports, and how many places each file has. */
const NEEDS_EFFECT: Readonly<Record<string, readonly [number, string]>> = {
  "without-an-import": [
    15,
    `export const a = () => crypto.randomUUID();
export const b = () => { console.log("a"); console.table([1]); };
export const c = () => [Date.now(), new Date(), Date()];
export const d = () => fetch("https://example.com");
export const e = (text: string): unknown => JSON.parse(text);
export const f = () => Math.random();
export const g = () => { setTimeout(() => undefined, 1); queueMicrotask(() => undefined); };
export const h = () => new Promise<void>((resolve) => { resolve(); });
export const i = () => Promise.all([Array.fromAsync([1])]);
export const j = () => AbortSignal.any([AbortSignal.timeout(1)]);`,
  ],
  "passed-along": [
    13,
    `export const a = (now = Date.now, send = fetch) => [now(), send("a")];
export const b = (env = process.env) => ({ ...process.env, ...env });
export const c = (key: string) => [process.env[key], key in process.env];
export const d = (texts: string[]) => texts.map(JSON.parse).map(decodeURIComponent);
export const e = { log: console.log, random: Math.random };
export const f = () => { const { HOME } = process.env; return HOME; };
export const g = () => { process.env["A"] = "b"; };
export const h = (sleep = setTimeout) => sleep;`,
  ],
  "text-that-can-be-wrong": [
    5,
    `import { URL as NodeUrl } from "node:url";
import { Schema } from "effect";
const BASE = "https://example.com";
export const a = (path: string) => [new URL(path, BASE), new NodeUrl(path)];
export const b = (text: string) => [decodeURIComponent(text), atob(text)];
export const c = [new URL(BASE), new URL("a", \`\${BASE}/b\`), decodeURI("%20")];
export const d = new URL("./a.txt", import.meta.url);
export const e = (path: string) => URL.canParse(path) && URL.parse(path);
export const f = [Schema.instanceOf(URL), Schema.instanceOf(Date)];
let last = "https://example.com";
export const g = (next: string) => { last = next; return new URL(last); };`,
  ],
  "runs-an-effect": [
    8,
    `import { Effect, Layer, ManagedRuntime, pipe } from "effect";
import { runSync } from "effect/Effect";
const runtime = ManagedRuntime.make(Layer.empty);
export const a = () => Effect.runPromise(Effect.void);
export const b = () => runSync(Effect.void);
export const c = () => runtime.runPromiseExit(Effect.void);
export const d = () => { const { runFork } = runtime; return runFork(Effect.void); };
export const run = Effect.runSync;
export const e = () => run(Effect.void);
export const f = () => Effect.void.pipe(Effect.runCallback);
export const g = () => { process.exitCode = 1; };
await Effect.runPromise(Effect.void);
Effect.void.pipe(Effect.runFork);
pipe(Effect.void, Effect.runSync);
if (import.meta.main) { Effect.runFork(Effect.void); process.exitCode = 1; }`,
  ],
  "throws-in-effect": [
    6,
    `import { DateTime, Option, Schema } from "effect";
import { getOrThrow as must } from "effect/Result";
import * as Result from "effect/Result";
export const a = Schema.decodeUnknownSync(Schema.String);
export const b = Schema.String.pipe(Schema.encodeSync);
export const c = () => [DateTime.nowUnsafe(), Option.getOrThrow(Option.some(1))];
export const d = () => must(Result.succeed(1));
export const e = Schema.decodeUnknownPromise(Schema.String);
export const f = (policy: { readonly isUnsafe: boolean }) => policy.isUnsafe;`,
  ],
  "in-a-page": [
    7,
    `export const a = () => document.title;
export const b = () => [window.location.href, globalThis.window.fetch];
export const c = () => { requestAnimationFrame(() => undefined); };
export const d = (key: string) => (globalThis as Record<string, unknown>)[key];
export const e = () => { localStorage.setItem("a", "b"); };
export const f = (node: Node) => node.nodeType === Node.TEXT_NODE;
export const g = (node: Node) => node instanceof HTMLElement;
export const h = () => window.Math.max(1, 2);
export const i = () => document.URL;`,
  ],
  "t3-workflow": [
    1,
    `export default T3.workflow({
  steps: Effect.gen(function* () { yield* Effect.sleep(Duration.seconds(1)); }),
  input: Schema.String,
  started: Date.now(),
});`,
  ],
  "code-that-loads": [
    6,
    `export const a = () => import("./a.ts");
export const b = (name: string) => import(name);
export const c = () => [require("./a.cjs"), require.resolve("a")];
export const d = () => [import.meta.env["A"], import.meta.dir];
export const e = () => eval("1");
export type F = typeof import("./a.ts");`,
  ],
  "each-call": [
    3,
    `import { rmSync } from "node:fs";
import * as fs from "fs";
export const a = () => { rmSync("a"); };
export const b = () => { rmSync("b"); fs.rmSync("c"); };`,
  ],
  "default-and-promises": [
    3,
    `import fs, { promises } from "node:fs";
export const a = () => fs.promises.rm("a");
export const b = () => promises.rm("a");
export const c = () => fs["rmSync"]("a");`,
  ],
  aliases: [
    5,
    `import * as fs from "node:fs";
const { rmSync, constants, ...rest } = fs;
const files = fs;
const remove = fs.unlinkSync;
export const a = () => { rmSync("a"); files.rmSync("a"); rest.rmSync("a"); };
export const b = () => { remove("a"); };
export const c = constants.R_OK;`,
  ],
  "handed-over": [
    2,
    `import { execFile } from "node:child_process";
import * as fs from "node:fs";
import { promisify } from "node:util";
export const run = promisify(execFile);
export const a = (files = fs) => files;`,
  ],
  "loaded-later": [
    4,
    `export const a = () => require("node:fs").rmSync("a");
export const b = import("node:fs");
export const c = import("node:path");
const { rmSync } = require("fs");
export const d = () => { rmSync("a"); };
export const e = import(\`node:fs\`);`,
  ],
  "exported-again": [
    2,
    `export { rmSync, constants } from "node:fs";
export * from "node:child_process";
export * from "node:path";
export type { Stats } from "node:fs";
export { type BigIntStats } from "node:fs";
import type { Dirent } from "node:fs";
import { type Dir, type FSWatcher, ReadStream } from "node:fs";
export type { ReadStream };
export { type Dir, Dirent, FSWatcher };`,
  ],
  "bun-members": [
    7,
    `import { spawn, stripANSI } from "bun";
import { FFIType } from "bun:ffi";
import { heapStats } from "bun:jsc";
import { Database } from "bun:sqlite";
export const a = () => spawn(["ls"]);
export const b = () => [Bun.env["A"], Bun.which("ls"), Bun.stdin, Bun.$\`ls\`];
export const c = () => new Database("a");
export const type = FFIType.u8;
export const e = () => heapStats();
export const d = (text: string) => stripANSI(Bun.escapeHTML(text));`,
  ],
  "bare-names": [
    2,
    `import * as net from "net";
import { gzipSync } from "zlib";
export const a = () => [net.connect(1), gzipSync("a")];`,
  ],
  globals: [
    7,
    `export const a = () => performance.now();
export const b = () => globalThis.Bun.which("ls");
export const c = () => (globalThis as typeof globalThis).process.cwd();
export const d = () => [new WebSocket("ws://a"), new Worker("a")];
export const e = (socket: WebSocket) => socket.readyState === WebSocket.OPEN;
export const f = () => crypto.getRandomValues(new Uint8Array(1));
export const g = () => crypto.subtle;
export const h = (performance: { readonly now: number }) => performance.now;`,
  ],
  "named-globals": [
    2,
    `/* global Bun, process */
export const a = () => [Bun.which("ls"), process.cwd()];`,
  ],
  script: [
    1,
    `const process = { cwd: () => "a" };\nconst a = [process.cwd(), Bun.argv];`,
  ],
  "process-members": [
    4,
    `import { env, platform } from "node:process";
export const a = () => [process.cwd(), process.argv, env["A"], platform];
export const b = () => process.exit(1);
export const c = (process: { readonly cwd: string }) => process.cwd;`,
  ],
  "inside-an-effect": [
    6,
    `import * as fs from "node:fs";
import { Context, Effect, Layer, Ref } from "effect";
class Files extends Context.Service<Files, { readonly read: () => string }>()("Files") {}
export const a = Effect.sync(() => { [1].forEach(() => { fs.rmSync("a"); }); });
export const h = Effect.sync((() => (() => fs.readFileSync("a"))()) as () => Buffer);
export const b = Effect.succeed(fs.readFileSync("a"));
export const c = () => Array.from([1], () => fs.readFileSync("a"));
export const d = Layer.succeed(Files, { read: () => fs.readFileSync("a", "utf8") });
export const e = Effect.sync(() => ({ read: () => fs.readFileSync("a") }));
export const f = Effect.gen(function* () {
  const read = () => fs.readFileSync("a");
  function reread() { return fs.readFileSync("b"); }
  return yield* Effect.sync(() => [read(), reread()]);
});
export const g = Effect.try({
  try: () => { const read = () => fs.readFileSync("a"); return read(); },
  catch: () => "failed" as const,
});
export const i = (last: Ref.Ref<number>, isOn: boolean) => [
  Ref.update(last, () => Date.now()),
  Effect.sync(isOn ? () => Date.now() : () => 0),
  Effect.sync(() => [1].some(() => fs.existsSync("a"))),
];`,
  ],
  "handed-on-in-an-effect": [
    12,
    `import { Context, Effect, Layer, Option, Ref, Stream } from "effect";
class Clock extends Context.Service<Clock, { readonly now: () => number }>()("Clock") {}
class Timer { constructor(readonly parts: { readonly now: () => number }) {} }
const now = () => Date.now();
export const a = Effect.sync(() => Clock.of({ now: () => Date.now() }));
export const b = Effect.gen(function* () {
  return yield* Effect.succeed({ now: () => Date.now() });
});
export const c = Effect.sync(() => Object.freeze({ now: () => Date.now() }));
export const d = Effect.void.pipe(Effect.provideService(Clock, { now: () => Date.now() }));
export const e = Layer.mock(Clock)({ now: () => Date.now() });
export const f = Effect.sync(() => new Map<string, () => number>().set("a", () => Date.now()));
export const g = Effect.sync(() => new Timer({ now: () => Date.now() }));
export const h = Effect.try({
  try: () => Clock.of({ now: () => Date.now() }),
  catch: () => now,
});
export const i = Stream.make({ now: () => Date.now() });
export const j = (last: Ref.Ref<() => number>) => Ref.getAndSet(last, () => Date.now());
export const k = Effect.void.pipe(Effect.as(() => Date.now()));
export const l = (at: Option.Option<number>) =>
  Effect.sync(() => Option.match(at, { onNone: () => Date.now(), onSome: (n) => n }));`,
  ],
  "only-declared": [
    6,
    `declare const Bun: { readonly spawnSync: (command: string[]) => void };
declare function fetch(url: string): Promise<string>;
declare let brand: unique symbol;
declare const __VERSION__: string;
declare namespace page { const title: string }
declare class Socket { close(): void }
declare global { var isOn: boolean }
export interface Named { readonly [brand]: "a" }
export abstract class Kept { declare readonly [brand]: "a"; }
export abstract class Open { abstract readonly [brand]: "a"; }
export const a = () => [Bun.spawnSync(["ls"]), fetch("a"), __VERSION__];
export const b = () => [page.title, new Socket(), isOn, globalThis.isOn];`,
  ],
  "changes-the-runtime": [
    4,
    `export const a = () => { process.title = "a"; };
export const b = () => { Error.stackTraceLimit = 0; Error.stackTraceLimit++; };
export const c = () => { delete (Object.prototype as { a?: 1 }).a; };
export const d = () => [process.title, Error.stackTraceLimit];
export const e = (values: number[]) => {
  let least = Infinity;
  for (const value of values) least = Math.min(least, value);
  let dir = import.meta.dir;
  dir = dir.slice(1);
  return [least++, dir];
};
module.exports = { a };`,
  ],
  "settings-of-the-computer": [
    5,
    `import { styleText } from "node:util";
export const a = () => new Intl.DateTimeFormat("da").format(0);
export const b = () => [new Intl.NumberFormat(), new Intl.Collator("da")];
export const c = () => Intl.DateTimeFormat().resolvedOptions().timeZone;
export const d = (timeZone: string) => new Intl.DateTimeFormat("da", { timeZone });
export const e = () => new Intl.DateTimeFormat("da", { timeZone: "UTC" });
export const f = () => styleText("red", "a");`,
  ],
  "data-that-can-be-wrong": [
    22,
    `import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { parse, stringify } from "node:querystring";
import { fileURLToPath } from "node:url";
import { DateTime } from "effect";
import nodeUrl = require("node:url");
const changing = { a: "b" };
const fixed = { status: 404, headers: { a: "b" } } as const satisfies ResponseInit;
const options = { fatal: true } as const;
export const a = (text: string) => [new RegExp(text), new RegExp(\`^\${text}\`), BigInt(text), ["1"].map(BigInt)];
export const b = (text: string) => [encodeURIComponent(text), stringify({ text })];
export const c = (text: string) => [fileURLToPath(text), nodeUrl.parse(text), nodeUrl.resolve("a", text)];
export const d = (text: string) => [new Headers({ text }), new Headers([["a", text]]), Response.json(text)];
export const n = (status: number) => [new Response("a", { status }), Response.json("a")];
export const o = (text: string) => { changing.a = text; return new Headers(changing); };
export const p = (text: string) => [new Response(text), new Response(text, fixed)];
export const q = (text: string) => new Response("a", { headers: { a: text } });
export const e = (value: unknown) => structuredClone(value);
export const f = () => [new TextDecoder("utf-8", options), new TextDecoder("a", { "fatal": true })];
export const g = (emitter: EventEmitter) => EventEmitter.once(emitter, "a");
export const h = (name: string) => [createHash(name), DateTime.makeUnsafe(name)];
export const i = [new RegExp(\`^\${"a"}$\`, "u"), BigInt(-1), BigInt.asIntN(8, 1n), /a/u instanceof RegExp];
export const j = [new TextDecoder(), new TextDecoder("utf-8", { fatal: false } as const), parse("a")];
export const k = [encodeURIComponent("a b"), fileURLToPath(import.meta.url), createHash("sha256"), new Response("a")];
export const l = [new Headers({ a: "b" }), new Headers([["a", "b"]]), DateTime.makeUnsafe("2026-01-01")];
export const m = () => { const text: string = text; return new URL(text); };`,
  ],
};

const COMMENTS_THAT_HIDE = [
  "/* oxlint-disable */",
  "/*oxlint-disable*/",
  "/** eslint-disable */",
  "// oxlint-disable-next-line",
  "// oxlint-disable-line -- why",
  "/* oxlint-disable\n no-console, effecttsgo/async-function */",
  "/* oxlint-disable - generated */",
  "// oxlint-disable-next-line --why",
  "// oxlint-disable-next-line effecttsgo/async-function--why",
  "// oxlint-disable-next-line effecttsgo/async-function: why",
  "// eslint-disable-next-line anti-slop/no-throw-outside-try -- why",
  String.raw`// oxlint-disable-next-line no-console\n, async-function`,
  "// @effect-diagnostics asyncFunction:off",
  "// @effect-diagnostics-next-line floatingEffect:off asyncFunction:off",
  "/** why @effect-diagnostics *:off */",
  "// @effect-diagnostics asyncfunction:skip-file",
  "// @effect-diagnostics asyncFunction:OFF",
];
const OTHER_COMMENTS = [
  "// oxlint-disable-next-line no-console",
  "/* eslint-disable @typescript-eslint/no-explicit-any, react/jsx-key */",
  "// oxlint-disable-next-line anti-slop/require-excess-property-error -- async-function",
  String.raw`"// oxlint-disable-next-line no-console\nexport const a = 1;"`,
  "// oxlint-disabled",
  "// see oxlint-disable",
  "// @effect-diagnostics missingEffectContext:off",
  "// @effect-diagnostics asyncFunction:error",
];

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

const one = `${OLD_STYLE["async-function"]}\n`;
const two = `${one}export async function b() { return 2; }\n`;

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
      "Saved .effect-ratchet.json: 3 place(s) in 3 file(s)",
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
        "PASS effect-ratchet: 3 place(s) in 3 file(s) are outside Effect.\n",
    });
  });

  test("counts whatever can fail or works on something outside the program", () => {
    using box = repository(
      Object.fromEntries(
        Object.entries(NEEDS_EFFECT).map(([name, [, text]]) => [
          `src/${name}.ts`,
          `${text}\n`,
        ]),
      ),
    );
    box.cli(["ratchet", "--write"]);
    expect(saved(box)).toEqual({
      files: Object.fromEntries(
        Object.entries(NEEDS_EFFECT)
          .sort(([a], [b]) => (a < b ? -1 : 1))
          .map(([name, [places]]) => [
            `src/${name}.ts`,
            { "require-effect": places },
          ]),
      ),
    });
  });

  test("counts a `throw` in an Effect that doesn't catch it", () => {
    using box = repository({
      "src/a.ts": `import { Effect } from "effect";
export const a = Effect.sync(() => { throw new Error("a"); });
export const b = Effect.gen(function* () {
  yield* Effect.void;
  throw new Error("b");
});
`,
    });
    box.cli(["ratchet", "--write"]);
    expect(saved(box)).toEqual({
      files: { "src/a.ts": { "no-throw-outside-try": 2 } },
    });
  });

  test("counts a comment that hides code, so it can't lower the count", () => {
    expect(
      COMMENTS_THAT_HIDE.filter((text) => hidingComments(text).length !== 1),
    ).toEqual([]);
    expect(
      OTHER_COMMENTS.filter((text) => hidingComments(text).length !== 0),
    ).toEqual([]);

    const old = `${OLD_STYLE["async-function"]}\n${OLD_STYLE["no-throw-outside-try"].replace(" a ", " b ")}\n`;
    using box = repository({ "src/a.ts": old });
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    box.write({ "src/a.ts": `\n/* oxlint-disable */\n${old}` });
    const hidden = box.cli(["ratchet"]);
    expect(hidden.exitCode).toBe(1);
    expect(hidden.output).toContain("src/a.ts: rule-turned-off 0 -> 1");
    expect(hidden.output).toContain("src/a.ts:2 `/* oxlint-disable`");
    const refused = box.cli(["ratchet", "--write"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.output).toContain("rule-turned-off 0 -> 1");
  });

  test("passes when two changes that met each lowered a count", () => {
    const line = (name: string) => `export async function ${name}() {}\n`;
    using box = repository({
      "src/a.ts": ["a", "b", "c"].map(line).join(""),
      "src/b.ts": "export const b = 1;\n",
    });
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    box.commit();
    // Both saved 3 -> 2, and Git merged them to one function.
    box.write({
      "src/a.ts": line("b"),
      [RATCHET_FILE]: box.read(RATCHET_FILE).replace(": 3", ": 2"),
    });
    const main = box.commit();
    box.git("update-ref", "refs/remotes/origin/main", main);
    const merged = box.cli(["ratchet"]);
    expect(merged.exitCode).toBe(0);
    expect(merged.output).toContain("src/a.ts: async-function 2 -> 1");

    // The next change fails when it touches that file.
    box.git("switch", "-q", "-c", "next");
    box.write({ "src/a.ts": `// Changed\n${line("b")}` });
    expect(box.cli(["ratchet"]).exitCode).toBe(1);

    // Another file passes, also as GitHub's merge of a pull request.
    box.git("restore", "src/a.ts");
    box.write({ "src/b.ts": "export const b = 2;\n" });
    const head = box.commit();
    box.git("switch", "-q", "--detach", "main");
    box.git("merge", "-q", "--no-ff", "-m", "merge", head);
    box.git("update-ref", "-d", "refs/remotes/origin/main");
    box.write({
      ".git/event.json": JSON.stringify({
        pull_request: { head: { sha: head }, labels: [], body: "" },
      }),
    });
    const other = box.cli(["ratchet"], {
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: path.join(box.root, ".git/event.json"),
    });
    expect(other).toEqual(merged);
  });

  test("fails when somebody raises a saved count without new code", () => {
    using box = repository({ "src/a.ts": one, "src/b.ts": two });
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    box.git("update-ref", "refs/remotes/origin/main", box.commit());
    const start = box.read(RATCHET_FILE);
    box.write({ [RATCHET_FILE]: start.replace(": 1", ": 9") });
    const raised = box.cli(["ratchet"]);
    expect(raised.exitCode).toBe(1);
    expect(raised.output).toContain("src/a.ts: async-function 9 -> 1");
  });

  test("fails when a count rises, and doesn't save it", () => {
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
    expect(box.cli(["ratchet", "--raise"]).exitCode).toBe(0);
    expect(box.cli(["ratchet"]).exitCode).toBe(0);
  });

  test("fails when a count falls, until the lower total is saved", () => {
    using box = repository({
      "src/a.ts": one,
      "src/b.ts": one,
      [RATCHET_FILE]: JSON.stringify({
        files: {
          "src/a.ts": { "async-function": 1 },
          "src/b.ts": { "async-function": 1 },
        },
      }),
    });
    box.write({ "src/a.ts": two });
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
  });

  test("leaves out other people's code and files with a reason, and keeps both lists", () => {
    const line = `${OLD_STYLE["async-function"]}\n`;
    const lists = {
      ignore: ["vendor/**"],
      exempt: { "src/preload.ts": "Runs before Effect can load." },
    };
    using box = repository({
      "src/a.ts": line,
      "src/preload.ts": `/* oxlint-disable */\n${line}`,
      "vendor/b.ts": line,
      [RATCHET_FILE]: JSON.stringify({ ...lists, files: {} }),
    });
    expect(box.cli(["ratchet", "--raise"]).exitCode).toBe(0);
    expect(saved(box)).toEqual({
      ...lists,
      files: { "src/a.ts": { "async-function": 1 } },
    });
  });

  test("reads folders and files only where they count", () => {
    const line = `${OLD_STYLE["async-function"]}\n`;
    using box = repository({
      ".gitignore": "node_modules\nlocal\n",
      "src/a.ts": line,
      "src/dist/b.ts": line,
      "local/c.ts": line,
    });
    box.commit();
    const ignored = box.cli(["ratchet", "--write", "local"]);
    expect(ignored.exitCode).toBe(2);
    expect(ignored.output).toContain("found no files");
    expect(box.cli(["ratchet", "--write"]).exitCode).toBe(0);
    expect(saved(box)).toEqual({
      files: { "src/a.ts": { "async-function": 1 } },
    });
    const inner = box.cli(["ratchet", "--write", "src"]);
    expect(inner.exitCode).toBe(2);
    expect(inner.output).toContain(`are in ${box.root}. Run`);
  });

  test.each([
    ["a path that is gone", { "src/gone.ts": "Runs first." }, "src/gone.ts"],
    ["an empty reason", { "src/a.ts": " " }, "isn't valid"],
  ])("refuses an exempt list with %s", (_, exempt, message) => {
    using box = repository({
      "src/a.ts": "export const a = 1;\n",
      [RATCHET_FILE]: JSON.stringify({ exempt, files: {} }),
    });
    const ran = box.cli(["ratchet"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain(message);
  });

  test("reads a report of any size, with text in front of it", () => {
    using box = repository({
      "src/a.ts": Array.from(
        { length: 4_000 },
        (_, i) => `export async function a${String(i)}() {}\n`,
      ).join(""),
    });
    expect(box.cli(["ratchet", "--write"]).output).toContain("4000 place(s)");
    const report = readReport(
      'Update {1.2.3} is out\n{ "diagnostics": [], "number_of_files": 1 }',
    );
    expect(Result.isSuccess(report)).toBe(true);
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
