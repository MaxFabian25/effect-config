import { defineRule } from "@oxlint/plugins";
import { getEnclosingEffectBodyForThrow } from "../shared/effect-callbacks.ts";

/** Disallow throwing directly inside Effect bodies where throws become untyped Defects. */
export const noThrowInEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ThrowStatement directly inside Effect bodies (Effect.gen, Effect.fn, Effect.sync, etc.) so failures stay in the typed error channel.",
    },
    messages: {
      throwInEffect:
        "Throwing directly inside `Effect.{{method}}` creates an untyped Defect instead of a typed failure. Return `yield* new MyTaggedError(...)` or `Effect.fail(...)` with a `Schema.TaggedError` instead.",
    },
  },
  createOnce(context) {
    return {
      ThrowStatement(node) {
        const method = getEnclosingEffectBodyForThrow(node);
        if (method === undefined) return;
        context.report({
          node,
          messageId: "throwInEffect",
          data: { method },
        });
      },
    };
  },
});
