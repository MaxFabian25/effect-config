#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";
import { makePairs } from "./pairs.ts";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");

class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", {
  message: Schema.String,
}) {}

function toBuildError(error: unknown): BuildError {
  // A failed Bun.build says only "Bundle failed" and keeps the reasons in `errors`.
  if (error instanceof AggregateError) {
    return new BuildError({
      message: error.errors.map((cause) => Bun.inspect(cause)).join("\n"),
    });
  }
  return new BuildError({
    message: error instanceof Error ? error.message : String(error),
  });
}

interface Entry {
  readonly entrypoint: string;
  readonly outdir?: string;
  readonly external?: ReadonlyArray<string>;
  readonly executable?: boolean;
  readonly format?: "esm" | "cjs";
  readonly naming?: string;
}

const ENTRIES: ReadonlyArray<Entry> = [
  {
    entrypoint: "oxlint/anti-slop/index.ts",
    outdir: "anti-slop",
    external: [],
  },
  { entrypoint: "src/bin.ts", executable: true },
  { entrypoint: "src/doctor.ts" },
  { entrypoint: "src/boundaries.ts" },
  { entrypoint: "src/module-boundaries.ts" },
  { entrypoint: "src/module-boundaries-bin.ts", executable: true },
  { entrypoint: "src/docs.ts" },
  { entrypoint: "src/github.ts" },
  { entrypoint: "src/vitest.ts", external: ["vite-plus"] },
  { entrypoint: "src/run-tests.ts", external: [], executable: true },
  { entrypoint: "src/effect-tsgo.ts", external: [], executable: true },
  {
    entrypoint: "src/effect-tsgo-guard.ts",
    external: [],
    format: "cjs",
    naming: "[name].cjs",
  },
];

const buildEntry = Effect.fn("buildEntry")(function* (options: Entry) {
  const result = yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- Bun.build accepts no AbortSignal
    try: () =>
      Bun.build({
        entrypoints: [path.join(ROOT, options.entrypoint)],
        outdir: path.join(DIST, options.outdir ?? "."),
        target: "node",
        format: options.format ?? "esm",
        ...(options.naming !== undefined ? { naming: options.naming } : {}),
        external: [...(options.external ?? ["effect"])],
        minify: false,
        sourcemap: "none",
      }),
    catch: toBuildError,
  });
  for (const { path: outFile } of result.outputs) {
    const content = yield* Effect.tryPromise({
      try: (signal) => fs.readFile(outFile, { encoding: "utf8", signal }),
      catch: toBuildError,
    });
    // An entry that starts with `#!/usr/bin/env bun` gets the line `// @bun`. Bun then
    // reads the file as Latin-1, which breaks characters such as `…`.
    const portable = content.replace(/^(#!.*\n)?\/\/ @bun.*\n/u, "$1");
    const text =
      options.executable === true
        ? `#!/usr/bin/env node\n${portable.replace(/^#!.*\n/u, "")}`
        : portable;
    yield* Effect.tryPromise({
      try: (signal) =>
        fs.writeFile(outFile, text, {
          encoding: "utf8",
          signal,
        }),
      catch: toBuildError,
    });
    if (options.executable !== true) continue;
    yield* Effect.tryPromise({
      // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.chmod accepts no AbortSignal
      try: () => fs.chmod(outFile, 0o755),
      catch: toBuildError,
    });
  }
});

const main = Effect.gen(function* () {
  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.rm accepts no AbortSignal
    try: () => fs.rm(DIST, { recursive: true, force: true }),
    catch: toBuildError,
  });
  yield* Effect.forEach(ENTRIES, buildEntry, {
    concurrency: 1,
    discard: true,
  });
  const requireFromHere = createRequire(import.meta.url);
  const tsgoDir = path.dirname(
    requireFromHere.resolve("@effect/tsgo/package.json"),
  );
  const tsgoOutDir = path.join(DIST, "effect-tsgo");
  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.mkdir accepts no AbortSignal
    try: () => fs.mkdir(tsgoOutDir, { recursive: true }),
    catch: toBuildError,
  });
  for (const [srcRel, destName] of [
    ["oxlint-presets/recommended.json", "recommended.json"],
    ["oxlint-schema.json", "oxlint-schema.json"],
    ["schema.json", "schema.json"],
  ] as const) {
    yield* Effect.tryPromise({
      // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.copyFile accepts no AbortSignal
      try: () =>
        fs.copyFile(
          path.join(tsgoDir, srcRel),
          path.join(tsgoOutDir, destName),
        ),
      catch: toBuildError,
    });
  }
  const workflows = path.join(ROOT, ".github", "workflows");
  const [source = "", extra = ""] = yield* Effect.forEach(
    [
      path.join(workflows, "effect-verify.yml"),
      path.join(import.meta.dirname, "effect-verify-pairs.yml"),
    ],
    (file) =>
      Effect.tryPromise({
        try: (signal) => fs.readFile(file, { encoding: "utf8", signal }),
        catch: toBuildError,
      }),
    { concurrency: 2 },
  );
  const pairs = yield* Effect.fromResult(makePairs(source, extra)).pipe(
    Effect.mapError(toBuildError),
  );
  yield* Effect.tryPromise({
    try: (signal) =>
      fs.writeFile(path.join(workflows, "effect-verify-pairs.yml"), pairs, {
        encoding: "utf8",
        signal,
      }),
    catch: toBuildError,
  });
  yield* Console.log(
    "Built dist/ JS artifacts for Node, Bun, and editor LSPs.",
  );
});

await Effect.runPromise(main);
