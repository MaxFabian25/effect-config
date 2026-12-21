import * as path from "node:path";
import { defineRule } from "@oxlint/plugins";
import { isInsideAnyEffectCallback } from "../shared/effect-callbacks.ts";

import type { ESTree } from "@oxlint/plugins";

const DEFAULT_SCOPED_DIRS = ["src"] as const;

function toRepoRelativePath(cwd: string, filename: string): string {
  const rel =
    cwd.length > 0 && path.isAbsolute(filename)
      ? path.relative(cwd, filename)
      : filename;
  return rel.replaceAll("\\", "/");
}

function isInsideScopedDir(
  cwd: string,
  filename: string,
  scopedDirs: readonly string[],
): boolean {
  const normalized = toRepoRelativePath(cwd, filename);
  if (normalized.startsWith("../") || normalized === "..") {
    return false;
  }
  for (const dir of scopedDirs) {
    const clean = dir.replaceAll(/^\/+|\/+$/gu, "");
    if (clean.length === 0) continue;
    if (
      normalized.startsWith(`${clean}/`) ||
      normalized.includes(`/${clean}/`)
    ) {
      return true;
    }
  }
  return false;
}

function isJsonParseCall(node: ESTree.CallExpression): boolean {
  const callee = node.callee;
  if (callee.type !== "MemberExpression") return false;
  if (callee.object.type !== "Identifier" || callee.object.name !== "JSON") {
    return false;
  }
  if (!callee.computed) {
    return (
      callee.property.type === "Identifier" && callee.property.name === "parse"
    );
  }
  return (
    callee.property.type === "Literal" && callee.property.value === "parse"
  );
}

/** Disallow raw JSON.parse inside src/** or inside any Effect callback. */
export const noRawJsonParseRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow raw JSON.parse(...) inside src/** or inside Effect callbacks so JSON boundaries decode through Schema.fromJsonString.",
    },
    messages: {
      rawJsonParse:
        "Avoid raw `JSON.parse(...)` in `src/` or Effect callbacks because it bypasses Schema validation and throws an untyped SyntaxError. Use `Schema.decodeUnknownEffect(Schema.fromJsonString(...))` or `Schema.decodeUnknownSync(Schema.fromJsonString(...))` instead.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonParseCall(node)) return;
        const inSrc = isInsideScopedDir(
          context.cwd,
          context.filename,
          DEFAULT_SCOPED_DIRS,
        );
        if (!inSrc && !isInsideAnyEffectCallback(node)) return;
        context.report({
          node,
          messageId: "rawJsonParse",
        });
      },
    };
  },
});
