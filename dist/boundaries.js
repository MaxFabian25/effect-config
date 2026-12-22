// src/boundaries.ts
import * as path2 from "node:path";
import { Effect as Effect2, Predicate, Result as Result2, Schema as Schema3 } from "effect";

// src/fs.ts
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Context, Effect, Layer, Match, Schema } from "effect";

// src/git-env.ts
var GIT_LOCATION_VARIABLES = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_PREFIX"
]);
function gitEnvironment(env) {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !GIT_LOCATION_VARIABLES.has(name)));
}

// src/fs.ts
class DoctorFsError extends Schema.TaggedError()("DoctorFsError", {
  path: Schema.String,
  message: Schema.String
}) {
}
function listGitFiles(dirPath, signal) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const proc = spawn("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    cwd: dirPath,
    env: gitEnvironment(process.env),
    signal,
    stdio: ["ignore", "pipe", "ignore"]
  });
  const chunks = [];
  proc.stdout.on("data", (chunk) => chunks.push(chunk));
  proc.once("error", reject);
  proc.once("close", (code) => {
    const files = Buffer.concat(chunks).toString("utf8").split("\x00");
    files.pop();
    resolve(code === 0 && files.length > 0 ? files : undefined);
  });
  return promise;
}

class DoctorFileSystem extends Context.Service()("effect-config/fs/DoctorFileSystem") {
  static live = Layer.succeed(DoctorFileSystem, DoctorFileSystem.of({
    exists: (filePath) => Effect.tryPromise({
      try: async () => {
        await fs.access(filePath);
        return true;
      },
      catch: () => false
    }).pipe(Effect.orElseSucceed(() => false)),
    readText: (filePath) => Effect.tryPromise({
      try: (signal) => fs.readFile(filePath, { encoding: "utf8", signal }),
      catch: (error) => new DoctorFsError({
        path: filePath,
        message: error instanceof Error ? error.message : String(error)
      })
    }),
    listDir: (dirPath) => Effect.tryPromise({
      try: () => fs.readdir(dirPath),
      catch: (error) => new DoctorFsError({
        path: dirPath,
        message: error instanceof Error ? error.message : String(error)
      })
    }),
    readDirEntries: (dirPath) => Effect.tryPromise({
      try: async () => {
        const entries = await fs.readdir(dirPath, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isSymbolicLink: entry.isSymbolicLink()
        }));
      },
      catch: (error) => new DoctorFsError({
        path: dirPath,
        message: error instanceof Error ? error.message : String(error)
      })
    }),
    gitFiles: (dirPath) => Effect.tryPromise({
      try: (signal) => listGitFiles(dirPath, signal),
      catch: () => {
        return;
      }
    }).pipe(Effect.orElseSucceed(() => {
      return;
    })),
    resolve: (...segments) => path.resolve(...segments)
  }));
}

// src/jsonc.ts
import { Result, Schema as Schema2 } from "effect";
var decodeJsonUnknown = Schema2.decodeUnknownResult(Schema2.fromJsonString(Schema2.Unknown), { onExcessProperty: "error" });
function stripJsonCommentsAndTrailingCommasResult(input) {
  const source = input.startsWith("\uFEFF") ? input.slice(1) : input;
  let out = "";
  let inString = false;
  let escaping = false;
  let i = 0;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (inString) {
      out += ch ?? "";
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== `
` && source[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) {
        return Result.fail("Unterminated block comment");
      }
      continue;
    }
    out += ch ?? "";
    i += 1;
  }
  let cleaned = "";
  inString = false;
  escaping = false;
  for (let j = 0;j < out.length; j += 1) {
    const ch = out[j];
    if (inString) {
      cleaned += ch ?? "";
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ",") {
      let k = j + 1;
      while (k < out.length) {
        const look = out[k];
        if (look === " " || look === "\t" || look === `
` || look === "\r") {
          k += 1;
          continue;
        }
        break;
      }
      const nextToken = out[k];
      if (nextToken === "}" || nextToken === "]") {
        continue;
      }
    }
    cleaned += ch ?? "";
  }
  return Result.succeed(cleaned);
}
function parseJsonc(input) {
  return Result.flatMap(stripJsonCommentsAndTrailingCommasResult(input), (sanitized) => Result.mapError(decodeJsonUnknown(sanitized), (error) => error.message));
}

