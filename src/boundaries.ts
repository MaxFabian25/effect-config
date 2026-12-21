import * as path from "node:path";
import { Effect, Predicate, Result, Schema } from "effect";
import { DoctorFileSystem } from "./fs.ts";
import { parseJsonc } from "./jsonc.ts";

export type BoundaryCategory =
  | "raw-json-parse"
  | "raw-throw-native-error"
  | "manual-effect-run-in-test"
  | "data-tagged-error"
  | "strict-boundaries-preset";

export const BOUNDARY_CATEGORIES: ReadonlyArray<BoundaryCategory> = [
  "raw-json-parse",
  "raw-throw-native-error",
  "manual-effect-run-in-test",
  "data-tagged-error",
  "strict-boundaries-preset",
];

export class BoundaryAuditError extends Schema.TaggedError<
  BoundaryAuditError,
  { readonly brand: unique symbol }
>()("BoundaryAuditError", {
  path: Schema.String,
  message: Schema.String,
}) {}

export interface BoundarySite {
  readonly category: BoundaryCategory;
  readonly file: string;
  readonly line: number;
  readonly location: string;
  readonly message: string;
}

export interface RepoBoundaryAudit {
  readonly path: string;
  readonly name: string;
  readonly filesScanned: number;
  readonly counts: Readonly<Record<BoundaryCategory, number>>;
  readonly totalFindings: number;
  readonly sites: ReadonlyArray<BoundarySite>;
}

export interface BoundaryAuditReport {
  readonly repos: ReadonlyArray<RepoBoundaryAudit>;
  readonly totalFindings: number;
  readonly exitCode: number;
}

export interface BoundaryAuditOptions {
  readonly strict?: boolean | undefined;
}

interface SourceToken {
  readonly kind: "ident" | "string" | "number" | "punct";
  readonly value: string;
  readonly line: number;
}

const SKIP_DIRS = new Set<string>([
  "node_modules",
  ".git",
  "dist",
  "target",
  "coverage",
  ".turbo",
  ".next",
  ".svelte-kit",
  ".venv",
  ".sync",
]);

const SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
const DECL_FILE_RE = /\.d\.[cm]?ts$/u;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]sx?)$/u;

