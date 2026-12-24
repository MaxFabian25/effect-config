import { defineRule } from "@oxlint/plugins";
import { isInsideEffectTry } from "../shared/effect-callbacks.ts";

/** Disallow every `throw` except in an `Effect.try` callback that catches it. */
export const noThrowOutsideTryRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ThrowStatement outside the `try` callback of Effect.try or Effect.tryPromise, so every failure has a typed error.",
    },
    messages: {
      throwOutsideTry:
        "This `throw` has no typed error. Make the function an Effect that fails with a `Schema.TaggedError`.",
    },
  },
  createOnce(context) {
    return {
      ThrowStatement(node) {
        if (isInsideEffectTry(node)) return;
        context.report({ node, messageId: "throwOutsideTry" });
      },
    };
  },
});
