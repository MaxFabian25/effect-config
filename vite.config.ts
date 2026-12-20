import { defineConfig } from "vite-plus";
import { cachedTests } from "./src/cached-tests.ts";

const bunTests = "**/*[._]{test,spec}.{ts,tsx,mts,cts,js,jsx,mjs,cjs}".replace(
  /[a-z]/g,
  (letter) => `[${letter}${letter.toUpperCase()}]`,
);

export default defineConfig(
  cachedTests(
    {
      oxc: { include: /\.([cm]?ts|[jt]sx)$/ },
      test: {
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
