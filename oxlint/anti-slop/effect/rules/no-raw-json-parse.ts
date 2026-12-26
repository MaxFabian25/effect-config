import { defineRule } from "@oxlint/plugins";
import { isInsideAnyEffectCallback } from "../shared/effect-callbacks.ts";
import { isInSrc } from "../../shared/in-src.ts";

import type { ESTree } from "@oxlint/plugins";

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
        if (
          !isInSrc(context.cwd, context.filename) &&
          !isInsideAnyEffectCallback(node)
        ) {
          return;
        }
        context.report({
          node,
          messageId: "rawJsonParse",
        });
      },
    };
  },
});