const EFFECT_BODY_METHODS = new Set<string>([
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
const EFFECT_TRY_METHODS = new Set<string>(["try", "tryPromise"]);
const EFFECT_RUN_METHODS = new Set<string>(["runPromise", "runSync"]);
const NATIVE_ERROR_NAMES = new Set<string>([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError",
]);
const TEST_HOOK_NAMES = new Set<string>([
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach",
]);
const VITEST_IMPORT_SOURCES = new Set<string>([
  "vitest",
  "vite-plus/test",
  "@effect/vitest",
]);
const REGEX_PRE_KW = new Set<string>([
  "return",
  "throw",
  "case",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);
const REGEX_PRE_PUNCT = new Set<string>([
  "(",
  "[",
  "{",
  ",",
  ";",
  ":",
  "=",
  "?",
  "!",
  "&",
  "|",
  "^",
  "~",
  "+",
  "-",
  "*",
  "/",
  "%",
  "<",
  ">",
]);

function toPosix(filePath: string): string {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}

function isInsideSrc(relPosix: string): boolean {
  return relPosix.startsWith("src/") || relPosix.includes("/src/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function isIdentStart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
}

function isIdentPart(ch: string): boolean {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || (code >= 48 && code <= 57);
}

function canStartRegex(
  prev: SourceToken | undefined,
  isTsx: boolean,
  source: string,
  slashIdx: number,
): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "punct") {
    if (isTsx && source[slashIdx - 1] === "<" && source[slashIdx - 2] !== "<") {
      return false;
    }
    return REGEX_PRE_PUNCT.has(prev.value);
  }
  if (prev.kind === "ident") {
    return REGEX_PRE_KW.has(prev.value);
  }
  return false;
}

/** Comment-, string-, template-, and regex-aware TypeScript tokenizer that preserves 1-based line numbers. */
export function tokenizeSource(
  source: string,
  isTsx: boolean = false,
): ReadonlyArray<SourceToken> {
  const tokens: Array<SourceToken> = [];
  const len = source.length;
  const tplDepths: Array<number> = [];
  let line = 1;
  let i = 0;

  if (source.startsWith("#!")) {
    while (i < len && source[i] !== "\n") {
      i += 1;
    }
  }

  while (i < len) {
    const ch = source[i];
    if (ch === undefined) break;
    const next = source[i + 1];

    if (ch === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\r") {
      i += 1;
      continue;
    }

    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
        i += 1;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }

    if (ch === "/" && canStartRegex(tokens.at(-1), isTsx, source, i)) {
      const startLine = line;
      i += 1;
      let inClass = false;
      while (i < len) {
        const cur = source[i];
        if (cur === undefined || cur === "\n" || cur === "\r") break;
        if (cur === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === "[") inClass = true;
        else if (cur === "]") inClass = false;
        else if (cur === "/" && !inClass) {
          i += 1;
          while (i < len && /[A-Za-z]/u.test(source[i] ?? "")) {
            i += 1;
          }
          break;
        }
        i += 1;
      }
      tokens.push({ kind: "number", value: "/re/", line: startLine });
      continue;
    }

    if (ch === "'" || ch === '"') {
      const startLine = line;
      const quote = ch;
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        const cur = source[i];
        if (cur === undefined || cur === "\n" || cur === "\r") break;
        if (cur === "\\" && i + 1 < len) {
          const esc = source[i + 1];
          if (esc === "\n") {
            line += 1;
            i += 2;
            continue;
          }
          if (esc === "\r") {
            if (source[i + 2] === "\n") {
              line += 1;
              i += 3;
            } else {
              i += 2;
            }
            continue;
          }
          val += esc ?? "";
          i += 2;
          continue;
        }
        if (cur === quote) {
          closed = true;
          i += 1;
          break;
        }
        val += cur;
        i += 1;
      }
      if (closed) {
        tokens.push({ kind: "string", value: val, line: startLine });
      }
      continue;
    }

    if (ch === "`") {
      const startLine = line;
      i += 1;
      let val = "";
      let hasExpr = false;
      while (i < len) {
        const cur = source[i];
        if (cur === undefined) break;
        if (cur === "\n") {
          line += 1;
          val += cur;
          i += 1;
          continue;
        }
        if (cur === "\\" && i + 1 < len) {
          if (source[i + 1] === "\n") line += 1;
          val += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (cur === "$" && source[i + 1] === "{") {
          hasExpr = true;
          tplDepths.push(0);
          i += 2;
          break;
        }
        if (cur === "`") {
          i += 1;
          break;
        }
        val += cur;
        i += 1;
      }
      tokens.push(
        hasExpr
          ? { kind: "punct", value: "(", line: startLine }
          : { kind: "string", value: val, line: startLine },
      );
      continue;
    }

    if (tplDepths.length > 0) {
      if (ch === "{") {
        const last = tplDepths.at(-1) ?? 0;
        tplDepths[tplDepths.length - 1] = last + 1;
      } else if (ch === "}") {
        const last = tplDepths.at(-1) ?? 0;
        if (last === 0) {
          tplDepths.pop();
          tokens.push({ kind: "punct", value: ")", line });
          i += 1;
          while (i < len) {
            const cur = source[i];
            if (cur === undefined) break;
            if (cur === "\n") {
              line += 1;
              i += 1;
              continue;
            }
            if (cur === "\\" && i + 1 < len) {
              if (source[i + 1] === "\n") line += 1;
              i += 2;
              continue;
            }
            if (cur === "$" && source[i + 1] === "{") {
              tplDepths.push(0);
              tokens.push({ kind: "punct", value: "(", line });
              i += 2;
              break;
            }
            if (cur === "`") {
              i += 1;
              break;
            }
            i += 1;
          }
          continue;
        }
        tplDepths[tplDepths.length - 1] = last - 1;
      }
    }

    if (isIdentStart(ch)) {
      const startLine = line;
      const start = i;
      i += 1;
      while (i < len && isIdentPart(source[i] ?? "")) {
        i += 1;
      }
      tokens.push({
        kind: "ident",
        value: source.slice(start, i),
        line: startLine,
      });
      continue;
    }

    if (ch >= "0" && ch <= "9") {
      const startLine = line;
      const start = i;
      i += 1;
      while (i < len && /[0-9A-Za-z_$.]/u.test(source[i] ?? "")) {
        i += 1;
      }
      tokens.push({
        kind: "number",
        value: source.slice(start, i),
        line: startLine,
      });
      continue;
    }

    if (ch === "=" && next === ">") {
      tokens.push({ kind: "punct", value: "=>", line });
      i += 2;
      continue;
    }

    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      tokens.push({ kind: "punct", value: `${ch}${next}`, line });
      i += 2;
      continue;
    }

    tokens.push({ kind: "punct", value: ch, line });
    i += 1;
  }

  return tokens;
}

