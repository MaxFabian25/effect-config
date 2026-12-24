import { defineRule } from "@oxlint/plugins";
import type { ESTree } from "@oxlint/plugins";

/** Disallow every `async` function, whose promise can fail without a typed error. */
export const noAsyncFunctionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow `async` functions, so every failure has a typed error and every wait can be interrupted.",
    },
    messages: {
      asyncFunction:
        "This `async` function fails without a typed error. Make it an Effect, for example with `Effect.fn` or `Effect.gen`.",
    },
  },
  createOnce(context) {
    const check = (node: ESTree.Function | ESTree.ArrowFunctionExpression) => {
      if (node.async) context.report({ node, messageId: "asyncFunction" });
    };
    return {
      ArrowFunctionExpression: check,
      FunctionDeclaration: check,
      FunctionExpression: check,
    };
  },
});
