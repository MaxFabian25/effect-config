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
  "Sink",
  "Stream",
]);

/**
 * `Effect.sync(...)`, `Stream.callback(...)` or `Effect.fn("name")(...)`, but
 * not `Layer.succeed(...)`, which hands its functions on without running them.
 */
function isEffectCall(node: ESTree.Node): boolean {
  if (node.type !== "CallExpression") return false;
  const { callee } = node;
  return callee.type === "CallExpression"
    ? isEffectCall(callee)
    : callee.type === "MemberExpression" &&
        callee.object.type === "Identifier" &&
        EFFECT_MODULES.has(callee.object.name) &&
        !(
          callee.property.type === "Identifier" &&
          callee.property.name === "succeed"
        );
}

const isFunction = (node: ESTree.Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression";

/** The call that receives `fn`, directly or in an object. */
function receiverOf(fn: ESTree.Node): ESTree.Node | undefined {
  let node = fn;
  while (
    node.parent?.type === "ObjectExpression" ||
    node.parent?.type === "Property" ||
    node.parent?.type === "TSAsExpression" ||
    node.parent?.type === "TSSatisfiesExpression"
  ) {
    node = node.parent;
  }
  const { parent } = node;
  return parent?.type === "CallExpression" || parent?.type === "NewExpression"
    ? parent
    : undefined;
}

const catchesErrors = (call: ESTree.Node): boolean =>
  call.type === "CallExpression" &&
  EFFECT_TRY_METHODS.has(getEffectMemberName(call.callee) ?? "");

/**
 * Return true if `node` runs as a part of an Effect: in a function that a call
 * into Effect receives, or in a callback in there, such as `forEach`'s. A
 * function that has a name or is returned there is a plain one, and somebody
 * can call it later. Only `Effect.try` and `Effect.tryPromise` catch what
 * fails in it.
 */
export function isInsideEffectCall(node: ESTree.Node): boolean {
  let inPlainFunction = false;
  let current: ESTree.Node | null | undefined = node;
  while (current !== null && current !== undefined) {
    if (isFunction(current)) {
      const receiver = receiverOf(current);
      if (
        receiver !== undefined &&
        isEffectCall(receiver) &&
        (!inPlainFunction || catchesErrors(receiver))
      ) {
        return true;
      }
      if (receiver === undefined) inPlainFunction = true;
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