type DelimRole =
  | "other"
  | "effect-body-call"
  | "effect-try-call"
  | "effect-try-obj"
  | "effect-body-fn"
  | "effect-try-fn"
  | "plain-fn"
  | "test-call"
  | "hook-call";

interface DelimFrame {
  readonly open: "(" | "{";
  readonly role: DelimRole;
  readonly expectTryFn?: boolean | undefined;
}

function isIdent(tok: SourceToken | undefined, value?: string): boolean {
  return (
    tok !== undefined &&
    tok.kind === "ident" &&
    (value === undefined || tok.value === value)
  );
}

function isPunct(tok: SourceToken | undefined, value: string): boolean {
  return tok !== undefined && tok.kind === "punct" && tok.value === value;
}

function classifyCallBeforeParen(
  tokens: ReadonlyArray<SourceToken>,
  parenIdx: number,
): DelimRole {
  // Pattern 1: Effect.<method>(...)
  const prev1 = tokens[parenIdx - 1];
  const prev2 = tokens[parenIdx - 2];
  const prev3 = tokens[parenIdx - 3];
  if (
    prev1 !== undefined &&
    prev1.kind === "ident" &&
    isPunct(prev2, ".") &&
    isIdent(prev3, "Effect") &&
    !isPunct(tokens[parenIdx - 4], ".")
  ) {
    if (EFFECT_BODY_METHODS.has(prev1.value)) return "effect-body-call";
    if (EFFECT_TRY_METHODS.has(prev1.value)) return "effect-try-call";
  }

  // Pattern 2: Effect.fn("traceName")(...)
  if (isPunct(prev1, ")")) {
    let depth = 0;
    let openIdx = -1;
    for (let k = parenIdx - 1; k >= 0; k -= 1) {
      if (isPunct(tokens[k], ")")) depth += 1;
      else if (isPunct(tokens[k], "(")) {
        depth -= 1;
        if (depth === 0) {
          openIdx = k;
          break;
        }
      }
    }
    if (openIdx >= 3) {
      const m = tokens[openIdx - 1];
      const dot = tokens[openIdx - 2];
      const obj = tokens[openIdx - 3];
      if (isIdent(m, "fn") && isPunct(dot, ".") && isIdent(obj, "Effect")) {
        return "effect-body-call";
      }
    }
  }

  // Pattern 3: test(...), it(...), test.only(...), test.each(...)(...), beforeAll(...)
  let cursor = parenIdx - 1;
  while (cursor >= 0) {
    const t = tokens[cursor];
    if (isPunct(t, ")")) {
      let depth = 0;
      let matched = -1;
      for (let k = cursor; k >= 0; k -= 1) {
        if (isPunct(tokens[k], ")")) depth += 1;
        else if (isPunct(tokens[k], "(")) {
          depth -= 1;
          if (depth === 0) {
            matched = k;
            break;
          }
        }
      }
      if (matched < 0) break;
      cursor = matched - 1;
      continue;
    }
    if (isIdent(t) && cursor >= 1 && isPunct(tokens[cursor - 1], ".")) {
      cursor -= 2;
      continue;
    }
    if (t !== undefined && t.kind === "ident") {
      if (TEST_HOOK_NAMES.has(t.value)) return "hook-call";
      if (t.value === "test" || t.value === "it") return "test-call";
    }
    break;
  }

  return "other";
}

