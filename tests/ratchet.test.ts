import { describe, expect, test, vi } from "vite-plus/test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Result } from "effect";
import { RATCHET_FILE, readReport } from "../src/ratchet.ts";
import { BIN, Sandbox } from "./sandbox.ts";

// Each run starts the linter, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/** One line for each kind of code that the ratchet counts, by the rule that reports it. */
const OLD_STYLE = {
  "no-async-function": "export async function a() { return 1; }",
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
    10,
    `import * as net from "net";
import { gzipSync } from "zlib";
import { log } from "console";
import { R_OK } from "constants";
import { channel } from "diagnostics_channel";
import { create } from "domain";
import { Session } from "inspector/promises";
import { inspect } from "sys";
import { getEnabledCategories } from "trace_events";
import { WASI } from "wasi";
export const a = () => [net.connect(1), gzipSync("a")];
export const b = () => [log("a"), R_OK, channel("a"), create(), new Session()];
export const c = () => [inspect(1), getEnabledCategories(), new WASI({ version: "preview1" })];`,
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
  "patterns-in-pieces": [
    7,
    `import { raw } from "./raw.ts";
const word = String.raw\`[a-z]\\w*\`;
const pair = String.raw\`(\${word}) (\${word})\`;
let open = String.raw\`\\d\`;
export const a = [new RegExp(String.raw\`\\d\`), new RegExp(word, "iy"), new RegExp(\`^\${pair}$\`, "u")];
export const b = (text: string) => new RegExp(String.raw\`\${word}\${text}\`);
export const c = () => new RegExp(String.raw\`\${open}\`);
export const d = () => new RegExp(raw\`\\d\`);
export const e = (String: { raw: (parts: TemplateStringsArray) => string }) => new RegExp(String.raw\`\\d\`);
export const f = () => new RegExp(String.name + word);
export const g = () => [new RegExp(Number.raw\`a\`), new RegExp(String.name\`a\`)];`,
  ],
};

/** Comments that turn rules off for the linter. None of them hides code from the ratchet. */
const COMMENTS = [
  "/* oxlint-disable */",
  "/* eslint-disable */",
  "// oxlint-disable-next-line",
  "// eslint-disable-next-line anti-slop/no-async-function -- why",
  "/* oxlint-disable\n no-console, anti-slop/no-async-function */",
  "/* oxlint anti-slop/no-async-function: off */",
  "/* eslint anti-slop/no-async-function: 0 */",
  "// @effect-diagnostics asyncFunction:off",
  "// @ts-nocheck",
];

/** Mistakes for which Oxlint gives no place, whatever else the file holds. */
const MISTAKES = [
  "export const = 1;",
  "export function a(b?: number = 1) { return b; }",
];

const ASYNC = OLD_STYLE["no-async-function"];
const one = `${ASYNC}\n`;
const two = `${one}export async function b() { return 2; }\n`;

/** The places per file that `--all` prints. */
function counts(box: Sandbox): Readonly<Record<string, number>> {
  const lines = box
    .cli(["ratchet", "--all"])
    .output.matchAll(/^ +(\d+) (.+)$/gmu);
  return Object.fromEntries(
    [...lines].map(([, times, file]) => [String(file), Number(times)]),
  );
}

/** A repository whose files are on `origin/main` too. */
function repository(files: Readonly<Record<string, string>>): Sandbox {
  const box = new Sandbox({
    ".gitignore": "node_modules\nlocal\n",
    "package.json": '{ "name": "sample", "type": "module" }',
    ...files,
  });
  box.git("update-ref", "refs/remotes/origin/main", box.commit());
  return box;
}

