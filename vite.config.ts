import { defineConfig } from "vite-plus";
import { cachedTests } from "./src/cached-tests.ts";
import { bunVitest } from "./src/vitest.ts";

export default defineConfig(
  cachedTests(bunVitest(), {
    folder: import.meta.dirname,
    // Vite+ can't record files inside a task that it already records.
    alwaysRun: ["tests/cached-tests.test.ts"],
  }),
);
