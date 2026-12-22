#!/usr/bin/env bun
import * as fs from "node:fs/promises";
import { createRequire } from "node:module";
import * as path from "node:path";
import { Console, Effect, Schema } from "effect";

const ROOT = path.resolve(import.meta.dirname, "..");
const DIST = path.join(ROOT, "dist");
const doctorExternals = ["effect"];

class BuildError extends Schema.TaggedError<
  BuildError,
  { readonly brand: unique symbol }
>()("BuildError", {
  message: Schema.String,
}) {}

const buildEntry = Effect.fn("buildEntry")(function* (options: {
  readonly entrypoint: string;
  readonly outdir: string;
  readonly external: ReadonlyArray<string>;
  readonly executable?: boolean;
  readonly format?: "esm" | "cjs";
  readonly naming?: string;
}) {
  const result = yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- Bun.build accepts no AbortSignal
    try: () =>
      Bun.build({
        entrypoints: [path.join(ROOT, options.entrypoint)],
        outdir: path.join(DIST, options.outdir),
        target: "node",
        format: options.format ?? "esm",
        ...(options.naming !== undefined ? { naming: options.naming } : {}),
        external: [...options.external],
        minify: false,
        sourcemap: "none",
      }),
    catch: (error) =>
      new BuildError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  if (!result.success) {
    const details = result.logs.map((log) => log.message).join("\n");
    return yield* new BuildError({
      message: `Build failed for ${options.entrypoint}: ${details}`,
    });
  }
  for (const { path: outFile } of result.outputs) {
    const content = yield* Effect.tryPromise({
      try: (signal) => fs.readFile(outFile, { encoding: "utf8", signal }),
      catch: (error) =>
        new BuildError({
          message: error instanceof Error ? error.message : String(error),
        }),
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
      catch: (error) =>
        new BuildError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
    if (options.executable !== true) continue;
    yield* Effect.tryPromise({
      // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.chmod accepts no AbortSignal
      try: () => fs.chmod(outFile, 0o755),
      catch: (error) =>
        new BuildError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  }
});

const main = Effect.gen(function* () {
  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.rm accepts no AbortSignal
    try: () => fs.rm(DIST, { recursive: true, force: true }),
    catch: (error) =>
      new BuildError({
        message: error instanceof Error ? error.message : String(error),
      }),
  });
  yield* buildEntry({
    entrypoint: "oxlint/anti-slop/index.ts",
    outdir: "anti-slop",
    external: [],
  });
  yield* buildEntry({
    entrypoint: "src/bin.ts",
    outdir: ".",
    external: doctorExternals,
    executable: true,
  });
  yield* buildEntry({
    entrypoint: "src/doctor.ts",
    outdir: ".",
    external: doctorExternals,
  });
  yield* buildEntry({
    entrypoint: "src/boundaries.ts",
    outdir: ".",
    external: ["effect"],
  });
  yield* buildEntry({
    entrypoint: "src/module-boundaries.ts",
    outdir: ".",
    external: ["effect"],
  });
  yield* buildEntry({
    entrypoint: "src/module-boundaries-bin.ts",
    outdir: ".",
    external: ["effect"],
    executable: true,
  });
  yield* buildEntry({
    entrypoint: "src/docs.ts",
    outdir: ".",
    external: ["effect"],
  });
  yield* buildEntry({
    entrypoint: "src/github.ts",
    outdir: ".",
    external: ["effect"],
  });
  yield* buildEntry({
    entrypoint: "src/vitest.ts",
    outdir: ".",
    external: ["vite-plus", "vite-plus/test/node"],
  });
  yield* buildEntry({
    entrypoint: "src/run-tests.ts",
    outdir: ".",
    external: [],
    executable: true,
  });
  yield* buildEntry({
    entrypoint: "src/effect-tsgo.ts",
    outdir: ".",
    external: [],
    executable: true,
  });
  yield* buildEntry({
    entrypoint: "src/effect-tsgo-guard.ts",
    outdir: ".",
    external: [],
    format: "cjs",
    naming: "[name].cjs",
  });
  const requireFromHere = createRequire(import.meta.url);
  const tsgoDir = path.dirname(
    requireFromHere.resolve("@effect/tsgo/package.json"),
  );
  const tsgoOutDir = path.join(DIST, "effect-tsgo");
  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.mkdir accepts no AbortSignal
    try: () => fs.mkdir(tsgoOutDir, { recursive: true }),
    catch: (error) =>
      new BuildError({
        message: error instanceof Error ? error.message : String(error),
      }),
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
      catch: (error) =>
        new BuildError({
          message: error instanceof Error ? error.message : String(error),
        }),
    });
  }
  yield* Console.log(
    "Built dist/ JS artifacts for Node, Bun, and editor LSPs.",
  );
});

await Effect.runPromise(main);
