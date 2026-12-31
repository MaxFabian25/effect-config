import { defineRule } from "@oxlint/plugins";
import { isPiped } from "../../shared/names.ts";
import { getEffectMemberName } from "../shared/effect-callbacks.ts";

import type { ESTree } from "@oxlint/plugins";

const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]sx?)$/u;
const RUN_METHODS = new Set<string>(["runPromise", "runSync"]);
const LIFECYCLE_HOOKS = new Set<string>([
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach",
]);
const VITEST_SOURCES = new Set<string>([
  "vitest",
  "vite-plus/test",
  "@effect/vitest",
]);

function isTestFile(filename: string): boolean {
  return TEST_FILE_RE.test(filename.replaceAll("\\", "/"));
}

function getRootIdentifierName(node: ESTree.Node): string | undefined {
  let current: ESTree.Node = node;
  while (true) {
    if (current.type === "Identifier") return current.name;
    if (current.type === "MemberExpression") {
      current = current.object;
      continue;
    }
    if (current.type === "CallExpression") {
      current = current.callee;
      continue;
    }
    return undefined;
  }
}

function isInsideTestCaseCallback(node: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (
      (current.type === "FunctionExpression" ||
        current.type === "ArrowFunctionExpression") &&
      current.parent?.type === "CallExpression" &&
      current.parent.arguments.includes(current)
    ) {
      const rootName = getRootIdentifierName(current.parent.callee);
      if (rootName !== undefined) {
        if (LIFECYCLE_HOOKS.has(rootName)) {
          return false;
        }
        if (rootName === "test" || rootName === "it") {
          return true;
        }
      }
    }
    current = current.parent;
  }
  return false;
}

/** Disallow Effect.runPromise and Effect.runSync inside test/it callbacks in Vitest test files. */
export const noRunPromiseInEffectTestRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow running an Effect with Effect.runPromise or Effect.runSync, called or at the end of a pipe, inside test(...) / it(...) callbacks in Vitest test files; use @effect/vitest it.effect / it.live instead. Scoped to files importing vitest, vite-plus/test, or @effect/vitest (excludes native bun:test files).",
    },
    messages: {
      manualEffectRunInTest:
        "Avoid calling `Effect.{{method}}` inside a Vitest test callback. Use `it.effect` or `it.live` from `@effect/vitest` instead.",
    },
  },
  createOnce(context) {
    let hasVitestImport = false;

    return {
      Program(program) {
        hasVitestImport = false;
        for (const stmt of program.body) {
          if (
            stmt.type === "ImportDeclaration" &&
            VITEST_SOURCES.has(stmt.source.value)
          ) {
            hasVitestImport = true;
            break;
          }
        }
      },
      MemberExpression(node) {
        if (!hasVitestImport) return;
        if (!isTestFile(context.filename)) return;
        const method = getEffectMemberName(node);
        if (method === undefined || !RUN_METHODS.has(method)) return;
        const isCalled =
          node.parent.type === "CallExpression" && node.parent.callee === node;
        if (!isCalled && !isPiped(node)) return;
        if (!isInsideTestCaseCallback(node)) return;
        context.report({
          node,
          messageId: "manualEffectRunInTest",
          data: { method },
        });
      },
    };
  },
});
