import { eslintCompatPlugin } from "@oxlint/plugins";
import { noChainedTypeAssertionsRule } from "./rules/no-chained-type-assertions.ts";
import { noCloudSdkInSrcRule } from "./rules/no-cloud-sdk-in-src.ts";
import { requireDisableCommentReasonRule } from "./rules/require-disable-comment-reason.ts";
import { requireSafetyCommentForTypeAssertionRule } from "./rules/require-safety-comment-for-type-assertion.ts";
import { noManualEffectErrorTagRule } from "./effect/rules/no-manual-effect-error-tag.ts";
import { noManualTagComparisonRule } from "./effect/rules/no-manual-tag-comparison.ts";
import { noManualTaggedConstructionRule } from "./effect/rules/no-manual-tagged-construction.ts";
import { preferEffectMatchRule } from "./effect/rules/prefer-effect-match.ts";
import { requireExcessPropertyErrorRule } from "./effect/rules/require-excess-property-error.ts";
import { requireTryPromiseAbortSignalRule } from "./effect/rules/require-try-promise-abort-signal.ts";

export default eslintCompatPlugin({
  meta: {
    name: "anti-slop",
  },
  rules: {
    "no-chained-type-assertions": noChainedTypeAssertionsRule,
    "no-cloud-sdk-in-src": noCloudSdkInSrcRule,
    "require-disable-comment-reason": requireDisableCommentReasonRule,
    "require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
    "no-manual-effect-error-tag": noManualEffectErrorTagRule,
    "no-manual-tag-comparison": noManualTagComparisonRule,
    "no-manual-tagged-construction": noManualTaggedConstructionRule,
    "prefer-effect-match": preferEffectMatchRule,
    "require-excess-property-error": requireExcessPropertyErrorRule,
    "require-try-promise-abort-signal": requireTryPromiseAbortSignalRule,
  },
});
