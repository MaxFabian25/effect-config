import type { ESTree } from "@oxlint/plugins";

/** The text of `"fs"` or a template without a variable. */
export function fixedText(node: ESTree.Node | undefined): string | undefined {
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
}

export const keyName = (
  key: ESTree.Node,
  computed: boolean | undefined,
): string | undefined =>
  !computed && key.type === "Identifier" ? key.name : fixedText(key);

/** The name after the dot, or undefined when it's calculated. */
export const memberName = (node: ESTree.MemberExpression): string | undefined =>
  keyName(node.property, node.computed);

/** `program.pipe(Effect.runPromise)` and `pipe(program, Effect.runPromise)` */
export function isPiped({ parent }: ESTree.Node): boolean {
  if (parent?.type !== "CallExpression") return false;
  const { callee } = parent;
  return callee.type === "MemberExpression"
    ? memberName(callee) === "pipe"
    : callee.type === "Identifier" && callee.name === "pipe";
}