function hasVitestImport(tokens: ReadonlyArray<SourceToken>): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isIdent(tok, "from") && !isPunct(tokens[i - 1], ".")) {
      const next = tokens[i + 1];
      if (next?.kind === "string" && VITEST_IMPORT_SOURCES.has(next.value)) {
        return true;
      }
    }
  }
  return false;
}

const RETURN_TYPE_OBJECT_PREFIX_PUNCT = new Set([
  ":",
  "|",
  "&",
  "=>",
  "?",
  ",",
]);

const RETURN_TYPE_OBJECT_PREFIX_IDENTS = new Set([
  "extends",
  "is",
  "asserts",
  "readonly",
  "keyof",
  "typeof",
  "infer",
]);

function skipBalancedBraces(
  tokens: ReadonlyArray<SourceToken>,
  openIdx: number,
): number {
  let depth = 0;
  let j = openIdx;
  while (j < tokens.length) {
    if (isPunct(tokens[j], "{")) depth += 1;
    else if (isPunct(tokens[j], "}")) {
      depth -= 1;
      if (depth === 0) return j + 1;
    }
    j += 1;
  }
  return j;
}

/**
 * Given the token index of `function` or a shorthand method name (`try` / `catch`),
 * return the token index of its body opening `{`, skipping parameter lists (including
 * inline object types and destructured defaults) and TypeScript return type annotations.
 */
function findFunctionBodyBraceIndex(
  tokens: ReadonlyArray<SourceToken>,
  startIdx: number,
): number | undefined {
  let j = startIdx + 1;
  if (isPunct(tokens[j], "*")) j += 1;
  if (isIdent(tokens[startIdx], "function") && tokens[j]?.kind === "ident") {
    j += 1;
  }

  // Optional generic parameter list `<T extends { ... }>`
  if (isPunct(tokens[j], "<")) {
    let angle = 0;
    while (j < tokens.length) {
      if (isPunct(tokens[j], "<")) angle += 1;
      else if (isPunct(tokens[j], ">")) {
        angle -= 1;
        if (angle === 0) {
          j += 1;
          break;
        }
      }
      j += 1;
    }
  }

  if (!isPunct(tokens[j], "(")) return undefined;
  let parenDepth = 0;
  while (j < tokens.length) {
    if (isPunct(tokens[j], "(")) parenDepth += 1;
    else if (isPunct(tokens[j], ")")) {
      parenDepth -= 1;
      if (parenDepth === 0) {
        j += 1;
        break;
      }
    }
    j += 1;
  }

  if (isPunct(tokens[j], "{")) return j;
  if (!isPunct(tokens[j], ":")) return undefined;

  // Walk return type annotation until the function body `{` at depth 0.
  j += 1;
  let paren = 0;
  let bracket = 0;
  let angle = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (isPunct(tok, "(")) {
      paren += 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, ")")) {
      if (paren > 0) paren -= 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, "[")) {
      bracket += 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, "]")) {
      if (bracket > 0) bracket -= 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, "<")) {
      angle += 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, ">") && angle > 0) {
      angle -= 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, ";") && paren === 0 && bracket === 0 && angle === 0) {
      return undefined;
    }
    if (isPunct(tok, "{")) {
      const prev = tokens[j - 1];
      const startsTypeLiteral =
        paren > 0 ||
        bracket > 0 ||
        angle > 0 ||
        (prev?.kind === "punct" &&
          RETURN_TYPE_OBJECT_PREFIX_PUNCT.has(prev.value)) ||
        (prev?.kind === "ident" &&
          RETURN_TYPE_OBJECT_PREFIX_IDENTS.has(prev.value));
      if (startsTypeLiteral) {
        j = skipBalancedBraces(tokens, j);
        continue;
      }
      return j;
    }
    j += 1;
  }
  return undefined;
}

