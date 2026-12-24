import type { ESTree } from "@oxlint/plugins";

export const EFFECT_BODY_METHODS: ReadonlySet<string> = new Set([
  "gen",
  "fn",
  "fnUntraced",
  "sync",
  "suspend",
  "map",
  "flatMap",
  "andThen",
  "tap",
]);

export const EFFECT_TRY_METHODS: ReadonlySet<string> = new Set([
  "try",
  "tryPromise",
]);

export type EffectCallbackInfo =
  | { readonly method: string; readonly role: "body" }
  | { readonly method: "try" | "tryPromise"; readonly role: "try" | "catch" };

/** Return the `name` in a plain `Effect.name` member expression. */
export function getEffectMemberName(node: ESTree.Node): string | undefined {
  if (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "Effect" &&
    node.property.type === "Identifier"
  ) {
    return node.property.name;
  }
  return undefined;
}

function getPropertyKeyName(
  prop: ESTree.ObjectProperty | ESTree.ObjectMethodProperty,
): string | undefined {
  if (prop.computed) return undefined;
  if (prop.key.type === "Identifier") return prop.key.name;
  if (prop.key.type === "Literal" && typeof prop.key.value === "string") {
    return prop.key.value;
  }
  return undefined;
}

/** Determine whether `fn` is directly passed as a callback to a known Effect combinator. */
export function getEffectCallbackInfo(
  fn: ESTree.Function | ESTree.ArrowFunctionExpression,
): EffectCallbackInfo | undefined {
  const parent = fn.parent;
  if (parent === null || parent === undefined) return undefined;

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

    // Curried Effect.fn("traceName")(function* () { ... })
    if (parent.callee.type === "CallExpression") {
      const curriedName = getEffectMemberName(parent.callee.callee);
      if (curriedName === "fn") {
        return { method: "fn", role: "body" };
      }
    }
    return undefined;
  }

  // Object form: Effect.try({ try: () => ..., catch: (e) => ... })
  if (
    parent.type === "Property" &&
    parent.value === fn &&
    parent.parent?.type === "ObjectExpression" &&
    parent.parent.parent?.type === "CallExpression"
  ) {
    const call = parent.parent.parent;
    const method = getEffectMemberName(call.callee);
    if (method === "try" || method === "tryPromise") {
      const key = getPropertyKeyName(parent);
      if (key === "try") return { method, role: "try" };
      if (key === "catch") return { method, role: "catch" };
    }
  }

  return undefined;
}

/** Return true if `node` is lexically inside any Effect callback (including Effect.try/tryPromise). */
export function isInsideAnyEffectCallback(node: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      if (getEffectCallbackInfo(current) !== undefined) {
        return true;
      }
    }
    current = current.parent;
  }
  return false;
}

const EFFECT_MODULES: ReadonlySet<string> = new Set([
  "Channel",
  "Effect",
  "Layer",
  "Ref",
  "Schedule",
  "Sink",
  "Stream",
  "SubscriptionRef",
  "SynchronizedRef",
]);

/** `Effect.sync(...)`, `Stream.callback(...)` or `Effect.fn("name")(...)` */
function isEffectCall({ callee }: ESTree.CallExpression): boolean {
  return callee.type === "CallExpression"
    ? isEffectCall(callee)
    : callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        EFFECT_MODULES.has(callee.object.name);
}

const isFunction = (node: ESTree.Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression";

/** Passes a function on without running it, such as `Layer.succeed`, `Stream.make` or `map.set`. */
const HANDS_ON =
  /^(?:add|as|getAndSet|make|mock|provideService|push|set|setAndGet|succeed\w*|unshift)$/u;

/** Runs one of the functions in an object at once, such as `Option.match`. */
const CHOOSES = /^(?:match|tags|tagsExhaustive|valueTags)$/u;

/** The name of the function that a call is of, also in `Layer.mock(Files)({ ... })`. */
function calledName(call: ESTree.CallExpression): string | undefined {
  let { callee } = call;
  while (callee.type === "CallExpression") ({ callee } = callee);
  return callee.type === "MemberExpression" &&
    callee.property.type === "Identifier"
    ? callee.property.name
    : undefined;
}

/**
 * What happens to a function in the code around it:
 * - `effect`: a call into Effect runs it as a part of the Effect
 * - `caught`: `Effect.try` or `Effect.tryPromise` runs it and catches its errors
 * - `callback`: another call receives it, such as `forEach`, or it runs at once
 * - `named`: a variable holds it, and the code around it can call it
 * - `plain`: it's returned, kept in an object or passed on, for a later call
 */
function fateOf(
  fn: ESTree.Node,
): "effect" | "caught" | "callback" | "named" | "plain" {
  if (fn.type === "FunctionDeclaration") return "named";
  let node = fn;
  let isInObject = false;
  while (
    node.parent?.type === "ConditionalExpression" ||
    node.parent?.type === "LogicalExpression" ||
    node.parent?.type === "ObjectExpression" ||
    node.parent?.type === "Property" ||
    node.parent?.type === "TSAsExpression" ||
    node.parent?.type === "TSSatisfiesExpression"
  ) {
    node = node.parent;
    isInObject ||= node.type === "ObjectExpression";
  }
  const { parent } = node;
  if (parent?.type === "NewExpression") {
    return isInObject ? "plain" : "callback";
  }
  if (parent?.type === "CallExpression") {
    const name = calledName(parent) ?? "";
    if (HANDS_ON.test(name)) return "plain";
    if (isEffectCall(parent)) {
      return EFFECT_TRY_METHODS.has(name) ? "caught" : "effect";
    }
    return isInObject && !CHOOSES.test(name) ? "plain" : "callback";
  }
  return parent?.type === "VariableDeclarator" && !isInObject
    ? "named"
    : "plain";
}

/**
 * Return true if `node` runs as a part of an Effect. A function that has a name
 * there is a plain one, unless `Effect.try` or `Effect.tryPromise` is around it
 * and catches what fails in it.
 */
export function isInsideEffectCall(node: ESTree.Node): boolean {
  let isNamed = false;
  let current: ESTree.Node | null | undefined = node;
  while (current !== null && current !== undefined) {
    if (isFunction(current)) {
      const fate = fateOf(current);
      if (fate === "plain") return false;
      if (fate === "caught" || (fate === "effect" && !isNamed)) return true;
      isNamed ||= fate === "named";
    }
    current = current.parent;
  }
  return false;
}

/** Return true if `node` is in the `try` callback of `Effect.try` or `Effect.tryPromise`, at any depth. */
export function isInsideEffectTry(node: ESTree.Node): boolean {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (
      (current.type === "FunctionExpression" ||
        current.type === "ArrowFunctionExpression") &&
      getEffectCallbackInfo(current)?.role === "try"
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/**
 * Find the nearest enclosing function boundary around `node` and return its Effect
 * method name if it is a direct Effect body callback (where `throw` becomes an
 * untyped Defect). Returns undefined inside `Effect.try`/`Effect.tryPromise` `try`
 * callbacks or inside nested non-Effect functions.
 */
export function getEnclosingEffectBodyForThrow(
  node: ESTree.Node,
): string | undefined {
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "FunctionDeclaration") {
      return undefined;
    }
    if (
      current.type === "FunctionExpression" ||
      current.type === "ArrowFunctionExpression"
    ) {
      const info = getEffectCallbackInfo(current);
      if (
        info !== undefined &&
        (info.role === "body" || info.role === "catch")
      ) {
        return info.method;
      }
      return undefined;
    }
    current = current.parent;
  }
  return undefined;
}
