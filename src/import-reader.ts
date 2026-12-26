/** Finds the imports of a TypeScript or JavaScript file by reading its tokens. */

import {
  isIdent,
  isMemberName,
  isPunct,
  opensBracket,
  readTokens,
} from "./source-reader.ts";
import type { Token } from "./source-reader.ts";

export type ImportKind =
  | "import-statement"
  | "import-type"
  | "dynamic-import"
  | "export-from"
  | "export-type"
  | "require-call"
  | "unknown-form";

export interface ExtractedImport {
  readonly specifier: string;
  readonly kind: ImportKind;
}

function parseNamedSpecifiers(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
): { readonly next: number; readonly allTypeOnly: boolean } | undefined {
  if (!isPunct(tokens[openIdx], "{")) return undefined;
  let j = openIdx + 1;
  let specifierCount = 0;
  let typeOnlyCount = 0;

  while (j < tokens.length) {
    const tok = tokens[j];
    if (isPunct(tok, "}")) {
      return {
        next: j + 1,
        allTypeOnly: specifierCount > 0 && specifierCount === typeOnlyCount,
      };
    }
    if (isPunct(tok, ",")) {
      j += 1;
      continue;
    }
    let isInlineType = false;
    // `type as a` renames a value called `type`. `type as` and `type as as a` import a type called `as`.
    if (
      isIdent(tok, "type") &&
      (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string") &&
      (!isIdent(tokens[j + 1], "as") ||
        tokens[j + 2]?.kind === "punct" ||
        (isIdent(tokens[j + 2], "as") && tokens[j + 3]?.kind !== "punct"))
    ) {
      isInlineType = true;
      j += 1;
    }
    const nameTok = tokens[j];
    if (nameTok?.kind !== "ident" && nameTok?.kind !== "string") {
      return undefined;
    }
    j += 1;
    if (isIdent(tokens[j], "as")) {
      const aliasTok = tokens[j + 1];
      if (aliasTok?.kind !== "ident" && aliasTok?.kind !== "string") {
        return undefined;
      }
      j += 2;
    }
    specifierCount += 1;
    if (isInlineType) typeOnlyCount += 1;
  }
  return undefined;
}

export function isRuntimeKind(kind: ImportKind): boolean {
  return kind !== "import-type" && kind !== "export-type";
}

/** When one file imports a module twice, the kind that says more about it wins. */
function kindRank(kind: ImportKind): number {
  if (!isRuntimeKind(kind)) return 0;
  return kind === "unknown-form" ? 1 : 2;
}

/** Where the bracket closes that is open at `start`. */
function closingBracket(tokens: ReadonlyArray<Token>, start: number): number {
  let depth = 0;
  let j = start;
  for (; j < tokens.length; j += 1) {
    if (opensBracket(tokens[j])) depth += 1;
    else if (isPunct(tokens[j], ")")) {
      if (depth === 0) break;
      depth -= 1;
    }
  }
  return j;
}

/**
 * The path that a call names whose `(` is at `openIdx`. A path that goes on after its
 * first string, such as `"./a/" + name`, is computed.
 */
function fixedPath(
  tokens: ReadonlyArray<Token>,
  openIdx: number,
): string | undefined {
  let j = openIdx;
  while (isPunct(tokens[j], "(")) j += 1;
  const arg = tokens[j];
  if (j === openIdx || arg?.kind !== "string") return undefined;
  const isCast = (tok: Token | undefined) =>
    isIdent(tok, "as") || isIdent(tok, "satisfies");
  // Each bracket inside the call's own one has to close right after the path too.
  for (let inner = j - openIdx - 1; inner > 0; inner -= 1) {
    j += 1;
    if (isCast(tokens[j])) j = closingBracket(tokens, j);
    if (!isPunct(tokens[j], ")")) return undefined;
  }
  const next = tokens[j + 1];
  const ends = isPunct(next, ")") || isPunct(next, ",") || isCast(next);
  return ends ? arg.value : undefined;
}

/**
 * The module that the statement names whose `import` or `export` is at `start`. Only
 * names, lists and `*` can stand between that word and `from "module"`.
 */
function unknownFormSpecifier(
  tokens: ReadonlyArray<Token>,
  start: number,
): string | undefined {
  for (let j = start + 1; j < tokens.length; j += 1) {
    const tok = tokens[j];
    const next = tokens[j + 1];
    if (isIdent(tok, "from") && next?.kind === "string") return next.value;
    if (isIdent(tok, "import") || isIdent(tok, "export")) return undefined;
    if (tok?.kind === "ident") continue;
    if (tok?.kind !== "punct" || !"{},*".includes(tok.value)) return undefined;
  }
  return undefined;
}

export function extractModuleImports(
  src: string,
  relPath: string,
): ReadonlyArray<ExtractedImport> {
  const tokens = readTokens(src, relPath);
  const bySpecifier = new Map<string, ImportKind>();

  const add = (specifier: string, kind: ImportKind) => {
    const prev = bySpecifier.get(specifier);
    if (prev === undefined) {
      bySpecifier.set(specifier, kind);
      return;
    }
    if (kindRank(kind) > kindRank(prev)) {
      bySpecifier.set(specifier, kind);
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isMemberName(tokens, i)) continue;

    if (isIdent(tok, "require")) {
      const optional =
        isPunct(tokens[i + 1], "?") && isPunct(tokens[i + 2], ".");
      const specifier = fixedPath(tokens, i + (optional ? 3 : 1));
      if (specifier !== undefined) add(specifier, "require-call");
      continue;
    }

    if (isIdent(tok, "import")) {
      const nxt = tokens[i + 1];
      if (isPunct(nxt, "(")) {
        const specifier = fixedPath(tokens, i + 1);
        const end = closingBracket(tokens, i + 2);
        const member = tokens[end + 2];
        // A promise has only these members, so any other name is a type's.
        const isType =
          isIdent(tokens[i - 1], "typeof") ||
          (isPunct(tokens[end + 1], ".") &&
            member?.kind === "ident" &&
            !["then", "catch", "finally"].includes(member.value));
        if (specifier !== undefined) {
          add(specifier, isType ? "import-type" : "dynamic-import");
        }
        continue;
      }
      if (nxt?.kind === "string") {
        add(nxt.value, "import-statement");
        continue;
      }
      // `import.defer("./a")`
      if (isPunct(nxt, ".")) {
        const specifier = fixedPath(tokens, i + 3);
        const known =
          isIdent(tokens[i + 2], "defer") || isIdent(tokens[i + 2], "source");
        if (specifier !== undefined) {
          add(specifier, known ? "dynamic-import" : "unknown-form");
        }
        continue;
      }
      let j = i + 1;
      let statementTypeOnly = false;
      if (
        (isIdent(tokens[j], "defer") && isPunct(tokens[j + 1], "*")) ||
        (isIdent(tokens[j], "source") &&
          isIdent(tokens[j + 1]) &&
          isIdent(tokens[j + 2], "from"))
      ) {
        j += 1;
      } else if (
        isIdent(tokens[j], "type") &&
        (isPunct(tokens[j + 1], "{") ||
          isPunct(tokens[j + 1], "*") ||
          (isIdent(tokens[j + 1]) &&
            (!isIdent(tokens[j + 1], "from") ||
              isIdent(tokens[j + 2], "from"))))
      ) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (
        isPunct(tokens[j], "*") &&
        isIdent(tokens[j + 1], "as") &&
        isIdent(tokens[j + 2])
      ) {
        j += 3;
        ok = true;
      } else if (isPunct(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      } else if (isIdent(tokens[j])) {
        j += 1;
        ok = true;
        if (isPunct(tokens[j], ",")) {
          j += 1;
          if (
            isPunct(tokens[j], "*") &&
            isIdent(tokens[j + 1], "as") &&
            isIdent(tokens[j + 2])
          ) {
            j += 3;
          } else if (isPunct(tokens[j], "{")) {
            const parsed = parseNamedSpecifiers(tokens, j);
            if (parsed !== undefined) {
              j = parsed.next;
            } else {
              ok = false;
            }
          } else {
            ok = false;
          }
        }
      }
      const specTok = tokens[j + 1];
      if (ok && isIdent(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "import-type" : "import-statement");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i);
      if (unknown !== undefined) add(unknown, "unknown-form");
      continue;
    }

    if (isIdent(tok, "export")) {
      let j = i + 1;
      let statementTypeOnly = false;
      if (
        isIdent(tokens[j], "type") &&
        (isPunct(tokens[j + 1], "*") || isPunct(tokens[j + 1], "{"))
      ) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct(tokens[j], "*")) {
        j += 1;
        if (
          isIdent(tokens[j], "as") &&
          (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string")
        ) {
          j += 2;
        }
        ok = true;
      } else if (isPunct(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      }
      const specTok = tokens[j + 1];
      if (ok && isIdent(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "export-type" : "export-from");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i);
      if (unknown !== undefined) add(unknown, "unknown-form");
    }
  }

  return [...bySpecifier.entries()].map(([specifier, kind]) => ({
    specifier,
    kind,
  }));
}
