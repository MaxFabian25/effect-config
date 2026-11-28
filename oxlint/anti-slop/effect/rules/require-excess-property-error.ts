import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const DECODE_METHODS = new Set([
  "decode",
  "decodeSync",
  "decodeEffect",
  "decodePromise",
  "decodeOption",
  "decodeExit",
  "decodeUnknown",
  "decodeUnknownSync",
  "decodeUnknownEffect",
  "decodeUnknownPromise",
  "decodeUnknownOption",
  "decodeUnknownExit",
]);

function isSchemaDecodeCall(node: ESTree.CallExpression): string | undefined {
  const callee = node.callee;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Schema" &&
    callee.property.type === "Identifier" &&
    DECODE_METHODS.has(callee.property.name)
  ) {
    return callee.property.name;
  }
  return undefined;
}

function hasOnExcessPropertyError(arg: ESTree.Node | undefined): boolean {
  if (arg === undefined || arg.type !== "ObjectExpression") {
    return false;
  }
  for (const prop of arg.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const isExcessKey =
      (prop.key.type === "Identifier" &&
        prop.key.name === "onExcessProperty") ||
      (prop.key.type === "Literal" && prop.key.value === "onExcessProperty");
    if (!isExcessKey) continue;
    if (prop.value.type === "Literal" && prop.value.value === "error") {
      return true;
    }
  }
  return false;
}

/** Require Schema.decode* calls to pass `{ onExcessProperty: "error" }` so excess keys are not silently stripped. */
export const requireExcessPropertyErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        'Require Schema.decode* and Schema.decodeUnknown* calls to pass `{ onExcessProperty: "error" }` instead of silently stripping unknown keys.',
    },
    messages: {
      missingOnExcessProperty:
        'Schema.{{method}} silently strips unknown keys by default. Pass `{ onExcessProperty: "error" }` (or document why excess properties should be stripped).',
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        const method = isSchemaDecodeCall(node);
        if (method === undefined) return;

        // Form 1: Schema.decodeUnknownSync(MySchema, { onExcessProperty: "error" })
        if (hasOnExcessPropertyError(node.arguments[1])) {
          return;
        }

        // Form 2: Schema.decodeEffect(MySchema)(input, { onExcessProperty: "error" })
        const parent = node.parent;
        if (
          parent.type === "CallExpression" &&
          parent.callee === node &&
          hasOnExcessPropertyError(parent.arguments[1])
        ) {
          return;
        }

        context.report({
          node,
          messageId: "missingOnExcessProperty",
          data: { method },
        });
      },
    };
  },
});
