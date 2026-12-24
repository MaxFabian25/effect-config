import type { ESTree } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { isInsideAnyEffectCallback } from "../shared/effect-callbacks.ts";

// Members of `Bun` that touch files, processes, the network or the clock.
const BUN_IO: ReadonlySet<string> = new Set([
  "$",
  "build",
  "connect",
  "file",
  "listen",
  "serve",
  "sleep",
  "sleepSync",
  "spawn",
  "spawnSync",
  "write",
]);

function bunIo(node: ESTree.Node): string | undefined {
  return node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "Bun" &&
    node.property.type === "Identifier" &&
    BUN_IO.has(node.property.name)
    ? node.property.name
    : undefined;
}

/** Disallow Bun's own input and output outside an Effect. */
export const noBunIoOutsideEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow Bun.file, Bun.spawn and similar calls outside an Effect callback, where their failures have no typed error.",
    },
    messages: {
      bunIoOutsideEffect:
        "`Bun.{{member}}` can fail outside an Effect. Use the Effect service for it, such as `FileSystem` or `ChildProcess`, or call it in `Effect.try` or `Effect.tryPromise`.",
    },
  },
  createOnce(context) {
    const check = (node: ESTree.Node, callee: ESTree.Node) => {
      const member = bunIo(callee);
      if (member === undefined || isInsideAnyEffectCallback(node)) return;
      context.report({
        node,
        messageId: "bunIoOutsideEffect",
        data: { member },
      });
    };
    return {
      CallExpression(node) {
        check(node, node.callee);
      },
      TaggedTemplateExpression(node) {
        check(node, node.tag);
      },
    };
  },
});
