#!/usr/bin/env node

// src/bin.ts
import { parseArgs } from "util";
import { Console as Console5, Effect as Effect12, Layer as Layer4, Result as Result14 } from "effect";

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
function formatSeverityLabel(severity) {
  return Match.value(severity).pipe(Match.when("error", () => "ERROR"), Match.when("warn", () => "WARN "), Match.exhaustive);
}
function formatReport(report) {
  const lines = [];
  for (const repo of report.repos) {
    const status = repo.errorCount > 0 ? "FAIL" : repo.warnCount > 0 ? "WARN" : "OK";
    const metaParts = [];
    if (repo.effectVersion !== undefined) {
      metaParts.push(`effect@${repo.effectVersion}`);
    }
    const metaSuffix = metaParts.length > 0 ? ` [${metaParts.join(", ")}]` : "";
    lines.push(`${status}  ${repo.name} (${repo.path})${metaSuffix}`);
    if (repo.findings.length === 0) {
      lines.push("  No issues found.");
    } else {
      for (const finding of repo.findings) {
        const fileTag = finding.file !== undefined ? ` (${finding.file})` : "";
        lines.push(`  ${formatSeverityLabel(finding.severity)} [${finding.code}]${fileTag}: ${finding.message}`);
      }
    }
    lines.push("");
  }
  if (report.crossRepoFindings.length > 0) {
    lines.push("CROSS-REPO");
    for (const finding of report.crossRepoFindings) {
      lines.push(`  ${formatSeverityLabel(finding.severity)} [${finding.code}]: ${finding.message}`);
    }
    lines.push("");
  }
  lines.push(`Summary: ${report.repos.length} repo(s), ${report.totalErrors} error(s), ${report.totalWarnings} warning(s).`);
  return lines.join(`
`);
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

// src/checks.ts
import * as fs3 from "node:fs";
import * as path4 from "node:path";
import { Console, Effect as Effect3, Result as Result4, Schema as Schema5 } from "effect";

// src/ci.ts
import { spawnSync } from "node:child_process";
import * as fs2 from "node:fs";
import * as path3 from "node:path";
import { Option, Result as Result3, Schema as Schema4 } from "effect";
class CiError extends Schema4.TaggedError()("CiError", { message: Schema4.String }) {
}
function runShell(place, command) {
  const ran = spawnSync("bash", ["-euo", "pipefail", "-c", command], {
    cwd: place.cwd,
    env: place.env,
    stdio: "inherit"
  });
  return ran.status ?? 1;
}
function git(place, ...args) {
  const run = spawnSync("git", [...args], {
    cwd: place.cwd,
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024
  });
  return run.status === 0 ? Result3.succeed(run.stdout) : Result3.fail(`git ${args.join(" ")}: ${run.error?.message ?? run.stderr.trim()}`);
}
var decodePullRequest = Schema4.decodeUnknownResult(Schema4.Struct({
  pull_request: Schema4.Struct({
    head: Schema4.Struct({ sha: Schema4.String })
  })
}), { onExcessProperty: "ignore" });
function isPullRequest(place) {
  return place.env["GITHUB_EVENT_NAME"] === "pull_request";
}
function pullRequestBase(place) {
  return Result3.gen(function* () {
    const event = yield* Result3.try({
      try: () => fs2.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
      catch: () => "GITHUB_EVENT_PATH holds no event"
    });
    const { pull_request } = yield* Result3.mapError(Result3.flatMap(parseJsonc(event), decodePullRequest), () => "the event names no pull request");
    const parents = yield* Result3.mapError(git(place, "rev-parse", "--verify", "HEAD^2^{commit}"), () => "the checkout is not the pull request's merge with both parents (fetch-depth: 2)");
    if (parents.trim() !== pull_request.head.sha) {
      return yield* Result3.fail("the checked-out merge is not one of this pull request's head");
    }
    return (yield* git(place, "rev-parse", "--verify", "HEAD^1^{commit}")).trim();
  });
}
function changedFiles(place, base) {
  return Result3.gen(function* () {
    const root = (yield* git(place, "rev-parse", "--show-toplevel")).trim();
    const here = fs2.realpathSync(place.cwd);
    const differ = yield* git(place, "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-relative", "-z", base, "--");
    const added = yield* git(place, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/");
    const files = `${differ}${added}`.split("\x00").filter((file) => file !== "");
    return [...new Set(files)].map((file) => path3.relative(here, path3.join(root, file))).sort();
  });
}
function appendToActions(place, name, text) {
  const file = Option.fromNullishOr(place.env[name]);
  if (Option.isSome(file) && file.value !== "") {
    fs2.appendFileSync(file.value, `${text}
`);
  }
}

// src/checks.ts
var CHECKS_FILE = ".effect-checks.json";
var Globs = Schema5.Array(Schema5.NonEmptyString.check(Schema5.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig = Schema5.Struct({
  $schema: Schema5.optional(Schema5.String),
  checks: Schema5.Array(Schema5.Struct({
    name: Schema5.NonEmptyString,
    paths: Globs,
    run: Schema5.optional(Schema5.NonEmptyString)
  })),
  ignore: Schema5.optional(Globs)
});
var GLOBAL = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches(globs) {
  return (file) => globs.some((glob) => path4.posix.matchesGlob(file, glob));
}
var decodeConfig = Schema5.decodeUnknownResult(ChecksConfig, {
  onExcessProperty: "error"
});
function parseChecks(text) {
  return Result4.mapError(Result4.flatMap(parseJsonc(text), (value) => Result4.mapError(decodeConfig(value), (error) => error.message)), (message) => `${CHECKS_FILE}: ${message}`);
}
function findDeadGlobs(config, files) {
  const names = config.checks.map(({ name }) => name);
  return [
    ...config.checks.flatMap(({ name, paths }) => paths.filter((glob) => !files.some(matches([glob]))).map((glob) => `${name} lists ${glob}, which matches no file`)),
    ...names.filter((name, index) => names.indexOf(name) !== index).map((name) => `two checks are called ${name}`)
  ];
}
function selectAll(config, reason) {
  return {
    reasons: new Map(config.checks.map(({ name }) => [name, reason])),
    everything: true
  };
}
function selectChecks(config, changed) {
  const shared = changed.find((file) => GLOBAL.test(file));
  if (shared !== undefined)
    return selectAll(config, `${shared} changed`);
  const known = matches([
    ...config.ignore ?? [],
    ...config.checks.flatMap(({ paths }) => paths)
  ]);
  const unknown = changed.find((file) => !known(file));
  if (unknown !== undefined) {
    return selectAll(config, `${unknown} changed, and neither a check nor "ignore" lists it`);
  }
  const reasons = new Map;
  for (const { name, paths } of config.checks) {
    const file = changed.find(matches(paths));
    if (file !== undefined)
      reasons.set(name, `${file} changed`);
  }
  return { reasons, everything: false };
}
var forkPoint = (place, revision) => Result4.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
var branchBase = (place) => Result4.orElse(forkPoint(place, "origin/HEAD"), () => forkPoint(place, "origin/main"));
function findBase(place, { all, base }) {
  if (all)
    return Result4.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place))
      return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result4.fail(`a ${event} run checks everything`);
    }
  }
  return base === undefined ? branchBase(place) : forkPoint(place, base);
}
var runChecks = Effect3.fn("runChecks")(function* (place, options) {
  const file = path4.join(place.cwd, CHECKS_FILE);
  if (!fs3.existsSync(file)) {
    yield* Console.log(`No ${CHECKS_FILE}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect3.fromResult(Result4.mapError(parseChecks(fs3.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const tracked = yield* Effect3.fromResult(Result4.mapError(git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), (message) => new CiError({ message })));
  const present = tracked.split("\x00").filter((name) => name !== "" && fs3.existsSync(path4.join(place.cwd, name)));
  const dead = findDeadGlobs(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE}: ${dead.join("; ")}`
    });
  }
  const base = findBase(place, options);
  const changed = Result4.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result4.isSuccess(changed) ? selectChecks(config, changed.success) : selectAll(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console.log(reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`);
  }
  appendToActions(place, "GITHUB_OUTPUT", `checks=${JSON.stringify([...selected.reasons.keys()])}`);
  if (options.list)
    return 0;
  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result4.getOrElse(base, () => "")
  };
  for (const { name, run } of config.checks) {
    if (!selected.reasons.has(name))
      continue;
    if (run === undefined) {
      yield* Console.log(`
${name} has no command here. Its own job runs it.`);
      continue;
    }
    yield* Console.log(`
${name}: ${run}`);
    const exitCode = runShell({ ...place, env }, run);
    if (exitCode !== 0) {
      yield* Console.error(`The check ${name} failed.`);
      return exitCode;
    }
  }
  return 0;
});

// src/docs.ts
import * as path5 from "node:path";
import { Effect as Effect4, Predicate as Predicate2, Result as Result5, Schema as Schema6 } from "effect";

// src/repeated-sentences.ts
var MIN_REPEATED_SENTENCE_WORDS = 14;
var FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u;
var HTML_COMMENT_RE = /<!--[\s\S]*?-->/gu;
var HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/u;
var LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/u;
var SENTENCE_BREAK_RE = /(?<=[.!?]["”’)*_`]*)\s+(?=["“‘(*_`[]*[\p{Lu}\p{N}]|[`[])/gu;
var LINK_RE = /!?\[((?:[^[\]]|\[[^\]]*\])*)\](?:\([^)]*\)|\[[^\]]*\])/gu;
var POINTER_RE = /\]\((?![a-z][a-z0-9+.-]*:|#)[^)\s]*\.md(?:#[^)\s]*)?\)/iu;
var ENTRY_DATE_RE = /^\s*[*_`]*\d{4}-\d{2}-\d{2}[*_`]*(?:(?:,| \d)[^[]{0,30}?)?:[*_`]*\s+/u;
var SOURCE_NOTE_RE = /^(?:\d{4}-\d{2}-\d{2}[^[]{0,30}?[:,] )?sources?:/u;
function blankLines(match) {
  return match.replace(/[^\n]/gu, "");
}
function textBlocks(markdown) {
  const lines = markdown.replace(FRONTMATTER_RE, blankLines).replace(HTML_COMMENT_RE, blankLines).split(/\r?\n/u);
  const blocks = [];
  let open;
  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const text = raw.trim();
    if (text.length === 0 || HEADING_RE.test(raw)) {
      open = undefined;
    } else if (text.startsWith(">")) {
      open = "quote";
    } else if (text.startsWith("|")) {
      open = undefined;
      for (const cell of text.split(/(?<!\\)\|/u)) {
        blocks.push([{ line, text: cell.trim() }]);
      }
    } else if (LIST_ITEM_RE.test(raw)) {
      open = [{ line, text: raw.replace(LIST_ITEM_RE, "").trim() }];
      blocks.push(open);
    } else if (open === undefined) {
      open = [{ line, text }];
      blocks.push(open);
    } else if (open !== "quote") {
      open.push({ line, text });
    }
  }
  return blocks;
}
function visibleWords(sentence) {
  return sentence.replace(LINK_RE, "$1").replace(/[*_`]/gu, "").replace(/\s+/gu, " ").trim().replace(/[.!?:;]+$/u, "");
}
function longSentences(markdown) {
  const found = new Map;
  for (const block of textBlocks(markdown)) {
    let start = 0;
    const joined = block.map((part) => part.text).join(" ");
    const ends = [...joined.matchAll(SENTENCE_BREAK_RE)].map((m) => m.index);
    for (const end of [...ends, joined.length]) {
      const entry = joined.slice(start, end);
      const raw = entry.replace(ENTRY_DATE_RE, "").trim();
      const at = end - raw.length;
      start = end;
      const key = visibleWords(raw).toLowerCase();
      const words = key.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word));
      if (words.length < MIN_REPEATED_SENTENCE_WORDS || found.has(key)) {
        continue;
      }
      if (POINTER_RE.test(raw))
        continue;
      if (SOURCE_NOTE_RE.test(visibleWords(entry).toLowerCase()))
        continue;
      let line = block[0]?.line ?? 1;
      let offset = 0;
      for (const part of block) {
        if (offset > at)
          break;
        line = part.line;
        offset += part.text.length + 1;
      }
      found.set(key, { line, sentence: raw.replace(/[.!?:;]+$/u, "") });
    }
  }
  return found;
}
function findRepeatedSentences(texts) {
  const homes = new Map;
  const pairs = new Map;
  for (const { file, text } of texts) {
    for (const [key, { line, sentence }] of longSentences(text)) {
      const home = homes.get(key);
      if (home === undefined) {
        homes.set(key, { file, line, sentence });
        continue;
      }
      const pairKey = `${home.file}\x00${file}`;
      const known = pairs.get(pairKey);
      pairs.set(pairKey, known === undefined ? {
        first: { file: home.file, line: home.line },
        second: { file, line },
        sentence: home.sentence,
        count: 1
      } : { ...known, count: known.count + 1 });
    }
  }
  return [...pairs.values()];
}

// src/docs.ts
var DEFAULT_MAX_AGENTS_BYTES = 6144;
var DEFAULT_MAX_SKILL_BYTES = 15000;
var DOCS_CONFIG_FILENAME = ".effect-docs.json";
var PositiveInt = Schema6.Int.pipe(Schema6.check(Schema6.isGreaterThan(0)));
var DocsConfigSchema = Schema6.Struct({
  maxAgentsBytes: Schema6.optional(PositiveInt),
  maxSkillBytes: Schema6.optional(PositiveInt),
  allowPublicGuides: Schema6.optional(Schema6.Boolean),
  allowedDocsSubdirs: Schema6.optional(Schema6.Array(Schema6.String)),
  ignorePaths: Schema6.optional(Schema6.Array(Schema6.String)),
  requireReferenceMetadata: Schema6.optional(Schema6.Boolean),
  allowedCopyPaths: Schema6.optional(Schema6.Array(Schema6.String)),
  temporaryPaths: Schema6.optional(Schema6.Array(Schema6.String))
});
var ALWAYS_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__"
]);
var BUILD_IGNORED_DIRS = new Set([
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".astro",
  ".turbo",
  "coverage"
]);
var WIP_FILENAME_RE = /(?:^|\/)(?:.*-(?:research|plan|transition)\.md)$/iu;
var WIP_SUBDIRS = new Set(["research", "setup-evidence", "reviews"]);
var URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
var MARKDOWN_LINK_RE = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(([^)]+)\)/gu;
var MARKDOWN_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)/gmu;
var SCRIPT_REF_RE = /`(bun|npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:._/-]+)(?:\s[^`]*)?`/gu;
var CODE_MARK_RE = /`([^`\n]+)`/gu;
var HOME_OR_ROOT_RE = /^(?:~|\$HOME|\$\{HOME\})?\//u;
var PLACEHOLDER_RE = /[<>{}[\]*?$…]|\.{3}|YYYY|^[A-Z_-]+$/u;
function toPosix2(relPath) {
  return relPath.split(path5.sep).join("/");
}
function isRecord2(value) {
  return Predicate2.isObject(value) && !Array.isArray(value);
}
function stripCodeFences(markdown) {
  const lines = markdown.split(/\r?\n/u);
  const kept = [];
  let fenceChar;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === undefined) {
      const open = /^(`{3,}|~{3,})/u.exec(trimmed);
      if (open !== null && open[1] !== undefined) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        kept.push("");
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${String(fenceLen)},}\\s*$`, "u");
      if (closeRe.test(trimmed)) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      kept.push("");
    }
  }
  return kept.join(`
`);
}
function stripInlineCode(markdown) {
  return markdown.replace(/`[^`\n]+`/gu, "");
}
function cleanLinkTarget(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end > 1) {
      return trimmed.slice(1, end).trim();
    }
  }
  const spaceIndex = trimmed.search(/\s/u);
  return spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
}
function extractMarkdownLinks(markdown) {
  const withoutFences = stripCodeFences(markdown);
  const body = stripInlineCode(withoutFences);
  const targets = [];
  const pushTarget = (raw) => {
    if (raw === undefined)
      return;
    const cleaned = cleanLinkTarget(raw);
    if (cleaned.length === 0)
      return;
    if (cleaned.startsWith("#"))
      return;
    if (URI_SCHEME_RE.test(cleaned))
      return;
    if (cleaned.startsWith("//"))
      return;
    targets.push(cleaned);
  };
  for (const match of body.matchAll(MARKDOWN_LINK_RE)) {
    pushTarget(match[1]);
  }
  for (const match of withoutFences.matchAll(MARKDOWN_REF_DEF_RE)) {
    pushTarget(match[1]);
  }
  return targets;
}
function extractCodePaths(markdown) {
  const paths = [];
  for (const match of markdown.matchAll(CODE_MARK_RE)) {
    for (const word of (match[1] ?? "").split(/[\s"'`=,;()|]+/u)) {
      const cleaned = word.replace(/[.:]+$/u, "");
      if (cleaned.includes("/"))
        paths.push(cleaned);
    }
  }
  return paths;
}
function isBelowTemporaryFolder(target, folder) {
  const segments = target.split("/").filter((s) => s !== "" && s !== ".");
  const wanted = folder.split("/").filter((s) => s !== "" && s !== ".");
  if (wanted.length === 0)
    return false;
  const lastStart = HOME_OR_ROOT_RE.test(target) ? segments.length : 0;
  for (let start = 0;start <= lastStart; start += 1) {
    const entry = segments[start + wanted.length];
    if (entry !== undefined && !PLACEHOLDER_RE.test(entry) && wanted.every((name, i) => segments[start + i] === name)) {
      return true;
    }
  }
  return false;
}
function extractBacktickScripts(markdown) {
  const body = stripCodeFences(markdown);
  const scripts = [];
  for (const match of body.matchAll(SCRIPT_REF_RE)) {
    const runner = match[1];
    const name = match[2];
    if (runner !== "bun" && runner !== "npm" && runner !== "pnpm" && runner !== "yarn" || name === undefined) {
      continue;
    }
    if (name.startsWith("-"))
      continue;
    if (/[<>$*{}]/u.test(name))
      continue;
    scripts.push({ runner, name });
  }
  return scripts;
}
function parseYamlFrontmatter(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  if (match === null || match[1] === undefined)
    return;
  const result = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv === null || kv[1] === undefined || kv[2] === undefined)
      continue;
    const value = kv[2].trim().replace(/^["']|["']$/gu, "");
    if (value.length > 0) {
      result[kv[1].toLowerCase()] = value;
    }
  }
  return result;
}
function hasReferenceProvenance(markdown) {
  const fm = parseYamlFrontmatter(markdown);
  if (fm === undefined)
    return false;
  const hasSource = fm["source"] !== undefined && fm["source"].length > 0 || fm["source_url"] !== undefined && fm["source_url"].length > 0;
  const hasDate = fm["captured_at"] !== undefined && fm["captured_at"].length > 0 || fm["captured"] !== undefined && fm["captured"].length > 0;
  return hasSource && hasDate;
}
function isIgnoredRelPath(relPosix, ignorePrefixes) {
  for (const raw of ignorePrefixes) {
    const normalized = raw.replace(/^\.\/+/u, "").replace(/\/+$/u, "");
    if (normalized.length === 0)
      continue;
    if (relPosix === normalized || relPosix.startsWith(`${normalized}/`)) {
      return true;
    }
  }
  return false;
}
var loadGitPaths = Effect4.fn("loadGitPaths")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined)
    return;
  const paths = new Set;
  for (const file of gitFiles) {
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path5.posix.dirname(current);
    }
  }
  return paths;
});
var walkRepo = Effect4.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  const gitPaths = yield* loadGitPaths(repoDir);
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path5.join(repoDir, relDir);
    const entriesResult = yield* Effect4.result(fsSvc.readDirEntries(absDir));
    if (Result5.isFailure(entriesResult))
      continue;
    if (relDir.length > 0 && entriesResult.success.some((entry) => entry.name === ".git")) {
      continue;
    }
    const insideDocsOrAgents = relDir === "docs" || relDir.startsWith("docs/") || relDir === ".agents" || relDir.startsWith(".agents/");
    for (const entry of entriesResult.success) {
      if (entry.isSymbolicLink)
        continue;
      if (entry.isDirectory) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name))
          continue;
        if (!insideDocsOrAgents && BUILD_IGNORED_DIRS.has(entry.name))
          continue;
      }
      const relPath = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (gitPaths !== undefined && !gitPaths.has(relPath.normalize("NFC"))) {
        continue;
      }
      if (isIgnoredRelPath(relPath, ignorePrefixes))
        continue;
      if (entry.isDirectory) {
        dirs.add(relPath);
        stack.push(relPath);
      } else {
        files.push(relPath);
      }
    }
  }
  files.sort();
  return { files, dirs };
});
function resolveLinkRelPath(repoDir, fromFileRel, rawTarget) {
  const withoutHash = rawTarget.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  const decoded = decodeURIComponentSafe(withoutQuery);
  const absTarget = decoded.startsWith("/") ? path5.resolve(repoDir, decoded.slice(1)) : path5.resolve(repoDir, path5.dirname(fromFileRel), decoded);
  const rel = path5.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path5.isAbsolute(rel)) {
    return { insideRepo: false, relPosix: toPosix2(rel) };
  }
  return { insideRepo: true, relPosix: toPosix2(rel).replace(/\/+$/u, "") };
}
function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
var decodeJsonUnknown2 = Schema6.decodeUnknownResult(Schema6.fromJsonString(Schema6.Unknown), { onExcessProperty: "error" });
function parseJsonSafe(text) {
  const parsed = decodeJsonUnknown2(text);
  return Result5.isSuccess(parsed) ? { ok: true, value: parsed.success } : { ok: false, message: parsed.failure.message };
}
var loadPackageScripts = Effect4.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect4.result(fsSvc.readText(pkgJsonPath));
  if (Result5.isFailure(textResult))
    return;
  const parsed = parseJsonSafe(textResult.success);
  if (!parsed.ok)
    return;
  if (!isRecord2(parsed.value) || !isRecord2(parsed.value["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.value["scripts"]));
});
var loadRepoName2 = Effect4.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path5.join(repoDir, "package.json");
  const textResult = yield* Effect4.result(fsSvc.readText(pkgPath));
  if (Result5.isSuccess(textResult)) {
    const parsed = parseJsonSafe(textResult.success);
    if (parsed.ok && isRecord2(parsed.value) && Predicate2.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path5.basename(repoDir);
});
var inspectRepoDocs = Effect4.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect4.result(fsSvc.readDirEntries(repoDir));
  if (Result5.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path5.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect4.result(fsSvc.readText(configPath));
    if (Result5.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME);
    } else {
      const parsed = parseJsonSafe(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME);
      } else {
        const decoded = Schema6.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result5.isFailure(decoded)) {
          pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} failed schema validation: ${String(decoded.failure)}`, DOCS_CONFIG_FILENAME);
        } else {
          config = decoded.success;
        }
      }
    }
  }
  const maxAgentsBytes = options?.maxAgentsBytes ?? config.maxAgentsBytes ?? DEFAULT_MAX_AGENTS_BYTES;
  const maxSkillBytes = config.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES;
  const allowPublicGuides = options?.allowPublicGuides === true || config.allowPublicGuides === true;
  const requireReferenceMetadata = config.requireReferenceMetadata !== false;
  const ignorePaths = config.ignorePaths ?? [];
  const allowedSubdirs = new Set(["adr", "reference"]);
  if (allowPublicGuides) {
    allowedSubdirs.add("guide");
  }
  for (const extra of config.allowedDocsSubdirs ?? []) {
    const cleaned = extra.replace(/^\/+|\/+$/gu, "");
    if (cleaned.length > 0) {
      allowedSubdirs.add(cleaned);
    }
  }
  const { files, dirs } = yield* walkRepo(repoDir, ignorePaths);
  const fileSet = new Set(files);
  const agentsFiles = files.filter((rel) => rel === "AGENTS.md" || rel.endsWith("/AGENTS.md"));
  const docsFiles = files.filter((rel) => rel.startsWith("docs/") && rel.toLowerCase().endsWith(".md"));
  const skillMdFiles = files.filter((rel) => /^\.agents\/skills\/[^/]+\/SKILL\.md$/u.test(rel));
  const verifyFeatureFiles = files.filter((rel) => /^\.agents\/skills\/verify-[^/]+\/features\/[^/]+\.md$/u.test(rel));
  const textCache = new Map;
  const readCached = Effect4.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect4.result(fsSvc.readText(path5.join(repoDir, rel)));
    if (Result5.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts(path5.join(repoDir, "package.json"));
  const nestedScriptsCache = new Map;
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path5.dirname(agentsRel);
    let localScripts;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts(path5.join(repoDir, dirRel, "package.json"));
        nestedScriptsCache.set(dirRel, localScripts);
      }
    }
    const availableScripts = new Set;
    if (rootScripts !== undefined) {
      for (const s of rootScripts)
        availableScripts.add(s);
    }
    if (localScripts !== undefined) {
      for (const s of localScripts)
        availableScripts.add(s);
    }
    if (rootScripts !== undefined || localScripts !== undefined) {
      const referenced = extractBacktickScripts(text);
      const checked = new Set;
      for (const ref of referenced) {
        const key = `${ref.runner}:${ref.name}`;
        if (checked.has(key))
          continue;
        checked.add(key);
        if (availableScripts.has(ref.name))
          continue;
        if (ref.runner === "bun" || ref.runner === "yarn") {
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path5.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path5.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path5.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path5.join(repoDir, "node_modules", ".bin", ref.name)));
          if (isLocalBin)
            continue;
        }
        pushFinding("docs-missing-script", "error", `${agentsRel} references script \`${ref.name}\`, which is not defined in package.json.`, agentsRel);
      }
    }
  }
  for (const skillRel of skillMdFiles) {
    const text = yield* readCached(skillRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxSkillBytes) {
      pushFinding("docs-skill-size", "warn", `${skillRel} is ${String(bytes)} bytes (limit ${String(maxSkillBytes)}). Move branch-only detail into references/ behind conditional pointers.`, skillRel);
    }
  }
  for (const dirRel of [...dirs].sort()) {
    if (/^\.agents\/skills\/[^/]+$/u.test(dirRel)) {
      if (!(yield* fsSvc.exists(path5.join(repoDir, dirRel, "SKILL.md")))) {
        pushFinding("docs-skill-missing-entrypoint", "warn", `${dirRel} is missing SKILL.md. Remove retired skill folders or restore ${dirRel}/SKILL.md.`, dirRel);
      }
    } else if (/^\.codex\/skills\/[^/]+$/u.test(dirRel)) {
      const skillFile = `${dirRel}/SKILL.md`;
      pushFinding("docs-shadow-codex-skills", "warn", `${dirRel} lives under .codex/skills/, a Codex-only shadow skill surface. Move active repo-local skills to .agents/skills/<name>/SKILL.md or delete retired ones.`, fileSet.has(skillFile) ? skillFile : dirRel);
    }
  }
  const verifySkillDirs = new Set;
  for (const skillRel of skillMdFiles) {
    const match = /^(\.agents\/skills\/verify-[^/]+)\/SKILL\.md$/u.exec(skillRel);
    if (match !== null && match[1] !== undefined) {
      verifySkillDirs.add(match[1]);
    }
  }
  const liveFeatureBasenames = new Map;
  for (const skillDir of verifySkillDirs) {
    const readmeRel = `${skillDir}/features/README.md`;
    const siblings = verifyFeatureFiles.filter((f) => f.startsWith(`${skillDir}/features/`) && f !== readmeRel);
    if (!fileSet.has(readmeRel) || siblings.length === 0) {
      pushFinding("docs-verify-skill-missing-features", "warn", `Verification skill ${skillDir} is missing features/README.md or has no feature map files beside it.`, `${skillDir}/SKILL.md`);
    } else {
      const readmeText = yield* readCached(readmeRel);
      const linkedInReadme = new Set;
      if (readmeText !== undefined) {
        for (const target of extractMarkdownLinks(readmeText)) {
          const resolved = resolveLinkRelPath(repoDir, readmeRel, target);
          if (resolved.insideRepo) {
            linkedInReadme.add(resolved.relPosix);
          }
        }
      }
      for (const featRel of siblings) {
        const base = path5.basename(featRel).toLowerCase();
        liveFeatureBasenames.set(base, featRel);
        if (!linkedInReadme.has(featRel)) {
          pushFinding("docs-orphan-feature-file", "warn", `Feature map file ${featRel} is not linked from ${readmeRel}.`, featRel);
        }
      }
    }
  }
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length === 1) {
      if (WIP_FILENAME_RE.test(docRel)) {
        pushFinding("docs-wip-research-file", "error", `${docRel} is an ephemeral research/plan/transition doc. Graduate invariants into code, tests, docs/adr/, or verify-*/features/ and delete it.`, docRel);
      } else if (insideDocs.toLowerCase() !== "readme.md") {
        const base = path5.basename(docRel).toLowerCase();
        const liveFeature = liveFeatureBasenames.get(base);
        if (liveFeature !== undefined) {
          pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
        } else {
          pushFinding("docs-taxonomy-root-file", "error", `${docRel} sits at the root of docs/. Move decisions to docs/adr/, immutable external specs to docs/reference/, or product behavior to verify-*/features/ and delete it.`, docRel);
        }
      }
      continue;
    }
    if (topSegment === "wiki") {
      pushFinding("docs-disallowed-wiki", "error", `${docRel} lives under docs/wiki/. Repo-local wikis are disallowed under the 4-class Markdown model; graduate into ADRs, docs/reference/, or tests and delete docs/wiki/.`, docRel);
      continue;
    }
    if (topSegment !== undefined && WIP_SUBDIRS.has(topSegment)) {
      pushFinding("docs-wip-research-file", "error", `${docRel} sits in ephemeral folder docs/${topSegment}/. Graduate invariants into code, tests, or docs/adr/ and delete it.`, docRel);
      continue;
    }
    if (topSegment !== undefined && !allowedSubdirs.has(topSegment)) {
      const base = path5.basename(docRel).toLowerCase();
      const liveFeature = liveFeatureBasenames.get(base);
      if (liveFeature !== undefined) {
        pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
      } else {
        const allowedList = [...allowedSubdirs].sort().join(", ");
        pushFinding("docs-taxonomy-unknown-subdir", "error", `${docRel} is under disallowed folder docs/${topSegment}/ (allowed: ${allowedList}).`, docRel);
      }
      continue;
    }
    if (WIP_FILENAME_RE.test(docRel)) {
      pushFinding("docs-wip-research-file", "error", `${docRel} looks like an ephemeral research/plan/transition doc. Graduate invariants into code, tests, or a concise ADR and delete it.`, docRel);
    }
  }
  const linkCheckedFiles = new Set([
    ...agentsFiles,
    ...files.filter((rel) => path5.basename(rel) === "README.md"),
    ...docsFiles,
    ...files.filter((rel) => rel.startsWith(".agents/skills/") && rel.toLowerCase().endsWith(".md"))
  ]);
  const outgoingFileLinks = new Map;
  const outgoingDirLinks = new Map;
  for (const mdRel of [...linkCheckedFiles].sort()) {
    const text = yield* readCached(mdRel);
    if (text === undefined)
      continue;
    const targets = extractMarkdownLinks(text);
    const linkedFiles = new Set;
    const linkedDirs = new Set;
    const reported = new Set;
    for (const target of targets) {
      const resolved = resolveLinkRelPath(repoDir, mdRel, target);
      if (!resolved.insideRepo) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding("docs-broken-link", "error", `Link \`${target}\` in ${mdRel} resolves outside the repository.`, mdRel);
        }
        continue;
      }
      const targetRel = resolved.relPosix;
      if (targetRel.length === 0)
        continue;
      const existsAsFile = fileSet.has(targetRel);
      const existsAsDir = dirs.has(targetRel);
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path5.join(repoDir, targetRel)));
      if (!existsOnDisk) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding("docs-broken-link", "error", `Broken link \`${target}\` in ${mdRel} (resolved to ${targetRel}, which does not exist).`, mdRel);
        }
        continue;
      }
      if (existsAsFile) {
        linkedFiles.add(targetRel);
      } else if (existsAsDir) {
        linkedDirs.add(targetRel);
      }
    }
    outgoingFileLinks.set(mdRel, linkedFiles);
    outgoingDirLinks.set(mdRel, linkedDirs);
  }
  const reachableFiles = new Set;
  const reachableDirs = new Set;
  const queue = [
    ...agentsFiles,
    ...fileSet.has("README.md") ? ["README.md"] : [],
    ...skillMdFiles
  ];
  for (const seed of queue) {
    reachableFiles.add(seed);
  }
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined)
      break;
    const nextFiles = outgoingFileLinks.get(current);
    if (nextFiles !== undefined) {
      for (const f of nextFiles) {
        if (!reachableFiles.has(f)) {
          reachableFiles.add(f);
          queue.push(f);
        }
      }
    }
    const nextDirs = outgoingDirLinks.get(current);
    if (nextDirs !== undefined) {
      for (const dirRel of nextDirs) {
        reachableDirs.add(dirRel);
        const dirReadme = `${dirRel}/README.md`;
        if (fileSet.has(dirReadme) && !reachableFiles.has(dirReadme)) {
          reachableFiles.add(dirReadme);
          queue.push(dirReadme);
        }
      }
    }
  }
  const isUnderReachableDir = (docRel) => {
    for (const dirRel of reachableDirs) {
      if (docRel.startsWith(`${dirRel}/`)) {
        return true;
      }
    }
    return false;
  };
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length > 1 && topSegment !== undefined && allowedSubdirs.has(topSegment) && !WIP_FILENAME_RE.test(docRel)) {
      const reachable = reachableFiles.has(docRel) || isUnderReachableDir(docRel);
      if (!reachable) {
        pushFinding("docs-orphan-file", "warn", `${docRel} is not linked from AGENTS.md, README.md, or any reachable index. Link it where agents need it or delete it.`, docRel);
      }
    }
  }
  if (requireReferenceMetadata) {
    const referenceFiles = docsFiles.filter((rel) => rel.startsWith("docs/reference/"));
    const dirHasProvenance = new Map;
    const checkDirProvenance = Effect4.fn("checkDirProvenance")(function* (dirRel) {
      const cached = dirHasProvenance.get(dirRel);
      if (cached !== undefined)
        return cached;
      const readmeRel = `${dirRel}/README.md`;
      if (!fileSet.has(readmeRel)) {
        dirHasProvenance.set(dirRel, false);
        return false;
      }
      const text = yield* readCached(readmeRel);
      const ok = text !== undefined && hasReferenceProvenance(text);
      dirHasProvenance.set(dirRel, ok);
      return ok;
    });
    for (const refRel of referenceFiles) {
      if (path5.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance(text))
        continue;
      let inherited = false;
      let cursor = path5.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path5.dirname(cursor);
      }
      if (!inherited) {
        pushFinding("docs-reference-missing-metadata", "warn", `${refRel} lacks provenance frontmatter (\`source\` and \`captured_at\`), and no ancestor README.md under docs/reference/ declares it.`, refRel);
      }
    }
  }
  const temporaryPaths = config.temporaryPaths ?? [];
  const lastingFiles = files.filter((rel) => rel.toLowerCase().endsWith(".md") && !isIgnoredRelPath(rel, temporaryPaths));
  const lastingTexts = [];
  for (const file of lastingFiles) {
    const text = yield* readCached(file);
    if (text !== undefined) {
      lastingTexts.push({ file, text: stripCodeFences(text) });
    }
  }
  const allowedCopyPaths = config.allowedCopyPaths ?? [];
  for (const pair of findRepeatedSentences(lastingTexts.filter(({ file }) => !isIgnoredRelPath(file, allowedCopyPaths)))) {
    const { first, second, sentence, count } = pair;
    const excerpt = sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
    pushFinding("docs-repeated-sentence", "error", `${first.file}:${String(first.line)} and ${second.file}:${String(second.line)} share ${count === 1 ? "a long sentence" : `${String(count)} long sentences, the first being`} "${excerpt}". Keep the text in one of the files and link to it from the other. If the copy is intended, list its path under allowedCopyPaths in ${DOCS_CONFIG_FILENAME}.`, second.file);
  }
  for (const { file, text } of lastingTexts) {
    if (temporaryPaths.length === 0)
      break;
    const targets = new Map;
    for (const target of extractCodePaths(text)) {
      if (/^[^/~$]+\/[a-z]+$/iu.test(target))
        continue;
      targets.set(target, target);
    }
    for (const target of extractMarkdownLinks(text)) {
      const fromElsewhere = HOME_OR_ROOT_RE.test(target);
      targets.set(target, fromElsewhere ? target : resolveLinkRelPath(repoDir, file, target).relPosix);
    }
    for (const [target, resolved] of targets) {
      const folder = temporaryPaths.find((candidate) => isBelowTemporaryFolder(resolved, candidate));
      if (folder === undefined)
        continue;
      const line = text.slice(0, text.indexOf(target)).split(`
`).length;
      pushFinding("docs-temporary-target", "error", `${file}:${String(line)} points to \`${target}\`, which goes away with the temporary folder ${folder}. Move what the reader needs into a file that lasts and link to that, or remove the pointer.`, file);
    }
  }
  return findings;
});
var inspectDocsRepositories = Effect4.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName2(repoDir);
    const findings = yield* inspectRepoDocs(repoDir, options);
    let errorCount = 0;
    let warnCount = 0;
    for (const finding of findings) {
      if (finding.severity === "error") {
        errorCount += 1;
      } else {
        warnCount += 1;
      }
    }
    repos.push({
      path: repoDir,
      name,
      findings,
      errorCount,
      warnCount
    });
  }
  let totalErrors = 0;
  let totalWarnings = 0;
  for (const repo of repos) {
    totalErrors += repo.errorCount;
    totalWarnings += repo.warnCount;
  }
  const strict = options?.strict === true;
  const exitCode = totalErrors > 0 || strict && totalWarnings > 0 ? 1 : 0;
  return {
    repos,
    crossRepoFindings: [],
    totalErrors,
    totalWarnings,
    exitCode
  };
});

