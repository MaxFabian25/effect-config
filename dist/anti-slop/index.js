// node_modules/@oxlint/plugins/index.js
function defineRule(rule) {
  return rule;
}
var EMPTY_VISITOR = {};
function eslintCompatPlugin(plugin) {
  if (typeof plugin != "object" || !plugin)
    throw Error("Plugin must be an object");
  let { rules } = plugin;
  if (typeof rules != "object" || !rules)
    throw Error("Plugin must have an object as `rules` property");
  let afterHooksState = new AfterHooksState;
  for (let ruleName in rules)
    Object.hasOwn(rules, ruleName) && convertRule(rules[ruleName], afterHooksState);
  return plugin;
}
var AfterHooksState = class {
  resetFunctions = [];
  pendingStates = [];
  pendingCount = 0;
  lintFinishedCount = 0;
  resetIsScheduled = false;
  sourceCode = null;
  resetMicrotask = this.resetMicrotaskImpl.bind(this);
  registerResetFunction(reset) {
    let { pendingStates } = this, index = pendingStates.length;
    return pendingStates.push(0), this.resetFunctions.push(reset), index;
  }
  ruleFinished() {
    this.lintFinishedCount++, this.lintFinishedCount === this.pendingCount && this.reset(false);
  }
  reset(ignoreErrors) {
    this.pendingCount;
    let { resetFunctions, pendingStates } = this, hooksLen = pendingStates.length, hasError = false, error;
    for (let i = 0;i < hooksLen; i++)
      if (pendingStates[i] !== 0) {
        pendingStates[i] = 0;
        try {
          resetFunctions[i]();
        } catch (e) {
          hasError === false && (hasError = true, error = e);
        }
      }
    if (this.pendingCount = 0, this.lintFinishedCount = 0, this.sourceCode = null, hasError === true && ignoreErrors === false)
      throw error;
  }
  scheduleReset() {
    queueMicrotask(this.resetMicrotask), this.resetIsScheduled = true;
  }
  resetMicrotaskImpl() {
    this.resetIsScheduled = false, this.pendingCount !== 0 && this.reset(true);
  }
};
function convertRule(rule, afterHooksState) {
  if (typeof rule != "object" || !rule)
    throw Error("Rule must be an object");
  if ("create" in rule)
    return;
  let context = null, visitor, beforeHook, setupAfterHook;
  rule.create = (eslintContext) => {
    context === null && ({ context, visitor, beforeHook, setupAfterHook } = createContextAndVisitor(rule, afterHooksState));
    let eslintFileContext = Object.getPrototypeOf(eslintContext);
    if (setupAfterHook !== null) {
      let { sourceCode } = eslintFileContext;
      afterHooksState.sourceCode !== sourceCode && (afterHooksState.sourceCode = sourceCode, afterHooksState.pendingCount !== 0 && afterHooksState.reset(true));
    }
    return Object.defineProperties(context, {
      id: { value: eslintContext.id },
      options: { value: eslintContext.options },
      report: { value: eslintContext.report }
    }), Object.setPrototypeOf(context, eslintFileContext), beforeHook !== null && beforeHook() === false ? EMPTY_VISITOR : (setupAfterHook !== null && (setupAfterHook(eslintFileContext.sourceCode.ast), afterHooksState.resetIsScheduled === false && afterHooksState.scheduleReset()), visitor);
  };
}
var FILE_CONTEXT = Object.freeze({
  get filename() {
    throw Error("Cannot access `context.filename` in `createOnce`");
  },
  getFilename() {
    throw Error("Cannot call `context.getFilename` in `createOnce`");
  },
  get physicalFilename() {
    throw Error("Cannot access `context.physicalFilename` in `createOnce`");
  },
  getPhysicalFilename() {
    throw Error("Cannot call `context.getPhysicalFilename` in `createOnce`");
  },
  get cwd() {
    throw Error("Cannot access `context.cwd` in `createOnce`");
  },
  getCwd() {
    throw Error("Cannot call `context.getCwd` in `createOnce`");
  },
  get sourceCode() {
    throw Error("Cannot access `context.sourceCode` in `createOnce`");
  },
  getSourceCode() {
    throw Error("Cannot call `context.getSourceCode` in `createOnce`");
  },
  get languageOptions() {
    throw Error("Cannot access `context.languageOptions` in `createOnce`");
  },
  get settings() {
    throw Error("Cannot access `context.settings` in `createOnce`");
  },
  extend(extension) {
    return Object.freeze(Object.assign(Object.create(this), extension));
  },
  get parserOptions() {
    throw Error("Cannot access `context.parserOptions` in `createOnce`");
  },
  get parserPath() {
    throw Error("Cannot access `context.parserPath` in `createOnce`");
  }
});
function createContextAndVisitor(rule, afterHooksState) {
  let { createOnce } = rule;
  if (createOnce == null)
    throw Error("Rules must define either a `create` or `createOnce` method");
  if (typeof createOnce != "function")
    throw Error("Rule `createOnce` property must be a function");
  let context = Object.create(FILE_CONTEXT, {
    id: {
      value: null,
      enumerable: true,
      configurable: true
    },
    options: {
      value: null,
      enumerable: true,
      configurable: true
    },
    report: {
      value() {
        throw Error("Cannot report errors in `createOnce`");
      },
      enumerable: true,
      configurable: true
    }
  }), { before: beforeHook, after: afterHook, ...visitor } = createOnce.call(rule, context);
  if (beforeHook === undefined)
    beforeHook = null;
  else if (beforeHook !== null && typeof beforeHook != "function")
    throw Error("`before` property of visitor must be a function if defined");
  let setupAfterHook = null;
  if (afterHook != null) {
    if (typeof afterHook != "function")
      throw Error("`after` property of visitor must be a function if defined");
    let program = null, ruleIndex = afterHooksState.registerResetFunction(() => {
      program = null, afterHook();
    });
    setupAfterHook = (ast) => {
      program = ast, afterHooksState.pendingStates[ruleIndex] = 1, afterHooksState.pendingCount++;
    };
    let onCodePathEnd = visitor.onCodePathEnd;
    visitor.onCodePathEnd = onCodePathEnd == null ? function(_codePath, node) {
      node === program && afterHooksState.ruleFinished();
    } : function(codePath, node) {
      onCodePathEnd.call(this, codePath, node), node === program && afterHooksState.ruleFinished();
    };
  }
  return {
    context,
    visitor,
    beforeHook,
    setupAfterHook
  };
}

// oxlint/anti-slop/rules/no-chained-type-assertions.ts
function isTypeAssertionExpression(node) {
  return node.type === "TSAsExpression" || node.type === "TSTypeAssertion";
}
function unwrapParenthesizedExpression(expression) {
  let current = expression;
  while (current.type === "ParenthesizedExpression") {
    current = current.expression;
  }
  return current;
}
function isConstAssertion(node) {
  const { typeAnnotation } = node;
  return typeAnnotation.type === "TSTypeReference" && typeAnnotation.typeName.type === "Identifier" && typeAnnotation.typeName.name === "const";
}
function isOutermostAssertionInChain(node) {
  let current = node;
  let parent = node.parent;
  while (parent.type === "ParenthesizedExpression" && parent.expression === current) {
    current = parent;
    parent = parent.parent;
  }
  return !isTypeAssertionExpression(parent) || parent.expression !== current;
}
function isForbiddenAssertionChain(node) {
  let assertionCount = 0;
  let hasNonConstAssertion = false;
  let current = node;
  while (isTypeAssertionExpression(current)) {
    assertionCount += 1;
    hasNonConstAssertion ||= !isConstAssertion(current);
    current = unwrapParenthesizedExpression(current.expression);
  }
  return assertionCount > 1 && hasNonConstAssertion;
}
var noChainedTypeAssertionsRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow chained TypeScript as and angle-bracket assertions, including parenthesized chains."
    },
    messages: {
      chained: "This assertion chain discards type evidence. Keep the original precise type, or parse untrusted input at its boundary before narrowing it."
    }
  },
  createOnce(context) {
    const checkTypeAssertion = (node) => {
      if (!isOutermostAssertionInChain(node) || !isForbiddenAssertionChain(node))
        return;
      context.report({ node, messageId: "chained" });
    };
    return {
      TSAsExpression: checkTypeAssertion,
      TSTypeAssertion: checkTypeAssertion
    };
  }
});

