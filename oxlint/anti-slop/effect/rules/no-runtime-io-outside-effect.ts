import type { ESTree, Scope, Variable } from "@oxlint/plugins";
import { defineRule } from "@oxlint/plugins";
import { isInsideEffectCall } from "../shared/effect-callbacks.ts";

/** The parts that only calculate: all of them, or those that the function accepts. */
type Calculates = true | ((member: string) => boolean);

const only =
  (...members: ReadonlyArray<string>): Calculates =>
  (member) =>
    members.includes(member);

const BUN = only(
  "CryptoHasher",
  "color",
  "concatArrayBuffers",
  "deepEquals",
  "deepMatch",
  "escapeHTML",
  "fileURLToPath",
  "hash",
  "indexOfLine",
  "inspect",
  "pathToFileURL",
  "revision",
  "semver",
  "stringWidth",
  "stripANSI",
  "version",
  "wrapAnsi",
);

const PROCESS = only(
  "arch",
  "config",
  "execPath",
  "exitCode",
  "features",
  "pid",
  "platform",
  "ppid",
  "release",
  "title",
  "version",
  "versions",
);

const MODULES: ReadonlyMap<string, Calculates> = new Map<string, Calculates>([
  ["assert", () => false],
  ["assert/strict", () => false],
  ["async_hooks", true],
  ["buffer", true],
  ["bun", BUN],
  ["bun:ffi", only("FFIType", "suffix")],
  ["bun:sqlite", only("SQLiteError", "constants")],
  ["child_process", () => false],
  ["crypto", only("constants", "createHash", "createHmac", "timingSafeEqual")],
  ["events", true],
  ["fs", only("constants")],
  ["fs/promises", only("constants")],
  ["http", only("METHODS", "STATUS_CODES")],
  ["os", only("EOL", "constants", "devNull")],
  ["path", true],
  ["path/posix", true],
  ["path/win32", true],
  ["process", PROCESS],
  ["punycode", true],
  ["querystring", true],
  ["string_decoder", true],
  ["url", true],
  ["util", (member) => member !== "parseArgs"],
  ["util/types", true],
]);

const SOCKET = only("CLOSED", "CLOSING", "CONNECTING", "OPEN");

/** What works without an import. Effect's own rules report `fetch`, `Date` and timers. */
const GLOBALS: ReadonlyMap<string, Calculates> = new Map<string, Calculates>([
  ["Bun", BUN],
  ["process", PROCESS],
  ["performance", () => false],
  // The `crypto-random-uuid` rule reports the global `randomUUID`.
  ["crypto", only("randomUUID")],
  ["BroadcastChannel", () => false],
  ["EventSource", SOCKET],
  ["WebSocket", SOCKET],
  ["Worker", () => false],
  ["XMLHttpRequest", () => false],
  ["indexedDB", () => false],
  ["localStorage", () => false],
  ["sessionStorage", () => false],
]);

// Built-in modules that code also imports without `node:`.
const BARE =
  /^(?:cluster|dgram|dns(?:\/promises)?|https?|http2|inspector|module|net|perf_hooks|readline(?:\/promises)?|repl|stream(?:\/.+)?|timers(?:\/promises)?|tls|tty|v8|vm|worker_threads|zlib)$/u;

/** What only calculates in a module of the runtime, or undefined for another module. */
function runtimeModule(source: string | undefined): Calculates | undefined {
  if (source === undefined) return undefined;
  const name = source.replace(/^node:/u, "");
  const known = MODULES.get(name);
  if (known !== undefined) return known;
  return name !== source || source.startsWith("bun:") || BARE.test(source)
    ? () => false
    : undefined;
}

const calculates = (part: Calculates, member: string): boolean =>
  part === true || part(member);

/** The text of `"fs"` or a template without a variable. */
function fixedText(node: ESTree.Node | undefined): string | undefined {
  if (node?.type === "TemplateLiteral" && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined;
  }
  return node?.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
}

/** The name after the dot, or undefined when it's calculated. */
function memberName(node: ESTree.MemberExpression): string | undefined {
  if (node.computed) return fixedText(node.property);
  return node.property.type === "Identifier" ? node.property.name : undefined;
}

/** `fs.promises` and the default export are the module again. */
const isModuleAgain = (member: string): boolean =>
  member === "default" || member === "promises";

const exportedName = (name: ESTree.ModuleExportName): string =>
  name.type === "Literal" ? name.value : name.name;

const isExported = (declarator: ESTree.VariableDeclarator): boolean =>
  declarator.parent.parent?.type === "ExportNamedDeclaration";

const TYPE_PARENTS: ReadonlySet<string> = new Set([
  "TSClassImplements",
  "TSInterfaceHeritage",
  "TSQualifiedName",
  "TSTypeQuery",
  "TSTypeReference",
]);

/** The name stands in a type, which is gone when the program runs. */
const isType = ({ parent }: ESTree.Node): boolean =>
  parent?.type === "ExportSpecifier"
    ? parent.exportKind === "type" ||
      (parent.parent.type === "ExportNamedDeclaration" &&
        parent.parent.exportKind === "type")
    : parent !== null && parent !== undefined && TYPE_PARENTS.has(parent.type);

