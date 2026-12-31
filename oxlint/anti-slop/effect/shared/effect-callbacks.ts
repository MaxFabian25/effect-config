import { keyName, memberName } from "../../shared/names.ts";

import type { ESTree } from "@oxlint/plugins";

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

/** Passes a function on without running it, such as `Layer.succeed`, `Stream.make` or `map.set`. */
const HANDS_ON =
  /^(?:add|as|getAndSet|make|mock|provideService|push|set|setAndGet|succeed\w*|unshift)$/u;

/** Runs one of the functions in an object at once, such as `Option.match`. */
const CHOOSES = /^(?:match|tags|tagsExhaustive|valueTags)$/u;

/**
 * What a call does with the functions that it receives, such as `Effect.forEach`:
 * - `runs`: it runs them as a part of the Effect
 * - `catches`: it does so too, and gives what they throw a type
 * - `keeps`: it's no call into Effect, or it only passes them on
 */
export function effectCallKind(
  module: string,
  method: string,
): "runs" | "catches" | "keeps" {
  if (!EFFECT_MODULES.has(module) || HANDS_ON.test(method)) return "keeps";
  return module === "Effect" && (method === "try" || method === "tryPromise")
    ? "catches"
    : "runs";
}

const isFunction = (node: ESTree.Node): boolean =>
  node.type === "ArrowFunctionExpression" ||
  node.type === "FunctionDeclaration" ||
  node.type === "FunctionExpression";

/** What a call is of, also in `Layer.mock(Files)({ ... })`, such as `Layer` and `mock`. */
function calledName(call: ESTree.CallExpression): {
  readonly module: string;
  readonly method: string;
} {
  let { callee } = call;
  while (callee.type === "CallExpression") ({ callee } = callee);
  if (callee.type !== "MemberExpression") return { module: "", method: "" };
  return {
    module: callee.object.type === "Identifier" ? callee.object.name : "",
    method: memberName(callee) ?? "",
  };
}

/**
 * What happens to a function in the code around it:
 * - `effect`: a call into Effect runs it as a part of the Effect, and `by` names the call
 * - `caught`: `Effect.try` or `Effect.tryPromise` runs it and catches its errors
 * - `callback`: another call receives it, such as `forEach`, or it runs at once
 * - `named`: a variable holds it, and the code around it can call it
 * - `plain`: it's returned, kept in an object or passed on, for a later call
 */
type Fate =
  | { readonly kind: "effect"; readonly by: string }
  | { readonly kind: "caught" | "callback" | "named" | "plain" };

function fateOf(fn: ESTree.Node): Fate {
  if (fn.type === "FunctionDeclaration") return { kind: "named" };
  let node = fn;
  let isInObject = false;
  /** The name in the outermost object, such as `catch` in `Effect.try({ catch: … })`. */
  let key: string | undefined;
  while (
    node.parent?.type === "ConditionalExpression" ||
    node.parent?.type === "LogicalExpression" ||
    node.parent?.type === "ObjectExpression" ||
    node.parent?.type === "Property" ||
    node.parent?.type === "TSAsExpression" ||
    node.parent?.type === "TSSatisfiesExpression"
  ) {
    node = node.parent;
    if (node.type === "Property") key = keyName(node.key, node.computed);
    isInObject ||= node.type === "ObjectExpression";
  }
  const { parent } = node;
  if (parent?.type === "NewExpression") {
    return { kind: isInObject ? "plain" : "callback" };
  }
  if (parent?.type === "CallExpression") {
    const { module, method } = calledName(parent);
    const kind = effectCallKind(module, method);
    // Nothing catches what the function under `catch` throws.
    if (kind === "catches" && key !== "catch") return { kind: "caught" };
    if (kind !== "keeps") return { kind: "effect", by: `${module}.${method}` };
    const isKept =
      HANDS_ON.test(method) || (isInObject && !CHOOSES.test(method));
    return { kind: isKept ? "plain" : "callback" };
  }
  return {
    kind:
      parent?.type === "VariableDeclarator" && !isInObject ? "named" : "plain",
  };
}

/** The fates of the functions around `node`, from the inside out. */
function* fatesAround(node: ESTree.Node): Generator<Fate> {
  let current: ESTree.Node | null | undefined = node;
  while (current !== null && current !== undefined) {
    if (isFunction(current)) yield fateOf(current);
    current = current.parent;
  }
}

/**
 * Return true if `node` runs as a part of an Effect. A function that has a name
 * there is a plain one, unless `Effect.try` or `Effect.tryPromise` is around it
 * and catches what fails in it.
 */
export function isInsideEffectCall(node: ESTree.Node): boolean {
  let isNamed = false;
  for (const { kind } of fatesAround(node)) {
    if (kind === "plain") return false;
    if (kind === "caught" || (kind === "effect" && !isNamed)) return true;
    isNamed ||= kind === "named";
  }
  return false;
}

/** Return true if `node` is in a function that a call into Effect runs, at any depth. */
export function isInsideAnyEffectCallback(node: ESTree.Node): boolean {
  return fatesAround(node).some(
    ({ kind }) => kind === "effect" || kind === "caught",
  );
}

/** Return true if `node` is in the `try` callback of `Effect.try` or `Effect.tryPromise`, at any depth. */
export function isInsideEffectTry(node: ESTree.Node): boolean {
  return fatesAround(node).some(({ kind }) => kind === "caught");
}

/**
 * The call that runs the function around `node` as a part of an Effect, such as
 * `Effect.forEach`, where a `throw` becomes an untyped defect. Undefined when
 * `Effect.try` catches it or no Effect runs that function itself.
 */
export function effectThatRuns(node: ESTree.Node): string | undefined {
  const { value: fate } = fatesAround(node).next();
  return fate?.kind === "effect" ? fate.by : undefined;
}
