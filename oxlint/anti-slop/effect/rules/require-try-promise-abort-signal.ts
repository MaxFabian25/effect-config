import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

type FnNode = ESTree.ArrowFunctionExpression | ESTree.Function;

function isEffectMemberCall(
  node: ESTree.CallExpression,
  methodName: string,
): boolean {
  const callee = node.callee;
  return (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Effect" &&
    callee.property.type === "Identifier" &&
    callee.property.name === methodName
  );
}

function isUninterruptibleReference(node: ESTree.Node): boolean {
  return (
    node.type === "MemberExpression" &&
    !node.computed &&
    node.object.type === "Identifier" &&
    node.object.name === "Effect" &&
    node.property.type === "Identifier" &&
    node.property.name === "uninterruptible"
  );
}

/** Whether `call` pipes `piped` into Effect.uninterruptible, as `piped.pipe(...)` or `pipe(piped, ...)`. */
function pipesIntoUninterruptible(
  call: ESTree.CallExpression,
  piped: ESTree.Node,
): boolean {
  const { callee } = call;
  const isPipeMethod =
    callee === piped &&
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.property.type === "Identifier" &&
    callee.property.name === "pipe";
  const isPipeFunction =
    callee.type === "Identifier" &&
    callee.name === "pipe" &&
    call.arguments[0] === piped;
  return (
    (isPipeMethod || isPipeFunction) &&
    call.arguments.some(isUninterruptibleReference)
  );
}

function isInsideUninterruptible(node: ESTree.Node): boolean {
  let child: ESTree.Node = node;
  let current: ESTree.Node | null | undefined = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "CallExpression" &&
      (isEffectMemberCall(current, "uninterruptible") ||
        pipesIntoUninterruptible(current, child))
    ) {
      return true;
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
        if (!isEffectMemberCall(node, "tryPromise")) return;
        if (isInsideUninterruptible(node)) return;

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
