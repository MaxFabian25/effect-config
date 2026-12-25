import type { Definition, ESTree, Scope, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { isInsideEffectCall } from "../shared/effect-callbacks.ts";
import {
  globalPart,
  IMPORT_META,
  leavesEffect,
  runsEffect,
  runtimeModule,
} from "../shared/runtime-parts.ts";
import type { FixedArgument, Part } from "../shared/runtime-parts.ts";

/** The text of `"fs"` or a template without a variable. */
function fixedText(node: ESTree.Node | undefined): string | undefined {
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
}

const keyName = (
  key: ESTree.Node,
  computed: boolean | undefined,
): string | undefined =>
  !computed && key.type === "Identifier" ? key.name : fixedText(key);

/** The name after the dot, or undefined when it's calculated. */
const memberName = (node: ESTree.MemberExpression): string | undefined =>
  keyName(node.property, node.computed);

const exportedName = (name: ESTree.ModuleExportName): string =>
  name.type === "Literal" ? name.value : name.name;

const isExported = (declarator: ESTree.VariableDeclarator): boolean =>
  declarator.parent.parent?.type === "ExportNamedDeclaration";

const TYPE_PARENTS: ReadonlySet<string> = new Set([
  "TSAbstractMethodDefinition",
  "TSAbstractPropertyDefinition",
  "TSClassImplements",
  "TSInterfaceHeritage",
  "TSMethodSignature",
  "TSPropertySignature",
  "TSQualifiedName",
  "TSTypeQuery",
  "TSTypeReference",
]);

/** The name stands in a type, which is gone when the program runs. */
function isType({ parent }: ESTree.Node): boolean {
  if (parent?.type === "ExportSpecifier") {
    return (
      parent.exportKind === "type" ||
      (parent.parent.type === "ExportNamedDeclaration" &&
        parent.parent.exportKind === "type")
    );
  }
  return (
    parent !== null &&
    parent !== undefined &&
    (TYPE_PARENTS.has(parent.type) ||
      (parent.type === "PropertyDefinition" && parent.declare === true))
  );
}

/** `{ a: "b" } as const` */
const isAsConst = (node: ESTree.Node): boolean =>
  node.type === "TSSatisfiesExpression"
    ? isAsConst(node.expression)
    : node.type === "TSAsExpression" &&
      node.typeAnnotation.type === "TSTypeReference" &&
      node.typeAnnotation.typeName.type === "Identifier" &&
      node.typeAnnotation.typeName.name === "const";

/** Skips what changes nothing about the value: `await`, `!` and `as`. */
function outermost(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.parent?.type === "AwaitExpression" ||
    current.parent?.type === "TSAsExpression" ||
    current.parent?.type === "TSNonNullExpression" ||
    current.parent?.type === "TSSatisfiesExpression"
  ) {
    current = current.parent;
  }
  return current;
}

/** `typeof Bun`, `x instanceof http.Server` and `interface A extends fs.Stats` call nothing. */
function isOnlyCompared(node: ESTree.Node): boolean {
  const value = outermost(node);
  const { parent } = value;
  return (
    isType(value) ||
    (parent?.type === "UnaryExpression" && parent.operator === "typeof") ||
    (parent?.type === "BinaryExpression" &&
      parent.operator === "instanceof" &&
      parent.right === value)
  );
}

/** `declare const Bun: …` gives a type to something that the runtime has. */
const isDeclaredOnly = ({ node }: Definition): boolean =>
  ("declare" in node && node.declare === true) ||
  (node.type === "VariableDeclarator" &&
    node.parent.type === "VariableDeclaration" &&
    node.parent.declare === true);

/** `process.title = "a"` and `delete Error.prototype.cause`, but not `dir = "a"` for `let dir = import.meta.dir` */
function isChanged(node: ESTree.Node): boolean {
  let current = outermost(node);
  while (
    current.parent?.type === "MemberExpression" &&
    current.parent.object === current
  ) {
    current = outermost(current.parent);
  }
  const { parent } = current;
  return (
    current.type === "MemberExpression" &&
    ((parent?.type === "AssignmentExpression" && parent.left === current) ||
      parent?.type === "UpdateExpression" ||
      (parent?.type === "UnaryExpression" && parent.operator === "delete"))
  );
}

type Call = ESTree.CallExpression | ESTree.NewExpression;

/** The call or the `new` that `node` is the function or the class of. */
function callOf(node: ESTree.Node): Call | undefined {
  const value = outermost(node);
  const { parent } = value;
  return (parent?.type === "CallExpression" ||
    parent?.type === "NewExpression") &&
    parent.callee === value
    ? parent
    : undefined;
}

/** The variable that gets the value, as in `const files = fs`. */
function declaratorOf(
  node: ESTree.Node,
): ESTree.VariableDeclarator | undefined {
  const value = outermost(node);
  const { parent } = value;
  return parent?.type === "VariableDeclarator" && parent.init === value
    ? parent
    : undefined;
}