describe("effect-config ratchet", () => {
  test("counts every kind of code that can fail outside Effect, and nothing that is converted", () => {
    using box = repository({
      ...Object.fromEntries(
        Object.entries(OLD_STYLE).map(([rule, line]) => [
          `src/${rule}.ts`,
          `${line}\n`,
        ]),
      ),
      "src/async.ts":
        "export const a = async () => 1;\nexport const b = { async c() {} };\n",
      "src/converted.ts": CONVERTED,
      "src/more.ts": two,
      "src/a.test.ts": one,
      "src/dist/a.js": one,
      "tests/helper.ts": one,
      "local/a.ts": one,
    });
    expect(box.cli(["ratchet", "--all"])).toEqual({
      exitCode: 0,
      output: `7 place(s) in 5 file(s) are outside Effect.
     2 src/async.ts
     2 src/more.ts
     1 src/no-async-function.ts
     1 src/no-throw-outside-try.ts
     1 src/require-effect.ts
`,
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
    expect(counts(box)).toEqual(
      Object.fromEntries(
        Object.entries(NEEDS_EFFECT).map(([name, [places]]) => [
          `src/${name}.ts`,
          places,
        ]),
      ),
    );
  });

  test("counts a `throw` in an Effect that doesn't catch it, and code that a comment hides from the linter", () => {
    using box = repository({
      "src/throw.ts": `import { Effect } from "effect";
export const a = Effect.sync(() => { throw new Error("a"); });
export const b = Effect.gen(function* () {
  yield* Effect.void;
  throw new Error("b");
});
`,
      ...Object.fromEntries(
        COMMENTS.map((text, i) => [`src/${String(i)}.ts`, `${text}\n${one}`]),
      ),
    });
    expect(counts(box)).toEqual({
      "src/throw.ts": 2,
      ...Object.fromEntries(COMMENTS.map((_, i) => [`src/${String(i)}.ts`, 1])),
    });
  });

  test("fails for new code, and names only the new places", () => {
    using box = repository({ "src/a.ts": one, "src/b.ts": one });
    box.write({ "src/a.ts": `// Moved down\n${two}` });
    const copies = path.join(box.root, "local");
    fs.mkdirSync(copies);
    const more = box.cli(["ratchet"], { TMPDIR: copies });
    expect(more.exitCode).toBe(1);
    expect(fs.readdirSync(copies)).toEqual([]);
    expect(more.output).toContain(
      `2 place(s) in the changed files are outside Effect, before 1 (${box.git("rev-parse", "HEAD").slice(0, 9)}).`,
    );
    expect(more.output).toContain("  src/a.ts:3 This `async` function");
    expect(more.output).not.toContain("src/a.ts:2");
    expect(box.run(["git", "status", "--short"]).output).toBe(" M src/a.ts\n");

    box.write({ "src/a.ts": one, "src/new.ts": one });
    const untracked = box.cli(["ratchet"]);
    expect(untracked.exitCode).toBe(1);
    expect(untracked.output).toContain("  src/new.ts:1 ");
  });

  test("names the new code when old code in the change has the same line", () => {
    const old = ["a", "b", "c", "d", "e", "f"].map((name) => `src/${name}.ts`);
    const each = (text: string) =>
      Object.fromEntries(old.map((file) => [file, text]));
    using box = repository(each(one));
    const added = ["src/0.ts", "src/1.ts", "src/y.ts", "src/z.ts"];
    box.write({
      ...each(`// Moved down\n${one}`),
      ...Object.fromEntries(added.map((file) => [file, one])),
    });
    expect(box.cli(["ratchet"]).output.match(/^ {2}\S+/gmu)).toEqual(
      added.map((file) => `  ${file}:1`),
    );
  });

  test("passes when a change converts, deletes, moves or renames code", () => {
    using box = repository({ "src/a.ts": two, "src/b.ts": one });
    expect(box.cli(["ratchet"]).output).toContain("PASS effect-ratchet: 0 ");
    // One function goes, one moves to a new file, and the third gets another name.
    box.git("rm", "-q", "src/b.ts");
    box.write({
      "src/a.ts": "export async function c() { return 1; }\n",
      "src/deep/a.ts": one,
    });
    const passed = box.cli(["ratchet"]);
    expect(passed.exitCode).toBe(0);
    expect(passed.output).toContain(
      "PASS effect-ratchet: 2 place(s) in the changed files are outside Effect, before 3 ",
    );
    expect(passed.output.match(/^ {2}\S+/gmu)).toEqual(["  src/a.ts:1"]);
  });

  test("refuses another `throw`, also when the change converts something else", () => {
    const thrown = `${OLD_STYLE["no-throw-outside-try"]}\n`;
    using box = repository({ "src/a.ts": two, "src/b.ts": thrown });
    box.write({ "src/a.ts": thrown });
    const { exitCode, output } = box.cli(["ratchet"]);
    expect(exitCode).toBe(1);
    expect(output).toContain(
      "FAIL effect-ratchet: 1 place(s) in the changed files are outside Effect, before 2",
    );
    expect(output).toContain("`throw` statements: 1, before 0.");
    expect(output).toContain(
      "src/a.ts:1 This `throw` has no typed error. Make the function an Effect that fails with a `Schema.TaggedError`.",
    );

    box.git("rm", "-qf", "src/b.ts");
    expect(box.cli(["ratchet"]).exitCode).toBe(0);
    box.git("checkout", "-q", "HEAD", "--", "src/a.ts");
    expect(box.cli(["ratchet"]).exitCode).toBe(0);
  });

  test("compares a pull request with the main that GitHub merged it into", () => {
    using box = repository({ "src/a.ts": two });
    const fewer = box.pullRequest({ "src/a.ts": one });
    box.git("update-ref", "-d", "refs/remotes/origin/main");
    expect(box.cli(["ratchet"], fewer).output).toContain("PASS");
    box.git("branch", "-q", "-D", "topic");
    const more = box.pullRequest({ "src/b.ts": one });
    const failed = box.cli(["ratchet"], more);
    expect(failed.exitCode).toBe(1);
    expect(failed.output).toContain("  src/b.ts:1 ");
  });

  test("compares the whole repository in a hook that works in a subfolder", () => {
    using box = repository({ "packages/a/a.ts": one, "packages/b/b.ts": two });
    box.write({ "packages/a/a.ts": two });
    // Git sets GIT_DIR for a hook in a linked worktree.
    const hook = box.run(
      [
        "bash",
        "-c",
        'cd packages/a && "$0" --no-env-file "$1" ratchet',
        process.execPath,
        BIN,
      ],
      { GIT_DIR: path.join(box.root, ".git") },
    );
    expect(hook.exitCode).toBe(1);
    expect(hook.output).toContain("  packages/a/a.ts:2 ");
  });

  test("needs a commit to compare with", () => {
    using box = repository({ "src/a.ts": one });
    box.git("update-ref", "-d", "refs/remotes/origin/main");
    const ran = box.cli(["ratchet"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain("There is no commit to compare with");
  });

  test("leaves out other people's code and files with a reason", () => {
    using box = repository({
      [RATCHET_FILE]: JSON.stringify({
        ignore: ["vendor/**", "/*.ts"],
        exempt: { "src/preload.ts": "Runs before Effect can load." },
      }),
      "src/preload.ts": "export const a = 1;\n",
    });
    box.write({ "src/preload.ts": one, "vendor/a.ts": one, "a.ts": one });
    expect(box.cli(["ratchet"]).exitCode).toBe(0);
    expect(counts(box)).toEqual({});
  });

  test.each([
    ["JSON that is wrong", "{", "isn't valid"],
    ["an unknown field", '{ "files": {} }', "isn't valid"],
    ["an empty reason", '{ "exempt": { "src/a.ts": " " } }', "isn't valid"],
    [
      "a path that is gone",
      '{ "exempt": { "src/gone.ts": "Runs first." } }',
      "src/gone.ts, which is gone",
    ],
  ])("refuses settings with %s", (_, text, message) => {
    using box = repository({ [RATCHET_FILE]: text, "src/a.ts": one });
    const ran = box.cli(["ratchet"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain(message);
  });

  test.each(MISTAKES)(
    "fails for a file that the linter can't read, and lets a change repair it: %s",
    (mistake) => {
      using box = repository({ "src/a.ts": `${mistake}\n`, "src/b.ts": two });
      box.write({ "src/a.ts": "export const a = 1;\n" });
      expect(box.cli(["ratchet"]).exitCode).toBe(0);
      box.write({ "src/b.ts": `${two}${mistake}\n` });
      const ran = box.cli(["ratchet"]);
      expect(ran.exitCode).toBe(2);
      expect(ran.output).toContain("Oxlint couldn't check src/b.ts");
    },
  );

  test("fails when a glob leaves out every file", () => {
    using box = repository({ [RATCHET_FILE]: '{ "ignore": ["**/*.ts"] }' });
    box.write({ "src/a.ts": one });
    const ran = box.cli(["ratchet"]);
    expect(ran.exitCode).toBe(2);
    expect(ran.output).toContain("a glob under `ignore`");
  });

  test("checks the files whatever the linter should skip in a folder above its copies", () => {
    using box = repository({});
    box.write({ "src/a.ts": one });
    const copies = path.join(box.root, "local", "copies");
    fs.mkdirSync(copies, { recursive: true });
    fs.writeFileSync(path.join(box.root, "local", ".eslintignore"), "src\n");
    const ran = box.cli(["ratchet"], { TMPDIR: copies });
    expect(ran.exitCode).toBe(1);
    expect(ran.output).toContain("  src/a.ts:1 ");
  });

  test("reads a report of any size, with text in front of it", () => {
    using box = repository({
      "src/a.ts": Array.from(
        { length: 4_000 },
        (_, i) => `export async function a${String(i)}() {}\n`,
      ).join(""),
    });
    expect(counts(box)).toEqual({ "src/a.ts": 4_000 });
    const report = readReport(
      'Update {1.2.3} is out\n{ "diagnostics": [], "number_of_files": 1 }',
    );
    expect(Result.isSuccess(report)).toBe(true);
  });

  test("compares batches with multi-byte UTF-8 files, added files, and filenames containing spaces", () => {
    using box = repository({
      "src/utf8.ts": `// åøæ … 🚀\n${one}`,
      "src/after.ts": `${one}`,
      "src/with space.ts": `${one}`,
    });
    box.write({
      "src/utf8.ts": `// åøæ … 🚀\n${one}export const x = 1;\n`,
      "src/after.ts": `${one}export const y = 2;\n`,
      "src/with space.ts": `${one}export const z = 3;\n`,
      "src/added.ts": "export const fresh = 1;\n",
    });
    const ok = box.cli(["ratchet"]);
    expect(ok.exitCode, ok.output).toBe(0);
    expect(ok.output).toContain(
      "3 place(s) in the changed files are outside Effect, before 3",
    );

    box.write({ "src/after.ts": two });
    const bad = box.cli(["ratchet"]);
    expect(bad.exitCode, bad.output).toBe(1);
    expect(bad.output).toContain(
      "4 place(s) in the changed files are outside Effect, before 3",
    );
  });
});
