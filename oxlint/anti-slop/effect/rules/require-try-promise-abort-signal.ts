import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

type FnNode = ESTree.ArrowFunctionExpression | ESTree.Function;

/** Steps that can still interrupt the work before them inside Effect.uninterruptible, which aborts its signal. */
const INTERRUPTING: ReadonlySet<string> = new Set([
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
  "timeoutOrElse",
]);

/** The `name` in a plain `Effect.name`. */
function effectMember(node: ESTree.Node): string | undefined {
  return node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "Effect" &&
    node.property.type === "Identifier"
    ? node.property.name
    : undefined;
}

/** The `name` in a step written as `Effect.name` or `Effect.name(...)`. */
function stepName(step: ESTree.Node): string | undefined {
  return effectMember(step.type === "CallExpression" ? step.callee : step);
}

/** Whether `callee` runs its arguments one after another: `x.pipe`, `pipe`, `flow`, `Effect.fn` or `Effect.fn("name")`. */
function isPipeline(callee: ESTree.Node): boolean {
  if (callee.type === "Identifier") {
    return callee.name === "pipe" || callee.name === "flow";
  }
  const name = stepName(callee);
  return (
    name === "fn" ||
    name === "fnUntraced" ||
    (callee.type === "MemberExpression" &&
      !callee.computed &&
      callee.property.type === "Identifier" &&
      callee.property.name === "pipe")
  );
}

/** The steps that `call` applies to the result of `child`, in the order they apply. */
function stepsAfter(
  call: ESTree.CallExpression,
  child: ESTree.Node,
): ReadonlyArray<string | undefined> {
  // An options object, as in `Effect.timeoutOrElse({ orElse })`, holds work that runs beside the step.
  const around =
    child.type === "ObjectExpression" ? [] : [effectMember(call.callee)];
  if (!isPipeline(call.callee)) return around;
  const position = call.arguments.findIndex((argument) => argument === child);
  return call.arguments.slice(position + 1).map(stepName);
}

/** Whether the work runs uninterruptibly, which the first step around it that says either way decides. */
function isUninterruptible(work: ESTree.Node): boolean {
  let child: ESTree.Node = work;
  let current: ESTree.Node | null | undefined = work.parent;
  while (current !== null && current !== undefined) {
    if (current.type === "CallExpression") {
      for (const name of stepsAfter(current, child)) {
        if (name === "uninterruptible") return true;
        if (name !== undefined && INTERRUPTING.has(name)) return false;
      }
    }
    child = current;
    current = current.parent;
  }
  return false;
}

function extractTryFunction(call: ESTree.CallExpression): FnNode | undefined {
  const firstArg = call.arguments[0];
  if (firstArg === undefined) return undefined;
  if (
    firstArg.type === "ArrowFunctionExpression" ||
    firstArg.type === "FunctionExpression"
  ) {
    return firstArg;
  }
  if (firstArg.type === "ObjectExpression") {
    for (const prop of firstArg.properties) {
      if (prop.type !== "Property" || prop.computed) continue;
      const isTryKey =
        (prop.key.type === "Identifier" && prop.key.name === "try") ||
        (prop.key.type === "Literal" && prop.key.value === "try");
      if (!isTryKey) continue;
      if (
        prop.value.type === "ArrowFunctionExpression" ||
        prop.value.type === "FunctionExpression"
      ) {
        return prop.value;
      }
    }
  }
  return undefined;
}

function extractSignalParamName(fn: FnNode): string | undefined {
  const firstParam = fn.params[0];
  if (firstParam === undefined) return undefined;
  if (firstParam.type === "Identifier") {
    return firstParam.name;
  }
  if (
    firstParam.type === "AssignmentPattern" &&
    firstParam.left.type === "Identifier"
  ) {
    return firstParam.left.name;
  }
  return undefined;
}

function bodyReferencesIdentifier(
  root: ESTree.Node,
  targetName: string,
): boolean {
  const visited = new Set<unknown>();
  const stack: Array<unknown> = [root];

  while (stack.length > 0) {
    const current = stack.pop();
    if (
      typeof current !== "object" ||
      current === null ||
      visited.has(current)
    ) {
      continue;
    }
    visited.add(current);

    if (Array.isArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }

    const record = current as Record<string, unknown>;
    const type = record.type;

    if (type === "Identifier" && record.name === targetName) {
      return true;
    }

    // Do not count non-computed property keys (`obj.signal`, `{ signal: value }`) as reads
    // unless shorthand `{ signal }` where `value` is also the same Identifier.
    if (type === "MemberExpression" && record.computed !== true) {
      stack.push(record.object);
      continue;
    }
    if (type === "Property" && record.computed !== true) {
      stack.push(record.value);
      continue;
    }

    for (const [key, value] of Object.entries(record)) {
      if (key === "parent" || key === "loc" || key === "range") continue;
      if (typeof value === "object" && value !== null) {
        stack.push(value);
      }
    }
  }

  return false;
}

/** Require Effect.tryPromise callbacks to accept and forward the AbortSignal. */
export const requireTryPromiseAbortSignalRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require Effect.tryPromise callbacks to declare and use the AbortSignal parameter so interrupts and timeouts cancel underlying work.",
    },
    messages: {
      missingSignalParam:
        "Effect.tryPromise ignores Effect's AbortSignal. Accept `(signal)` and forward it to the underlying async call, wrap in `Effect.uninterruptible`, or document why cancellation is impossible.",
      unusedSignalParam:
        "Effect.tryPromise declares `{{name}}` but never forwards it inside the callback body. Pass `{{name}}` to the underlying async call or document why cancellation is impossible.",
    },
  },
  createOnce(context) {
    return {
      CallExpression(node) {
        if (effectMember(node.callee) !== "tryPromise") return;
        if (isUninterruptible(node)) return;

        const fn = extractTryFunction(node);
        if (fn === undefined) return;

        const paramName = extractSignalParamName(fn);
        if (paramName === undefined) {
          context.report({
            node: fn,
            messageId: "missingSignalParam",
          });
          return;
        }

        if (fn.body === null || !bodyReferencesIdentifier(fn.body, paramName)) {
          context.report({
            node: fn,
            messageId: "unusedSignalParam",
            data: { name: paramName },
          });
        }
      },
    };
  },
});
