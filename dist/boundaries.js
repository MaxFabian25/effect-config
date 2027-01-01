// src/boundaries.ts
import * as path3 from "node:path";
import { Effect as Effect3, Predicate as Predicate3, Result as Result3, Schema as Schema2 } from "effect";

// oxlint/anti-slop/effect/shared/effect-callbacks.ts
var EFFECT_MODULES = new Set([
  "Channel",
  "Effect",
  "Layer",
  "Ref",
  "Schedule",
  "Sink",
  "Stream",
  "SubscriptionRef",
  "SynchronizedRef"
]);
var HANDS_ON = /^(?:add|as|getAndSet|make|mock|provideService|push|set|setAndGet|succeed\w*|unshift)$/u;
function effectCallKind(module, method) {
  if (!EFFECT_MODULES.has(module) || HANDS_ON.test(method))
    return "keeps";
  return module === "Effect" && (method === "try" || method === "tryPromise") ? "catches" : "runs";
}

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
var nameOf = (tok) => tok?.kind === "ident" ? tok.value : undefined;
function pairBrackets(tokens) {
  const partners = new Map;
  const round = [];
  const square = [];
  for (const [at, tok] of tokens.entries()) {
    if (tok.kind !== "punct")
      continue;
    const open = isPunct(tok, "[") || isPunct(tok, "]") ? square : round;
    if (opensBracket(tok) || isPunct(tok, "["))
      open.push(at);
    else if (isPunct(tok, ")") || isPunct(tok, "]")) {
      const from = open.pop();
      if (from === undefined)
        continue;
      partners.set(from, at);
      partners.set(at, from);
    }
  }
  return partners;
}
function parenAfterTypes(tokens, openIdx) {
  let angles = 0;
  let brackets = 0;
  for (let k = openIdx;k < tokens.length; k += 1) {
    const tok = tokens[k];
    if (opensBracket(tok) || isPunct(tok, "{") || isPunct(tok, "[")) {
      brackets += 1;
    } else if (isPunct(tok, ")") || isPunct(tok, "}") || isPunct(tok, "]")) {
      brackets -= 1;
      if (brackets < 0)
        return;
    } else if (brackets > 0) {
      continue;
    } else if (isPunct(tok, ";")) {
      return;
    } else if (isPunct(tok, "<")) {
      angles += 1;
    } else if (isPunct(tok, ">")) {
      angles -= 1;
      if (angles === 0)
        return isPunct(tokens[k + 1], "(") ? k + 1 : undefined;
    }
  }
  return;
}
var WORDS_BEFORE_VALUE = new Set([
  "await",
  "case",
  "default",
  "else",
  "in",
  "instanceof",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield"
]);
function classifyCallBeforeParen(tokens, parenIdx, partners, typesOf) {
  if (!isPunct(tokens[parenIdx], "("))
    return "keeps";
  const nameIdx = (typesOf.get(parenIdx) ?? parenIdx) - 1;
  const last = tokens[nameIdx];
  const name = nameOf(last);
  const module = nameOf(tokens[nameIdx - 2]);
  if (name !== undefined && module !== undefined && isPunct(tokens[nameIdx - 1], ".") && !isMemberName(tokens, nameIdx - 2)) {
    const kind = effectCallKind(module, name);
    if (kind === "runs")
      return "effect-body-call";
    if (kind === "catches")
      return "effect-try-call";
  }
  if (isPunct(last, ")")) {
    const openIdx = partners.get(nameIdx);
    if (openIdx !== undefined && classifyCallBeforeParen(tokens, openIdx, partners, typesOf) === "effect-body-call") {
      return "effect-body-call";
    }
  }
  if (name === "pipe")
    return "pipe-call";
  let cursor = nameIdx;
  while (cursor >= 0) {
    const t = tokens[cursor];
    if (isPunct(t, ")")) {
      const matched = partners.get(cursor);
      if (matched === undefined)
        break;
      cursor = (typesOf.get(matched) ?? matched) - 1;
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
  const isCalled = name === undefined ? last?.kind === "string" || isPunct(last, ")") || isPunct(last, "]") : isMemberName(tokens, nameIdx) || !WORDS_BEFORE_VALUE.has(name);
  return isCalled ? "keeps" : "other";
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
function skipBalanced(tokens, openIdx, [open, close]) {
  let depth = 0;
  let j = openIdx;
  while (j < tokens.length) {
    if (isPunct(tokens[j], open))
      depth += 1;
    else if (isPunct(tokens[j], close)) {
      depth -= 1;
      if (depth === 0)
        return j + 1;
    }
    j += 1;
  }
  return j;
}
function findFunctionBodyBraceIndex(tokens, startIdx, partners) {
  let j = startIdx + 1;
  if (isPunct(tokens[j], "*"))
    j += 1;
  if (isIdent(tokens[startIdx], "function") && tokens[j]?.kind === "ident") {
    j += 1;
  }
  if (isPunct(tokens[j], "<"))
    j = skipBalanced(tokens, j, ["<", ">"]);
  if (!isPunct(tokens[j], "("))
    return;
  const closeIdx = partners.get(j);
  if (closeIdx === undefined)
    return;
  j = closeIdx + 1;
  if (isPunct(tokens[j], "{"))
    return j;
  if (!isPunct(tokens[j], ":"))
    return;
  j += 1;
  let depth = 0;
  while (j < tokens.length) {
    const tok = tokens[j];
    if (opensBracket(tok) || isPunct(tok, "[") || isPunct(tok, "<")) {
      depth += 1;
    } else if (isPunct(tok, ")") || isPunct(tok, "]") || isPunct(tok, ">")) {
      depth -= 1;
      if (depth < 0)
        return;
    } else if (isPunct(tok, "}") || depth === 0 && (isPunct(tok, ";") || isPunct(tok, ","))) {
      return;
    } else if (isPunct(tok, "{")) {
      const prev = tokens[j - 1];
      const startsTypeLiteral = depth > 0 || prev?.kind === "punct" && RETURN_TYPE_OBJECT_PREFIX_PUNCT.has(prev.value) || prev?.kind === "ident" && RETURN_TYPE_OBJECT_PREFIX_IDENTS.has(prev.value);
      if (!startsTypeLiteral)
        return j;
      j = skipBalanced(tokens, j, ["{", "}"]);
      continue;
    }
    j += 1;
  }
  return;
}
var NO_METHOD_NAMES = new Set([
  "await",
  "catch",
  "for",
  "function",
  "if",
  "switch",
  "while",
  "with"
]);
var METHOD_MODIFIERS = new Set([
  "async",
  "get",
  "override",
  "private",
  "protected",
  "public",
  "set",
  "static"
]);
function findMethodBodyBraceIndex(tokens, nameIdx, partners) {
  const next = tokens[nameIdx + 1];
  if (!isPunct(next, "(") && !isPunct(next, "<"))
    return;
  const last = tokens[nameIdx];
  const isCalculated = isPunct(last, "]");
  if (last === undefined || last.kind === "punct" && !isCalculated) {
    return;
  }
  let before = (isCalculated ? partners.get(nameIdx) ?? 0 : nameIdx) - 1;
  if (isPunct(tokens[before], "#"))
    before -= 1;
  else if (NO_METHOD_NAMES.has(nameOf(last) ?? ""))
    return;
  if (isPunct(tokens[before], ".") || isIdent(tokens[before], "extends")) {
    return;
  }
  const paramsIdx = isPunct(next, "(") ? nameIdx + 1 : parenAfterTypes(tokens, nameIdx + 1);
  const closeIdx = partners.get(paramsIdx ?? -1);
  if (closeIdx === undefined)
    return;
  if (isPunct(tokens[closeIdx + 1], "{"))
    return closeIdx + 1;
  if (!isPunct(tokens[closeIdx + 1], ":"))
    return;
  while (isPunct(tokens[before], "*") || METHOD_MODIFIERS.has(nameOf(tokens[before]) ?? "")) {
    before -= 1;
  }
  const isFirst = ["{", "}", ",", ";"].some((mark) => isPunct(tokens[before], mark));
  return isFirst ? findFunctionBodyBraceIndex(tokens, nameIdx, partners) : undefined;
}
function scanFileBoundaries(relPosix, source) {
  const tokens = readTokens(source, relPosix);
  const sites = [];
  const inSrc = isInsideSrc(relPosix);
  const inVitestTest = TEST_FILE_RE.test(relPosix) && hasVitestImport(tokens);
  const stack = [];
  const fnBodyRoles = new Map;
  const partners = pairBrackets(tokens);
  const typesOf = new Map;
  let signatureSkipUntil = -1;
  let pendingTryKey;
  const report = (at, category, message) => {
    const line = source.slice(0, at).split(`
`).length;
    const location = `${relPosix}:${String(line)}`;
    sites.push({ category, file: relPosix, line, location, message });
  };
  const isInsideAnyEffect = () => stack.flatMap(({ role, arrow }) => [role, arrow]).some((role) => role === "effect-body-fn" || role === "effect-try-fn");
  const nearestFunctionRole = () => stack.findLast(({ role }) => role === "effect-body-fn" || role === "effect-try-fn" || role === "plain-fn")?.role;
  const isInsideTestCall = () => stack.findLast(({ role }) => role === "hook-call" || role === "test-call")?.role === "test-call";
  const enclosingCallRole = () => {
    for (const { role, arrow } of stack.toReversed()) {
      if (arrow !== undefined)
        return "plain-fn";
      if (role === "other")
        continue;
      if (role === "effect-body-call")
        return "effect-body-fn";
      if (role === "effect-try-call")
        return "effect-try-fn";
      if (role === "effect-try-obj" && pendingTryKey === "try") {
        return "effect-try-fn";
      }
      if (role === "effect-try-obj" && pendingTryKey === "catch") {
        return "effect-body-fn";
      }
      return "plain-fn";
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
        const bodyIdx = findFunctionBodyBraceIndex(tokens, i, partners);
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
      const bodyIdx = findFunctionBodyBraceIndex(tokens, i, partners);
      if (bodyIdx !== undefined) {
        fnBodyRoles.set(bodyIdx, role);
        signatureSkipUntil = Math.max(signatureSkipUntil, bodyIdx - 1);
      }
      continue;
    }
    if (isPunct(tok, "=>") && i > signatureSkipUntil) {
      if (isPunct(tokens[i + 1], "{")) {
        fnBodyRoles.set(i + 1, enclosingCallRole());
      } else {
        const frame = stack.at(-1);
        if (frame !== undefined)
          frame.arrow = enclosingCallRole();
      }
      continue;
    }
    if (isPunct(tok, "]")) {
      const s = stack.findLastIndex(({ open }) => open === "[");
      if (s >= 0)
        stack.splice(s);
    }
    if (stack.at(-1)?.open === "{" && i > signatureSkipUntil) {
      const bodyIdx = findMethodBodyBraceIndex(tokens, i, partners);
      if (bodyIdx !== undefined) {
        fnBodyRoles.set(bodyIdx, enclosingCallRole());
        signatureSkipUntil = bodyIdx - 1;
      }
    }
    if (isPunct(tok, ",")) {
      const frame = stack.at(-1);
      if (frame !== undefined)
        frame.arrow = undefined;
      continue;
    }
    if (isPunct(tok, "<") && tokens[i - 1]?.kind === "ident") {
      const parenIdx = parenAfterTypes(tokens, i);
      if (parenIdx !== undefined) {
        typesOf.set(parenIdx, i);
        i = parenIdx - 1;
      }
      continue;
    }
    if (opensBracket(tok)) {
      const callRole = classifyCallBeforeParen(tokens, i, partners, typesOf);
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
    if (isPunct(tok, "[")) {
      stack.push({ open: "[", role: "keeps" });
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
      const after = tokens[i + 3];
      const isPiped = stack.at(-1)?.role === "pipe-call" && (isPunct(tokens[i - 1], "(") || isPunct(tokens[i - 1], ",")) && (isPunct(after, ")") || isPunct(after, ","));
      if (inVitestTest && member !== undefined && EFFECT_RUN_METHODS.has(member) && (isPunct(after, "(") || isPiped) && isInsideTestCall()) {
        report(tok.at, "manual-effect-run-in-test", `Manual \`Effect.${member}\` inside a test callback; use \`it.effect\` or \`it.live\` from \`@effect/vitest\`.`);
      }
      continue;
    }
    if (tok.value === "Data" && member === "TaggedError") {
      const after = tokens[i + 3];
      let hasCall = isPunct(after, "(");
      if (!hasCall && isPunct(after, "<")) {
        hasCall = isPunct(tokens[skipBalanced(tokens, i + 3, ["<", ">"])], "(");
      }
      if (hasCall) {
        report(tok.at, "data-tagged-error", "Uses `Data.TaggedError`; prefer `Schema.TaggedError` for serializable, schema-backed typed errors.");
      }
    }
  }
  return sites;
}
var walkSourceFiles = Effect3.fn("walkBoundarySourceFiles")(function* (repoDir, currentDir) {
  const fsSvc = yield* DoctorFileSystem;
  const entries = yield* fsSvc.readDirEntries(currentDir).pipe(Effect3.orElseSucceed(() => []));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  if (currentDir !== repoDir && entries.some((e) => e.name === ".git")) {
    return files;
  }
  for (const entry of sorted) {
    if (entry.isSymbolicLink)
      continue;
    const full = path3.join(currentDir, entry.name);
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
  const entries = Predicate3.isString(ext) ? [ext] : getStringArray(ext);
  return entries.some((entry) => entry.replaceAll("\\", "/").endsWith("strict-boundaries.json"));
}
var loadRepoName = Effect3.fn("loadBoundaryRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path3.join(repoDir, "package.json");
  const textResult = yield* Effect3.result(fsSvc.readText(pkgPath));
  if (Result3.isSuccess(textResult)) {
    const parsed = parseJsonc(textResult.success);
    if (Result3.isSuccess(parsed) && isRecord(parsed.success) && Predicate3.isString(parsed.success["name"]) && parsed.success["name"].length > 0) {
      return parsed.success["name"];
    }
  }
  return path3.basename(repoDir);
});
var inspectRepoBoundaries = Effect3.fn("inspectRepoBoundaries")(function* (repoPath) {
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
  const oxlintPath = path3.join(resolvedDir, ".oxlintrc.json");
  const oxlintConfig = (yield* fsSvc.exists(oxlintPath)) ? parseJsonc(yield* fsSvc.readText(oxlintPath).pipe(Effect3.orElseSucceed(() => ""))) : undefined;
  if (oxlintConfig === undefined || Result3.isFailure(oxlintConfig) || !hasStrictBoundariesExtend(oxlintConfig.success)) {
    sites.push({
      category: "strict-boundaries-preset",
      file: ".oxlintrc.json",
      line: 1,
      location: ".oxlintrc.json:1",
      message: oxlintConfig === undefined ? "Missing `.oxlintrc.json` extending `effect-config/oxlint/strict-boundaries.json`." : "`.oxlintrc.json` does not extend `oxlint/strict-boundaries.json`."
    });
  }
  const sourceFiles = yield* walkSourceFiles(resolvedDir, resolvedDir);
  let filesScanned = 0;
  for (const fullPath of sourceFiles) {
    const relPosix = toPosix(path3.relative(resolvedDir, fullPath));
    if (relPosix.startsWith("oxlint/anti-slop/"))
      continue;
    const textResult = yield* Effect3.result(fsSvc.readText(fullPath));
    if (Result3.isFailure(textResult))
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
var inspectBoundaryRepositories = Effect3.fn("inspectBoundaryRepositories")(function* (dirs, options = {}) {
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
  inspectRepoBoundaries
};
