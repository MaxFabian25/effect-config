import { defineConfig } from "vite-plus";
import { cachedTests } from "./src/cached-tests.ts";

export default defineConfig(
  cachedTests(
    {
      test: {
        include: ["**/*{.,_}{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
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