// src/doctor.ts
import * as path7 from "node:path";
import { Effect as Effect7, Option as Option2, Predicate as Predicate5, Result as Result9 } from "effect";

// src/docs.ts
import * as path6 from "node:path";
import { Effect as Effect5, Predicate as Predicate3, Result as Result6, Schema as Schema7 } from "effect";
var DEFAULT_MAX_AGENTS_BYTES2 = 6144;
var DEFAULT_MAX_SKILL_BYTES2 = 15000;
var DOCS_CONFIG_FILENAME2 = ".effect-docs.json";
var PositiveInt2 = Schema7.Int.pipe(Schema7.check(Schema7.isGreaterThan(0)));
var DocsConfigSchema2 = Schema7.Struct({
  maxAgentsBytes: Schema7.optional(PositiveInt2),
  maxSkillBytes: Schema7.optional(PositiveInt2),
  allowPublicGuides: Schema7.optional(Schema7.Boolean),
  allowedDocsSubdirs: Schema7.optional(Schema7.Array(Schema7.String)),
  ignorePaths: Schema7.optional(Schema7.Array(Schema7.String)),
  requireReferenceMetadata: Schema7.optional(Schema7.Boolean),
  allowedCopyPaths: Schema7.optional(Schema7.Array(Schema7.String)),
  temporaryPaths: Schema7.optional(Schema7.Array(Schema7.String))
});
var ALWAYS_IGNORED_DIRS2 = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__"
]);
var BUILD_IGNORED_DIRS2 = new Set([
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".astro",
  ".turbo",
  "coverage"
]);
var WIP_FILENAME_RE2 = /(?:^|\/)(?:.*-(?:research|plan|transition)\.md)$/iu;
var WIP_SUBDIRS2 = new Set(["research", "setup-evidence", "reviews"]);
var URI_SCHEME_RE2 = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
var MARKDOWN_LINK_RE2 = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\(([^)]+)\)/gu;
var MARKDOWN_REF_DEF_RE2 = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)/gmu;
var SCRIPT_REF_RE2 = /`(bun|npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:._/-]+)(?:\s[^`]*)?`/gu;
var CODE_MARK_RE2 = /`([^`\n]+)`/gu;
var HOME_OR_ROOT_RE2 = /^(?:~|\$HOME|\$\{HOME\})?\//u;
var PLACEHOLDER_RE2 = /[<>{}[\]*?$…]|\.{3}|YYYY|^[A-Z_-]+$/u;
function toPosix3(relPath) {
  return relPath.split(path6.sep).join("/");
}
function isRecord3(value) {
  return Predicate3.isObject(value) && !Array.isArray(value);
}
function stripCodeFences2(markdown) {
  const lines = markdown.split(/\r?\n/u);
  const kept = [];
  let fenceChar;
  let fenceLen = 0;
  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === undefined) {
      const open = /^(`{3,}|~{3,})/u.exec(trimmed);
      if (open !== null && open[1] !== undefined) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        kept.push("");
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(`^${fenceChar}{${String(fenceLen)},}\\s*$`, "u");
      if (closeRe.test(trimmed)) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      kept.push("");
    }
  }
  return kept.join(`
`);
}
function stripInlineCode2(markdown) {
  return markdown.replace(/`[^`\n]+`/gu, "");
}
function cleanLinkTarget2(raw) {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<")) {
    const end = trimmed.indexOf(">");
    if (end > 1) {
      return trimmed.slice(1, end).trim();
    }
  }
  const spaceIndex = trimmed.search(/\s/u);
  return spaceIndex === -1 ? trimmed : trimmed.slice(0, spaceIndex);
}
function extractMarkdownLinks2(markdown) {
  const withoutFences = stripCodeFences2(markdown);
  const body = stripInlineCode2(withoutFences);
  const targets = [];
  const pushTarget = (raw) => {
    if (raw === undefined)
      return;
    const cleaned = cleanLinkTarget2(raw);
    if (cleaned.length === 0)
      return;
    if (cleaned.startsWith("#"))
      return;
    if (URI_SCHEME_RE2.test(cleaned))
      return;
    if (cleaned.startsWith("//"))
      return;
    targets.push(cleaned);
  };
  for (const match of body.matchAll(MARKDOWN_LINK_RE2)) {
    pushTarget(match[1]);
  }
  for (const match of withoutFences.matchAll(MARKDOWN_REF_DEF_RE2)) {
    pushTarget(match[1]);
  }
  return targets;
}
function extractCodePaths2(markdown) {
  const paths = [];
  for (const match of markdown.matchAll(CODE_MARK_RE2)) {
    for (const word of (match[1] ?? "").split(/[\s"'`=,;()|]+/u)) {
      const cleaned = word.replace(/[.:]+$/u, "");
      if (cleaned.includes("/"))
        paths.push(cleaned);
    }
  }
  return paths;
}
function isBelowTemporaryFolder2(target, folder) {
  const segments = target.split("/").filter((s) => s !== "" && s !== ".");
  const wanted = folder.split("/").filter((s) => s !== "" && s !== ".");
  if (wanted.length === 0)
    return false;
  const lastStart = HOME_OR_ROOT_RE2.test(target) ? segments.length : 0;
  for (let start = 0;start <= lastStart; start += 1) {
    const entry = segments[start + wanted.length];
    if (entry !== undefined && !PLACEHOLDER_RE2.test(entry) && wanted.every((name, i) => segments[start + i] === name)) {
      return true;
    }
  }
  return false;
}
function extractBacktickScripts2(markdown) {
  const body = stripCodeFences2(markdown);
  const scripts = [];
  for (const match of body.matchAll(SCRIPT_REF_RE2)) {
    const runner = match[1];
    const name = match[2];
    if (runner !== "bun" && runner !== "npm" && runner !== "pnpm" && runner !== "yarn" || name === undefined) {
      continue;
    }
    if (name.startsWith("-"))
      continue;
    if (/[<>$*{}]/u.test(name))
      continue;
    scripts.push({ runner, name });
  }
  return scripts;
}
function parseYamlFrontmatter2(markdown) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  if (match === null || match[1] === undefined)
    return;
  const result = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv === null || kv[1] === undefined || kv[2] === undefined)
      continue;
    const value = kv[2].trim().replace(/^["']|["']$/gu, "");
    if (value.length > 0) {
      result[kv[1].toLowerCase()] = value;
    }
  }
  return result;
}
function hasReferenceProvenance2(markdown) {
  const fm = parseYamlFrontmatter2(markdown);
  if (fm === undefined)
    return false;
  const hasSource = fm["source"] !== undefined && fm["source"].length > 0 || fm["source_url"] !== undefined && fm["source_url"].length > 0;
  const hasDate = fm["captured_at"] !== undefined && fm["captured_at"].length > 0 || fm["captured"] !== undefined && fm["captured"].length > 0;
  return hasSource && hasDate;
}
function isIgnoredRelPath2(relPosix, ignorePrefixes) {
  for (const raw of ignorePrefixes) {
    const normalized = raw.replace(/^\.\/+/u, "").replace(/\/+$/u, "");
    if (normalized.length === 0)
      continue;
    if (relPosix === normalized || relPosix.startsWith(`${normalized}/`)) {
      return true;
    }
  }
  return false;
}
var loadGitPaths2 = Effect5.fn("loadGitPaths")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined)
    return;
  const paths = new Set;
  for (const file of gitFiles) {
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path6.posix.dirname(current);
    }
  }
  return paths;
});
var walkRepo2 = Effect5.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  const gitPaths = yield* loadGitPaths2(repoDir);
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path6.join(repoDir, relDir);
    const entriesResult = yield* Effect5.result(fsSvc.readDirEntries(absDir));
    if (Result6.isFailure(entriesResult))
      continue;
    if (relDir.length > 0 && entriesResult.success.some((entry) => entry.name === ".git")) {
      continue;
    }
    const insideDocsOrAgents = relDir === "docs" || relDir.startsWith("docs/") || relDir === ".agents" || relDir.startsWith(".agents/");
    for (const entry of entriesResult.success) {
      if (entry.isSymbolicLink)
        continue;
      if (entry.isDirectory) {
        if (ALWAYS_IGNORED_DIRS2.has(entry.name))
          continue;
        if (!insideDocsOrAgents && BUILD_IGNORED_DIRS2.has(entry.name))
          continue;
      }
      const relPath = relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (gitPaths !== undefined && !gitPaths.has(relPath.normalize("NFC"))) {
        continue;
      }
      if (isIgnoredRelPath2(relPath, ignorePrefixes))
        continue;
      if (entry.isDirectory) {
        dirs.add(relPath);
        stack.push(relPath);
      } else {
        files.push(relPath);
      }
    }
  }
  files.sort();
  return { files, dirs };
});
function resolveLinkRelPath2(repoDir, fromFileRel, rawTarget) {
  const withoutHash = rawTarget.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  const decoded = decodeURIComponentSafe2(withoutQuery);
  const absTarget = decoded.startsWith("/") ? path6.resolve(repoDir, decoded.slice(1)) : path6.resolve(repoDir, path6.dirname(fromFileRel), decoded);
  const rel = path6.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path6.isAbsolute(rel)) {
    return { insideRepo: false, relPosix: toPosix3(rel) };
  }
  return { insideRepo: true, relPosix: toPosix3(rel).replace(/\/+$/u, "") };
}
function decodeURIComponentSafe2(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
var decodeJsonUnknown3 = Schema7.decodeUnknownResult(Schema7.fromJsonString(Schema7.Unknown), { onExcessProperty: "error" });
function parseJsonSafe2(text) {
  const parsed = decodeJsonUnknown3(text);
  return Result6.isSuccess(parsed) ? { ok: true, value: parsed.success } : { ok: false, message: parsed.failure.message };
}
var loadPackageScripts2 = Effect5.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect5.result(fsSvc.readText(pkgJsonPath));
  if (Result6.isFailure(textResult))
    return;
  const parsed = parseJsonSafe2(textResult.success);
  if (!parsed.ok)
    return;
  if (!isRecord3(parsed.value) || !isRecord3(parsed.value["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.value["scripts"]));
});
var loadRepoName3 = Effect5.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path6.join(repoDir, "package.json");
  const textResult = yield* Effect5.result(fsSvc.readText(pkgPath));
  if (Result6.isSuccess(textResult)) {
    const parsed = parseJsonSafe2(textResult.success);
    if (parsed.ok && isRecord3(parsed.value) && Predicate3.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path6.basename(repoDir);
});
var inspectRepoDocs2 = Effect5.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect5.result(fsSvc.readDirEntries(repoDir));
  if (Result6.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path6.join(repoDir, DOCS_CONFIG_FILENAME2);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect5.result(fsSvc.readText(configPath));
    if (Result6.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME2}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME2);
    } else {
      const parsed = parseJsonSafe2(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME2} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME2);
      } else {
        const decoded = Schema7.decodeUnknownResult(DocsConfigSchema2, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result6.isFailure(decoded)) {
          pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME2} failed schema validation: ${String(decoded.failure)}`, DOCS_CONFIG_FILENAME2);
        } else {
          config = decoded.success;
        }
      }
    }
  }
  const maxAgentsBytes = options?.maxAgentsBytes ?? config.maxAgentsBytes ?? DEFAULT_MAX_AGENTS_BYTES2;
  const maxSkillBytes = config.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES2;
  const allowPublicGuides = options?.allowPublicGuides === true || config.allowPublicGuides === true;
  const requireReferenceMetadata = config.requireReferenceMetadata !== false;
  const ignorePaths = config.ignorePaths ?? [];
  const allowedSubdirs = new Set(["adr", "reference"]);
  if (allowPublicGuides) {
    allowedSubdirs.add("guide");
  }
  for (const extra of config.allowedDocsSubdirs ?? []) {
    const cleaned = extra.replace(/^\/+|\/+$/gu, "");
    if (cleaned.length > 0) {
      allowedSubdirs.add(cleaned);
    }
  }
  const { files, dirs } = yield* walkRepo2(repoDir, ignorePaths);
  const fileSet = new Set(files);
  const agentsFiles = files.filter((rel) => rel === "AGENTS.md" || rel.endsWith("/AGENTS.md"));
  const docsFiles = files.filter((rel) => rel.startsWith("docs/") && rel.toLowerCase().endsWith(".md"));
  const skillMdFiles = files.filter((rel) => /^\.agents\/skills\/[^/]+\/SKILL\.md$/u.test(rel));
  const verifyFeatureFiles = files.filter((rel) => /^\.agents\/skills\/verify-[^/]+\/features\/[^/]+\.md$/u.test(rel));
  const textCache = new Map;
  const readCached = Effect5.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect5.result(fsSvc.readText(path6.join(repoDir, rel)));
    if (Result6.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts2(path6.join(repoDir, "package.json"));
  const nestedScriptsCache = new Map;
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path6.dirname(agentsRel);
    let localScripts;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts2(path6.join(repoDir, dirRel, "package.json"));
        nestedScriptsCache.set(dirRel, localScripts);
      }
    }
    const availableScripts = new Set;
    if (rootScripts !== undefined) {
      for (const s of rootScripts)
        availableScripts.add(s);
    }
    if (localScripts !== undefined) {
      for (const s of localScripts)
        availableScripts.add(s);
    }
    if (rootScripts !== undefined || localScripts !== undefined) {
      const referenced = extractBacktickScripts2(text);
      const checked = new Set;
      for (const ref of referenced) {
        const key = `${ref.runner}:${ref.name}`;
        if (checked.has(key))
          continue;
        checked.add(key);
        if (availableScripts.has(ref.name))
          continue;
        if (ref.runner === "bun" || ref.runner === "yarn") {
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path6.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path6.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path6.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path6.join(repoDir, "node_modules", ".bin", ref.name)));
          if (isLocalBin)
            continue;
        }
        pushFinding("docs-missing-script", "error", `${agentsRel} references script \`${ref.name}\`, which is not defined in package.json.`, agentsRel);
      }
    }
  }
  for (const skillRel of skillMdFiles) {
    const text = yield* readCached(skillRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxSkillBytes) {
      pushFinding("docs-skill-size", "warn", `${skillRel} is ${String(bytes)} bytes (limit ${String(maxSkillBytes)}). Move branch-only detail into references/ behind conditional pointers.`, skillRel);
    }
  }
  for (const dirRel of [...dirs].sort()) {
    if (/^\.agents\/skills\/[^/]+$/u.test(dirRel)) {
      if (!(yield* fsSvc.exists(path6.join(repoDir, dirRel, "SKILL.md")))) {
        pushFinding("docs-skill-missing-entrypoint", "warn", `${dirRel} is missing SKILL.md. Remove retired skill folders or restore ${dirRel}/SKILL.md.`, dirRel);
      }
    } else if (/^\.codex\/skills\/[^/]+$/u.test(dirRel)) {
      const skillFile = `${dirRel}/SKILL.md`;
      pushFinding("docs-shadow-codex-skills", "warn", `${dirRel} lives under .codex/skills/, a Codex-only shadow skill surface. Move active repo-local skills to .agents/skills/<name>/SKILL.md or delete retired ones.`, fileSet.has(skillFile) ? skillFile : dirRel);
    }
  }
  const verifySkillDirs = new Set;
  for (const skillRel of skillMdFiles) {
    const match = /^(\.agents\/skills\/verify-[^/]+)\/SKILL\.md$/u.exec(skillRel);
    if (match !== null && match[1] !== undefined) {
      verifySkillDirs.add(match[1]);
    }
  }
  const liveFeatureBasenames = new Map;
  for (const skillDir of verifySkillDirs) {
    const readmeRel = `${skillDir}/features/README.md`;
    const siblings = verifyFeatureFiles.filter((f) => f.startsWith(`${skillDir}/features/`) && f !== readmeRel);
    if (!fileSet.has(readmeRel) || siblings.length === 0) {
      pushFinding("docs-verify-skill-missing-features", "warn", `Verification skill ${skillDir} is missing features/README.md or has no feature map files beside it.`, `${skillDir}/SKILL.md`);
    } else {
      const readmeText = yield* readCached(readmeRel);
      const linkedInReadme = new Set;
      if (readmeText !== undefined) {
        for (const target of extractMarkdownLinks2(readmeText)) {
          const resolved = resolveLinkRelPath2(repoDir, readmeRel, target);
          if (resolved.insideRepo) {
            linkedInReadme.add(resolved.relPosix);
          }
        }
      }
      for (const featRel of siblings) {
        const base = path6.basename(featRel).toLowerCase();
        liveFeatureBasenames.set(base, featRel);
        if (!linkedInReadme.has(featRel)) {
          pushFinding("docs-orphan-feature-file", "warn", `Feature map file ${featRel} is not linked from ${readmeRel}.`, featRel);
        }
      }
    }
  }
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length === 1) {
      if (WIP_FILENAME_RE2.test(docRel)) {
        pushFinding("docs-wip-research-file", "error", `${docRel} is an ephemeral research/plan/transition doc. Graduate invariants into code, tests, docs/adr/, or verify-*/features/ and delete it.`, docRel);
      } else if (insideDocs.toLowerCase() !== "readme.md") {
        const base = path6.basename(docRel).toLowerCase();
        const liveFeature = liveFeatureBasenames.get(base);
        if (liveFeature !== undefined) {
          pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
        } else {
          pushFinding("docs-taxonomy-root-file", "error", `${docRel} sits at the root of docs/. Move decisions to docs/adr/, immutable external specs to docs/reference/, or product behavior to verify-*/features/ and delete it.`, docRel);
        }
      }
      continue;
    }
    if (topSegment === "wiki") {
      pushFinding("docs-disallowed-wiki", "error", `${docRel} lives under docs/wiki/. Repo-local wikis are disallowed under the 4-class Markdown model; graduate into ADRs, docs/reference/, or tests and delete docs/wiki/.`, docRel);
      continue;
    }
    if (topSegment !== undefined && WIP_SUBDIRS2.has(topSegment)) {
      pushFinding("docs-wip-research-file", "error", `${docRel} sits in ephemeral folder docs/${topSegment}/. Graduate invariants into code, tests, or docs/adr/ and delete it.`, docRel);
      continue;
    }
    if (topSegment !== undefined && !allowedSubdirs.has(topSegment)) {
      const base = path6.basename(docRel).toLowerCase();
      const liveFeature = liveFeatureBasenames.get(base);
      if (liveFeature !== undefined) {
        pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
      } else {
        const allowedList = [...allowedSubdirs].sort().join(", ");
        pushFinding("docs-taxonomy-unknown-subdir", "error", `${docRel} is under disallowed folder docs/${topSegment}/ (allowed: ${allowedList}).`, docRel);
      }
      continue;
    }
    if (WIP_FILENAME_RE2.test(docRel)) {
      pushFinding("docs-wip-research-file", "error", `${docRel} looks like an ephemeral research/plan/transition doc. Graduate invariants into code, tests, or a concise ADR and delete it.`, docRel);
    }
  }
  const linkCheckedFiles = new Set([
    ...agentsFiles,
    ...files.filter((rel) => path6.basename(rel) === "README.md"),
    ...docsFiles,
    ...files.filter((rel) => rel.startsWith(".agents/skills/") && rel.toLowerCase().endsWith(".md"))
  ]);
  const outgoingFileLinks = new Map;
  const outgoingDirLinks = new Map;
  for (const mdRel of [...linkCheckedFiles].sort()) {
    const text = yield* readCached(mdRel);
    if (text === undefined)
      continue;
    const targets = extractMarkdownLinks2(text);
    const linkedFiles = new Set;
    const linkedDirs = new Set;
    const reported = new Set;
    for (const target of targets) {
      const resolved = resolveLinkRelPath2(repoDir, mdRel, target);
      if (!resolved.insideRepo) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding("docs-broken-link", "error", `Link \`${target}\` in ${mdRel} resolves outside the repository.`, mdRel);
        }
        continue;
      }
      const targetRel = resolved.relPosix;
      if (targetRel.length === 0)
        continue;
      const existsAsFile = fileSet.has(targetRel);
      const existsAsDir = dirs.has(targetRel);
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path6.join(repoDir, targetRel)));
      if (!existsOnDisk) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding("docs-broken-link", "error", `Broken link \`${target}\` in ${mdRel} (resolved to ${targetRel}, which does not exist).`, mdRel);
        }
        continue;
      }
      if (existsAsFile) {
        linkedFiles.add(targetRel);
      } else if (existsAsDir) {
        linkedDirs.add(targetRel);
      }
    }
    outgoingFileLinks.set(mdRel, linkedFiles);
    outgoingDirLinks.set(mdRel, linkedDirs);
  }
  const reachableFiles = new Set;
  const reachableDirs = new Set;
  const queue = [
    ...agentsFiles,
    ...fileSet.has("README.md") ? ["README.md"] : [],
    ...skillMdFiles
  ];
  for (const seed of queue) {
    reachableFiles.add(seed);
  }
  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined)
      break;
    const nextFiles = outgoingFileLinks.get(current);
    if (nextFiles !== undefined) {
      for (const f of nextFiles) {
        if (!reachableFiles.has(f)) {
          reachableFiles.add(f);
          queue.push(f);
        }
      }
    }
    const nextDirs = outgoingDirLinks.get(current);
    if (nextDirs !== undefined) {
      for (const dirRel of nextDirs) {
        reachableDirs.add(dirRel);
        const dirReadme = `${dirRel}/README.md`;
        if (fileSet.has(dirReadme) && !reachableFiles.has(dirReadme)) {
          reachableFiles.add(dirReadme);
          queue.push(dirReadme);
        }
      }
    }
  }
  const isUnderReachableDir = (docRel) => {
    for (const dirRel of reachableDirs) {
      if (docRel.startsWith(`${dirRel}/`)) {
        return true;
      }
    }
    return false;
  };
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length > 1 && topSegment !== undefined && allowedSubdirs.has(topSegment) && !WIP_FILENAME_RE2.test(docRel)) {
      const reachable = reachableFiles.has(docRel) || isUnderReachableDir(docRel);
      if (!reachable) {
        pushFinding("docs-orphan-file", "warn", `${docRel} is not linked from AGENTS.md, README.md, or any reachable index. Link it where agents need it or delete it.`, docRel);
      }
    }
  }
  if (requireReferenceMetadata) {
    const referenceFiles = docsFiles.filter((rel) => rel.startsWith("docs/reference/"));
    const dirHasProvenance = new Map;
    const checkDirProvenance = Effect5.fn("checkDirProvenance")(function* (dirRel) {
      const cached = dirHasProvenance.get(dirRel);
      if (cached !== undefined)
        return cached;
      const readmeRel = `${dirRel}/README.md`;
      if (!fileSet.has(readmeRel)) {
        dirHasProvenance.set(dirRel, false);
        return false;
      }
      const text = yield* readCached(readmeRel);
      const ok = text !== undefined && hasReferenceProvenance2(text);
      dirHasProvenance.set(dirRel, ok);
      return ok;
    });
    for (const refRel of referenceFiles) {
      if (path6.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance2(text))
        continue;
      let inherited = false;
      let cursor = path6.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path6.dirname(cursor);
      }
      if (!inherited) {
        pushFinding("docs-reference-missing-metadata", "warn", `${refRel} lacks provenance frontmatter (\`source\` and \`captured_at\`), and no ancestor README.md under docs/reference/ declares it.`, refRel);
      }
    }
  }
  const temporaryPaths = config.temporaryPaths ?? [];
  const lastingFiles = files.filter((rel) => rel.toLowerCase().endsWith(".md") && !isIgnoredRelPath2(rel, temporaryPaths));
  const lastingTexts = [];
  for (const file of lastingFiles) {
    const text = yield* readCached(file);
    if (text !== undefined) {
      lastingTexts.push({ file, text: stripCodeFences2(text) });
    }
  }
  const allowedCopyPaths = config.allowedCopyPaths ?? [];
  for (const pair of findRepeatedSentences(lastingTexts.filter(({ file }) => !isIgnoredRelPath2(file, allowedCopyPaths)))) {
    const { first, second, sentence, count } = pair;
    const excerpt = sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
    pushFinding("docs-repeated-sentence", "error", `${first.file}:${String(first.line)} and ${second.file}:${String(second.line)} share ${count === 1 ? "a long sentence" : `${String(count)} long sentences, the first being`} "${excerpt}". Keep the text in one of the files and link to it from the other. If the copy is intended, list its path under allowedCopyPaths in ${DOCS_CONFIG_FILENAME2}.`, second.file);
  }
  for (const { file, text } of lastingTexts) {
    if (temporaryPaths.length === 0)
      break;
    const targets = new Map;
    for (const target of extractCodePaths2(text)) {
      if (/^[^/~$]+\/[a-z]+$/iu.test(target))
        continue;
      targets.set(target, target);
    }
    for (const target of extractMarkdownLinks2(text)) {
      const fromElsewhere = HOME_OR_ROOT_RE2.test(target);
      targets.set(target, fromElsewhere ? target : resolveLinkRelPath2(repoDir, file, target).relPosix);
    }
    for (const [target, resolved] of targets) {
      const folder = temporaryPaths.find((candidate) => isBelowTemporaryFolder2(resolved, candidate));
      if (folder === undefined)
        continue;
      const line = text.slice(0, text.indexOf(target)).split(`
`).length;
      pushFinding("docs-temporary-target", "error", `${file}:${String(line)} points to \`${target}\`, which goes away with the temporary folder ${folder}. Move what the reader needs into a file that lasts and link to that, or remove the pointer.`, file);
    }
  }
  return findings;
});
var inspectDocsRepositories2 = Effect5.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName3(repoDir);
    const findings = yield* inspectRepoDocs2(repoDir, options);
    let errorCount = 0;
    let warnCount = 0;
    for (const finding of findings) {
      if (finding.severity === "error") {
        errorCount += 1;
      } else {
        warnCount += 1;
      }
    }
    repos.push({
      path: repoDir,
      name,
      findings,
      errorCount,
      warnCount
    });
  }
  let totalErrors = 0;
  let totalWarnings = 0;
  for (const repo of repos) {
    totalErrors += repo.errorCount;
    totalWarnings += repo.warnCount;
  }
  const strict = options?.strict === true;
  const exitCode = totalErrors > 0 || strict && totalWarnings > 0 ? 1 : 0;
  return {
    repos,
    crossRepoFindings: [],
    totalErrors,
    totalWarnings,
    exitCode
  };
});