/** `program.pipe(Effect.runPromise)` and `pipe(program, Effect.runPromise)` */
function isPiped({ parent }: ESTree.Node): boolean {
  if (parent?.type !== "CallExpression") return false;
  const { callee } = parent;
  return callee.type === "MemberExpression"
    ? memberName(callee) === "pipe"
    : callee.type === "Identifier" && callee.name === "pipe";
}

function isInFunction(node: ESTree.Node): boolean {
  let current = node.parent;
  while (current !== null && current !== undefined) {
    if (
      current.type === "ArrowFunctionExpression" ||
      current.type === "FunctionDeclaration" ||
      current.type === "FunctionExpression"
    ) {
      return true;
    }
    current = current.parent;
  }
  return false;
}

/** A CommonJS file exports by changing these. */
const MODULE_NAMES: ReadonlySet<string> = new Set(["exports", "module"]);

/** `fs.promises` and the default export are the module again. */
const memberPart = (part: Part, member: string): Part =>
  member === "default" || member === "promises"
    ? part
    : (part.member?.(member) ?? {});

/**
 * Report what can fail, or works on something outside the program, and isn't
 * in an Effect: everything that the runtime gives without an import, the
 * built-in modules, code that loads later, and the functions of Effect that
 * throw or run an Effect. `runtime-parts.ts` names what only calculates, so
 * that something new counts until somebody has looked at it.
 */
