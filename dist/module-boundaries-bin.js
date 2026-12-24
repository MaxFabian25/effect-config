#!/usr/bin/env node

// src/module-boundaries-bin.ts
import { Console as Console2, Effect as Effect2 } from "effect";

// src/module-boundaries.ts
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { Console, Effect, Predicate, Result as Result2, Schema as Schema2 } from "effect";

// src/jsonc.ts
import { Result, Schema } from "effect";
var decodeJsonUnknown = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Unknown), { onExcessProperty: "error" });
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
  sccs: Schema2.optional(Schema2.Array(Schema2.String))
});
var decodeBoundaryConfig = Schema2.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error"
});
var decodeBaselineFile = Schema2.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error"
});
var NODE_BUILTINS = new Set(builtinModules.flatMap((m) => m.startsWith("node:") ? [m, m.slice("node:".length)] : [m]));
var SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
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
function isRecord(value) {
  return Predicate.isObject(value) && !Array.isArray(value);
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
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
function isNestedCheckout(absDir) {
  return fs.existsSync(path.join(absDir, ".git"));
}
function isInNestedCheckout(root, dirRel) {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) => isNestedCheckout(path.join(root, ...names.slice(0, i + 1))));
}
function readJsoncSync(filePath) {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result2.fail(error instanceof Error ? error.message : String(error));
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
  const parsed = readJsoncSync(path.join(absDir, "package.json"));
  const manifest = Result2.isSuccess(parsed) && isRecord(parsed.success) ? parsed.success : {};
  const named = (field) => {
    const entry = manifest[field];
    if (!Predicate.isString(entry))
      return;
    const absEntry = path.resolve(absDir, entry);
    return resolveFile(root, absEntry) ?? resolveFolderIndex(root, absEntry);
  };
  const candidates = [
    named("main"),
    named("module"),
    resolveFolderIndex(root, absDir),
    named("types"),
    named("typings")
  ].filter(Predicate.isNotUndefined);
  const isScanned = (rel) => !rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
  return candidates.find(isScanned) ?? candidates[0];
}
function resolveFolderIndex(root, absDir) {
  const found = INDEX_CANDIDATES.map((idx) => path.join(absDir, idx)).find(isFileSync);
  return found && normPosix(path.relative(root, found));
}
function resolveFileCandidate(root, rawAbs) {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}
function resolveFile(root, rawAbs) {
  if (isFileSync(rawAbs))
    return normPosix(path.relative(root, rawAbs));
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    if (rawAbs.endsWith(jsExt)) {
      const stem = rawAbs.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const candidate = `${stem}${tsExt}`;
        if (isFileSync(candidate)) {
          return normPosix(path.relative(root, candidate));
        }
      }
      break;
    }
  }
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${rawAbs}${ext}`;
    if (isFileSync(candidate)) {
      return normPosix(path.relative(root, candidate));
    }
  }
  return;
}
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
function canStartRegex(prev, isTsx, src, slashIdx) {
  if (prev === undefined)
    return true;
  if (prev.kind === "punct") {
    if (isTsx && src[slashIdx - 1] === "<" && src[slashIdx - 2] !== "<") {
      return false;
    }
    return REGEX_PRE_PUNCT.has(prev.value);
  }
  if (prev.kind === "ident")
    return REGEX_PRE_KW.has(prev.value);
  return false;
}
function isIdentStart(ch) {
  const c = ch.charCodeAt(0);
  return c >= 65 && c <= 90 || c >= 97 && c <= 122 || c === 95 || c === 36 || c > 127 && !/\s/u.test(ch);
}
function isIdentPart(ch) {
  const c = ch.charCodeAt(0);
  return isIdentStart(ch) || c >= 48 && c <= 57;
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
    if (ch === "/" && canStartRegex(tokens.at(-1), isTsx, src, i)) {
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
    if (isIdentStart(ch)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(src[i] ?? ""))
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
var isIdent = (t, v) => t !== undefined && t.kind === "ident" && (v === undefined || t.value === v);
var isPunct = (t, v) => t !== undefined && t.kind === "punct" && t.value === v;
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
function fixedPath(tokens, openIdx) {
  let j = openIdx;
  while (isPunct(tokens[j], "("))
    j += 1;
  const arg = tokens[j];
  if (j === openIdx || arg?.kind !== "string")
    return;
  const next = tokens[j + 1];
  const ends = isPunct(next, ")") || isPunct(next, ",") || isIdent(next, "as") || isIdent(next, "satisfies");
  return ends ? arg.value : undefined;
}
function unknownFormSpecifier(tokens, start, mayBeText) {
  if (mayBeText && tokens[start]?.startsLine === false && !isPunct(tokens[start - 1], ";")) {
    return;
  }
  for (let j = start + 1;j < tokens.length; j += 1) {
    const tok = tokens[j];
    const next = tokens[j + 1];
    if (isIdent(tok, "from") && next?.kind === "string") {
      const after = tokens[j + 2];
      const ends = after === undefined || isPunct(after, ";") || isIdent(after, "with") || after.startsLine && !isPunct(after, "<");
      return ends || !mayBeText ? next.value : undefined;
    }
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
    if (isPunct(tokens[i - 1], ".") && !isPunct(tokens[i - 2], "."))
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
        if (specifier !== undefined)
          add(specifier, "dynamic-import");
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
      const unknown = unknownFormSpecifier(tokens, i, mayHoldText);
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
  if (Predicate.isString(val))
    return val;
  if (isRecord(val)) {
    for (const key of ["bun", "types", "import", "default"]) {
      const found = extractExportTarget(val[key]);
      if (found !== undefined)
        return found;
    }
  }
  return;
}
function extractWorkspacePatterns(pkgJson) {
  if (!isRecord(pkgJson))
    return [];
  const raw = pkgJson["workspaces"];
  if (Array.isArray(raw)) {
    return raw.filter(Predicate.isString);
  }
  if (isRecord(raw) && Array.isArray(raw["packages"])) {
    return raw["packages"].filter(Predicate.isString);
  }
  return [];
}
function collectCandidatePackageDirs(root, currentDir, out) {
  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink())
      continue;
    if (DEFAULT_EXCLUDED_DIRS.has(entry.name))
      continue;
    const full = path.join(currentDir, entry.name);
    const rel = normPosix(path.relative(root, full));
    if (isFileSync(path.join(full, "package.json"))) {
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
    const included = positives.some((pat) => dirRel === pat || path.posix.matchesGlob(dirRel, pat));
    if (!included)
      continue;
    const excluded = negatives.some((pat) => dirRel === pat || path.posix.matchesGlob(dirRel, pat));
    if (!excluded) {
      matched.add(dirRel);
    }
  }
  return [...matched].sort();
}
function discoverWorkspaces(root) {
  const pkgPath = path.join(root, "package.json");
  if (!isFileSync(pkgPath))
    return [];
  const rootPkgRes = readJsoncSync(pkgPath);
  if (Result2.isFailure(rootPkgRes))
    return [];
  const patterns = extractWorkspacePatterns(rootPkgRes.success);
  if (patterns.length === 0)
    return [];
  const candidateDirs = [];
  collectCandidatePackageDirs(root, root, candidateDirs);
  const dirs = matchWorkspacePatterns(candidateDirs, patterns);
  const rawPackages = [];
  for (const dirRel of dirs) {
    const parsed = readJsoncSync(path.join(root, dirRel, "package.json"));
    if (Result2.isSuccess(parsed) && isRecord(parsed.success)) {
      rawPackages.push({ dirRel, pkg: parsed.success });
    }
  }
  const wsNames = new Set;
  for (const { pkg } of rawPackages) {
    if (Predicate.isString(pkg["name"]) && pkg["name"].length > 0) {
      wsNames.add(pkg["name"]);
    }
  }
  const workspaces = [];
  for (const { dirRel, pkg } of rawPackages) {
    const name = pkg["name"];
    if (!Predicate.isString(name) || name.length === 0)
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
          targetTemplate: normPosix(path.posix.join(dirRel, relTarget))
        });
        return;
      }
      const absTarget = path.join(root, dirRel, relTarget);
      const resolved = resolveFileCandidate(root, absTarget) ?? normPosix(path.posix.join(dirRel, relTarget));
      entryFilesRel.add(resolved);
      exportSubpaths.set(fullSpec, resolved);
    };
    const rawExports = pkg["exports"];
    if (Predicate.isString(rawExports)) {
      addExportMapping(".", rawExports);
    } else if (isRecord(rawExports)) {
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
      const entry = resolveFolder(root, path.join(root, dirRel));
      if (Predicate.isString(pkg["main"])) {
        addExportMapping(".", pkg["main"]);
      } else if (entry !== undefined) {
        addExportMapping(".", path.posix.relative(dirRel, entry));
      }
      if (entry !== undefined)
        entryFilesRel.add(entry);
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
      allowedWorkspaceDeps
    });
  }
  workspaces.sort((a, b) => b.dirRel.length - a.dirRel.length || a.dirRel.localeCompare(b.dirRel));
  return workspaces;
}
function loadTsconfigPaths(root) {
  const tcPath = path.join(root, "tsconfig.json");
  if (!isFileSync(tcPath))
    return [];
  const parsed = readJsoncSync(tcPath);
  if (Result2.isFailure(parsed) || !isRecord(parsed.success))
    return [];
  const compilerOptions = parsed.success["compilerOptions"];
  if (!isRecord(compilerOptions))
    return [];
  const baseUrl = Predicate.isString(compilerOptions["baseUrl"]) ? compilerOptions["baseUrl"] : ".";
  const rawPaths = compilerOptions["paths"];
  if (!isRecord(rawPaths))
    return [];
  const mappings = [];
  for (const [alias, rawTargets] of Object.entries(rawPaths)) {
    if (!Array.isArray(rawTargets))
      continue;
    const targets = rawTargets.filter(Predicate.isString);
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
        const candidateAbs = path.resolve(root, mapping.baseUrl, target);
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
      const candidateAbs = path.resolve(root, mapping.baseUrl, substituted);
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
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name) || isNestedCheckout(full))
        continue;
      if (!includeTests && (entry.name === "tests" || entry.name === "test" || entry.name === "__tests__")) {
        continue;
      }
      out.push(...walkSources(full, excludeDirs, includeTests));
    } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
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
var checkModuleBoundaries = Effect.fn("checkModuleBoundaries")(function* (rootInput, options = {}) {
  const root = path.resolve(rootInput);
  if (!fs.existsSync(root)) {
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
    const absRoot = path.join(root, scanRoot);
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
    const fromRel = normPosix(path.relative(root, absPath));
    const fromWs = workspaceOfFile(fromRel);
    const fromZone = zoneOfFile(fromRel);
    const src = yield* Effect.tryPromise({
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
        targetRel = resolveFileCandidate(root, path.resolve(absPath, "..", specifier));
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
                const resolved = resolveFileCandidate(root, path.join(root, relCand));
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
                targetRel = resolveFileCandidate(root, path.join(root, ws.dirRel, sub)) ?? normPosix(path.posix.join(ws.dirRel, sub));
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
    const resolvedBaseline = path.resolve(options.baselinePath);
    const baselineRaw = readJsoncSync(resolvedBaseline);
    if (Result2.isFailure(baselineRaw)) {
      return yield* new ModuleBoundaryError({
        message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`
      });
    }
    const baselineDecoded = decodeBaselineFile(baselineRaw.success);
    if (Result2.isFailure(baselineDecoded)) {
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
var runModuleBoundariesCli = Effect.fn("runModuleBoundariesCli")(function* (argv) {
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
  const resolvedRoot = path.resolve(parsed.root);
  const defaultCfgPath = path.join(resolvedRoot, "boundaries.config.json");
  const effectiveCfgPath = parsed.configPath !== undefined ? path.resolve(parsed.configPath) : isFileSync(defaultCfgPath) ? defaultCfgPath : undefined;
  let config = {};
  if (effectiveCfgPath !== undefined) {
    const rawCfg = readJsoncSync(effectiveCfgPath);
    if (Result2.isFailure(rawCfg)) {
      yield* Console.error(`Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`);
      return 2;
    }
    const decoded = decodeBoundaryConfig(rawCfg.success);
    if (Result2.isFailure(decoded)) {
      yield* Console.error(`Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`);
      return 2;
    }
    config = decoded.success;
  }
  const effectiveBaseline = parsed.baselinePath ?? (parsed.updateBaselinePath !== undefined && isFileSync(path.resolve(parsed.updateBaselinePath)) ? parsed.updateBaselinePath : undefined);
  const report = yield* checkModuleBoundaries(resolvedRoot, {
    config,
    runtimeOnly: parsed.runtimeOnly ? true : undefined,
    strict: parsed.strict,
    baselinePath: effectiveBaseline
  });
  if (parsed.writeBaselinePath !== undefined) {
    const target = path.resolve(parsed.writeBaselinePath);
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect.tryPromise({
      try: () => fsp.mkdir(path.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect.tryPromise({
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
      yield* Console.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console.log(`Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
    }
    return 0;
  }
  if (parsed.updateBaselinePath !== undefined) {
    const target = path.resolve(parsed.updateBaselinePath);
    if (report.exitCode !== 0) {
      if (parsed.json) {
        yield* Console.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console.error(formatModuleBoundaryReport(report));
      }
      return report.exitCode;
    }
    const snapshot = makeBaselineSnapshot(report);
    yield* Effect.tryPromise({
      try: () => fsp.mkdir(path.dirname(target), { recursive: true }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    yield* Effect.tryPromise({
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
      yield* Console.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console.log(`Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`);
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
process.exitCode = await Effect2.runPromise(runModuleBoundariesCli(process.argv.slice(2)).pipe(Effect2.catch((error) => Effect2.as(Console2.error(`Error: ${error.message}`), 2))));
