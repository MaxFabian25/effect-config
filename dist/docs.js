// src/docs.ts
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

// src/jsonc.ts
import { Result } from "effect";
import { Jsonc } from "effect/encoding";
function parseJsonc(input) {
  return Result.mapError(Jsonc.parse(input, { allowTrailingComma: true }), (error) => error.message);
}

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
var PositiveInt = Schema2.Int.pipe(Schema2.check(Schema2.isGreaterThan(0)));
var DocsConfigSchema = Schema2.Struct({
  maxAgentsBytes: Schema2.optional(PositiveInt),
  maxSkillBytes: Schema2.optional(PositiveInt),
  allowPublicGuides: Schema2.optional(Schema2.Boolean),
  allowedDocsSubdirs: Schema2.optional(Schema2.Array(Schema2.String)),
  ignorePaths: Schema2.optional(Schema2.Array(Schema2.String)),
  requireReferenceMetadata: Schema2.optional(Schema2.Boolean),
  allowedCopyPaths: Schema2.optional(Schema2.Array(Schema2.String)),
  temporaryPaths: Schema2.optional(Schema2.Array(Schema2.String))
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
function toPosix(relPath) {
  return relPath.split(path2.sep).join("/");
}
function isRecord(value) {
  return Predicate.isObject(value) && !Array.isArray(value);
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
var loadGitPaths = Effect2.fn("loadGitPaths")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined)
    return;
  const paths = new Set;
  for (const file of gitFiles) {
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path2.posix.dirname(current);
    }
  }
  return paths;
});
var walkRepo = Effect2.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  const gitPaths = yield* loadGitPaths(repoDir);
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path2.join(repoDir, relDir);
    const entriesResult = yield* Effect2.result(fsSvc.readDirEntries(absDir));
    if (Result2.isFailure(entriesResult))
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
  const absTarget = decoded.startsWith("/") ? path2.resolve(repoDir, decoded.slice(1)) : path2.resolve(repoDir, path2.dirname(fromFileRel), decoded);
  const rel = path2.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path2.isAbsolute(rel)) {
    return { insideRepo: false, relPosix: toPosix(rel) };
  }
  return { insideRepo: true, relPosix: toPosix(rel).replace(/\/+$/u, "") };
}
function decodeURIComponentSafe(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
var decodeJsonUnknown = Schema2.decodeUnknownResult(Schema2.fromJsonString(Schema2.Unknown), { onExcessProperty: "error" });
function parseJsonSafe(text) {
  const parsed = decodeJsonUnknown(text);
  return Result2.isSuccess(parsed) ? { ok: true, value: parsed.success } : { ok: false, message: parsed.failure.message };
}
var loadPackageScripts = Effect2.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect2.result(fsSvc.readText(pkgJsonPath));
  if (Result2.isFailure(textResult))
    return;
  const parsed = parseJsonc(textResult.success);
  if (Result2.isFailure(parsed))
    return;
  if (!isRecord(parsed.success) || !isRecord(parsed.success["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.success["scripts"]));
});
var loadRepoName = Effect2.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path2.join(repoDir, "package.json");
  const textResult = yield* Effect2.result(fsSvc.readText(pkgPath));
  if (Result2.isSuccess(textResult)) {
    const parsed = parseJsonSafe(textResult.success);
    if (parsed.ok && isRecord(parsed.value) && Predicate.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path2.basename(repoDir);
});
var inspectRepoDocs = Effect2.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect2.result(fsSvc.readDirEntries(repoDir));
  if (Result2.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path2.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect2.result(fsSvc.readText(configPath));
    if (Result2.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME);
    } else {
      const parsed = parseJsonSafe(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME);
      } else {
        const decoded = Schema2.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result2.isFailure(decoded)) {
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
  const readCached = Effect2.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect2.result(fsSvc.readText(path2.join(repoDir, rel)));
    if (Result2.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts(path2.join(repoDir, "package.json"));
  const nestedScriptsCache = new Map;
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path2.dirname(agentsRel);
    let localScripts;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts(path2.join(repoDir, dirRel, "package.json"));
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
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path2.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path2.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path2.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path2.join(repoDir, "node_modules", ".bin", ref.name)));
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
      if (!groupsSkills && !(yield* fsSvc.exists(path2.join(repoDir, dirRel, "SKILL.md")))) {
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
        const base = path2.basename(featRel).toLowerCase();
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
        const base = path2.basename(docRel).toLowerCase();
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
      const base = path2.basename(docRel).toLowerCase();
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
    ...files.filter((rel) => path2.basename(rel) === "README.md"),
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
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path2.join(repoDir, targetRel)));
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
    const checkDirProvenance = Effect2.fn("checkDirProvenance")(function* (dirRel) {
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
      if (path2.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance(text))
        continue;
      let inherited = false;
      let cursor = path2.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path2.dirname(cursor);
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
var inspectDocsRepositories = Effect2.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName(repoDir);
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
export {
  DEFAULT_MAX_AGENTS_BYTES,
  DEFAULT_MAX_SKILL_BYTES,
  DOCS_CONFIG_FILENAME,
  DocsConfigSchema,
  extractBacktickScripts,
  extractMarkdownLinks,
  inspectDocsRepositories,
  inspectRepoDocs,
  parseYamlFrontmatter,
  stripCodeFences
};