export const requireEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Require an Effect for whatever can fail or works on something outside the program, such as files, the clock, settings or JSON text.",
    },
    messages: {
      outsideEffect:
        "`{{name}}` can fail, or works on something outside the program. Use Effect's service or function for it, such as `FileSystem`, `Clock`, `Config` or `Schema`, or call it in `Effect.try` or `Effect.tryPromise`.",
      runsEffect:
        "`{{name}}` makes a plain function of an Effect, so its error has no type. Return the Effect, and run it once at the top level of the file that starts the program.",
    },
  },
  createOnce(context) {
    const report = (
      node: ESTree.Node,
      name: string,
      messageId: "outsideEffect" | "runsEffect" = "outsideEffect",
    ) => {
      if (isOnlyCompared(node) || isInsideEffectCall(node)) return;
      context.report({ node, messageId, data: { name } });
    };

    const findVariable = (declared: ESTree.Node): Variable | undefined => {
      if (declared.type !== "Identifier") return undefined;
      let scope: Scope | null = context.sourceCode.getScope(declared);
      while (scope !== null) {
        const found = scope.set.get(declared.name);
        if (found !== undefined) return found;
        scope = scope.upper;
      }
      return undefined;
    };

    const everyUse = (
      declared: ESTree.Node,
      visit: (reference: ESTree.Node) => void,
    ) => {
      for (const { identifier, init } of findVariable(declared)?.references ??
        []) {
        if (!init) visit(identifier);
      }
    };

    /** `String.raw`, unless the file has a `String` of its own. */
    const isRawText = (tag: ESTree.Node): boolean =>
      tag.type === "MemberExpression" &&
      memberName(tag) === "raw" &&
      tag.object.type === "Identifier" &&
      tag.object.name === "String" &&
      !findVariable(tag.object)?.defs.length;

    /** The value of `"https://example.com"`, also through a `const`, or undefined when it can differ. */
    const fixedValue = (
      node: ESTree.Node,
      seen: ReadonlySet<ESTree.Node> = new Set(),
    ): FixedArgument => {
      if (seen.has(node)) return undefined;
      const inner = new Set(seen).add(node);
      const isFixed = (part: ESTree.Node | null | undefined): boolean =>
        part !== null &&
        part !== undefined &&
        fixedValue(part, inner) !== undefined;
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
          return isRawText(node.tag)
            ? fixedValue(node.quasi, inner)
            : undefined;
        case "ArrayExpression":
          return node.elements.every(isFixed) ? node : undefined;
        case "ObjectExpression":
          return node.properties.every(
            (property) =>
              property.type === "Property" &&
              !property.computed &&
              isFixed(property.value),
          )
            ? node
            : undefined;
        case "MemberExpression":
          return node.object.type === "MetaProperty" &&
            memberPart(IMPORT_META, memberName(node) ?? "").use === undefined
            ? node
            : undefined;
        case "Identifier": {
          const definition = findVariable(node)?.defs[0]?.node;
          if (
            definition?.type !== "VariableDeclarator" ||
            definition.parent.type !== "VariableDeclaration" ||
            definition.parent.kind !== "const" ||
            definition.id.type !== "Identifier" ||
            definition.init === null
          ) {
            return undefined;
          }
          const value = fixedValue(definition.init, inner);
          // An object or a list can get other values after its `const`.
          const canChange =
            (value?.type === "ObjectExpression" ||
              value?.type === "ArrayExpression") &&
            !isAsConst(definition.init);
          return canChange ? undefined : value;
        }
        default:
          return undefined;
      }
    };

    const fixedArguments = (call: Call): ReadonlyArray<FixedArgument> =>
      call.arguments.map((argument) => fixedValue(argument));

    const check = (node: ESTree.Node, { use }: Part, name: string) => {
      if (use === undefined) {
        if (isChanged(node) && !MODULE_NAMES.has(name)) report(node, name);
        return;
      }
      const call = callOf(node);
      if (use.onlyCalled && call === undefined) return;
      if (call !== undefined && use.harmless?.(fixedArguments(call))) return;
      if (use.onlyInFunctions && !isInFunction(node)) return;
      report(node, name);
    };

    /** `node` is a part of the runtime, such as `fs`, `fs.rmSync` or `Date`. */
    const visit = (node: ESTree.Node, part: Part, name: string) => {
      const value = outermost(node);
      const { parent } = value;
      if (
        part.member !== undefined &&
        parent?.type === "MemberExpression" &&
        parent.object === value
      ) {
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
      // Other files can use what this one exports.
      if (part.member === undefined || isExported(declarator)) {
        check(node, part, name);
      }
      follow(declarator.id, part, name);
    };

    /** `const x = fs`, `const { rmSync } = fs` and `import * as fs` */
    const follow = (id: ESTree.Node, part: Part, name: string) => {
      if (id.type !== "ObjectPattern") {
        everyUse(id, (reference) => {
          visit(reference, part, name);
        });
        return;
      }
      if (part.member === undefined) return;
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
        follow(
          value.type === "AssignmentPattern" ? value.left : value,
          memberPart(part, member),
          `${name}.${member}`,
        );
      }
    };

    /** `node` is one of Effect's functions that throw or run an Effect. */
    const visitLeaving = (node: ESTree.Node, name: string) => {
      const call = callOf(node);
      const isHarmless = runsEffect(name)
        ? !isInFunction(node) && (call !== undefined || isPiped(node))
        : call !== undefined &&
          call.arguments.length > 0 &&
          !fixedArguments(call).includes(undefined);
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

    const visitLoaded = (node: ESTree.Node, source: string | undefined) => {
      const part = runtimeModule(source);
      if (part === undefined) report(node, source ?? "import");
      else visit(node, part, source?.replace(/^node:/u, "") ?? "");
    };

    return {
      Program() {
        const { scopeManager } = context.sourceCode;
        const scope = scopeManager.globalScope;
        if (scope === null) return;
        // The linter knows some names itself, and what a `/* global */` comment names.
        const known = [...scope.set.values()].flatMap((variable) =>
          variable.defs.length === 0 ? variable.references : [],
        );
        const declared = scopeManager.scopes.flatMap(({ set }) =>
          [...set.values()].flatMap(({ defs, references }) =>
            defs.length > 0 && defs.every(isDeclaredOnly) ? references : [],
          ),
        );
        for (const { identifier } of new Set([
          ...scope.through,
          ...known,
          ...declared,
        ])) {
          visit(identifier, globalPart(identifier.name), identifier.name);
        }
      },
      ImportDeclaration(node) {
        if (node.importKind === "type") return;
        const source = node.source.value;
        const part = runtimeModule(source);
        const isEffect = /^(?:@effect\/|effect(?:\/|$))/u.test(source);
        const name = source.replace(/^node:/u, "");
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") {
            if (part !== undefined) follow(specifier.local, part, name);
            continue;
          }
          if (specifier.importKind === "type") continue;
          const member = exportedName(specifier.imported);
          if (part !== undefined) {
            follow(
              specifier.local,
              memberPart(part, member),
              `${name}.${member}`,
            );
          } else if (isEffect && leavesEffect(member)) {
            everyUse(specifier.local, (reference) => {
              visitLeaving(reference, member);
            });
          }
        }
      },
      TSImportEqualsDeclaration({ id, moduleReference }) {
        if (moduleReference.type !== "TSExternalModuleReference") return;
        const source = moduleReference.expression.value;
        const part = runtimeModule(source);
        if (part !== undefined) follow(id, part, source.replace(/^node:/u, ""));
      },
      ExportNamedDeclaration(node) {
        const part = runtimeModule(node.source?.value);
        if (part === undefined || node.exportKind === "type") return;
        for (const specifier of node.specifiers) {
          const member = exportedName(specifier.local);
          if (
            specifier.exportKind !== "type" &&
            memberPart(part, member).use !== undefined
          ) {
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
        if (
          node.callee.type === "Identifier" &&
          node.callee.name === "require"
        ) {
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
        if (name !== undefined && leavesEffect(name)) visitLeaving(node, name);
      },
      ObjectPattern(node) {
        for (const property of node.properties) {
          if (property.type !== "Property") continue;
          const name = keyName(property.key, property.computed);
          if (name === undefined || !leavesEffect(name)) continue;
          const { value } = property;
          everyUse(
            value.type === "AssignmentPattern" ? value.left : value,
            (reference) => {
              visitLeaving(reference, name);
            },
          );
        }
      },
    };
  },
});
