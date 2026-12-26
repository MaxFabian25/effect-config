import { defineRule } from "@oxlint/plugins";

const DISABLE_DIRECTIVE_RE =
  /^\s*(oxlint|eslint)-disable(?:-next-line|-line)?(?:\s+([\s\S]*))?$/u;

const REASON_SEPARATOR_RE = /(?:^|\s)--\s+\S/u;

/** Require every lint-disable directive comment to include a `-- <reason>` justification. */
export const requireDisableCommentReasonRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require every oxlint-disable or eslint-disable directive comment to explain why the suppression is necessary after `--`.",
    },
    messages: {
      missingReason:
        "Lint suppression comment is missing a justification. Append `-- <reason>` explaining why following the rule would be wrong here.",
    },
  },
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const match = DISABLE_DIRECTIVE_RE.exec(comment.value);
          if (match === null) continue;
          const rest = match[2] ?? "";
          if (REASON_SEPARATOR_RE.test(rest)) continue;
          context.report({
            loc: comment.loc,
            messageId: "missingReason",
          });
        }
      },
    };
  },
});
