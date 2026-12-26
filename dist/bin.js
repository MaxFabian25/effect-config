#!/usr/bin/env node

// src/bin.ts
import { parseArgs } from "util";
import { Console as Console5, Effect as Effect14, Layer as Layer4, Result as Result16 } from "effect";

// src/boundaries.ts
import * as path2 from "node:path";
import { Effect as Effect2, Predicate, Result as Result2, Schema as Schema2 } from "effect";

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
import { Result } from "effect";
import { Jsonc } from "effect/encoding";
function parseJsonc(input) {
  return Result.mapError(Jsonc.parse(input, { allowTrailingComma: true }), (error) => error.message);
}

// src/source-reader.ts
var JSX_FILE_RE = /\.(?:[cm]?js|[tj]sx)$/u;
var VALUE_AFTER_WORD = new Set([
  "return",
  "throw",
  "case",
  "default",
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
var VALUE_AFTER_PUNCT = new Set("({[,;:=?!&|^~+-*/%<>}");
var CONTROL_WORDS = new Set(["if", "while", "for", "with"]);
function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 95 || c === 36 || c > 127 && !/\s/u.test(ch);
}
function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || c >= 48 && c <= 57;
}
function readTokens(src, file) {
  const mayHoldTags = JSX_FILE_RE.test(file);
  const tokens = [];
  const notTags = new Set;
  let i = src.startsWith("#!") ? src.search(/\n|$/u) : 0;
  let valueNext = true;
  let newLine = true;
  const push = (token, valueFollows = false) => {
    tokens.push(token);
    valueNext = valueFollows;
    newLine = false;
  };
  const skipBlank = () => {
    while (i < src.length) {
      const ch = src.charAt(i);
      const next = src.charAt(i + 1);
      if (ch === "/" && (next === "/" || next === "*")) {
        const end = next === "/" ? src.indexOf(`
`, i) : src.indexOf("*/", i + 2);
        const stop = end === -1 ? src.length : next === "/" ? end : end + 2;
        if (next === "*" && src.slice(i, stop).includes(`
`))
          newLine = true;
        i = stop;
      } else if (/\s/u.test(ch)) {
        if (ch === `
` || ch === "\r")
          newLine = true;
        i += 1;
      } else {
        return;
      }
    }
  };
  const readString = () => {
    const quote = src.charAt(i);
    i += 1;
    let value = "";
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === quote) {
        i += 1;
        push({ kind: "string", value });
        return;
      }
      if (ch === `
` || ch === "\r")
        return;
      if (ch !== "\\") {
        value += ch;
        i += 1;
        continue;
      }
      const escaped = src.charAt(i + 1);
      if (escaped === "\r" && src.charAt(i + 2) === `
`)
        i += 1;
      else if (escaped !== `
` && escaped !== "\r")
        value += escaped;
      i += 2;
    }
  };
  const readHole = (openLength) => {
    i += openLength;
    push({ kind: "punct", value: "${" }, true);
    const closed = readCode("}");
    i += 1;
    push({ kind: "punct", value: ")" });
    return closed;
  };
  const readTemplate = () => {
    i += 1;
    let value = "";
    let isFixed = true;
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === "`") {
        i += 1;
        break;
      }
      if (ch === "$" && src.charAt(i + 1) === "{") {
        isFixed = false;
        readHole(2);
        continue;
      }
      value += ch === "\\" ? src.charAt(i + 1) : ch;
      i += ch === "\\" ? 2 : 1;
    }
    if (isFixed)
      push({ kind: "string", value });
  };
  const readRegex = () => {
    let inClass = false;
    for (let j = i + 1;j < src.length; j += 1) {
      const ch = src.charAt(j);
      if (ch === `
` || ch === "\r")
        return false;
      if (ch === "\\")
        j += 1;
      else if (ch === "[")
        inClass = true;
      else if (ch === "]")
        inClass = false;
      else if (ch === "/" && !inClass) {
        i = j + 1;
        while (/[A-Za-z]/u.test(src.charAt(i)))
          i += 1;
        push({ kind: "literal" });
        return true;
      }
    }
    return false;
  };
  const readTagName = () => {
    const start = i;
    if (!isIdentStart(src.charAt(i)))
      return "";
    while (isIdentPart(src.charAt(i)) || /[-:.]/u.test(src.charAt(i)))
      i += 1;
    return src.slice(start, i);
  };
  const readAttributeValue = () => {
    const ch = src.charAt(i);
    if (ch === "{")
      return readHole(1);
    if (ch === "<")
      return readTag();
    const end = ch === '"' || ch === "'" ? src.indexOf(ch, i + 1) : -1;
    i = end + 1;
    return end !== -1;
  };
  const readAttributes = () => {
    if (src.charAt(i) === "<") {
      i += 1;
      push({ kind: "punct", value: "<" }, true);
      if (!readCode(">"))
        return "not-a-tag";
      i += 1;
    }
    while (i < src.length) {
      skipBlank();
      const ch = src.charAt(i);
      if (ch === ">") {
        i += 1;
        return "open";
      }
      if (ch === "/") {
        i += 1;
        skipBlank();
        i += 1;
        return src.charAt(i - 1) === ">" ? "closed" : "not-a-tag";
      }
      if (ch === "{") {
        if (!readHole(1))
          return "not-a-tag";
        continue;
      }
      if (readTagName() === "")
        return "not-a-tag";
      skipBlank();
      if (src.charAt(i) !== "=")
        continue;
      i += 1;
      skipBlank();
      if (!readAttributeValue())
        return "not-a-tag";
    }
    return "not-a-tag";
  };
  const readElement = () => {
    i += 1;
    skipBlank();
    const name = readTagName();
    const opening = readAttributes();
    if (opening !== "open")
      return opening === "closed";
    while (i < src.length) {
      const ch = src.charAt(i);
      if (ch === ">" || ch === "}")
        return false;
      if (ch === "{") {
        if (!readHole(1))
          return false;
        continue;
      }
      if (ch !== "<") {
        i += 1;
        continue;
      }
      const child = i;
      i += 1;
      skipBlank();
      if (src.charAt(i) === "/") {
        i += 1;
        skipBlank();
        const closes = readTagName() === name;
        skipBlank();
        i += 1;
        return closes && src.charAt(i - 1) === ">";
      }
      i = child;
      if (!readTag())
        return false;
    }
    return false;
  };
  const readTag = () => {
    if (notTags.has(i))
      return false;
    const before = { i, newLine, count: tokens.length };
    if (readElement()) {
      push({ kind: "literal" });
      return true;
    }
    notTags.add(before.i);
    tokens.length = before.count;
    ({ i, newLine } = before);
    valueNext = true;
    return false;
  };
  const readWord = () => {
    const start = i;
    while (isIdentPart(src.charAt(i)))
      i += 1;
    const value = src.slice(start, i);
    const isMember = isMemberName(tokens, tokens.length);
    push({ kind: "ident", value, at: start }, !isMember && VALUE_AFTER_WORD.has(value));
  };
  const opensControl = () => {
    const at = isIdent(tokens.at(-1), "await") ? -2 : -1;
    const word = tokens.at(at);
    return word?.kind === "ident" && CONTROL_WORDS.has(word.value) && !isPunct(tokens.at(at - 1), ".");
  };
  const readCode = (end) => {
    const open = end === "}" ? "{" : "<";
    let depth = 0;
    const controls = [];
    for (;; ) {
      skipBlank();
      if (i >= src.length)
        return false;
      const ch = src.charAt(i);
      const next = src.charAt(i + 1);
      if (ch === '"' || ch === "'") {
        readString();
        continue;
      }
      if (ch === "`") {
        readTemplate();
        continue;
      }
      if (ch === "/" && valueNext && readRegex())
        continue;
      if (ch === "<" && valueNext && mayHoldTags && readTag())
        continue;
      if (isIdentStart(ch)) {
        readWord();
        continue;
      }
      if (ch >= "0" && ch <= "9") {
        while (/[0-9A-Za-z_$.]/u.test(src.charAt(i)))
          i += 1;
        push({ kind: "literal" });
        continue;
      }
      if (ch === end) {
        if (depth === 0)
          return true;
        depth -= 1;
      } else if (ch === open) {
        depth += 1;
      }
      if (ch === "=" && next === ">") {
        push({ kind: "punct", value: "=>" }, true);
        i += 2;
        continue;
      }
      if ((ch === "+" || ch === "-") && next === ch) {
        push({ kind: "punct", value: `${ch}${next}` });
        i += 2;
        continue;
      }
      let valueFollows = VALUE_AFTER_PUNCT.has(ch);
      if (ch === "(")
        controls.push(opensControl());
      else if (ch === ")")
        valueFollows = controls.pop() ?? false;
      else if (ch === ".") {
        valueFollows = isPunct(tokens.at(-1), ".") && isPunct(tokens.at(-2), ".");
      } else if (ch === "!")
        valueFollows = valueNext || newLine;
      push({ kind: "punct", value: ch }, valueFollows);
      i += 1;
    }
  };
  readCode();
  return tokens;
}
var isIdent = (t, v) => t !== undefined && t.kind === "ident" && (v === undefined || t.value === v);
var isPunct = (t, v) => t !== undefined && t.kind === "punct" && t.value === v;
var isMemberName = (tokens, idx) => isPunct(tokens[idx - 1], "#") || isPunct(tokens[idx - 1], ".") && !isPunct(tokens[idx - 2], ".");
var opensBracket = (t) => isPunct(t, "(") || isPunct(t, "${");

// src/boundaries.ts
var BOUNDARY_CATEGORIES = [
  "raw-json-parse",
  "raw-throw-native-error",
  "manual-effect-run-in-test",
  "data-tagged-error",
  "strict-boundaries-preset"
];

