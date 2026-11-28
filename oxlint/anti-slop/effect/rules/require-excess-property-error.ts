import { defineRule } from "@oxlint/plugins";

import type { ESTree } from "@oxlint/plugins";

const DECODE_METHODS = new Set([
  "decode",
  "decodeSync",
  "decodeEffect",
  "decodePromise",
  "decodeOption",
  "decodeExit",
  "decodeResult",
  "decodeUnknown",
  "decodeUnknownSync",
  "decodeUnknownEffect",
  "decodeUnknownPromise",
  "decodeUnknownOption",
  "decodeUnknownExit",
  "decodeUnknownResult",
]);

function isSchemaDecodeCall(node: ESTree.CallExpression): string | undefined {
  const callee = node.callee;
  if (
    callee.type === "MemberExpression" &&
    !callee.computed &&
    callee.object.type === "Identifier" &&
    callee.object.name === "Schema" &&
    callee.property.type === "Identifier" &&
    DECODE_METHODS.has(callee.property.name)
  ) {
    return callee.property.name;
  }
  return undefined;
}

function unwrapTypeExpr(
  node: ESTree.Node | null | undefined,
): ESTree.Node | undefined {
  let cur = node ?? undefined;
  while (
    cur !== undefined &&
    (cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "ParenthesizedExpression")
  ) {
    cur = cur.expression;
  }
  return cur;
}

function isStrictExcessPropertyObject(
  node: ESTree.Node | null | undefined,
): boolean {
  const expr = unwrapTypeExpr(node);
  if (expr === undefined || expr.type !== "ObjectExpression") {
    return false;
  }
  for (const prop of expr.properties) {
    if (prop.type !== "Property" || prop.computed) continue;
    const isExcessKey =
      (prop.key.type === "Identifier" &&
        prop.key.name === "onExcessProperty") ||
      (prop.key.type === "Literal" && prop.key.value === "onExcessProperty");
    if (!isExcessKey) continue;
    const value = unwrapTypeExpr(prop.value);
    if (value?.type === "Literal" && value.value === "error") {
      return true;
    }
  }
  return false;
}

function hasOnExcessPropertyError(
  arg: ESTree.Node | undefined,
  strictOptionNames: ReadonlySet<string>,
): boolean {
  const expr = unwrapTypeExpr(arg);
  if (expr === undefined) {
    return false;
  }
  if (expr.type === "Identifier" && strictOptionNames.has(expr.name)) {
    return true;
  }
  return isStrictExcessPropertyObject(expr);
}

/** Require Schema.decode* calls to pass `{ onExcessProperty: "error" }` so excess keys are not silently stripped. */
export const requireExcessPropertyErrorRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        'Require Schema.decode* and Schema.decodeUnknown* calls to pass `{ onExcessProperty: "error" }` instead of silently stripping unknown keys.',
    },
    messages: {
      missingOnExcessProperty:
        'Schema.{{method}} silently strips unknown keys by default. Pass `{ onExcessProperty: "error" }` (or document why excess properties should be stripped).',
    },
  },
  createOnce(context) {
    const strictOptionNames = new Set<string>();

    const recordDecl = (decl: ESTree.VariableDeclaration) => {
      if (decl.kind !== "const") return;
      for (const item of decl.declarations) {
        if (
          item.id.type === "Identifier" &&
          isStrictExcessPropertyObject(item.init)
        ) {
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
          } else if (
            stmt.type === "ExportNamedDeclaration" &&
            stmt.declaration?.type === "VariableDeclaration"
          ) {
            recordDecl(stmt.declaration);
          }
        }
      },
      VariableDeclaration(decl) {
        recordDecl(decl);
      },
      CallExpression(node) {
        const method = isSchemaDecodeCall(node);
        if (method === undefined) return;

        // Form 1: Schema.decodeUnknownSync(MySchema, { onExcessProperty: "error" })
        if (hasOnExcessPropertyError(node.arguments[1], strictOptionNames)) {
          return;
        }

        // Form 2: Schema.decodeEffect(MySchema)(input, { onExcessProperty: "error" })
        const parent = node.parent;
        if (
          parent.type === "CallExpression" &&
          parent.callee === node &&
          hasOnExcessPropertyError(parent.arguments[1], strictOptionNames)
        ) {
          return;
        }

        context.report({
          node,
          messageId: "missingOnExcessProperty",
          data: { method },
        });
      },
    };
  },
});