function scanFileBoundaries(
  relPosix: string,
  source: string,
): ReadonlyArray<BoundarySite> {
  const tokens = tokenizeSource(source, relPosix.endsWith(".tsx"));
  const sites: Array<BoundarySite> = [];
  const inSrc = isInsideSrc(relPosix);
  const inVitestTest = TEST_FILE_RE.test(relPosix) && hasVitestImport(tokens);

  const stack: Array<DelimFrame> = [];
  const fnBodyRoles = new Map<number, DelimRole>();
  let signatureSkipUntil = -1;
  let pendingTryKey: "try" | "catch" | undefined;

  const isInsideAnyEffect = (): boolean => {
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (
        role === "effect-body-fn" ||
        role === "effect-try-fn" ||
        role === "effect-body-call" ||
        role === "effect-try-call"
      ) {
        return true;
      }
    }
    return false;
  };

  const nearestFunctionRole = (): DelimRole | undefined => {
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (
        role === "effect-body-fn" ||
        role === "effect-try-fn" ||
        role === "plain-fn"
      ) {
        return role;
      }
    }
    return undefined;
  };

  const isInsideTestCall = (): boolean => {
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (role === "hook-call") return false;
      if (role === "test-call") return true;
    }
    return false;
  };

  const enclosingCallRole = (): DelimRole => {
    for (let s = stack.length - 1; s >= 0; s -= 1) {
      const frame = stack[s];
      if (frame === undefined) continue;
      if (frame.role === "effect-try-obj") {
        if (pendingTryKey === "try") return "effect-try-fn";
        if (pendingTryKey === "catch") return "effect-body-fn";
        return "plain-fn";
      }
      if (frame.role === "effect-body-call") return "effect-body-fn";
      if (frame.role === "effect-try-call") return "effect-try-fn";
      if (
        frame.role === "effect-body-fn" ||
        frame.role === "effect-try-fn" ||
        frame.role === "plain-fn"
      ) {
        return "plain-fn";
      }
    }
    return "plain-fn";
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined) continue;

    // Detect `try:` / `catch:` properties and shorthand `try() {}` / `catch() {}` methods
    // inside `Effect.try({ ... })` / `Effect.tryPromise({ ... })`.
    if (stack.at(-1)?.role === "effect-try-obj") {
      const keyName =
        (tok.kind === "ident" || tok.kind === "string") &&
        (tok.value === "try" || tok.value === "catch")
          ? tok.value
          : undefined;
      if (keyName !== undefined && isPunct(tokens[i + 1], ":")) {
        pendingTryKey = keyName;
      } else if (
        keyName !== undefined &&
        (isPunct(tokens[i + 1], "(") || isPunct(tokens[i + 1], "<"))
      ) {
        const bodyIdx = findFunctionBodyBraceIndex(tokens, i);
        if (bodyIdx !== undefined) {
          fnBodyRoles.set(
            bodyIdx,
            keyName === "try" ? "effect-try-fn" : "effect-body-fn",
          );
          signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
        }
      } else if (isPunct(tok, ",")) {
        pendingTryKey = undefined;
      }
    }

    // Track function keywords and arrow functions so we distinguish direct Effect bodies
    // from nested non-Effect functions and Effect.try callbacks.
    if (isIdent(tok, "function") && i > signatureSkipUntil) {
      const role = enclosingCallRole();
      const bodyIdx = findFunctionBodyBraceIndex(tokens, i);
      if (bodyIdx !== undefined) {
        fnBodyRoles.set(bodyIdx, role);
        signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
      }
      continue;
    }
    if (isPunct(tok, "=>") && i > signatureSkipUntil) {
      if (isPunct(tokens[i + 1], "{")) {
        fnBodyRoles.set(i + 1, enclosingCallRole());
      }
      continue;
    }

    if (isPunct(tok, "(")) {
      const callRole = classifyCallBeforeParen(tokens, i);
      stack.push({ open: "(", role: callRole });
      continue;
    }

    if (isPunct(tok, ")")) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]?.open === "(") {
          stack.splice(s);
          break;
        }
      }
      continue;
    }

    if (isPunct(tok, "{")) {
      let role: DelimRole = "other";
      const mappedRole = fnBodyRoles.get(i);
      if (mappedRole !== undefined) {
        role = mappedRole;
        fnBodyRoles.delete(i);
      } else if (stack.at(-1)?.role === "effect-try-call") {
        role = "effect-try-obj";
        pendingTryKey = undefined;
      }
      stack.push({ open: "{", role });
      continue;
    }

    if (isPunct(tok, "}")) {
      for (let s = stack.length - 1; s >= 0; s -= 1) {
        if (stack[s]?.open === "{") {
          stack.splice(s);
          break;
        }
      }
      if (stack.at(-1)?.role === "effect-try-obj") {
        pendingTryKey = undefined;
      }
      continue;
    }

    // 1. raw-json-parse: JSON.parse(...) or JSON["parse"](...)
    if (
      isIdent(tok, "JSON") &&
      !isPunct(tokens[i - 1], ".") &&
      ((isPunct(tokens[i + 1], ".") &&
        isIdent(tokens[i + 2], "parse") &&
        isPunct(tokens[i + 3], "(")) ||
        (isPunct(tokens[i + 1], "[") &&
          tokens[i + 2]?.kind === "string" &&
          tokens[i + 2]?.value === "parse" &&
          isPunct(tokens[i + 3], "]") &&
          isPunct(tokens[i + 4], "(")))
    ) {
      if (inSrc || isInsideAnyEffect()) {
        sites.push({
          category: "raw-json-parse",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message:
            "Raw JSON.parse(...) in src/ or Effect callback; decode with Schema.fromJsonString instead.",
        });
      }
      continue;
    }

    // 2. raw-throw-native-error: throw new <NativeError>(...) directly inside Effect body
    if (
      isIdent(tok, "throw") &&
      !isPunct(tokens[i - 1], ".") &&
      isIdent(tokens[i + 1], "new") &&
      isIdent(tokens[i + 2]) &&
      NATIVE_ERROR_NAMES.has(tokens[i + 2]?.value ?? "")
    ) {
      if (nearestFunctionRole() === "effect-body-fn") {
        sites.push({
          category: "raw-throw-native-error",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message: `Raw \`throw new ${tokens[i + 2]?.value ?? "Error"}(...)\` inside an Effect body creates an untyped Defect; yield a Schema.TaggedError instead.`,
        });
      }
      continue;
    }

    // 3. manual-effect-run-in-test: Effect.runPromise(...) / Effect.runSync(...) inside test/it in Vitest test files
    if (
      inVitestTest &&
      isIdent(tok, "Effect") &&
      !isPunct(tokens[i - 1], ".") &&
      isPunct(tokens[i + 1], ".") &&
      isIdent(tokens[i + 2]) &&
      EFFECT_RUN_METHODS.has(tokens[i + 2]?.value ?? "") &&
      isPunct(tokens[i + 3], "(")
    ) {
      if (isInsideTestCall()) {
        const method = tokens[i + 2]?.value ?? "runPromise";
        sites.push({
          category: "manual-effect-run-in-test",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message: `Manual \`Effect.${method}(...)\` inside a test callback; use \`it.effect\`, \`it.scoped\`, or \`it.live\` from \`@effect/vitest\`.`,
        });
      }
      continue;
    }

    // 4. data-tagged-error: Data.TaggedError(...)
    if (
      isIdent(tok, "Data") &&
      !isPunct(tokens[i - 1], ".") &&
      isPunct(tokens[i + 1], ".") &&
      isIdent(tokens[i + 2], "TaggedError")
    ) {
      const after = tokens[i + 3];
      let hasCall = isPunct(after, "(");
      if (!hasCall && isPunct(after, "<")) {
        // Generic form: Data.TaggedError("Tag")<{ ... }> or Data.TaggedError<T>("Tag")
        let angleDepth = 0;
        let k = i + 3;
        while (k < tokens.length) {
          if (isPunct(tokens[k], "<")) angleDepth += 1;
          else if (isPunct(tokens[k], ">")) {
            angleDepth -= 1;
            if (angleDepth === 0) break;
          }
          k += 1;
        }
        hasCall = isPunct(tokens[k + 1], "(");
      }
      if (hasCall) {
        sites.push({
          category: "data-tagged-error",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message:
            "Uses `Data.TaggedError`; prefer `Schema.TaggedError` for serializable, schema-backed typed errors.",
        });
      }
      continue;
    }
  }

  return sites;
}