// oxlint/anti-slop/rules/no-cloud-sdk-in-src.ts
import * as path from "node:path";
var DEFAULT_VENDOR_PREFIXES = [
  "@aws-sdk/",
  "@azure/",
  "@cloudflare/",
  "cloudflare:",
  "@google-cloud/",
  "@vercel/",
  "@supabase/",
  "@alchemy.run/",
  "alchemy/"
];
var DEFAULT_VENDOR_EXACT = new Set(["alchemy"]);
var DEFAULT_SCOPED_DIRS = ["src"];
function toRepoRelativePath(cwd, filename) {
  const rel = cwd.length > 0 && path.isAbsolute(filename) ? path.relative(cwd, filename) : filename;
  return rel.replaceAll("\\", "/");
}
function isInsideScopedDir(cwd, filename, scopedDirs) {
  const normalized = toRepoRelativePath(cwd, filename);
  if (normalized.startsWith("../") || normalized === "..") {
    return false;
  }
  for (const dir of scopedDirs) {
    const clean = dir.replaceAll(/^\/+|\/+$/gu, "");
    if (clean.length === 0)
      continue;
    if (normalized.startsWith(`${clean}/`) || normalized.includes(`/${clean}/`)) {
      return true;
    }
  }
  return false;
}
function isVendorSpecifier(specifier) {
  if (DEFAULT_VENDOR_EXACT.has(specifier))
    return true;
  for (const prefix of DEFAULT_VENDOR_PREFIXES) {
    if (specifier.startsWith(prefix))
      return true;
  }
  return false;
}
var noCloudSdkInSrcRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow cloud-vendor and infrastructure SDK imports inside src/ so Universal Plug application code stays cloud-free."
    },
    messages: {
      vendorImport: 'Cloud or infrastructure SDK import "{{specifier}}" is disallowed inside `src/`. Keep cloud adapters in the composition root (such as `alchemy.run.ts` or `infra/`).'
    }
  },
  createOnce(context) {
    const checkSource = (node, specifier) => {
      if (!isInsideScopedDir(context.cwd, context.filename, DEFAULT_SCOPED_DIRS)) {
        return;
      }
      if (!isVendorSpecifier(specifier))
        return;
      context.report({
        node,
        messageId: "vendorImport",
        data: { specifier }
      });
    };
    return {
      ImportDeclaration(node) {
        if (typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ExportNamedDeclaration(node) {
        if (node.source !== null && typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ExportAllDeclaration(node) {
        if (typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      },
      ImportExpression(node) {
        if (node.source.type === "Literal" && typeof node.source.value === "string") {
          checkSource(node.source, node.source.value);
        }
      }
    };
  }
});

// oxlint/anti-slop/rules/require-disable-comment-reason.ts
var DISABLE_DIRECTIVE_RE = /^\s*(oxlint|eslint)-disable(?:-next-line|-line)?(?:\s+([\s\S]*))?$/u;
var REASON_SEPARATOR_RE = /(?:^|\s)--\s+\S/u;
var requireDisableCommentReasonRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require every oxlint-disable or eslint-disable directive comment to explain why the suppression is necessary after `--`."
    },
    messages: {
      missingReason: "Lint suppression comment is missing a justification. Append `-- <reason>` explaining why following the rule would be wrong here."
    }
  },
  createOnce(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const match = DISABLE_DIRECTIVE_RE.exec(comment.value);
          if (match === null)
            continue;
          const rest = match[2] ?? "";
          if (REASON_SEPARATOR_RE.test(rest))
            continue;
          context.report({
            loc: comment.loc,
            messageId: "missingReason"
          });
        }
      }
    };
  }
});

