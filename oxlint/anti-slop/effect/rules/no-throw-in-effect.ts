import { defineRule } from "@oxlint/plugins";
import { effectThatRuns } from "../shared/effect-callbacks.ts";

/** Disallow `throw` in every function that a call into Effect runs, where it becomes an untyped defect. */
export const noThrowInEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow ThrowStatement in a function that a call into Effect runs, such as Effect.gen, Effect.forEach or Stream.map, so failures stay in the typed error channel.",
    },
    messages: {
      throwInEffect:
        "Throwing directly inside `{{name}}` creates an untyped Defect instead of a typed failure. Return `yield* new MyTaggedError(...)` or `Effect.fail(...)` with a `Schema.TaggedError` instead.",
    },
  },
  createOnce(context) {
    return {
      ThrowStatement(node) {
        const name = effectThatRuns(node);
        if (name === undefined) return;
        context.report({
          node,
          messageId: "throwInEffect",
          data: { name },
        });
      },
    };
  },
});