const walkSourceFiles = Effect.fn("walkBoundarySourceFiles")(function* (
  repoDir: string,
  currentDir: string,
): Effect.fn.Return<ReadonlyArray<string>, never, DoctorFileSystem> {
  const fsSvc = yield* DoctorFileSystem;
  const emptyEntries: ReadonlyArray<{
    readonly name: string;
    readonly isDirectory: boolean;
    readonly isSymbolicLink: boolean;
  }> = [];
  const entries = yield* fsSvc
    .readDirEntries(currentDir)
    .pipe(Effect.orElseSucceed(() => emptyEntries));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const files: Array<string> = [];
  // A nested `.git` marks another checkout, such as a worktree or a submodule.
  if (currentDir !== repoDir && entries.some((e) => e.name === ".git")) {
    return files;
  }

  for (const entry of sorted) {
    if (entry.isSymbolicLink) continue;
    const full = path.join(currentDir, entry.name);
    if (entry.isDirectory) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const nested = yield* walkSourceFiles(repoDir, full);
      files.push(...nested);
    } else if (
      SOURCE_FILE_RE.test(entry.name) &&
      !DECL_FILE_RE.test(entry.name)
    ) {
      files.push(full);
    }
  }
  return files;
});

function hasStrictBoundariesExtend(oxlintConfig: unknown): boolean {
  if (!isRecord(oxlintConfig)) return false;
  const ext = oxlintConfig["extends"];
  const entries: Array<string> = [];
  if (Predicate.isString(ext)) {
    entries.push(ext);
  } else if (Array.isArray(ext)) {
    for (const item of ext) {
      if (Predicate.isString(item)) entries.push(item);
    }
  }
  return entries.some((entry) =>
    entry.replaceAll("\\", "/").endsWith("strict-boundaries.json"),
  );
}