/** Skips what changes nothing about the value: `await`, `!`, `as` and brackets. */
function outermost(node: ESTree.Node): ESTree.Node {
  let current = node;
  while (
    current.parent?.type === "AwaitExpression" ||
    current.parent?.type === "ParenthesizedExpression" ||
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

/**
 * Report each use of the runtime's own input and output that isn't in an
 * Effect: globals such as `Bun` and `process`, and the built-in modules, also
 * through an import, a variable or `require`. The import itself reads nothing.
 */
export const noRuntimeIoOutsideEffectRule = defineRule({
  meta: {
    type: "problem",
    docs: {
      description:
        "Disallow the input and output of Bun, process and the built-in modules outside a callback of an Effect, where a failure has no typed error.",
    },
    messages: {
      runtimeIoOutsideEffect:
        "`{{name}}` works outside an Effect. Use the Effect service for it, such as `FileSystem`, `ChildProcess` or `Clock`, or call it in `Effect.try` or `Effect.tryPromise`.",
    },
  },
  createOnce(context) {
    const report = (node: ESTree.Node, name: string) => {
      if (isOnlyCompared(node) || isInsideEffectCall(node)) return;
      context.report({
        node,
        messageId: "runtimeIoOutsideEffect",
        data: { name },
      });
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

    /** `node` is a whole module, or a global such as `Bun`. */
    const use = (node: ESTree.Node, part: Calculates, name: string) => {
      const value = outermost(node);
      const { parent } = value;
      if (parent?.type === "MemberExpression" && parent.object === value) {
        const member = memberName(parent);
        if (member !== undefined) {
          useMember(parent, part, member, name);
          return;
        }
      }
      if (parent?.type === "VariableDeclarator" && parent.init === value) {
        // Other files can use what this one exports.
        if (part !== true && isExported(parent)) report(node, name);
        follow(parent.id, part, name);
        return;
      }
      if (part !== true) report(node, name);
    };

    /** `node` is one member of a module. */
    const useMember = (
      node: ESTree.Node,
      part: Calculates,
      member: string,
      name: string,
    ) => {
      if (isModuleAgain(member)) {
        use(node, part, name);
        return;
      }
      // The `process-env` rule reports `process.env`.
      if (calculates(part, member) || (part === PROCESS && member === "env")) {
        return;
      }
      report(node, `${name}.${member}`);
      const value = outermost(node);
      const { parent } = value;
      if (parent?.type === "VariableDeclarator" && parent.init === value) {
        everyUse(parent.id, (reference) => {
          report(reference, `${name}.${member}`);
        });
      }
    };

    /** `const x = fs`, `const { rmSync } = fs` and `import * as fs` */
    const follow = (id: ESTree.Node, part: Calculates, name: string) => {
      if (id.type !== "ObjectPattern") {
        everyUse(id, (reference) => {
          use(reference, part, name);
        });
        return;
      }
      for (const property of id.properties) {
        if (property.type !== "Property") {
          follow(property.argument, part, name);
          continue;
        }
        const member =
          !property.computed && property.key.type === "Identifier"
            ? property.key.name
            : undefined;
        if (member === undefined) {
          report(property, name);
          continue;
        }
        const { value } = property;
        followMember(
          value.type === "AssignmentPattern" ? value.left : value,
          part,
          member,
          name,
        );
      }
    };

    /** `local` is the name that one member of a module has here. */
    const followMember = (
      local: ESTree.Node,
      part: Calculates,
      member: string,
      name: string,
    ) => {
      if (isModuleAgain(member)) {
        follow(local, part, name);
      } else if (!calculates(part, member)) {
        everyUse(local, (reference) => {
          report(reference, `${name}.${member}`);
        });
      }
    };

    return {
      Program() {
        const scope = context.sourceCode.scopeManager.globalScope;
        if (scope === null) return;
        // The linter knows `globalThis`, and what a `/* global */` comment names.
        const known = [...scope.set.values()].flatMap((variable) =>
          variable.defs.length === 0 ? variable.references : [],
        );
        for (const { identifier } of new Set([...scope.through, ...known])) {
          const { name } = identifier;
          const { parent } = outermost(identifier);
          // `globalThis.Bun` is `Bun`.
          const viaGlobalThis =
            name === "globalThis" && parent?.type === "MemberExpression";
          const global = viaGlobalThis ? memberName(parent) : name;
          const part = global === undefined ? undefined : GLOBALS.get(global);
          if (global !== undefined && part !== undefined) {
            use(viaGlobalThis ? parent : identifier, part, global);
          }
        }
      },
      ImportDeclaration(node) {
        const part = runtimeModule(node.source.value);
        if (part === undefined || node.importKind === "type") return;
        const name = node.source.value.replace(/^node:/u, "");
        for (const specifier of node.specifiers) {
          if (specifier.type !== "ImportSpecifier") {
            follow(specifier.local, part, name);
          } else if (specifier.importKind !== "type") {
            followMember(
              specifier.local,
              part,
              exportedName(specifier.imported),
              name,
            );
          }
        }
      },
      ExportNamedDeclaration(node) {
        const part = runtimeModule(node.source?.value);
        if (part === undefined || node.exportKind === "type") return;
        for (const specifier of node.specifiers) {
          const member = exportedName(specifier.local);
          if (specifier.exportKind !== "type" && !calculates(part, member)) {
            report(specifier, member);
          }
        }
      },
      ExportAllDeclaration(node) {
        const part = runtimeModule(node.source.value);
        if (part === undefined || part === true || node.exportKind === "type") {
          return;
        }
        report(node, node.source.value);
      },
      ImportExpression(node) {
        const source = fixedText(node.source);
        const part = runtimeModule(source);
        if (source !== undefined && part !== undefined) use(node, part, source);
      },
      CallExpression(node) {
        const source = fixedText(node.arguments[0]);
        if (
          node.callee.type !== "Identifier" ||
          node.callee.name !== "require" ||
          source === undefined
        ) {
          return;
        }
        const part = runtimeModule(source);
        if (part !== undefined) use(node, part, source);
      },
    };
  },
});
