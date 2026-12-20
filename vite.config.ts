import { defineConfig } from "vite-plus";
import { ForksPoolWorker } from "vite-plus/test/node";
import { cachedTests } from "./src/cached-tests.ts";

const bunTests = "**/*[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
  /[a-z]/g,
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);

const callerMode = process.env["BUN_TEST_CALLER_MODE"];
const options =
  process.env[callerMode === undefined ? "BUN_OPTIONS" : "BUN_TEST_OPTIONS"];
const files = /(?:^|\s)["']?--(?:no-)?env-file(?:=|["']?(?:\s|$))/.test(
  options ?? "",
)
  ? []
  : ["--env-file=.env", "--env-file=.env.test", "--env-file=.env.test.local"];

export default defineConfig(
  cachedTests(
    {
      envDir: false,
      oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
      test: {
        // test.env would overwrite changes made by Bun preloads.
        pool: {
          name: "bun",
          createPoolWorker(worker) {
            const env = { ...worker.env };
            if (callerMode !== undefined) {
              env["NODE_ENV"] = callerMode;
              if (options === undefined) delete env["BUN_OPTIONS"];
              else env["BUN_OPTIONS"] = options;
              delete env["BUN_TEST_OPTIONS"];
              delete env["BUN_TEST_CALLER_MODE"];
            }
            return new ForksPoolWorker({ ...worker, env });
          },
        },
        execArgv: files,
        include: [bunTests],
        exclude: ["**/node_modules/**", "**/.*/**"],
        testTimeout: 30_000,
        hookTimeout: 30_000,
      },
    },
    {
      folder: import.meta.dirname,
      // Vite+ can't record files inside a task that it already records.
      alwaysRun: ["tests/cached-tests.test.ts"],
    },
  ),
);