const loadRepoName = Effect.fn("loadBoundaryRepoName")(function* (
  repoDir: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path.join(repoDir, "package.json");
  const textResult = yield* Effect.result(fsSvc.readText(pkgPath));
  if (Result.isSuccess(textResult)) {
    const parsed = parseJsonc(textResult.success);
    if (
      Result.isSuccess(parsed) &&
      isRecord(parsed.success) &&
      Predicate.isString(parsed.success["name"]) &&
      parsed.success["name"].length > 0
    ) {
      return parsed.success["name"];
    }
  }
  return path.basename(repoDir);
});

export const inspectRepoBoundaries = Effect.fn("inspectRepoBoundaries")(
  function* (repoPath: string) {
    const fsSvc = yield* DoctorFileSystem;
    const resolvedDir = fsSvc.resolve(repoPath);
    const repoName = yield* loadRepoName(resolvedDir);
    const sites: Array<BoundarySite> = [];

    if (!(yield* fsSvc.exists(resolvedDir))) {
      return yield* new BoundaryAuditError({
        path: resolvedDir,
        message: `Directory does not exist: ${resolvedDir}`,
      });
    }

    // 5. strict-boundaries-preset check in .oxlintrc.json
    const oxlintPath = path.join(resolvedDir, ".oxlintrc.json");
    if (!(yield* fsSvc.exists(oxlintPath))) {
      sites.push({
        category: "strict-boundaries-preset",
        file: ".oxlintrc.json",
        line: 1,
        location: ".oxlintrc.json:1",
        message:
          "Missing `.oxlintrc.json` extending `effect-config/oxlint/strict-boundaries.json`.",
      });
    } else {
      const oxlintText = yield* fsSvc
        .readText(oxlintPath)
        .pipe(Effect.orElseSucceed(() => ""));
      const parsed = parseJsonc(oxlintText);
      if (
        Result.isFailure(parsed) ||
        !hasStrictBoundariesExtend(parsed.success)
      ) {
        sites.push({
          category: "strict-boundaries-preset",
          file: ".oxlintrc.json",
          line: 1,
          location: ".oxlintrc.json:1",
          message:
            "`.oxlintrc.json` does not extend `oxlint/strict-boundaries.json`.",
        });
      }
    }

    const sourceFiles = yield* walkSourceFiles(resolvedDir, resolvedDir);
    let filesScanned = 0;
    for (const fullPath of sourceFiles) {
      const relPosix = toPosix(path.relative(resolvedDir, fullPath));
      // Skip vendored or plugin AST rule source files outside src/tests when named anti-slop
      if (relPosix.startsWith("oxlint/anti-slop/")) continue;
      const textResult = yield* Effect.result(fsSvc.readText(fullPath));
      if (Result.isFailure(textResult)) continue;
      filesScanned += 1;
      sites.push(...scanFileBoundaries(relPosix, textResult.success));
    }

    sites.sort(
      (a, b) =>
        a.category.localeCompare(b.category) ||
        a.file.localeCompare(b.file) ||
        a.line - b.line,
    );

    const counts: Record<BoundaryCategory, number> = {
      "raw-json-parse": 0,
      "raw-throw-native-error": 0,
      "manual-effect-run-in-test": 0,
      "data-tagged-error": 0,
      "strict-boundaries-preset": 0,
    };
    for (const site of sites) {
      counts[site.category] += 1;
    }

    const audit: RepoBoundaryAudit = {
      path: resolvedDir,
      name: repoName,
      filesScanned,
      counts,
      totalFindings: sites.length,
      sites,
    };
    return audit;
  },
);

