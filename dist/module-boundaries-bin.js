#!/usr/bin/env node

// src/module-boundaries-bin.ts
import { Console as Console2, Effect as Effect5 } from "effect";

// src/module-boundaries.ts
import * as fs2 from "node:fs";
import * as fsp2 from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path4 from "node:path";
import { Console, Effect as Effect4, Predicate as Predicate3, Result as Result3, Schema as Schema2 } from "effect";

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
var fsError = (filePath) => (error) => new DoctorFsError({
  path: filePath,
  message: error instanceof Error ? error.message : String(error)
});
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
      catch: fsError(filePath)
    }),
    listDir: (dirPath) => Effect.tryPromise({
      try: () => fs.readdir(dirPath),
      catch: fsError(dirPath)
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
      catch: fsError(dirPath)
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

// src/jsonc.ts
import { Result } from "effect";
import { Jsonc } from "effect/encoding";
function parseJsonc(input) {
  return Result.mapError(Jsonc.parse(input, { allowTrailingComma: true }), (error) => error.message);
}

// src/package-names.ts
import { Predicate } from "effect";
function isRecord(value) {
  return Predicate.isObject(value) && !Array.isArray(value);
}
var CONDITIONS = new Set(["node", "types", "import", "default"]);
var SOURCE_CONDITIONS = new Set(["bun", "source"]);
function allTargets(entry) {
  if (Predicate.isString(entry))
    return [entry];
  if (Array.isArray(entry))
    return entry.flatMap(allTargets);
  if (!isRecord(entry))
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
  const hasPaths = isRecord(raw) && Object.keys(raw).some((key) => key.startsWith("."));
  return hasPaths ? raw : { ".": raw };
}
function targetsOf(entries, key) {
  const patterns = Object.keys(entries).toSorted((a, b) => b.length - a.length);
  const match = matchPattern(patterns, key);
  if (match === undefined)
    return [];
  return allTargets(entries[match.pattern]).map((target) => target.replaceAll("*", () => match.matched));
}

// src/tsconfig.ts
import * as fsp from "node:fs/promises";
import * as path2 from "node:path";
import { Effect as Effect2, Predicate as Predicate2, Result as Result2 } from "effect";
function getStringArray(value) {
  return Array.isArray(value) ? value.filter(Predicate2.isString) : [];
}
var readJsoncFile = Effect2.fn("readJsoncFile")(function* (filePath) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result2.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`
    });
  }
  return parsed.success;
});
var followLink = (filePath) => Effect2.tryPromise({
  try: () => fsp.realpath(filePath),
  catch: () => {
    return;
  }
}).pipe(Effect2.orElseSucceed(() => filePath));
var followInstalled = Effect2.fnUntraced(function* (fromDir, dir, config) {
  const fsSvc = yield* DoctorFileSystem;
  const real = yield* followLink(config);
  let checkout = fromDir;
  while (checkout !== dir && !(yield* fsSvc.exists(path2.join(checkout, ".git")))) {
    checkout = path2.dirname(checkout);
  }
  let here = yield* followLink(checkout);
  let there = path2.dirname(yield* followLink(path2.join(dir, "node_modules")));
  while (here !== there && path2.basename(here) === path2.basename(there)) {
    here = path2.dirname(here);
    there = path2.dirname(there);
  }
  if (here === there || !real.startsWith(there + path2.sep))
    return real;
  const own = path2.join(here, path2.relative(there, real));
  return (yield* fsSvc.exists(own)) ? own : real;
});
var resolveTsconfigExtendsPath = Effect2.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect2.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [`${basePath}.json`, path2.join(basePath, "tsconfig.json"), basePath];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  const firstConfig = Effect2.fnUntraced(function* (paths) {
    for (const candidate of paths) {
      const config = yield* tryCandidates(candidate);
      if (config !== undefined)
        return config;
    }
    return;
  });
  if (specifier.startsWith(".") || path2.isAbsolute(specifier)) {
    return yield* tryCandidates(path2.resolve(fromDir, specifier));
  }
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const inner = parts.slice(nameLength).join("/");
  let searchDir = fromDir;
  for (;; ) {
    const pkgDir = path2.join(searchDir, "node_modules", ...parts.slice(0, nameLength));
    const pkgRaw = yield* readJsoncFile(path2.join(pkgDir, "package.json")).pipe(Effect2.orElseSucceed(() => {
      return;
    }));
    const fields = isRecord(pkgRaw) ? pkgRaw : {};
    const exported = targetsOf(exportEntries(fields["exports"]), inner === "" ? "." : `./${inner}`).filter((target) => /^\.\/.*(?<!\.[cm]?[jt]sx?)$/u.test(target));
    const byFolder = inner === "" ? getStringArray([fields["tsconfig"], "tsconfig.json"]) : [inner];
    const found = yield* firstConfig([...exported, ...byFolder].map((target) => path2.join(pkgDir, target)));
    if (found !== undefined) {
      return yield* followInstalled(fromDir, searchDir, found);
    }
    const parent = path2.dirname(searchDir);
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
    if (Predicate2.isString(folder) && !folder.startsWith(CONFIG_DIR)) {
      result[key] = path2.resolve(dir, folder);
    }
  }
  return result;
}
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect2.gen(function* () {
  const normalizedPath = path2.resolve(tsconfigPath);
  if (visited.has(normalizedPath)) {
    return {
      compilerOptions: {},
      pathsDir: undefined,
      unresolvedExtends: [],
      references: []
    };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(normalizedPath);
  const raw = yield* readJsoncFile(normalizedPath);
  if (!isRecord(raw)) {
    return yield* new DoctorFsError({
      path: normalizedPath,
      message: "tsconfig.json root must be a JSON object"
    });
  }
  const dir = path2.dirname(normalizedPath);
  const mergedOptions = {};
  let pathsDir;
  const unresolvedExtends = [];
  const extList = Predicate2.isString(raw["extends"]) ? [raw["extends"]] : getStringArray(raw["extends"]);
  for (const ext of extList) {
    const resolvedExt = yield* resolveTsconfigExtendsPath(dir, ext);
    if (resolvedExt === undefined) {
      unresolvedExtends.push(ext);
      continue;
    }
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect2.orElseSucceed(() => ({
      compilerOptions: {},
      pathsDir: undefined,
      unresolvedExtends: [ext],
      references: []
    })));
    Object.assign(mergedOptions, parentConfig.compilerOptions);
    pathsDir = parentConfig.pathsDir ?? pathsDir;
    for (const missing of parentConfig.unresolvedExtends) {
      unresolvedExtends.push(missing);
    }
  }
  if (isRecord(raw["compilerOptions"])) {
    Object.assign(mergedOptions, withAbsoluteFolders(raw["compilerOptions"], dir));
    if (raw["compilerOptions"]["paths"] !== undefined)
      pathsDir = dir;
  }
  const references = Array.isArray(raw["references"]) ? raw["references"] : [];
  return {
    compilerOptions: mergedOptions,
    pathsDir,
    unresolvedExtends,
    references: getStringArray(references.map((entry) => isRecord(entry) ? entry["path"] : undefined))
  };
});
var findReferencedOutputs = Effect2.fnUntraced(function* (configDir, references, outDirs) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  for (const given of references) {
    const named = path2.resolve(configDir, given);
    const file = given.endsWith(".json") ? named : path2.join(named, "tsconfig.json");
    if (path2.basename(file) === "tsconfig.json" && (yield* fsSvc.exists(path2.join(path2.dirname(file), "package.json")))) {
      continue;
    }
    const options = yield* resolveTsconfig(file).pipe(Effect2.map(({ compilerOptions }) => compilerOptions), Effect2.orElseSucceed(() => ({})));
    if (options["noEmit"] === true)
      continue;
    const isNew = [options["outDir"], options["declarationDir"]].filter(Predicate2.isString).map((folder) => path2.resolve(folder.replace(CONFIG_DIR, () => path2.dirname(file)))).some((folder) => !outDirs.includes(folder));
    if (isNew)
      found.push(given);
  }
  return found;
});
var resolveTsconfigPaths = Effect2.fn("resolveTsconfigPaths")(function* (tsconfigPath) {
  const configDir = path2.dirname(path2.resolve(tsconfigPath));
  const { compilerOptions, pathsDir, unresolvedExtends, references } = yield* resolveTsconfig(tsconfigPath);
  const absolute = (folder, from) => path2.resolve(from, folder.replace(CONFIG_DIR, () => configDir));
  const folder = (key) => {
    const value = compilerOptions[key];
    return Predicate2.isString(value) ? absolute(value, configDir) : undefined;
  };
  const aliases = new Map;
  const base = folder("baseUrl") ?? pathsDir ?? configDir;
  const paths = compilerOptions["paths"];
  for (const [alias, targets] of Object.entries(isRecord(paths) ? paths : {})) {
    aliases.set(alias, getStringArray(targets).map((target) => absolute(target, base)));
  }
  const rootDir = folder("rootDir");
  const outDirs = [folder("outDir"), folder("declarationDir")].filter(Predicate2.isNotUndefined);
  const result = {
    aliases,
    outDirs,
    rootDirs: rootDir === undefined ? [configDir, path2.join(configDir, "src")] : [rootDir],
    unresolvedExtends,
    referencedOutputs: yield* findReferencedOutputs(configDir, references, outDirs)
  };
  return result;
});

// src/workspaces.ts
import * as path3 from "node:path";
import { Effect as Effect3 } from "effect";
import * as Yaml from "effect/encoding/Yaml";
var GLOB_RE = /[*?[{(]/u;
var DEEP_GLOB_RE = /\*\*|[{(]/u;
var OUTPUT_FOLDERS = new Set(["dist", "target", "coverage"]);
function normPosix(p) {
  return p.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}
function readWorkspacePatterns(manifest) {
  if (!isRecord(manifest))
    return [];
  const raw = manifest["workspaces"];
  return getStringArray(isRecord(raw) ? raw["packages"] : raw);
}
var readPnpmWorkspace = Effect3.fn("readPnpmWorkspace")(function* (root) {
  const fsSvc = yield* DoctorFileSystem;
  const file = path3.join(root, "pnpm-workspace.yaml");
  if (!(yield* fsSvc.exists(file)))
    return {};
  const settings = yield* Effect3.fromResult(Yaml.parse(yield* fsSvc.readText(file))).pipe(Effect3.mapError(({ message }) => new DoctorFsError({ path: file, message: `Invalid YAML: ${message}` })));
  return isRecord(settings) ? settings : {};
});
var findWorkspaceFolders = Effect3.fn("findWorkspaceFolders")(function* (root, patterns, onPassedOver = () => {
  return;
}) {
  const fsSvc = yield* DoctorFileSystem;
  const given = patterns.map((pattern) => pattern.trim());
  const wanted = given.filter((pattern) => !pattern.startsWith("!")).map(normPosix);
  const unwanted = given.filter((pattern) => pattern.startsWith("!")).map((pattern) => normPosix(pattern.slice(1)));
  const fits = (folder, pattern) => folder === pattern || path3.posix.matchesGlob(folder, pattern) || pattern.endsWith("/**") && path3.posix.matchesGlob(folder, pattern.slice(0, -3));
  const found = new Set;
  const walk = (folder, pattern, depth) => Effect3.gen(function* () {
    const isWanted = folder !== "" && folder !== "." && fits(folder, pattern) && !unwanted.some((other) => fits(folder, other));
    const isPackage = isWanted && (yield* fsSvc.exists(path3.join(root, folder, "package.json")));
    if (isPackage)
      found.add(folder);
    const isPassedOver = isWanted && !isPackage;
    if (isPassedOver && depth === 0)
      onPassedOver(folder);
    if (depth === 0)
      return;
    const isDeep = depth === Number.POSITIVE_INFINITY;
    const noEntries = [];
    const entries = yield* fsSvc.readDirEntries(path3.join(root, folder)).pipe(Effect3.orElseSucceed(() => {
      onPassedOver(folder);
      return noEntries;
    }));
    if (isPassedOver && entries.some(({ name }) => name === "package.json")) {
      onPassedOver(folder);
    }
    for (const { name, isDirectory, isSymbolicLink } of entries) {
      if (name === "node_modules" || name.startsWith(".") && !pattern.includes("/.") || isDeep && OUTPUT_FOLDERS.has(name)) {
        continue;
      }
      const inner = folder === "" ? name : `${folder}/${name}`;
      if (isDirectory) {
        yield* walk(inner, pattern, depth - 1);
      } else if (isSymbolicLink) {
        yield* walk(inner, pattern, isDeep ? 0 : depth - 1);
      }
    }
  });
  for (const pattern of wanted) {
    const parts = pattern.split("/");
    const glob = parts.findIndex((part) => GLOB_RE.test(part));
    const start = glob === -1 ? parts : parts.slice(0, glob);
    const depth = DEEP_GLOB_RE.test(pattern) ? Number.POSITIVE_INFINITY : parts.length - start.length;
    yield* walk(start.join("/"), pattern, depth);
  }
  return [...found].sort();
});

// src/module-boundaries.ts
class ModuleBoundaryError extends Schema2.TaggedError()("ModuleBoundaryError", {
  message: Schema2.String
}) {
}
var ZoneRuleSchema = Schema2.Struct({
  from: Schema2.NonEmptyString,
  to: Schema2.NonEmptyString,
  rule: Schema2.NonEmptyString
});
var BoundaryConfigSchema = Schema2.Struct({
  scanRoots: Schema2.optional(Schema2.Array(Schema2.NonEmptyString)),
  excludeDirs: Schema2.optional(Schema2.Array(Schema2.NonEmptyString)),
  includeTests: Schema2.optional(Schema2.Boolean),
  enforcePackageJsonDag: Schema2.optional(Schema2.Boolean),
  enforceEntrypointEncapsulation: Schema2.optional(Schema2.Boolean),
  enforceAcyclic: Schema2.optional(Schema2.Boolean),
  runtimeOnly: Schema2.optional(Schema2.Boolean),
  zones: Schema2.optional(Schema2.Record(Schema2.NonEmptyString, Schema2.NonEmptyString)),
  forbidden: Schema2.optional(Schema2.Array(ZoneRuleSchema))
});
var BaselineFileSchema = Schema2.Struct({
  version: Schema2.optional(Schema2.Finite),
  violations: Schema2.Array(Schema2.String),
  cycles: Schema2.Array(Schema2.String),
  sccs: Schema2.optional(Schema2.Array(Schema2.String)),
  imports: Schema2.optional(Schema2.Array(Schema2.String))
});
function byDepth(a, b) {
  return b.prefix.length - a.prefix.length || compareCodepoints(a.prefix, b.prefix);
}
var decodeBoundaryConfig = Schema2.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error"
});
var decodeBaselineFile = Schema2.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error"
});
var NODE_BUILTINS = new Set(builtinModules);
var SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
var TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)$/u;
var DECL_FILE_RE = /\.d\.[cm]?ts$/u;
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
var OTHER_ZONE = "other";
function inDir(rel, dir) {
  if (dir === "" || dir === ".")
    return true;
  return rel === dir || rel.startsWith(`${dir}/`);
}
function isFileSync(absPath) {
  try {
    return fs2.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
function isMissing(error) {
  const code = Predicate3.hasProperty(error, "code") ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}
var isNamed = (absPath) => Effect4.tryPromise({
  try: () => fsp2.stat(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect4.map((stats) => stats.isFile()), Effect4.catch(() => Effect4.tryPromise({
  try: () => fsp2.lstat(absPath),
  catch: isMissing
}).pipe(Effect4.as(true), Effect4.catch((isGone) => Effect4.succeed(!isGone)))));
var isShutFolder = (absDir) => Effect4.tryPromise({
  try: () => fsp2.readdir(absDir),
  catch: isMissing
}).pipe(Effect4.as(false), Effect4.catch((isGone) => Effect4.succeed(!isGone)));
var realPathOf = (absPath) => Effect4.tryPromise({
  try: () => fsp2.realpath(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect4.orElseSucceed(() => {
  return;
}));
function diskSpelling(root) {
  const fold = (name) => name.normalize("NFC").toLowerCase();
  const listings = new Map;
  const listingOf = Effect4.fnUntraced(function* (dir) {
    const known = listings.get(dir);
    if (known !== undefined)
      return known;
    const fsSvc = yield* DoctorFileSystem;
    const names = yield* fsSvc.listDir(dir).pipe(Effect4.orElseSucceed(() => []));
    const listing = {
      names: new Set(names),
      byFold: new Map(names.map((name) => [fold(name), name]))
    };
    listings.set(dir, listing);
    return listing;
  });
  return Effect4.fnUntraced(function* (rel) {
    const fsSvc = yield* DoctorFileSystem;
    const names = [];
    for (const name of rel.split("/")) {
      const dir = path4.join(root, ...names);
      const listing = yield* listingOf(dir);
      const other = listing.names.has(name) ? undefined : listing.byFold.get(fold(name));
      const isSame = other !== undefined && (yield* fsSvc.exists(path4.join(dir, name)));
      names.push(isSame ? other : name);
    }
    return names.join("/");
  });
}
var isReadableFolder = (absPath) => Effect4.tryPromise({
  try: () => fsp2.readdir(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect4.as(true), Effect4.orElseSucceed(() => false));
function quoted(names) {
  return [...names].map((name) => `"${name}"`).join(", ");
}
function isNestedCheckout(absDir) {
  return fs2.existsSync(path4.join(absDir, ".git"));
}
function isInNestedCheckout(root, dirRel) {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) => isNestedCheckout(path4.join(root, ...names.slice(0, i + 1))));
}
function readJsoncSync(filePath) {
  try {
    const text = fs2.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result3.fail(error instanceof Error ? error.message : String(error));
  }
}
var readManifest = Effect4.fnUntraced(function* (root, dir) {
  const file = path4.join(dir, "package.json");
  const parsed = readJsoncSync(file);
  if (Result3.isSuccess(parsed) && isRecord(parsed.success)) {
    return { fields: parsed.success, warning: undefined };
  }
  if (!(yield* isNamed(file))) {
    return { fields: undefined, warning: undefined };
  }
  const reason = Result3.isFailure(parsed) ? parsed.failure : "it holds no object";
  return {
    fields: undefined,
    warning: `${normPosix(path4.relative(root, file))} can't be read (${reason}). Any package, name or workspace that it declares went unchecked.`
  };
});
function isBuildOutput(rel) {
  return rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
}
function preferSource(candidates) {
  const rank = (rel) => {
    if (isBuildOutput(rel))
      return 2;
    return DECL_FILE_RE.test(rel) ? 1 : 0;
  };
  return candidates.filter(Predicate3.isNotUndefined).toSorted((a, b) => rank(a) - rank(b))[0];
}
function resolveFolder(root, absDir) {
  const parsed = readJsoncSync(path4.join(absDir, "package.json"));
  const manifest = Result3.isSuccess(parsed) && isRecord(parsed.success) ? parsed.success : {};
  const named = (field) => {
    const entry = manifest[field];
    if (!Predicate3.isString(entry))
      return;
    const absEntry = path4.resolve(absDir, entry);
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
  const found = INDEX_CANDIDATES.map((idx) => path4.join(absDir, idx)).find(isFileSync);
  return found && normPosix(path4.relative(root, found));
}
function resolveFileCandidate(root, rawAbs) {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}
function resolveFile(root, rawAbs) {
  if (isFileSync(rawAbs))
    return normPosix(path4.relative(root, rawAbs));
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    if (rawAbs.endsWith(jsExt)) {
      const stem = rawAbs.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const candidate = `${stem}${tsExt}`;
        if (isFileSync(candidate)) {
          return normPosix(path4.relative(root, candidate));
        }
      }
      break;
    }
  }
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${rawAbs}${ext}`;
    if (isFileSync(candidate)) {
      return normPosix(path4.relative(root, candidate));
    }
  }
  return;
}
var isLinked = Effect4.fnUntraced(function* (root, dirRel) {
  const fsSvc = yield* DoctorFileSystem;
  let parent = root;
  for (const part of dirRel.split("/")) {
    const entries = yield* fsSvc.readDirEntries(parent).pipe(Effect4.orElseSucceed(() => []));
    if (entries.some((entry) => entry.name === part && entry.isSymbolicLink)) {
      return true;
    }
    parent = path4.join(parent, part);
  }
  return false;
});
var discoverWorkspaces = Effect4.fnUntraced(function* (root, pnpmPatterns, scopeOf, excludeDirs, warn) {
  const warnUnlessExcluded = (dirRel, warning) => {
    if (!dirRel.split("/").some((name) => excludeDirs.has(name)))
      warn(warning);
  };
  const manifestOf = Effect4.fnUntraced(function* (dirRel) {
    const { fields, warning } = yield* readManifest(root, path4.join(root, dirRel));
    if (warning !== undefined)
      warnUnlessExcluded(dirRel, warning);
    return fields;
  });
  const patterns = [
    ...readWorkspacePatterns(yield* manifestOf("")),
    ...pnpmPatterns
  ];
  if (patterns.length === 0)
    return [];
  const passedOver = new Set;
  const folders = yield* findWorkspaceFolders(root, patterns, (folder) => {
    passedOver.add(folder);
  });
  const onlyOwn = (found) => Effect4.filter(found.filter((dirRel) => !isBuildOutput(dirRel) && !dirRel.startsWith("../")), (dirRel) => Effect4.map(isLinked(root, dirRel), (linked) => !linked));
  const dirs = yield* onlyOwn(folders);
  for (const dirRel of yield* onlyOwn([...passedOver])) {
    if (yield* isShutFolder(path4.join(root, dirRel))) {
      warnUnlessExcluded(dirRel, shutFolder(dirRel));
    } else {
      yield* manifestOf(dirRel);
    }
  }
  const rawPackages = [];
  for (const dirRel of dirs) {
    const pkg = yield* manifestOf(dirRel);
    const name = pkg?.["name"];
    if (pkg === undefined || !Predicate3.isString(name) || name.length === 0) {
      continue;
    }
    rawPackages.push({ dirRel, name, pkg });
  }
  const wsNames = new Set(rawPackages.map(({ name }) => name));
  const workspaces = [];
  for (const { dirRel, name, pkg } of rawPackages) {
    const { tsconfigs, warnings } = yield* scopeOf(path4.join(root, dirRel));
    const [tsconfig] = tsconfigs;
    const entryFilesRel = new Set;
    let mainSource;
    const exportSubpaths = new Map;
    const wildcardExports = new Map;
    const addExportMapping = (subpath, relTargets) => {
      const fullSpec = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const targets = relTargets.map((target) => normPosix(path4.posix.join(dirRel, target)));
      const [first] = targets;
      if (fullSpec.includes("*") || first === undefined) {
        wildcardExports.set(fullSpec, targets);
        return;
      }
      const files = filesOfTargets(root, targets, tsconfig);
      for (const file of files)
        entryFilesRel.add(file);
      exportSubpaths.set(fullSpec, preferSource(files) ?? first);
    };
    const entry = resolveFolder(root, path4.join(root, dirRel));
    if (entry !== undefined)
      entryFilesRel.add(entry);
    const rawExports = pkg["exports"];
    if (Predicate3.isString(rawExports) || isRecord(rawExports)) {
      const entries = Object.entries(exportEntries(rawExports));
      for (const [sub, target] of entries) {
        if (sub.startsWith("."))
          addExportMapping(sub, allTargets(target));
      }
    } else {
      const { main } = pkg;
      if (Predicate3.isString(main)) {
        addExportMapping(".", [main]);
        mainSource = sourceOfFolder(root, path4.join(root, dirRel, main), tsconfig);
      } else if (entry !== undefined) {
        addExportMapping(".", [path4.posix.relative(dirRel, entry)]);
      }
    }
    const allowedWorkspaceDeps = new Set;
    for (const depField of ["dependencies", "peerDependencies"]) {
      const depMap = pkg[depField];
      if (!isRecord(depMap))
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
      allowedWorkspaceDeps,
      mainSource,
      tsconfig,
      warnings
    });
  }
  workspaces.sort((a, b) => b.dirRel.length - a.dirRel.length || a.dirRel.localeCompare(b.dirRel));
  return workspaces;
});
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
function resolveOwnName(root, specifier, { manifest, tsconfigs }) {
  if (manifest === undefined)
    return {};
  const { dir, fields } = manifest;
  const name = fields["name"];
  let targets = [];
  if (specifier.startsWith("#")) {
    const { imports } = fields;
    if (isRecord(imports))
      targets = targetsOf(imports, specifier);
  } else if (Predicate3.isString(name) && `${specifier}/`.startsWith(`${name}/`)) {
    targets = targetsOf(exportEntries(fields["exports"]), `.${specifier.slice(name.length)}`);
  }
  const file = preferSource(filesOfTargets(root, targets.filter((target) => target.startsWith("./")).map((target) => path4.join(dir, target)).filter((abs) => inDir(normPosix(abs), normPosix(dir))), tsconfigs[0]));
  if (file !== undefined)
    return { file };
  const bare = targets.find((target) => !/^[.#/]/u.test(target));
  return specifier.startsWith("#") && bare !== undefined ? { bare } : {};
}
function filesOfTargets(root, targets, tsconfig) {
  return targets.map((target) => path4.resolve(root, target)).flatMap((abs) => [
    sourceOfOutput(root, abs, tsconfig),
    resolveFileCandidate(root, abs)
  ]).filter(Predicate3.isNotUndefined);
}
function sourceOfOutput(root, abs, tsconfig) {
  const script = abs.replace(/\.d\.([cm]?)ts$/u, ".$1js");
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir)))
      continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path4.join(rootDir, path4.relative(outDir, script));
      const found = resolveFile(root, source);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function sourceOfFolder(root, abs, tsconfig) {
  const file = resolveFile(root, abs) ?? sourceOfOutput(root, abs, tsconfig);
  if (file !== undefined)
    return;
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir)))
      continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path4.join(rootDir, path4.relative(outDir, abs));
      const found = resolveFolderIndex(root, source);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function shutFolder(dirRel) {
  return `${dirRel || "."} can't be read, so what lies there went unchecked.`;
}
function walkSources(dir, excludeDirs, includeTests, onShut) {
  const out = [];
  let entries;
  try {
    entries = fs2.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error))
      onShut(dir);
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue;
    const full = path4.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name) || isNestedCheckout(full))
        continue;
      if (!includeTests && (entry.name === "tests" || entry.name === "test" || entry.name === "__tests__")) {
        continue;
      }
      out.push(...walkSources(full, excludeDirs, includeTests, onShut));
    } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
      if (DECL_FILE_RE.test(entry.name))
        continue;
      if (!includeTests && (TEST_FILE_RE.test(entry.name) || entry.name === "testing.ts")) {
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
function importsAlong(cycleKey) {
  const files = cycleKey.split(" -> ");
  return files.slice(1).map((to, i) => `${files[i] ?? ""} -> ${to}`);
}
function importsWithin(scc, adjacency) {
  const files = new Set(scc.nodes);
  return scc.nodes.flatMap((from) => (adjacency.get(from) ?? []).filter((to) => files.has(to)).map((to) => `${from} -> ${to}`));
}
function isCut(files, cycleStarts) {
  return cycleStarts.filter((start) => files.has(start)).length >= MAX_CYCLES_PER_SCC;
}
function compareCycles(baseline, cycles, cutGroups, currentImports) {
  const listed = new Set(baseline.cycles);
  const recorded = new Set(baseline.imports);
  const known = new Set([
    ...recorded,
    ...baseline.cycles.flatMap(importsAlong)
  ]);
  const cycleStarts = baseline.cycles.map((key) => key.split(" -> ")[0] ?? "");
  const unrecordedGroups = baseline.imports === undefined ? (baseline.sccs ?? []).map((key) => new Set(key.split(" | "))).filter((files) => isCut(files, cycleStarts)) : [];
  const mayBeOld = (key) => {
    const [from = "", to = ""] = key.split(" -> ");
    return unrecordedGroups.some((files) => files.has(from) && files.has(to));
  };
  const cutFiles = new Set(cutGroups.flatMap((group) => group.files));
  return {
    newCycles: cycles.filter((c) => !cutFiles.has(c.nodes[0] ?? "") && !listed.has(c.key) && !importsAlong(c.key).every((key) => recorded.has(key) || mayBeOld(key))),
    staleCycles: [...listed].filter((cycle) => importsAlong(cycle).some((key) => !currentImports.has(key))).sort(),
    newImports: cutGroups.flatMap((group) => group.imports).filter((key) => !known.has(key) && !mayBeOld(key)),
    staleImports: [...recorded].filter((key) => !currentImports.has(key)).sort(),
    uncheckedImports: [...currentImports].filter((key) => !known.has(key) && mayBeOld(key))
  };
}
var checkModuleBoundaries = Effect4.fn("checkModuleBoundaries")(function* (rootInput, options = {}) {
  const givenRoot = path4.resolve(rootInput);
  if (!fs2.existsSync(givenRoot)) {
    return yield* new ModuleBoundaryError({
      message: `Target directory does not exist: ${givenRoot}`
    });
  }
  const root = fs2.realpathSync.native(givenRoot);
  const config = options.config ?? {};
  const runtimeOnly = options.runtimeOnly ?? config.runtimeOnly ?? false;
  const warnings = new Set;
  const warn = (warning) => {
    warnings.add(warning);
  };
  const scopes = new Map;
  const scopeOf = (dir) => Effect4.gen(function* () {
    const known = scopes.get(dir);
    if (known !== undefined)
      return known;
    const isTop = dir === root || path4.dirname(dir) === dir;
    const outer = isTop ? { tsconfigs: [], manifest: undefined, warnings: [] } : yield* scopeOf(path4.dirname(dir));
    const tsconfigPath = path4.join(dir, "tsconfig.json");
    const tsconfigRel = normPosix(path4.relative(root, tsconfigPath));
    const found = [];
    const own = (yield* isNamed(tsconfigPath)) ? yield* resolveTsconfigPaths(tsconfigPath).pipe(Effect4.catch((error) => {
      found.push(`${tsconfigRel} can't be read (${error.message}). Any import through "paths" or "outDir" from there went unchecked.`);
      return Effect4.undefined;
    })) : undefined;
    if (own !== undefined && own.unresolvedExtends.length > 0) {
      found.push(`${tsconfigRel} extends ${quoted(new Set(own.unresolvedExtends))}, which can't be read. Any import through "paths" or "outDir" from there went unchecked.`);
    }
    if (own !== undefined && own.referencedOutputs.length > 0) {
      found.push(`${tsconfigRel} names ${quoted(own.referencedOutputs)} under "references", and only there an "outDir" is set. Any import that leads only into that folder went unchecked.`);
    }
    const { fields, warning } = yield* readManifest(root, dir);
    if (warning !== undefined)
      found.push(warning);
    const scope = {
      tsconfigs: own === undefined ? outer.tsconfigs : [own, ...scopes.get(root)?.tsconfigs ?? []],
      manifest: fields === undefined ? outer.manifest : { dir, fields },
      warnings: [...outer.warnings, ...found]
    };
    scopes.set(dir, scope);
    return scope;
  });
  const pnpm = yield* readPnpmWorkspace(root).pipe(Effect4.mapError((error) => new ModuleBoundaryError({
    message: `Failed to read ${error.path}: ${error.message}`
  })));
  const pnpmPatterns = getStringArray(pnpm["packages"]);
  const excludeDirs = new Set([
    ...DEFAULT_EXCLUDED_DIRS,
    ...config.excludeDirs ?? []
  ]);
  const workspaces = yield* discoverWorkspaces(root, pnpmPatterns, scopeOf, excludeDirs, warn);
  const ownRoots = pnpmPatterns.length > 0 ? ["src", "lib"] : [];
  const exportSpecToRel = new Map;
  for (const ws of workspaces) {
    for (const [spec, fileRel] of ws.exportSubpaths) {
      exportSpecToRel.set(spec, {
        ws,
        fileRel,
        source: ws.mainSource,
        isDeclared: true
      });
    }
  }
  const scanRoots = config.scanRoots ?? (workspaces.length > 0 ? [
    ...ownRoots,
    ...workspaces.map((w) => w.dirRel).filter((dirRel) => !isInNestedCheckout(root, dirRel))
  ] : ["src", "packages", "apps", "lib"]);
  const unreadable = [];
  for (const scanRoot of config.scanRoots ?? []) {
    if (!(yield* isReadableFolder(path4.join(root, scanRoot)))) {
      unreadable.push(scanRoot);
    }
  }
  if (unreadable.length > 0) {
    return yield* new ModuleBoundaryError({
      message: `"scanRoots" names what is missing or no readable folder in ${root}: ${quoted(unreadable)}`
    });
  }
  const onDisk = diskSpelling(root);
  const isOutside = (rel) => path4.isAbsolute(rel) || inDir(rel, "..");
  const writtenZones = [];
  const diskZones = [];
  const unknownZones = [];
  for (const [zone, given] of Object.entries(config.zones ?? {})) {
    const absZone = path4.resolve(root, given.replaceAll("\\", "/"));
    const zoneRel = normPosix(path4.relative(root, absZone));
    const real = yield* realPathOf(absZone);
    const realRel = real && normPosix(path4.relative(root, real));
    if (realRel === undefined || isOutside(zoneRel) || isOutside(realRel)) {
      unknownZones.push(given);
      continue;
    }
    writtenZones.push({ zone, prefix: normPosix(given) });
    diskZones.push({ zone, prefix: (yield* onDisk(zoneRel)) || "." });
  }
  writtenZones.sort(byDepth);
  diskZones.sort(byDepth);
  if (unknownZones.length > 0) {
    return yield* new ModuleBoundaryError({
      message: `"zones" names what is missing or outside ${root}: ${quoted(unknownZones)}`
    });
  }
  const includeTests = config.includeTests ?? false;
  const enforceDag = config.enforcePackageJsonDag ?? true;
  const enforceEncap = config.enforceEntrypointEncapsulation ?? true;
  const enforceAcyclic = config.enforceAcyclic ?? true;
  const forbidden = config.forbidden ?? [];
  const zoneNames = new Set([
    ...Object.keys(config.zones ?? {}),
    ...workspaces.map(({ name }) => name),
    OTHER_ZONE
  ]);
  const unknownNames = new Set(forbidden.flatMap(({ from, to }) => [from, to]).filter((name) => !zoneNames.has(name)));
  if (unknownNames.size > 0) {
    return yield* new ModuleBoundaryError({
      message: `"forbidden" names ${quoted(unknownNames)}, but only these zones and packages exist: ${quoted(zoneNames)}`
    });
  }
  const forbiddenMap = new Map(forbidden.map((r) => [`${r.from}->${r.to}`, r.rule]));
  const fileSet = new Set;
  for (const scanRoot of scanRoots) {
    const absRoot = path4.join(root, scanRoot);
    const found = walkSources(absRoot, excludeDirs, includeTests, (dir) => {
      warn(shutFolder(normPosix(path4.relative(root, dir))));
    });
    for (const file of found)
      fileSet.add(file);
  }
  const files = [...fileSet].sort();
  if (files.length === 0) {
    warn(`no source file found in ${scanRoots.join(", ") || "scanRoots"}, so nothing was checked.`);
  }
  const workspaceOfFile = (rel) => workspaces.find((w) => inDir(rel, w.dirRel));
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
    const inner = path4.posix.join(ws.dirRel, specifier.slice(ws.name.length + 1));
    const inside = resolveFileCandidate(root, path4.join(root, inner));
    const exported = targetsOf(Object.fromEntries(ws.wildcardExports), specifier);
    if (exported[0] !== undefined) {
      const file = preferSource(filesOfTargets(root, exported, ws.tsconfig));
      const isBuilt = filesOfTargets(root, exported, undefined).length > 0;
      const isElsewhere = file !== undefined && file !== inside;
      if (isBuilt || isElsewhere || inside === undefined) {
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
    const found = other ?? (alias === undefined ? undefined : viaAlias(alias));
    if (found === undefined) {
      workspaces.find((w) => `${specifier}/`.startsWith(`${w.name}/`))?.warnings.forEach(warn);
    }
    return found;
  };
  const zoneIn = (zones, rel) => zones.find(({ prefix }) => inDir(rel, prefix))?.zone ?? workspaceOfFile(rel)?.name ?? OTHER_ZONE;
  const zonesOfFile = Effect4.fnUntraced(function* (rel) {
    if (forbiddenMap.size === 0)
      return [];
    const written = zoneIn(writtenZones, rel);
    const listed = zoneIn(diskZones, yield* onDisk(rel));
    return written === listed ? [written] : [written, listed];
  });
  const violations = [];
  const seenViolationKeys = new Set;
  const cycleAdjacency = new Map;
  const pushViolation = (rule, from, to, specifier, kind) => {
    const key = `[${rule}] ${from} -> ${to} (${specifier})`;
    if (seenViolationKeys.has(key))
      return;
    seenViolationKeys.add(key);
    violations.push({ key, rule, from, to, specifier, kind });
  };
  for (const absPath of files) {
    const fromRel = normPosix(path4.relative(root, absPath));
    const fromWs = workspaceOfFile(fromRel);
    const fromZones = yield* zonesOfFile(fromRel);
    const src = yield* Effect4.tryPromise({
      try: (signal) => fsp2.readFile(absPath, { encoding: "utf8", signal }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    const imports = extractModuleImports(src, fromRel);
    const scope = yield* scopeOf(path4.dirname(absPath));
    scope.warnings.forEach(warn);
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
        const fileRel = resolveFileCandidate(root, path4.resolve(absPath, "..", specifier));
        target = fileRel === undefined ? undefined : { ...enter(fileRel), isDeclared: false };
      } else {
        target = resolveName(specifier, scope);
      }
      if (target === undefined)
        continue;
      const { fileRel: targetRel, ws: targetWs, source } = target;
      targetWs?.warnings.forEach(warn);
      if (!runtimeOnly || isRuntimeKind(kind)) {
        cycleNeighbors.add(targetRel);
        if (source !== undefined)
          cycleNeighbors.add(source);
      }
      if (enforceEncap && targetWs !== undefined && fromWs?.name !== targetWs.name && !target.isDeclared) {
        pushViolation("no-deep-internal-import", fromRel, targetRel, specifier, kind);
      }
      if (enforceDag && fromWs !== undefined && targetWs !== undefined && fromWs.name !== targetWs.name && !fromWs.allowedWorkspaceDeps.has(targetWs.name)) {
        pushViolation("no-cross-seam-leak", fromRel, targetRel, specifier, kind);
      }
      const reported = new Set;
      for (const toRel of source === undefined ? [targetRel] : [targetRel, source]) {
        const toZones = yield* zonesOfFile(toRel);
        for (const rule of fromZones.flatMap((from) => toZones.map((to) => forbiddenMap.get(`${from}->${to}`)))) {
          if (rule === undefined || reported.has(rule))
            continue;
          reported.add(rule);
          pushViolation(rule, fromRel, toRel, specifier, kind);
        }
      }
    }
    cycleAdjacency.set(fromRel, [...cycleNeighbors].sort());
  }
  violations.sort((a, b) => compareCodepoints(a.key, b.key));
  const sccs = enforceAcyclic ? findCyclicSccs(cycleAdjacency) : [];
  const cycles = enforceAcyclic ? findElementaryCycles(cycleAdjacency, sccs) : [];
  const cycleStarts = cycles.map((c) => c.nodes[0] ?? "");
  const cutGroups = sccs.filter((scc) => isCut(new Set(scc.nodes), cycleStarts)).map((scc) => ({
    files: scc.nodes,
    imports: importsWithin(scc, cycleAdjacency)
  }));
  let ratchet;
  if (options.baselinePath !== undefined) {
    const resolvedBaseline = path4.resolve(options.baselinePath);
    const baselineRaw = readJsoncSync(resolvedBaseline);
    if (Result3.isFailure(baselineRaw)) {
      return yield* new ModuleBoundaryError({
        message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`
      });
    }
    const baselineDecoded = decodeBaselineFile(baselineRaw.success);
    if (Result3.isFailure(baselineDecoded)) {
      return yield* new ModuleBoundaryError({
        message: `Invalid baseline schema in ${resolvedBaseline}: ${baselineDecoded.failure.message}`
      });
    }
    const baselineViolationSet = new Set(baselineDecoded.success.violations);
    const currentViolationSet = new Set(violations.map((v) => v.key));
    const newViolations = violations.filter((v) => !baselineViolationSet.has(v.key));
    const staleViolations = [...baselineViolationSet].filter((k) => !currentViolationSet.has(k)).sort();
    ratchet = {
      baselinePath: resolvedBaseline,
      newViolations,
      staleViolations,
      ...compareCycles(baselineDecoded.success, cycles, cutGroups, new Set(sccs.flatMap((scc) => importsWithin(scc, cycleAdjacency))))
    };
  }
  const failed = ratchet !== undefined ? ratchet.newViolations.length > 0 || ratchet.newCycles.length > 0 || ratchet.newImports.length > 0 : violations.length > 0 || cycles.length > 0;
  const report = {
    root,
    filesScanned: files.length,
    workspacesDetected: workspaces.length,
    runtimeOnly,
    violations,
    sccs,
    cycles,
    cutGroups,
    ratchet,
    warnings: [...warnings],
    exitCode: failed ? 1 : 0
  };
  return report;
}, Effect4.provide(DoctorFileSystem.live));
function cutNotes(report) {
  const notes = report.cutGroups.map(({ files, imports }) => `INFO the list of cycles stops at ${String(MAX_CYCLES_PER_SCC)} for a group of ${String(files.length)} files, the first of which is ${files[0] ?? ""}. A baseline compares the group's ${String(imports.length)} imports instead.`);
  const unchecked = report.ratchet?.uncheckedImports.length ?? 0;
  if (unchecked > 0) {
    notes.push(`INFO ${String(unchecked)} import(s) may be new, because an earlier version cut the baseline's list of cycles. Read them under ratchet.uncheckedImports in the --json output, then accept them via --update-baseline.`);
  }
  return notes;
}
function formatModuleBoundaryReport(report) {
  const lines = [];
  const modeLabel = report.runtimeOnly ? "runtime-only" : "all-edges";
  if (report.ratchet !== undefined) {
    const r = report.ratchet;
    if (report.exitCode === 0) {
      lines.push(`PASS module-boundaries (${String(report.filesScanned)} files, ${String(report.workspacesDetected)} workspaces, ${modeLabel}, 0 new violations, 0 new cycles; baseline=${r.baselinePath})`);
    } else {
      for (const v of r.newViolations) {
        lines.push(`FAIL [${v.rule}] ${v.from} -> ${v.to} (via "${v.specifier}", ${v.kind})`);
      }
      for (const c of r.newCycles) {
        lines.push(`FAIL [no-circular-dependency] ${c.key}`);
      }
      for (const key of r.newImports) {
        lines.push(`FAIL [no-circular-dependency] ${key} (this import is on a cycle that the baseline doesn't have)`);
      }
    }
    lines.push(...cutNotes(report));
    if (r.staleViolations.length > 0 || r.staleCycles.length > 0 || r.staleImports.length > 0) {
      const resolvedImports = r.staleImports.length > 0 ? `, ${String(r.staleImports.length)} resolved import(s)` : "";
      lines.push(`INFO baseline can be tightened (${String(r.staleViolations.length)} resolved violation(s), ${String(r.staleCycles.length)} resolved cycle(s)${resolvedImports}) via --update-baseline.`);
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
  lines.push(...cutNotes(report));
  return lines.join(`
`);
}
var writeBaseline = Effect4.fnUntraced(function* (target, report) {
  const snapshot = {
    version: 1,
    violations: report.violations.map((v) => v.key),
    cycles: report.cycles.map((c) => c.key),
    sccs: report.sccs.map((s) => s.key),
    ...report.cutGroups.length > 0 && {
      imports: report.cutGroups.flatMap((group) => group.imports)
    }
  };
  const failed = (error) => new ModuleBoundaryError({
    message: error instanceof Error ? error.message : String(error)
  });
  yield* Effect4.tryPromise({
    try: () => fsp2.mkdir(path4.dirname(target), { recursive: true }),
    catch: failed
  });
  yield* Effect4.tryPromise({
    try: (signal) => fsp2.writeFile(target, `${JSON.stringify(snapshot, null, 2)}
`, {
      encoding: "utf8",
      signal
    }),
    catch: failed
  });
  return snapshot;
});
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
    } else if (arg === "--strict") {} else if (arg === "--runtime-only") {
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
    help,
    error
  };
}
var runModuleBoundariesCli = Effect4.fn("runModuleBoundariesCli")(function* (argv) {
  const parsed = parseModuleBoundariesArgs(argv);
  if (parsed.help) {
    yield* Console.log(MODULE_BOUNDARIES_USAGE);
    return 0;
  }
  if (parsed.error !== undefined) {
    yield* Console.error(`Error: ${parsed.error}

${MODULE_BOUNDARIES_USAGE}`);
    return 2;
  }
  const resolvedRoot = path4.resolve(parsed.root);
  const defaultCfgPath = path4.join(resolvedRoot, "boundaries.config.json");
  const effectiveCfgPath = parsed.configPath !== undefined ? path4.resolve(parsed.configPath) : isFileSync(defaultCfgPath) ? defaultCfgPath : undefined;
  let config = {};
  if (effectiveCfgPath !== undefined) {
    const rawCfg = readJsoncSync(effectiveCfgPath);
    if (Result3.isFailure(rawCfg)) {
      yield* Console.error(`Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`);
      return 2;
    }
    const decoded = decodeBoundaryConfig(rawCfg.success);
    if (Result3.isFailure(decoded)) {
      yield* Console.error(`Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`);
      return 2;
    }
    config = decoded.success;
  }
  const effectiveBaseline = parsed.baselinePath ?? (parsed.updateBaselinePath !== undefined && isFileSync(path4.resolve(parsed.updateBaselinePath)) ? parsed.updateBaselinePath : undefined);
  const report = yield* checkModuleBoundaries(resolvedRoot, {
    config,
    runtimeOnly: parsed.runtimeOnly ? true : undefined,
    baselinePath: effectiveBaseline
  });
  for (const warning of report.warnings) {
    yield* Console.error(`WARN ${warning}`);
  }
  if (parsed.writeBaselinePath !== undefined) {
    const target = path4.resolve(parsed.writeBaselinePath);
    const snapshot = yield* writeBaseline(target, report);
    if (parsed.json) {
      yield* Console.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console.log([
        `Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
        ...cutNotes(report)
      ].join(`
`));
    }
    return 0;
  }
  if (parsed.updateBaselinePath !== undefined) {
    const target = path4.resolve(parsed.updateBaselinePath);
    if (report.exitCode !== 0) {
      if (parsed.json) {
        yield* Console.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console.error(formatModuleBoundaryReport(report));
      }
      return report.exitCode;
    }
    const snapshot = yield* writeBaseline(target, report);
    if (parsed.json) {
      yield* Console.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console.log([
        `Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
        ...cutNotes(report)
      ].join(`
`));
    }
    return 0;
  }
  if (parsed.json) {
    yield* Console.log(JSON.stringify(report, null, 2));
  } else if (report.exitCode === 0) {
    yield* Console.log(formatModuleBoundaryReport(report));
  } else {
    yield* Console.error(formatModuleBoundaryReport(report));
  }
  return report.exitCode;
});

// src/module-boundaries-bin.ts
process.exitCode = await Effect5.runPromise(runModuleBoundariesCli(process.argv.slice(2)).pipe(Effect5.catch((error) => Effect5.as(Console2.error(`Error: ${error.message}`), 2))));
