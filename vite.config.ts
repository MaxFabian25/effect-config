import { defineConfig } from "vite-plus";
import { cachedTests } from "./src/cached-tests.ts";

export default defineConfig(
  cachedTests(
    {
      test: {
        include: ["tests/**/*.test.ts"],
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