// src/boundaries.ts
var BOUNDARY_CATEGORIES = [
  "raw-json-parse",
  "raw-throw-native-error",
  "manual-effect-run-in-test",
  "data-tagged-error",
  "strict-boundaries-preset"
];

class BoundaryAuditError extends Schema3.TaggedError()("BoundaryAuditError", {
  path: Schema3.String,
  message: Schema3.String
}) {
}
var SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  "coverage",
  ".turbo",
  ".next",
  ".svelte-kit",
  ".venv",
  ".sync"
]);
var SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
var DECL_FILE_RE = /\.d\.[cm]?ts$/u;
var TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]sx?)$/u;
var EFFECT_BODY_METHODS = new Set([
  "gen",
  "fn",
  "fnUntraced",
  "sync",
  "suspend",
  "map",
  "flatMap",
  "andThen",
  "tap"
]);
var EFFECT_TRY_METHODS = new Set(["try", "tryPromise"]);
var EFFECT_RUN_METHODS = new Set(["runPromise", "runSync"]);
var NATIVE_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "SyntaxError",
  "ReferenceError",
  "URIError",
  "EvalError",
  "AggregateError"
]);
var TEST_HOOK_NAMES = new Set([
  "beforeAll",
  "afterAll",
  "beforeEach",
  "afterEach"
]);
var VITEST_IMPORT_SOURCES = new Set([
  "vitest",
  "vite-plus/test",
  "@effect/vitest"
]);
var REGEX_PRE_KW = new Set([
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
  "do"
]);
var REGEX_PRE_PUNCT = new Set([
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
  ">"
]);
function toPosix(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}
function isInsideSrc(relPosix) {
  return relPosix.startsWith("src/") || relPosix.includes("/src/");
}
function isRecord(value) {
  return Predicate.isObject(value) && !Array.isArray(value);
}
function isIdentStart(ch) {
  const code = ch.charCodeAt(0);
  return code >= 65 && code <= 90 || code >= 97 && code <= 122 || code === 95 || code === 36 || code > 127;
}
function isIdentPart(ch) {
  const code = ch.charCodeAt(0);
  return isIdentStart(ch) || code >= 48 && code <= 57;
}
function canStartRegex(prev, isTsx, source, slashIdx) {
  if (prev === undefined)
    return true;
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
function tokenizeSource(source, isTsx = false) {
  const tokens = [];
  const len = source.length;
  const tplDepths = [];
  let line = 1;
  let i = 0;
  if (source.startsWith("#!")) {
    while (i < len && source[i] !== `
`) {
      i += 1;
    }
  }
  while (i < len) {
    const ch = source[i];
    if (ch === undefined)
      break;
    const next = source[i + 1];
    if (ch === `
`) {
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
      while (i < len && source[i] !== `
`) {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        if (source[i] === `
`)
          line += 1;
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
        if (cur === undefined || cur === `
` || cur === "\r")
          break;
        if (cur === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (cur === "[")
          inClass = true;
        else if (cur === "]")
          inClass = false;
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
        if (cur === undefined || cur === `
` || cur === "\r")
          break;
        if (cur === "\\" && i + 1 < len) {
          const esc = source[i + 1];
          if (esc === `
`) {
            line += 1;
            i += 2;
            continue;
          }
          if (esc === "\r") {
            if (source[i + 2] === `
`) {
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
        if (cur === undefined)
          break;
        if (cur === `
`) {
          line += 1;
          val += cur;
          i += 1;
          continue;
        }
        if (cur === "\\" && i + 1 < len) {
          if (source[i + 1] === `
`)
            line += 1;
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
      tokens.push(hasExpr ? { kind: "punct", value: "(", line: startLine } : { kind: "string", value: val, line: startLine });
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
            if (cur === undefined)
              break;
            if (cur === `
`) {
              line += 1;
              i += 1;
              continue;
            }
            if (cur === "\\" && i + 1 < len) {
              if (source[i + 1] === `
`)
                line += 1;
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
        line: startLine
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
        line: startLine
      });
      continue;
    }
    if (ch === "=" && next === ">") {
      tokens.push({ kind: "punct", value: "=>", line });
      i += 2;
      continue;
    }
    if (ch === "+" && next === "+" || ch === "-" && next === "-") {
      tokens.push({ kind: "punct", value: `${ch}${next}`, line });
      i += 2;
      continue;
    }
    tokens.push({ kind: "punct", value: ch, line });
    i += 1;
  }
  return tokens;
}
function isIdent(tok, value) {
  return tok !== undefined && tok.kind === "ident" && (value === undefined || tok.value === value);
}
function isPunct(tok, value) {
  return tok !== undefined && tok.kind === "punct" && tok.value === value;
}
function classifyCallBeforeParen(tokens, parenIdx) {
  const prev1 = tokens[parenIdx - 1];
  const prev2 = tokens[parenIdx - 2];
  const prev3 = tokens[parenIdx - 3];
  if (prev1 !== undefined && prev1.kind === "ident" && isPunct(prev2, ".") && isIdent(prev3, "Effect") && !isPunct(tokens[parenIdx - 4], ".")) {
    if (EFFECT_BODY_METHODS.has(prev1.value))
      return "effect-body-call";
    if (EFFECT_TRY_METHODS.has(prev1.value))
      return "effect-try-call";
  }
  if (isPunct(prev1, ")")) {
    let depth = 0;
    let openIdx = -1;
    for (let k = parenIdx - 1;k >= 0; k -= 1) {
      if (isPunct(tokens[k], ")"))
        depth += 1;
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
  let cursor = parenIdx - 1;
  while (cursor >= 0) {
    const t = tokens[cursor];
    if (isPunct(t, ")")) {
      let depth = 0;
      let matched = -1;
      for (let k = cursor;k >= 0; k -= 1) {
        if (isPunct(tokens[k], ")"))
          depth += 1;
        else if (isPunct(tokens[k], "(")) {
          depth -= 1;
          if (depth === 0) {
            matched = k;
            break;
          }
        }
      }
      if (matched < 0)
        break;
      cursor = matched - 1;
      continue;
    }
    if (isIdent(t) && cursor >= 1 && isPunct(tokens[cursor - 1], ".")) {
      cursor -= 2;
      continue;
    }
    if (t !== undefined && t.kind === "ident") {
      if (TEST_HOOK_NAMES.has(t.value))
        return "hook-call";
      if (t.value === "test" || t.value === "it")
        return "test-call";
    }
    break;
  }
  return "other";
}
function hasVitestImport(tokens) {
  for (let i = 0;i < tokens.length; i += 1) {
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
var RETURN_TYPE_OBJECT_PREFIX_PUNCT = new Set([
  ":",
  "|",
  "&",
  "=>",
  "?",
  ","
]);
var RETURN_TYPE_OBJECT_PREFIX_IDENTS = new Set([
  "extends",
  "is",
  "asserts",
  "readonly",
  "keyof",
  "typeof",
  "infer"
]);
function skipBalancedBraces(tokens, openIdx) {
  let depth = 0;
  let j = openIdx;
  while (j < tokens.length) {
    if (isPunct(tokens[j], "{"))
      depth += 1;
    else if (isPunct(tokens[j], "}")) {
      depth -= 1;
      if (depth === 0)
        return j + 1;
    }
    j += 1;
  }
  return j;
}
function findFunctionBodyBraceIndex(tokens, startIdx) {
  let j = startIdx + 1;
  if (isPunct(tokens[j], "*"))
    j += 1;
  if (isIdent(tokens[startIdx], "function") && tokens[j]?.kind === "ident") {
    j += 1;
  }
  if (isPunct(tokens[j], "<")) {
    let angle = 0;
    while (j < tokens.length) {
      if (isPunct(tokens[j], "<"))
        angle += 1;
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
  if (!isPunct(tokens[j], "("))
    return;
  let parenDepth = 0;
  while (j < tokens.length) {
    if (isPunct(tokens[j], "("))
      parenDepth += 1;
    else if (isPunct(tokens[j], ")")) {
      parenDepth -= 1;
      if (parenDepth === 0) {
        j += 1;
        break;
      }
    }
    j += 1;
  }
  if (isPunct(tokens[j], "{"))
    return j;
  if (!isPunct(tokens[j], ":"))
    return;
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
      if (paren > 0)
        paren -= 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, "[")) {
      bracket += 1;
      j += 1;
      continue;
    }
    if (isPunct(tok, "]")) {
      if (bracket > 0)
        bracket -= 1;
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
      return;
    }
    if (isPunct(tok, "{")) {
      const prev = tokens[j - 1];
      const startsTypeLiteral = paren > 0 || bracket > 0 || angle > 0 || prev?.kind === "punct" && RETURN_TYPE_OBJECT_PREFIX_PUNCT.has(prev.value) || prev?.kind === "ident" && RETURN_TYPE_OBJECT_PREFIX_IDENTS.has(prev.value);
      if (startsTypeLiteral) {
        j = skipBalancedBraces(tokens, j);
        continue;
      }
      return j;
    }
    j += 1;
  }
  return;
}
function scanFileBoundaries(relPosix, source) {
  const tokens = tokenizeSource(source, relPosix.endsWith(".tsx"));
  const sites = [];
  const inSrc = isInsideSrc(relPosix);
  const inVitestTest = TEST_FILE_RE.test(relPosix) && hasVitestImport(tokens);
  const stack = [];
  const fnBodyRoles = new Map;
  let signatureSkipUntil = -1;
  let pendingTryKey;
  const isInsideAnyEffect = () => {
    for (let s = stack.length - 1;s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (role === "effect-body-fn" || role === "effect-try-fn" || role === "effect-body-call" || role === "effect-try-call") {
        return true;
      }
    }
    return false;
  };
  const nearestFunctionRole = () => {
    for (let s = stack.length - 1;s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (role === "effect-body-fn" || role === "effect-try-fn" || role === "plain-fn") {
        return role;
      }
    }
    return;
  };
  const isInsideTestCall = () => {
    for (let s = stack.length - 1;s >= 0; s -= 1) {
      const role = stack[s]?.role;
      if (role === "hook-call")
        return false;
      if (role === "test-call")
        return true;
    }
    return false;
  };
  const enclosingCallRole = () => {
    for (let s = stack.length - 1;s >= 0; s -= 1) {
      const frame = stack[s];
      if (frame === undefined)
        continue;
      if (frame.role === "effect-try-obj") {
        if (pendingTryKey === "try")
          return "effect-try-fn";
        if (pendingTryKey === "catch")
          return "effect-body-fn";
        return "plain-fn";
      }
      if (frame.role === "effect-body-call")
        return "effect-body-fn";
      if (frame.role === "effect-try-call")
        return "effect-try-fn";
      if (frame.role === "effect-body-fn" || frame.role === "effect-try-fn" || frame.role === "plain-fn") {
        return "plain-fn";
      }
    }
    return "plain-fn";
  };
  for (let i = 0;i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined)
      continue;
    if (stack.at(-1)?.role === "effect-try-obj") {
      const keyName = (tok.kind === "ident" || tok.kind === "string") && (tok.value === "try" || tok.value === "catch") ? tok.value : undefined;
      if (keyName !== undefined && isPunct(tokens[i + 1], ":")) {
        pendingTryKey = keyName;
      } else if (keyName !== undefined && (isPunct(tokens[i + 1], "(") || isPunct(tokens[i + 1], "<"))) {
        const bodyIdx = findFunctionBodyBraceIndex(tokens, i);
        if (bodyIdx !== undefined) {
          fnBodyRoles.set(bodyIdx, keyName === "try" ? "effect-try-fn" : "effect-body-fn");
          signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
        }
      } else if (isPunct(tok, ",")) {
        pendingTryKey = undefined;
      }
    }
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
      for (let s = stack.length - 1;s >= 0; s -= 1) {
        if (stack[s]?.open === "(") {
          stack.splice(s);
          break;
        }
      }
      continue;
    }
    if (isPunct(tok, "{")) {
      let role = "other";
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
      for (let s = stack.length - 1;s >= 0; s -= 1) {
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
    if (isIdent(tok, "JSON") && !isPunct(tokens[i - 1], ".") && (isPunct(tokens[i + 1], ".") && isIdent(tokens[i + 2], "parse") && isPunct(tokens[i + 3], "(") || isPunct(tokens[i + 1], "[") && tokens[i + 2]?.kind === "string" && tokens[i + 2]?.value === "parse" && isPunct(tokens[i + 3], "]") && isPunct(tokens[i + 4], "("))) {
      if (inSrc || isInsideAnyEffect()) {
        sites.push({
          category: "raw-json-parse",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message: "Raw JSON.parse(...) in src/ or Effect callback; decode with Schema.fromJsonString instead."
        });
      }
      continue;
    }
    if (isIdent(tok, "throw") && !isPunct(tokens[i - 1], ".") && isIdent(tokens[i + 1], "new") && isIdent(tokens[i + 2]) && NATIVE_ERROR_NAMES.has(tokens[i + 2]?.value ?? "")) {
      if (nearestFunctionRole() === "effect-body-fn") {
        sites.push({
          category: "raw-throw-native-error",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message: `Raw \`throw new ${tokens[i + 2]?.value ?? "Error"}(...)\` inside an Effect body creates an untyped Defect; yield a Schema.TaggedError instead.`
        });
      }
      continue;
    }
    if (inVitestTest && isIdent(tok, "Effect") && !isPunct(tokens[i - 1], ".") && isPunct(tokens[i + 1], ".") && isIdent(tokens[i + 2]) && EFFECT_RUN_METHODS.has(tokens[i + 2]?.value ?? "") && isPunct(tokens[i + 3], "(")) {
      if (isInsideTestCall()) {
        const method = tokens[i + 2]?.value ?? "runPromise";
        sites.push({
          category: "manual-effect-run-in-test",
          file: relPosix,
          line: tok.line,
          location: `${relPosix}:${String(tok.line)}`,
          message: `Manual \`Effect.${method}(...)\` inside a test callback; use \`it.effect\`, \`it.scoped\`, or \`it.live\` from \`@effect/vitest\`.`
        });
      }
      continue;
    }
    if (isIdent(tok, "Data") && !isPunct(tokens[i - 1], ".") && isPunct(tokens[i + 1], ".") && isIdent(tokens[i + 2], "TaggedError")) {
      const after = tokens[i + 3];
      let hasCall = isPunct(after, "(");
      if (!hasCall && isPunct(after, "<")) {
        let angleDepth = 0;
        let k = i + 3;
        while (k < tokens.length) {
          if (isPunct(tokens[k], "<"))
            angleDepth += 1;
          else if (isPunct(tokens[k], ">")) {
            angleDepth -= 1;
            if (angleDepth === 0)
              break;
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
          message: "Uses `Data.TaggedError`; prefer `Schema.TaggedError` for serializable, schema-backed typed errors."
        });
      }
      continue;
    }
  }
  return sites;
}
var walkSourceFiles = Effect2.fn("walkBoundarySourceFiles")(function* (repoDir, currentDir) {
  const fsSvc = yield* DoctorFileSystem;
  const emptyEntries = [];
  const entries = yield* fsSvc.readDirEntries(currentDir).pipe(Effect2.orElseSucceed(() => emptyEntries));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  if (currentDir !== repoDir && entries.some((e) => e.name === ".git")) {
    return files;
  }
  for (const entry of sorted) {
    if (entry.isSymbolicLink)
      continue;
    const full = path2.join(currentDir, entry.name);
    if (entry.isDirectory) {
      if (SKIP_DIRS.has(entry.name))
        continue;
      const nested = yield* walkSourceFiles(repoDir, full);
      files.push(...nested);
    } else if (SOURCE_FILE_RE.test(entry.name) && !DECL_FILE_RE.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
});
function hasStrictBoundariesExtend(oxlintConfig) {
  if (!isRecord(oxlintConfig))
    return false;
  const ext = oxlintConfig["extends"];
  const entries = [];
  if (Predicate.isString(ext)) {
    entries.push(ext);
  } else if (Array.isArray(ext)) {
    for (const item of ext) {
      if (Predicate.isString(item))
        entries.push(item);
    }
  }
  return entries.some((entry) => entry.replaceAll("\\", "/").endsWith("strict-boundaries.json"));
}
var loadRepoName = Effect2.fn("loadBoundaryRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path2.join(repoDir, "package.json");
  const textResult = yield* Effect2.result(fsSvc.readText(pkgPath));
  if (Result2.isSuccess(textResult)) {
    const parsed = parseJsonc(textResult.success);
    if (Result2.isSuccess(parsed) && isRecord(parsed.success) && Predicate.isString(parsed.success["name"]) && parsed.success["name"].length > 0) {
      return parsed.success["name"];
    }
  }
  return path2.basename(repoDir);
});
var inspectRepoBoundaries = Effect2.fn("inspectRepoBoundaries")(function* (repoPath) {
  const fsSvc = yield* DoctorFileSystem;
  const resolvedDir = fsSvc.resolve(repoPath);
  const repoName = yield* loadRepoName(resolvedDir);
  const sites = [];
  if (!(yield* fsSvc.exists(resolvedDir))) {
    return yield* new BoundaryAuditError({
      path: resolvedDir,
      message: `Directory does not exist: ${resolvedDir}`
    });
  }
  const oxlintPath = path2.join(resolvedDir, ".oxlintrc.json");
  if (!(yield* fsSvc.exists(oxlintPath))) {
    sites.push({
      category: "strict-boundaries-preset",
      file: ".oxlintrc.json",
      line: 1,
      location: ".oxlintrc.json:1",
      message: "Missing `.oxlintrc.json` extending `effect-config/oxlint/strict-boundaries.json`."
    });
  } else {
    const oxlintText = yield* fsSvc.readText(oxlintPath).pipe(Effect2.orElseSucceed(() => ""));
    const parsed = parseJsonc(oxlintText);
    if (Result2.isFailure(parsed) || !hasStrictBoundariesExtend(parsed.success)) {
      sites.push({
        category: "strict-boundaries-preset",
        file: ".oxlintrc.json",
        line: 1,
        location: ".oxlintrc.json:1",
        message: "`.oxlintrc.json` does not extend `oxlint/strict-boundaries.json`."
      });
    }
  }
  const sourceFiles = yield* walkSourceFiles(resolvedDir, resolvedDir);
  let filesScanned = 0;
  for (const fullPath of sourceFiles) {
    const relPosix = toPosix(path2.relative(resolvedDir, fullPath));
    if (relPosix.startsWith("oxlint/anti-slop/"))
      continue;
    const textResult = yield* Effect2.result(fsSvc.readText(fullPath));
    if (Result2.isFailure(textResult))
      continue;
    filesScanned += 1;
    sites.push(...scanFileBoundaries(relPosix, textResult.success));
  }
  sites.sort((a, b) => a.category.localeCompare(b.category) || a.file.localeCompare(b.file) || a.line - b.line);
  const counts = {
    "raw-json-parse": 0,
    "raw-throw-native-error": 0,
    "manual-effect-run-in-test": 0,
    "data-tagged-error": 0,
    "strict-boundaries-preset": 0
  };
  for (const site of sites) {
    counts[site.category] += 1;
  }
  const audit = {
    path: resolvedDir,
    name: repoName,
    filesScanned,
    counts,
    totalFindings: sites.length,
    sites
  };
  return audit;
});
var inspectBoundaryRepositories = Effect2.fn("inspectBoundaryRepositories")(function* (dirs, options = {}) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const dir of targets) {
    repos.push(yield* inspectRepoBoundaries(dir));
  }
  const totalFindings = repos.reduce((sum, r) => sum + r.totalFindings, 0);
  const strict = options.strict === true;
  const report = {
    repos,
    totalFindings,
    exitCode: strict && totalFindings > 0 ? 1 : 0
  };
  return report;
});
function formatBoundaryAuditReport(report) {
  const lines = [];
  for (const repo of report.repos) {
    const status = repo.totalFindings > 0 ? "FAIL" : "OK  ";
    lines.push(`${status} ${repo.name} (${repo.path}) [${String(repo.filesScanned)} file(s), ${String(repo.totalFindings)} finding(s)]`);
    const summaryParts = BOUNDARY_CATEGORIES.map((cat) => `${cat}=${String(repo.counts[cat])}`);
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
  lines.push(`Summary: ${String(report.repos.length)} repo(s), ${String(report.totalFindings)} boundary finding(s).`);
  return lines.join(`
`);
}
export {
  BOUNDARY_CATEGORIES,
  BoundaryAuditError,
  formatBoundaryAuditReport,
  inspectBoundaryRepositories,
  inspectRepoBoundaries,
  tokenizeSource
};