// src/github.ts
import { spawn as spawn2 } from "node:child_process";
import { Context as Context2, Effect as Effect6, Layer as Layer2, Predicate as Predicate4, Result as Result7, Schema as Schema8 } from "effect";
class DoctorGitHubError extends Schema8.TaggedError()("DoctorGitHubError", {
  repo: Schema8.String,
  message: Schema8.String
}) {
}

class DoctorGitHub extends Context2.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer2.succeed(DoctorGitHub, DoctorGitHub.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh(target)
  }));
}
var HTTPS_REPO_RE = /^(?:git\+)?https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u;
var SSH_REPO_RE = /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u;
function parseGitHubRepositoryUrl(rawUrl) {
  const trimmed = rawUrl.trim();
  const httpsMatch = HTTPS_REPO_RE.exec(trimmed);
  if (httpsMatch !== null) {
    const host = httpsMatch[1];
    const owner = httpsMatch[2];
    const repo = httpsMatch[3];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  const sshMatch = SSH_REPO_RE.exec(trimmed);
  if (sshMatch !== null) {
    const host = sshMatch[1];
    const owner = sshMatch[2];
    const repo = sshMatch[3];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  return;
}
function isRecord4(value) {
  return Predicate4.isObject(value) && !Array.isArray(value);
}
var runGhApi = Effect6.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect6.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn2("gh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal
      });
      const outChunks = [];
      const errChunks = [];
      proc.stdout.on("data", (chunk) => outChunks.push(chunk));
      proc.stderr.on("data", (chunk) => errChunks.push(chunk));
      proc.once("error", reject);
      proc.once("close", (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8")
        });
      });
      return promise;
    },
    catch: (error) => new DoctorGitHubError({
      repo: endpoint,
      message: error instanceof Error ? error.message : String(error)
    })
  });
});
function parseJsonObject(text) {
  const parsed = parseJsonc(text);
  if (Result7.isFailure(parsed) || !isRecord4(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray(text) {
  const parsed = parseJsonc(text);
  if (Result7.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh = Effect6.fn("inspectGitHubViaGh")(function* (target) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError({
      repo: repoSlug,
      message: repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`
    });
  }
  const repoObj = parseJsonObject(repoRes.stdout);
  const defaultBranch = repoObj !== undefined && Predicate4.isString(repoObj.default_branch) ? repoObj.default_branch : "main";
  let hasProtectionOrRuleset = false;
  let requiresPullRequest = false;
  const requiredChecks = new Set;
  let note;
  const protRes = yield* runGhApi(target.host, `repos/${repoSlug}/branches/${defaultBranch}/protection`);
  if (protRes.exitCode === 0) {
    const protObj = parseJsonObject(protRes.stdout);
    if (protObj !== undefined) {
      hasProtectionOrRuleset = true;
      if (isRecord4(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord4(protObj.required_status_checks)) {
        const contexts = protObj.required_status_checks.contexts;
        if (Array.isArray(contexts)) {
          for (const ctx of contexts) {
            if (Predicate4.isString(ctx))
              requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord4(entry) && Predicate4.isString(entry.context)) {
              requiredChecks.add(entry.context);
            }
          }
        }
      }
    }
  }
  const rulesetsRes = yield* runGhApi(target.host, `repos/${repoSlug}/rulesets`);
  if (rulesetsRes.exitCode === 0) {
    const summaries = parseJsonArray(rulesetsRes.stdout) ?? [];
    for (const summary of summaries) {
      if (!isRecord4(summary))
        continue;
      if (summary.enforcement !== "active")
        continue;
      if (summary.target !== "branch")
        continue;
      const id = summary.id;
      if (!Predicate4.isNumber(id))
        continue;
      const detailRes = yield* runGhApi(target.host, `repos/${repoSlug}/rulesets/${String(id)}`);
      if (detailRes.exitCode !== 0)
        continue;
      const detail = parseJsonObject(detailRes.stdout);
      if (detail === undefined)
        continue;
      hasProtectionOrRuleset = true;
      const rules = Array.isArray(detail.rules) ? detail.rules : [];
      for (const rule of rules) {
        if (!isRecord4(rule))
          continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (rule.type === "required_status_checks" && isRecord4(rule.parameters)) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord4(entry) && Predicate4.isString(entry.context)) {
                requiredChecks.add(entry.context);
              }
            }
          }
        }
      }
    }
  } else if (rulesetsRes.stderr.includes("403")) {
    note = "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository).";
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset,
    requiresPullRequest,
    requiredStatusChecks: [...requiredChecks],
    note
  };
});
var TS_JOB_NAME_RE = /\b(typescript|effect|verify|check|lint)\b/iu;
function findMissingTypeScriptStatusChecks(state, workflowJobNames) {
  if (state.requiredStatusChecks.length === 0 || workflowJobNames.length === 0) {
    return [];
  }
  const requiredLower = new Set(state.requiredStatusChecks.map((name) => name.toLowerCase()));
  const missing = [];
  for (const jobName of workflowJobNames) {
    if (TS_JOB_NAME_RE.test(jobName) && !requiredLower.has(jobName.toLowerCase())) {
      missing.push(jobName);
    }
  }
  return missing;
}

// src/toml.ts
import { Result as Result8, Schema as Schema9 } from "effect";
import * as Toml from "effect/encoding/Toml";
var runsWithBun = Schema9.is(Schema9.Struct({ bun: Schema9.Literal(true) }));
var hasMinimumReleaseAge = Schema9.is(Schema9.Struct({
  minimumReleaseAge: Schema9.Finite.check(Schema9.isGreaterThanOrEqualTo(86400))
}));
var hasPrintWidth = Schema9.is(Schema9.Struct({ printWidth: Schema9.Literal(80) }));
var hasInstallLinker = Schema9.is(Schema9.Struct({ linker: Schema9.String }));
var TOML_LOCATION_RE = /\bat line (\d+), column (\d+)\b/u;
function extractBunfigLinker(input) {
  const parsed = Toml.parse(input);
  if (Result8.isFailure(parsed))
    return;
  const install = parsed.success["install"];
  return hasInstallLinker(install) ? install.linker : undefined;
}
function inspectBunfig(input) {
  const findings = [];
  const report = (code, message) => {
    findings.push({ code, severity: "error", message, file: "bunfig.toml" });
  };
  const parsed = Toml.parse(input);
  if (Result8.isFailure(parsed)) {
    const match = TOML_LOCATION_RE.exec(parsed.failure.message);
    const location = match?.[1] !== undefined && match[2] !== undefined ? ` at line ${match[1]}, column ${match[2]}` : "";
    report("bunfig-invalid", `Invalid TOML${location}.`);
    return findings;
  }
  const { run, install, fmt } = parsed.success;
  if (!runsWithBun(run)) {
    report("bunfig-run-bun", "bunfig.toml must set `bun = true` under `[run]`.");
  }
  if (!hasMinimumReleaseAge(install)) {
    report("bunfig-minimum-release-age", "bunfig.toml must set `minimumReleaseAge = 86400` (or higher) under `[install]`.");
  }
  if (!hasPrintWidth(fmt)) {
    report("bunfig-fmt-print-width", "bunfig.toml must set `printWidth = 80` under `[fmt]` for consistent `bun fmt` output.");
  }
  return findings;
}

// src/doctor.ts
var INDEPENDENT_EFFECT_PACKAGES = new Set([
  "@effect/tsgo",
  "@effect/language-service",
  "@effect/ui",
  "@effect/ui-kit",
  "@effect/build-utils",
  "@effect/docgen"
]);
var RETIRED_EFFECT_UI_PACKAGES = new Set([
  "@effect/ui",
  "@effect/ui-kit"
]);
var KNOWN_TSGO_TSGOLINT_COMPAT = {
  "0.73.7": ["7.0.2006", "7.0.2008"],
  "0.74.0": ["7.0.2009"],
  "0.74.1": ["7.0.2006", "7.0.2009"],
  "0.74.3": ["7.0.2006", "7.0.2009"],
  "0.77.1": ["7.0.2009"],
  "0.79.0": ["7.1.2000"]
};
var EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
var EXACT_BUN_PM_RE = /^bun@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
var DOCKERFILE_ARG_RE = /^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(.+?)\s*$/u;
var DOCKERFILE_FROM_BUN_RE = /^\s*FROM\s+(?:--\S+\s+)*(?:docker\.io\/)?oven\/bun:([^\s@]+)/iu;
var BUN_IMAGE_TAG_SEMVER_RE = /^(\d+\.\d+\.\d+)(?:-(?:slim|debian|alpine|distroless))?$/u;
var RETIRED_EFFECT_UI_TARBALL_RE = /pkg\.pr\.new\/Effect-TS\/ui\b/u;
var RETIRED_EFFECT_UI_AGENTS_MD_RE = /node_modules\/@effect\/ui(?:-kit)?\/AGENTS\.md\b/u;
var JS_LANGUAGE_BOUNDARY_GLOB_RE = /^(?:\*\*\/)?(?:\*\.)?(?:m?js|cjs|jsx)$|^\*\*\/\*\.(?:m?js|cjs|jsx)$|^\*\.(?:m?js|cjs|jsx)$/u;
function isRecord5(value) {
  return Predicate5.isObject(value) && !Array.isArray(value);
}
function getStringMap(value) {
  const result = {};
  if (!isRecord5(value))
    return result;
  for (const [key, entry] of Object.entries(value)) {
    if (Predicate5.isString(entry)) {
      result[key] = entry;
    }
  }
  return result;
}
function getStringArray(value) {
  if (!Array.isArray(value))
    return [];
  const items = [];
  for (const entry of value) {
    if (Predicate5.isString(entry)) {
      items.push(entry);
    }
  }
  return items;
}
function isExactSemver(spec) {
  return EXACT_SEMVER_RE.test(spec.trim());
}
function parseExactBunPackageManager(spec) {
  if (spec === undefined)
    return;
  const match = EXACT_BUN_PM_RE.exec(spec.trim());
  return match?.[1];
}
function extractDockerfileBunVersions(dockerfileText) {
  const args = new Map;
  const refs = [];
  for (const rawLine of dockerfileText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#"))
      continue;
    const argMatch = DOCKERFILE_ARG_RE.exec(trimmed);
    if (argMatch?.[1] !== undefined && argMatch[2] !== undefined) {
      args.set(argMatch[1], argMatch[2].replace(/^["']|["']$/gu, ""));
      continue;
    }
    const fromMatch = DOCKERFILE_FROM_BUN_RE.exec(trimmed);
    if (fromMatch?.[1] === undefined)
      continue;
    const resolved = fromMatch[1].replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/gu, (full, name) => args.get(name) ?? full);
    if (resolved.includes("$"))
      continue;
    const semverMatch = BUN_IMAGE_TAG_SEMVER_RE.exec(resolved);
    refs.push({
      raw: resolved,
      version: semverMatch?.[1]
    });
  }
  return refs;
}
function hasCombinedTypeCheck(text) {
  const unfolded = text.replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (/\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:--tsrs-lint(?:=[^\s]+)?\s+)?oxlint\b/u.test(segment) && /(?:^|\s)--type-aware(?:\s|$)/u.test(segment) && /(?:^|\s)--type-check(?:\s|$)/u.test(segment)) {
      return true;
    }
  }
  return false;
}
function hasEffectTsgoCommand(text, subcommand) {
  if (subcommand === "tsc") {
    return /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:tsc|tsrs)(?:@[^\s]+)?\b/u.test(text);
  }
  if (subcommand === "oxlint") {
    return /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:--tsrs-lint(?:=[^\s]+)?\s+)?oxlint\b/u.test(text);
  }
  return new RegExp(`\\b(?:effect-tsgo|effect-config\\s+tsgo)\\s+${subcommand}\\b`, "u").test(text);
}
function isCoReleasedEffectPackage(pkgName) {
  if (pkgName === "effect")
    return true;
  if (!pkgName.startsWith("@effect/"))
    return false;
  return !INDEPENDENT_EFFECT_PACKAGES.has(pkgName);
}
function isRuleDisabled(value) {
  if (value === "off" || value === 0)
    return true;
  if (Array.isArray(value) && value.length > 0) {
    const first = value[0];
    return first === "off" || first === 0;
  }
  return false;
}
var JS_ONLY_EXTENSIONS = new Set(["js", "jsx", "mjs", "cjs"]);
function isJsBoundaryGlob(glob) {
  const normalized = glob.trim();
  if (!normalized.includes("*")) {
    return false;
  }
  if (JS_LANGUAGE_BOUNDARY_GLOB_RE.test(normalized)) {
    return true;
  }
  if (/\.(?:m?js|cjs|jsx)$/u.test(normalized)) {
    return true;
  }
  const braceMatch = /\.\{([A-Za-z0-9,\s]+)\}$/u.exec(normalized);
  if (braceMatch !== null) {
    const rawList = braceMatch[1];
    if (rawList !== undefined) {
      const exts = rawList.split(",").map((ext) => ext.trim()).filter((ext) => ext.length > 0);
      return exts.length > 0 && exts.every((ext) => JS_ONLY_EXTENSIONS.has(ext));
    }
  }
  return false;
}
function extractTsgoSupportedTsgolintVersions(bundleText) {
  const marker = "var components = {";
  const start = bundleText.indexOf(marker);
  if (start < 0)
    return;
  const slice = bundleText.slice(start, start + 12000);
  const sectionMatch = /"oxlint-tsgolint"\s*:\s*\{([\s\S]*?)\n\t\}/u.exec(slice);
  if (sectionMatch === null)
    return;
  const body = sectionMatch[1];
  if (body === undefined)
    return;
  const versions = [];
  for (const match of body.matchAll(/"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"\s*:\s*\{/gu)) {
    const ver = match[1];
    if (ver !== undefined) {
      versions.push(ver);
    }
  }
  return versions.length > 0 ? versions : undefined;
}
var readJsoncFile = Effect7.fn("readJsoncFile")(function* (filePath) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result9.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`
    });
  }
  return parsed.success;
});
var readPackageJson = Effect7.fn("readPackageJson")(function* (filePath) {
  const raw = yield* readJsoncFile(filePath);
  if (!isRecord5(raw)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: "package.json root must be a JSON object"
    });
  }
  let workspaces = [];
  if (Array.isArray(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces);
  } else if (isRecord5(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces.packages);
  }
  let repositoryUrl;
  if (Predicate5.isString(raw.repository)) {
    repositoryUrl = raw.repository;
  } else if (isRecord5(raw.repository) && Predicate5.isString(raw.repository.url)) {
    repositoryUrl = raw.repository.url;
  }
  const info = {
    filePath,
    name: Predicate5.isString(raw.name) ? raw.name : path7.basename(path7.dirname(filePath)),
    packageManager: Predicate5.isString(raw.packageManager) ? raw.packageManager : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces
  };
  return info;
});
var collectWorkspacePackageJsons = Effect7.fn("collectWorkspacePackageJsons")(function* (repoDir, workspaces) {
  const fsSvc = yield* DoctorFileSystem;
  const results = [];
  for (const pattern of workspaces) {
    if (pattern.endsWith("/*")) {
      const parentDir = path7.join(repoDir, pattern.slice(0, -2));
      const emptyEntries = [];
      const entries = yield* fsSvc.listDir(parentDir).pipe(Effect7.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        const pkgPath = path7.join(parentDir, entry, "package.json");
        if (yield* fsSvc.exists(pkgPath)) {
          const parsed = yield* readPackageJson(pkgPath).pipe(Effect7.orElseSucceed(() => {
            return;
          }));
          if (parsed !== undefined) {
            results.push(parsed);
          }
        }
      }
    } else if (!pattern.includes("*")) {
      const pkgPath = path7.join(repoDir, pattern, "package.json");
      if (yield* fsSvc.exists(pkgPath)) {
        const parsed = yield* readPackageJson(pkgPath).pipe(Effect7.orElseSucceed(() => {
          return;
        }));
        if (parsed !== undefined) {
          results.push(parsed);
        }
      }
    }
  }
  return results;
});
var resolveTsconfigExtendsPath = Effect7.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect7.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [basePath, `${basePath}.json`, path7.join(basePath, "tsconfig.json")];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  if (specifier.startsWith(".") || path7.isAbsolute(specifier)) {
    return yield* tryCandidates(path7.resolve(fromDir, specifier));
  }
  let searchDir = fromDir;
  for (let depth = 0;depth < 8; depth += 1) {
    const direct = path7.join(searchDir, "node_modules", specifier);
    const resolvedDirect = yield* tryCandidates(direct);
    if (resolvedDirect !== undefined) {
      return resolvedDirect;
    }
    const parts = specifier.split("/");
    const pkgName = specifier.startsWith("@") && parts.length >= 2 ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : parts[0] ?? "";
    const subpath = specifier.startsWith("@") ? `./${parts.slice(2).join("/")}` : `./${parts.slice(1).join("/")}`;
    const pkgJsonPath = path7.join(searchDir, "node_modules", pkgName, "package.json");
    if (pkgName.length > 0 && (yield* fsSvc.exists(pkgJsonPath))) {
      const pkgRaw = yield* readJsoncFile(pkgJsonPath).pipe(Effect7.orElseSucceed(() => {
        return;
      }));
      if (isRecord5(pkgRaw) && isRecord5(pkgRaw.exports)) {
        const mapped = pkgRaw.exports[subpath];
        if (Predicate5.isString(mapped)) {
          const resolvedExport = yield* tryCandidates(path7.resolve(path7.dirname(pkgJsonPath), mapped));
          if (resolvedExport !== undefined) {
            return resolvedExport;
          }
        }
      }
    }
    const parent = path7.dirname(searchDir);
    if (parent === searchDir)
      break;
    searchDir = parent;
  }
  return;
});
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect7.gen(function* () {
  const normalizedPath = path7.resolve(tsconfigPath);
  if (visited.has(normalizedPath)) {
    return { compilerOptions: {}, unresolvedExtends: [] };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(normalizedPath);
  const raw = yield* readJsoncFile(normalizedPath);
  if (!isRecord5(raw)) {
    return yield* new DoctorFsError({
      path: normalizedPath,
      message: "tsconfig.json root must be a JSON object"
    });
  }
  const mergedOptions = {};
  const unresolvedExtends = [];
  const extList = Predicate5.isString(raw.extends) ? [raw.extends] : getStringArray(raw.extends);
  for (const ext of extList) {
    const resolvedExt = yield* resolveTsconfigExtendsPath(path7.dirname(normalizedPath), ext);
    if (resolvedExt === undefined) {
      unresolvedExtends.push(ext);
      continue;
    }
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect7.orElseSucceed(() => ({
      compilerOptions: {},
      unresolvedExtends: [ext]
    })));
    Object.assign(mergedOptions, parentConfig.compilerOptions);
    for (const missing of parentConfig.unresolvedExtends) {
      unresolvedExtends.push(missing);
    }
  }
  if (isRecord5(raw.compilerOptions)) {
    Object.assign(mergedOptions, raw.compilerOptions);
  }
  return {
    compilerOptions: mergedOptions,
    unresolvedExtends
  };
});
function findEffectLanguageServicePlugin(compilerOptions) {
  const plugins = compilerOptions.plugins;
  if (!Array.isArray(plugins))
    return;
  for (const entry of plugins) {
    if (isRecord5(entry) && entry.name === "@effect/language-service") {
      return entry;
    }
  }
  return;
}
function gitignoreHasPattern(content, kind) {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("!")) {
      continue;
    }
    if (kind === "env") {
      if (line === ".env" || line === ".env*" || line === ".env.*" || line === ".env.local" || line === "**/.env" || line === "**/.env*" || line === "**/.env.*") {
        return true;
      }
    } else if (line === ".alchemy" || line === ".alchemy/" || line === "**/.alchemy" || line === "**/.alchemy/") {
      return true;
    }
  }
  return false;
}
var findSupportedTsgolintVersions = Effect7.fn("findSupportedTsgolintVersions")(function* (repoDir, declaredTsgoVersion) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0;depth < 6; depth += 1) {
    const pkgPath = path7.join(searchDir, "node_modules", "@effect", "tsgo", "package.json");
    const bundlePath = path7.join(searchDir, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
    if ((yield* fsSvc.exists(pkgPath)) && (yield* fsSvc.exists(bundlePath))) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(Effect7.orElseSucceed(() => {
        return;
      }));
      if (isRecord5(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const bundleText = yield* fsSvc.readText(bundlePath).pipe(Effect7.orElseSucceed(() => ""));
        const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    const parent = path7.dirname(searchDir);
    if (parent === searchDir)
      break;
    searchDir = parent;
  }
  return KNOWN_TSGO_TSGOLINT_COMPAT[declaredTsgoVersion];
});
var UNTYPED_JS_TEST_RE = /\.(?:test|spec)\.(?:m?js|cjs)$/u;
var PRODUCTION_BUN_INSTALL_RE = /\bbun\s+(?:install|i)\b[^\n;&|]*--production\b/u;
var VITE_PACKAGES = new Set(["vite", "@tailwindcss/vite"]);
var WEB_UI_FRAMEWORK_PACKAGES = new Set([
  "@effect/ui-devtools",
  "astro",
  "react",
  "react-dom",
  "vue",
  "svelte",
  "solid-js",
  "preact",
  "lit",
  "@builder.io/qwik"
]);
var VITE_CONFIG_FILENAMES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs"
];
var WEB_INDEX_HTML_CANDIDATES = [
  "index.html",
  "ui/index.html",
  "public/index.html"
];
var SOURCE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/u;
var TEST_OR_DTS_FILE_RE = /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)|\.d\.[cm]?ts)$/u;
var ALLOWED_VITE_ENTRY_BASENAME_RE = /^(?:entry\.server|vite-entry|entry\.vite|vite\.config)\.(?:[cm]?[jt]sx?)$/u;
var VITE_BOUNDARY_EXACT_SPECIFIERS = new Set([
  "vite",
  "@tailwindcss/vite",
  "effect/ui/html/HtmlServerVite",
  "effect/ui/html/MarkdownVite",
  "@effect/ui/html/HtmlServerVite",
  "@effect/ui/html/MarkdownVite",
  "@effect/ui-devtools/DevToolsVite",
  "@effect/ui-devtools/node",
  "@effect/ui-devtools/node/DevToolsVite"
]);
function isEffectUiSpecifier(specifier) {
  return specifier === "effect/ui" || specifier.startsWith("effect/ui/") || specifier === "virtual:effect/ui/document";
}
function isEffectUiDevtoolsSpecifier(specifier) {
  return specifier === "@effect/ui-devtools" || specifier.startsWith("@effect/ui-devtools/");
}
function isViteBoundarySpecifier(specifier) {
  return VITE_BOUNDARY_EXACT_SPECIFIERS.has(specifier) || specifier.startsWith("vite/") || specifier.startsWith("virtual:") || specifier.startsWith("@tailwindcss/vite/");
}
function tokenizeForImports(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === undefined)
      break;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === `
`) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== `
`) {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < len && !(source[i] === "*" && source[i + 1] === "/")) {
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i += 1;
      let value = "";
      let hasInterpolation = false;
      while (i < len) {
        const c = source[i];
        if (c === undefined)
          break;
        if (c === "\\") {
          const next = source[i + 1];
          if (next !== undefined) {
            value += next;
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        if (quote === "`" && c === "$" && source[i + 1] === "{") {
          hasInterpolation = true;
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            const inner = source[i];
            if (inner === "{")
              depth += 1;
            else if (inner === "}")
              depth -= 1;
            i += 1;
          }
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        value += c;
        i += 1;
      }
      if (!hasInterpolation) {
        tokens.push({ kind: "string", value });
      } else {
        tokens.push({ kind: "punct", value: "`" });
      }
      continue;
    }
    if (/[A-Za-z_$]/u.test(ch)) {
      let end = i + 1;
      while (end < len) {
        const next = source[end];
        if (next === undefined || !/[A-Za-z0-9_$]/u.test(next))
          break;
        end += 1;
      }
      tokens.push({ kind: "ident", value: source.slice(i, end) });
      i = end;
      continue;
    }
    tokens.push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}
function extractImportedSpecifiers(source) {
  const tokens = tokenizeForImports(source);
  const specifiers = [];
  const seen = new Set;
  const add = (value) => {
    if (!seen.has(value)) {
      seen.add(value);
      specifiers.push(value);
    }
  };
  for (let i = 0;i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined || tok.kind !== "ident")
      continue;
    const prev = tokens[i - 1];
    if (prev !== undefined && prev.kind === "punct" && prev.value === ".") {
      continue;
    }
    const next = tokens[i + 1];
    if (next === undefined)
      continue;
    if (tok.value === "from" && next.kind === "string") {
      add(next.value);
      continue;
    }
    if (tok.value === "import") {
      if (next.kind === "string") {
        add(next.value);
        continue;
      }
      const arg = tokens[i + 2];
      const afterArg = tokens[i + 3];
      if (next.kind === "punct" && next.value === "(" && arg !== undefined && arg.kind === "string" && afterArg !== undefined && afterArg.kind === "punct" && (afterArg.value === ")" || afterArg.value === ",")) {
        add(arg.value);
      }
    }
  }
  return specifiers;
}
var findSourceFilesForViteBoundary = Effect7.fn("findSourceFilesForViteBoundary")(function* (pkgDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect7.gen(function* () {
    if (depth > 6)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect7.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith("dist-") || entry === "out" || entry === "build" || entry === "tests" || entry === "test" || entry === "__tests__" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path7.join(currentDir, entry);
      if (SOURCE_FILE_EXT_RE.test(entry)) {
        if (!TEST_OR_DTS_FILE_RE.test(entry)) {
          found.push(fullPath);
        }
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const sourceRoot of ["src", "server", "ui"]) {
    yield* walk(path7.join(pkgDir, sourceRoot), 0);
  }
  return found.sort();
});
function findProductionBunInstallsWithoutIgnoreScripts(text) {
  const unfolded = text.replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (PRODUCTION_BUN_INSTALL_RE.test(segment) && !/--ignore-scripts\b/u.test(segment)) {
      return true;
    }
  }
  return false;
}
var findDockerfiles = Effect7.fn("findDockerfiles")(function* (rootDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect7.gen(function* () {
    if (depth > 3)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect7.orElseSucceed(() => emptyEntries));
    if (depth > 0 && entries.includes(".git"))
      return;
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry === "out" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path7.join(currentDir, entry);
      if (entry === "Dockerfile" || entry.startsWith("Dockerfile.")) {
        found.push(fullPath);
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  yield* walk(rootDir, 0);
  return found.sort();
});
var findUntypedJsTests = Effect7.fn("findUntypedJsTests")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect7.gen(function* () {
    if (depth > 4)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect7.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry.startsWith("."))
        continue;
      const fullPath = path7.join(currentDir, entry);
      if (UNTYPED_JS_TEST_RE.test(entry)) {
        found.push(path7.relative(repoDir, fullPath));
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const testRoot of ["tests", "test"]) {
    yield* walk(path7.join(repoDir, testRoot), 0);
  }
  return found.sort();
});
function expandScriptCommands(text, scripts) {
  const seen = new Set;
  const queue = [text];
  const parts = [text];
  const scriptCallRe = /\b(?:bun|npm|pnpm)\s+run\s+([A-Za-z0-9:_-]+)/gu;
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined)
      break;
    for (const match of current.matchAll(scriptCallRe)) {
      const name = match[1];
      if (name === undefined || seen.has(name))
        continue;
      seen.add(name);
      const body = scripts[name];
      if (body !== undefined) {
        parts.push(body);
        queue.push(body);
      }
    }
  }
  return parts.join(`
`);
}
function extractWorkflowJobNames(yamlText) {
  const names = [];
  const lines = yamlText.split(/\r?\n/u);
  let inJobs = false;
  let currentJobId;
  let currentJobNamed = false;
  for (const line of lines) {
    if (/^jobs:\s*$/u.test(line)) {
      inJobs = true;
      continue;
    }
    if (inJobs && /^[A-Za-z0-9_-]+:/u.test(line)) {
      if (currentJobId !== undefined && !currentJobNamed) {
        names.push(currentJobId);
      }
      inJobs = false;
      currentJobId = undefined;
      currentJobNamed = false;
      continue;
    }
    if (!inJobs)
      continue;
    const jobMatch = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (jobMatch !== null) {
      if (currentJobId !== undefined && !currentJobNamed) {
        names.push(currentJobId);
      }
      currentJobId = jobMatch[1];
      currentJobNamed = false;
      continue;
    }
    if (currentJobId !== undefined && !currentJobNamed) {
      const nameMatch = /^ {4}name:\s*["']?([^"'#]+?)["']?\s*$/u.exec(line);
      if (nameMatch !== null && nameMatch[1] !== undefined) {
        names.push(nameMatch[1].trim());
        currentJobNamed = true;
      }
    }
  }
  if (currentJobId !== undefined && !currentJobNamed) {
    names.push(currentJobId);
  }
  return names;
}
var GIT_ORIGIN_URL_RE = /\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(\S+)\s*$/mu;
var readGitOriginUrl = Effect7.fn("readGitOriginUrl")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const candidates = [
    path7.join(repoDir, ".git", "config"),
    path7.join(path7.dirname(repoDir), ".git", "config")
  ];
  for (const candidate of candidates) {
    if (yield* fsSvc.exists(candidate)) {
      const text = yield* fsSvc.readText(candidate).pipe(Effect7.orElseSucceed(() => ""));
      const match = GIT_ORIGIN_URL_RE.exec(text);
      if (match !== null && match[1] !== undefined) {
        return match[1];
      }
    }
  }
  return;
});
var inspectRepository = Effect7.fn("inspectRepository")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const pkgPath = path7.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding("package-json-missing", "error", `No package.json found in ${repoDir}`, "package.json");
    return {
      path: repoDir,
      name: path7.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkgResult = yield* readPackageJson(pkgPath).pipe(Effect7.map((value) => Result9.succeed(value)), Effect7.catchTag("DoctorFsError", (error) => Effect7.succeed(Result9.fail(error.message))));
  if (Result9.isFailure(rootPkgResult)) {
    pushFinding("package-json-invalid", "error", rootPkgResult.failure, "package.json");
    return {
      path: repoDir,
      name: path7.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkg = rootPkgResult.success;
  const workspacePkgs = yield* collectWorkspacePackageJsons(repoDir, rootPkg.workspaces);
  const allPkgs = [rootPkg, ...workspacePkgs];
  const effectVersions = new Map;
  const allDepsFlat = {};
  for (const pkg of allPkgs) {
    const relFile = path7.relative(repoDir, pkg.filePath) || "package.json";
    const combined = [
      ...Object.entries(pkg.dependencies),
      ...Object.entries(pkg.devDependencies)
    ];
    for (const [depName, spec] of combined) {
      allDepsFlat[depName] ??= spec;
      if (RETIRED_EFFECT_UI_PACKAGES.has(depName)) {
        const replacement = depName === "@effect/ui-kit" ? "effect/ui/kit" : "effect/ui";
        pushFinding("effect-ui-retired-package", "error", `${depName} is a retired standalone package (merged into effect@4.2.0). Remove ${depName} and import from \`${replacement}\` instead.`, relFile);
        continue;
      }
      if (RETIRED_EFFECT_UI_TARBALL_RE.test(spec)) {
        pushFinding("effect-ui-retired-tarball", "error", `${depName} uses archived pkg.pr.new tarball "${spec}". Effect-TS/ui was merged into effect@4.2.0; pin ${depName} to an exact npm version matching \`effect\`.`, relFile);
        continue;
      }
      if (isCoReleasedEffectPackage(depName)) {
        if (!isExactSemver(spec)) {
          pushFinding("effect-pin-range", "error", `${depName} is pinned to "${spec}"; pin effect and co-released @effect/* packages to an exact version.`, relFile);
        } else {
          const list = effectVersions.get(spec) ?? [];
          list.push({ pkg: depName, file: relFile });
          effectVersions.set(spec, list);
        }
      }
    }
  }
  let detectedEffectVersion;
  if (effectVersions.size === 1) {
    detectedEffectVersion = effectVersions.keys().next().value;
  } else if (effectVersions.size > 1) {
    const summary = [...effectVersions.entries()].map(([ver, items]) => `${ver} (${items.map((item) => item.pkg).join(", ")})`).join("; ");
    pushFinding("effect-version-parity", "error", `Co-released Effect packages disagree on version: ${summary}. Pin them to one exact version.`, "package.json");
  }
  const lintToolchainPackages = [
    "@effect/tsgo",
    "oxlint",
    "oxlint-tsgolint",
    "@oxlint/plugins"
  ];
  for (const toolPkg of lintToolchainPackages) {
    const spec = allDepsFlat[toolPkg];
    if (spec !== undefined && !isExactSemver(spec)) {
      pushFinding("lint-pin-range", "error", `${toolPkg} uses "${spec}"; pin lint/compiler toolchain packages to exact versions.`, "package.json");
    }
  }
  const oxlintVersion = allDepsFlat.oxlint;
  const oxlintPluginsVersion = allDepsFlat["@oxlint/plugins"];
  if (oxlintVersion !== undefined && oxlintPluginsVersion !== undefined && oxlintVersion !== oxlintPluginsVersion) {
    pushFinding("oxlint-plugins-mismatch", "error", `oxlint (${oxlintVersion}) and @oxlint/plugins (${oxlintPluginsVersion}) must match exactly.`, "package.json");
  }
  const tsgoVersion = allDepsFlat["@effect/tsgo"];
  const tsgolintVersion = allDepsFlat["oxlint-tsgolint"];
  if (tsgoVersion !== undefined && tsgolintVersion !== undefined && isExactSemver(tsgoVersion) && isExactSemver(tsgolintVersion)) {
    const supported = yield* findSupportedTsgolintVersions(repoDir, tsgoVersion);
    if (supported !== undefined && !supported.includes(tsgolintVersion)) {
      pushFinding("tsgo-tsgolint-incompatible", "error", `@effect/tsgo@${tsgoVersion} supports oxlint-tsgolint ${supported.join(" / ")}, not ${tsgolintVersion}. Bump @effect/tsgo and oxlint-tsgolint in lockstep.`, "package.json");
    }
  }
  const parentDir = path7.dirname(repoDir);
  const parentHasGit = parentDir !== repoDir && (yield* fsSvc.exists(path7.join(parentDir, ".git")));
  const hasEffectConfig = allDepsFlat["effect-config"] !== undefined;
  const hasTsgo = tsgoVersion !== undefined || hasEffectConfig;
  const hasOxlint = oxlintVersion !== undefined || hasEffectConfig;
  const hasOwnGit = yield* fsSvc.exists(path7.join(repoDir, ".git"));
  const scanRoot = parentHasGit && !hasOwnGit ? parentDir : repoDir;
  const repoDockerfiles = yield* findDockerfiles(scanRoot);
  const isBunProject = rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") || (yield* fsSvc.exists(path7.join(repoDir, "bun.lock")));
  let bunfigLinker;
  if (isBunProject) {
    const bunfigPath = path7.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding("bunfig-missing", "error", "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.", "bunfig.toml");
    } else {
      const bunfigText = yield* fsSvc.readText(bunfigPath).pipe(Effect7.orElseSucceed(() => ""));
      bunfigLinker = extractBunfigLinker(bunfigText);
      findings.push(...inspectBunfig(bunfigText));
    }
    const bunVersion = parseExactBunPackageManager(rootPkg.packageManager);
    if (rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") && bunVersion === undefined) {
      pushFinding("bun-package-manager-range", "error", `packageManager "${rootPkg.packageManager}" must pin an exact Bun version such as "bun@1.5.0".`, "package.json");
    } else if (bunVersion === undefined) {
      pushFinding("bun-package-manager-missing", "warn", 'Bun project is missing an exact `"packageManager": "bun@X.Y.Z"` pin in package.json so local shells (mise) and CI stay aligned.', "package.json");
    } else {
      for (const pkg of allPkgs) {
        const relFile = path7.relative(repoDir, pkg.filePath) || "package.json";
        const typesBun = pkg.devDependencies["@types/bun"] ?? pkg.dependencies["@types/bun"];
        if (typesBun !== undefined && typesBun.trim() !== bunVersion) {
          pushFinding("bun-types-mismatch", "error", `@types/bun (${typesBun}) does not match packageManager bun@${bunVersion}. Pin both to ${bunVersion}.`, relFile);
        }
      }
      for (const dockerfilePath of repoDockerfiles) {
        const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect7.orElseSucceed(() => ""));
        const relFile = path7.relative(repoDir, dockerfilePath);
        for (const ref of extractDockerfileBunVersions(dfText)) {
          if (ref.version === undefined) {
            pushFinding("bun-dockerfile-unpinned", "error", `Dockerfile ${relFile} uses unpinned \`oven/bun:${ref.raw}\`; pin it to \`${bunVersion}\` to match packageManager.`, relFile);
          } else if (ref.version !== bunVersion) {
            pushFinding("bun-dockerfile-mismatch", "error", `Dockerfile ${relFile} uses \`oven/bun:${ref.raw}\` (${ref.version}), which does not match packageManager bun@${bunVersion}.`, relFile);
          }
        }
      }
    }
  }
  const pkgImportScans = new Map;
  for (const pkg of allPkgs) {
    const pkgDir = path7.dirname(pkg.filePath);
    let viteConfigPath;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path7.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers = viteConfigPath !== undefined ? extractImportedSpecifiers(yield* fsSvc.readText(viteConfigPath).pipe(Effect7.orElseSucceed(() => ""))) : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc.readText(fullPath).pipe(Effect7.orElseSucceed(() => ""));
      sourceFiles.push({
        fullPath,
        specifiers: extractImportedSpecifiers(sourceText)
      });
    }
    pkgImportScans.set(pkg.filePath, {
      viteConfigPath,
      viteConfigSpecifiers,
      sourceFiles
    });
  }
  const hasEffect = allDepsFlat.effect !== undefined || allDepsFlat["@effect/tsgo"] !== undefined || Object.keys(allDepsFlat).some((dep) => dep.startsWith("@effect/"));
  const hasEffectUiDevtools = allDepsFlat["@effect/ui-devtools"] !== undefined;
  let usesEffectUi = hasEffectUiDevtools;
  if (!usesEffectUi) {
    for (const scan of pkgImportScans.values()) {
      if (scan.viteConfigSpecifiers.some(isEffectUiSpecifier) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
        usesEffectUi = true;
        break;
      }
    }
  }
  const tsconfigPath = path7.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* resolveTsconfig(tsconfigPath).pipe(Effect7.map((value) => Result9.succeed(value)), Effect7.catchTag("DoctorFsError", (error) => Effect7.succeed(Result9.fail(error.message))));
    if (Result9.isFailure(resolvedResult)) {
      pushFinding("tsconfig-invalid", "error", resolvedResult.failure, "tsconfig.json");
    } else {
      const { compilerOptions, unresolvedExtends } = resolvedResult.success;
      if (unresolvedExtends.length > 0) {
        pushFinding("tsconfig-unresolved-extends", "warn", `Could not resolve tsconfig extends (${unresolvedExtends.join(", ")}); install dependencies so inherited options can be verified.`, "tsconfig.json");
      }
      if (compilerOptions.strict !== true) {
        pushFinding("tsconfig-strict", "error", 'tsconfig.json (including extended presets) must enable `"strict": true`.', "tsconfig.json");
      }
      if (compilerOptions.exactOptionalPropertyTypes !== true) {
        pushFinding("tsconfig-exact-optional-property-types", "error", 'tsconfig.json (including extended presets) must enable `"exactOptionalPropertyTypes": true`.', "tsconfig.json");
      }
      if (compilerOptions.noUncheckedIndexedAccess !== true) {
        pushFinding("tsconfig-unchecked-indexed-access", "error", 'tsconfig.json (including extended presets) must enable `"noUncheckedIndexedAccess": true`.', "tsconfig.json");
      }
      if (hasEffect) {
        const plugin = findEffectLanguageServicePlugin(compilerOptions);
        if (plugin === undefined) {
          pushFinding("tsconfig-effect-plugin", "error", 'tsconfig.json (including extended presets) must configure the `"@effect/language-service"` plugin in `compilerOptions.plugins`.', "tsconfig.json");
        } else {
          if (usesEffectUi) {
            const allowedUnstable = getStringArray(plugin.allowedUnstableApis);
            if (!allowedUnstable.includes("effect/ui")) {
              pushFinding("tsconfig-effect-ui-allowlist", "warn", 'Repo uses effect/ui, but `@effect/language-service` `allowedUnstableApis` does not include `"effect/ui"`.', "tsconfig.json");
            }
          }
          if (hasEffectUiDevtools) {
            const allowedExperimental = getStringArray(plugin.allowedExperimentalApis);
            if (!allowedExperimental.includes("@effect/ui-devtools")) {
              pushFinding("tsconfig-effect-ui-devtools-allowlist", "warn", 'Repo depends on @effect/ui-devtools, but `@effect/language-service` `allowedExperimentalApis` does not include `"@effect/ui-devtools"`.', "tsconfig.json");
            }
          }
        }
      }
    }
  } else if (hasEffect) {
    pushFinding("tsconfig-missing", "error", "No tsconfig.json found in repository root.", "tsconfig.json");
  }
  const isIsolatedWorkspace = rootPkg.workspaces.length > 0 && bunfigLinker !== "hoisted";
  const directTsgo = rootPkg.dependencies["@effect/tsgo"] !== undefined || rootPkg.devDependencies["@effect/tsgo"] !== undefined;
  const missingDirectToolchain = isIsolatedWorkspace && allDepsFlat["effect-config"] !== undefined && directTsgo ? ["typescript", "oxlint", "oxlint-tsgolint", "@oxlint/plugins"].filter((pkg) => rootPkg.dependencies[pkg] === undefined && rootPkg.devDependencies[pkg] === undefined) : [];
  let flaggedPartialToolchain = false;
  if (missingDirectToolchain.length > 0) {
    const usesBareEffectTsgo = Object.values(rootPkg.scripts).some((script) => /\beffect-tsgo\b/u.test(script));
    if (usesBareEffectTsgo) {
      flaggedPartialToolchain = true;
      pushFinding("workspace-partial-bundled-toolchain", "error", `Workspace declares direct \`@effect/tsgo\` alongside \`effect-config\` without direct ${missingDirectToolchain.join(", ")} while running bare \`effect-tsgo\`. Under Bun's isolated linker, direct \`@effect/tsgo\` shadows \`effect-config\`'s \`effect-tsgo\` bin wrapper in \`node_modules/.bin/\`. Remove direct \`@effect/tsgo\` so \`effect-config\` supplies all five bundled toolchain packages, pin all five directly, or invoke \`effect-config tsgo\` instead of bare \`effect-tsgo\`.`, "package.json");
    }
  }
  const oxlintPath = path7.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* readJsoncFile(oxlintPath).pipe(Effect7.map((value) => Result9.succeed(value)), Effect7.catchTag("DoctorFsError", (error) => Effect7.succeed(Result9.fail(error.message))));
    if (Result9.isFailure(oxlintResult)) {
      pushFinding("oxlint-config-invalid", "error", oxlintResult.failure, ".oxlintrc.json");
    } else if (isRecord5(oxlintResult.success)) {
      const cfg = oxlintResult.success;
      if (isRecord5(cfg.rules)) {
        if (isRuleDisabled(cfg.rules["effecttsgo/experimental-api-usage"])) {
          pushFinding("oxlint-disabled-experimental-api", "error", "Do not disable `effecttsgo/experimental-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedExperimentalApis` in tsconfig.json.", ".oxlintrc.json");
        }
        if (isRuleDisabled(cfg.rules["effecttsgo/unstable-api-usage"])) {
          pushFinding("oxlint-disabled-unstable-api", "error", "Do not disable `effecttsgo/unstable-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedUnstableApis` in tsconfig.json.", ".oxlintrc.json");
        }
      }
      if (Array.isArray(cfg.overrides)) {
        for (const override of cfg.overrides) {
          if (!isRecord5(override))
            continue;
          const files = getStringArray(override.files);
          const disallowed = files.filter((glob) => !isJsBoundaryGlob(glob));
          if (disallowed.length > 0) {
            const overrideRules = isRecord5(override.rules) ? Object.values(override.rules) : [];
            const disablesAnyRule = overrideRules.length === 0 || overrideRules.some((value) => isRuleDisabled(value));
            if (disablesAnyRule) {
              pushFinding("oxlint-grandfathering-override", "error", `Per-file or TypeScript grandfathering override detected in .oxlintrc.json (${disallowed.join(", ")}). Only narrow JS/MJS language-boundary overrides or tightening-only overrides are allowed.`, ".oxlintrc.json");
            }
          }
        }
      }
      if (allDepsFlat["effect-config"] !== undefined) {
        const extendsList = Predicate5.isString(cfg.extends) ? [cfg.extends] : getStringArray(cfg.extends);
        if (!extendsList.some((entry) => entry.includes("effect-config/oxlint/"))) {
          pushFinding("oxlint-extends-effect-config", "warn", 'effect-config is installed, but .oxlintrc.json does not extend `"./node_modules/effect-config/oxlint/base.json"`.', ".oxlintrc.json");
        }
        if (isIsolatedWorkspace && !directTsgo && extendsList.some((entry) => entry.includes("node_modules/@effect/tsgo/"))) {
          pushFinding("oxlint-isolated-tsgo-extends", "error", 'Workspace bundles @effect/tsgo through effect-config under Bun\'s isolated linker, so `"./node_modules/@effect/tsgo/..."` is not hoisted. Remove that entry; `"./node_modules/effect-config/oxlint/base.json"` already extends `@effect/tsgo`\'s recommended preset.', ".oxlintrc.json");
        }
        if (yield* fsSvc.exists(path7.join(repoDir, "node_modules", "effect-config", "package.json"))) {
          for (const entry of extendsList) {
            if ((entry.startsWith("./node_modules/") || entry.startsWith("node_modules/")) && !(yield* fsSvc.exists(path7.join(repoDir, entry)))) {
              pushFinding("oxlint-extends-missing-target", "error", `Oxlint extends entry "${entry}" does not exist on disk under node_modules. Extend "./node_modules/effect-config/oxlint/base.json" instead (it bundles @effect/tsgo's recommended preset).`, ".oxlintrc.json");
            }
          }
        }
      }
    }
  } else if (hasTsgo || hasOxlint) {
    pushFinding("oxlint-config-missing", "warn", "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.", ".oxlintrc.json");
  }
  if (rootPkg.name !== "effect-config" && (yield* fsSvc.exists(path7.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts")))) {
    pushFinding("oxlint-copied-anti-slop", "error", "Local vendored `tools/oxlint/anti-slop/` detected. Delete the local copy and extend `effect-config/oxlint/base.json` instead.", "tools/oxlint/anti-slop/index.ts");
  }
  const scripts = rootPkg.scripts;
  const scriptValues = Object.values(scripts);
  const hasCombinedScript = scriptValues.some(hasCombinedTypeCheck);
  const typecheckScript = scripts.typecheck ?? scripts["check:tsgo"] ?? scripts.check;
  const lintScript = scripts.lint ?? scripts["lint:ts"];
  const checkScript = scripts.check ?? scripts.verify;
  if (typecheckScript === undefined && !hasCombinedScript) {
    pushFinding("scripts-missing-typecheck", "warn", 'package.json is missing a `typecheck` script (recommended: `"effect-tsgo tsc --noEmit"` or single-pass `"effect-tsgo oxlint --type-aware --type-check"`).', "package.json");
  } else if (hasTsgo && !hasCombinedScript && !scriptValues.some((script) => hasEffectTsgoCommand(script, "tsc"))) {
    pushFinding("scripts-no-effect-tsgo-tsc", "warn", "@effect/tsgo is installed, but no package.json script runs `effect-tsgo tsc` or `effect-tsgo oxlint --type-aware --type-check`.", "package.json");
  }
  if (lintScript === undefined && !hasCombinedScript) {
    pushFinding("scripts-missing-lint", "warn", 'package.json is missing a `lint` script (recommended: `"effect-tsgo oxlint --type-aware"`).', "package.json");
  } else if (hasTsgo && hasOxlint && !hasCombinedScript && (lintScript === undefined || !hasEffectTsgoCommand(lintScript, "oxlint"))) {
    pushFinding("scripts-no-effect-tsgo-oxlint", "warn", "Both @effect/tsgo and oxlint are installed, but the lint script does not run `effect-tsgo oxlint`.", "package.json");
  }
  if (checkScript === undefined) {
    pushFinding("scripts-missing-check", "warn", "package.json is missing a combined `check` (or `verify`) script.", "package.json");
  }
  if (hasTsgo) {
    const prepareScript = scripts.prepare;
    if (prepareScript === undefined) {
      pushFinding("scripts-missing-prepare-tsgo-patch", "warn", "package.json is missing a `prepare` script running `effect-tsgo patch --typescript --oxlint` for TypeScript 7 editor support.", "package.json");
    } else if (!hasEffectTsgoCommand(prepareScript, "patch")) {
      pushFinding("scripts-prepare-no-tsgo-patch", "warn", 'package.json `prepare` script does not run `effect-tsgo patch` (recommended: `"effect-tsgo patch --typescript --oxlint"`).', "package.json");
    }
  }
  const usesPrettier = allDepsFlat.prettier !== undefined || Object.values(scripts).some((script) => /\bprettier\b/u.test(script));
  if (usesPrettier) {
    pushFinding("formatter-prettier-legacy", "warn", 'Repository still references `prettier`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`).', "package.json");
  }
  const hasOxfmtConfig = yield* fsSvc.exists(path7.join(repoDir, ".oxfmtrc.json"));
  const usesOxfmt = allDepsFlat.oxfmt !== undefined || Object.values(scripts).some((script) => /\boxfmt\b/u.test(script)) || hasOxfmtConfig;
  if (usesOxfmt) {
    pushFinding("formatter-oxfmt-legacy", "warn", 'Repository still references `oxfmt`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`) and remove `oxfmt` and `.oxfmtrc.json`.', hasOxfmtConfig ? ".oxfmtrc.json" : "package.json");
  }
  const formatCheckScript = scripts["format:check"];
  if (formatCheckScript === undefined) {
    pushFinding("scripts-missing-format-check", "warn", 'package.json is missing a `format:check` script (recommended: `"bun fmt --check"`).', "package.json");
  }
  const hasAlchemy = allDepsFlat.alchemy !== undefined || Object.keys(allDepsFlat).some((dep) => dep.startsWith("@alchemy.run/"));
  if (hasTsgo) {
    const repoVscodePath = path7.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path7.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath)) ? repoVscodePath : parentHasGit && (yield* fsSvc.exists(parentVscodePath)) ? parentVscodePath : undefined;
    if (vscodeSettingsPath === undefined) {
      pushFinding("vscode-ts7-settings-missing", "warn", 'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.', ".vscode/settings.json");
    } else {
      const vscodeResult = yield* readJsoncFile(vscodeSettingsPath).pipe(Effect7.map((value) => Result9.succeed(value)), Effect7.catchTag("DoctorFsError", (error) => Effect7.succeed(Result9.fail(error.message))));
      if (Result9.isFailure(vscodeResult) || !isRecord5(vscodeResult.success)) {
        pushFinding("vscode-ts7-settings-invalid", "warn", Result9.isFailure(vscodeResult) ? vscodeResult.failure : ".vscode/settings.json root must be a JSON object.", ".vscode/settings.json");
      } else {
        const settings = vscodeResult.success;
        const missingKeys = [];
        if (settings["js/ts.experimental.useTsgo"] !== true) {
          missingKeys.push('"js/ts.experimental.useTsgo": true');
        }
        const tsdkPath = settings["js/ts.tsdk.path"];
        if (!Predicate5.isString(tsdkPath) || !tsdkPath.includes("typescript/bin")) {
          missingKeys.push('"js/ts.tsdk.path": "./node_modules/typescript/bin"');
        }
        if (missingKeys.length > 0) {
          pushFinding("vscode-ts7-settings-incomplete", "warn", `.vscode/settings.json is missing TypeScript 7 editor setting(s): ${missingKeys.join(", ")}.`, ".vscode/settings.json");
        }
      }
    }
  }
  const hasEnvExample = (yield* fsSvc.exists(path7.join(repoDir, ".env.example"))) || parentHasGit && (yield* fsSvc.exists(path7.join(parentDir, ".env.example")));
  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path7.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path7.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc.readText(candidate).pipe(Effect7.orElseSucceed(() => ""));
        combinedGitignore += `
${text}`;
      }
    }
    if (!gitignoreHasPattern(combinedGitignore, "env")) {
      pushFinding("gitignore-missing-env", "error", "Repository uses Alchemy or .env.example, but .gitignore does not ignore `.env` / `.env.*`.", ".gitignore");
    }
    if (hasAlchemy && !gitignoreHasPattern(combinedGitignore, "alchemy")) {
      pushFinding("gitignore-missing-alchemy", "error", "Repository uses Alchemy, but .gitignore does not ignore `.alchemy/`.", ".gitignore");
    }
  }
  if (allDepsFlat.effect !== undefined) {
    const agentsPath = path7.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path7.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(agentsPath).pipe(Effect7.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(parentAgentsPath).pipe(Effect7.orElseSucceed(() => ""));
    }
    if (!hasAgents || !agentsText.includes("node_modules/effect/AGENTS.md")) {
      pushFinding("agents-md-missing-effect-pointer", "warn", "AGENTS.md is missing or does not point agents to `node_modules/effect/AGENTS.md`.", "AGENTS.md");
    }
    if (hasAgents && RETIRED_EFFECT_UI_AGENTS_MD_RE.test(agentsText)) {
      pushFinding("agents-md-retired-effect-ui-pointer", "error", "AGENTS.md points to a retired `node_modules/@effect/ui*/AGENTS.md` path (merged into effect@4.2.0). Point agents to `node_modules/effect/AGENTS.md` instead.", "AGENTS.md");
    }
  }
  const untypedJsTests = yield* findUntypedJsTests(repoDir);
  if (untypedJsTests.length > 0) {
    const preview = untypedJsTests.slice(0, 3).join(", ");
    const suffix = untypedJsTests.length > 3 ? ` (+${String(untypedJsTests.length - 3)} more)` : "";
    pushFinding("untyped-js-tests", "error", `Found ${String(untypedJsTests.length)} untyped JS/MJS test file(s) (${preview}${suffix}) that bypass Oxlint's TypeScript rules. Migrate tests to strict TypeScript.`, untypedJsTests[0]);
  }
  const workflowsRoot = (yield* fsSvc.exists(path7.join(repoDir, ".github", "workflows"))) ? path7.join(repoDir, ".github", "workflows") : parentHasGit ? path7.join(parentDir, ".github", "workflows") : path7.join(repoDir, ".github", "workflows");
  const emptyWfEntries = [];
  const workflowFiles = (yield* fsSvc.listDir(workflowsRoot).pipe(Effect7.orElseSucceed(() => emptyWfEntries))).filter((name) => /\.(?:ya?ml)$/u.test(name));
  const workflowJobNames = [];
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc.readText(path7.join(workflowsRoot, wfName)).pipe(Effect7.orElseSucceed(() => ""));
      combinedWorkflowText += `
${wfText}`;
      if (/\bpull_request\b|\bmerge_group\b/u.test(wfText)) {
        for (const jobName of extractWorkflowJobNames(wfText)) {
          workflowJobNames.push(jobName);
        }
      }
    }
    const expandedCiText = expandScriptCommands(combinedWorkflowText, scripts);
    const usesReusableVerify = /uses:\s*\S+\/\.github\/workflows\/effect-verify\.yml@/u.test(combinedWorkflowText);
    const reusableDisablesFormat = usesReusableVerify && /run-format:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesAudit = usesReusableVerify && /run-audit:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesActionlint = usesReusableVerify && /run-actionlint:\s*false\b/u.test(combinedWorkflowText);
    const reusableEnablesFaults = usesReusableVerify && /run-faults:\s*true\b/u.test(combinedWorkflowText);
    const hasCombinedInCi = hasCombinedTypeCheck(expandedCiText);
    if (missingDirectToolchain.length > 0 && !flaggedPartialToolchain && /\beffect-tsgo\b/u.test(combinedWorkflowText)) {
      pushFinding("workspace-partial-bundled-toolchain", "error", `Workspace declares direct \`@effect/tsgo\` alongside \`effect-config\` without direct ${missingDirectToolchain.join(", ")} while a CI workflow runs bare \`effect-tsgo\`. Under Bun's isolated linker, direct \`@effect/tsgo\` shadows \`effect-config\`'s \`effect-tsgo\` bin wrapper in \`node_modules/.bin/\`. Remove direct \`@effect/tsgo\`, pin all five directly, or invoke \`effect-config tsgo\` in workflows.`, ".github/workflows");
    }
    if (hasTsgo && !usesReusableVerify && !hasEffectTsgoCommand(expandedCiText, "tsc") && !hasCombinedInCi) {
      pushFinding("ci-missing-effect-tsgo-tsc", "error", "@effect/tsgo is installed, but no CI workflow runs `effect-tsgo tsc` or `effect-tsgo oxlint --type-aware --type-check`.", ".github/workflows");
    }
    if (hasOxlint && !usesReusableVerify && !hasEffectTsgoCommand(expandedCiText, "oxlint") && !hasCombinedInCi) {
      pushFinding("ci-missing-oxlint", "error", "oxlint is installed, but no CI workflow runs `effect-tsgo oxlint`.", ".github/workflows");
    }
    const hasFormatInCi = usesReusableVerify && !reusableDisablesFormat || /\bbun\s+fmt\b/u.test(expandedCiText) || /\bformat:check\b/u.test(combinedWorkflowText);
    if (!hasFormatInCi) {
      pushFinding("ci-missing-format-check", "warn", "No CI workflow checks formatting (expected `bun fmt --check` / `bun run format:check`).", ".github/workflows");
    }
    const hasAuditInCi = !isBunProject || usesReusableVerify && !reusableDisablesAudit || /\bbun\s+audit\b/u.test(expandedCiText);
    if (!hasAuditInCi) {
      pushFinding("ci-missing-bun-audit", "warn", "No CI workflow runs `bun audit` to check locked dependencies for vulnerabilities.", ".github/workflows");
    }
    const hasActionlintInCi = usesReusableVerify && !reusableDisablesActionlint || /\bactionlint\b/u.test(expandedCiText);
    if (!hasActionlintInCi) {
      pushFinding("ci-missing-actionlint", "warn", "No CI workflow runs `actionlint` to validate workflow files.", ".github/workflows");
    }
    const allScriptsText = Object.entries(scripts).map(([key, value]) => `${key}: ${value}`).join(`
`);
    const hasFaultChecks = reusableEnablesFaults || /\b(verify:faults|check-design-faults|verify:mutations|plant\.py)\b/u.test(`${expandedCiText}
${allScriptsText}`);
    if (!hasFaultChecks) {
      pushFinding("ci-missing-fault-checks", "warn", "Repository has no planted-error check (`verify:faults` or equivalent) proving its checks fail on broken code.", "package.json");
    }
  } else if (hasOwnGit || parentHasGit) {
    pushFinding("ci-workflow-missing", "warn", "Git repository has no `.github/workflows/*.yml` CI workflows.", ".github/workflows");
  }
  if (scripts.prepare !== undefined && scripts.prepare.trim().length > 0) {
    for (const dockerfilePath of repoDockerfiles) {
      const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect7.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(dfText)) {
        const relFile = path7.relative(repoDir, dockerfilePath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
    for (const wfName of workflowFiles) {
      const wfPath = path7.join(workflowsRoot, wfName);
      const wfText = yield* fsSvc.readText(wfPath).pipe(Effect7.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(wfText)) {
        const relFile = path7.relative(repoDir, wfPath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
  }
  const hasViteWebAppInDir = Effect7.fn("hasViteWebAppInDir")(function* (pkg) {
    const pkgDir = path7.dirname(pkg.filePath);
    const scan = pkgImportScans.get(pkg.filePath);
    if (scan?.viteConfigPath === undefined) {
      return false;
    }
    const depNames = [
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies)
    ];
    if (depNames.some((dep) => WEB_UI_FRAMEWORK_PACKAGES.has(dep))) {
      return true;
    }
    for (const htmlRel of WEB_INDEX_HTML_CANDIDATES) {
      if (yield* fsSvc.exists(path7.join(pkgDir, htmlRel))) {
        return true;
      }
    }
    if (scan.viteConfigSpecifiers.some((spec) => isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec)) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
      return true;
    }
    return false;
  });
  for (const pkg of allPkgs) {
    const relPkgFile = path7.relative(repoDir, pkg.filePath) || "package.json";
    const viteDeps = [
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies)
    ].filter((dep) => VITE_PACKAGES.has(dep));
    if (viteDeps.length > 0) {
      let isHostedViteWebApp = yield* hasViteWebAppInDir(pkg);
      if (!isHostedViteWebApp && pkg === rootPkg && workspacePkgs.length > 0) {
        for (const wsPkg of workspacePkgs) {
          if (yield* hasViteWebAppInDir(wsPkg)) {
            isHostedViteWebApp = true;
            break;
          }
        }
      }
      if (!isHostedViteWebApp) {
        pushFinding("vite-in-non-web-package", "error", `Package \`${pkg.name}\` declares Vite tooling (${viteDeps.join(", ")}) without a hosted web-app setup (requires \`vite.config.*\` plus \`effect/ui\`, a web UI framework, or \`index.html\`). Remove Vite and use \`Bun.build\` for CLIs, APIs, containers, and libraries.`, relPkgFile);
      }
    }
    const scan = pkgImportScans.get(pkg.filePath);
    for (const file of scan?.sourceFiles ?? []) {
      const baseName = path7.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path7.relative(repoDir, file.fullPath);
        pushFinding("vite-import-outside-entry", "error", `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`, relFile);
      }
    }
  }
  if (options?.github === true) {
    const githubSvcOption = yield* Effect7.serviceOption(DoctorGitHub);
    if (Option2.isSome(githubSvcOption)) {
      const rawRepoUrl = rootPkg.repositoryUrl ?? (yield* readGitOriginUrl(repoDir));
      const repoRef = rawRepoUrl !== undefined ? parseGitHubRepositoryUrl(rawRepoUrl) : undefined;
      if (repoRef === undefined) {
        pushFinding("github-repository-url-missing", "warn", "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.", "package.json");
      } else {
        const ghResult = yield* githubSvcOption.value.inspectDefaultBranchProtection(repoRef).pipe(Effect7.map((state) => Result9.succeed(state)), Effect7.catchTag("DoctorGitHubError", (err) => Effect7.succeed(Result9.fail(err.message))));
        if (Result9.isFailure(ghResult)) {
          pushFinding("github-audit-failed", "warn", `GitHub ruleset check failed for ${repoRef.owner}/${repoRef.repo}: ${ghResult.failure}`);
        } else {
          const state = ghResult.success;
          if (!state.hasProtectionOrRuleset) {
            pushFinding("github-ruleset-missing", "error", `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} has no active branch protection or ruleset.${state.note !== undefined ? ` ${state.note}` : ""}`);
          } else {
            if (!state.requiresPullRequest) {
              pushFinding("github-ruleset-no-pr-rule", "error", `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} does not require pull requests before merging.`);
            }
            if (state.requiredStatusChecks.length === 0) {
              pushFinding("github-ruleset-no-status-checks", "error", `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} has no required status checks.`);
            } else {
              const missingTsChecks = findMissingTypeScriptStatusChecks(state, workflowJobNames);
              if (missingTsChecks.length > 0) {
                pushFinding("github-ruleset-missing-ts-check", "error", `GitHub required status checks on \`${state.defaultBranch}\` omit TypeScript/Effect CI job(s): ${missingTsChecks.join(", ")}.`);
              }
            }
          }
        }
      }
    }
  }
  if (options?.docs === true) {
    const docFindings = yield* inspectRepoDocs2(repoDir, {
      maxAgentsBytes: options.maxAgentsBytes,
      allowPublicGuides: options.allowPublicGuides
    });
    for (const finding of docFindings) {
      findings.push(finding);
    }
  }
  let errorCount = 0;
  let warnCount = 0;
  for (const finding of findings) {
    if (finding.severity === "error") {
      errorCount += 1;
    } else {
      warnCount += 1;
    }
  }
  return {
    path: repoDir,
    name: rootPkg.name,
    effectVersion: detectedEffectVersion,
    findings,
    errorCount,
    warnCount
  };
});
var inspectRepositories = Effect7.fn("inspectRepositories")(function* (dirs, options) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const dir of targets) {
    const summary = yield* inspectRepository(dir, {
      github: options?.github,
      docs: options?.docs,
      maxAgentsBytes: options?.maxAgentsBytes,
      allowPublicGuides: options?.allowPublicGuides
    });
    repos.push(summary);
  }
  const crossRepoFindings = [];
  if (repos.length > 1) {
    const effectVerByRepo = new Map;
    for (const repo of repos) {
      if (repo.effectVersion !== undefined) {
        const list = effectVerByRepo.get(repo.effectVersion) ?? [];
        list.push(repo.name);
        effectVerByRepo.set(repo.effectVersion, list);
      }
    }
    if (effectVerByRepo.size > 1) {
      const detail = [...effectVerByRepo.entries()].map(([ver, names]) => `${ver}: ${names.join(", ")}`).join(" | ");
      crossRepoFindings.push({
        code: "cross-repo-effect-version-drift",
        severity: "warn",
        message: `effect versions differ across repositories (${detail}).`
      });
    }
  }
  let totalErrors = 0;
  let totalWarnings = 0;
  for (const repo of repos) {
    totalErrors += repo.errorCount;
    totalWarnings += repo.warnCount;
  }
  for (const finding of crossRepoFindings) {
    if (finding.severity === "error") {
      totalErrors += 1;
    } else {
      totalWarnings += 1;
    }
  }
  const strict = options?.strict === true;
  const exitCode = totalErrors > 0 || strict && totalWarnings > 0 ? 1 : 0;
  return {
    repos,
    crossRepoFindings,
    totalErrors,
    totalWarnings,
    exitCode
  };
});