export const inspectBoundaryRepositories = Effect.fn(
  "inspectBoundaryRepositories",
)(function* (dirs: ReadonlyArray<string>, options: BoundaryAuditOptions = {}) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos: Array<RepoBoundaryAudit> = [];
  for (const dir of targets) {
    repos.push(yield* inspectRepoBoundaries(dir));
  }
  const totalFindings = repos.reduce((sum, r) => sum + r.totalFindings, 0);
  const strict = options.strict === true;
  const report: BoundaryAuditReport = {
    repos,
    totalFindings,
    exitCode: strict && totalFindings > 0 ? 1 : 0,
  };
  return report;
});

export function formatBoundaryAuditReport(report: BoundaryAuditReport): string {
  const lines: Array<string> = [];

  for (const repo of report.repos) {
    const status = repo.totalFindings > 0 ? "FAIL" : "OK  ";
    lines.push(
      `${status} ${repo.name} (${repo.path}) [${String(repo.filesScanned)} file(s), ${String(repo.totalFindings)} finding(s)]`,
    );
    const summaryParts = BOUNDARY_CATEGORIES.map(
      (cat) => `${cat}=${String(repo.counts[cat])}`,
    );
    lines.push(`  Counts: ${summaryParts.join(", ")}`);
    if (repo.sites.length === 0) {
      lines.push("  No boundary hygiene findings.");
    } else {
      for (const site of repo.sites) {
        lines.push(`  [${site.category}] ${site.location}: ${site.message}`);
      }
    }
    lines.push("");
  }

  lines.push(
    `Summary: ${String(report.repos.length)} repo(s), ${String(report.totalFindings)} boundary finding(s).`,
  );

  return lines.join("\n");
}