class BoundaryAuditError extends Schema2.TaggedError()("BoundaryAuditError", {
  path: Schema2.String,
  message: Schema2.String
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
function toPosix(filePath) {
  return filePath.replaceAll("\\", "/").replace(/^\.\//u, "");
}
function isInsideSrc(relPosix) {
  return relPosix.startsWith("src/") || relPosix.includes("/src/");
}
function isRecord(value) {
  return Predicate.isObject(value) && !Array.isArray(value);
}
var nameOf = (tok) => tok?.kind === "ident" ? tok.value : undefined;
function classifyCallBeforeParen(tokens, parenIdx) {
  const prev1 = tokens[parenIdx - 1];
  const prev2 = tokens[parenIdx - 2];
  const prev3 = tokens[parenIdx - 3];
  if (prev1 !== undefined && prev1.kind === "ident" && isPunct(prev2, ".") && isIdent(prev3, "Effect") && !isMemberName(tokens, parenIdx - 3)) {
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
      else if (opensBracket(tokens[k])) {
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
        else if (opensBracket(tokens[k])) {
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
    if (opensBracket(tokens[j]))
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
    if (opensBracket(tok)) {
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
  const tokens = readTokens(source, relPosix);
  const sites = [];
  const inSrc = isInsideSrc(relPosix);
  const inVitestTest = TEST_FILE_RE.test(relPosix) && hasVitestImport(tokens);
  const stack = [];
  const fnBodyRoles = new Map;
  let signatureSkipUntil = -1;
  let pendingTryKey;
  const report = (at, category, message) => {
    const line = source.slice(0, at).split(`
`).length;
    const location = `${relPosix}:${String(line)}`;
    sites.push({ category, file: relPosix, line, location, message });
  };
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
    if (opensBracket(tok)) {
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
    if (tok.kind !== "ident" || isMemberName(tokens, i))
      continue;
    const next = tokens[i + 1];
    const member = isPunct(next, ".") ? nameOf(tokens[i + 2]) : undefined;
    if (tok.value === "JSON") {
      const key = tokens[i + 2];
      const parses = member === "parse" && isPunct(tokens[i + 3], "(") || isPunct(next, "[") && key?.kind === "string" && key.value === "parse" && isPunct(tokens[i + 3], "]") && isPunct(tokens[i + 4], "(");
      if (parses && (inSrc || isInsideAnyEffect())) {
        report(tok.at, "raw-json-parse", "Raw JSON.parse(...) in src/ or Effect callback; decode with Schema.fromJsonString instead.");
      }
      continue;
    }
    if (tok.value === "throw") {
      const thrown = isIdent(next, "new") ? nameOf(tokens[i + 2]) : undefined;
      if (thrown !== undefined && NATIVE_ERROR_NAMES.has(thrown) && nearestFunctionRole() === "effect-body-fn") {
        report(tok.at, "raw-throw-native-error", `Raw \`throw new ${thrown}(...)\` inside an Effect body creates an untyped Defect; yield a Schema.TaggedError instead.`);
      }
      continue;
    }
    if (tok.value === "Effect") {
      if (inVitestTest && member !== undefined && EFFECT_RUN_METHODS.has(member) && isPunct(tokens[i + 3], "(") && isInsideTestCall()) {
        report(tok.at, "manual-effect-run-in-test", `Manual \`Effect.${member}(...)\` inside a test callback; use \`it.effect\`, \`it.scoped\`, or \`it.live\` from \`@effect/vitest\`.`);
      }
      continue;
    }
    if (tok.value === "Data" && member === "TaggedError") {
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
        report(tok.at, "data-tagged-error", "Uses `Data.TaggedError`; prefer `Schema.TaggedError` for serializable, schema-backed typed errors.");
      }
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
import { Console, Effect as Effect3, Result as Result4, Schema as Schema4 } from "effect";

// src/ci.ts
import { spawnSync } from "node:child_process";
import * as fs2 from "node:fs";
import * as path3 from "node:path";
import { Option, Result as Result3, Schema as Schema3 } from "effect";
class CiError extends Schema3.TaggedError()("CiError", { message: Schema3.String }) {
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
    env: gitEnvironment(place.env),
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024
  });
  return run.status === 0 ? Result3.succeed(run.stdout) : Result3.fail(`git ${args.join(" ")}: ${run.error?.message ?? run.stderr.trim()}`);
}
var decodePullRequest = Schema3.decodeUnknownResult(Schema3.Struct({
  pull_request: Schema3.Struct({
    head: Schema3.Struct({ sha: Schema3.String })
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
var Globs = Schema4.Array(Schema4.NonEmptyString.check(Schema4.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig = Schema4.Struct({
  $schema: Schema4.optional(Schema4.String),
  checks: Schema4.Array(Schema4.Struct({
    name: Schema4.NonEmptyString,
    paths: Globs,
    run: Schema4.optional(Schema4.NonEmptyString)
  })),
  ignore: Schema4.optional(Globs)
});
var GLOBAL = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches(globs) {
  return (file) => globs.some((glob) => path4.posix.matchesGlob(file, glob));
}
var decodeConfig = Schema4.decodeUnknownResult(ChecksConfig, {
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
import { Effect as Effect4, Predicate as Predicate2, Result as Result5, Schema as Schema5 } from "effect";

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
var PositiveInt = Schema5.Int.pipe(Schema5.check(Schema5.isGreaterThan(0)));
var DocsConfigSchema = Schema5.Struct({
  maxAgentsBytes: Schema5.optional(PositiveInt),
  maxSkillBytes: Schema5.optional(PositiveInt),
  allowPublicGuides: Schema5.optional(Schema5.Boolean),
  allowedDocsSubdirs: Schema5.optional(Schema5.Array(Schema5.String)),
  ignorePaths: Schema5.optional(Schema5.Array(Schema5.String)),
  requireReferenceMetadata: Schema5.optional(Schema5.Boolean),
  allowedCopyPaths: Schema5.optional(Schema5.Array(Schema5.String)),
  temporaryPaths: Schema5.optional(Schema5.Array(Schema5.String))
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
var MARKDOWN_LINK_RE = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\((\s*(?:<[^>\n]*>|(?:\([^()\s]*\)|[^()\s])*)[^)]*)\)/gu;
var MARKDOWN_REF_DEF_RE = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)(?=[ \t]*$|[ \t]+["'(].*["')][ \t]*$)/gmu;
var CODE_OR_COMMENT_RE = /`[^`\n]+`|<!--[\s\S]*?-->/gu;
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
      const open = /^(`{3,}(?!.*`)|~{3,})/u.exec(trimmed);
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
  const withoutComments = stripCodeFences(markdown).replace(CODE_OR_COMMENT_RE, (match) => match.startsWith("`") ? match : "");
  const body = stripInlineCode(withoutComments);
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
  for (const match of withoutComments.matchAll(MARKDOWN_REF_DEF_RE)) {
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
var decodeJsonUnknown = Schema5.decodeUnknownResult(Schema5.fromJsonString(Schema5.Unknown), { onExcessProperty: "error" });
function parseJsonSafe(text) {
  const parsed = decodeJsonUnknown(text);
  return Result5.isSuccess(parsed) ? { ok: true, value: parsed.success } : { ok: false, message: parsed.failure.message };
}
var loadPackageScripts = Effect4.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect4.result(fsSvc.readText(pkgJsonPath));
  if (Result5.isFailure(textResult))
    return;
  const parsed = parseJsonc(textResult.success);
  if (Result5.isFailure(parsed))
    return;
  if (!isRecord2(parsed.success) || !isRecord2(parsed.success["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.success["scripts"]));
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
        const decoded = Schema5.decodeUnknownResult(DocsConfigSchema, {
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
      const groupsSkills = files.some((rel) => rel.startsWith(`${dirRel}/`) && rel.endsWith("/SKILL.md"));
      if (!groupsSkills && !(yield* fsSvc.exists(path5.join(repoDir, dirRel, "SKILL.md")))) {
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
import * as path10 from "node:path";
import { Effect as Effect10, Option as Option4, Predicate as Predicate9, Result as Result12 } from "effect";

// src/docs.ts
import * as path6 from "node:path";
import { Effect as Effect5, Predicate as Predicate3, Result as Result6, Schema as Schema6 } from "effect";
var DEFAULT_MAX_AGENTS_BYTES2 = 6144;
var DEFAULT_MAX_SKILL_BYTES2 = 15000;
var DOCS_CONFIG_FILENAME2 = ".effect-docs.json";
var PositiveInt2 = Schema6.Int.pipe(Schema6.check(Schema6.isGreaterThan(0)));
var DocsConfigSchema2 = Schema6.Struct({
  maxAgentsBytes: Schema6.optional(PositiveInt2),
  maxSkillBytes: Schema6.optional(PositiveInt2),
  allowPublicGuides: Schema6.optional(Schema6.Boolean),
  allowedDocsSubdirs: Schema6.optional(Schema6.Array(Schema6.String)),
  ignorePaths: Schema6.optional(Schema6.Array(Schema6.String)),
  requireReferenceMetadata: Schema6.optional(Schema6.Boolean),
  allowedCopyPaths: Schema6.optional(Schema6.Array(Schema6.String)),
  temporaryPaths: Schema6.optional(Schema6.Array(Schema6.String))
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
var MARKDOWN_LINK_RE2 = /!?\[(?:[^[\]]|\[[^\]]*\])*\]\((\s*(?:<[^>\n]*>|(?:\([^()\s]*\)|[^()\s])*)[^)]*)\)/gu;
var MARKDOWN_REF_DEF_RE2 = /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)(?=[ \t]*$|[ \t]+["'(].*["')][ \t]*$)/gmu;
var CODE_OR_COMMENT_RE2 = /`[^`\n]+`|<!--[\s\S]*?-->/gu;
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
      const open = /^(`{3,}(?!.*`)|~{3,})/u.exec(trimmed);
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
  const withoutComments = stripCodeFences2(markdown).replace(CODE_OR_COMMENT_RE2, (match) => match.startsWith("`") ? match : "");
  const body = stripInlineCode2(withoutComments);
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
  for (const match of withoutComments.matchAll(MARKDOWN_REF_DEF_RE2)) {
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
var decodeJsonUnknown2 = Schema6.decodeUnknownResult(Schema6.fromJsonString(Schema6.Unknown), { onExcessProperty: "error" });
function parseJsonSafe2(text) {
  const parsed = decodeJsonUnknown2(text);
  return Result6.isSuccess(parsed) ? { ok: true, value: parsed.success } : { ok: false, message: parsed.failure.message };
}
var loadPackageScripts2 = Effect5.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect5.result(fsSvc.readText(pkgJsonPath));
  if (Result6.isFailure(textResult))
    return;
  const parsed = parseJsonc(textResult.success);
  if (Result6.isFailure(parsed))
    return;
  if (!isRecord3(parsed.success) || !isRecord3(parsed.success["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.success["scripts"]));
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
        const decoded = Schema6.decodeUnknownResult(DocsConfigSchema2, {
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
      const groupsSkills = files.some((rel) => rel.startsWith(`${dirRel}/`) && rel.endsWith("/SKILL.md"));
      if (!groupsSkills && !(yield* fsSvc.exists(path6.join(repoDir, dirRel, "SKILL.md")))) {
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
import { Context as Context2, Effect as Effect6, Layer as Layer2, Predicate as Predicate4, Result as Result7, Schema as Schema7 } from "effect";
class DoctorGitHubError extends Schema7.TaggedError()("DoctorGitHubError", {
  repo: Schema7.String,
  message: Schema7.String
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
import { Result as Result8, Schema as Schema8 } from "effect";
import * as Toml from "effect/encoding/Toml";
var runsWithBun = Schema8.is(Schema8.Struct({ bun: Schema8.Literal(true) }));
var hasMinimumReleaseAge = Schema8.is(Schema8.Struct({
  minimumReleaseAge: Schema8.Finite.check(Schema8.isGreaterThanOrEqualTo(86400))
}));
var hasPrintWidth = Schema8.is(Schema8.Struct({ printWidth: Schema8.Literal(80) }));
var hasTimeout = Schema8.is(Schema8.Struct({ timeout: Schema8.Unknown }));
var hasInstallLinker = Schema8.is(Schema8.Struct({ linker: Schema8.String }));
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
  const { run, install, fmt, test } = parsed.success;
  if (!runsWithBun(run)) {
    report("bunfig-run-bun", "bunfig.toml must set `bun = true` under `[run]`.");
  }
  if (!hasMinimumReleaseAge(install)) {
    report("bunfig-minimum-release-age", "bunfig.toml must set `minimumReleaseAge = 86400` (or higher) under `[install]`.");
  }
  if (!hasPrintWidth(fmt)) {
    report("bunfig-fmt-print-width", "bunfig.toml must set `printWidth = 80` under `[fmt]` for consistent `bun fmt` output.");
  }
  if (hasTimeout(test)) {
    findings.push({
      code: "bunfig-test-timeout",
      severity: "warn",
      message: "Bun 1.5.0 ignores `timeout` under `[test]`. Remove it. If `bun test` needs more than 5 seconds per test, run `bun test --timeout 30000`.",
      file: "bunfig.toml"
    });
  }
  return findings;
}

// src/package-names.ts
import { Predicate as Predicate5 } from "effect";
function isRecord5(value) {
  return Predicate5.isObject(value) && !Array.isArray(value);
}
var CONDITIONS = new Set(["node", "types", "import", "default"]);
var SOURCE_CONDITIONS = new Set(["bun", "source"]);
function allTargets(entry) {
  if (Predicate5.isString(entry))
    return [entry];
  if (Array.isArray(entry))
    return entry.flatMap(allTargets);
  if (!isRecord5(entry))
    return [];
  const rank = (key) => SOURCE_CONDITIONS.has(key) ? 0 : CONDITIONS.has(key) ? 1 : 2;
  return Object.keys(entry).toSorted((a, b) => rank(a) - rank(b)).flatMap((key) => allTargets(entry[key]));
}
function matchPattern(patterns, specifier) {
  let best;
  for (const pattern of patterns) {
    if (pattern === specifier)
      return { pattern, matched: "" };
    const star = pattern.indexOf("*");
    const suffix = pattern.slice(star + 1);
    if (star === -1 || star <= (best?.star ?? -1) || specifier.length < pattern.length - 1 || !specifier.startsWith(pattern.slice(0, star)) || !specifier.endsWith(suffix)) {
      continue;
    }
    const matched = specifier.slice(star, specifier.length - suffix.length);
    best = { pattern, matched, star };
  }
  return best;
}
function exportEntries(raw) {
  const hasPaths = isRecord5(raw) && Object.keys(raw).some((key) => key.startsWith("."));
  return hasPaths ? raw : { ".": raw };
}
function targetsOf(entries, key) {
  const patterns = Object.keys(entries).toSorted((a, b) => b.length - a.length);
  const match = matchPattern(patterns, key);
  if (match === undefined)
    return [];
  return allTargets(entries[match.pattern]).map((target) => target.replaceAll("*", () => match.matched));
}

// src/command-flags.ts
function baseName(word) {
  return word.slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1).toLowerCase().replace(/\.(?:exe|cmd)$/u, "");
}
var FOLDER_FLAGS = new Set([
  "--cwd",
  "--prefix",
  "--dir",
  "-C"
]);
var VALUE_FLAGS = new Set([
  "--backend",
  "--cache",
  "--cache-dir",
  "--cache-folder",
  "--define",
  "--env-file",
  "--exclude",
  "--filter",
  "--from",
  "--include",
  "--jobs",
  "--linker",
  "--loader",
  "--loglevel",
  "--network-concurrency",
  "--network-timeout",
  "--omit",
  "--port",
  "--preload",
  "--registry",
  "--reporter",
  "--shell",
  "--store-dir",
  "--userconfig",
  "--workspace",
  "-F"
]);
var takesNext = (flag, runner) => FOLDER_FLAGS.has(flag) || VALUE_FLAGS.has(flag) || flag === "-w" && runner === "npm";
function findVerb(words, runner) {
  const name = baseName(words[runner] ?? "");
  let at = runner + 1;
  for (let flag = words[at];flag?.startsWith("-"); flag = words[at]) {
    at += takesNext(flag, name) ? 2 : 1;
  }
  return at;
}

// src/self-hosted-tools.ts
var LOOK_RE = /^(?:--version|-v?Vv?|--help|-h)$/u;
var INSTALL_VALUE_RE = /^(?:--(?:group|without|only|project|directory|target|extra)|-G)$/u;
function describeInstall(words, managers, installs, packages) {
  const [word = "", ...args] = words;
  const name = baseName(word);
  const install = args.findIndex((arg) => installs.test(arg));
  const isValue = (flag) => takesNext(flag, name) || INSTALL_VALUE_RE.test(flag) || flag === "--with" && name === "poetry";
  const item = args.find((arg, at) => at > install && packages.test(arg) && !isValue(args[at - 1] ?? ""));
  const isScript = args.slice(0, Math.max(install, 0)).includes("run");
  return managers.has(name) && install !== -1 && !isScript && item !== undefined ? `\`${name} ${args[install] ?? ""} ${item}\`` : undefined;
}
var RUST_TOOLS = new Set([
  "cargo",
  "rustc",
  "rustup",
  "rustup-init",
  "rustup-init.sh"
]);
var RUST_PACKAGE_RE = /^(?:rust|rustc|cargo|rustup|rustup-init)(?:@.*)?$/u;
var RUST_DOWNLOAD_RE = /\b(?:sh|win)\.rustup\.rs\b|\bstatic\.rust-lang\.org\b/u;
var RUST_CLEAN_UP_RE = /^(?:version|help|clean|uninstall|(?:self|toolchain|target|component) (?:uninstall|remove|list))\b/u;
var DOWNLOADERS = new Set([
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod"
]);
var SYSTEM_MANAGERS = new Set([
  "apt",
  "apt-get",
  "brew",
  "dnf",
  "yum",
  "apk",
  "pacman",
  "mise",
  "choco",
  "winget"
]);
function describeRust(words) {
  const [word = "", ...rest] = words;
  const name = baseName(word);
  const args = rest.filter((arg) => !arg.startsWith("+"));
  if (RUST_TOOLS.has(name)) {
    const isLook = args.length <= 2 && args.some((arg) => LOOK_RE.test(arg));
    if (isLook || RUST_CLEAN_UP_RE.test(args.join(" ")))
      return;
    const verb = args.find((arg) => /^[a-z][\w-]*$/u.test(arg));
    return `\`${verb === undefined ? name : `${name} ${verb}`}\``;
  }
  if (DOWNLOADERS.has(name) && args.some((arg) => RUST_DOWNLOAD_RE.test(arg))) {
    return "the Rust installer";
  }
  const installs = /^(?:install|add|use|-Sy?)$/u;
  return describeInstall(words, SYSTEM_MANAGERS, installs, RUST_PACKAGE_RE);
}
var RUST = {
  describe: describeRust,
  action: /^(?:swatinem\/rust-cache|dtolnay\/rust-toolchain|actions-rust-lang\/setup-rust-toolchain|actions-rs\/[\w-]+|moonrepo\/setup-rust)(?=@)/iu
};
var VERSION_RE = /(?<=\w)@(?:\$\(.*\)|\$\{.*\}|`.*`|[^\\/]*)/su;
var PLAYWRIGHT_RE = /(?:^|[\\/]|^npm:)(?:@playwright[\\/]test|playwright(?:-core)?)(?:[\\/]cli(?:\.[cm]?js)?|\.ps1|\.cmd|\.exe)?$/iu;
var PLAYWRIGHT_FILE_RE = /[\\/]cli(?:\.[cm]?js)?$|[\\/]\.?bin[\\/]playwright$|\.ps1$/iu;
var PLAYWRIGHT_WRAPPER_RE = /(?:^|[\\/])(?:@playwright[\\/](?:mcp|cli)|playwright-(?:cli|mcp|test)|test-storybook)$/iu;
var PLAYWRIGHT_LOOKS = new Set([
  "help",
  "uninstall",
  "clear-cache",
  "merge-reports",
  "show-report",
  "show-trace"
]);
var PLAYWRIGHT_PACKAGE_RE = /^(?:@playwright\/[\w-]+|(?:pytest-)?playwright(?:-(?:core|chromium|firefox|webkit|cli|test))?|microsoft\.playwright(?:\.cli)?)(?:(?:@|\[|[=<>~!]=).*)?$/iu;
var LIBRARY_MANAGERS = new Set([
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "pipx",
  "uv",
  "poetry",
  "dotnet"
]);
var JAVA_RUNNER_RE = /^(?:mvnw?|gradlew?|java)(?:\.cmd|\.bat)?$/u;
var INTERPRETER_RE = /^(?:node|bun|deno|pwsh|powershell|py|python[\d.]*)$/u;
function describePlaywright(words) {
  let [word = "", ...args] = words;
  if (INTERPRETER_RE.test(baseName(word))) {
    const flag = args.findIndex((arg) => /^-f(?:ile)?$/iu.test(arg));
    const first = flag === -1 ? findVerb(words, 0) - 1 : flag + 1;
    const file = args[first] === "run" && baseName(word) === "deno" ? findVerb(words, first + 1) - 1 : first;
    const path = args[file] ?? "";
    const isStarted = args[file - 1] === "-m" || path.startsWith("npm:") || PLAYWRIGHT_FILE_RE.test(path);
    if (isStarted) {
      word = path;
      args = args.slice(file + 1);
    }
  }
  word = word.replace(VERSION_RE, "");
  if (PLAYWRIGHT_WRAPPER_RE.test(word)) {
    return args.some((arg) => LOOK_RE.test(arg)) ? undefined : `\`${word}\``;
  }
  if (PLAYWRIGHT_RE.test(word)) {
    const verb = args.find((arg) => !arg.startsWith("-"));
    const isLook = args.some((arg) => LOOK_RE.test(arg) || arg === "--list" || arg === "--dry-run");
    return verb === undefined || isLook || PLAYWRIGHT_LOOKS.has(verb) ? undefined : `\`playwright ${verb}\``;
  }
  if (JAVA_RUNNER_RE.test(baseName(word)) && args.some((arg) => arg.includes("com.microsoft.playwright.CLI"))) {
    return "Playwright's command for Java";
  }
  return describeInstall([word, ...args], LIBRARY_MANAGERS, /^(?:install|i|add)$/u, PLAYWRIGHT_PACKAGE_RE);
}
var PLAYWRIGHT = {
  describe: describePlaywright,
  action: /^microsoft\/playwright-github-action(?=@)/iu,
  image: /^mcr\.microsoft\.com\/playwright(?![\w-])/iu
};

// src/self-hosted.ts
import * as path9 from "node:path";
import { Effect as Effect9, Option as Option3, Predicate as Predicate8, Result as Result11 } from "effect";
import * as Yaml from "effect/encoding/Yaml";

// src/checks.ts
import * as fs4 from "node:fs";
import * as path7 from "node:path";
import { Console as Console2, Effect as Effect7, Result as Result9, Schema as Schema9 } from "effect";
var CHECKS_FILE2 = ".effect-checks.json";
var Globs2 = Schema9.Array(Schema9.NonEmptyString.check(Schema9.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig2 = Schema9.Struct({
  $schema: Schema9.optional(Schema9.String),
  checks: Schema9.Array(Schema9.Struct({
    name: Schema9.NonEmptyString,
    paths: Globs2,
    run: Schema9.optional(Schema9.NonEmptyString)
  })),
  ignore: Schema9.optional(Globs2)
});
var GLOBAL2 = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches2(globs) {
  return (file) => globs.some((glob) => path7.posix.matchesGlob(file, glob));
}
var decodeConfig2 = Schema9.decodeUnknownResult(ChecksConfig2, {
  onExcessProperty: "error"
});
function parseChecks2(text) {
  return Result9.mapError(Result9.flatMap(parseJsonc(text), (value) => Result9.mapError(decodeConfig2(value), (error) => error.message)), (message) => `${CHECKS_FILE2}: ${message}`);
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
var forkPoint2 = (place, revision) => Result9.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
var branchBase2 = (place) => Result9.orElse(forkPoint2(place, "origin/HEAD"), () => forkPoint2(place, "origin/main"));
function findBase2(place, { all, base }) {
  if (all)
    return Result9.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place))
      return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result9.fail(`a ${event} run checks everything`);
    }
  }
  return base === undefined ? branchBase2(place) : forkPoint2(place, base);
}
var runChecks2 = Effect7.fn("runChecks")(function* (place, options) {
  const file = path7.join(place.cwd, CHECKS_FILE2);
  if (!fs4.existsSync(file)) {
    yield* Console2.log(`No ${CHECKS_FILE2}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect7.fromResult(Result9.mapError(parseChecks2(fs4.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const tracked = yield* Effect7.fromResult(Result9.mapError(git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), (message) => new CiError({ message })));
  const present = tracked.split("\x00").filter((name) => name !== "" && fs4.existsSync(path7.join(place.cwd, name)));
  const dead = findDeadGlobs2(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE2}: ${dead.join("; ")}`
    });
  }
  const base = findBase2(place, options);
  const changed = Result9.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result9.isSuccess(changed) ? selectChecks2(config, changed.success) : selectAll2(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console2.log(reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`);
  }
  appendToActions(place, "GITHUB_OUTPUT", `checks=${JSON.stringify([...selected.reasons.keys()])}`);
  if (options.list)
    return 0;
  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result9.getOrElse(base, () => "")
  };
  for (const { name, run } of config.checks) {
    if (!selected.reasons.has(name))
      continue;
    if (run === undefined) {
      yield* Console2.log(`
${name} has no command here. Its own job runs it.`);
      continue;
    }
    yield* Console2.log(`
${name}: ${run}`);
    const exitCode = runShell({ ...place, env }, run);
    if (exitCode !== 0) {
      yield* Console2.error(`The check ${name} failed.`);
      return exitCode;
    }
  }
  return 0;
});

// src/github-expressions.ts
import { Array as Arr, Data, Equal, Option as Option2, Predicate as Predicate6, Schema as Schema10 } from "effect";
var Value = Data.taggedEnum();
var isKnown = Value.$is("Known");
var known = (value) => Value.Known({ value });
var UNKNOWN = Value.Unknown();
var MAX_VALUES = 64;
var MAX_ROWS = 256;
var TOKEN_RE = /\s*(?:('(?:[^']|'')*')|(-?(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?))|([a-z_][\w-]*)|(\|\||&&|[=!<>]=|[<>!()[\],.*]))/iy;
var EXPRESSION_RE = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/gu;
var Json = Schema10.fromJsonString(Schema10.Unknown);
var parseJson = Schema10.decodeUnknownOption(Json, {
  onExcessProperty: "error"
});
var printJson = Schema10.encodeUnknownOption(Json);
var CONSTANTS = new Map([
  ["true", true],
  ["false", false],
  ["null", null]
]);
function tokenize(source) {
  const text = source.trimEnd();
  const tokens = [];
  let at = 0;
  while (at < text.length) {
    TOKEN_RE.lastIndex = at;
    const match = TOKEN_RE.exec(text);
    if (match === null)
      return;
    at = TOKEN_RE.lastIndex;
    const [, string, number, name, sign] = match;
    if (string !== undefined) {
      const value = string.slice(1, -1).replaceAll("''", "'");
      tokens.push({ kind: "literal", value });
    } else if (number !== undefined) {
      tokens.push({ kind: "literal", value: Number(number) });
    } else if (name !== undefined) {
      tokens.push({ kind: "name", text: name.toLowerCase() });
    } else {
      tokens.push({ kind: "sign", text: sign ?? "" });
    }
  }
  return tokens;
}
function truth(value) {
  return isKnown(value) ? Boolean(value.value) : undefined;
}
function toNumber(value) {
  if (value === null)
    return 0;
  if (Predicate6.isString(value) || Predicate6.isBoolean(value)) {
    return Number(value);
  }
  return Predicate6.isNumber(value) ? value : Number.NaN;
}
function areEqual(left, right) {
  if (!isKnown(left) || !isKnown(right))
    return UNKNOWN;
  const [a, b] = [left.value, right.value];
  if (Predicate6.isString(a) && Predicate6.isString(b)) {
    return known(a.toLowerCase() === b.toLowerCase());
  }
  return known(toNumber(a) === toNumber(b));
}
function distinct(values) {
  const kept = Arr.dedupe(values);
  return kept.length > MAX_VALUES ? [UNKNOWN] : kept;
}
var isValue = (item) => isKnown(item) || Value.$is("Variable")(item) || Value.$is("Unknown")(item);
var asValue = (item) => isValue(item) ? item : known(item);
function dig(value, names) {
  let current = value;
  for (const name of names) {
    if (!isKnown(current) || name === undefined)
      return UNKNOWN;
    const parent = current.value;
    const entries = Predicate6.isObjectOrArray(parent) ? Object.entries(parent) : [];
    const entry = entries.find(([key]) => key.toLowerCase() === name);
    current = asValue(entry?.[1] ?? null);
  }
  return current;
}
function lookUp(context, names, scope) {
  const [name, ...rest] = names;
  if (name === undefined)
    return [UNKNOWN];
  if (context === "vars") {
    return [Value.Variable({ name: name.toUpperCase() })];
  }
  if (context === "runner" && name === "environment") {
    return [known("self-hosted")];
  }
  if (context !== "inputs" && context !== "matrix")
    return [UNKNOWN];
  const values = scope[context];
  if (values === undefined)
    return [UNKNOWN];
  return (values.get(name) ?? [known(null)]).map((value) => dig(value, rest));
}
function formatText(args) {
  const [templates = [UNKNOWN], ...parts] = args;
  return templates.map((template) => isKnown(template) ? known(toText(template.value).replaceAll(/\{(\d+)\}/gu, (_, index) => {
    const [part, ...others] = parts[Number(index)] ?? [];
    return part !== undefined && isKnown(part) && others.length === 0 ? toText(part.value) : "?";
  })) : template);
}
var isText = Predicate6.not(Predicate6.isObjectOrArray);
function ask(name, left, right) {
  if (!isKnown(left) || !isKnown(right))
    return UNKNOWN;
  if (name === "contains" && Array.isArray(left.value)) {
    const answers = left.value.map((item) => areEqual(asValue(item), right));
    if (answers.some((answer) => truth(answer) === true))
      return known(true);
    return answers.every(isKnown) ? known(false) : UNKNOWN;
  }
  if (!isText(left.value) || !isText(right.value))
    return known(false);
  const text = toText(left.value).toLowerCase();
  const part = toText(right.value).toLowerCase();
  if (name === "contains")
    return known(text.includes(part));
  return known(name === "startswith" ? text.startsWith(part) : text.endsWith(part));
}
function evaluateExpression(source, scope) {
  const tokens = tokenize(source);
  if (tokens === undefined)
    return [UNKNOWN];
  let at = 0;
  let isBroken = false;
  const take = (sign) => {
    const token = tokens[at];
    if (token?.kind !== "sign" || token.text !== sign)
      return false;
    at += 1;
    return true;
  };
  const expect = (sign) => {
    if (!take(sign))
      isBroken = true;
  };
  const readNames = () => {
    const names = [];
    for (;; ) {
      if (take(".")) {
        const token = tokens[at];
        at += 1;
        names.push(token?.kind === "name" ? token.text : undefined);
      } else if (take("[")) {
        const [index, ...others] = readOr();
        expect("]");
        names.push(index !== undefined && isKnown(index) && others.length === 0 ? toText(index.value).toLowerCase() : undefined);
      } else {
        return names;
      }
    }
  };
  const readCall = (name) => {
    const args = [];
    if (!take(")")) {
      do
        args.push(readOr());
      while (take(","));
      expect(")");
    }
    if (name === "format")
      return formatText(args);
    const [first = [UNKNOWN], second = [UNKNOWN]] = args;
    if (/^(?:contains|startswith|endswith)$/u.test(name)) {
      return distinct(first.flatMap((left) => second.map((right) => ask(name, left, right))));
    }
    if (name !== "fromjson")
      return [UNKNOWN];
    return first.map((value) => isKnown(value) ? Option2.match(parseJson(value.value), {
      onNone: () => UNKNOWN,
      onSome: known
    }) : value);
  };
  const readPrimary = () => {
    if (take("(")) {
      const values = readOr();
      expect(")");
      const names = readNames();
      return values.map((value) => dig(value, names));
    }
    const token = tokens[at];
    at += 1;
    if (token === undefined || token.kind === "sign") {
      isBroken = true;
      return [UNKNOWN];
    }
    if (token.kind === "literal")
      return [known(token.value)];
    if (take("(")) {
      const values = readCall(token.text);
      const names = readNames();
      return values.map((value) => dig(value, names));
    }
    if (CONSTANTS.has(token.text))
      return [known(CONSTANTS.get(token.text))];
    return lookUp(token.text, readNames(), scope);
  };
  const readNot = () => {
    if (!take("!"))
      return readPrimary();
    return readNot().map((value) => {
      const isTrue = truth(value);
      return isTrue === undefined ? UNKNOWN : known(!isTrue);
    });
  };
  const readComparison = () => {
    let left = readNot();
    for (;; ) {
      const isEqual = take("==");
      if (isEqual || take("!=")) {
        const right = readNot();
        left = distinct(left.flatMap((a) => right.map((b) => {
          const equal = areEqual(a, b);
          return isKnown(equal) ? known(equal.value === true === isEqual) : equal;
        })));
      } else if (["<", ">", "<=", ">="].some(take)) {
        readNot();
        left = [UNKNOWN];
      } else {
        return left;
      }
    }
  };
  const readAnd = () => {
    let left = readComparison();
    while (take("&&")) {
      const right = readComparison();
      left = distinct(left.flatMap((value) => {
        const isTrue = truth(value);
        if (isTrue === undefined)
          return [...right, known(false)];
        return isTrue ? right : [value];
      }));
    }
    return left;
  };
  const readOr = () => {
    let left = readAnd();
    while (take("||")) {
      const right = readAnd();
      left = distinct(left.flatMap((value) => {
        const isTrue = truth(value);
        if (isTrue === undefined)
          return [value, ...right];
        return isTrue ? [value] : right;
      }));
    }
    return left;
  };
  const values = readOr();
  return isBroken || at < tokens.length ? [UNKNOWN] : values;
}
function toText(value) {
  if (value === null || value === undefined)
    return "";
  if (Predicate6.isString(value))
    return value;
  return Option2.getOrElse(printJson(value), () => "");
}
function fill(text, scope) {
  let results = [{ text: "", gap: undefined }];
  let end = 0;
  for (const match of text.matchAll(EXPRESSION_RE)) {
    const before = text.slice(end, match.index);
    end = match.index + match[0].length;
    const values = evaluateExpression(match[1] ?? "", scope);
    const usable = results.length * values.length > MAX_VALUES ? [UNKNOWN] : values;
    results = results.flatMap((result) => usable.map((value) => ({
      text: `${result.text}${before}${isKnown(value) ? toText(value.value) : "?"}`,
      gap: result.gap ?? (isKnown(value) ? undefined : value)
    })));
  }
  const rest = text.slice(end);
  return results.map((result) => ({ ...result, text: result.text + rest }));
}
function fillTexts(text, scope) {
  return fill(text, scope).map((filled) => filled.text);
}
function wholeExpression(text) {
  const [match, ...others] = text.trim().matchAll(EXPRESSION_RE);
  return others.length === 0 && match?.[0] === text.trim() ? match[1] : undefined;
}
function evaluate(setting, scope) {
  if (!Predicate6.isString(setting))
    return [asValue(setting)];
  const source = wholeExpression(setting);
  if (source !== undefined)
    return evaluateExpression(source, scope);
  return fill(setting, scope).map(({ text, gap }) => gap ?? known(text));
}
function evaluateDeep(setting, scope, parents = []) {
  if (!Array.isArray(setting) && !isRecord5(setting)) {
    return evaluate(setting, scope);
  }
  if (parents.includes(setting))
    return [UNKNOWN];
  let results = [[]];
  for (const [key, item] of Object.entries(setting)) {
    const values = evaluateDeep(item, scope, [...parents, setting]);
    const usable = results.length * values.length > MAX_VALUES ? [UNKNOWN] : values;
    results = results.flatMap((entries) => usable.map((value) => [
      ...entries,
      [key, isKnown(value) ? value.value : value]
    ]));
  }
  return results.map((entries) => known(Array.isArray(setting) ? entries.map(([, item]) => item) : Object.fromEntries(entries)));
}
function canRun(condition, scope) {
  if (condition === undefined || condition === null)
    return true;
  const source = Predicate6.isString(condition) ? wholeExpression(condition) ?? condition : undefined;
  if (source?.includes("${{") === true)
    return true;
  const values = source === undefined ? [known(condition)] : evaluateExpression(source, scope);
  return values.some((value) => truth(value) !== false);
}
function readRecords(setting, scope) {
  return evaluate(setting, scope).flatMap((value) => isKnown(value) && Array.isArray(value.value) ? value.value.filter(isRecord5).map((entry) => new Map(Object.entries(entry).map(([key, item]) => [key.toLowerCase(), evaluateDeep(item, scope)]))) : []);
}
function matrixRows(strategy, scope) {
  const setting = isRecord5(strategy) ? strategy["matrix"] : undefined;
  if (setting === undefined || setting === null)
    return [new Map];
  return evaluate(setting, scope).flatMap((matrix) => {
    if (!isKnown(matrix) || !isRecord5(matrix.value))
      return [undefined];
    const { include, exclude, ...axes } = matrix.value;
    let rows = [new Map];
    for (const [key, setting] of Object.entries(axes)) {
      const items = evaluate(setting, scope).flatMap((value) => isKnown(value) && Array.isArray(value.value) ? value.value.map((item) => evaluateDeep(item, scope)) : [[UNKNOWN]]);
      const choices = rows.length * items.length > MAX_ROWS ? [items.flat()] : items;
      rows = rows.flatMap((row) => choices.map((choice) => new Map([...row, [key.toLowerCase(), choice]])));
    }
    const names = new Set(Object.keys(axes).map((key) => key.toLowerCase()));
    const excluded = readRecords(exclude, scope);
    const jobs = names.size === 0 ? [] : rows.filter((row) => !excluded.some((entry) => [...entry].every(([key, item]) => Equal.equals(row.get(key), item)))).map((row) => ({ row, all: row }));
    for (const entry of readRecords(include, scope)) {
      let isAdded = false;
      for (const job of jobs) {
        if (job.row.size === 0)
          continue;
        const fits = [...entry].every(([key, item]) => !names.has(key) || Equal.equals(job.row.get(key), item));
        if (!fits)
          continue;
        job.all = new Map([...job.all, ...entry]);
        isAdded = true;
      }
      if (!isAdded)
        jobs.push({ row: new Map, all: entry });
    }
    const isOpen = include !== undefined && evaluate(include, scope).some((value) => !isKnown(value));
    return [...jobs.map(({ all }) => all), ...isOpen ? [undefined] : []];
  });
}

// src/shell-commands.ts
import { Data as Data2 } from "effect";
var Command = Data2.taggedEnum();
var KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "}"
]);
var ESCAPES = { posix: "\\", cmd: "^" };
var HEREDOC_RE = /<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([\w.-]+))/uy;
var REDIRECTION_RE = /&?[<>]+[&|]?/uy;
var COMMENT_RES = {
  posix: /#[^\n]*/uy,
  cmd: /@?(?:rem\b|::)[^\n]*/iuy
};
var SPACE_ESCAPES = new Map([
  ["n", `
`],
  ["r", "\r"],
  ["t", "\t"]
]);
var BLANK_RE = /(?:\s|#.*)*/uy;
var FALLBACK_RE = /\{!?\w+(?:\[[^\]]*\])?:?[-+=?]/uy;
function matchAt(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.exec(text);
}
function readCommands(script, shell = "posix") {
  const isPosix = shell === "posix";
  const escape = ESCAPES[shell];
  let at = 0;
  let heredocs = [];
  const skipHeredocs = () => {
    for (const { end, hasTabs } of heredocs) {
      while (at < script.length) {
        const newline = script.indexOf(`
`, at);
        const stop = newline === -1 ? script.length : newline;
        const line = script.slice(at, stop).replace(/\r$/u, "");
        at = stop + 1;
        if ((hasTabs ? line.replace(/^\t+/u, "") : line) === end)
          break;
      }
    }
    heredocs = [];
  };
  const readSingleQuoted = () => {
    const end = script.indexOf("'", at + 1);
    const stop = end === -1 ? script.length : end;
    const text = script.slice(at + 1, stop);
    at = stop + 1;
    return text;
  };
  const readEscapedQuoted = () => {
    let text = "";
    at += 2;
    while (at < script.length && script[at] !== "'") {
      const isEscaped = script[at] === "\\";
      if (isEscaped)
        at += 1;
      const char = script[at] ?? "";
      text += (isEscaped ? SPACE_ESCAPES.get(char) : undefined) ?? char;
      at += 1;
    }
    at += 1;
    return text;
  };
  const readDoubleQuoted = (groups) => {
    let text = "";
    at += 1;
    while (at < script.length && script[at] !== '"') {
      const inner = readSubstitution(groups, true);
      if (inner !== undefined) {
        text += inner;
        continue;
      }
      if (script[at] === escape && isPosix)
        at += 1;
      text += script[at] ?? "";
      at += 1;
    }
    at += 1;
    return text;
  };
  const readQuoted = (groups) => {
    if (isPosix && script.startsWith("$'", at))
      return readEscapedQuoted();
    if (isPosix && script.startsWith('$"', at))
      at += 1;
    if (script[at] === '"')
      return readDoubleQuoted(groups);
    return script[at] === "'" && isPosix ? readSingleQuoted() : undefined;
  };
  const skipBrackets = (groups, close, isQuoted) => {
    const open = script[at];
    const hasPlainQuotes = isQuoted && matchAt(FALLBACK_RE, script, at) !== null;
    let depth = 0;
    while (at < script.length) {
      const char = script[at];
      if (char === escape)
        at += 2;
      else if (hasPlainQuotes && char === '"')
        readDoubleQuoted(groups);
      else if (!hasPlainQuotes && readQuoted(groups) !== undefined)
        continue;
      else if (readSubstitution(groups, isQuoted) === undefined) {
        at += 1;
        if (char === open)
          depth += 1;
        if (char === close)
          depth -= 1;
        if (depth === 0)
          return;
      }
    }
  };
  const readSubstitution = (groups, isQuoted) => {
    const start = at;
    if (isPosix && script[at] === "`") {
      at += 1;
      while (at < script.length && script[at] !== "`") {
        at += script[at] === "\\" ? 2 : 1;
      }
      const inner = script.slice(start + 1, at).replaceAll("\\`", "`");
      groups.push(Command.Group({ commands: readCommands(inner) }));
      at += 1;
    } else if (isPosix && script.startsWith("$((", at)) {
      at += 1;
      skipBrackets(groups, ")", false);
    } else if (script.startsWith("$(", at)) {
      at += 2;
      groups.push(Command.Group({ commands: readList(true) }));
    } else if (script.startsWith("${", at)) {
      at += 1;
      skipBrackets(groups, "}", isQuoted);
    } else {
      return;
    }
    return script.slice(start, at);
  };
  const skipPattern = (groups) => {
    at += matchAt(BLANK_RE, script, at)?.[0].length ?? 0;
    if (/^esac\b/u.test(script.slice(at, at + 5))) {
      at += 4;
      return false;
    }
    if (script[at] === "(")
      at += 1;
    while (at < script.length && script[at] !== ")") {
      const char = script[at];
      if (char === "\\")
        at += 2;
      else if (readQuoted(groups) !== undefined)
        continue;
      else if (char === "(")
        skipBrackets(groups, ")", false);
      else if (readSubstitution(groups, false) === undefined)
        at += 1;
    }
    at += 1;
    return true;
  };
  const readList = (isGroup) => {
    const commands = [];
    let words = [];
    let word;
    let isTarget = false;
    let isTest = false;
    let cases = 0;
    const add = (text) => {
      word = (word ?? "") + text;
    };
    const endWord = () => {
      const ended = word;
      word = undefined;
      if (ended === undefined)
        return;
      if (isTarget) {
        isTarget = false;
        return;
      }
      const start = words.findIndex((item) => !KEYWORDS.has(item));
      if (start === -1 && isPosix && ended === "[[") {
        isTest = script.includes("]]", at);
      } else if (start === -1 && ended === "esac" && cases > 0) {
        cases -= 1;
        return;
      }
      words.push(ended);
      if (isPosix && ended === "in" && words[start] === "case" && words.length === start + 3) {
        words = [];
        if (skipPattern(commands))
          cases += 1;
      }
    };
    const endCommand = () => {
      endWord();
      isTarget = false;
      if (words.length > 0)
        commands.push(Command.Words({ words }));
      words = [];
    };
    const readRedirection = () => {
      if (word !== undefined && /^\d+$/u.test(word))
        word = undefined;
      endWord();
      const heredoc = isPosix ? matchAt(HEREDOC_RE, script, at) : null;
      const end = heredoc?.[2] ?? heredoc?.[3] ?? heredoc?.[4];
      if (heredoc !== null && end !== undefined) {
        heredocs.push({ end, hasTabs: heredoc[1] === "-" });
        at += heredoc[0].length;
      } else {
        at += matchAt(REDIRECTION_RE, script, at)?.[0].length ?? 1;
        isTarget = script[at] !== "(";
      }
    };
    const readBracket = () => {
      const before = word ?? "";
      if (isPosix && before.endsWith("=")) {
        at += 1;
        commands.push(...readList(true).filter(Command.$is("Group")));
      } else if (isPosix && (script[at + 1] === "(" || /[@?*+]$/u.test(before) || before === "!" && words.some((item) => !KEYWORDS.has(item)))) {
        skipBrackets(commands, ")", false);
        add("()");
      } else {
        endWord();
        at += 1;
        const isFunction = words.length > 0 && matchAt(/\s*\)/uy, script, at) !== null;
        const group = readList(true);
        if (isFunction)
          words = [];
        else
          commands.push(Command.Group({ commands: group }));
      }
    };
    while (at < script.length) {
      if (isTest && word === "]]" && script.startsWith("]]", at - 2) && /[\s;&|)]/u.test(script[at] ?? "")) {
        endWord();
        isTest = false;
      }
      const canComment = word === undefined && (isPosix || words.length === 0);
      const comment = canComment ? matchAt(COMMENT_RES[shell], script, at) : null;
      if (comment !== null) {
        at += comment[0].length;
        continue;
      }
      const quoted = readQuoted(commands);
      if (quoted !== undefined) {
        add(quoted);
        continue;
      }
      const char = script[at] ?? "";
      if (char === escape) {
        const next = script[at + 1] ?? "";
        const isContinued = next === `
` || script.startsWith(`\r
`, at + 1);
        if (!isContinued)
          add(next);
        at += isContinued && next === "\r" ? 3 : 2;
      } else if (char === `
` && !isTest) {
        at += 1;
        skipHeredocs();
        endCommand();
      } else if (/\s/u.test(char)) {
        at += 1;
        endWord();
      } else if (char === "$" || char === "`") {
        const inner = readSubstitution(commands, false);
        add(inner ?? char);
        if (inner === undefined)
          at += 1;
      } else if (isTest) {
        add(char);
        at += 1;
      } else if (char === "<" || char === ">" || script.startsWith("&>", at)) {
        readRedirection();
      } else if (char === ";" || char === "&" || char === "|") {
        endCommand();
        const sign = matchAt(/;;&|;[;&]/uy, script, at)?.[0] ?? char;
        at += sign.length;
        if (cases > 0 && sign !== char && !skipPattern(commands))
          cases -= 1;
      } else if (char === "(") {
        readBracket();
      } else if (char === ")") {
        at += 1;
        if (isGroup)
          break;
        endCommand();
      } else {
        add(char);
        at += 1;
      }
    }
    endCommand();
    return commands;
  };
  return readList(false);
}

// src/powershell-commands.ts
var COMMENT_RE = /<#[\s\S]*?(?:#>|$)|#[^\n]*/uy;
var CALL_RE = /&(?!&)|\.(?=[\s"'$({])/uy;
var VARIABLE_RE = /\$(?:\{[^}]*\}?|[\w:?^$]*)/uy;
var NUMBER_RE = /(?:0x[\da-f]+|\.?\d[\d.]*)(?:[kmgtp]b|[dlnsuy])?(?![\w\\/])/iuy;
var NAME_RE = /[\w.:-]+/uy;
var EXPRESSION_RE2 = /[-+!@[\]:,=]/u;
var REDIRECTION_RE2 = /[1-6*]?>>?(?:&[12])?|</uy;
var PREFIX_RE = /(?:else|do|try|finally|return|exit|throw|(?:begin|process|end)(?=\s*\{))(?![\w-])/iuy;
var CLAUSE_RE = /(?:if|elseif|while|until|for|foreach|switch|catch|trap|function|filter|param|class|enum|using|break|continue)(?![\w-])/iuy;
function matchAt2(pattern, text, at) {
  pattern.lastIndex = at;
  return pattern.exec(text)?.[0] ?? "";
}
function readPowerShell(script) {
  let at = 0;
  const readSingleQuoted = (end) => {
    const found = script.indexOf(end, at);
    const stop = found === -1 ? script.length : found;
    const text = script.slice(at, stop);
    at = stop + end.length;
    return text;
  };
  const readDoubleQuoted = (end, groups) => {
    let text = "";
    while (at < script.length && !script.startsWith(end, at)) {
      if (script.startsWith("$(", at)) {
        text += readGroup(2, ")", groups);
        continue;
      }
      if (script[at] === "`")
        at += 1;
      text += script[at] ?? "";
      at += 1;
    }
    at += end.length;
    return text;
  };
  const readQuoted = (groups) => {
    const open = matchAt2(/@["'][ \t]*\r?\n|["']/uy, script, at);
    if (open === "")
      return;
    at += open.length;
    const isBlock = open.startsWith("@");
    if (isBlock)
      at -= 1;
    const quote = open.includes('"') ? '"' : "'";
    const end = isBlock ? `
${quote}@` : quote;
    return quote === '"' ? readDoubleQuoted(end, groups) : readSingleQuoted(end);
  };
  const readGroup = (open, close, groups, hasNames = false) => {
    at += open;
    groups.push(Command.Group({ commands: readBlock(close, hasNames) }));
    return "$()";
  };
  const readBlock = (close, hasNames) => {
    const commands = [];
    let mode = "start";
    let isName = hasNames;
    let clause = "";
    let words = [];
    let word;
    let isTarget = false;
    let isNamed = false;
    let isListed = false;
    const add = (text) => {
      if (mode === "start")
        mode = "expression";
      if (mode === "command")
        word = (word ?? "") + text;
      isListed = false;
    };
    const endWord = () => {
      if (word === undefined)
        return;
      if (!isTarget)
        words.push(word);
      isTarget = false;
      word = undefined;
    };
    const endStatement = () => {
      endWord();
      if (words.length > 0)
        commands.push(Command.Words({ words }));
      words = [];
      mode = "start";
      clause = "";
      isTarget = false;
      isListed = false;
    };
    const readStart = () => {
      const call = matchAt2(CALL_RE, script, at);
      at += call.length;
      if (call !== "")
        return "command";
      const plain = matchAt2(NUMBER_RE, script, at) || (isName ? matchAt2(NAME_RE, script, at) : "");
      at += plain.length;
      if (plain !== "")
        return "expression";
      const prefix = matchAt2(PREFIX_RE, script, at);
      const keyword = matchAt2(CLAUSE_RE, script, at);
      at += prefix.length + keyword.length;
      if (prefix !== "")
        return "start";
      clause = keyword.toLowerCase();
      return keyword !== "" || EXPRESSION_RE2.test(script[at] ?? "") ? "expression" : "command";
    };
    while (at < script.length) {
      const char = script[at] ?? "";
      if (char !== "(")
        isNamed = false;
      const comment = word === undefined ? matchAt2(COMMENT_RE, script, at) : "";
      if (comment !== "") {
        at += comment.length;
        continue;
      }
      const gap = matchAt2(isListed ? /\s+/uy : /(?:[^\S\n]|`\r?\n)+/uy, script, at) || (clause === "" ? "" : matchAt2(/\s+(?=\{)/uy, script, at));
      if (gap !== "") {
        at += gap.length;
        endWord();
        continue;
      }
      const quoted = readQuoted(commands);
      if (quoted !== undefined) {
        add(quoted);
      } else if (char === close) {
        at += 1;
        break;
      } else if (script.startsWith("$(", at) || script.startsWith("@(", at)) {
        add(readGroup(2, ")", commands));
      } else if (script.startsWith("@{", at)) {
        add(readGroup(2, "}", commands, true));
      } else if (char === "(") {
        const isCall = mode === "expression" && isNamed;
        add(readGroup(1, ")", commands, isCall));
        if (clause === "param")
          endStatement();
      } else if (char === "{") {
        endWord();
        readGroup(1, "}", commands, /^(?:switch|enum)$/u.test(clause));
        if (clause !== "" || hasNames) {
          endStatement();
          isName = hasNames;
        }
      } else if (char === "$") {
        const variable = matchAt2(VARIABLE_RE, script, at);
        add(variable);
        at += variable.length;
      } else if (/[\n;|)}]/u.test(char) || char === "&" && (mode !== "start" || script[at + 1] === "&")) {
        at += script.startsWith("&&", at) ? 2 : 1;
        if (char !== `
` || mode !== "start") {
          isName = hasNames && char !== "|";
        }
        endStatement();
      } else if (mode === "start") {
        mode = readStart();
      } else if (mode === "expression") {
        const name = matchAt2(NAME_RE, script, at);
        at += name.length || 1;
        isNamed = script[at] === "(" && /^[^-]/u.test(name);
        if (/^in$/iu.test(name) || char === "=") {
          mode = "start";
          isName = false;
        }
      } else {
        const redirection = word === undefined || char === ">" ? matchAt2(REDIRECTION_RE2, script, at) : "";
        if (redirection !== "") {
          endWord();
          at += redirection.length;
          isTarget = !redirection.includes("&");
          continue;
        }
        if (char === "`")
          at += 1;
        add(script[at] ?? "");
        isListed = char === ",";
        at += 1;
      }
    }
    endStatement();
    return commands;
  };
  return readBlock(undefined, false);
}

// src/tsconfig.ts
import * as fsp from "node:fs/promises";
import * as path8 from "node:path";
import { Effect as Effect8, Predicate as Predicate7, Result as Result10 } from "effect";
function getStringArray(value) {
  return Array.isArray(value) ? value.filter(Predicate7.isString) : [];
}
var readJsoncFile = Effect8.fn("readJsoncFile")(function* (filePath) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result10.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`
    });
  }
  return parsed.success;
});
var followLink = (filePath) => Effect8.tryPromise({
  try: () => fsp.realpath(filePath),
  catch: () => {
    return;
  }
}).pipe(Effect8.orElseSucceed(() => filePath));
var followInstalled = Effect8.fnUntraced(function* (fromDir, dir, config) {
  const fsSvc = yield* DoctorFileSystem;
  const real = yield* followLink(config);
  let checkout = fromDir;
  while (checkout !== dir && !(yield* fsSvc.exists(path8.join(checkout, ".git")))) {
    checkout = path8.dirname(checkout);
  }
  let here = yield* followLink(checkout);
  let there = path8.dirname(yield* followLink(path8.join(dir, "node_modules")));
  while (here !== there && path8.basename(here) === path8.basename(there)) {
    here = path8.dirname(here);
    there = path8.dirname(there);
  }
  if (here === there || !real.startsWith(there + path8.sep))
    return real;
  const own = path8.join(here, path8.relative(there, real));
  return (yield* fsSvc.exists(own)) ? own : real;
});
var resolveTsconfigExtendsPath = Effect8.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect8.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [`${basePath}.json`, path8.join(basePath, "tsconfig.json"), basePath];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  const firstConfig = Effect8.fnUntraced(function* (paths) {
    for (const candidate of paths) {
      const config = yield* tryCandidates(candidate);
      if (config !== undefined)
        return config;
    }
    return;
  });
  if (specifier.startsWith(".") || path8.isAbsolute(specifier)) {
    return yield* tryCandidates(path8.resolve(fromDir, specifier));
  }
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const inner = parts.slice(nameLength).join("/");
  let searchDir = fromDir;
  for (;; ) {
    const pkgDir = path8.join(searchDir, "node_modules", ...parts.slice(0, nameLength));
    const pkgRaw = yield* readJsoncFile(path8.join(pkgDir, "package.json")).pipe(Effect8.orElseSucceed(() => {
      return;
    }));
    const fields = isRecord5(pkgRaw) ? pkgRaw : {};
    const exported = targetsOf(exportEntries(fields["exports"]), inner === "" ? "." : `./${inner}`).filter((target) => /^\.\/.*(?<!\.[cm]?[jt]sx?)$/u.test(target));
    const byFolder = inner === "" ? getStringArray([fields["tsconfig"], "tsconfig.json"]) : [inner];
    const found = yield* firstConfig([...exported, ...byFolder].map((target) => path8.join(pkgDir, target)));
    if (found !== undefined) {
      return yield* followInstalled(fromDir, searchDir, found);
    }
    const parent = path8.dirname(searchDir);
    if (parent === searchDir)
      return;
    searchDir = parent;
  }
});
var CONFIG_DIR = "${configDir}";
function withAbsoluteFolders(options, dir) {
  const result = { ...options };
  for (const key of ["baseUrl", "outDir", "declarationDir", "rootDir"]) {
    const folder = result[key];
    if (Predicate7.isString(folder) && !folder.startsWith(CONFIG_DIR)) {
      result[key] = path8.resolve(dir, folder);
    }
  }
  return result;
}
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect8.gen(function* () {
  const normalizedPath = path8.resolve(tsconfigPath);
  if (visited.has(normalizedPath)) {
    return {
      compilerOptions: {},
      pathsDir: undefined,
      unresolvedExtends: []
    };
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
  const dir = path8.dirname(normalizedPath);
  const mergedOptions = {};
  let pathsDir;
  const unresolvedExtends = [];
  const extList = Predicate7.isString(raw["extends"]) ? [raw["extends"]] : getStringArray(raw["extends"]);
  for (const ext of extList) {
    const resolvedExt = yield* resolveTsconfigExtendsPath(dir, ext);
    if (resolvedExt === undefined) {
      unresolvedExtends.push(ext);
      continue;
    }
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect8.orElseSucceed(() => ({
      compilerOptions: {},
      pathsDir: undefined,
      unresolvedExtends: [ext]
    })));
    Object.assign(mergedOptions, parentConfig.compilerOptions);
    pathsDir = parentConfig.pathsDir ?? pathsDir;
    for (const missing of parentConfig.unresolvedExtends) {
      unresolvedExtends.push(missing);
    }
  }
  if (isRecord5(raw["compilerOptions"])) {
    Object.assign(mergedOptions, withAbsoluteFolders(raw["compilerOptions"], dir));
    if (raw["compilerOptions"]["paths"] !== undefined)
      pathsDir = dir;
  }
  return { compilerOptions: mergedOptions, pathsDir, unresolvedExtends };
});
var resolveTsconfigPaths = Effect8.fn("resolveTsconfigPaths")(function* (tsconfigPath) {
  const configDir = path8.dirname(path8.resolve(tsconfigPath));
  const { compilerOptions, pathsDir } = yield* resolveTsconfig(tsconfigPath);
  const absolute = (folder, from) => path8.resolve(from, folder.replace(CONFIG_DIR, () => configDir));
  const folder = (key) => {
    const value = compilerOptions[key];
    return Predicate7.isString(value) ? absolute(value, configDir) : undefined;
  };
  const aliases = new Map;
  const base = folder("baseUrl") ?? pathsDir ?? configDir;
  const paths = compilerOptions["paths"];
  for (const [alias, targets] of Object.entries(isRecord5(paths) ? paths : {})) {
    aliases.set(alias, getStringArray(targets).map((target) => absolute(target, base)));
  }
  const rootDir = folder("rootDir");
  const result = {
    aliases,
    outDirs: [folder("outDir"), folder("declarationDir")].filter(Predicate7.isNotUndefined),
    rootDirs: rootDir === undefined ? [configDir, path8.join(configDir, "src")] : [rootDir]
  };
  return result;
});

// src/self-hosted.ts
var OWN_LABEL_RE = /self-hosted/iu;
var GITHUB_LABEL_RE = /^(?:ubuntu|macos|windows)-|(?:^|[^a-z])(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
var CLOUD_LABEL_RE = /^(?:(?:blacksmith|buildjet|codspeed|depot|namespace-profile|nscloud|tenki|ubicloud|warp)-|ghcr\.io\/cirruslabs\/)/iu;
var WINDOWS_LABEL_RE = /(?<![a-z])win(?:dows)?(?![a-z])/iu;
var UNIX_LABEL_RE = /linux|ubuntu|macos|darwin/iu;
var RUNNER_VARIABLE_RE = /^CI_(?:\w+_)?RUNNER$|SELF_HOSTED/u;
var SHARED_WORKFLOW_RE = /^MaxFabian25\/effect-config\/\.github\/workflows\/(effect-verify|run-tests)\.yml@/iu;
var LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/([^/@]+)$/u;
var COMMAND_ACTION_RE = /^(?:nick-(?:fields|invision)\/retry|wandalen\/wretry\.action|gabrielbb\/xvfb-action|coactions\/setup-xvfb)@/iu;
var WRAPPERS = new Map([
  ["sudo", /^(?:-[ugpCDRTUrth]|--(?:user|group|prompt|chdir|host))$/u],
  ["env", /^(?:-[uC]|--(?:unset|chdir))$/u],
  ["exec", /^-a$/u],
  ["command", undefined],
  ["call", undefined],
  ["corepack", undefined],
  [
    "start-process",
    /^-(?:argumentlist|args|credential|redirectstandard\w+|verb|windowstyle|workingdirectory)$/iu
  ],
  ["time", /^-[fo]$/u],
  ["timeout", /^(?:-[sk]|--(?:signal|kill-after))$/u],
  ["nice", /^(?:-n|--adjustment)$/u],
  ["ionice", /^(?:-[cn]|--(?:class|classdata))$/u],
  ["nohup", undefined],
  ["setsid", undefined],
  ["stdbuf", /^-[ioe]$/u],
  ["xargs", /^(?:-[InPLdsaE]|--(?:max-args|max-procs|max-lines|delimiter))$/u],
  ["caffeinate", /^-[tw]$/u],
  ["bunx", /^(?:-p|--(?:package|cwd))$/u],
  ["npx", /^(?:-[pw]|--(?:package|prefix|workspace))$/u],
  ["uvx", /^(?:-p|--(?:from|with|python))$/u],
  ["xvfb-run", /^(?:-[nsefpw]|--(?:server-num|server-args|error-file|wait))$/u],
  ["cross-env", undefined],
  ["dotenv", /^-[evc]$/u],
  ["dotenv-cli", /^-[evc]$/u],
  ["c8", /^(?:-[ronx]|--(?:reporter|reports-dir|include|exclude))$/u],
  ["nyc", /^(?:-[rnx]|--(?:reporter|report-dir|include|exclude))$/u]
]);
var MARKED = new Map([
  ["mise", { verb: /^(?:x|exec)$/u, marker: /^--$/u }],
  ["percy", { verb: /^exec$/u, marker: /^--$/u }],
  ["cli", { verb: /^exec$/u, marker: /^--$/u }],
  ["doppler", { verb: /^run$/u, marker: /^--$/u }],
  ["infisical", { verb: /^run$/u, marker: /^--$/u }],
  ["op", { verb: /^run$/u, marker: /^--$/u }],
  ["nix", { verb: /^(?:develop|shell)$/u, marker: /^(?:-c|--command)$/u }]
]);
var CONTAINER_SWITCH_RE = /^(?:-[itdPqT]+|--(?:rm|init|interactive|tty|detach|privileged|read-only|publish-all|quiet|no-healthcheck|oom-kill-disable|no-(?:tty|TTY|deps)|build|service-ports|use-aliases|remove-orphans|quiet-pull))$|^--[\w-]+=|^-[a-zA-Z]./u;
var CONTAINER_TOOL_RE = /^(?:docker|podman|nerdctl)$/u;
var COMPOSE_RE = /^(?:docker|podman)-compose$/u;
var PRINT_RE = /^(?:echo|printf|write-(?:host|output))$/iu;
var PYTHON_RUNNERS = new Set([
  "uv",
  "pipx",
  "poetry",
  "pipenv",
  "pdm",
  "rye"
]);
var SCRIPT_STARTERS = new Set([
  "concurrently",
  "npm-run-all",
  "run-p",
  "run-s",
  "start-server-and-test",
  "start-test"
]);
var SHELLS = new Set(["bash", "sh", "zsh", "dash"]);
var POWERSHELL_RE = /^(?:pwsh|powershell)$/u;
var CHANGE_FOLDER_RE = /^(?:cd|chdir|sl|pushd|popd|(?:set|push|pop)-location)$/iu;
var ASSIGNMENT_RE = /^\w+\+?=/u;
var WRAPPER_ARGUMENT_RE = /^(?:-.*|\w+=.*|\{\}|\d+(?:\.\d+)?[smhd]?)$/su;
var SCRIPT_RUNNERS = new Set(["bun", "npm", "pnpm", "yarn"]);
var NPM_SHORTHANDS = new Map([
  ["test", "test"],
  ["tst", "test"],
  ["t", "test"],
  ["start", "start"],
  ["stop", "stop"],
  ["restart", "restart"]
]);
var PNPM_OR_YARN_BUILT_IN = new Set([
  "approve-builds",
  "bin",
  "cache",
  "config",
  "constraints",
  "dedupe",
  "deploy",
  "doctor",
  "env",
  "fetch",
  "help",
  "import",
  "licenses",
  "list",
  "login",
  "logout",
  "ls",
  "node",
  "npm",
  "pack",
  "plugin",
  "prune",
  "rebuild",
  "root",
  "self-update",
  "server",
  "set",
  "setup",
  "store",
  "up",
  "version",
  "versions",
  "workspace",
  "workspaces"
]);
var BUILT_IN = new Set([
  "add",
  "audit",
  "create",
  "dlx",
  "exec",
  "fmt",
  "info",
  "init",
  "link",
  "outdated",
  "patch",
  "pm",
  "publish",
  "remove",
  "repl",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x"
]);
var INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare"
];
var ELSEWHERE_RE = /^(?:--filter|--workspaces?|--recursive|--global|-[Frwg])(?:=|$)/u;
var isElsewhereFlag = (flag, runner) => ELSEWHERE_RE.test(flag) && !(flag === "-w" && runner === "pnpm");
var asFields = (value) => isRecord5(value) ? value : {};
var asList = (value) => Array.isArray(value) ? value : [];
function firstFound(items, find) {
  return Effect9.gen(function* () {
    for (const item of items) {
      const found = yield* find(item);
      if (found !== undefined)
        return found;
    }
    return;
  });
}
function unwrap(command) {
  const nothing = { words: [], isElsewhere: false };
  let words = command;
  let isElsewhere = false;
  let at = 0;
  const skip = (isFlag, hasValue) => {
    for (let flag = words[at];flag !== undefined; flag = words[at]) {
      if (!isFlag.test(flag))
        return;
      at += hasValue(flag) ? 2 : 1;
    }
  };
  for (;; ) {
    const word = words[at];
    if (word === undefined)
      return nothing;
    const name = baseName(word);
    const next = words[at + 1] ?? "";
    const verb = SCRIPT_RUNNERS.has(name) ? findVerb(words, at) : -1;
    const marked = MARKED.get(name);
    const isCompose = COMPOSE_RE.test(name) || CONTAINER_TOOL_RE.test(name) && next === "compose";
    if (KEYWORDS.has(word) || ASSIGNMENT_RE.test(word)) {
      at += 1;
    } else if (word === "function") {
      at += 2;
    } else if (name === "yarn" && /^workspaces?$/u.test(words[verb] ?? "")) {
      const flag = words[verb] === "workspace" ? "--filter" : "--recursive";
      const start = words[verb + 1] === "foreach" ? verb + 2 : verb + 1;
      words = [word, flag, ...words.slice(start)];
      at = 0;
    } else if (/^(?:x|exec|dlx)$/u.test(words[verb] ?? "")) {
      const flags = words.slice(at, verb).map((flag) => flag.split("=")[0]);
      isElsewhere ||= flags.some((flag = "") => FOLDER_FLAGS.has(flag) || isElsewhereFlag(flag, name));
      at = verb + 1;
      skip(WRAPPER_ARGUMENT_RE, (flag) => /^(?:-[pw]|--package|--workspace)$/u.test(flag));
    } else if (WRAPPERS.has(name)) {
      const start = at + 1;
      at = start;
      const flags = WRAPPERS.get(name);
      skip(WRAPPER_ARGUMENT_RE, (flag) => flags?.test(flag) === true);
      const isLook = words.slice(start, at).some((flag) => /^-p?[vV]/u.test(flag));
      if (name === "command" && isLook)
        return nothing;
    } else if (PYTHON_RUNNERS.has(name) && next === "run") {
      at += 2;
      skip(WRAPPER_ARGUMENT_RE, (flag) => /^(?:-p|--(?:with|spec|python|project|directory|extra|group|package|env-file))$/u.test(flag));
    } else if (marked?.verb.test(next)) {
      const start = at;
      const marker = words.findIndex((arg, index) => index > start && marked.marker.test(arg));
      if (marker === -1)
        return nothing;
      at = marker + 1;
    } else if (isCompose || CONTAINER_TOOL_RE.test(name) && /^(?:run|exec)$/u.test(next)) {
      if (isCompose) {
        at += next === "compose" ? 2 : 1;
        skip(/^-/u, (flag) => /^(?:-[fp]|--(?:file|profile|project-name|project-directory|env-file|ansi|progress|parallel))$/u.test(flag));
        if (!/^(?:run|exec)$/u.test(words[at] ?? ""))
          return nothing;
        at += 1;
      } else {
        at += 2;
      }
      skip(/^-/u, (flag) => !CONTAINER_SWITCH_RE.test(flag));
      at += 1;
      isElsewhere = true;
    } else {
      return { words: words.slice(at), isElsewhere };
    }
  }
}
function readScriptCall(words) {
  const [word = "", ...args] = words;
  const runner = baseName(word);
  if (!SCRIPT_RUNNERS.has(runner))
    return;
  const isInstall = (name) => /^(?:install|i|ci)$/u.test(name);
  let folder;
  let isRun = false;
  let isElsewhere = false;
  let isAlone = false;
  let name;
  let command = [];
  for (let at = 0;at < args.length; at += 1) {
    const arg = args[at] ?? "";
    const [flag = "", value] = arg.split("=", 2);
    if (arg === "--" && name !== undefined)
      break;
    if (FOLDER_FLAGS.has(flag)) {
      folder = value ?? args[at + 1] ?? "?";
      if (value === undefined)
        at += 1;
    } else if (isElsewhereFlag(arg, runner)) {
      isElsewhere = true;
      if (takesNext(arg, runner))
        at += 1;
    } else if (/^(?:--version|-v|--help|-h)$/u.test(arg)) {
      return;
    } else if (arg.startsWith("-")) {
      isAlone ||= arg === "--ignore-scripts";
      if (takesNext(arg, runner))
        at += 1;
    } else if (!isRun && /^run(?:-script)?$/u.test(arg)) {
      isRun = true;
    } else if (name === undefined) {
      name = arg;
      if (runner !== "npm")
        command = args.slice(at);
      if (runner !== "npm" && (isRun || !isInstall(arg)))
        break;
    }
  }
  if (!isRun) {
    if (name === undefined ? runner === "yarn" : isInstall(name)) {
      return {
        names: isElsewhere || isAlone ? [] : INSTALL_SCRIPTS,
        folder,
        command: []
      };
    }
    if (runner === "npm")
      name = NPM_SHORTHANDS.get(name ?? "");
    else if (BUILT_IN.has(name ?? "") || (runner === "bun" ? /^(?:test|build)$/u.test(name ?? "") : PNPM_OR_YARN_BUILT_IN.has(name ?? ""))) {
      return;
    }
  }
  if (name === undefined)
    return;
  const names = isAlone ? [name] : [`pre${name}`, name, `post${name}`];
  return { names: isElsewhere ? [] : names, folder, command };
}
function readStarted(words) {
  const starter = baseName(words[0] ?? "");
  return words.slice(1).flatMap((word, index) => {
    if (word.startsWith("-") || /^(?:-n|--names)$/u.test(words[index] ?? "")) {
      return [];
    }
    const script = /^(?:npm|pnpm|yarn|bun|node):(.+)$/su.exec(word)?.[1];
    if (starter === "concurrently") {
      return [
        script === undefined ? word : `npm run ${script.replaceAll("*", "**")}`
      ];
    }
    const isCommand = starter.startsWith("start-") && /\s/u.test(word);
    return [isCommand ? word : `npm run ${word}`];
  });
}
function fits(script, pattern) {
  const star = pattern.indexOf("*");
  if (star === -1)
    return script === pattern;
  if (!script.startsWith(pattern.slice(0, star)))
    return false;
  const stars = /^\*+/u.exec(pattern.slice(star))?.[0].length ?? 1;
  const after = pattern.slice(star + stars);
  const rest = script.slice(star);
  const colon = stars === 1 ? rest.indexOf(":") : -1;
  const end = colon === -1 ? rest.length : colon;
  for (let at = 0;at <= end; at += 1) {
    if (fits(rest.slice(at), after))
      return true;
  }
  return false;
}
var matchScripts = (name, scripts) => Object.keys(scripts).filter((script) => fits(script, name));
function readInlineScript(words) {
  let isInline = false;
  for (let at = 1;at < words.length; at += 1) {
    const word = words[at] ?? "";
    if (word === "--")
      return isInline ? words[at + 1] : undefined;
    if (!/^[-+]/u.test(word))
      return isInline ? word : undefined;
    if (/^-[a-z]*c/u.test(word))
      isInline = true;
    if (/^[-+][a-z]*o/iu.test(word))
      at += 1;
  }
  return;
}
function enter(from, to) {
  if (from === undefined || /^(?:[-/~\\]|[a-z]:)|[$?`]/iu.test(to)) {
    return;
  }
  const folder = path9.posix.normalize(path9.posix.join(from, to.replaceAll("\\", "/")));
  return folder.startsWith("..") ? undefined : folder;
}
function readFolder(setting, scope) {
  const [folder, ...others] = evaluate(setting ?? ".", scope);
  return folder !== undefined && isKnown(folder) && others.length === 0 ? enter(".", toText(folder.value) || ".") : undefined;
}
function readEvents(on) {
  const names = Predicate8.isString(on) ? [on] : asList(on).filter(Predicate8.isString);
  return names.length === 0 ? asFields(on) : Object.fromEntries(names.map((name) => [name, null]));
}
function readShell(settings, scope) {
  for (const setting of settings) {
    const [shell = UNKNOWN] = evaluate(setting ?? "", scope);
    if (!isKnown(shell))
      return "posix";
    const name = baseName(toText(shell.value).trim().split(/\s/u)[0] ?? "");
    if (name === "")
      continue;
    if (POWERSHELL_RE.test(name))
      return "powershell";
    if (name === "cmd")
      return "cmd";
    return SHELLS.has(name) ? "posix" : undefined;
  }
  return "posix";
}
var findSelfHosted = Effect9.fn("findSelfHosted")(function* (tool, root, workflowTexts) {
  const fsSvc = yield* DoctorFileSystem;
  const readYaml = (text) => {
    const parsed = Yaml.parse(text);
    return Result11.isSuccess(parsed) && isRecord5(parsed.success) ? parsed.success : undefined;
  };
  const workflows = new Map([...workflowTexts].flatMap(([file, text]) => {
    const workflow = readYaml(text);
    return workflow === undefined ? [] : [[file, workflow]];
  }));
  const packages = new Map;
  const readScripts = Effect9.fnUntraced(function* (folder) {
    let current = folder;
    for (;; ) {
      const read = packages.get(current);
      if (read !== undefined)
        return { folder: current, scripts: read };
      const file = path9.join(root, current, "package.json");
      if (yield* fsSvc.exists(file)) {
        const pkg = yield* readJsoncFile(file).pipe(Effect9.orElseSucceed(() => {
          return;
        }));
        const scripts = asFields(asFields(pkg)["scripts"]);
        packages.set(current, scripts);
        return { folder: current, scripts };
      }
      if (current === ".")
        return { folder: current, scripts: {} };
      current = path9.posix.dirname(current);
    }
  });
  const findInScript = (script, folder, seen, shell) => {
    const commands = shell === "powershell" ? readPowerShell(script) : readCommands(script, shell);
    return findInCommands(commands, folder, seen);
  };
  const findInCommands = (commands, start, seen) => {
    let folder = start;
    return firstFound(commands, (command) => {
      if (Command.$is("Group")(command)) {
        return findInCommands(command.commands, folder, seen);
      }
      const { words, isElsewhere } = unwrap(command.words);
      if (!isElsewhere && PRINT_RE.test(words[0] ?? "")) {
        return Effect9.undefined;
      }
      const image = findPulledImage(command.words);
      if (image !== undefined)
        return Effect9.succeed(image);
      if (CHANGE_FOLDER_RE.test(words[0] ?? "")) {
        const isFlag = /^-(?:literal)?path$/iu.test(words[1] ?? "");
        folder = enter(folder, words[isFlag ? 2 : 1] ?? "?");
      }
      return findInWords(words, isElsewhere ? undefined : folder, seen);
    });
  };
  const describeImage = (name) => {
    const image = tool.image?.exec(name.replace(/^docker:\/\//u, ""))?.[0];
    return image === undefined ? undefined : { use: `the image \`${image}\``, through: [] };
  };
  const findPulledImage = (words) => {
    const start = words.findIndex((word) => CONTAINER_TOOL_RE.test(baseName(word)));
    const args = start === -1 ? [] : words.slice(start + 1);
    const verb = args.findIndex((arg) => /^(?:pull|run|create|build)$/u.test(arg));
    return verb === -1 ? undefined : args.slice(verb + 1).map((arg) => describeImage(arg.replace(/^[\w-]+=/u, ""))).find((use) => use !== undefined);
  };
  const findInWords = Effect9.fnUntraced(function* (words, folder, seen) {
    const use = tool.describe(words);
    if (use !== undefined)
      return { use, through: [] };
    const name = baseName(words[0] ?? "");
    if (name === "eval") {
      return yield* findInScript(words.slice(1).join(" "), folder, seen);
    }
    if (SHELLS.has(name)) {
      return yield* findInScript(readInlineScript(words) ?? "", folder, seen);
    }
    const isPowerShell = POWERSHELL_RE.test(name);
    if (isPowerShell || name === "cmd") {
      const flag = words.findIndex((word) => (isPowerShell ? /^-[cf]/iu : /^\/[ck]$/iu).test(word));
      const isScript = flag !== -1 && !/^-f/iu.test(words[flag] ?? "");
      const script = isScript ? words.slice(flag + 1).join(" ") : "";
      const shell = isPowerShell ? "powershell" : "cmd";
      return yield* findInScript(script, folder, seen, shell);
    }
    if (name === "effect-config" && words[1] === "checks") {
      return folder === undefined || words.includes("--list") ? undefined : yield* findInChecks(folder, seen);
    }
    if (SCRIPT_STARTERS.has(name)) {
      return yield* firstFound(readStarted(words), (script) => findInScript(script, folder, seen));
    }
    const call = readScriptCall(words);
    if (call === undefined)
      return;
    const place = enter(folder, call.folder ?? ".");
    const pkg = place === undefined ? undefined : yield* readScripts(place);
    const scripts = pkg?.scripts ?? {};
    const names = call.names.flatMap((script) => matchScripts(script, scripts));
    if (names.length === 0) {
      const inner = unwrap(call.command);
      return call.command.length === 0 ? undefined : yield* findInWords(inner.words, inner.isElsewhere ? undefined : place, seen);
    }
    if (pkg === undefined)
      return;
    return yield* firstFound(names, (script) => {
      const body = pkg.scripts[script];
      const key = `${pkg.folder}#${script}`;
      if (!Predicate8.isString(body) || seen.has(key))
        return Effect9.undefined;
      seen.add(key);
      const file = path9.posix.join(pkg.folder, "package.json");
      return through(`script \`${script}\` in ${file}`, findInScript(body, pkg.folder, seen));
    });
  });
  const findInChecks = Effect9.fnUntraced(function* (folder, seen) {
    const file = path9.posix.join(folder, CHECKS_FILE2);
    if (seen.has(file))
      return;
    seen.add(file);
    const text = yield* fsSvc.readText(path9.join(root, file)).pipe(Effect9.orElseSucceed(() => ""));
    const config = parseChecks2(text);
    if (Result11.isFailure(config))
      return;
    return yield* firstFound(config.success.checks, ({ name, run }) => through(`check \`${name}\` in ${file}`, findInScript(run ?? "", folder, seen)));
  });
  const searched = new Map;
  const search = Effect9.fnUntraced(function* (script, folder, shell) {
    const key = [shell, folder, script].join("\x00");
    if (!searched.has(key)) {
      searched.set(key, yield* findInScript(script, folder, new Set, shell));
    }
    return searched.get(key);
  });
  const through = (step, found) => Effect9.map(found, (result) => result === undefined ? undefined : { use: result.use, through: [...result.through, step] });
  const readInputs = (declared, passed, scope, fallback) => {
    const given = new Map(Object.entries(asFields(passed)).map(([name, value]) => [name.toLowerCase(), value]));
    return new Map(Object.entries(asFields(declared)).map(([name, input]) => {
      const key = name.toLowerCase();
      return [
        key,
        given.has(key) ? evaluate(given.get(key), scope) : fallback(asFields(input))
      ];
    }));
  };
  const actions = new Map;
  const readAction = Effect9.fnUntraced(function* (folder) {
    if (actions.has(folder))
      return actions.get(folder);
    let action;
    for (const name of ["action.yaml", "action.yml"]) {
      const file = path9.join(root, folder, name);
      if (!(yield* fsSvc.exists(file)))
        continue;
      const text = yield* fsSvc.readText(file).pipe(Effect9.orElseSucceed(() => ""));
      action = asFields(readYaml(text));
    }
    actions.set(folder, action);
    return action;
  });
  const findInAction = Effect9.fnUntraced(function* (uses, passed, scope, trail) {
    const folder = enter(".", uses);
    if (folder === undefined || trail.includes(folder))
      return;
    const action = yield* readAction(folder);
    if (action === undefined)
      return;
    const inputs = readInputs(action["inputs"], passed, scope, (input) => evaluate(input["default"] ?? "", { ...scope, inputs: undefined }));
    const texts = new Map([...inputs].map(([key, values]) => [
      key,
      values.map((value) => isKnown(value) ? known(toText(value.value)) : value)
    ]));
    const runs = asFields(action["runs"]);
    const image = describeImage(toText(runs["image"]));
    const found = image === undefined ? findInSteps(runs["steps"], [], { ...scope, inputs: texts }, [
      ...trail,
      folder
    ]) : Effect9.succeed(image);
    return yield* through(`the action ${uses}`, found);
  });
  const findInSteps = (steps, defaults, scope, trail) => firstFound(asList(steps).map(asFields), (step) => {
    if (!canRun(step["if"], scope))
      return Effect9.undefined;
    const { uses, run } = step;
    if (Predicate8.isString(uses)) {
      const image = uses.startsWith("docker://") ? describeImage(uses) : undefined;
      if (image !== undefined)
        return Effect9.succeed(image);
      const action = tool.action.exec(uses)?.[0];
      if (action !== undefined) {
        return Effect9.succeed({ use: `\`${action}\``, through: [] });
      }
      if (uses.startsWith("./")) {
        return findInAction(uses, step["with"], scope, trail);
      }
      if (!COMMAND_ACTION_RE.test(uses))
        return Effect9.undefined;
      const passed = asFields(step["with"]);
      const command = passed["command"] ?? passed["run"];
      const own = asFields(defaults.at(-1));
      const shell = readShell([passed["shell"], own["shell"]], scope);
      if (shell === undefined)
        return Effect9.undefined;
      const folder = passed["working-directory"] ?? passed["current_path"];
      return firstFound(fillTexts(toText(command), scope), (script) => search(script, readFolder(folder, scope), shell));
    }
    if (!Predicate8.isString(run))
      return Effect9.undefined;
    const settings = (key) => [step, ...defaults.map(asFields)].map((place) => place[key]);
    const shell = readShell(settings("shell"), scope);
    if (shell === undefined)
      return Effect9.undefined;
    const start = readFolder(settings("working-directory").find(Predicate8.isNotNullish), scope);
    return firstFound(fillTexts(run, scope), (script) => search(script, start, shell));
  });
  const readLabels = (setting, scope) => evaluate(setting, scope).flatMap((value) => {
    if (Value.$is("Variable")(value))
      return [`vars.${value.name}`];
    if (!isKnown(value))
      return [];
    if (Predicate8.isString(value.value))
      return [value.value.trim()];
    const labels = isRecord5(value.value) ? [value.value["labels"]] : asList(value.value);
    return labels.flatMap((label) => readLabels(label, scope));
  });
  const findOwnLabel = (labels) => labels.find((label) => label.startsWith("vars.") ? RUNNER_VARIABLE_RE.test(label.slice("vars.".length)) : label !== "" && !label.includes("?") && (OWN_LABEL_RE.test(label) || !(GITHUB_LABEL_RE.test(label) || CLOUD_LABEL_RE.test(label))));
  const findInSharedWorkflow = Effect9.fnUntraced(function* (name, passed, scope) {
    const own = passed["runs-on"] ?? "";
    const runner = findOwnLabel(readLabels(own, scope));
    const isOpen = evaluate(own, scope).some((value) => isKnown(value) && toText(value.value) === "");
    if (runner === undefined && !isOpen)
      return;
    const folder = readFolder(passed["working-directory"], scope);
    const scripts = [
      "setup-command",
      "test-command",
      "pull-request-test-command"
    ].flatMap((input) => Predicate8.isString(passed[input]) ? fillTexts(passed[input], scope) : []);
    if (name === "run-tests") {
      for (const groups of evaluate(passed["pull-request-test-groups"], scope)) {
        const listed = isKnown(groups) ? parseJson(groups.value) : Option3.none();
        scripts.push(...asList(Option3.getOrUndefined(listed)).map((group) => toText(asFields(group)["run"])));
      }
    } else {
      scripts.push("bun install", "effect-config checks");
      if (canRun(passed["run-format"], scope)) {
        scripts.push("bun run format:check");
      }
      if (canRun(passed["run-faults"] ?? false, scope)) {
        scripts.push("bun run verify:faults");
      }
    }
    const found = yield* firstFound(scripts, (script) => search(script, folder));
    return found && { ...found, runner: runner ?? "vars.CI_RUNNER" };
  });
  const findInJob = (workflow, job, inputs, trail) => {
    const outer = { inputs, matrix: undefined };
    if (!canRun(job["if"], outer))
      return Effect9.undefined;
    return firstFound(matrixRows(job["strategy"], outer), (matrix) => {
      const scope = { inputs, matrix };
      const { uses } = job;
      if (Predicate8.isString(uses)) {
        const shared = SHARED_WORKFLOW_RE.exec(uses)?.[1]?.toLowerCase();
        if (shared !== undefined) {
          return findInSharedWorkflow(shared, asFields(job["with"]), scope);
        }
        const file = LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? "";
        const called = workflows.get(file);
        if (called === undefined || trail.includes(file)) {
          return Effect9.undefined;
        }
        const passed = readInputs(asFields(readEvents(called["on"])["workflow_call"])["inputs"], job["with"], scope, (input) => [known(defaultOf(input))]);
        return firstFound(Object.entries(asFields(called["jobs"])), ([id, inner]) => Effect9.map(findInJob(called, asFields(inner), passed, [...trail, file]), (found) => found && {
          ...found,
          through: [...found.through, `job \`${id}\` of ${file}`]
        }));
      }
      const labels = readLabels(job["runs-on"], scope);
      const runner = findOwnLabel(labels);
      if (runner === undefined)
        return Effect9.undefined;
      const isWindows = WINDOWS_LABEL_RE.test(runner) || labels.some((label) => WINDOWS_LABEL_RE.test(label)) && !labels.some((label) => UNIX_LABEL_RE.test(label));
      const defaults = [
        ...[job, workflow].map((place) => asFields(place["defaults"])["run"]),
        { shell: isWindows ? "pwsh" : "bash" }
      ];
      const image = [
        job["container"],
        ...Object.values(asFields(job["services"]))
      ].flatMap((place) => [
        place,
        ...evaluate(place, scope).map((value) => isKnown(value) ? value.value : "")
      ]).map((place) => isRecord5(place) ? place["image"] : place).flatMap((name) => fillTexts(toText(name), scope)).map(describeImage).find((use) => use !== undefined);
      return image === undefined ? Effect9.map(findInSteps(job["steps"], defaults, scope, []), (found) => found && { ...found, runner }) : Effect9.succeed({ ...image, runner });
    });
  };
  const calledFiles = new Set([...workflows.values()].flatMap((workflow) => Object.values(asFields(workflow["jobs"])).flatMap((job) => {
    const { uses } = asFields(job);
    return Predicate8.isString(uses) ? [LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? ""] : [];
  })));
  const findings = [];
  for (const [file, workflow] of workflows) {
    const on = readEvents(workflow["on"]);
    const events = Object.keys(on);
    const isOnlyCalled = events.length === 1 && events[0] === "workflow_call";
    if (isOnlyCalled && calledFiles.has(file))
      continue;
    const inputs = readInputs({
      ...asFields(asFields(on["workflow_call"])["inputs"]),
      ...asFields(asFields(on["workflow_dispatch"])["inputs"])
    }, undefined, { inputs: undefined, matrix: undefined }, (input) => [known(defaultOf(input)), UNKNOWN]);
    for (const [id, job] of Object.entries(asFields(workflow["jobs"]))) {
      const found = yield* findInJob(workflow, asFields(job), inputs, [file]);
      if (found !== undefined)
        findings.push({ file, job: id, ...found });
    }
  }
  return findings;
});
function defaultOf(input) {
  const { default: value, type } = input;
  if (value !== undefined && value !== null)
    return value;
  if (type === "boolean")
    return false;
  return type === "number" ? 0 : "";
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
function getStringMap(value) {
  const result = {};
  if (!isRecord5(value))
    return result;
  for (const [key, entry] of Object.entries(value)) {
    if (Predicate9.isString(entry)) {
      result[key] = entry;
    }
  }
  return result;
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
var readPackageJson = Effect10.fn("readPackageJson")(function* (filePath) {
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
  if (Predicate9.isString(raw.repository)) {
    repositoryUrl = raw.repository;
  } else if (isRecord5(raw.repository) && Predicate9.isString(raw.repository.url)) {
    repositoryUrl = raw.repository.url;
  }
  const info = {
    filePath,
    name: Predicate9.isString(raw.name) ? raw.name : path10.basename(path10.dirname(filePath)),
    packageManager: Predicate9.isString(raw.packageManager) ? raw.packageManager : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces
  };
  return info;
});
var collectWorkspacePackageJsons = Effect10.fn("collectWorkspacePackageJsons")(function* (repoDir, workspaces) {
  const fsSvc = yield* DoctorFileSystem;
  const results = [];
  for (const pattern of workspaces) {
    if (pattern.endsWith("/*")) {
      const parentDir = path10.join(repoDir, pattern.slice(0, -2));
      const emptyEntries = [];
      const entries = yield* fsSvc.listDir(parentDir).pipe(Effect10.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        const pkgPath = path10.join(parentDir, entry, "package.json");
        if (yield* fsSvc.exists(pkgPath)) {
          const parsed = yield* readPackageJson(pkgPath).pipe(Effect10.orElseSucceed(() => {
            return;
          }));
          if (parsed !== undefined) {
            results.push(parsed);
          }
        }
      }
    } else if (!pattern.includes("*")) {
      const pkgPath = path10.join(repoDir, pattern, "package.json");
      if (yield* fsSvc.exists(pkgPath)) {
        const parsed = yield* readPackageJson(pkgPath).pipe(Effect10.orElseSucceed(() => {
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
var findSupportedTsgolintVersions = Effect10.fn("findSupportedTsgolintVersions")(function* (repoDir, declaredTsgoVersion) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0;depth < 6; depth += 1) {
    const pkgPath = path10.join(searchDir, "node_modules", "@effect", "tsgo", "package.json");
    const bundlePath = path10.join(searchDir, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
    if ((yield* fsSvc.exists(pkgPath)) && (yield* fsSvc.exists(bundlePath))) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(Effect10.orElseSucceed(() => {
        return;
      }));
      if (isRecord5(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const bundleText = yield* fsSvc.readText(bundlePath).pipe(Effect10.orElseSucceed(() => ""));
        const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    const parent = path10.dirname(searchDir);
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
var findSourceFilesForViteBoundary = Effect10.fn("findSourceFilesForViteBoundary")(function* (pkgDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect10.gen(function* () {
    if (depth > 6)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect10.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith("dist-") || entry === "out" || entry === "build" || entry === "tests" || entry === "test" || entry === "__tests__" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path10.join(currentDir, entry);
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
    yield* walk(path10.join(pkgDir, sourceRoot), 0);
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
var findDockerfiles = Effect10.fn("findDockerfiles")(function* (rootDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect10.gen(function* () {
    if (depth > 3)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect10.orElseSucceed(() => emptyEntries));
    if (depth > 0 && entries.includes(".git"))
      return;
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry === "out" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path10.join(currentDir, entry);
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
var findUntypedJsTests = Effect10.fn("findUntypedJsTests")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect10.gen(function* () {
    if (depth > 4)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect10.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry.startsWith("."))
        continue;
      const fullPath = path10.join(currentDir, entry);
      if (UNTYPED_JS_TEST_RE.test(entry)) {
        found.push(path10.relative(repoDir, fullPath));
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const testRoot of ["tests", "test"]) {
    yield* walk(path10.join(repoDir, testRoot), 0);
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
var readGitOriginUrl = Effect10.fn("readGitOriginUrl")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const candidates = [
    path10.join(repoDir, ".git", "config"),
    path10.join(path10.dirname(repoDir), ".git", "config")
  ];
  for (const candidate of candidates) {
    if (yield* fsSvc.exists(candidate)) {
      const text = yield* fsSvc.readText(candidate).pipe(Effect10.orElseSucceed(() => ""));
      const match = GIT_ORIGIN_URL_RE.exec(text);
      if (match !== null && match[1] !== undefined) {
        return match[1];
      }
    }
  }
  return;
});
var inspectRepository = Effect10.fn("inspectRepository")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const pkgPath = path10.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding("package-json-missing", "error", `No package.json found in ${repoDir}`, "package.json");
    return {
      path: repoDir,
      name: path10.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkgResult = yield* readPackageJson(pkgPath).pipe(Effect10.map((value) => Result12.succeed(value)), Effect10.catchTag("DoctorFsError", (error) => Effect10.succeed(Result12.fail(error.message))));
  if (Result12.isFailure(rootPkgResult)) {
    pushFinding("package-json-invalid", "error", rootPkgResult.failure, "package.json");
    return {
      path: repoDir,
      name: path10.basename(repoDir),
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
    const relFile = path10.relative(repoDir, pkg.filePath) || "package.json";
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
  const parentDir = path10.dirname(repoDir);
  const parentHasGit = parentDir !== repoDir && (yield* fsSvc.exists(path10.join(parentDir, ".git")));
  const hasEffectConfig = allDepsFlat["effect-config"] !== undefined;
  const hasTsgo = tsgoVersion !== undefined || hasEffectConfig;
  const hasOxlint = oxlintVersion !== undefined || hasEffectConfig;
  const hasOwnGit = yield* fsSvc.exists(path10.join(repoDir, ".git"));
  const scanRoot = parentHasGit && !hasOwnGit ? parentDir : repoDir;
  const repoDockerfiles = yield* findDockerfiles(scanRoot);
  const isBunProject = rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") || (yield* fsSvc.exists(path10.join(repoDir, "bun.lock")));
  let bunfigLinker;
  if (isBunProject) {
    const bunfigPath = path10.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding("bunfig-missing", "error", "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.", "bunfig.toml");
    } else {
      const bunfigText = yield* fsSvc.readText(bunfigPath).pipe(Effect10.orElseSucceed(() => ""));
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
        const relFile = path10.relative(repoDir, pkg.filePath) || "package.json";
        const typesBun = pkg.devDependencies["@types/bun"] ?? pkg.dependencies["@types/bun"];
        if (typesBun !== undefined && typesBun.trim() !== bunVersion) {
          pushFinding("bun-types-mismatch", "error", `@types/bun (${typesBun}) does not match packageManager bun@${bunVersion}. Pin both to ${bunVersion}.`, relFile);
        }
      }
      for (const dockerfilePath of repoDockerfiles) {
        const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect10.orElseSucceed(() => ""));
        const relFile = path10.relative(repoDir, dockerfilePath);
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
    const pkgDir = path10.dirname(pkg.filePath);
    let viteConfigPath;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path10.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers = viteConfigPath !== undefined ? extractImportedSpecifiers(yield* fsSvc.readText(viteConfigPath).pipe(Effect10.orElseSucceed(() => ""))) : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc.readText(fullPath).pipe(Effect10.orElseSucceed(() => ""));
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
  const tsconfigPath = path10.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* resolveTsconfig(tsconfigPath).pipe(Effect10.map((value) => Result12.succeed(value)), Effect10.catchTag("DoctorFsError", (error) => Effect10.succeed(Result12.fail(error.message))));
    if (Result12.isFailure(resolvedResult)) {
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
  const oxlintPath = path10.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* readJsoncFile(oxlintPath).pipe(Effect10.map((value) => Result12.succeed(value)), Effect10.catchTag("DoctorFsError", (error) => Effect10.succeed(Result12.fail(error.message))));
    if (Result12.isFailure(oxlintResult)) {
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
        const extendsList = Predicate9.isString(cfg.extends) ? [cfg.extends] : getStringArray(cfg.extends);
        if (!extendsList.some((entry) => entry.includes("effect-config/oxlint/"))) {
          pushFinding("oxlint-extends-effect-config", "warn", 'effect-config is installed, but .oxlintrc.json does not extend `"./node_modules/effect-config/oxlint/base.json"`.', ".oxlintrc.json");
        }
        if (isIsolatedWorkspace && !directTsgo && extendsList.some((entry) => entry.includes("node_modules/@effect/tsgo/"))) {
          pushFinding("oxlint-isolated-tsgo-extends", "error", 'Workspace bundles @effect/tsgo through effect-config under Bun\'s isolated linker, so `"./node_modules/@effect/tsgo/..."` is not hoisted. Remove that entry; `"./node_modules/effect-config/oxlint/base.json"` already extends `@effect/tsgo`\'s recommended preset.', ".oxlintrc.json");
        }
        if (yield* fsSvc.exists(path10.join(repoDir, "node_modules", "effect-config", "package.json"))) {
          for (const entry of extendsList) {
            if ((entry.startsWith("./node_modules/") || entry.startsWith("node_modules/")) && !(yield* fsSvc.exists(path10.join(repoDir, entry)))) {
              pushFinding("oxlint-extends-missing-target", "error", `Oxlint extends entry "${entry}" does not exist on disk under node_modules. Extend "./node_modules/effect-config/oxlint/base.json" instead (it bundles @effect/tsgo's recommended preset).`, ".oxlintrc.json");
            }
          }
        }
      }
    }
  } else if (hasTsgo || hasOxlint) {
    pushFinding("oxlint-config-missing", "warn", "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.", ".oxlintrc.json");
  }
  if (rootPkg.name !== "effect-config" && (yield* fsSvc.exists(path10.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts")))) {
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
  const hasOxfmtConfig = yield* fsSvc.exists(path10.join(repoDir, ".oxfmtrc.json"));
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
    const repoVscodePath = path10.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path10.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath)) ? repoVscodePath : parentHasGit && (yield* fsSvc.exists(parentVscodePath)) ? parentVscodePath : undefined;
    if (vscodeSettingsPath === undefined) {
      pushFinding("vscode-ts7-settings-missing", "warn", 'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.', ".vscode/settings.json");
    } else {
      const vscodeResult = yield* readJsoncFile(vscodeSettingsPath).pipe(Effect10.map((value) => Result12.succeed(value)), Effect10.catchTag("DoctorFsError", (error) => Effect10.succeed(Result12.fail(error.message))));
      if (Result12.isFailure(vscodeResult) || !isRecord5(vscodeResult.success)) {
        pushFinding("vscode-ts7-settings-invalid", "warn", Result12.isFailure(vscodeResult) ? vscodeResult.failure : ".vscode/settings.json root must be a JSON object.", ".vscode/settings.json");
      } else {
        const settings = vscodeResult.success;
        const missingKeys = [];
        if (settings["js/ts.experimental.useTsgo"] !== true) {
          missingKeys.push('"js/ts.experimental.useTsgo": true');
        }
        const tsdkPath = settings["js/ts.tsdk.path"];
        if (!Predicate9.isString(tsdkPath) || !tsdkPath.includes("typescript/bin")) {
          missingKeys.push('"js/ts.tsdk.path": "./node_modules/typescript/bin"');
        }
        if (missingKeys.length > 0) {
          pushFinding("vscode-ts7-settings-incomplete", "warn", `.vscode/settings.json is missing TypeScript 7 editor setting(s): ${missingKeys.join(", ")}.`, ".vscode/settings.json");
        }
      }
    }
  }
  const hasEnvExample = (yield* fsSvc.exists(path10.join(repoDir, ".env.example"))) || parentHasGit && (yield* fsSvc.exists(path10.join(parentDir, ".env.example")));
  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path10.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path10.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc.readText(candidate).pipe(Effect10.orElseSucceed(() => ""));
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
    const agentsPath = path10.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path10.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(agentsPath).pipe(Effect10.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(parentAgentsPath).pipe(Effect10.orElseSucceed(() => ""));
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
  const workflowsRoot = (yield* fsSvc.exists(path10.join(repoDir, ".github", "workflows"))) ? path10.join(repoDir, ".github", "workflows") : parentHasGit ? path10.join(parentDir, ".github", "workflows") : path10.join(repoDir, ".github", "workflows");
  const emptyWfEntries = [];
  const workflowFiles = (yield* fsSvc.listDir(workflowsRoot).pipe(Effect10.orElseSucceed(() => emptyWfEntries))).filter((name) => /\.(?:ya?ml)$/u.test(name));
  const workflowJobNames = [];
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    const workflowTexts = new Map;
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc.readText(path10.join(workflowsRoot, wfName)).pipe(Effect10.orElseSucceed(() => ""));
      combinedWorkflowText += `
${wfText}`;
      workflowTexts.set(wfName, wfText);
      if (/\bpull_request\b|\bmerge_group\b/u.test(wfText)) {
        for (const jobName of extractWorkflowJobNames(wfText)) {
          workflowJobNames.push(jobName);
        }
      }
    }
    for (const [tool, code, advice] of [
      [
        RUST,
        "ci-self-hosted-rust-build",
        "Give Rust a job on a GitHub-hosted runner, such as `runs-on: ubuntu-latest`, or take it out of CI. A `Cargo.toml` for builds by hand can stay."
      ],
      [
        PLAYWRIGHT,
        "ci-self-hosted-playwright",
        "Give Playwright a job on a GitHub-hosted runner, such as `runs-on: ubuntu-latest`, or drive headless Chromium directly."
      ]
    ]) {
      const uses = yield* findSelfHosted(tool, path10.dirname(path10.dirname(workflowsRoot)), workflowTexts);
      for (const { file, job, runner, use, through } of uses) {
        const trail = through.length > 0 ? ` through ${through.join(", ")}` : "";
        pushFinding(code, "error", `Job \`${job}\` can run on a self-hosted runner (\`${runner}\`) and uses ${use}${trail}. ${advice}`, `.github/workflows/${file}`);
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
      const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect10.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(dfText)) {
        const relFile = path10.relative(repoDir, dockerfilePath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
    for (const wfName of workflowFiles) {
      const wfPath = path10.join(workflowsRoot, wfName);
      const wfText = yield* fsSvc.readText(wfPath).pipe(Effect10.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(wfText)) {
        const relFile = path10.relative(repoDir, wfPath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
  }
  const hasViteWebAppInDir = Effect10.fn("hasViteWebAppInDir")(function* (pkg) {
    const pkgDir = path10.dirname(pkg.filePath);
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
      if (yield* fsSvc.exists(path10.join(pkgDir, htmlRel))) {
        return true;
      }
    }
    if (scan.viteConfigSpecifiers.some((spec) => isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec)) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
      return true;
    }
    return false;
  });
  for (const pkg of allPkgs) {
    const relPkgFile = path10.relative(repoDir, pkg.filePath) || "package.json";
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
      const baseName = path10.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path10.relative(repoDir, file.fullPath);
        pushFinding("vite-import-outside-entry", "error", `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`, relFile);
      }
    }
  }
  if (options?.github === true) {
    const githubSvcOption = yield* Effect10.serviceOption(DoctorGitHub);
    if (Option4.isSome(githubSvcOption)) {
      const rawRepoUrl = rootPkg.repositoryUrl ?? (yield* readGitOriginUrl(repoDir));
      const repoRef = rawRepoUrl !== undefined ? parseGitHubRepositoryUrl(rawRepoUrl) : undefined;
      if (repoRef === undefined) {
        pushFinding("github-repository-url-missing", "warn", "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.", "package.json");
      } else {
        const ghResult = yield* githubSvcOption.value.inspectDefaultBranchProtection(repoRef).pipe(Effect10.map((state) => Result12.succeed(state)), Effect10.catchTag("DoctorGitHubError", (err) => Effect10.succeed(Result12.fail(err.message))));
        if (Result12.isFailure(ghResult)) {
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
var inspectRepositories = Effect10.fn("inspectRepositories")(function* (dirs, options) {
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
import * as fs5 from "node:fs";
import { createRequire } from "node:module";
import * as path11 from "node:path";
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
  if (dir.length > 0 && !dirs.includes(dir) && fs5.existsSync(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = fs5.realpathSync(pkgRoot);
  const candidates = [
    path11.join(realPkgRoot, "node_modules"),
    path11.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs5.existsSync(path11.join(dir, "oxlint")) || fs5.existsSync(path11.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path11.join(dir, ...pkg.split("/"));
      if (!fs5.existsSync(pkgDir))
        continue;
      const realPkgDir = fs5.realpathSync(pkgDir);
      const nestedNodeModules = path11.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path11.dirname(path11.dirname(realPkgDir)) : path11.dirname(realPkgDir);
      if (path11.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot(pkgRoot, cwd) {
  const realCwd = fs5.realpathSync(cwd);
  const realPkgRoot = fs5.realpathSync(pkgRoot);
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
function appendNodePath(existing, bundledDirs, delimiter2 = path11.delimiter) {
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
  const here = path11.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path11.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path11.resolve(path11.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path11.join(here, "effect-tsgo-guard.cjs"),
    path11.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs5.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path11.delimiter);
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
import { Context as Context3, Effect as Effect11, Layer as Layer3, Predicate as Predicate10, Result as Result13, Schema as Schema11 } from "effect";
class DoctorGitHubError2 extends Schema11.TaggedError()("DoctorGitHubError", {
  repo: Schema11.String,
  message: Schema11.String
}) {
}

class DoctorGitHub2 extends Context3.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer3.succeed(DoctorGitHub2, DoctorGitHub2.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh2(target)
  }));
}
function isRecord7(value) {
  return Predicate10.isObject(value) && !Array.isArray(value);
}
var runGhApi2 = Effect11.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect11.tryPromise({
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
  if (Result13.isFailure(parsed) || !isRecord7(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray2(text) {
  const parsed = parseJsonc(text);
  if (Result13.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh2 = Effect11.fn("inspectGitHubViaGh")(function* (target) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi2(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError2({
      repo: repoSlug,
      message: repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`
    });
  }
  const repoObj = parseJsonObject2(repoRes.stdout);
  const defaultBranch = repoObj !== undefined && Predicate10.isString(repoObj.default_branch) ? repoObj.default_branch : "main";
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
            if (Predicate10.isString(ctx))
              requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord7(entry) && Predicate10.isString(entry.context)) {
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
      if (!Predicate10.isNumber(id))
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
              if (isRecord7(entry) && Predicate10.isString(entry.context)) {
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
import * as fs6 from "node:fs";
import * as fsp2 from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path12 from "node:path";
import { Console as Console3, Effect as Effect12, Predicate as Predicate11, Result as Result14, Schema as Schema12 } from "effect";
import * as Yaml2 from "effect/encoding/Yaml";

// src/import-reader.ts
function parseNamedSpecifiers(tokens, openIdx) {
  if (!isPunct(tokens[openIdx], "{"))
    return;
  let j = openIdx + 1;
  let specifierCount = 0;
  let typeOnlyCount = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (isPunct(tok, "}")) {
      return {
        next: j + 1,
        allTypeOnly: specifierCount > 0 && specifierCount === typeOnlyCount
      };
    }
    if (isPunct(tok, ",")) {
      j += 1;
      continue;
    }
    let isInlineType = false;
    if (isIdent(tok, "type") && (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string") && (!isIdent(tokens[j + 1], "as") || tokens[j + 2]?.kind === "punct" || isIdent(tokens[j + 2], "as") && tokens[j + 3]?.kind !== "punct")) {
      isInlineType = true;
      j += 1;
    }
    const nameTok = tokens[j];
    if (nameTok?.kind !== "ident" && nameTok?.kind !== "string") {
      return;
    }
    j += 1;
    if (isIdent(tokens[j], "as")) {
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
function closingBracket(tokens, start) {
  let depth = 0;
  let j = start;
  for (;j < tokens.length; j += 1) {
    if (opensBracket(tokens[j]))
      depth += 1;
    else if (isPunct(tokens[j], ")")) {
      if (depth === 0)
        break;
      depth -= 1;
    }
  }
  return j;
}
function fixedPath(tokens, openIdx) {
  let j = openIdx;
  while (isPunct(tokens[j], "("))
    j += 1;
  const arg = tokens[j];
  if (j === openIdx || arg?.kind !== "string")
    return;
  const isCast = (tok) => isIdent(tok, "as") || isIdent(tok, "satisfies");
  for (let inner = j - openIdx - 1;inner > 0; inner -= 1) {
    j += 1;
    if (isCast(tokens[j]))
      j = closingBracket(tokens, j);
    if (!isPunct(tokens[j], ")"))
      return;
  }
  const next = tokens[j + 1];
  const ends = isPunct(next, ")") || isPunct(next, ",") || isCast(next);
  return ends ? arg.value : undefined;
}
function unknownFormSpecifier(tokens, start) {
  for (let j = start + 1;j < tokens.length; j += 1) {
    const tok = tokens[j];
    const next = tokens[j + 1];
    if (isIdent(tok, "from") && next?.kind === "string")
      return next.value;
    if (isIdent(tok, "import") || isIdent(tok, "export"))
      return;
    if (tok?.kind === "ident")
      continue;
    if (tok?.kind !== "punct" || !"{},*".includes(tok.value))
      return;
  }
  return;
}
function extractModuleImports(src, relPath) {
  const tokens = readTokens(src, relPath);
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
    if (isMemberName(tokens, i))
      continue;
    if (isIdent(tok, "require")) {
      const optional = isPunct(tokens[i + 1], "?") && isPunct(tokens[i + 2], ".");
      const specifier = fixedPath(tokens, i + (optional ? 3 : 1));
      if (specifier !== undefined)
        add(specifier, "require-call");
      continue;
    }
    if (isIdent(tok, "import")) {
      const nxt = tokens[i + 1];
      if (isPunct(nxt, "(")) {
        const specifier = fixedPath(tokens, i + 1);
        const end = closingBracket(tokens, i + 2);
        const member = tokens[end + 2];
        const isType = isIdent(tokens[i - 1], "typeof") || isPunct(tokens[end + 1], ".") && member?.kind === "ident" && !["then", "catch", "finally"].includes(member.value);
        if (specifier !== undefined) {
          add(specifier, isType ? "import-type" : "dynamic-import");
        }
        continue;
      }
      if (nxt?.kind === "string") {
        add(nxt.value, "import-statement");
        continue;
      }
      if (isPunct(nxt, ".")) {
        const specifier = fixedPath(tokens, i + 3);
        const known = isIdent(tokens[i + 2], "defer") || isIdent(tokens[i + 2], "source");
        if (specifier !== undefined) {
          add(specifier, known ? "dynamic-import" : "unknown-form");
        }
        continue;
      }
      let j = i + 1;
      let statementTypeOnly = false;
      if (isIdent(tokens[j], "defer") && isPunct(tokens[j + 1], "*") || isIdent(tokens[j], "source") && isIdent(tokens[j + 1]) && isIdent(tokens[j + 2], "from")) {
        j += 1;
      } else if (isIdent(tokens[j], "type") && (isPunct(tokens[j + 1], "{") || isPunct(tokens[j + 1], "*") || isIdent(tokens[j + 1]) && (!isIdent(tokens[j + 1], "from") || isIdent(tokens[j + 2], "from")))) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct(tokens[j], "*") && isIdent(tokens[j + 1], "as") && isIdent(tokens[j + 2])) {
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
          if (isPunct(tokens[j], "*") && isIdent(tokens[j + 1], "as") && isIdent(tokens[j + 2])) {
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
      if (unknown !== undefined)
        add(unknown, "unknown-form");
      continue;
    }
    if (isIdent(tok, "export")) {
      let j = i + 1;
      let statementTypeOnly = false;
      if (isIdent(tokens[j], "type") && (isPunct(tokens[j + 1], "*") || isPunct(tokens[j + 1], "{"))) {
        statementTypeOnly = true;
        j += 1;
      }
      let ok = false;
      let allTypeOnly = statementTypeOnly;
      if (isPunct(tokens[j], "*")) {
        j += 1;
        if (isIdent(tokens[j], "as") && (tokens[j + 1]?.kind === "ident" || tokens[j + 1]?.kind === "string")) {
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
      if (unknown !== undefined)
        add(unknown, "unknown-form");
    }
  }
  return [...bySpecifier.entries()].map(([specifier, kind]) => ({
    specifier,
    kind
  }));
}

// src/module-boundaries.ts
class ModuleBoundaryError extends Schema12.TaggedError()("ModuleBoundaryError", {
  message: Schema12.String
}) {
}
var ZoneRuleSchema = Schema12.Struct({
  from: Schema12.NonEmptyString,
  to: Schema12.NonEmptyString,
  rule: Schema12.NonEmptyString
});
var BoundaryConfigSchema = Schema12.Struct({
  scanRoots: Schema12.optional(Schema12.Array(Schema12.NonEmptyString)),
  excludeDirs: Schema12.optional(Schema12.Array(Schema12.NonEmptyString)),
  includeTests: Schema12.optional(Schema12.Boolean),
  enforcePackageJsonDag: Schema12.optional(Schema12.Boolean),
  enforceEntrypointEncapsulation: Schema12.optional(Schema12.Boolean),
  enforceAcyclic: Schema12.optional(Schema12.Boolean),
  runtimeOnly: Schema12.optional(Schema12.Boolean),
  zones: Schema12.optional(Schema12.Record(Schema12.NonEmptyString, Schema12.NonEmptyString)),
  forbidden: Schema12.optional(Schema12.Array(ZoneRuleSchema))
});
var BaselineFileSchema = Schema12.Struct({
  version: Schema12.optional(Schema12.Finite),
  violations: Schema12.Array(Schema12.String),
  cycles: Schema12.Array(Schema12.String),
  sccs: Schema12.optional(Schema12.Array(Schema12.String))
});
var decodeBoundaryConfig = Schema12.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error"
});
var decodeBaselineFile = Schema12.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error"
});
var NODE_BUILTINS = new Set(builtinModules);
var SOURCE_FILE_RE2 = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
var TEST_OR_DECL_RE = /(?:\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)|\.d\.[cm]?ts)$/u;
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
    return fs6.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
function firstFile(root, files) {
  for (const file of files) {
    const found = resolveFileCandidate(root, path12.join(root, file));
    if (found !== undefined)
      return found;
  }
  return;
}
function isNestedCheckout(absDir) {
  return fs6.existsSync(path12.join(absDir, ".git"));
}
function isInNestedCheckout(root, dirRel) {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) => isNestedCheckout(path12.join(root, ...names.slice(0, i + 1))));
}
function readJsoncSync(filePath) {
  try {
    const text = fs6.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result14.fail(error instanceof Error ? error.message : String(error));
  }
}
function isBuildOutput(rel) {
  return rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
}
function preferSource(candidates) {
  const rank = (rel) => {
    if (isBuildOutput(rel))
      return 2;
    return /\.d\.[cm]?ts$/u.test(rel) ? 1 : 0;
  };
  return candidates.filter(Predicate11.isNotUndefined).toSorted((a, b) => rank(a) - rank(b))[0];
}
function resolveFolder(root, absDir) {
  const parsed = readJsoncSync(path12.join(absDir, "package.json"));
  const manifest = Result14.isSuccess(parsed) && isRecord5(parsed.success) ? parsed.success : {};
  const named = (field) => {
    const entry = manifest[field];
    if (!Predicate11.isString(entry))
      return;
    const absEntry = path12.resolve(absDir, entry);
    return resolveFile(root, absEntry) ?? resolveFolderIndex(root, absEntry);
  };
  const found = [
    named("main"),
    named("module"),
    resolveFolderIndex(root, absDir),
    named("types"),
    named("typings")
  ];
  return preferSource([
    ...found.filter((rel) => rel !== undefined && /(?<!\.d)\.(?:[cm]?ts|tsx)$/u.test(rel)),
    ...found
  ]);
}
function resolveFolderIndex(root, absDir) {
  const found = INDEX_CANDIDATES.map((idx) => path12.join(absDir, idx)).find(isFileSync);
  return found && normPosix(path12.relative(root, found));
}
function resolveFileCandidate(root, rawAbs) {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}
function resolveFile(root, rawAbs) {
  if (isFileSync(rawAbs))
    return normPosix(path12.relative(root, rawAbs));
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    if (rawAbs.endsWith(jsExt)) {
      const stem = rawAbs.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const candidate = `${stem}${tsExt}`;
        if (isFileSync(candidate)) {
          return normPosix(path12.relative(root, candidate));
        }
      }
      break;
    }
  }
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${rawAbs}${ext}`;
    if (isFileSync(candidate)) {
      return normPosix(path12.relative(root, candidate));
    }
  }
  return;
}
function extractExportTarget(val) {
  if (Predicate11.isString(val))
    return val;
  if (isRecord5(val)) {
    for (const key of ["bun", "types", "import", "default"]) {
      const found = extractExportTarget(val[key]);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function extractWorkspacePatterns(pkgJson) {
  if (!isRecord5(pkgJson))
    return [];
  const raw = pkgJson["workspaces"];
  if (Array.isArray(raw)) {
    return raw.filter(Predicate11.isString);
  }
  if (isRecord5(raw) && Array.isArray(raw["packages"])) {
    return raw["packages"].filter(Predicate11.isString);
  }
  return [];
}
var readPnpmPatterns = Effect12.fnUntraced(function* (root) {
  const file = path12.join(root, "pnpm-workspace.yaml");
  if (!isFileSync(file))
    return [];
  const failed = (error) => new ModuleBoundaryError({
    message: `Failed to read ${file}: ${error instanceof Error ? error.message : String(error)}`
  });
  const text = yield* Effect12.tryPromise({
    try: (signal) => fsp2.readFile(file, { encoding: "utf8", signal }),
    catch: failed
  });
  const settings = yield* Effect12.fromResult(Yaml2.parse(text)).pipe(Effect12.mapError(failed));
  return isRecord5(settings) ? getStringArray(settings["packages"]) : [];
});
function collectCandidatePackageDirs(root, currentDir, out) {
  let entries;
  try {
    entries = fs6.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink())
      continue;
    if (DEFAULT_EXCLUDED_DIRS.has(entry.name))
      continue;
    const full = path12.join(currentDir, entry.name);
    const rel = normPosix(path12.relative(root, full));
    if (isFileSync(path12.join(full, "package.json"))) {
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
    const included = positives.some((pat) => dirRel === pat || path12.posix.matchesGlob(dirRel, pat));
    if (!included)
      continue;
    const excluded = negatives.some((pat) => dirRel === pat || path12.posix.matchesGlob(dirRel, pat));
    if (!excluded) {
      matched.add(dirRel);
    }
  }
  return [...matched].sort();
}
function discoverWorkspaces(root, pnpmPatterns) {
  const rootPkgRes = readJsoncSync(path12.join(root, "package.json"));
  const patterns = [
    ...Result14.isSuccess(rootPkgRes) ? extractWorkspacePatterns(rootPkgRes.success) : [],
    ...pnpmPatterns
  ];
  if (patterns.length === 0)
    return [];
  const candidateDirs = [];
  collectCandidatePackageDirs(root, root, candidateDirs);
  const dirs = matchWorkspacePatterns(candidateDirs, patterns);
  const rawPackages = [];
  for (const dirRel of dirs) {
    const parsed = readJsoncSync(path12.join(root, dirRel, "package.json"));
    if (Result14.isSuccess(parsed) && isRecord5(parsed.success)) {
      rawPackages.push({ dirRel, pkg: parsed.success });
    }
  }
  const wsNames = new Set;
  for (const { pkg } of rawPackages) {
    if (Predicate11.isString(pkg["name"]) && pkg["name"].length > 0) {
      wsNames.add(pkg["name"]);
    }
  }
  const workspaces = [];
  for (const { dirRel, pkg } of rawPackages) {
    const name = pkg["name"];
    if (!Predicate11.isString(name) || name.length === 0)
      continue;
    const entryFilesRel = new Set;
    const exportSubpaths = new Map;
    const wildcardExports = new Map;
    const addExportMapping = (subpath, relTargets) => {
      const fullSpec = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const targets = relTargets.map((target) => normPosix(path12.posix.join(dirRel, target)));
      const [first] = targets;
      if (fullSpec.includes("*") || first === undefined) {
        wildcardExports.set(fullSpec, targets);
        return;
      }
      const resolved = firstFile(root, targets) ?? first;
      entryFilesRel.add(resolved);
      exportSubpaths.set(fullSpec, resolved);
    };
    const entry = resolveFolder(root, path12.join(root, dirRel));
    if (entry !== undefined)
      entryFilesRel.add(entry);
    const rawExports = pkg["exports"];
    if (Predicate11.isString(rawExports)) {
      addExportMapping(".", [rawExports]);
    } else if (isRecord5(rawExports)) {
      const entries = Object.entries(rawExports);
      const hasSubpathKeys = entries.some(([key]) => key.startsWith("."));
      if (hasSubpathKeys) {
        for (const [sub, target] of entries) {
          if (!sub.startsWith("."))
            continue;
          addExportMapping(sub, entryTargets(target));
        }
      } else {
        addExportMapping(".", entryTargets(rawExports));
      }
    } else {
      if (Predicate11.isString(pkg["main"])) {
        addExportMapping(".", [pkg["main"]]);
      } else if (entry !== undefined) {
        addExportMapping(".", [path12.posix.relative(dirRel, entry)]);
      }
    }
    const allowedWorkspaceDeps = new Set;
    for (const depField of ["dependencies", "peerDependencies"]) {
      const depMap = pkg[depField];
      if (!isRecord5(depMap))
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
function resolveAlias(root, specifier, tsconfigs) {
  for (const { aliases } of tsconfigs) {
    const match = matchPattern(aliases.keys(), specifier);
    if (match === undefined)
      continue;
    const found = preferSource((aliases.get(match.pattern) ?? []).map((target) => resolveFileCandidate(root, target.replace("*", () => match.matched))));
    if (found !== undefined)
      return found;
  }
  return;
}
function entryTargets(entry) {
  const target = extractExportTarget(entry);
  return target === undefined ? allTargets(entry) : [target];
}
function resolveOwnName(root, specifier, { manifest, tsconfigs }) {
  if (manifest === undefined)
    return {};
  const { dir, fields } = manifest;
  const name = fields["name"];
  let targets = [];
  if (specifier.startsWith("#")) {
    const { imports } = fields;
    if (isRecord5(imports))
      targets = targetsOf(imports, specifier);
  } else if (Predicate11.isString(name) && `${specifier}/`.startsWith(`${name}/`)) {
    targets = targetsOf(exportEntries(fields["exports"]), `.${specifier.slice(name.length)}`);
  }
  const file = preferSource(targets.filter((target) => target.startsWith("./")).map((target) => path12.join(dir, target)).filter((abs) => inDir(normPosix(abs), normPosix(dir))).flatMap((abs) => [
    sourceOfOutput(root, abs, tsconfigs[0]),
    resolveFileCandidate(root, abs)
  ]));
  if (file !== undefined)
    return { file };
  const bare = targets.find((target) => !/^[.#/]/u.test(target));
  return specifier.startsWith("#") && bare !== undefined ? { bare } : {};
}
function sourceOfOutput(root, abs, tsconfig) {
  const script = abs.replace(/\.d\.([cm]?)ts$/u, ".$1js");
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir)))
      continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path12.join(rootDir, path12.relative(outDir, script));
      const found = resolveFile(root, source);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function walkSources(dir, excludeDirs, includeTests) {
  const out = [];
  let entries;
  try {
    entries = fs6.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue;
    const full = path12.join(dir, entry.name);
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
var checkModuleBoundaries = Effect12.fn("checkModuleBoundaries")(function* (rootInput, options = {}) {
  const givenRoot = path12.resolve(rootInput);
  if (!fs6.existsSync(givenRoot)) {
    return yield* new ModuleBoundaryError({
      message: `Target directory does not exist: ${givenRoot}`
    });
  }
  const root = fs6.realpathSync.native(givenRoot);
  const config = options.config ?? {};
  const runtimeOnly = options.runtimeOnly ?? config.runtimeOnly ?? false;
  const pnpmPatterns = yield* readPnpmPatterns(root);
  const workspaces = discoverWorkspaces(root, pnpmPatterns);
  const ownRoots = pnpmPatterns.length > 0 ? ["src", "lib"] : [];
  const exportSpecToRel = new Map;
  for (const ws of workspaces) {
    for (const [spec, fileRel] of ws.exportSubpaths) {
      exportSpecToRel.set(spec, { ws, fileRel, isDeclared: true });
    }
  }
  const scanRoots = config.scanRoots ?? (workspaces.length > 0 ? [
    ...ownRoots,
    ...workspaces.map((w) => w.dirRel).filter((dirRel) => !isInNestedCheckout(root, dirRel))
  ] : ["src", "packages", "apps", "lib"]);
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
    const absRoot = path12.join(root, scanRoot);
    for (const file of walkSources(absRoot, excludeDirs, includeTests)) {
      fileSet.add(file);
    }
  }
  const files = [...fileSet].sort();
  const workspaceOfFile = (rel) => workspaces.find((w) => inDir(rel, w.dirRel));
  const scopes = new Map;
  const scopeOf = (dir) => Effect12.gen(function* () {
    const known = scopes.get(dir);
    if (known !== undefined)
      return known;
    const isTop = dir === root || path12.dirname(dir) === dir;
    const outer = isTop ? { tsconfigs: [], manifest: undefined } : yield* scopeOf(path12.dirname(dir));
    const tsconfigPath = path12.join(dir, "tsconfig.json");
    const own = isFileSync(tsconfigPath) ? yield* resolveTsconfigPaths(tsconfigPath).pipe(Effect12.provide(DoctorFileSystem.live), Effect12.orElseSucceed(() => {
      return;
    })) : undefined;
    const manifest = readJsoncSync(path12.join(dir, "package.json"));
    const scope = {
      tsconfigs: own === undefined ? outer.tsconfigs : [own, ...scopes.get(root)?.tsconfigs ?? []],
      manifest: Result14.isSuccess(manifest) && isRecord5(manifest.success) ? { dir, fields: manifest.success } : outer.manifest
    };
    scopes.set(dir, scope);
    return scope;
  });
  const enter = (fileRel) => {
    const ws = workspaceOfFile(fileRel);
    const isDeclared = ws === undefined || ws.entryFilesRel.has(fileRel);
    return { fileRel, ws, isDeclared };
  };
  const resolvePackage = (specifier) => {
    const declared = exportSpecToRel.get(specifier);
    if (declared !== undefined)
      return declared;
    const ws = workspaces.find((w) => specifier.startsWith(`${w.name}/`));
    if (ws === undefined)
      return;
    const inner = path12.posix.join(ws.dirRel, specifier.slice(ws.name.length + 1));
    const inside = resolveFileCandidate(root, path12.join(root, inner));
    const exported = targetsOf(Object.fromEntries(ws.wildcardExports), specifier);
    if (exported[0] !== undefined) {
      const file = firstFile(root, exported);
      if (file !== undefined || inside === undefined) {
        return { fileRel: file ?? exported[0], ws, isDeclared: true };
      }
    }
    return { fileRel: inside ?? normPosix(inner), ws, isDeclared: false };
  };
  const resolveName = (specifier, scope) => {
    const viaPackage = resolvePackage(specifier);
    const viaAlias = (fileRel) => {
      const target = enter(fileRel);
      const isExported = viaPackage?.isDeclared === true && viaPackage.ws?.name === target.ws?.name;
      return { ...target, isDeclared: target.isDeclared || isExported };
    };
    const alias = resolveAlias(root, specifier, scope.tsconfigs);
    if (alias !== undefined && !isBuildOutput(alias))
      return viaAlias(alias);
    const own = resolveOwnName(root, specifier, scope);
    const other = own.file === undefined ? own.bare === undefined ? viaPackage : resolveName(own.bare, scope) : enter(own.file);
    return other ?? (alias === undefined ? undefined : viaAlias(alias));
  };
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
    const fromRel = normPosix(path12.relative(root, absPath));
    const fromWs = workspaceOfFile(fromRel);
    const fromZone = zoneOfFile(fromRel);
    const src = yield* Effect12.tryPromise({
      try: (signal) => fsp2.readFile(absPath, { encoding: "utf8", signal }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    const imports = extractModuleImports(src, fromRel);
    const scope = yield* scopeOf(path12.dirname(absPath));
    const cycleNeighbors = new Set;
    for (const { specifier, kind } of imports) {
      if (specifier.startsWith("node:") || specifier.startsWith("bun:") || NODE_BUILTINS.has(specifier)) {
        continue;
      }
      if (kind === "unknown-form") {
        pushViolation("unknown-import-form", fromRel, specifier, specifier, kind);
        continue;
      }
      let target;
      if (specifier.startsWith(".")) {
        const fileRel = resolveFileCandidate(root, path12.resolve(absPath, "..", specifier));
        target = fileRel === undefined ? undefined : { ...enter(fileRel), isDeclared: false };
      } else {
        target = resolveName(specifier, scope);
      }
      if (target === undefined)
        continue;
      const { fileRel: targetRel, ws: targetWs } = target;
      if (!runtimeOnly || isRuntimeKind(kind)) {
        cycleNeighbors.add(targetRel);
      }
      if (enforceEncap && targetWs !== undefined && fromWs?.name !== targetWs.name) {
        if (!target.isDeclared) {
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
    const resolvedBaseline = path12.resolve(options.baselinePath);
    const baselineRaw = readJsoncSync(resolvedBaseline);
    if (Result14.isFailure(baselineRaw)) {
      return yield* new ModuleBoundaryError({
        message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`
      });
    }
    const baselineDecoded = decodeBaselineFile(baselineRaw.success);
    if (Result14.isFailure(baselineDecoded)) {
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
var runModuleBoundariesCli = Effect12.fn("runModuleBoundariesCli")(function* (argv) {
  const parsed = parseModuleBoundariesArgs(argv);
  if (parsed.help) {
    yield* Console3.log(MODULE_BOUNDARIES_USAGE);
    return 0;
  }
  if (parsed.error !== undefined) {
    yield* Console3.error(`Error: ${parsed.error}

${MODULE_BOUNDARIES_USAGE}`);
    return 2;
  }
  const resolvedRoot = path12.resolve(parsed.root);
  const defaultCfgPath = path12.join(resolvedRoot, "boundaries.config.json");
  const effectiveCfgPath = parsed.configPath !== undefined ? path12.resolve(parsed.configPath) : isFileSync(defaultCfgPath) ? defaultCfgPath : undefined;
  let config = {};
  if (effectiveCfgPath !== undefined) {
    const rawCfg = readJsoncSync(effectiveCfgPath);
    if (Result14.isFailure(rawCfg)) {
      yield* Console3.error(`Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`);
      return 2;
    }
    const decoded = decodeBoundaryConfig(rawCfg.success);
    if (Result14.isFailure(decoded)) {
      yield* Console3.error(`Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`);
      return 2;
    }
    config = decoded.success;
  }
  const effectiveBaseline = parsed.baselinePath ?? (parsed.updateBaselinePath !== undefined && isFileSync(path12.resolve(parsed.updateBaselinePath)) ? parsed.updateBaselinePath : undefined);
  const report = yield* checkModuleBoundaries(resolvedRoot, {
    config,
    runtimeOnly: parsed.runtimeOnly ? true : undefined,
    strict: parsed.strict,
    baselinePath: effectiveBaseline
  });
  if (parsed.writeBaselinePath !== undefined) {
    const target = path12.resolve(parsed.writeBaselinePath);
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect12.tryPromise({
      try: () => fsp2.mkdir(path12.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect12.tryPromise({
      try: (signal) => fsp2.writeFile(target, `${JSON.stringify(snapshot, null, 2)}
`, {
        encoding: "utf8",
        signal
      }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    if (parsed.json) {
      yield* Console3.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console3.log(`Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
    }
    return 0;
  }
  if (parsed.updateBaselinePath !== undefined) {
    const target = path12.resolve(parsed.updateBaselinePath);
    if (report.exitCode !== 0) {
      if (parsed.json) {
        yield* Console3.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console3.error(formatModuleBoundaryReport(report));
      }
      return report.exitCode;
    }
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect12.tryPromise({
      try: () => fsp2.mkdir(path12.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect12.tryPromise({
      try: (signal) => fsp2.writeFile(target, `${JSON.stringify(snapshot, null, 2)}
`, {
        encoding: "utf8",
        signal
      }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    if (parsed.json) {
      yield* Console3.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console3.log(`Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
    }
    return 0;
  }
  if (parsed.json) {
    yield* Console3.log(JSON.stringify(report, null, 2));
  } else if (report.exitCode === 0) {
    yield* Console3.log(formatModuleBoundaryReport(report));
  } else {
    yield* Console3.error(formatModuleBoundaryReport(report));
  }
  return report.exitCode;
});

// src/ratchet.ts
import { spawnSync as spawnSync3 } from "node:child_process";
import * as fs8 from "node:fs";
import * as os from "node:os";
import * as path14 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
import { Console as Console4, Effect as Effect13, Result as Result15, Schema as Schema13 } from "effect";

// src/effect-tsgo-env.ts
import * as fs7 from "node:fs";
import { createRequire as createRequire2 } from "node:module";
import * as path13 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function isRecord8(value) {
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
    path13.join(realPkgRoot, "node_modules"),
    path13.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs7.existsSync(path13.join(dir, "oxlint")) || fs7.existsSync(path13.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES2) {
      const pkgDir = path13.join(dir, ...pkg.split("/"));
      if (!fs7.existsSync(pkgDir))
        continue;
      const realPkgDir = fs7.realpathSync(pkgDir);
      const nestedNodeModules = path13.join(realPkgDir, "node_modules");
      addUniqueDir2(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path13.dirname(path13.dirname(realPkgDir)) : path13.dirname(realPkgDir);
      if (path13.basename(parentNodeModules) === "node_modules") {
        addUniqueDir2(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot2(pkgRoot, cwd) {
  const realCwd = fs7.realpathSync(cwd);
  const realPkgRoot = fs7.realpathSync(pkgRoot);
  const sep = path13.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path13.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path13.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath2(existing, bundledDirs, delimiter = path13.delimiter) {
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
  if (!isRecord8(pkgJson)) {
    throw new Error("@effect/tsgo/package.json root must be a JSON object.");
  }
  const bin = pkgJson["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    return bin;
  }
  if (isRecord8(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function bundledEffectTsgo2(options) {
  const here = path13.dirname(fileURLToPath2(options.entryUrl));
  const pkgRoot = path13.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules2(pkgRoot);
  const projectRoot = resolveProjectRoot2(pkgRoot, cwd);
  const requireFromHere = createRequire2(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path13.resolve(path13.dirname(tsgoPkgJsonPath), extractEffectTsgoBin2(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath2(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path13.join(here, "effect-tsgo-guard.cjs"),
    path13.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find((candidate) => fs7.existsSync(candidate));
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = process.platform === "win32" ? guardPath.replaceAll("\\", "/") : guardPath;
    if (!/["\\]/u.test(normalizedGuard)) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path13.delimiter);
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
var THROW_RULE = "anti-slop(no-throw-outside-try)";
var CODE = /\.[cm]?[jt]sx?$/u;
var NEVER_COUNTED = [
  "**/*.d.ts",
  "**/*.{test,spec}.*",
  "**/{test,tests,__tests__,e2e}/**",
  "**/{dist,node_modules}/**"
];
var PROBE = "effect-ratchet/probe.ts";
var NOTHING_SKIPPED = "effect-ratchet/skip";
var OWN_FILES = [
  [PROBE, `export async function probe() {}
`],
  [NOTHING_SKIPPED, ""]
];

class RatchetError extends Schema13.TaggedError()("RatchetError", { message: Schema13.String }) {
}
var Settings = Schema13.Struct({
  ignore: Schema13.optionalKey(Schema13.Array(Schema13.String)),
  exempt: Schema13.optionalKey(Schema13.Record(Schema13.String, Schema13.String.check(Schema13.isPattern(/\S/u))))
});
var decodeSettings = Schema13.decodeUnknownResult(Settings, {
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
var attempt = (what, run) => Effect13.try({
  try: run,
  catch: (cause) => new RatchetError({ message: `Cannot ${what}: ${ownText(cause)}` })
});
var orFail = (result, what) => Effect13.fromResult(Result15.mapError(result, (reason) => new RatchetError({ message: `${what}: ${reason}` })));
var packageRoot = path14.resolve(path14.dirname(fileURLToPath3(import.meta.url)), "..");
var readReport = (stdout) => Result15.flatMap(Result15.mapError(parseJsonc(stdout.slice(Math.max(0, stdout.search(/\{\s*"diagnostics"/u)))), String), (value) => Result15.mapError(decodeReport(value), String));
var lint = Effect13.fn("lint")(function* (files, settings, env) {
  if (files.size === 0)
    return { found: [], unreadable: [] };
  const run = yield* Effect13.acquireUseRelease(attempt("make a folder for copies", () => fs8.mkdtempSync(path14.join(os.tmpdir(), "effect-ratchet-"))), (copies) => attempt("run Oxlint", () => {
    for (const [file, text] of [...files, ...OWN_FILES]) {
      const target = path14.join(copies, file);
      fs8.mkdirSync(path14.dirname(target), { recursive: true });
      fs8.writeFileSync(target, text.replace(/(?<=\b(?:eslint|oxlint)-)disable/gu, "ignored"));
    }
    const command = bundledEffectTsgo2({
      entryUrl: import.meta.url,
      args: [
        "oxlint",
        `--config=${path14.join(packageRoot, "oxlint", "ratchet.json")}`,
        "--format=json",
        "--no-error-on-unmatched-pattern",
        "--no-ignore=vcs",
        `--ignore-path=${NOTHING_SKIPPED}`,
        ...[...NEVER_COUNTED, ...settings.ignore ?? []].map((glob) => `--ignore-pattern=${glob}`),
        "."
      ],
      env,
      cwd: copies
    });
    return spawnSync3(command.command, command.args, {
      cwd: command.cwd,
      env: command.env,
      encoding: "utf8",
      maxBuffer: 1024 * 1024 * 1024
    });
  }), (copies) => Effect13.sync(() => fs8.rmSync(copies, { recursive: true, force: true })));
  const report = yield* orFail(Result15.mapError(readReport(run.stdout), (reason) => run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || reason)), "Oxlint gave no report");
  const all = report.diagnostics.map(({ code, message, filename, labels }) => {
    const file = filename.replaceAll("\\", "/");
    const line = labels[0]?.span.line ?? 1;
    const text = files.get(file)?.split(`
`)[line - 1]?.trim() ?? "";
    const isThrow = code === THROW_RULE;
    return { code, found: { file, line, message, isThrow, text } };
  }).sort(({ found: a }, { found: b }) => a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1);
  if (!all.some(({ found }) => found.file === PROBE)) {
    return yield* new RatchetError({
      message: `Oxlint skipped the file that shows whether it works. Look for a glob under \`ignore\` in ${RATCHET_FILE} that covers every file.`
    });
  }
  const places = (isPlace) => all.filter(({ code, found }) => found.file !== PROBE && (code?.startsWith("anti-slop(") ?? false) === isPlace).map(({ found }) => found);
  return { found: places(true), unreadable: places(false) };
});
var readSettings = Effect13.fn("readSettings")(function* (root) {
  const target = path14.join(root, RATCHET_FILE);
  const text = yield* attempt(`read ${target}`, () => fs8.existsSync(target) ? fs8.readFileSync(target, "utf8") : "{}");
  const settings = yield* orFail(Result15.flatMap(Result15.mapError(parseJsonc(text), String), (value) => Result15.mapError(decodeSettings(value), String)), `${target} isn't valid`);
  const gone = yield* attempt("look for files", () => Object.keys(settings.exempt ?? {}).filter((file) => !fs8.existsSync(path14.join(root, file))));
  if (gone.length > 0) {
    return yield* new RatchetError({
      message: `\`exempt\` in ${RATCHET_FILE} names ${gone.join(", ")}, which is gone. Remove or repair the path.`
    });
  }
  return settings;
});
var readNow = (root, files) => attempt("read the changed files", () => {
  const isFile = (file) => fs8.lstatSync(path14.join(root, file), { throwIfNoEntry: false })?.isFile();
  return new Map(files.filter(isFile).map((file) => [file, fs8.readFileSync(path14.join(root, file), "utf8")]));
});
var readBefore = (project, base, files) => Effect13.sync(() => new Map(files.flatMap((file) => {
  const text = git(project, "show", `${base}:${file}`);
  return Result15.isSuccess(text) ? [[file, text.success]] : [];
})));
function unpaired(before, now, key) {
  const left = new Map;
  for (const place of before) {
    left.set(key(place), [...left.get(key(place)) ?? [], place]);
  }
  const added = now.filter((place) => left.get(key(place))?.pop() === undefined);
  return { before: [...left.values()].flat(), now: added };
}
function newPlaces(before, now) {
  const code = ({ message, text }) => `${message}
${text}`;
  const inFile = unpaired(before, now, (place) => `${place.file}
${code(place)}`);
  return unpaired(inFile.before, inFile.now, code).now;
}
var showAll = Effect13.fn("showAll")(function* (found) {
  const files = new Map;
  for (const { file } of found)
    files.set(file, (files.get(file) ?? 0) + 1);
  yield* Console4.log([
    `${String(found.length)} place(s) in ${String(files.size)} file(s) are outside Effect.`,
    ...[...files].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([file, times]) => `${String(times).padStart(6)} ${file}`)
  ].join(`
`));
  return 0;
});
var runRatchet = Effect13.fn("runRatchet")(function* ({ cwd, env }, { all }) {
  const root = (yield* orFail(git({ cwd, env }, "rev-parse", "--show-toplevel"), "This isn't a Git repository")).trim();
  const project = { cwd: root, env };
  const settings = yield* readSettings(root);
  const counts = (file) => CODE.test(file) && settings.exempt?.[file] === undefined;
  if (all) {
    const listed = yield* orFail(git(project, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), "Cannot list the files");
    const files = [...new Set(listed.split("\x00"))].filter(counts);
    const { found, unreadable } = yield* lint(yield* readNow(root, files), settings, env);
    for (const { file, message } of unreadable) {
      yield* Console4.error(`Oxlint can't read ${file}: ${message}`);
    }
    return yield* showAll(found);
  }
  const base = yield* orFail(isPullRequest(project) ? pullRequestBase(project) : branchBase2(project), "There is no commit to compare with");
  const changed = yield* orFail(changedFiles(project, base), "Cannot list the changed files");
  const files = changed.map((file) => file.replaceAll("\\", "/")).filter(counts);
  const before = yield* lint(yield* readBefore(project, base, files), settings, env);
  const now = yield* lint(yield* readNow(root, files), settings, env);
  const broken = now.unreadable[0];
  if (broken !== undefined) {
    return yield* new RatchetError({
      message: `Oxlint couldn't check ${broken.file}: ${broken.message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE} when it isn't code of this repository.`
    });
  }
  const was = before.found;
  const is = now.found;
  const throws = (places) => places.filter(({ isThrow }) => isThrow).length;
  const hasNewThrow = throws(is) > throws(was);
  const isPass = is.length <= was.length && !hasNewThrow;
  const added = newPlaces(was, is).map(({ file, line, message }) => `  ${file}:${String(line)} ${message}`);
  yield* Console4.log([
    `${isPass ? "PASS" : "FAIL"} effect-ratchet: ${String(is.length)} place(s) in the changed files are outside Effect, before ${String(was.length)} (${base.slice(0, 9)}).`,
    ...hasNewThrow ? [
      `\`throw\` statements: ${String(throws(is))}, before ${String(throws(was))}. This number can only fall, whatever else the change converts.`
    ] : [],
    ...added.length > 0 ? ["These places are new or changed:", ...added] : [],
    ...isPass ? [] : [
      `Make the new code an Effect with a typed error. A file that can't use Effect belongs under \`exempt\` in ${RATCHET_FILE}, with the reason.`
    ]
  ].join(`
`));
  return isPass ? 0 : 1;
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
  "  effect-config ratchet [--all]",
  "  effect-config checks [--base <revision>] [--all] [--list]",
  "  effect-config tsgo <args...>",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift, boundary hygiene, module boundaries, or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, verify-* feature maps, repeated sentences, and pointers into temporary folders (works on any repo)",
  "  boundaries               Audit Effect boundary hygiene (raw JSON.parse, raw throws in Effect, manual Effect.run* in tests, Data.TaggedError, strict-boundaries preset)",
  "  module-boundaries        Check workspace entry-point encapsulation, package.json DAG seams, and circular dependencies with optional baseline ratchets",
  "  ratchet                  Fail when a change adds code that can fail without being an Effect (--all counts it in every file)",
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
var runCli = Effect14.fn("effect-doctor")(function* (args) {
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
    }).pipe(Effect14.catchTag("BoundaryAuditError", (error) => Effect14.as(Console5.error(`Error: ${error.message}`), undefined)));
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
var usageError = (message) => Effect14.as(Console5.error(`Error: ${message}

${USAGE}`), 2);
function checksCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "checks")
    return;
  const place = { cwd: process.cwd(), env: process.env };
  const parsed = Result16.try(() => parseArgs({
    args,
    options: {
      base: { type: "string" },
      all: { type: "boolean", default: false },
      list: { type: "boolean", default: false }
    }
  }));
  return Result16.isSuccess(parsed) ? runChecks(place, {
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
  const parsed = Result16.try(() => parseArgs({ args, options: { all: { type: "boolean", default: false } } }));
  return Result16.isSuccess(parsed) ? runRatchet({ cwd: process.cwd(), env: process.env }, parsed.success.values) : usageError(String(parsed.failure));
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
  process.exitCode = await Effect14.runPromise(runModuleBoundariesCli(argv.slice(1)).pipe(Effect14.catch((error) => Effect14.as(Console5.error(`Error: ${error.message}`), 2))));
} else {
  const command = checksCommand(argv) ?? ratchetCommand(argv);
  const checks = command?.pipe(Effect14.catch((error) => Effect14.as(Console5.error(`Error: ${error.message}`), 2)));
  const runtimeLayer = Layer4.merge(DoctorFileSystem.live, DoctorGitHub2.live);
  process.exitCode = checks === undefined ? await Effect14.runPromise(runCli(parseCliArgs(argv)).pipe(Effect14.provide(runtimeLayer))) : await Effect14.runPromise(checks);
}