// src/effect-tsgo-env.ts
import { spawnSync as spawnSync2 } from "node:child_process";
import * as fs4 from "node:fs";
import { createRequire } from "node:module";
import * as path8 from "node:path";
import { fileURLToPath } from "node:url";

// src/effect-tsgo-hand-off.ts
function exitStatus(result) {
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}

// src/effect-tsgo-env.ts
function isRecord6(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var TOOLCHAIN_PACKAGES = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
];
function addUniqueDir(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && fs4.existsSync(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = fs4.realpathSync(pkgRoot);
  const candidates = [
    path8.join(realPkgRoot, "node_modules"),
    path8.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs4.existsSync(path8.join(dir, "oxlint")) || fs4.existsSync(path8.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path8.join(dir, ...pkg.split("/"));
      if (!fs4.existsSync(pkgDir))
        continue;
      const realPkgDir = fs4.realpathSync(pkgDir);
      const nestedNodeModules = path8.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path8.dirname(path8.dirname(realPkgDir)) : path8.dirname(realPkgDir);
      if (path8.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot(pkgRoot, cwd) {
  const realCwd = fs4.realpathSync(cwd);
  const realPkgRoot = fs4.realpathSync(pkgRoot);
  const sep = path8.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path8.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path8.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath(existing, bundledDirs, delimiter2 = path8.delimiter) {
  const parts = existing === undefined || existing.length === 0 ? [] : existing.split(delimiter2).filter((entry) => entry.length > 0);
  for (const dir of bundledDirs) {
    if (dir.length > 0 && !parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return parts.length === 0 ? undefined : parts.join(delimiter2);
}
function prependRuntimeOption(existing, option, marker) {
  if (existing === undefined || existing.trim().length === 0) {
    return option;
  }
  if (existing.includes(marker)) {
    return existing;
  }
  return `${option} ${existing}`;
}
function extractEffectTsgoBin(pkgJson) {
  if (!isRecord6(pkgJson)) {
    throw new Error("@effect/tsgo/package.json root must be a JSON object.");
  }
  const bin = pkgJson["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    return bin;
  }
  if (isRecord6(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function bundledEffectTsgo(options) {
  const here = path8.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path8.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path8.resolve(path8.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path8.join(here, "effect-tsgo-guard.cjs"),
    path8.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs4.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path8.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv
  };
}
function runBundledEffectTsgo(options) {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  return exitStatus(spawnSync2(command, args, { cwd, env, stdio: "inherit" }));
}

// src/github.ts
import { spawn as spawn3 } from "node:child_process";
import { Context as Context3, Effect as Effect8, Layer as Layer3, Predicate as Predicate6, Result as Result10, Schema as Schema10 } from "effect";
class DoctorGitHubError2 extends Schema10.TaggedError()("DoctorGitHubError", {
  repo: Schema10.String,
  message: Schema10.String
}) {
}

class DoctorGitHub2 extends Context3.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer3.succeed(DoctorGitHub2, DoctorGitHub2.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh2(target)
  }));
}
function isRecord7(value) {
  return Predicate6.isObject(value) && !Array.isArray(value);
}
var runGhApi2 = Effect8.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect8.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn3("gh", args, {
        stdio: ["ignore", "pipe", "pipe"],
        signal
      });
      const outChunks = [];
      const errChunks = [];
      proc.stdout.on("data", (chunk) => outChunks.push(chunk));
      proc.stderr.on("data", (chunk) => errChunks.push(chunk));
      proc.once("error", reject);
      proc.once("close", (code) => {
        resolve({
          exitCode: code ?? 1,
          stdout: Buffer.concat(outChunks).toString("utf8"),
          stderr: Buffer.concat(errChunks).toString("utf8")
        });
      });
      return promise;
    },
    catch: (error) => new DoctorGitHubError2({
      repo: endpoint,
      message: error instanceof Error ? error.message : String(error)
    })
  });
});
function parseJsonObject2(text) {
  const parsed = parseJsonc(text);
  if (Result10.isFailure(parsed) || !isRecord7(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray2(text) {
  const parsed = parseJsonc(text);
  if (Result10.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh2 = Effect8.fn("inspectGitHubViaGh")(function* (target) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi2(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError2({
      repo: repoSlug,
      message: repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`
    });
  }
  const repoObj = parseJsonObject2(repoRes.stdout);
  const defaultBranch = repoObj !== undefined && Predicate6.isString(repoObj.default_branch) ? repoObj.default_branch : "main";
  let hasProtectionOrRuleset = false;
  let requiresPullRequest = false;
  const requiredChecks = new Set;
  let note;
  const protRes = yield* runGhApi2(target.host, `repos/${repoSlug}/branches/${defaultBranch}/protection`);
  if (protRes.exitCode === 0) {
    const protObj = parseJsonObject2(protRes.stdout);
    if (protObj !== undefined) {
      hasProtectionOrRuleset = true;
      if (isRecord7(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord7(protObj.required_status_checks)) {
        const contexts = protObj.required_status_checks.contexts;
        if (Array.isArray(contexts)) {
          for (const ctx of contexts) {
            if (Predicate6.isString(ctx))
              requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord7(entry) && Predicate6.isString(entry.context)) {
              requiredChecks.add(entry.context);
            }
          }
        }
      }
    }
  }
  const rulesetsRes = yield* runGhApi2(target.host, `repos/${repoSlug}/rulesets`);
  if (rulesetsRes.exitCode === 0) {
    const summaries = parseJsonArray2(rulesetsRes.stdout) ?? [];
    for (const summary of summaries) {
      if (!isRecord7(summary))
        continue;
      if (summary.enforcement !== "active")
        continue;
      if (summary.target !== "branch")
        continue;
      const id = summary.id;
      if (!Predicate6.isNumber(id))
        continue;
      const detailRes = yield* runGhApi2(target.host, `repos/${repoSlug}/rulesets/${String(id)}`);
      if (detailRes.exitCode !== 0)
        continue;
      const detail = parseJsonObject2(detailRes.stdout);
      if (detail === undefined)
        continue;
      hasProtectionOrRuleset = true;
      const rules = Array.isArray(detail.rules) ? detail.rules : [];
      for (const rule of rules) {
        if (!isRecord7(rule))
          continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (rule.type === "required_status_checks" && isRecord7(rule.parameters)) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord7(entry) && Predicate6.isString(entry.context)) {
                requiredChecks.add(entry.context);
              }
            }
          }
        }
      }
    }
  } else if (rulesetsRes.stderr.includes("403")) {
    note = "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository).";
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset,
    requiresPullRequest,
    requiredStatusChecks: [...requiredChecks],
    note
  };
});

// src/module-boundaries.ts
import * as fs5 from "node:fs";
import * as fsp from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path9 from "node:path";
import { Console as Console2, Effect as Effect9, Predicate as Predicate7, Result as Result11, Schema as Schema11 } from "effect";
class ModuleBoundaryError extends Schema11.TaggedError()("ModuleBoundaryError", {
  message: Schema11.String
}) {
}
var ZoneRuleSchema = Schema11.Struct({
  from: Schema11.NonEmptyString,
  to: Schema11.NonEmptyString,
  rule: Schema11.NonEmptyString
});
var BoundaryConfigSchema = Schema11.Struct({
  scanRoots: Schema11.optional(Schema11.Array(Schema11.NonEmptyString)),
  excludeDirs: Schema11.optional(Schema11.Array(Schema11.NonEmptyString)),
  includeTests: Schema11.optional(Schema11.Boolean),
  enforcePackageJsonDag: Schema11.optional(Schema11.Boolean),
  enforceEntrypointEncapsulation: Schema11.optional(Schema11.Boolean),
  enforceAcyclic: Schema11.optional(Schema11.Boolean),
  runtimeOnly: Schema11.optional(Schema11.Boolean),
  zones: Schema11.optional(Schema11.Record(Schema11.NonEmptyString, Schema11.NonEmptyString)),
  forbidden: Schema11.optional(Schema11.Array(ZoneRuleSchema))
});
var BaselineFileSchema = Schema11.Struct({
  version: Schema11.optional(Schema11.Finite),
  violations: Schema11.Array(Schema11.String),
  cycles: Schema11.Array(Schema11.String),
  sccs: Schema11.optional(Schema11.Array(Schema11.String))
});
var decodeBoundaryConfig = Schema11.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error"
});
var decodeBaselineFile = Schema11.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error"
});
var NODE_BUILTINS = new Set(builtinModules.flatMap((m) => m.startsWith("node:") ? [m, m.slice("node:".length)] : [m]));
var SOURCE_FILE_RE2 = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
var TEST_OR_DECL_RE = /(?:\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)|\.d\.[cm]?ts)$/u;
var JSX_FILE_RE = /\.(?:[cm]?js|[tj]sx)$/u;
var DEFAULT_EXCLUDED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "target",
  "crates",
  ".venv",
  ".sync",
  "coverage"
]);
var JS_TO_TS_EXTS = {
  ".js": [".ts", ".tsx", ".mts", ".cts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts", ".ts"],
  ".cjs": [".cts", ".ts"]
};
var EXT_CANDIDATES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs"
];
var INDEX_CANDIDATES = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs"
];
var MAX_CYCLES_PER_SCC = 250;
function isRecord8(value) {
  return Predicate7.isObject(value) && !Array.isArray(value);
}
function normPosix(p) {
  return p.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}
function inDir(rel, dir) {
  if (dir === "" || dir === ".")
    return true;
  return rel === dir || rel.startsWith(`${dir}/`);
}
function isFileSync(absPath) {
  try {
    return fs5.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
function isNestedCheckout(absDir) {
  return fs5.existsSync(path9.join(absDir, ".git"));
}
function isInNestedCheckout(root, dirRel) {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) => isNestedCheckout(path9.join(root, ...names.slice(0, i + 1))));
}
function readJsoncSync(filePath) {
  try {
    const text = fs5.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result11.fail(error instanceof Error ? error.message : String(error));
  }
}
function stripShebang(src) {
  if (!src.startsWith("#!"))
    return src;
  const nl = src.indexOf(`
`);
  return nl === -1 ? "" : src.slice(nl + 1);
}
function resolveFolder(root, absDir) {
  const parsed = readJsoncSync(path9.join(absDir, "package.json"));
  const manifest = Result11.isSuccess(parsed) && isRecord8(parsed.success) ? parsed.success : {};
  const named = (field) => {
    const entry = manifest[field];
    if (!Predicate7.isString(entry))
      return;
    const absEntry = path9.resolve(absDir, entry);
    return resolveFile(root, absEntry) ?? resolveFolderIndex(root, absEntry);
  };
  const candidates = [
    named("main"),
    named("module"),
    resolveFolderIndex(root, absDir),
    named("types"),
    named("typings")
  ].filter(Predicate7.isNotUndefined);
  const isScanned = (rel) => !rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
  return candidates.find(isScanned) ?? candidates[0];
}
function resolveFolderIndex(root, absDir) {
  const found = INDEX_CANDIDATES.map((idx) => path9.join(absDir, idx)).find(isFileSync);
  return found && normPosix(path9.relative(root, found));
}
function resolveFileCandidate(root, rawAbs) {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}
function resolveFile(root, rawAbs) {
  if (isFileSync(rawAbs))
    return normPosix(path9.relative(root, rawAbs));
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    if (rawAbs.endsWith(jsExt)) {
      const stem = rawAbs.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const candidate = `${stem}${tsExt}`;
        if (isFileSync(candidate)) {
          return normPosix(path9.relative(root, candidate));
        }
      }
      break;
    }
  }
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${rawAbs}${ext}`;
    if (isFileSync(candidate)) {
      return normPosix(path9.relative(root, candidate));
    }
  }
  return;
}
var REGEX_PRE_KW2 = new Set([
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
var REGEX_PRE_PUNCT2 = new Set([
  "(",
  "${",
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
function canStartRegex2(prev, isTsx, src, slashIdx) {
  if (prev === undefined)
    return true;
  if (prev.kind === "punct") {
    if (isTsx && src[slashIdx - 1] === "<" && src[slashIdx - 2] !== "<") {
      return false;
    }
    return REGEX_PRE_PUNCT2.has(prev.value);
  }
  if (prev.kind === "ident")
    return REGEX_PRE_KW2.has(prev.value);
  return false;
}
function isIdentStart2(ch) {
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 95 || c === 36 || c > 127 && !/\s/u.test(ch);
}
function isIdentPart2(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart2(ch) || c >= 48 && c <= 57;
}
function tokenizeTs(src, isTsx) {
  const tokens = [];
  const len = src.length;
  const tplDepths = [];
  let i = 0;
  let startsLine = true;
  const push = (token) => {
    tokens.push({ ...token, startsLine });
    startsLine = false;
  };
  while (i < len) {
    const ch = src[i];
    if (ch === undefined)
      break;
    const next = src[i + 1];
    if (/\s/u.test(ch)) {
      if (ch === `
` || ch === "\r")
        startsLine = true;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < len && src[i] !== `
`)
        i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < len && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === `
`)
          startsLine = true;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex2(tokens.at(-1), isTsx, src, i)) {
      i += 1;
      let inClass = false;
      while (i < len) {
        const cur = src[i];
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
          while (i < len && /[A-Za-z]/u.test(src[i] ?? ""))
            i += 1;
          break;
        }
        i += 1;
      }
      push({ kind: "number" });
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      i += 1;
      let val = "";
      let closed = false;
      while (i < len) {
        const cur = src[i];
        if (cur === undefined || cur === `
` || cur === "\r")
          break;
        if (cur === "\\" && i + 1 < len) {
          const esc = src[i + 1];
          if (esc === `
`) {
            i += 2;
            continue;
          }
          if (esc === "\r") {
            i += src[i + 2] === `
` ? 3 : 2;
            continue;
          }
          val += esc ?? "";
          i += 2;
          continue;
        }
        if (cur === q) {
          closed = true;
          i += 1;
          break;
        }
        val += cur;
        i += 1;
      }
      if (closed)
        push({ kind: "string", value: val });
      continue;
    }
    if (ch === "`") {
      i += 1;
      let val = "";
      let hasExpr = false;
      while (i < len) {
        const cur = src[i];
        if (cur === undefined)
          break;
        if (cur === "\\" && i + 1 < len) {
          val += src[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (cur === "$" && src[i + 1] === "{") {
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
      push(hasExpr ? { kind: "punct", value: "${" } : { kind: "string", value: val });
      continue;
    }
    if (tplDepths.length > 0) {
      if (ch === "{") {
        tplDepths[tplDepths.length - 1] = (tplDepths.at(-1) ?? 0) + 1;
      } else if (ch === "}") {
        const top = tplDepths.at(-1) ?? 0;
        if (top === 0) {
          tplDepths.pop();
          push({ kind: "punct", value: ")" });
          i += 1;
          while (i < len) {
            const cur = src[i];
            if (cur === undefined)
              break;
            if (cur === "\\" && i + 1 < len) {
              i += 2;
              continue;
            }
            if (cur === "$" && src[i + 1] === "{") {
              tplDepths.push(0);
              push({ kind: "punct", value: "${" });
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
        tplDepths[tplDepths.length - 1] = top - 1;
      }
    }
    if (isIdentStart2(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart2(src[i] ?? ""))
        i += 1;
      push({ kind: "ident", value: src.slice(start, i) });
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      i += 1;
      while (i < len && /[0-9A-Za-z_$.]/u.test(src[i] ?? ""))
        i += 1;
      push({ kind: "number" });
      continue;
    }
    if (ch === "+" && next === "+" || ch === "-" && next === "-") {
      push({ kind: "punct", value: `${ch}${next}` });
      i += 2;
      continue;
    }
    push({ kind: "punct", value: ch });
    i += 1;
  }
  return tokens;
}
var isIdent2 = (t, v) => t !== undefined && t.kind === "ident" && (v === undefined || t.value === v);
var isPunct2 = (t, v) => t !== undefined && t.kind === "punct" && t.value === v;
function parseNamedSpecifiers(tokens, openIdx) {
  if (!isPunct2(tokens[openIdx], "{"))
    return;
  let j = openIdx + 1;
  let specifierCount = 0;
  let typeOnlyCount = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (isPunct2(tok, "}")) {
      return {
        next: j + 1,
        allTypeOnly: specifierCount > 0 && specifierCount === typeOnlyCount
      };
    }
    if (isPunct2(tok, ",")) {
      j += 1;
      continue;
    }
    let isInlineType = false;
    if (isIdent2(tok, "type") && (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string") && (!isIdent2(tokens[j + 1], "as") || tokens[j + 2]?.kind === "punct" || isIdent2(tokens[j + 2], "as") && tokens[j + 3]?.kind !== "punct")) {
      isInlineType = true;
      j += 1;
    }
    const nameTok = tokens[j];
    if (nameTok?.kind !== "ident" && nameTok?.kind !== "string") {
      return;
    }
    j += 1;
    if (isIdent2(tokens[j], "as")) {
      const aliasTok = tokens[j + 1];
      if (aliasTok?.kind !== "ident" && aliasTok?.kind !== "string") {
        return;
      }
      j += 2;
    }
    specifierCount += 1;
    if (isInlineType)
      typeOnlyCount += 1;
  }
  return;
}
function isRuntimeKind(kind) {
  return kind !== "import-type" && kind !== "export-type";
}
function kindRank(kind) {
  if (!isRuntimeKind(kind))
    return 0;
  return kind === "unknown-form" ? 1 : 2;
}
function fixedPath(tokens, openIdx) {
  let j = openIdx;
  while (isPunct2(tokens[j], "("))
    j += 1;
  const arg = tokens[j];
  if (j === openIdx || arg?.kind !== "string")
    return;
  const next = tokens[j + 1];
  const ends = isPunct2(next, ")") || isPunct2(next, ",") || isIdent2(next, "as") || isIdent2(next, "satisfies");
  return ends ? arg.value : undefined;
}
function unknownFormSpecifier(tokens, start, mayBeText) {
  if (mayBeText && tokens[start]?.startsLine === false && !isPunct2(tokens[start - 1], ";")) {
    return;
  }
  for (let j = start + 1;j < tokens.length; j += 1) {
    const tok = tokens[j];
    const next = tokens[j + 1];
    if (isIdent2(tok, "from") && next?.kind === "string") {
      const after = tokens[j + 2];
      const ends = after === undefined || isPunct2(after, ";") || isIdent2(after, "with") || after.startsLine && !isPunct2(after, "<");
      return ends || !mayBeText ? next.value : undefined;
    }
    if (isIdent2(tok, "import") || isIdent2(tok, "export"))
      return;
    if (tok?.kind === "ident")
      continue;
    if (tok?.kind !== "punct" || !"{},*".includes(tok.value))
      return;
  }
  return;
}
function extractModuleImports(src, relPath) {
  const clean = stripShebang(src);
  const tokens = tokenizeTs(clean, relPath.endsWith(".tsx"));
  const mayHoldText = JSX_FILE_RE.test(relPath);
  const bySpecifier = new Map;
  const add = (specifier, kind) => {
    const prev = bySpecifier.get(specifier);
    if (prev === undefined) {
      bySpecifier.set(specifier, kind);
      return;
    }
    if (kindRank(kind) > kindRank(prev)) {
      bySpecifier.set(specifier, kind);
    }
  };
  for (let i = 0;i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (isPunct2(tokens[i - 1], ".") && !isPunct2(tokens[i - 2], "."))
      continue;
    if (isIdent2(tok, "require")) {
      const optional = isPunct2(tokens[i + 1], "?") && isPunct2(tokens[i + 2], ".");
      const specifier = fixedPath(tokens, i + (optional ? 3 : 1));
      if (specifier !== undefined)
        add(specifier, "require-call");
      continue;
    }
    if (isIdent2(tok, "import")) {
      const nxt = tokens[i + 1];
      if (isPunct2(nxt, "(")) {
        const specifier = fixedPath(tokens, i + 1);
        if (specifier !== undefined)
          add(specifier, "dynamic-import");
        continue;
      }
      if (nxt?.kind === "string") {
        add(nxt.value, "import-statement");
        continue;
      }
      if (isPunct2(nxt, ".")) {
        const specifier = fixedPath(tokens, i + 3);
        const known = isIdent2(tokens[i + 2], "defer") || isIdent2(tokens[i + 2], "source");
        if (specifier !== undefined) {
          add(specifier, known ? "dynamic-import" : "unknown-form");
        }
        continue;
      }
      let j = i + 1;
      let statementTypeOnly = false;
      if (isIdent2(tokens[j], "defer") && isPunct2(tokens[j + 1], "*") || isIdent2(tokens[j], "source") && isIdent2(tokens[j + 1]) && isIdent2(tokens[j + 2], "from")) {
        j += 1;
      } else if (isIdent2(tokens[j], "type") && (isPunct2(tokens[j + 1], "{") || isPunct2(tokens[j + 1], "*") || isIdent2(tokens[j + 1]) && (!isIdent2(tokens[j + 1], "from") || isIdent2(tokens[j + 2], "from")))) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct2(tokens[j], "*") && isIdent2(tokens[j + 1], "as") && isIdent2(tokens[j + 2])) {
        j += 3;
        ok = true;
      } else if (isPunct2(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      } else if (isIdent2(tokens[j])) {
        j += 1;
        ok = true;
        if (isPunct2(tokens[j], ",")) {
          j += 1;
          if (isPunct2(tokens[j], "*") && isIdent2(tokens[j + 1], "as") && isIdent2(tokens[j + 2])) {
            j += 3;
          } else if (isPunct2(tokens[j], "{")) {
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
      if (ok && isIdent2(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "import-type" : "import-statement");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i, mayHoldText);
      if (unknown !== undefined)
        add(unknown, "unknown-form");
      continue;
    }
    if (isIdent2(tok, "export")) {
      let j = i + 1;
      let statementTypeOnly = false;
      if (isIdent2(tokens[j], "type") && (isPunct2(tokens[j + 1], "*") || isPunct2(tokens[j + 1], "{"))) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct2(tokens[j], "*")) {
        j += 1;
        if (isIdent2(tokens[j], "as") && (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string")) {
          j += 2;
        }
        ok = true;
      } else if (isPunct2(tokens[j], "{")) {
        const parsed = parseNamedSpecifiers(tokens, j);
        if (parsed !== undefined) {
          j = parsed.next;
          allTypeOnly = statementTypeOnly || parsed.allTypeOnly;
          ok = true;
        }
      }
      const specTok = tokens[j + 1];
      if (ok && isIdent2(tokens[j], "from") && specTok?.kind === "string") {
        add(specTok.value, allTypeOnly ? "export-type" : "export-from");
        i = j + 1;
        continue;
      }
      const unknown = unknownFormSpecifier(tokens, i, mayHoldText);
      if (unknown !== undefined)
        add(unknown, "unknown-form");
    }
  }
  return [...bySpecifier.entries()].map(([specifier, kind]) => ({
    specifier,
    kind
  }));
}
function extractExportTarget(val) {
  if (Predicate7.isString(val))
    return val;
  if (isRecord8(val)) {
    for (const key of ["bun", "types", "import", "default"]) {
      const found = extractExportTarget(val[key]);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function extractWorkspacePatterns(pkgJson) {
  if (!isRecord8(pkgJson))
    return [];
  const raw = pkgJson["workspaces"];
  if (Array.isArray(raw)) {
    return raw.filter(Predicate7.isString);
  }
  if (isRecord8(raw) && Array.isArray(raw["packages"])) {
    return raw["packages"].filter(Predicate7.isString);
  }
  return [];
}
function collectCandidatePackageDirs(root, currentDir, out) {
  let entries;
  try {
    entries = fs5.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink())
      continue;
    if (DEFAULT_EXCLUDED_DIRS.has(entry.name))
      continue;
    const full = path9.join(currentDir, entry.name);
    const rel = normPosix(path9.relative(root, full));
    if (isFileSync(path9.join(full, "package.json"))) {
      out.push(rel);
    }
    collectCandidatePackageDirs(root, full, out);
  }
}
function matchWorkspacePatterns(candidateDirs, patterns) {
  const positives = [];
  const negatives = [];
  for (const raw of patterns) {
    const trimmed = raw.trim();
    if (trimmed.length === 0)
      continue;
    if (trimmed.startsWith("!")) {
      negatives.push(normPosix(trimmed.slice(1)));
    } else {
      positives.push(normPosix(trimmed));
    }
  }
  if (positives.length === 0)
    return [];
  const matched = new Set;
  for (const dirRel of candidateDirs) {
    const included = positives.some((pat) => dirRel === pat || path9.posix.matchesGlob(dirRel, pat));
    if (!included)
      continue;
    const excluded = negatives.some((pat) => dirRel === pat || path9.posix.matchesGlob(dirRel, pat));
    if (!excluded) {
      matched.add(dirRel);
    }
  }
  return [...matched].sort();
}
function discoverWorkspaces(root) {
  const pkgPath = path9.join(root, "package.json");
  if (!isFileSync(pkgPath))
    return [];
  const rootPkgRes = readJsoncSync(pkgPath);
  if (Result11.isFailure(rootPkgRes))
    return [];
  const patterns = extractWorkspacePatterns(rootPkgRes.success);
  if (patterns.length === 0)
    return [];
  const candidateDirs = [];
  collectCandidatePackageDirs(root, root, candidateDirs);
  const dirs = matchWorkspacePatterns(candidateDirs, patterns);
  const rawPackages = [];
  for (const dirRel of dirs) {
    const parsed = readJsoncSync(path9.join(root, dirRel, "package.json"));
    if (Result11.isSuccess(parsed) && isRecord8(parsed.success)) {
      rawPackages.push({ dirRel, pkg: parsed.success });
    }
  }
  const wsNames = new Set;
  for (const { pkg } of rawPackages) {
    if (Predicate7.isString(pkg["name"]) && pkg["name"].length > 0) {
      wsNames.add(pkg["name"]);
    }
  }
  const workspaces = [];
  for (const { dirRel, pkg } of rawPackages) {
    const name = pkg["name"];
    if (!Predicate7.isString(name) || name.length === 0)
      continue;
    const entryFilesRel = new Set;
    const exportSubpaths = new Map;
    const wildcardExports = [];
    const addExportMapping = (subpath, relTarget) => {
      const fullSpec = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      if (fullSpec.includes("*") && relTarget.includes("*")) {
        const starIdx = fullSpec.indexOf("*");
        wildcardExports.push({
          prefix: fullSpec.slice(0, starIdx),
          suffix: fullSpec.slice(starIdx + 1),
          targetTemplate: normPosix(path9.posix.join(dirRel, relTarget))
        });
        return;
      }
      const absTarget = path9.join(root, dirRel, relTarget);
      const resolved = resolveFileCandidate(root, absTarget) ?? normPosix(path9.posix.join(dirRel, relTarget));
      entryFilesRel.add(resolved);
      exportSubpaths.set(fullSpec, resolved);
    };
    const rawExports = pkg["exports"];
    if (Predicate7.isString(rawExports)) {
      addExportMapping(".", rawExports);
    } else if (isRecord8(rawExports)) {
      const entries = Object.entries(rawExports);
      const hasSubpathKeys = entries.some(([key]) => key.startsWith("."));
      if (hasSubpathKeys) {
        for (const [sub, target] of entries) {
          if (!sub.startsWith("."))
            continue;
          const relTarget = extractExportTarget(target);
          if (relTarget !== undefined) {
            addExportMapping(sub, relTarget);
          }
        }
      } else {
        const relTarget = extractExportTarget(rawExports);
        if (relTarget !== undefined) {
          addExportMapping(".", relTarget);
        }
      }
    } else {
      const entry = resolveFolder(root, path9.join(root, dirRel));
      if (Predicate7.isString(pkg["main"])) {
        addExportMapping(".", pkg["main"]);
      } else if (entry !== undefined) {
        addExportMapping(".", path9.posix.relative(dirRel, entry));
      }
      if (entry !== undefined)
        entryFilesRel.add(entry);
    }
    const allowedWorkspaceDeps = new Set;
    for (const depField of ["dependencies", "peerDependencies"]) {
      const depMap = pkg[depField];
      if (!isRecord8(depMap))
        continue;
      for (const depName of Object.keys(depMap)) {
        if (wsNames.has(depName)) {
          allowedWorkspaceDeps.add(depName);
        }
      }
    }
    workspaces.push({
      dirRel,
      name,
      entryFilesRel,
      exportSubpaths,
      wildcardExports,
      allowedWorkspaceDeps
    });
  }
  workspaces.sort((a, b) => b.dirRel.length - a.dirRel.length || a.dirRel.localeCompare(b.dirRel));
  return workspaces;
}
function loadTsconfigPaths(root) {
  const tcPath = path9.join(root, "tsconfig.json");
  if (!isFileSync(tcPath))
    return [];
  const parsed = readJsoncSync(tcPath);
  if (Result11.isFailure(parsed) || !isRecord8(parsed.success))
    return [];
  const compilerOptions = parsed.success["compilerOptions"];
  if (!isRecord8(compilerOptions))
    return [];
  const baseUrl = Predicate7.isString(compilerOptions["baseUrl"]) ? compilerOptions["baseUrl"] : ".";
  const rawPaths = compilerOptions["paths"];
  if (!isRecord8(rawPaths))
    return [];
  const mappings = [];
  for (const [alias, rawTargets] of Object.entries(rawPaths)) {
    if (!Array.isArray(rawTargets))
      continue;
    const targets = rawTargets.filter(Predicate7.isString);
    if (targets.length > 0) {
      mappings.push({ alias, targets, baseUrl });
    }
  }
  mappings.sort((a, b) => {
    const aWild = a.alias.includes("*") ? 1 : 0;
    const bWild = b.alias.includes("*") ? 1 : 0;
    if (aWild !== bWild)
      return aWild - bWild;
    return b.alias.length - a.alias.length || a.alias.localeCompare(b.alias);
  });
  return mappings;
}
function resolveViaTsconfigPaths(root, specifier, mappings) {
  for (const mapping of mappings) {
    const starIdx = mapping.alias.indexOf("*");
    if (starIdx === -1) {
      if (specifier !== mapping.alias)
        continue;
      for (const target of mapping.targets) {
        const candidateAbs = path9.resolve(root, mapping.baseUrl, target);
        const resolved = resolveFileCandidate(root, candidateAbs);
        if (resolved !== undefined)
          return resolved;
      }
      continue;
    }
    const prefix = mapping.alias.slice(0, starIdx);
    const suffix = mapping.alias.slice(starIdx + 1);
    if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) {
      continue;
    }
    const matched = specifier.slice(prefix.length, suffix.length === 0 ? undefined : specifier.length - suffix.length);
    for (const target of mapping.targets) {
      const substituted = target.replace("*", matched);
      const candidateAbs = path9.resolve(root, mapping.baseUrl, substituted);
      const resolved = resolveFileCandidate(root, candidateAbs);
      if (resolved !== undefined)
        return resolved;
    }
  }
  return;
}
function walkSources(dir, excludeDirs, includeTests) {
  const out = [];
  let entries;
  try {
    entries = fs5.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue;
    const full = path9.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name) || isNestedCheckout(full))
        continue;
      if (!includeTests && (entry.name === "tests" || entry.name === "test" || entry.name === "__tests__")) {
        continue;
      }
      out.push(...walkSources(full, excludeDirs, includeTests));
    } else if (entry.isFile() && SOURCE_FILE_RE2.test(entry.name)) {
      if (entry.name.endsWith(".d.ts") || entry.name.endsWith(".d.mts") || entry.name.endsWith(".d.cts")) {
        continue;
      }
      if (!includeTests && (TEST_OR_DECL_RE.test(entry.name) || entry.name === "testing.ts")) {
        continue;
      }
      out.push(full);
    }
  }
  return out;
}
function compareCodepoints(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}
function canonicalizeCycle(loopNodes) {
  const unique = loopNodes.length > 1 && loopNodes[0] === loopNodes.at(-1) ? loopNodes.slice(0, -1) : [...loopNodes];
  if (unique.length === 0) {
    return { key: "", nodes: [] };
  }
  let minIdx = 0;
  for (let i = 1;i < unique.length; i += 1) {
    if (compareCodepoints(unique[i] ?? "", unique[minIdx] ?? "") < 0) {
      minIdx = i;
    }
  }
  const rotated = [
    ...unique.slice(minIdx),
    ...unique.slice(0, minIdx),
    unique[minIdx] ?? ""
  ];
  return {
    key: rotated.join(" -> "),
    nodes: rotated
  };
}
function findCyclicSccs(adjacency) {
  const nodes = [...adjacency.keys()].sort();
  let nextIndex = 0;
  const indices = new Map;
  const lowlink = new Map;
  const onStack = new Set;
  const stack = [];
  const sccs = [];
  const strongConnect = (v) => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);
    for (const w of adjacency.get(v) ?? []) {
      if (!adjacency.has(w))
        continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(v, Math.min(lowlink.get(v) ?? nextIndex, lowlink.get(w) ?? nextIndex));
      } else if (onStack.has(w)) {
        lowlink.set(v, Math.min(lowlink.get(v) ?? nextIndex, indices.get(w) ?? nextIndex));
      }
    }
    if (lowlink.get(v) === indices.get(v)) {
      const component = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined)
          break;
        onStack.delete(w);
        component.push(w);
        if (w === v)
          break;
      }
      const isSelfLoop = component.length === 1 && (adjacency.get(v) ?? []).includes(v);
      if (component.length > 1 || isSelfLoop) {
        const sortedNodes = component.sort();
        sccs.push({
          key: sortedNodes.join(" | "),
          nodes: sortedNodes
        });
      }
    }
  };
  for (const node of nodes) {
    if (!indices.has(node)) {
      strongConnect(node);
    }
  }
  sccs.sort((a, b) => compareCodepoints(a.key, b.key));
  return sccs;
}
function findElementaryCycles(adjacency, sccs) {
  const byKey = new Map;
  for (const scc of sccs) {
    const sccNodes = scc.nodes;
    let foundInScc = 0;
    for (let startIdx = 0;startIdx < sccNodes.length; startIdx += 1) {
      if (foundInScc >= MAX_CYCLES_PER_SCC)
        break;
      const start = sccNodes[startIdx];
      if (start === undefined)
        continue;
      const allowed = new Set(sccNodes.slice(startIdx));
      const pathStack = [];
      const blocked = new Set;
      const blockMap = new Map;
      const unblock = (u) => {
        blocked.delete(u);
        const deps = blockMap.get(u);
        if (deps !== undefined) {
          blockMap.delete(u);
          for (const w of deps) {
            if (blocked.has(w)) {
              unblock(w);
            }
          }
        }
      };
      const circuit = (v) => {
        if (foundInScc >= MAX_CYCLES_PER_SCC)
          return false;
        let foundCycle = false;
        pathStack.push(v);
        blocked.add(v);
        const neighbors = adjacency.get(v) ?? [];
        for (const w of neighbors) {
          if (foundInScc >= MAX_CYCLES_PER_SCC)
            break;
          if (!allowed.has(w))
            continue;
          if (w === start) {
            const cycle = canonicalizeCycle([...pathStack, start]);
            if (!byKey.has(cycle.key)) {
              byKey.set(cycle.key, cycle);
              foundInScc += 1;
            }
            foundCycle = true;
          } else if (!blocked.has(w)) {
            if (circuit(w)) {
              foundCycle = true;
            }
          }
        }
        if (foundCycle) {
          unblock(v);
        } else {
          for (const w of neighbors) {
            if (!allowed.has(w))
              continue;
            let deps = blockMap.get(w);
            if (deps === undefined) {
              deps = new Set;
              blockMap.set(w, deps);
            }
            deps.add(v);
          }
        }
        pathStack.pop();
        return foundCycle;
      };
      circuit(start);
    }
  }
  return [...byKey.values()].sort((a, b) => compareCodepoints(a.key, b.key));
}
function makeViolationKey(rule, from, to, specifier) {
  return `[${rule}] ${from} -> ${to} (${specifier})`;
}
var checkModuleBoundaries = Effect9.fn("checkModuleBoundaries")(function* (rootInput, options = {}) {
  const root = path9.resolve(rootInput);
  if (!fs5.existsSync(root)) {
    return yield* new ModuleBoundaryError({
      message: `Target directory does not exist: ${root}`
    });
  }
  const config = options.config ?? {};
  const runtimeOnly = options.runtimeOnly ?? config.runtimeOnly ?? false;
  const workspaces = discoverWorkspaces(root);
  const exportSpecToRel = new Map;
  for (const ws of workspaces) {
    for (const [spec, fileRel] of ws.exportSubpaths) {
      exportSpecToRel.set(spec, { ws, fileRel });
    }
  }
  const tsconfigPaths = loadTsconfigPaths(root);
  const scanRoots = config.scanRoots ?? (workspaces.length > 0 ? workspaces.map((w) => w.dirRel).filter((dirRel) => !isInNestedCheckout(root, dirRel)) : ["src", "packages", "apps", "lib"]);
  const excludeDirs = new Set([
    ...DEFAULT_EXCLUDED_DIRS,
    ...config.excludeDirs ?? []
  ]);
  const includeTests = config.includeTests ?? false;
  const enforceDag = config.enforcePackageJsonDag ?? true;
  const enforceEncap = config.enforceEntrypointEncapsulation ?? true;
  const enforceAcyclic = config.enforceAcyclic ?? true;
  const forbiddenMap = new Map((config.forbidden ?? []).map((r) => [`${r.from}->${r.to}`, r.rule]));
  const fileSet = new Set;
  for (const scanRoot of scanRoots) {
    const absRoot = path9.join(root, scanRoot);
    for (const file of walkSources(absRoot, excludeDirs, includeTests)) {
      fileSet.add(file);
    }
  }
  const files = [...fileSet].sort();
  const workspaceOfFile = (rel) => workspaces.find((w) => inDir(rel, w.dirRel));
  const sortedZones = config.zones === undefined ? [] : Object.entries(config.zones).map(([zone, prefix]) => [zone, normPosix(prefix)]).sort((a, b) => b[1].length - a[1].length || compareCodepoints(a[1], b[1]));
  const zoneOfFile = (rel) => {
    for (const [zone, prefix] of sortedZones) {
      if (inDir(rel, prefix))
        return zone;
    }
    const ws = workspaceOfFile(rel);
    if (ws !== undefined)
      return ws.name;
    return "other";
  };
  const violations = [];
  const seenViolationKeys = new Set;
  const cycleAdjacency = new Map;
  const pushViolation = (rule, from, to, specifier, kind) => {
    const key = makeViolationKey(rule, from, to, specifier);
    if (seenViolationKeys.has(key))
      return;
    seenViolationKeys.add(key);
    violations.push({ key, rule, from, to, specifier, kind });
  };
  for (const absPath of files) {
    const fromRel = normPosix(path9.relative(root, absPath));
    const fromWs = workspaceOfFile(fromRel);
    const fromZone = zoneOfFile(fromRel);
    const src = yield* Effect9.tryPromise({
      try: (signal) => fsp.readFile(absPath, { encoding: "utf8", signal }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    const imports = extractModuleImports(src, fromRel);
    const cycleNeighbors = new Set;
    for (const { specifier, kind } of imports) {
      if (specifier.startsWith("node:") || specifier.startsWith("bun:") || NODE_BUILTINS.has(specifier)) {
        continue;
      }
      if (kind === "unknown-form") {
        pushViolation("unknown-import-form", fromRel, specifier, specifier, kind);
        continue;
      }
      let targetRel;
      let targetWs;
      let viaPackageSpecifier = false;
      let isDeclaredExport = false;
      if (specifier.startsWith(".")) {
        targetRel = resolveFileCandidate(root, path9.resolve(absPath, "..", specifier));
        if (targetRel !== undefined) {
          targetWs = workspaceOfFile(targetRel);
        }
      } else {
        const expMatch = exportSpecToRel.get(specifier);
        if (expMatch !== undefined) {
          targetRel = expMatch.fileRel;
          targetWs = expMatch.ws;
          viaPackageSpecifier = true;
          isDeclaredExport = true;
        } else {
          for (const ws of workspaces) {
            for (const pat of ws.wildcardExports) {
              if (specifier.startsWith(pat.prefix) && specifier.endsWith(pat.suffix) && specifier.length >= pat.prefix.length + pat.suffix.length) {
                const matched = specifier.slice(pat.prefix.length, pat.suffix.length === 0 ? undefined : specifier.length - pat.suffix.length);
                const relCand = pat.targetTemplate.replace("*", matched);
                const resolved = resolveFileCandidate(root, path9.join(root, relCand));
                if (resolved !== undefined) {
                  targetRel = resolved;
                  targetWs = ws;
                  viaPackageSpecifier = true;
                  isDeclaredExport = true;
                  break;
                }
              }
            }
            if (targetRel !== undefined)
              break;
          }
          if (targetRel === undefined) {
            for (const ws of workspaces) {
              if (specifier.startsWith(`${ws.name}/`)) {
                const sub = specifier.slice(ws.name.length + 1);
                targetWs = ws;
                viaPackageSpecifier = true;
                isDeclaredExport = false;
                targetRel = resolveFileCandidate(root, path9.join(root, ws.dirRel, sub)) ?? normPosix(path9.posix.join(ws.dirRel, sub));
                break;
              }
            }
          }
          if (targetRel === undefined) {
            const aliasTarget = resolveViaTsconfigPaths(root, specifier, tsconfigPaths);
            if (aliasTarget !== undefined) {
              targetRel = aliasTarget;
              targetWs = workspaceOfFile(aliasTarget);
              viaPackageSpecifier = true;
              isDeclaredExport = targetWs === undefined || targetWs.entryFilesRel.has(aliasTarget);
            }
          }
        }
      }
      if (targetRel === undefined)
        continue;
      if (!runtimeOnly || isRuntimeKind(kind)) {
        cycleNeighbors.add(targetRel);
      }
      if (enforceEncap && targetWs !== undefined && fromWs?.name !== targetWs.name) {
        if (!viaPackageSpecifier || !isDeclaredExport) {
          pushViolation("no-deep-internal-import", fromRel, targetRel, specifier, kind);
        }
      }
      if (enforceDag && fromWs !== undefined && targetWs !== undefined && fromWs.name !== targetWs.name) {
        if (!fromWs.allowedWorkspaceDeps.has(targetWs.name)) {
          pushViolation("no-cross-seam-leak", fromRel, targetRel, specifier, kind);
        }
      }
      const toZone = zoneOfFile(targetRel);
      const explicitRule = forbiddenMap.get(`${fromZone}->${toZone}`);
      if (explicitRule !== undefined) {
        pushViolation(explicitRule, fromRel, targetRel, specifier, kind);
      }
    }
    cycleAdjacency.set(fromRel, [...cycleNeighbors].sort());
  }
  violations.sort((a, b) => compareCodepoints(a.key, b.key));
  const sccs = enforceAcyclic ? findCyclicSccs(cycleAdjacency) : [];
  const cycles = enforceAcyclic ? findElementaryCycles(cycleAdjacency, sccs) : [];
  let ratchet;
  if (options.baselinePath !== undefined) {
    const resolvedBaseline = path9.resolve(options.baselinePath);
    const baselineRaw = readJsoncSync(resolvedBaseline);
    if (Result11.isFailure(baselineRaw)) {
      return yield* new ModuleBoundaryError({
        message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`
      });
    }
    const baselineDecoded = decodeBaselineFile(baselineRaw.success);
    if (Result11.isFailure(baselineDecoded)) {
      return yield* new ModuleBoundaryError({
        message: `Invalid baseline schema in ${resolvedBaseline}: ${baselineDecoded.failure.message}`
      });
    }
    const baselineViolationSet = new Set(baselineDecoded.success.violations);
    const baselineCycleSet = new Set(baselineDecoded.success.cycles);
    const currentViolationSet = new Set(violations.map((v) => v.key));
    const currentCycleSet = new Set(cycles.map((c) => c.key));
    const newViolations = violations.filter((v) => !baselineViolationSet.has(v.key));
    const newCycles = cycles.filter((c) => !baselineCycleSet.has(c.key));
    const staleViolations = [...baselineViolationSet].filter((k) => !currentViolationSet.has(k)).sort();
    const staleCycles = [...baselineCycleSet].filter((k) => !currentCycleSet.has(k)).sort();
    ratchet = {
      baselinePath: resolvedBaseline,
      newViolations,
      newCycles,
      staleViolations,
      staleCycles
    };
  }
  const failed = ratchet !== undefined ? ratchet.newViolations.length > 0 || ratchet.newCycles.length > 0 : violations.length > 0 || cycles.length > 0;
  const report = {
    root,
    filesScanned: files.length,
    workspacesDetected: workspaces.length,
    runtimeOnly,
    violations,
    sccs,
    cycles,
    ratchet,
    exitCode: failed ? 1 : 0
  };
  return report;
});
function formatModuleBoundaryReport(report) {
  const lines = [];
  const modeLabel = report.runtimeOnly ? "runtime-only" : "all-edges";
  if (report.ratchet !== undefined) {
    const r = report.ratchet;
    if (r.newViolations.length === 0 && r.newCycles.length === 0) {
      lines.push(`PASS module-boundaries (${String(report.filesScanned)} files, ${String(report.workspacesDetected)} workspaces, ${modeLabel}, 0 new violations, 0 new cycles; baseline=${r.baselinePath})`);
    } else {
      for (const v of r.newViolations) {
        lines.push(`FAIL [${v.rule}] ${v.from} -> ${v.to} (via "${v.specifier}", ${v.kind})`);
      }
      for (const c of r.newCycles) {
        lines.push(`FAIL [no-circular-dependency] ${c.key}`);
      }
    }
    if (r.staleViolations.length > 0 || r.staleCycles.length > 0) {
      lines.push(`INFO baseline can be tightened (${String(r.staleViolations.length)} resolved violation(s), ${String(r.staleCycles.length)} resolved cycle(s)) via --update-baseline.`);
    }
    return lines.join(`
`);
  }
  if (report.violations.length === 0 && report.cycles.length === 0) {
    lines.push(`PASS module-boundaries (${String(report.filesScanned)} files, ${String(report.workspacesDetected)} workspaces, ${modeLabel}, 0 violations, 0 cycles, 0 SCCs)`);
    return lines.join(`
`);
  }
  for (const v of report.violations) {
    lines.push(`FAIL [${v.rule}] ${v.from} -> ${v.to} (via "${v.specifier}", ${v.kind})`);
  }
  for (const scc of report.sccs) {
    lines.push(`SCC  [cyclic-scc] ${scc.key}`);
  }
  for (const c of report.cycles) {
    lines.push(`FAIL [no-circular-dependency] ${c.key}`);
  }
  return lines.join(`
`);
}
function makeBaselineSnapshot(report) {
  return {
    version: 1,
    violations: report.violations.map((v) => v.key),
    cycles: report.cycles.map((c) => c.key),
    sccs: report.sccs.map((s) => s.key)
  };
}
var MODULE_BOUNDARIES_USAGE = [
  "Usage:",
  "  effect-boundaries [options] [dir]",
  "  effect-config module-boundaries [options] [dir]",
  "",
  "Check workspace entry-point encapsulation, package.json DAG seams, and circular dependencies.",
  "",
  "Options:",
  "  --config <path>            Path to boundaries.config.json (auto-detected at <dir>/boundaries.config.json)",
  "  --runtime-only             Ignore type-only import/export edges during cycle detection",
  "  --baseline <path>          Fail only on violations or cycles not present in the baseline JSON file",
  "  --write-baseline <path>    Write current violations, cycles, and SCCs to a baseline JSON file",
  "  --update-baseline <path>   Prune resolved entries from an existing baseline (fails on new regressions)",
  "  --json                     Output machine-readable JSON",
  "  --strict                   Exit with code 1 when any unbaselined violation or cycle exists (default behavior; accepted for parity)",
  "  -h, --help                 Show this help message"
].join(`
`);
function parseModuleBoundariesArgs(argv) {
  let root = ".";
  let configPath;
  let baselinePath;
  let writeBaselinePath;
  let updateBaselinePath;
  let runtimeOnly = false;
  let json = false;
  let strict = false;
  let help = false;
  let error;
  let seenRoot = false;
  for (let i = 0;i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined)
      break;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--runtime-only") {
      runtimeOnly = true;
    } else if (arg === "--config" || arg === "--baseline" || arg === "--write-baseline" || arg === "--update-baseline") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        error = `${arg} requires a file path.`;
        break;
      }
      if (arg === "--config")
        configPath = value;
      else if (arg === "--baseline")
        baselinePath = value;
      else if (arg === "--write-baseline")
        writeBaselinePath = value;
      else
        updateBaselinePath = value;
      i += 1;
    } else if (arg.startsWith("-")) {
      error = `Unknown option: ${arg}`;
      break;
    } else if (!seenRoot) {
      root = arg;
      seenRoot = true;
    } else {
      error = `Unexpected extra positional argument: ${arg}`;
      break;
    }
  }
  return {
    root,
    configPath,
    baselinePath,
    writeBaselinePath,
    updateBaselinePath,
    runtimeOnly,
    json,
    strict,
    help,
    error
  };
}
var runModuleBoundariesCli = Effect9.fn("runModuleBoundariesCli")(function* (argv) {
  const parsed = parseModuleBoundariesArgs(argv);
  if (parsed.help) {
    yield* Console2.log(MODULE_BOUNDARIES_USAGE);
    return 0;
  }
  if (parsed.error !== undefined) {
    yield* Console2.error(`Error: ${parsed.error}

${MODULE_BOUNDARIES_USAGE}`);
    return 2;
  }
  const resolvedRoot = path9.resolve(parsed.root);
  const defaultCfgPath = path9.join(resolvedRoot, "boundaries.config.json");
  const effectiveCfgPath = parsed.configPath !== undefined ? path9.resolve(parsed.configPath) : isFileSync(defaultCfgPath) ? defaultCfgPath : undefined;
  let config = {};
  if (effectiveCfgPath !== undefined) {
    const rawCfg = readJsoncSync(effectiveCfgPath);
    if (Result11.isFailure(rawCfg)) {
      yield* Console2.error(`Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`);
      return 2;
    }
    const decoded = decodeBoundaryConfig(rawCfg.success);
    if (Result11.isFailure(decoded)) {
      yield* Console2.error(`Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`);
      return 2;
    }
    config = decoded.success;
  }
  const effectiveBaseline = parsed.baselinePath ?? (parsed.updateBaselinePath !== undefined && isFileSync(path9.resolve(parsed.updateBaselinePath)) ? parsed.updateBaselinePath : undefined);
  const report = yield* checkModuleBoundaries(resolvedRoot, {
    config,
    runtimeOnly: parsed.runtimeOnly ? true : undefined,
    strict: parsed.strict,
    baselinePath: effectiveBaseline
  });
  if (parsed.writeBaselinePath !== undefined) {
    const target = path9.resolve(parsed.writeBaselinePath);
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect9.tryPromise({
      try: () => fsp.mkdir(path9.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect9.tryPromise({
      try: (signal) => fsp.writeFile(target, `${JSON.stringify(snapshot, null, 2)}
`, {
        encoding: "utf8",
        signal
      }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    if (parsed.json) {
      yield* Console2.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console2.log(`Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
    }
    return 0;
  }
  if (parsed.updateBaselinePath !== undefined) {
    const target = path9.resolve(parsed.updateBaselinePath);
    if (report.exitCode !== 0) {
      if (parsed.json) {
        yield* Console2.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console2.error(formatModuleBoundaryReport(report));
      }
      return report.exitCode;
    }
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect9.tryPromise({
      try: () => fsp.mkdir(path9.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect9.tryPromise({
      try: (signal) => fsp.writeFile(target, `${JSON.stringify(snapshot, null, 2)}
`, {
        encoding: "utf8",
        signal
      }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    if (parsed.json) {
      yield* Console2.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console2.log(`Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
    }
    return 0;
  }
  if (parsed.json) {
    yield* Console2.log(JSON.stringify(report, null, 2));
  } else if (report.exitCode === 0) {
    yield* Console2.log(formatModuleBoundaryReport(report));
  } else {
    yield* Console2.error(formatModuleBoundaryReport(report));
  }
  return report.exitCode;
});

// src/ratchet.ts
import { spawnSync as spawnSync3 } from "node:child_process";
import * as fs8 from "node:fs";
import * as path12 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
import { Console as Console4, Effect as Effect11, Result as Result13, Schema as Schema13 } from "effect";
// oxlint/ratchet.json
var ratchet_default = {
  plugins: ["effecttsgo"],
  jsPlugins: [
    {
      name: "anti-slop",
      specifier: "../dist/anti-slop/index.js"
    }
  ],
  categories: {
    correctness: "off"
  },
  options: {
    typeAware: true
  },
  rules: {
    "effecttsgo/async-function": "error",
    "anti-slop/no-throw-outside-try": "error",
    "anti-slop/require-effect": "error"
  }
};

// src/checks.ts
import * as fs6 from "node:fs";
import * as path10 from "node:path";
import { Console as Console3, Effect as Effect10, Result as Result12, Schema as Schema12 } from "effect";
var CHECKS_FILE2 = ".effect-checks.json";
var Globs2 = Schema12.Array(Schema12.NonEmptyString.check(Schema12.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig2 = Schema12.Struct({
  $schema: Schema12.optional(Schema12.String),
  checks: Schema12.Array(Schema12.Struct({
    name: Schema12.NonEmptyString,
    paths: Globs2,
    run: Schema12.optional(Schema12.NonEmptyString)
  })),
  ignore: Schema12.optional(Globs2)
});
var GLOBAL2 = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches2(globs) {
  return (file) => globs.some((glob) => path10.posix.matchesGlob(file, glob));
}
var decodeConfig2 = Schema12.decodeUnknownResult(ChecksConfig2, {
  onExcessProperty: "error"
});
function parseChecks2(text) {
  return Result12.mapError(Result12.flatMap(parseJsonc(text), (value) => Result12.mapError(decodeConfig2(value), (error) => error.message)), (message) => `${CHECKS_FILE2}: ${message}`);
}
function findDeadGlobs2(config, files) {
  const names = config.checks.map(({ name }) => name);
  return [
    ...config.checks.flatMap(({ name, paths }) => paths.filter((glob) => !files.some(matches2([glob]))).map((glob) => `${name} lists ${glob}, which matches no file`)),
    ...names.filter((name, index) => names.indexOf(name) !== index).map((name) => `two checks are called ${name}`)
  ];
}
function selectAll2(config, reason) {
  return {
    reasons: new Map(config.checks.map(({ name }) => [name, reason])),
    everything: true
  };
}
function selectChecks2(config, changed) {
  const shared = changed.find((file) => GLOBAL2.test(file));
  if (shared !== undefined)
    return selectAll2(config, `${shared} changed`);
  const known = matches2([
    ...config.ignore ?? [],
    ...config.checks.flatMap(({ paths }) => paths)
  ]);
  const unknown = changed.find((file) => !known(file));
  if (unknown !== undefined) {
    return selectAll2(config, `${unknown} changed, and neither a check nor "ignore" lists it`);
  }
  const reasons = new Map;
  for (const { name, paths } of config.checks) {
    const file = changed.find(matches2(paths));
    if (file !== undefined)
      reasons.set(name, `${file} changed`);
  }
  return { reasons, everything: false };
}
var forkPoint2 = (place, revision) => Result12.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
var branchBase2 = (place) => Result12.orElse(forkPoint2(place, "origin/HEAD"), () => forkPoint2(place, "origin/main"));
function findBase2(place, { all, base }) {
  if (all)
    return Result12.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place))
      return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result12.fail(`a ${event} run checks everything`);
    }
  }
  return base === undefined ? branchBase2(place) : forkPoint2(place, base);
}
var runChecks2 = Effect10.fn("runChecks")(function* (place, options) {
  const file = path10.join(place.cwd, CHECKS_FILE2);
  if (!fs6.existsSync(file)) {
    yield* Console3.log(`No ${CHECKS_FILE2}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect10.fromResult(Result12.mapError(parseChecks2(fs6.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const tracked = yield* Effect10.fromResult(Result12.mapError(git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), (message) => new CiError({ message })));
  const present = tracked.split("\x00").filter((name) => name !== "" && fs6.existsSync(path10.join(place.cwd, name)));
  const dead = findDeadGlobs2(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE2}: ${dead.join("; ")}`
    });
  }
  const base = findBase2(place, options);
  const changed = Result12.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result12.isSuccess(changed) ? selectChecks2(config, changed.success) : selectAll2(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console3.log(reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`);
  }
  appendToActions(place, "GITHUB_OUTPUT", `checks=${JSON.stringify([...selected.reasons.keys()])}`);
  if (options.list)
    return 0;
  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result12.getOrElse(base, () => "")
  };
  for (const { name, run } of config.checks) {
    if (!selected.reasons.has(name))
      continue;
    if (run === undefined) {
      yield* Console3.log(`
${name} has no command here. Its own job runs it.`);
      continue;
    }
    yield* Console3.log(`
${name}: ${run}`);
    const exitCode = runShell({ ...place, env }, run);
    if (exitCode !== 0) {
      yield* Console3.error(`The check ${name} failed.`);
      return exitCode;
    }
  }
  return 0;
});

// src/effect-tsgo-env.ts
import * as fs7 from "node:fs";
import { createRequire as createRequire2 } from "node:module";
import * as path11 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function isRecord9(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var TOOLCHAIN_PACKAGES2 = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
];
function addUniqueDir2(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && fs7.existsSync(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules2(pkgRoot) {
  const realPkgRoot = fs7.realpathSync(pkgRoot);
  const candidates = [
    path11.join(realPkgRoot, "node_modules"),
    path11.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs7.existsSync(path11.join(dir, "oxlint")) || fs7.existsSync(path11.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES2) {
      const pkgDir = path11.join(dir, ...pkg.split("/"));
      if (!fs7.existsSync(pkgDir))
        continue;
      const realPkgDir = fs7.realpathSync(pkgDir);
      const nestedNodeModules = path11.join(realPkgDir, "node_modules");
      addUniqueDir2(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path11.dirname(path11.dirname(realPkgDir)) : path11.dirname(realPkgDir);
      if (path11.basename(parentNodeModules) === "node_modules") {
        addUniqueDir2(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot2(pkgRoot, cwd) {
  const realCwd = fs7.realpathSync(cwd);
  const realPkgRoot = fs7.realpathSync(pkgRoot);
  const sep = path11.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path11.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path11.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath2(existing, bundledDirs, delimiter = path11.delimiter) {
  const parts = existing === undefined || existing.length === 0 ? [] : existing.split(delimiter).filter((entry) => entry.length > 0);
  for (const dir of bundledDirs) {
    if (dir.length > 0 && !parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return parts.length === 0 ? undefined : parts.join(delimiter);
}
function prependRuntimeOption2(existing, option, marker) {
  if (existing === undefined || existing.trim().length === 0) {
    return option;
  }
  if (existing.includes(marker)) {
    return existing;
  }
  return `${option} ${existing}`;
}
function extractEffectTsgoBin2(pkgJson) {
  if (!isRecord9(pkgJson)) {
    throw new Error("@effect/tsgo/package.json root must be a JSON object.");
  }
  const bin = pkgJson["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    return bin;
  }
  if (isRecord9(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function bundledEffectTsgo2(options) {
  const here = path11.dirname(fileURLToPath2(options.entryUrl));
  const pkgRoot = path11.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules2(pkgRoot);
  const projectRoot = resolveProjectRoot2(pkgRoot, cwd);
  const requireFromHere = createRequire2(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path11.resolve(path11.dirname(tsgoPkgJsonPath), extractEffectTsgoBin2(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath2(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path11.join(here, "effect-tsgo-guard.cjs"),
    path11.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs7.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path11.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption2(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption2(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv
  };
}

// src/ratchet.ts
var RATCHET_FILE = ".effect-ratchet.json";
var NEVER_COUNTED = [
  "**/*.d.ts",
  "**/*.{test,spec}.*",
  "**/{test,tests,__tests__,e2e}/**",
  "**/{dist,node_modules}/**"
];

class RatchetError extends Schema13.TaggedError()("RatchetError", { message: Schema13.String }) {
}
var TURNED_OFF = "rule-turned-off";
var RULES = new Set(Object.keys(ratchet_default.rules).map((name) => name.replace(/^.*\//u, "")));
var DIAGNOSTICS = new Set([...RULES].map((name) => name.replaceAll("-", "")));
var Count = Schema13.Int.check(Schema13.isGreaterThan(0));
var Counts = Schema13.Record(Schema13.String, Schema13.Record(Schema13.String, Count));
var RatchetFile = Schema13.Struct({
  ignore: Schema13.optionalKey(Schema13.Array(Schema13.String)),
  exempt: Schema13.optionalKey(Schema13.Record(Schema13.String, Schema13.String.check(Schema13.isPattern(/\S/u)))),
  files: Counts
});
var decodeRatchetFile = Schema13.decodeUnknownResult(RatchetFile, {
  onExcessProperty: "error"
});
var decodeReport = Schema13.decodeUnknownResult(Schema13.Struct({
  diagnostics: Schema13.Array(Schema13.Struct({
    code: Schema13.optionalKey(Schema13.String),
    message: Schema13.String,
    filename: Schema13.String,
    labels: Schema13.Array(Schema13.Struct({ span: Schema13.Struct({ line: Schema13.Int }) }))
  }))
}), { onExcessProperty: "ignore" });
var ownText = (cause) => cause instanceof Error ? cause.message : String(cause);
var RULE_NAME = /^@?[a-z][\w-]*(?:\/[a-z][\w-]*)*$/iu;
var isRatchetRule = (word) => RULES.has(word.replace(/^.*\//u, ""));
var isOtherRule = (word) => RULE_NAME.test(word) && !word.includes("--") && !isRatchetRule(word);
function hidingComments(text) {
  const lint = /(?:\/\/|\/\*)[\s*]*(?:oxlint|eslint)-disable(?:-next-line|-line)?(?![\w-])/gu;
  const linted = [...text.matchAll(lint)].flatMap(({ 0: start, index }) => {
    const end = text.indexOf(start.startsWith("//") ? `
` : "*/", index + start.length);
    const comment = text.slice(index, end === -1 ? undefined : end);
    const names = comment.slice(start.length).split(/\s--+(?:\s|$)/u, 1).join("").trim();
    const own = names.split(String.raw`\n`, 1).join("");
    const hides = names.split(/[\s,]+/u).some(isRatchetRule) || !own.split(/[\s,]+/u).every(isOtherRule);
    return hides ? [{ index, comment }] : [];
  });
  const effect = /@effect-diagnostics(?:-next-line)?[ \t][^\n]*/gu;
  const diagnosed = [...text.matchAll(effect)].flatMap(({ 0: comment, index }) => [...comment.matchAll(/([\w*]+):(?:off|skip-file)\b/giu)].some(([, name = ""]) => name === "*" || DIAGNOSTICS.has(name.toLowerCase())) ? [{ index, comment }] : []);
  return [...linted, ...diagnosed].sort((a, b) => a.index - b.index).map(({ index, comment }) => ({
    line: text.slice(0, index).split(`
`).length,
    comment: comment.replace(/\s+/gu, " ").trim()
  }));
}
var ruleName = (code = "") => /^(?:effecttsgo|anti-slop)\((.+)\)$/u.exec(code)?.[1];
function count(places) {
  const files = {};
  const sorted = [...places].sort((a, b) => compareText(a.file, b.file) || compareText(a.rule, b.rule));
  for (const { file, rule } of sorted) {
    const rules = files[file] ??= {};
    rules[rule] = (rules[rule] ?? 0) + 1;
  }
  return files;
}
var compareText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
function changes(was, now) {
  const files = [...new Set([...Object.keys(was), ...Object.keys(now)])];
  return files.sort(compareText).flatMap((file) => {
    const before = was[file] ?? {};
    const after = now[file] ?? {};
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].sort(compareText).map((rule) => ({
      file,
      rule,
      was: before[rule] ?? 0,
      now: after[rule] ?? 0
    })).filter((change) => change.was !== change.now);
  });
}
function totals(counts) {
  const sums = {};
  for (const rules of Object.values(counts)) {
    for (const [rule, times] of Object.entries(rules)) {
      sums[rule] = (sums[rule] ?? 0) + times;
    }
  }
  return Object.fromEntries(Object.entries(sums).sort(([a, x], [b, y]) => y - x || compareText(a, b)));
}
var parseRatchetFile = (text) => Result13.flatMap(Result13.mapError(parseJsonc(text), String), (value) => Result13.mapError(decodeRatchetFile(value), String));
var readRatchetFile = Effect11.fn("readRatchetFile")(function* (target) {
  if (!(yield* Effect11.sync(() => fs8.existsSync(target))))
    return;
  const decoded = parseRatchetFile(yield* readText(target));
  if (Result13.isFailure(decoded)) {
    return yield* new RatchetError({
      message: `${target} isn't valid: ${decoded.failure}`
    });
  }
  return decoded.success;
});
var packageRoot = path12.resolve(path12.dirname(fileURLToPath3(import.meta.url)), "..");
var runOxlint = Effect11.fn("runOxlint")(function* (dir, env, saved, output) {
  return yield* Effect11.try({
    try: () => {
      const {
        command,
        args,
        cwd,
        env: toolEnv
      } = bundledEffectTsgo2({
        entryUrl: import.meta.url,
        args: [
          "oxlint",
          "--type-aware",
          `--config=${path12.join(packageRoot, "oxlint", "ratchet.json")}`,
          output,
          ...[...NEVER_COUNTED, ...saved.ignore ?? []].map((glob) => `--ignore-pattern=${glob}`),
          "."
        ],
        env,
        cwd: dir
      });
      return spawnSync3(command, args, {
        cwd,
        env: toolEnv,
        encoding: "utf8",
        maxBuffer: 1024 * 1024 * 1024
      });
    },
    catch: (cause) => new RatchetError({ message: `Cannot run Oxlint: ${ownText(cause)}` })
  });
});
var readReport = (stdout) => Result13.flatMap(Result13.mapError(parseJsonc(stdout.slice(Math.max(0, stdout.search(/\{\s*"diagnostics"/u)))), String), (value) => Result13.mapError(decodeReport(value), String));
var unix = (file) => file.replaceAll("\\", "/");
var readText = Effect11.fn("readText")(function* (target) {
  return yield* Effect11.try({
    try: () => fs8.readFileSync(target, "utf8"),
    catch: (cause) => new RatchetError({ message: `Cannot read ${target}: ${ownText(cause)}` })
  });
});
var findFiles = Effect11.fn("findFiles")(function* (dir, env, saved) {
  const run = yield* runOxlint(dir, env, saved, "--debug=files");
  const files = run.stdout.split(/\r?\n/u).filter((file) => file !== "" && fs8.existsSync(path12.join(dir, file))).map(unix);
  if (files.length === 0) {
    return yield* new RatchetError({
      message: `Oxlint found no files to check in ${dir}${run.status === 0 ? ". Does Git ignore the folder?" : `: ${run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000))}`}`
    });
  }
  const exempt = new Set(Object.keys(saved.exempt ?? {}));
  const gone = [...exempt].filter((file) => !files.includes(file));
  if (gone.length > 0) {
    return yield* new RatchetError({
      message: `\`exempt\` in ${RATCHET_FILE} names ${gone.join(", ")}, which the ratchet doesn't check. Remove or repair the path.`
    });
  }
  return files.filter((file) => !exempt.has(file));
});
var findPlaces = Effect11.fn("findPlaces")(function* (dir, env, saved) {
  const files = yield* findFiles(dir, env, saved);
  const places = [];
  for (const file of files) {
    const text = yield* readText(path12.join(dir, file));
    for (const { line, comment } of hidingComments(text)) {
      places.push({
        file,
        rule: TURNED_OFF,
        line,
        message: `\`${comment}\` hides code from the count. Remove it, or list the file with a reason under \`exempt\`.`
      });
    }
  }
  const run = yield* runOxlint(dir, env, saved, "--format=json");
  const report = readReport(run.stdout);
  if (Result13.isFailure(report)) {
    return yield* new RatchetError({
      message: `Oxlint gave no report: ${run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || report.failure)}`
    });
  }
  for (const { code, message, filename, labels } of report.success.diagnostics) {
    const rule = ruleName(code);
    if (rule === undefined) {
      return yield* new RatchetError({
        message: `Oxlint couldn't check ${filename}: ${message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE} when it isn't code of this repository.`
      });
    }
    const file = unix(filename);
    if (saved.exempt?.[file] !== undefined)
      continue;
    places.push({ file, rule, line: labels[0]?.span.line ?? 1, message });
  }
  return places;
});
var findTouched = (dir, env, saved) => {
  const place = { cwd: dir, env };
  const touched = Result13.gen(function* () {
    const base = yield* isPullRequest(place) ? pullRequestBase(place) : branchBase2(place);
    const files = (yield* changedFiles(place, base)).map(unix);
    if (!files.includes(RATCHET_FILE))
      return new Set(files);
    const before = Result13.flatMap(git(place, "show", `${base}:./${RATCHET_FILE}`), parseRatchetFile);
    const counts = Result13.isSuccess(before) ? before.success.files : {};
    return new Set([
      ...files,
      ...changes(counts, saved).map(({ file }) => file)
    ]);
  });
  return Result13.isFailure(touched) ? () => true : (file) => touched.success.has(file);
};
var findParent = (dir) => {
  let current = dir;
  while (!fs8.existsSync(path12.join(current, ".git"))) {
    const parent = path12.dirname(current);
    if (parent === current)
      return;
    current = parent;
    if (fs8.existsSync(path12.join(current, RATCHET_FILE)))
      return current;
  }
  return;
};
var describeChange = ({ file, rule, was, now }) => `  ${file}: ${rule} ${String(was)} -> ${String(now)}`;
var sum = (counts) => Object.values(totals(counts)).reduce((a, b) => a + b, 0);
var describeState = (counts) => `${String(sum(counts))} place(s) in ${String(Object.keys(counts).length)} file(s) are outside Effect`;
var runRatchet = Effect11.fn("runRatchet")(function* (options) {
  const dir = path12.resolve(options.dir);
  const target = path12.join(dir, RATCHET_FILE);
  const saved = yield* readRatchetFile(target);
  if (saved === undefined) {
    const parent = yield* Effect11.sync(() => findParent(dir));
    if (parent !== undefined || !options.write) {
      return yield* new RatchetError({
        message: parent === undefined ? `${target} is missing. Create it with \`effect-config ratchet --write\`.` : `The counts for this folder are in ${parent}. Run the command there.`
      });
    }
  }
  const before = saved ?? { files: {} };
  const places = yield* findPlaces(dir, options.env, before);
  const now = count(places);
  if (options.write) {
    const limit = totals(before.files);
    const risen = Object.entries(totals(now)).filter(([rule, times]) => times > (limit[rule] ?? 0));
    if (saved !== undefined && !options.raise && risen.length > 0) {
      yield* Console4.log([
        "FAIL effect-ratchet: these rules report more than before, so nothing was saved:",
        ...risen.map(([rule, times]) => `  ${rule} ${String(limit[rule] ?? 0)} -> ${String(times)}`),
        "Make the new code an Effect. Use `--raise` only when the rules themselves changed, such as after an update of effect-config."
      ].join(`
`));
      return 1;
    }
    yield* Effect11.try({
      try: () => {
        fs8.writeFileSync(target, `${JSON.stringify({ ...before, files: now }, null, 2)}
`);
      },
      catch: (cause) => new RatchetError({
        message: `Cannot write ${target}: ${ownText(cause)}`
      })
    });
    yield* Console4.log(`Saved ${RATCHET_FILE}: ${describeState(now)}${saved === undefined ? "" : `, before ${String(sum(before.files))}`}.`);
    return 0;
  }
  const different = changes(before.files, now);
  if (different.length === 0) {
    yield* Console4.log(`PASS effect-ratchet: ${describeState(now)}.`);
    return 0;
  }
  const touched = yield* Effect11.sync(() => findTouched(dir, options.env, before.files));
  const rose = different.filter((change) => change.now > change.was);
  const fell = different.filter((change) => change.now < change.was);
  const own = fell.filter(({ file }) => touched(file));
  const others = fell.filter(({ file }) => !touched(file));
  const failed = rose.length > 0 || own.length > 0;
  const lines = [
    `${failed ? "FAIL" : "PASS"} effect-ratchet: ${describeState(now)}.`
  ];
  if (rose.length > 0) {
    lines.push("", `More than ${RATCHET_FILE} allows. Make the new code an Effect with a typed error:`, ...rose.flatMap((change) => [
      describeChange(change),
      ...places.filter(({ file, rule }) => file === change.file && rule === change.rule).map(({ file, line, message }) => `    ${file}:${String(line)} ${message}`)
    ]));
  }
  if (own.length > 0) {
    lines.push("", "Fewer than before. Save the lower numbers with `effect-config ratchet --write`:", ...own.map(describeChange));
  }
  if (others.length > 0) {
    lines.push("", "Also fewer in files that this change doesn't touch. The next `effect-config ratchet --write` saves them:", ...others.map(describeChange));
  }
  yield* Console4.log(lines.join(`
`));
  return failed ? 1 : 0;
});

// src/bin.ts
function parseCliArgs(argv) {
  let command = "doctor";
  let json = false;
  let strict = false;
  let github = false;
  let docs = false;
  let allowPublicGuides = false;
  let maxAgentsBytes;
  let help = false;
  let error;
  const dirs = [];
  let i = 0;
  if (argv[0] === "docs") {
    command = "docs";
    i = 1;
  } else if (argv[0] === "boundaries") {
    command = "boundaries";
    i = 1;
  }
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === undefined)
      break;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      strict = true;
    } else if (arg === "--github") {
      github = true;
    } else if (arg === "--docs") {
      docs = true;
    } else if (arg === "--allow-public-guides") {
      allowPublicGuides = true;
    } else if (arg === "--max-agents-bytes") {
      const next = argv[i + 1];
      const parsedNum = next !== undefined && /^[1-9]\d*$/u.test(next) ? Number(next) : Number.NaN;
      if (!Number.isSafeInteger(parsedNum) || parsedNum <= 0) {
        error = `--max-agents-bytes requires a positive integer (got ${next ?? "nothing"}).`;
        break;
      }
      maxAgentsBytes = parsedNum;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--") {
      for (let j = i + 1;j < argv.length; j += 1) {
        const rest = argv[j];
        if (rest !== undefined)
          dirs.push(rest);
      }
      break;
    } else if (arg.startsWith("-")) {
      error = `Unknown option: ${arg}`;
      break;
    } else {
      dirs.push(arg);
    }
    i += 1;
  }
  return {
    command,
    json,
    strict,
    github,
    docs,
    allowPublicGuides,
    maxAgentsBytes,
    help,
    error,
    dirs
  };
}
var USAGE = [
  "Usage:",
  "  effect-config [options] [dir...]",
  "  effect-config docs [options] [dir...]",
  "  effect-config boundaries [--json] [--strict] [dir...]",
  "  effect-config module-boundaries [options] [dir]",
  "  effect-config ratchet [--write] [--raise] [dir]",
  "  effect-config checks [--base <revision>] [--all] [--list]",
  "  effect-config tsgo <args...>",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift, boundary hygiene, module boundaries, or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, verify-* feature maps, repeated sentences, and pointers into temporary folders (works on any repo)",
  "  boundaries               Audit Effect boundary hygiene (raw JSON.parse, raw throws in Effect, manual Effect.run* in tests, Data.TaggedError, strict-boundaries preset)",
  "  module-boundaries        Check workspace entry-point encapsulation, package.json DAG seams, and circular dependencies with optional baseline ratchets",
  "  ratchet                  Count the code that can fail without being an Effect, and fail when the count in .effect-ratchet.json changes (--write saves a lower count, --raise a higher one)",
  "  checks                   Run the commands in .effect-checks.json whose paths a change touches",
  "  tsgo                     Run the bundled @effect/tsgo CLI with effect-config's bundled toolchain on NODE_PATH",
  "",
  "Options:",
  "  --docs                   Also run Markdown doc checks alongside TypeScript/Effect checks",
  "  --json                   Output machine-readable JSON",
  "  --strict                 Exit with code 1 when warnings or findings are present",
  "  --github                 Audit GitHub branch rulesets and required status checks via gh CLI",
  "  --max-agents-bytes <N>   Override AGENTS.md byte budget (default: 6144)",
  "  --allow-public-guides    Allow docs/guide/ for public Di\xE1taxis documentation",
  "  -h, --help               Show this help message"
].join(`
`);
var runCli = Effect12.fn("effect-doctor")(function* (args) {
  if (args.help) {
    yield* Console5.log(USAGE);
    return 0;
  }
  if (args.error !== undefined) {
    yield* Console5.error(`Error: ${args.error}

${USAGE}`);
    return 2;
  }
  if (args.command === "boundaries") {
    const boundaryReport = yield* inspectBoundaryRepositories(args.dirs, {
      strict: args.strict
    }).pipe(Effect12.catchTag("BoundaryAuditError", (error) => Effect12.as(Console5.error(`Error: ${error.message}`), undefined)));
    if (boundaryReport === undefined)
      return 2;
    if (args.json) {
      yield* Console5.log(JSON.stringify(boundaryReport, null, 2));
    } else {
      yield* Console5.log(formatBoundaryAuditReport(boundaryReport));
    }
    return boundaryReport.exitCode;
  }
  const report = args.command === "docs" ? yield* inspectDocsRepositories(args.dirs, {
    strict: args.strict,
    maxAgentsBytes: args.maxAgentsBytes,
    allowPublicGuides: args.allowPublicGuides
  }) : yield* inspectRepositories(args.dirs, {
    strict: args.strict,
    github: args.github,
    docs: args.docs,
    maxAgentsBytes: args.maxAgentsBytes,
    allowPublicGuides: args.allowPublicGuides
  });
  if (args.json) {
    yield* Console5.log(JSON.stringify(report, null, 2));
  } else {
    yield* Console5.log(formatReport(report));
  }
  return report.exitCode;
});
var usageError = (message) => Effect12.as(Console5.error(`Error: ${message}

${USAGE}`), 2);
function checksCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "checks")
    return;
  const place = { cwd: process.cwd(), env: process.env };
  const parsed = Result14.try(() => parseArgs({
    args,
    options: {
      base: { type: "string" },
      all: { type: "boolean", default: false },
      list: { type: "boolean", default: false }
    }
  }));
  return Result14.isSuccess(parsed) ? runChecks(place, {
    ...parsed.success.values,
    base: parsed.success.values.base
  }) : usageError(String(parsed.failure));
}
function ratchetCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "ratchet")
    return;
  const parsed = Result14.try(() => parseArgs({
    args,
    allowPositionals: true,
    options: {
      write: { type: "boolean", default: false },
      raise: { type: "boolean", default: false }
    }
  }));
  if (Result14.isFailure(parsed))
    return usageError(String(parsed.failure));
  const { positionals, values } = parsed.success;
  if (positionals.length > 1)
    return usageError("ratchet takes one folder.");
  return runRatchet({
    dir: positionals[0] ?? ".",
    env: process.env,
    write: values.write || values.raise,
    raise: values.raise
  });
}
var argv = process.argv.slice(2);
if (argv[0] === "tsgo") {
  const currentEnv = process.env;
  process.exitCode = runBundledEffectTsgo({
    entryUrl: import.meta.url,
    args: argv.slice(1),
    env: currentEnv
  });
} else if (argv[0] === "module-boundaries") {
  process.exitCode = await Effect12.runPromise(runModuleBoundariesCli(argv.slice(1)).pipe(Effect12.catch((error) => Effect12.as(Console5.error(`Error: ${error.message}`), 2))));
} else {
  const command = checksCommand(argv) ?? ratchetCommand(argv);
  const checks = command?.pipe(Effect12.catch((error) => Effect12.as(Console5.error(`Error: ${error.message}`), 2)));
  const runtimeLayer = Layer4.merge(DoctorFileSystem.live, DoctorGitHub2.live);
  process.exitCode = checks === undefined ? await Effect12.runPromise(runCli(parseCliArgs(argv)).pipe(Effect12.provide(runtimeLayer))) : await Effect12.runPromise(checks);
}