// oxlint/anti-slop/rules/require-safety-comment-for-type-assertion.ts
var DEFAULT_SAFETY_MARKERS = ["SAFETY"];
var commentOwnerKinds = new Set([
  "ExpressionStatement",
  "PropertyDefinition",
  "ReturnStatement",
  "ThrowStatement",
  "VariableDeclaration"
]);
function isConstAssertion2(node) {
  return node.typeAnnotation.type === "TSTypeReference" && node.typeAnnotation.typeName.type === "Identifier" && node.typeAnnotation.typeName.name === "const";
}
function configuredSafetyMarkers(option) {
  if (typeof option !== "object" || option === null || !("markers" in option)) {
    return DEFAULT_SAFETY_MARKERS;
  }
  const configured = option.markers;
  if (!Array.isArray(configured))
    return DEFAULT_SAFETY_MARKERS;
  const markers = configured.flatMap((marker) => typeof marker === "string" && marker.trim().length > 0 ? [marker.trim()] : []);
  return markers.length > 0 ? markers : DEFAULT_SAFETY_MARKERS;
}
function markerPattern(markers) {
  const alternation = markers.map((marker) => marker.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`)).join("|");
  return new RegExp(String.raw`(?:^|[^\p{L}\p{N}_])(?:${alternation})\s*:\s*\S`, "u");
}
function hasSafetyJustificationBefore(sourceCode, owner, assertion, pattern) {
  return sourceCode.getCommentsBefore(owner).some((comment) => comment.end <= assertion.start && pattern.test(comment.value));
}
function hasSafetyComment(sourceCode, node, pattern) {
  let current = node;
  while (true) {
    if (hasSafetyJustificationBefore(sourceCode, current, node, pattern))
      return true;
    if (commentOwnerKinds.has(current.type)) {
      const exportDeclaration = current.parent;
      return exportDeclaration.type === "ExportNamedDeclaration" && exportDeclaration.declaration === current && hasSafetyJustificationBefore(sourceCode, exportDeclaration, node, pattern);
    }
    if (current.parent.type === "Program")
      return false;
    current = current.parent;
  }
}
var requireSafetyCommentForTypeAssertionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require a nearby SAFETY comment for every TypeScript type assertion except const assertions."
    },
    messages: {
      missingSafetyComment: "This type assertion has no `{{marker}}:` justification. State the checked invariant immediately before the assertion or its containing statement."
    },
    schema: [
      {
        type: "object",
        properties: {
          markers: {
            type: "array",
            items: { type: "string", minLength: 1 },
            minItems: 1,
            uniqueItems: true
          }
        },
        additionalProperties: false
      }
    ],
    defaultOptions: [{ markers: ["SAFETY"] }]
  },
  createOnce(context) {
    const patterns = new Map;
    const checkAssertion = (node) => {
      if (isConstAssertion2(node))
        return;
      const markers = configuredSafetyMarkers(context.options?.[0]);
      const patternKey = markers.join("\x00");
      const pattern = patterns.get(patternKey) ?? markerPattern(markers);
      patterns.set(patternKey, pattern);
      if (hasSafetyComment(context.sourceCode, node, pattern))
        return;
      context.report({
        node,
        messageId: "missingSafetyComment",
        data: { marker: markers[0] ?? DEFAULT_SAFETY_MARKERS[0] }
      });
    };
    return {
      TSAsExpression: checkAssertion,
      TSTypeAssertion: checkAssertion
    };
  }
});

// oxlint/anti-slop/effect/shared/tagged-values.ts
var equalityOperators = new Set(["==", "===", "!=", "!=="]);
var broadEffectCatchMethods = new Set([
  "catch",
  "catchAll",
  "catchIf",
  "catchFilter"
]);
var isStringLiteral = (node) => node?.type === "Literal" && typeof node.value === "string";
var isTagMember = (node) => node?.type === "MemberExpression" && (!node.computed && node.property.type === "Identifier" && node.property.name === "_tag" || node.computed && isStringLiteral(node.property) && node.property.value === "_tag");
var tagMemberFromComparison = (node) => {
  if (!equalityOperators.has(node.operator))
    return;
  if (isTagMember(node.left) && isStringLiteral(node.right))
    return node.left;
  if (isTagMember(node.right) && isStringLiteral(node.left))
    return node.right;
  return;
};
var isBroadEffectCatchCall = (node) => node?.type === "CallExpression" && node.callee.type === "MemberExpression" && node.callee.object.type === "Identifier" && node.callee.object.name === "Effect" && !node.callee.computed && node.callee.property.type === "Identifier" && broadEffectCatchMethods.has(node.callee.property.name);
var isInsideBroadEffectHandler = (node) => {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionExpression") {
      return isBroadEffectCatchCall(current.parent) && current.parent.arguments.includes(current);
    }
    current = current.parent;
  }
  return false;
};
var propertyName = (property) => {
  if (!property.computed && property.key.type === "Identifier") {
    return property.key.name;
  }
  if (property.key.type === "Literal" && typeof property.key.value === "string") {
    return property.key.value;
  }
  return;
};
var isMatchPatternObject = (node) => {
  const call = node.parent;
  if (call?.type !== "CallExpression" || !call.arguments.includes(node)) {
    return false;
  }
  const callee = call.callee;
  return callee.type === "MemberExpression" && callee.object.type === "Identifier" && callee.object.name === "Match" && !callee.computed && callee.property.type === "Identifier" && (callee.property.name === "when" || callee.property.name === "not");
};

// oxlint/anti-slop/effect/rules/no-manual-tag-comparison.ts
var noManualTagComparisonRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Use Effect Match or Predicate helpers instead of manually branching on `_tag`."
    },
    messages: {
      manualComparison: "Use Match.tag/Match.tags for tagged-value branching, or Predicate.isTagged for a simple reusable predicate.",
      manualSwitch: "Use Match.value(value).pipe(Match.tag/Match.tags/Match.tagsExhaustive) or the tagged enum `$match` helper instead of switching on `_tag`."
    }
  },
  createOnce(context) {
    return {
      BinaryExpression(node) {
        if (tagMemberFromComparison(node) === undefined || isInsideBroadEffectHandler(node)) {
          return;
        }
        context.report({ node, messageId: "manualComparison" });
      },
      SwitchStatement(node) {
        if (!isTagMember(node.discriminant) || isInsideBroadEffectHandler(node)) {
          return;
        }
        context.report({ node, messageId: "manualSwitch" });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/no-manual-tagged-construction.ts
var noManualTaggedConstructionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Construct tagged values with their existing Effect constructor instead of writing `_tag` manually."
    },
    messages: {
      manualConstruction: "Use the existing Schema tagged `.make`, tagged class/error constructor, or Data.taggedEnum variant constructor instead of writing a literal `_tag` object."
    }
  },
  createOnce(context) {
    return {
      ObjectExpression(node) {
        if (isMatchPatternObject(node))
          return;
        const tag = node.properties.find((property) => property.type === "Property" && propertyName(property) === "_tag" && isStringLiteral(property.value));
        if (tag !== undefined) {
          context.report({ node: tag, messageId: "manualConstruction" });
        }
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/no-raw-json-parse.ts
import * as path2 from "node:path";

// oxlint/anti-slop/effect/shared/effect-callbacks.ts
var EFFECT_BODY_METHODS = new Set([
  "gen",
  "fn",
  "fnUntraced",
  "sync",
  "suspend",
  "map",
  "flatMap",
  "andThen",
  "tap"
]);
var EFFECT_TRY_METHODS = new Set([
  "try",
  "tryPromise"
]);
function getEffectMemberName(node) {
  if (node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" && node.object.name === "Effect" && node.property.type === "Identifier") {
    return node.property.name;
  }
  return;
}
function getPropertyKeyName(prop) {
  if (prop.computed)
    return;
  if (prop.key.type === "Identifier")
    return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  return;
}
function getEffectCallbackInfo(fn) {
  const parent = fn.parent;
  if (parent === null || parent === undefined)
    return;
  if (parent.type === "CallExpression" && parent.arguments.includes(fn)) {
    const directName = getEffectMemberName(parent.callee);
    if (directName !== undefined) {
      if (EFFECT_BODY_METHODS.has(directName)) {
        return { method: directName, role: "body" };
      }
      if (directName === "try" || directName === "tryPromise") {
        return { method: directName, role: "try" };
      }
    }
    if (parent.callee.type === "CallExpression") {
      const curriedName = getEffectMemberName(parent.callee.callee);
      if (curriedName === "fn") {
        return { method: "fn", role: "body" };
      }
    }
    return;
  }
  if (parent.type === "Property" && parent.value === fn && parent.parent?.type === "ObjectExpression" && parent.parent.parent?.type === "CallExpression") {
    const call = parent.parent.parent;
    const method = getEffectMemberName(call.callee);
    if (method === "try" || method === "tryPromise") {
      const key = getPropertyKeyName(parent);
      if (key === "try")
        return { method, role: "try" };
      if (key === "catch")
        return { method, role: "catch" };
    }
  }
  return;
}
function isInsideAnyEffectCallback(node) {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") {
      if (getEffectCallbackInfo(current) !== undefined) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}
var EFFECT_MODULES = new Set([
  "Channel",
  "Effect",
  "Layer",
  "Ref",
  "Schedule",
  "Sink",
  "Stream",
  "SubscriptionRef",
  "SynchronizedRef"
]);
function isEffectCall({ callee }) {
  return callee.type === "CallExpression" ? isEffectCall(callee) : callee.type === "MemberExpression" && callee.object.type === "Identifier" && EFFECT_MODULES.has(callee.object.name);
}
var isFunction = (node) => node.type === "ArrowFunctionExpression" || node.type === "FunctionDeclaration" || node.type === "FunctionExpression";
var HANDS_ON = /^(?:add|as|getAndSet|make|mock|provideService|push|set|setAndGet|succeed\w*|unshift)$/u;
var CHOOSES = /^(?:match|tags|tagsExhaustive|valueTags)$/u;
function calledName(call) {
  let { callee } = call;
  while (callee.type === "CallExpression")
    ({ callee } = callee);
  return callee.type === "MemberExpression" && callee.property.type === "Identifier" ? callee.property.name : undefined;
}
function fateOf(fn) {
  if (fn.type === "FunctionDeclaration")
    return "named";
  let node = fn;
  let isInObject = false;
  while (node.parent?.type === "ConditionalExpression" || node.parent?.type === "LogicalExpression" || node.parent?.type === "ObjectExpression" || node.parent?.type === "Property" || node.parent?.type === "TSAsExpression" || node.parent?.type === "TSSatisfiesExpression") {
    node = node.parent;
    isInObject ||= node.type === "ObjectExpression";
  }
  const { parent } = node;
  if (parent?.type === "NewExpression") {
    return isInObject ? "plain" : "callback";
  }
  if (parent?.type === "CallExpression") {
    const name = calledName(parent) ?? "";
    if (HANDS_ON.test(name))
      return "plain";
    if (isEffectCall(parent)) {
      return EFFECT_TRY_METHODS.has(name) ? "caught" : "effect";
    }
    return isInObject && !CHOOSES.test(name) ? "plain" : "callback";
  }
  return parent?.type === "VariableDeclarator" && !isInObject ? "named" : "plain";
}
function isInsideEffectCall(node) {
  let isNamed = false;
  let current = node;
  while (current !== null && current !== undefined) {
    if (isFunction(current)) {
      const fate = fateOf(current);
      if (fate === "plain")
        return false;
      if (fate === "caught" || fate === "effect" && !isNamed)
        return true;
      isNamed ||= fate === "named";
    }
    current = current.parent;
  }
  return false;
}
function isInsideEffectTry(node) {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if ((current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") && getEffectCallbackInfo(current)?.role === "try") {
      return true;
    }
    current = current.parent;
  }
  return false;
}
function getEnclosingEffectBodyForThrow(node) {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "FunctionDeclaration") {
      return;
    }
    if (current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") {
      const info = getEffectCallbackInfo(current);
      if (info !== undefined && (info.role === "body" || info.role === "catch")) {
        return info.method;
      }
      return;
    }
    current = current.parent;
  }
  return;
}

// oxlint/anti-slop/effect/rules/no-raw-json-parse.ts
var DEFAULT_SCOPED_DIRS2 = ["src"];
function toRepoRelativePath2(cwd, filename) {
  const rel = cwd.length > 0 && path2.isAbsolute(filename) ? path2.relative(cwd, filename) : filename;
  return rel.replaceAll("\\", "/");
}
function isInsideScopedDir2(cwd, filename, scopedDirs) {
  const normalized = toRepoRelativePath2(cwd, filename);
  if (normalized.startsWith("../") || normalized === "..") {
    return false;
  }
  for (const dir of scopedDirs) {
    const clean = dir.replaceAll(/^\/+|\/+$/gu, "");
    if (clean.length === 0)
      continue;
    if (normalized.startsWith(`${clean}/`) || normalized.includes(`/${clean}/`)) {
      return true;
    }
  }
  return false;
}
function isJsonParseCall(node) {
  const callee = node.callee;
  if (callee.type !== "MemberExpression")
    return false;
  if (callee.object.type !== "Identifier" || callee.object.name !== "JSON") {
    return false;
  }
  if (!callee.computed) {
    return callee.property.type === "Identifier" && callee.property.name === "parse";
  }
  return callee.property.type === "Literal" && callee.property.value === "parse";
}
var noRawJsonParseRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow raw JSON.parse(...) inside src/** or inside Effect callbacks so JSON boundaries decode through Schema.fromJsonString."
    },
    messages: {
      rawJsonParse: "Avoid raw `JSON.parse(...)` in `src/` or Effect callbacks because it bypasses Schema validation and throws an untyped SyntaxError. Use `Schema.decodeUnknownEffect(Schema.fromJsonString(...))` or `Schema.decodeUnknownSync(Schema.fromJsonString(...))` instead."
    }
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (!isJsonParseCall(node))
          return;
        const inSrc = isInsideScopedDir2(context.cwd, context.filename, DEFAULT_SCOPED_DIRS2);
        if (!inSrc && !isInsideAnyEffectCallback(node))
          return;
        context.report({
          node,
          messageId: "rawJsonParse"
        });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/no-run-promise-in-effect-test.ts
var TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]sx?)$/u;
var RUN_METHODS = new Set(["runPromise", "runSync"]);
var LIFECYCLE_HOOKS = new Set([
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach"
]);
var VITEST_SOURCES = new Set([
  "vitest",
  "vite-plus/test",
  "@effect/vitest"
]);
function isTestFile(filename) {
  return TEST_FILE_RE.test(filename.replaceAll("\\", "/"));
}
function getRootIdentifierName(node) {
  let current = node;
  while (true) {
    if (current.type === "Identifier")
      return current.name;
    if (current.type === "MemberExpression") {
      current = current.object;
      continue;
    }
    if (current.type === "CallExpression") {
      current = current.callee;
      continue;
    }
    return;
  }
}
function isInsideTestCaseCallback(node) {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if ((current.type === "FunctionExpression" || current.type === "ArrowFunctionExpression") && current.parent?.type === "CallExpression" && current.parent.arguments.includes(current)) {
      const rootName = getRootIdentifierName(current.parent.callee);
      if (rootName !== undefined) {
        if (LIFECYCLE_HOOKS.has(rootName)) {
          return false;
        }
        if (rootName === "test" || rootName === "it") {
          return true;
        }
      }
    }
    current = current.parent;
  }
  return false;
}
var noRunPromiseInEffectTestRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow calling Effect.runPromise or Effect.runSync inside test(...) / it(...) callbacks in Vitest test files; use @effect/vitest it.effect / it.live instead. Scoped to files importing vitest, vite-plus/test, or @effect/vitest (excludes native bun:test files)."
    },
    messages: {
      manualEffectRunInTest: "Avoid calling `Effect.{{method}}` inside a Vitest test callback. Use `it.effect` or `it.live` from `@effect/vitest` instead."
    }
  },
  createOnce(context) {
    let hasVitestImport = false;
    return {
      Program(program) {
        hasVitestImport = false;
        for (const stmt of program.body) {
          if (stmt.type === "ImportDeclaration" && typeof stmt.source.value === "string" && VITEST_SOURCES.has(stmt.source.value)) {
            hasVitestImport = true;
            break;
          }
        }
      },
      CallExpression(node) {
        if (!hasVitestImport)
          return;
        if (!isTestFile(context.filename))
          return;
        const method = getEffectMemberName(node.callee);
        if (method === undefined || !RUN_METHODS.has(method))
          return;
        if (!isInsideTestCaseCallback(node))
          return;
        context.report({
          node,
          messageId: "manualEffectRunInTest",
          data: { method }
        });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/no-throw-in-effect.ts
var noThrowInEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow ThrowStatement directly inside Effect bodies (Effect.gen, Effect.fn, Effect.sync, etc.) so failures stay in the typed error channel."
    },
    messages: {
      throwInEffect: "Throwing directly inside `Effect.{{method}}` creates an untyped Defect instead of a typed failure. Return `yield* new MyTaggedError(...)` or `Effect.fail(...)` with a `Schema.TaggedError` instead."
    }
  },
  createOnce(context) {
    return {
      ThrowStatement(node) {
        const method = getEnclosingEffectBodyForThrow(node);
        if (method === undefined)
          return;
        context.report({
          node,
          messageId: "throwInEffect",
          data: { method }
        });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/no-async-function.ts
var noAsyncFunctionRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow `async` functions, so every failure has a typed error and every wait can be interrupted."
    },
    messages: {
      asyncFunction: "This `async` function fails without a typed error. Make it an Effect, for example with `Effect.fn` or `Effect.gen`."
    }
  },
  createOnce(context) {
    const check = (node) => {
      if (node.async)
        context.report({ node, messageId: "asyncFunction" });
    };
    return {
      ArrowFunctionExpression: check,
      FunctionDeclaration: check,
      FunctionExpression: check
    };
  }
});

// oxlint/anti-slop/effect/rules/no-throw-outside-try.ts
var noThrowOutsideTryRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Disallow ThrowStatement outside the `try` callback of Effect.try or Effect.tryPromise, so every failure has a typed error."
    },
    messages: {
      throwOutsideTry: "This `throw` has no typed error. Make the function an Effect that fails with a `Schema.TaggedError`."
    }
  },
  createOnce(context) {
    return {
      ThrowStatement(node) {
        if (isInsideEffectTry(node))
          return;
        context.report({ node, messageId: "throwOutsideTry" });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/prefer-effect-match.ts
var equalityOperators2 = new Set(["==", "===", "!=", "!=="]);
var preferEffectMatchRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Use Match from Effect for chained literal ternaries over the same value."
    },
    messages: {
      preferMatch: "Use Match from Effect instead of a chained literal ternary."
    }
  },
  createOnce(context) {
    const isLiteral = (node) => node.type === "Literal" || node.type === "TemplateLiteral" && node.expressions.length === 0;
    const comparedValue = (node) => {
      if (node.type !== "BinaryExpression" || !equalityOperators2.has(node.operator)) {
        return;
      }
      if (isLiteral(node.left))
        return context.sourceCode.getText(node.right);
      if (isLiteral(node.right))
        return context.sourceCode.getText(node.left);
      return;
    };
    return {
      ConditionalExpression(node) {
        if (node.parent?.type === "ConditionalExpression")
          return;
        const value = comparedValue(node.test);
        if (value === undefined)
          return;
        let alternate = node.alternate;
        let literalChecks = 1;
        while (alternate.type === "ConditionalExpression") {
          if (comparedValue(alternate.test) !== value)
            return;
          literalChecks += 1;
          alternate = alternate.alternate;
        }
        if (literalChecks > 1) {
          context.report({ node, messageId: "preferMatch" });
        }
      }
    };
  }
});

// oxlint/anti-slop/effect/shared/runtime-parts.ts
var allFixed = (args) => args.every((arg) => arg !== undefined);
var firstFixed = ([first]) => first !== undefined;
var isKey = (key, name) => key.type === "Literal" ? key.value === name : key.type === "Identifier" && key.name === name;
var hasOption = (args, name) => args.some((arg) => arg?.type === "ObjectExpression" && arg.properties.some((property) => property.type === "Property" && isKey(property.key, name) && !(property.value.type === "Literal" && property.value.value === false)));
var CALCULATES = {};
var WORKS = { use: {} };
var all = (part) => (...names) => Object.fromEntries(names.map((name) => [name, part]));
var calculate = all(CALCULATES);
var work = all(WORKS);
var parts = (use, members, rest) => ({
  ...use === undefined ? {} : { use },
  member: (name) => Object.hasOwn(members, name) ? members[name] : rest
});
function worksExcept(...names) {
  const members = Object.assign({}, ...names.map((name) => typeof name === "string" ? calculate(name) : name));
  return parts({}, members, WORKS);
}
var calculatesExcept = (members) => parts(undefined, members, CALCULATES);
var readText = all({ use: { harmless: allFixed } });
var READS_TEXT = { onlyCalled: true, harmless: allFixed };
var makeHash = all({ use: { onlyCalled: true, harmless: firstFixed } });
var URL_CLASS = parts(READS_TEXT, work("createObjectURL", "revokeObjectURL"), CALCULATES);
var INTL = parts(undefined, {
  DateTimeFormat: {
    use: {
      onlyCalled: true,
      harmless: (args) => allFixed(args) && hasOption(args, "timeZone")
    }
  }
}, {
  use: {
    onlyCalled: true,
    harmless: (args) => args.length > 0 && allFixed(args)
  }
});
var BUN = worksExcept(makeHash("CryptoHasher"), "color", "concatArrayBuffers", "deepEquals", "deepMatch", "escapeHTML", readText("fileURLToPath"), "hash", "indexOfLine", "inspect", "pathToFileURL", "revision", { semver: calculatesExcept(readText("order")) }, "stringWidth", "stripANSI", "version", "wrapAnsi");
var PROCESS = worksExcept("arch", "config", "execPath", "features", "pid", "platform", "ppid", "release", "title", "version", "versions", { exitCode: { use: { onlyInFunctions: true } } });
var TEXT_DECODER = {
  use: {
    onlyCalled: true,
    harmless: (args) => allFixed(args) && !hasOption(args, "fatal")
  }
};
var MODULES = {
  async_hooks: CALCULATES,
  buffer: calculatesExcept({
    ...readText("atob", "btoa"),
    ...work("transcode")
  }),
  bun: BUN,
  "bun:ffi": worksExcept("FFIType", "suffix"),
  "bun:sqlite": worksExcept("SQLiteError", "constants"),
  crypto: worksExcept("constants", makeHash("createHash", "createHmac")),
  events: calculatesExcept({
    ...work("on", "once"),
    EventEmitter: calculatesExcept(work("on", "once"))
  }),
  fs: worksExcept("constants"),
  "fs/promises": worksExcept("constants"),
  http: worksExcept("METHODS", "STATUS_CODES"),
  os: worksExcept("EOL", "constants", "devNull"),
  path: CALCULATES,
  "path/posix": CALCULATES,
  "path/win32": CALCULATES,
  process: PROCESS,
  querystring: calculatesExcept(readText("encode", "escape", "stringify")),
  string_decoder: CALCULATES,
  url: calculatesExcept({
    ...readText("fileURLToPath", "fileURLToPathBuffer", "format", "parse", "resolve"),
    URL: URL_CLASS
  }),
  util: calculatesExcept({
    ...work("debug", "debuglog", "parseArgs", "styleText"),
    MIMEType: { use: READS_TEXT },
    TextDecoder: TEXT_DECODER
  }),
  "util/types": CALCULATES
};
var BARE = /^(?:assert(?:\/strict)?|child_process|cluster|console|constants|dgram|diagnostics_channel|dns(?:\/promises)?|domain|https|http2|inspector(?:\/promises)?|module|net|perf_hooks|readline(?:\/promises)?|repl|stream(?:\/.+)?|sys|timers(?:\/promises)?|tls|trace_events|tty|v8|vm|wasi|worker_threads|zlib)$/u;
function runtimeModule(source) {
  if (source === undefined)
    return;
  const name = source.replace(/^node:/u, "");
  if (Object.hasOwn(MODULES, name))
    return MODULES[name];
  return name !== source || source.startsWith("bun:") || BARE.test(source) ? worksExcept() : undefined;
}
var GLOBALS = {
  ...calculate("AbortController", "AggregateError", "ArrayBuffer", "AsyncDisposableStack", "BigInt64Array", "BigUint64Array", "Blob", "Boolean", "Buffer", "CSS", "CustomEvent", "DOMException", "DataView", "DisposableStack", "Error", "EvalError", "Event", "EventTarget", "File", "FinalizationRegistry", "Float16Array", "Float32Array", "Float64Array", "FormData", "Infinity", "Int16Array", "Int32Array", "Int8Array", "Iterator", "Map", "NaN", "Number", "Object", "Proxy", "RangeError", "ReferenceError", "Reflect", "Set", "SharedArrayBuffer", "String", "SuppressedError", "Symbol", "SyntaxError", "TextEncoder", "TypeError", "URIError", "URLSearchParams", "Uint16Array", "Uint32Array", "Uint8ClampedArray", "WeakMap", "WeakRef", "WeakSet", "__dirname", "__filename", "arguments", "escape", "exports", "isFinite", "isNaN", "module", "parseFloat", "parseInt", "undefined", "unescape", "Duration", "Effect", "Option", "Schedule", "Schema", "T3", "cancelAnimationFrame", "clearImmediate", "clearInterval", "clearTimeout"),
  ...readText("atob", "btoa", "decodeURI", "decodeURIComponent", "encodeURI", "encodeURIComponent"),
  AbortSignal: calculatesExcept(work("timeout")),
  Array: calculatesExcept(work("fromAsync")),
  BigInt: parts({ harmless: allFixed }, {}, CALCULATES),
  Bun: BUN,
  Date: parts({ onlyCalled: true }, work("now"), CALCULATES),
  Function: { use: { onlyCalled: true } },
  Headers: { use: READS_TEXT },
  Intl: INTL,
  Math: calculatesExcept(work("random")),
  Promise: parts({ onlyCalled: true }, calculate("prototype"), WORKS),
  RegExp: parts(READS_TEXT, {}, CALCULATES),
  Request: { use: READS_TEXT },
  Response: parts({
    onlyCalled: true,
    harmless: (args) => args.length < 2 || args[1] !== undefined
  }, readText("json", "redirect"), CALCULATES),
  TextDecoder: TEXT_DECODER,
  URL: URL_CLASS,
  Uint8Array: calculatesExcept(readText("fromBase64", "fromHex")),
  process: PROCESS,
  require: calculatesExcept(work("resolve"))
};
var CLASS = /^[A-Z]/u;
var CONSTANT = /^[A-Z][A-Z\d_]*$/u;
var unknownPart = (global) => ({
  use: {},
  member: (name) => CLASS.test(global) && CONSTANT.test(name) ? CALCULATES : WORKS
});
var BUILD_CONSTANT = /^(?=.*_)[A-Z\d_]+$/u;
var THIS = new Set(["global", "globalThis", "self", "window"]);
var GLOBAL_THIS = { use: {}, member: globalPart };
function globalPart(name) {
  if (THIS.has(name))
    return GLOBAL_THIS;
  if (Object.hasOwn(GLOBALS, name))
    return GLOBALS[name];
  return BUILD_CONSTANT.test(name) ? CALCULATES : unknownPart(name);
}
var IMPORT_META = worksExcept("dir", "dirname", "file", "filename", "main", "path", "url");
var RUNS = /^run(?:Callback|Fork|Promise|Sync)(?:Exit)?(?:With)?$/u;
var THROWS = /^(?!(?:allow|has|is)Unsafe$).*(?:Unsafe|OrThrow(?:With)?)$|^(?:decode|encode)(?:Unknown)?(?:Promise|Sync)$|^asserts$/u;
var runsEffect = (name) => RUNS.test(name);
var leavesEffect = (name) => RUNS.test(name) || THROWS.test(name);

// oxlint/anti-slop/effect/rules/require-effect.ts
function fixedText(node) {
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return node?.type === "Literal" && typeof node.value === "string" ? node.value : undefined;
}
var keyName = (key, computed) => !computed && key.type === "Identifier" ? key.name : fixedText(key);
var memberName = (node) => keyName(node.property, node.computed);
var exportedName = (name) => name.type === "Literal" ? name.value : name.name;
var isExported = (declarator) => declarator.parent.parent?.type === "ExportNamedDeclaration";
var TYPE_PARENTS = new Set([
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSClassImplements",
  "TSInterfaceHeritage",
  "TSMethodSignature",
  "TSPropertySignature",
  "TSQualifiedName",
  "TSTypeQuery",
  "TSTypeReference"
]);
function isType({ parent }) {
  if (parent?.type === "ExportSpecifier") {
    return parent.exportKind === "type" || parent.parent.type === "ExportNamedDeclaration" && parent.parent.exportKind === "type";
  }
  return parent !== null && parent !== undefined && (TYPE_PARENTS.has(parent.type) || parent.type === "PropertyDefinition" && parent.declare === true);
}
var isAsConst = (node) => node.type === "TSSatisfiesExpression" ? isAsConst(node.expression) : node.type === "TSAsExpression" && node.typeAnnotation.type === "TSTypeReference" && node.typeAnnotation.typeName.type === "Identifier" && node.typeAnnotation.typeName.name === "const";
function outermost(node) {
  let current = node;
  while (current.parent?.type === "AwaitExpression" || current.parent?.type === "TSAsExpression" || current.parent?.type === "TSNonNullExpression" || current.parent?.type === "TSSatisfiesExpression") {
    current = current.parent;
  }
  return current;
}
function isOnlyCompared(node) {
  const value = outermost(node);
  const { parent } = value;
  return isType(value) || parent?.type === "UnaryExpression" && parent.operator === "typeof" || parent?.type === "BinaryExpression" && parent.operator === "instanceof" && parent.right === value;
}
var isDeclaredOnly = ({ node }) => "declare" in node && node.declare === true || node.type === "VariableDeclarator" && node.parent.type === "VariableDeclaration" && node.parent.declare === true;
function isChanged(node) {
  let current = outermost(node);
  while (current.parent?.type === "MemberExpression" && current.parent.object === current) {
    current = outermost(current.parent);
  }
  const { parent } = current;
  return current.type === "MemberExpression" && (parent?.type === "AssignmentExpression" && parent.left === current || parent?.type === "UpdateExpression" || parent?.type === "UnaryExpression" && parent.operator === "delete");
}
function callOf(node) {
  const value = outermost(node);
  const { parent } = value;
  return (parent?.type === "CallExpression" || parent?.type === "NewExpression") && parent.callee === value ? parent : undefined;
}
function declaratorOf(node) {
  const value = outermost(node);
  const { parent } = value;
  return parent?.type === "VariableDeclarator" && parent.init === value ? parent : undefined;
}
function isPiped({ parent }) {
  if (parent?.type !== "CallExpression")
    return false;
  const { callee } = parent;
  return callee.type === "MemberExpression" ? memberName(callee) === "pipe" : callee.type === "Identifier" && callee.name === "pipe";
}
function isInFunction(node) {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "ArrowFunctionExpression" || current.type === "FunctionDeclaration" || current.type === "FunctionExpression") {
      return true;
    }
    current = current.parent;
  }
  return false;
}
var MODULE_NAMES = new Set(["exports", "module"]);
var memberPart = (part, member) => member === "default" || member === "promises" ? part : part.member?.(member) ?? {};
var requireEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require an Effect for whatever can fail or works on something outside the program, such as files, the clock, settings or JSON text."
    },
    messages: {
      outsideEffect: "`{{name}}` can fail, or works on something outside the program. Use Effect's service or function for it, such as `FileSystem`, `Clock`, `Config` or `Schema`, or call it in `Effect.try` or `Effect.tryPromise`.",
      runsEffect: "`{{name}}` makes a plain function of an Effect, so its error has no type. Return the Effect, and run it once at the top level of the file that starts the program."
    }
  },
  createOnce(context) {
    const report = (node, name, messageId = "outsideEffect") => {
      if (isOnlyCompared(node) || isInsideEffectCall(node))
        return;
      context.report({ node, messageId, data: { name } });
    };
    const findVariable = (declared) => {
      if (declared.type !== "Identifier")
        return;
      let scope = context.sourceCode.getScope(declared);
      while (scope !== null) {
        const found = scope.set.get(declared.name);
        if (found !== undefined)
          return found;
        scope = scope.upper;
      }
      return;
    };
    const everyUse = (declared, visit) => {
      for (const { identifier, init } of findVariable(declared)?.references ?? []) {
        if (!init)
          visit(identifier);
      }
    };
    const isRawText = (tag) => tag.type === "MemberExpression" && memberName(tag) === "raw" && tag.object.type === "Identifier" && tag.object.name === "String" && !findVariable(tag.object)?.defs.length;
    const fixedValue = (node, seen = new Set) => {
      if (seen.has(node))
        return;
      const inner = new Set(seen).add(node);
      const isFixed = (part) => part !== null && part !== undefined && fixedValue(part, inner) !== undefined;
      switch (node.type) {
        case "Literal":
          return node;
        case "TSAsExpression":
        case "TSSatisfiesExpression":
          return fixedValue(node.expression, inner);
        case "UnaryExpression":
          return isFixed(node.argument) ? node : undefined;
        case "TemplateLiteral":
          return node.expressions.every(isFixed) ? node : undefined;
        case "TaggedTemplateExpression":
          return isRawText(node.tag) ? fixedValue(node.quasi, inner) : undefined;
        case "ArrayExpression":
          return node.elements.every(isFixed) ? node : undefined;
        case "ObjectExpression":
          return node.properties.every((property) => property.type === "Property" && !property.computed && isFixed(property.value)) ? node : undefined;
        case "MemberExpression":
          return node.object.type === "MetaProperty" && memberPart(IMPORT_META, memberName(node) ?? "").use === undefined ? node : undefined;
        case "Identifier": {
          const definition = findVariable(node)?.defs[0]?.node;
          if (definition?.type !== "VariableDeclarator" || definition.parent.type !== "VariableDeclaration" || definition.parent.kind !== "const" || definition.id.type !== "Identifier" || definition.init === null) {
            return;
          }
          const value = fixedValue(definition.init, inner);
          const canChange = (value?.type === "ObjectExpression" || value?.type === "ArrayExpression") && !isAsConst(definition.init);
          return canChange ? undefined : value;
        }
        default:
          return;
      }
    };
    const fixedArguments = (call) => call.arguments.map((argument) => fixedValue(argument));
    const check = (node, { use }, name) => {
      if (use === undefined) {
        if (isChanged(node) && !MODULE_NAMES.has(name))
          report(node, name);
        return;
      }
      const call = callOf(node);
      if (use.onlyCalled && call === undefined)
        return;
      if (call !== undefined && use.harmless?.(fixedArguments(call)))
        return;
      if (use.onlyInFunctions && !isInFunction(node))
        return;
      report(node, name);
    };
    const visit = (node, part, name) => {
      const value = outermost(node);
      const { parent } = value;
      if (part.member !== undefined && parent?.type === "MemberExpression" && parent.object === value) {
        const member = memberName(parent);
        if (member !== undefined) {
          visit(parent, memberPart(part, member), `${name}.${member}`);
          return;
        }
      }
      const declarator = declaratorOf(node);
      if (declarator === undefined) {
        check(node, part, name);
        return;
      }
      if (part.member === undefined || isExported(declarator)) {
        check(node, part, name);
      }
      follow(declarator.id, part, name);
    };
    const follow = (id, part, name) => {
      if (id.type !== "ObjectPattern") {
        everyUse(id, (reference) => {
          visit(reference, part, name);
        });
        return;
      }
      if (part.member === undefined)
        return;
      for (const property of id.properties) {
        if (property.type !== "Property") {
          follow(property.argument, part, name);
          continue;
        }
        const member = keyName(property.key, property.computed);
        if (member === undefined) {
          check(property, part, name);
          continue;
        }
        const { value } = property;
        follow(value.type === "AssignmentPattern" ? value.left : value, memberPart(part, member), `${name}.${member}`);
      }
    };
    const visitLeaving = (node, name) => {
      const call = callOf(node);
      const isHarmless = runsEffect(name) ? !isInFunction(node) && (call !== undefined || isPiped(node)) : call !== undefined && call.arguments.length > 0 && !fixedArguments(call).includes(undefined);
      if (!isHarmless) {
        report(node, name, runsEffect(name) ? "runsEffect" : "outsideEffect");
      }
      const declarator = declaratorOf(node);
      if (declarator !== undefined) {
        everyUse(declarator.id, (reference) => {
          visitLeaving(reference, name);
        });
      }
    };
    const visitLoaded = (node, source) => {
      const part = runtimeModule(source);
      if (part === undefined)
        report(node, source ?? "import");
      else
        visit(node, part, source?.replace(/^node:/u, "") ?? "");
    };
    return {
      Program() {
        const { scopeManager } = context.sourceCode;
        const scope = scopeManager.globalScope;
        if (scope === null)
          return;
        const known = [...scope.set.values()].flatMap((variable) => variable.defs.length === 0 ? variable.references : []);
        const declared = scopeManager.scopes.flatMap(({ set }) => [...set.values()].flatMap(({ defs, references }) => defs.length > 0 && defs.every(isDeclaredOnly) ? references : []));
        for (const { identifier } of new Set([
          ...scope.through,
          ...known,
          ...declared
        ])) {
          visit(identifier, globalPart(identifier.name), identifier.name);
        }
      },
      ImportDeclaration(node) {
        if (node.importKind === "type")
          return;
        const source = node.source.value;
        const part = runtimeModule(source);
        const isEffect = /^(?:@effect\/|effect(?:\/|$))/u.test(source);
        const name = source.replace(/^node:/u, "");
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") {
            if (part !== undefined)
              follow(specifier.local, part, name);
            continue;
          }
          if (specifier.importKind === "type")
            continue;
          const member = exportedName(specifier.imported);
          if (part !== undefined) {
            follow(specifier.local, memberPart(part, member), `${name}.${member}`);
          } else if (isEffect && leavesEffect(member)) {
            everyUse(specifier.local, (reference) => {
              visitLeaving(reference, member);
            });
          }
        }
      },
      TSImportEqualsDeclaration({ id, moduleReference }) {
        if (moduleReference.type !== "TSExternalModuleReference")
          return;
        const source = moduleReference.expression.value;
        const part = runtimeModule(source);
        if (part !== undefined)
          follow(id, part, source.replace(/^node:/u, ""));
      },
      ExportNamedDeclaration(node) {
        const part = runtimeModule(node.source?.value);
        if (part === undefined || node.exportKind === "type")
          return;
        for (const specifier of node.specifiers) {
          const member = exportedName(specifier.local);
          if (specifier.exportKind !== "type" && memberPart(part, member).use !== undefined) {
            report(specifier, member);
          }
        }
      },
      ExportAllDeclaration(node) {
        const { use } = runtimeModule(node.source.value) ?? {};
        if (use !== undefined && node.exportKind !== "type") {
          report(node, node.source.value);
        }
      },
      ImportExpression(node) {
        visitLoaded(node, fixedText(node.source));
      },
      CallExpression(node) {
        if (node.callee.type === "Identifier" && node.callee.name === "require") {
          visitLoaded(node, fixedText(node.arguments[0]));
        }
      },
      MetaProperty(node) {
        if (node.meta.name === "import") {
          visit(node, IMPORT_META, "import.meta");
        }
      },
      MemberExpression(node) {
        const name = memberName(node);
        if (name !== undefined && leavesEffect(name))
          visitLeaving(node, name);
      },
      ObjectPattern(node) {
        for (const property of node.properties) {
          if (property.type !== "Property")
            continue;
          const name = keyName(property.key, property.computed);
          if (name === undefined || !leavesEffect(name))
            continue;
          const { value } = property;
          everyUse(value.type === "AssignmentPattern" ? value.left : value, (reference) => {
            visitLeaving(reference, name);
          });
        }
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/require-excess-property-error.ts
var DECODE_METHODS = new Set([
  "decodeSync",
  "decodeEffect",
  "decodePromise",
  "decodeOption",
  "decodeExit",
  "decodeResult",
  "decodeUnknownSync",
  "decodeUnknownEffect",
  "decodeUnknownPromise",
  "decodeUnknownOption",
  "decodeUnknownExit",
  "decodeUnknownResult"
]);
function isSchemaDecodeCall(node) {
  const callee = node.callee;
  if (callee.type === "MemberExpression" && !callee.computed && callee.object.type === "Identifier" && callee.object.name === "Schema" && callee.property.type === "Identifier" && DECODE_METHODS.has(callee.property.name)) {
    return callee.property.name;
  }
  return;
}
function unwrapTypeExpr(node) {
  let cur = node ?? undefined;
  while (cur !== undefined && (cur.type === "TSAsExpression" || cur.type === "TSSatisfiesExpression" || cur.type === "TSNonNullExpression" || cur.type === "ParenthesizedExpression")) {
    cur = cur.expression;
  }
  return cur;
}
function isStrictExcessPropertyObject(node) {
  const expr = unwrapTypeExpr(node);
  if (expr === undefined || expr.type !== "ObjectExpression") {
    return false;
  }
  for (const prop of expr.properties) {
    if (prop.type !== "Property" || prop.computed)
      continue;
    const isExcessKey = prop.key.type === "Identifier" && prop.key.name === "onExcessProperty" || prop.key.type === "Literal" && prop.key.value === "onExcessProperty";
    if (!isExcessKey)
      continue;
    const value = unwrapTypeExpr(prop.value);
    if (value?.type === "Literal" && value.value === "error") {
      return true;
    }
  }
  return false;
}
function hasOnExcessPropertyError(arg, strictOptionNames) {
  const expr = unwrapTypeExpr(arg);
  if (expr === undefined) {
    return false;
  }
  if (expr.type === "Identifier" && strictOptionNames.has(expr.name)) {
    return true;
  }
  return isStrictExcessPropertyObject(expr);
}
var requireExcessPropertyErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: 'Require Schema.decode* and Schema.decodeUnknown* calls to pass `{ onExcessProperty: "error" }` instead of silently stripping unknown keys.'
    },
    messages: {
      missingOnExcessProperty: 'Schema.{{method}} silently strips unknown keys by default. Pass `{ onExcessProperty: "error" }` (or document why excess properties should be stripped).'
    }
  },
  createOnce(context) {
    const strictOptionNames = new Set;
    const recordDecl = (decl) => {
      if (decl.kind !== "const")
        return;
      for (const item of decl.declarations) {
        if (item.id.type === "Identifier" && isStrictExcessPropertyObject(item.init)) {
          strictOptionNames.add(item.id.name);
        }
      }
    };
    return {
      Program(program) {
        strictOptionNames.clear();
        for (const stmt of program.body) {
          if (stmt.type === "VariableDeclaration") {
            recordDecl(stmt);
          } else if (stmt.type === "ExportNamedDeclaration" && stmt.declaration?.type === "VariableDeclaration") {
            recordDecl(stmt.declaration);
          }
        }
      },
      VariableDeclaration(decl) {
        recordDecl(decl);
      },
      CallExpression(node) {
        const method = isSchemaDecodeCall(node);
        if (method === undefined)
          return;
        if (hasOnExcessPropertyError(node.arguments[1], strictOptionNames)) {
          return;
        }
        const parent = node.parent;
        if (parent.type === "CallExpression" && parent.callee === node && hasOnExcessPropertyError(parent.arguments[1], strictOptionNames)) {
          return;
        }
        context.report({
          node,
          messageId: "missingOnExcessProperty",
          data: { method }
        });
      }
    };
  }
});

// oxlint/anti-slop/effect/rules/require-try-promise-abort-signal.ts
var INTERRUPTING = new Set([
  "forkChild",
  "forkDetach",
  "forkIn",
  "forkScoped",
  "interruptible",
  "interruptibleMask",
  "race",
  "raceAll",
  "raceAllFirst",
  "raceFirst",
  "timeout",
  "timeoutOption",
  "timeoutOrElse"
]);
function effectMember(node) {
  return node.type === "MemberExpression" && !node.computed && node.object.type === "Identifier" && node.object.name === "Effect" && node.property.type === "Identifier" ? node.property.name : undefined;
}
function stepName(step) {
  return effectMember(step.type === "CallExpression" ? step.callee : step);
}
function isPipeline(callee) {
  if (callee.type === "Identifier") {
    return callee.name === "pipe" || callee.name === "flow";
  }
  const name = stepName(callee);
  return name === "fn" || name === "fnUntraced" || callee.type === "MemberExpression" && !callee.computed && callee.property.type === "Identifier" && callee.property.name === "pipe";
}
function stepsAfter(call, child) {
  const around = child.type === "ObjectExpression" ? [] : [effectMember(call.callee)];
  if (!isPipeline(call.callee))
    return around;
  const position = call.arguments.findIndex((argument) => argument === child);
  return call.arguments.slice(position + 1).map(stepName);
}
function isUninterruptible(work) {
  let child = work;
  let current = work.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "CallExpression") {
      for (const name of stepsAfter(current, child)) {
        if (name === "uninterruptible")
          return true;
        if (name !== undefined && INTERRUPTING.has(name))
          return false;
      }
    }
    child = current;
    current = current.parent;
  }
  return false;
}
function extractTryFunction(call) {
  const firstArg = call.arguments[0];
  if (firstArg === undefined)
    return;
  if (firstArg.type === "ArrowFunctionExpression" || firstArg.type === "FunctionExpression") {
    return firstArg;
  }
  if (firstArg.type === "ObjectExpression") {
    for (const prop of firstArg.properties) {
      if (prop.type !== "Property" || prop.computed)
        continue;
      const isTryKey = prop.key.type === "Identifier" && prop.key.name === "try" || prop.key.type === "Literal" && prop.key.value === "try";
      if (!isTryKey)
        continue;
      if (prop.value.type === "ArrowFunctionExpression" || prop.value.type === "FunctionExpression") {
        return prop.value;
      }
    }
  }
  return;
}
function extractSignalParamName(fn) {
  const firstParam = fn.params[0];
  if (firstParam === undefined)
    return;
  if (firstParam.type === "Identifier") {
    return firstParam.name;
  }
  if (firstParam.type === "AssignmentPattern" && firstParam.left.type === "Identifier") {
    return firstParam.left.name;
  }
  return;
}
function bodyReferencesIdentifier(root, targetName) {
  const visited = new Set;
  const stack = [root];
  while (stack.length > 0) {
    const current = stack.pop();
    if (typeof current !== "object" || current === null || visited.has(current)) {
      continue;
    }
    visited.add(current);
    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }
    const record = current;
    const type = record.type;
    if (type === "Identifier" && record.name === targetName) {
      return true;
    }
    if (type === "MemberExpression" && record.computed !== true) {
      stack.push(record.object);
      continue;
    }
    if (type === "Property" && record.computed !== true) {
      stack.push(record.value);
      continue;
    }
    for (const [key, value] of Object.entries(record)) {
      if (key === "parent" || key === "loc" || key === "range")
        continue;
      if (typeof value === "object" && value !== null) {
        stack.push(value);
      }
    }
  }
  return false;
}
var requireTryPromiseAbortSignalRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description: "Require Effect.tryPromise callbacks to declare and use the AbortSignal parameter so interrupts and timeouts cancel underlying work."
    },
    messages: {
      missingSignalParam: "Effect.tryPromise ignores Effect's AbortSignal. Accept `(signal)` and forward it to the underlying async call, wrap in `Effect.uninterruptible`, or document why cancellation is impossible.",
      unusedSignalParam: "Effect.tryPromise declares `{{name}}` but never forwards it inside the callback body. Pass `{{name}}` to the underlying async call or document why cancellation is impossible."
    }
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (effectMember(node.callee) !== "tryPromise")
          return;
        if (isUninterruptible(node))
          return;
        const fn = extractTryFunction(node);
        if (fn === undefined)
          return;
        const paramName = extractSignalParamName(fn);
        if (paramName === undefined) {
          context.report({
            node: fn,
            messageId: "missingSignalParam"
          });
          return;
        }
        if (fn.body === null || !bodyReferencesIdentifier(fn.body, paramName)) {
          context.report({
            node: fn,
            messageId: "unusedSignalParam",
            data: { name: paramName }
          });
        }
      }
    };
  }
});

// oxlint/anti-slop/index.ts
var index_default = eslintCompatPlugin({
  meta: {
    name: "anti-slop"
  },
  rules: {
    "no-chained-type-assertions": noChainedTypeAssertionsRule,
    "no-cloud-sdk-in-src": noCloudSdkInSrcRule,
    "require-disable-comment-reason": requireDisableCommentReasonRule,
    "require-safety-comment-for-type-assertion": requireSafetyCommentForTypeAssertionRule,
    "no-manual-tag-comparison": noManualTagComparisonRule,
    "no-manual-tagged-construction": noManualTaggedConstructionRule,
    "no-raw-json-parse": noRawJsonParseRule,
    "no-run-promise-in-effect-test": noRunPromiseInEffectTestRule,
    "no-throw-in-effect": noThrowInEffectRule,
    "no-async-function": noAsyncFunctionRule,
    "no-throw-outside-try": noThrowOutsideTryRule,
    "prefer-effect-match": preferEffectMatchRule,
    "require-effect": requireEffectRule,
    "require-excess-property-error": requireExcessPropertyErrorRule,
    "require-try-promise-abort-signal": requireTryPromiseAbortSignalRule
  }
});
export {
  index_default as default
};
