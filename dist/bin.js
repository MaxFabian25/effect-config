#!/usr/bin/env node
// @bun

// src/bin.ts
import { Console, Effect as Effect7, Layer as Layer4 } from "effect";

// src/docs.ts
import * as path2 from "node:path";
import { Effect as Effect2, Predicate, Result, Schema as Schema2 } from "effect";

// src/fs.ts
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Context, Effect, Layer, Match, Schema } from "effect";

class DoctorFsError extends Schema.TaggedError()("DoctorFsError", {
  path: Schema.String,
  message: Schema.String
}) {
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
  requireReferenceMetadata: Schema2.optional(Schema2.Boolean)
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
var walkRepo = Effect2.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path2.join(repoDir, relDir);
    const entriesResult = yield* Effect2.result(fsSvc.readDirEntries(absDir));
    if (Result.isFailure(entriesResult))
      continue;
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
function parseJsonSafe(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}
var loadPackageScripts = Effect2.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect2.result(fsSvc.readText(pkgJsonPath));
  if (Result.isFailure(textResult))
    return;
  const parsed = parseJsonSafe(textResult.success);
  if (!parsed.ok)
    return;
  if (!isRecord(parsed.value) || !isRecord(parsed.value["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.value["scripts"]));
});
var loadRepoName = Effect2.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path2.join(repoDir, "package.json");
  const textResult = yield* Effect2.result(fsSvc.readText(pkgPath));
  if (Result.isSuccess(textResult)) {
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
  if (Result.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path2.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect2.result(fsSvc.readText(configPath));
    if (Result.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME);
    } else {
      const parsed = parseJsonSafe(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME);
      } else {
        const decoded = Schema2.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result.isFailure(decoded)) {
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
    if (Result.isFailure(res))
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
      if (!fileSet.has(`${dirRel}/SKILL.md`)) {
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
    ...fileSet.has("README.md") ? ["README.md"] : [],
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

// src/doctor.ts
import * as path4 from "node:path";
import { Effect as Effect5, Option, Predicate as Predicate4, Result as Result5 } from "effect";

// src/docs.ts
import * as path3 from "node:path";
import { Effect as Effect3, Predicate as Predicate2, Result as Result2, Schema as Schema3 } from "effect";
var DEFAULT_MAX_AGENTS_BYTES2 = 6144;
var DEFAULT_MAX_SKILL_BYTES2 = 15000;
var DOCS_CONFIG_FILENAME2 = ".effect-docs.json";
var PositiveInt2 = Schema3.Int.pipe(Schema3.check(Schema3.isGreaterThan(0)));
var DocsConfigSchema2 = Schema3.Struct({
  maxAgentsBytes: Schema3.optional(PositiveInt2),
  maxSkillBytes: Schema3.optional(PositiveInt2),
  allowPublicGuides: Schema3.optional(Schema3.Boolean),
  allowedDocsSubdirs: Schema3.optional(Schema3.Array(Schema3.String)),
  ignorePaths: Schema3.optional(Schema3.Array(Schema3.String)),
  requireReferenceMetadata: Schema3.optional(Schema3.Boolean)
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
function toPosix2(relPath) {
  return relPath.split(path3.sep).join("/");
}
function isRecord2(value) {
  return Predicate2.isObject(value) && !Array.isArray(value);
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
var walkRepo2 = Effect3.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path3.join(repoDir, relDir);
    const entriesResult = yield* Effect3.result(fsSvc.readDirEntries(absDir));
    if (Result2.isFailure(entriesResult))
      continue;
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
  const absTarget = decoded.startsWith("/") ? path3.resolve(repoDir, decoded.slice(1)) : path3.resolve(repoDir, path3.dirname(fromFileRel), decoded);
  const rel = path3.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path3.isAbsolute(rel)) {
    return { insideRepo: false, relPosix: toPosix2(rel) };
  }
  return { insideRepo: true, relPosix: toPosix2(rel).replace(/\/+$/u, "") };
}
function decodeURIComponentSafe2(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
function parseJsonSafe2(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : String(error)
    };
  }
}
var loadPackageScripts2 = Effect3.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect3.result(fsSvc.readText(pkgJsonPath));
  if (Result2.isFailure(textResult))
    return;
  const parsed = parseJsonSafe2(textResult.success);
  if (!parsed.ok)
    return;
  if (!isRecord2(parsed.value) || !isRecord2(parsed.value["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.value["scripts"]));
});
var loadRepoName2 = Effect3.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path3.join(repoDir, "package.json");
  const textResult = yield* Effect3.result(fsSvc.readText(pkgPath));
  if (Result2.isSuccess(textResult)) {
    const parsed = parseJsonSafe2(textResult.success);
    if (parsed.ok && isRecord2(parsed.value) && Predicate2.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path3.basename(repoDir);
});
var inspectRepoDocs2 = Effect3.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect3.result(fsSvc.readDirEntries(repoDir));
  if (Result2.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path3.join(repoDir, DOCS_CONFIG_FILENAME2);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect3.result(fsSvc.readText(configPath));
    if (Result2.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME2}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME2);
    } else {
      const parsed = parseJsonSafe2(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME2} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME2);
      } else {
        const decoded = Schema3.decodeUnknownResult(DocsConfigSchema2, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result2.isFailure(decoded)) {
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
  const readCached = Effect3.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect3.result(fsSvc.readText(path3.join(repoDir, rel)));
    if (Result2.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts2(path3.join(repoDir, "package.json"));
  const nestedScriptsCache = new Map;
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path3.dirname(agentsRel);
    let localScripts;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts2(path3.join(repoDir, dirRel, "package.json"));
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
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path3.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path3.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path3.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path3.join(repoDir, "node_modules", ".bin", ref.name)));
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
      if (!fileSet.has(`${dirRel}/SKILL.md`)) {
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
        const base = path3.basename(featRel).toLowerCase();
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
        const base = path3.basename(docRel).toLowerCase();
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
      const base = path3.basename(docRel).toLowerCase();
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
    ...fileSet.has("README.md") ? ["README.md"] : [],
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
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path3.join(repoDir, targetRel)));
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
    const checkDirProvenance = Effect3.fn("checkDirProvenance")(function* (dirRel) {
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
      if (path3.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance2(text))
        continue;
      let inherited = false;
      let cursor = path3.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path3.dirname(cursor);
      }
      if (!inherited) {
        pushFinding("docs-reference-missing-metadata", "warn", `${refRel} lacks provenance frontmatter (\`source\` and \`captured_at\`), and no ancestor README.md under docs/reference/ declares it.`, refRel);
      }
    }
  }
  return findings;
});
var inspectDocsRepositories2 = Effect3.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName2(repoDir);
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
import { spawn } from "node:child_process";
import { Context as Context2, Effect as Effect4, Layer as Layer2, Predicate as Predicate3, Result as Result4, Schema as Schema4 } from "effect";

// src/jsonc.ts
import { Result as Result3 } from "effect";
function stripJsonCommentsAndTrailingCommas(input) {
  let out = "";
  let inString = false;
  let escaping = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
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
      while (i < input.length && input[i] !== `
` && input[i] !== "\r") {
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < input.length) {
        if (input[i] === "*" && input[i + 1] === "/") {
          i += 2;
          break;
        }
        i += 1;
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
  return cleaned;
}
function parseJsonc(input) {
  const sanitized = stripJsonCommentsAndTrailingCommas(input);
  try {
    const parsed = JSON.parse(sanitized);
    return Result3.succeed(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Result3.fail(message);
  }
}

// src/github.ts
class DoctorGitHubError extends Schema4.TaggedError()("DoctorGitHubError", {
  repo: Schema4.String,
  message: Schema4.String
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
function isRecord3(value) {
  return Predicate3.isObject(value) && !Array.isArray(value);
}
var runGhApi = Effect4.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect4.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn("gh", args, {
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
  if (Result4.isFailure(parsed) || !isRecord3(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray(text) {
  const parsed = parseJsonc(text);
  if (Result4.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh = Effect4.fn("inspectGitHubViaGh")(function* (target) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError({
      repo: repoSlug,
      message: repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`
    });
  }
  const repoObj = parseJsonObject(repoRes.stdout);
  const defaultBranch = repoObj !== undefined && Predicate3.isString(repoObj.default_branch) ? repoObj.default_branch : "main";
  let hasProtectionOrRuleset = false;
  let requiresPullRequest = false;
  const requiredChecks = new Set;
  let note;
  const protRes = yield* runGhApi(target.host, `repos/${repoSlug}/branches/${defaultBranch}/protection`);
  if (protRes.exitCode === 0) {
    const protObj = parseJsonObject(protRes.stdout);
    if (protObj !== undefined) {
      hasProtectionOrRuleset = true;
      if (isRecord3(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord3(protObj.required_status_checks)) {
        const contexts = protObj.required_status_checks.contexts;
        if (Array.isArray(contexts)) {
          for (const ctx of contexts) {
            if (Predicate3.isString(ctx))
              requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord3(entry) && Predicate3.isString(entry.context)) {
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
      if (!isRecord3(summary))
        continue;
      if (summary.enforcement !== "active")
        continue;
      if (summary.target !== "branch")
        continue;
      const id = summary.id;
      if (!Predicate3.isNumber(id))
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
        if (!isRecord3(rule))
          continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (rule.type === "required_status_checks" && isRecord3(rule.parameters)) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord3(entry) && Predicate3.isString(entry.context)) {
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
function stripInlineComment(raw) {
  let inDouble = false;
  let inSingle = false;
  let escaping = false;
  for (let i = 0;i < raw.length; i += 1) {
    const ch = raw[i];
    if (inDouble) {
      if (escaping) {
        escaping = false;
      } else if (ch === "\\") {
        escaping = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === "#") {
      return raw.slice(0, i).trim();
    }
  }
  return raw.trim();
}
function parseTomlValue(raw) {
  const value = stripInlineComment(raw);
  if (value === "true")
    return true;
  if (value === "false")
    return false;
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2 || value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  const normalizedNumber = value.replaceAll("_", "");
  if (/^-?\d+(?:\.\d+)?$/u.test(normalizedNumber)) {
    const parsed = Number(normalizedNumber);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return;
}
function parseSimpleToml(input) {
  const sections = {
    "": {}
  };
  let currentSection = "";
  for (const rawLine of input.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) {
      continue;
    }
    const sectionMatch = /^\[([A-Za-z0-9_.-]+)\](?:\s*#.*)?$/u.exec(trimmed);
    if (sectionMatch !== null) {
      const sectionName = sectionMatch[1];
      if (sectionName !== undefined) {
        currentSection = sectionName;
        sections[currentSection] ??= {};
      }
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim().replace(/^["']|["']$/gu, "");
    const rawValue = trimmed.slice(eqIndex + 1).trim();
    const parsed = parseTomlValue(rawValue);
    if (key.length > 0 && parsed !== undefined) {
      const target = sections[currentSection] ??= {};
      target[key] = parsed;
    }
  }
  return sections;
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
  "0.77.1": ["7.0.2009"]
};
var EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
var RETIRED_EFFECT_UI_TARBALL_RE = /pkg\.pr\.new\/Effect-TS\/ui\b/u;
var RETIRED_EFFECT_UI_AGENTS_MD_RE = /node_modules\/@effect\/ui(?:-kit)?\/AGENTS\.md\b/u;
var JS_LANGUAGE_BOUNDARY_GLOB_RE = /^(?:\*\*\/)?(?:\*\.)?(?:m?js|cjs|jsx)$|^\*\*\/\*\.(?:m?js|cjs|jsx)$|^\*\.(?:m?js|cjs|jsx)$/u;
function isRecord4(value) {
  return Predicate4.isObject(value) && !Array.isArray(value);
}
function getStringMap(value) {
  const result = {};
  if (!isRecord4(value))
    return result;
  for (const [key, entry] of Object.entries(value)) {
    if (Predicate4.isString(entry)) {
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
    if (Predicate4.isString(entry)) {
      items.push(entry);
    }
  }
  return items;
}
function isExactSemver(spec) {
  return EXACT_SEMVER_RE.test(spec.trim());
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
var readJsoncFile = Effect5.fn("readJsoncFile")(function* (filePath) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result5.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`
    });
  }
  return parsed.success;
});
var readPackageJson = Effect5.fn("readPackageJson")(function* (filePath) {
  const raw = yield* readJsoncFile(filePath);
  if (!isRecord4(raw)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: "package.json root must be a JSON object"
    });
  }
  let workspaces = [];
  if (Array.isArray(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces);
  } else if (isRecord4(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces.packages);
  }
  let repositoryUrl;
  if (Predicate4.isString(raw.repository)) {
    repositoryUrl = raw.repository;
  } else if (isRecord4(raw.repository) && Predicate4.isString(raw.repository.url)) {
    repositoryUrl = raw.repository.url;
  }
  const info = {
    filePath,
    name: Predicate4.isString(raw.name) ? raw.name : path4.basename(path4.dirname(filePath)),
    packageManager: Predicate4.isString(raw.packageManager) ? raw.packageManager : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces
  };
  return info;
});
var collectWorkspacePackageJsons = Effect5.fn("collectWorkspacePackageJsons")(function* (repoDir, workspaces) {
  const fsSvc = yield* DoctorFileSystem;
  const results = [];
  for (const pattern of workspaces) {
    if (pattern.endsWith("/*")) {
      const parentDir = path4.join(repoDir, pattern.slice(0, -2));
      const emptyEntries = [];
      const entries = yield* fsSvc.listDir(parentDir).pipe(Effect5.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        const pkgPath = path4.join(parentDir, entry, "package.json");
        if (yield* fsSvc.exists(pkgPath)) {
          const parsed = yield* readPackageJson(pkgPath).pipe(Effect5.orElseSucceed(() => {
            return;
          }));
          if (parsed !== undefined) {
            results.push(parsed);
          }
        }
      }
    } else if (!pattern.includes("*")) {
      const pkgPath = path4.join(repoDir, pattern, "package.json");
      if (yield* fsSvc.exists(pkgPath)) {
        const parsed = yield* readPackageJson(pkgPath).pipe(Effect5.orElseSucceed(() => {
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
var resolveTsconfigExtendsPath = Effect5.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect5.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [basePath, `${basePath}.json`, path4.join(basePath, "tsconfig.json")];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  if (specifier.startsWith(".") || path4.isAbsolute(specifier)) {
    return yield* tryCandidates(path4.resolve(fromDir, specifier));
  }
  let searchDir = fromDir;
  for (let depth = 0;depth < 8; depth += 1) {
    const direct = path4.join(searchDir, "node_modules", specifier);
    const resolvedDirect = yield* tryCandidates(direct);
    if (resolvedDirect !== undefined) {
      return resolvedDirect;
    }
    const parts = specifier.split("/");
    const pkgName = specifier.startsWith("@") && parts.length >= 2 ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : parts[0] ?? "";
    const subpath = specifier.startsWith("@") ? `./${parts.slice(2).join("/")}` : `./${parts.slice(1).join("/")}`;
    const pkgJsonPath = path4.join(searchDir, "node_modules", pkgName, "package.json");
    if (pkgName.length > 0 && (yield* fsSvc.exists(pkgJsonPath))) {
      const pkgRaw = yield* readJsoncFile(pkgJsonPath).pipe(Effect5.orElseSucceed(() => {
        return;
      }));
      if (isRecord4(pkgRaw) && isRecord4(pkgRaw.exports)) {
        const mapped = pkgRaw.exports[subpath];
        if (Predicate4.isString(mapped)) {
          const resolvedExport = yield* tryCandidates(path4.resolve(path4.dirname(pkgJsonPath), mapped));
          if (resolvedExport !== undefined) {
            return resolvedExport;
          }
        }
      }
    }
    const parent = path4.dirname(searchDir);
    if (parent === searchDir)
      break;
    searchDir = parent;
  }
  return;
});
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect5.gen(function* () {
  const normalizedPath = path4.resolve(tsconfigPath);
  if (visited.has(normalizedPath)) {
    return { compilerOptions: {}, unresolvedExtends: [] };
  }
  const nextVisited = new Set(visited);
  nextVisited.add(normalizedPath);
  const raw = yield* readJsoncFile(normalizedPath);
  if (!isRecord4(raw)) {
    return yield* new DoctorFsError({
      path: normalizedPath,
      message: "tsconfig.json root must be a JSON object"
    });
  }
  const mergedOptions = {};
  const unresolvedExtends = [];
  const extList = Predicate4.isString(raw.extends) ? [raw.extends] : getStringArray(raw.extends);
  for (const ext of extList) {
    const resolvedExt = yield* resolveTsconfigExtendsPath(path4.dirname(normalizedPath), ext);
    if (resolvedExt === undefined) {
      unresolvedExtends.push(ext);
      continue;
    }
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect5.orElseSucceed(() => ({
      compilerOptions: {},
      unresolvedExtends: [ext]
    })));
    Object.assign(mergedOptions, parentConfig.compilerOptions);
    for (const missing of parentConfig.unresolvedExtends) {
      unresolvedExtends.push(missing);
    }
  }
  if (isRecord4(raw.compilerOptions)) {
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
    if (isRecord4(entry) && entry.name === "@effect/language-service") {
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
var findSupportedTsgolintVersions = Effect5.fn("findSupportedTsgolintVersions")(function* (repoDir, declaredTsgoVersion) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0;depth < 6; depth += 1) {
    const pkgPath = path4.join(searchDir, "node_modules", "@effect", "tsgo", "package.json");
    const bundlePath = path4.join(searchDir, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
    if ((yield* fsSvc.exists(pkgPath)) && (yield* fsSvc.exists(bundlePath))) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(Effect5.orElseSucceed(() => {
        return;
      }));
      if (isRecord4(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const bundleText = yield* fsSvc.readText(bundlePath).pipe(Effect5.orElseSucceed(() => ""));
        const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    const parent = path4.dirname(searchDir);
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
var findSourceFilesForViteBoundary = Effect5.fn("findSourceFilesForViteBoundary")(function* (pkgDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect5.gen(function* () {
    if (depth > 6)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect5.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith("dist-") || entry === "out" || entry === "build" || entry === "tests" || entry === "test" || entry === "__tests__" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path4.join(currentDir, entry);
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
    yield* walk(path4.join(pkgDir, sourceRoot), 0);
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
var findDockerfiles = Effect5.fn("findDockerfiles")(function* (rootDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect5.gen(function* () {
    if (depth > 3)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect5.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry === "out" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path4.join(currentDir, entry);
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
var findUntypedJsTests = Effect5.fn("findUntypedJsTests")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect5.gen(function* () {
    if (depth > 4)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect5.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry.startsWith("."))
        continue;
      const fullPath = path4.join(currentDir, entry);
      if (UNTYPED_JS_TEST_RE.test(entry)) {
        found.push(path4.relative(repoDir, fullPath));
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const testRoot of ["tests", "test"]) {
    yield* walk(path4.join(repoDir, testRoot), 0);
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
var readGitOriginUrl = Effect5.fn("readGitOriginUrl")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const candidates = [
    path4.join(repoDir, ".git", "config"),
    path4.join(path4.dirname(repoDir), ".git", "config")
  ];
  for (const candidate of candidates) {
    if (yield* fsSvc.exists(candidate)) {
      const text = yield* fsSvc.readText(candidate).pipe(Effect5.orElseSucceed(() => ""));
      const match = GIT_ORIGIN_URL_RE.exec(text);
      if (match !== null && match[1] !== undefined) {
        return match[1];
      }
    }
  }
  return;
});
var inspectRepository = Effect5.fn("inspectRepository")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const pkgPath = path4.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding("package-json-missing", "error", `No package.json found in ${repoDir}`, "package.json");
    return {
      path: repoDir,
      name: path4.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkgResult = yield* readPackageJson(pkgPath).pipe(Effect5.map((value) => Result5.succeed(value)), Effect5.catchTag("DoctorFsError", (error) => Effect5.succeed(Result5.fail(error.message))));
  if (Result5.isFailure(rootPkgResult)) {
    pushFinding("package-json-invalid", "error", rootPkgResult.failure, "package.json");
    return {
      path: repoDir,
      name: path4.basename(repoDir),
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
    const relFile = path4.relative(repoDir, pkg.filePath) || "package.json";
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
  const isBunProject = rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") || (yield* fsSvc.exists(path4.join(repoDir, "bun.lock")));
  if (isBunProject) {
    const bunfigPath = path4.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding("bunfig-missing", "error", "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.", "bunfig.toml");
    } else {
      const bunfigText = yield* fsSvc.readText(bunfigPath).pipe(Effect5.orElseSucceed(() => ""));
      const parsedToml = parseSimpleToml(bunfigText);
      const runSection = parsedToml.run;
      const installSection = parsedToml.install;
      const fmtSection = parsedToml.fmt;
      if (runSection?.bun !== true) {
        pushFinding("bunfig-run-bun", "error", "bunfig.toml must set `bun = true` under `[run]`.", "bunfig.toml");
      }
      const releaseAge = installSection?.minimumReleaseAge;
      if (!Predicate4.isNumber(releaseAge) || releaseAge < 86400) {
        pushFinding("bunfig-minimum-release-age", "error", "bunfig.toml must set `minimumReleaseAge = 86400` (or higher) under `[install]`.", "bunfig.toml");
      }
      if (fmtSection?.printWidth !== 80) {
        pushFinding("bunfig-fmt-print-width", "error", "bunfig.toml must set `printWidth = 80` under `[fmt]` for consistent `bun fmt` output.", "bunfig.toml");
      }
    }
  }
  const pkgImportScans = new Map;
  for (const pkg of allPkgs) {
    const pkgDir = path4.dirname(pkg.filePath);
    let viteConfigPath;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path4.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers = viteConfigPath !== undefined ? extractImportedSpecifiers(yield* fsSvc.readText(viteConfigPath).pipe(Effect5.orElseSucceed(() => ""))) : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc.readText(fullPath).pipe(Effect5.orElseSucceed(() => ""));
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
  const tsconfigPath = path4.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* resolveTsconfig(tsconfigPath).pipe(Effect5.map((value) => Result5.succeed(value)), Effect5.catchTag("DoctorFsError", (error) => Effect5.succeed(Result5.fail(error.message))));
    if (Result5.isFailure(resolvedResult)) {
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
  const oxlintPath = path4.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* readJsoncFile(oxlintPath).pipe(Effect5.map((value) => Result5.succeed(value)), Effect5.catchTag("DoctorFsError", (error) => Effect5.succeed(Result5.fail(error.message))));
    if (Result5.isFailure(oxlintResult)) {
      pushFinding("oxlint-config-invalid", "error", oxlintResult.failure, ".oxlintrc.json");
    } else if (isRecord4(oxlintResult.success)) {
      const cfg = oxlintResult.success;
      if (isRecord4(cfg.rules)) {
        if (isRuleDisabled(cfg.rules["effecttsgo/experimental-api-usage"])) {
          pushFinding("oxlint-disabled-experimental-api", "error", "Do not disable `effecttsgo/experimental-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedExperimentalApis` in tsconfig.json.", ".oxlintrc.json");
        }
        if (isRuleDisabled(cfg.rules["effecttsgo/unstable-api-usage"])) {
          pushFinding("oxlint-disabled-unstable-api", "error", "Do not disable `effecttsgo/unstable-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedUnstableApis` in tsconfig.json.", ".oxlintrc.json");
        }
      }
      if (Array.isArray(cfg.overrides)) {
        for (const override of cfg.overrides) {
          if (!isRecord4(override))
            continue;
          const files = getStringArray(override.files);
          const disallowed = files.filter((glob) => !isJsBoundaryGlob(glob));
          if (disallowed.length > 0) {
            const overrideRules = isRecord4(override.rules) ? Object.values(override.rules) : [];
            const disablesAnyRule = overrideRules.length === 0 || overrideRules.some((value) => isRuleDisabled(value));
            if (disablesAnyRule) {
              pushFinding("oxlint-grandfathering-override", "error", `Per-file or TypeScript grandfathering override detected in .oxlintrc.json (${disallowed.join(", ")}). Only narrow JS/MJS language-boundary overrides or tightening-only overrides are allowed.`, ".oxlintrc.json");
            }
          }
        }
      }
      if (allDepsFlat["effect-config"] !== undefined) {
        const extendsList = Predicate4.isString(cfg.extends) ? [cfg.extends] : getStringArray(cfg.extends);
        if (!extendsList.some((entry) => entry.includes("effect-config/oxlint/"))) {
          pushFinding("oxlint-extends-effect-config", "warn", 'effect-config is installed, but .oxlintrc.json does not extend `"./node_modules/effect-config/oxlint/base.json"`.', ".oxlintrc.json");
        }
      }
    }
  } else if (tsgoVersion !== undefined || oxlintVersion !== undefined) {
    pushFinding("oxlint-config-missing", "warn", "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.", ".oxlintrc.json");
  }
  if (rootPkg.name !== "effect-config" && (yield* fsSvc.exists(path4.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts")))) {
    pushFinding("oxlint-copied-anti-slop", "error", "Local vendored `tools/oxlint/anti-slop/` detected. Delete the local copy and extend `effect-config/oxlint/base.json` instead.", "tools/oxlint/anti-slop/index.ts");
  }
  const scripts = rootPkg.scripts;
  const typecheckScript = scripts.typecheck ?? scripts["check:tsgo"] ?? scripts.check;
  const lintScript = scripts.lint ?? scripts["lint:ts"];
  const checkScript = scripts.check ?? scripts.verify;
  if (typecheckScript === undefined) {
    pushFinding("scripts-missing-typecheck", "warn", 'package.json is missing a `typecheck` script (recommended: `"effect-tsgo tsc --noEmit"`).', "package.json");
  } else if (tsgoVersion !== undefined && !Object.values(scripts).some((script) => script.includes("effect-tsgo tsc"))) {
    pushFinding("scripts-no-effect-tsgo-tsc", "warn", "@effect/tsgo is installed, but no package.json script runs `effect-tsgo tsc`.", "package.json");
  }
  if (lintScript === undefined) {
    pushFinding("scripts-missing-lint", "warn", 'package.json is missing a `lint` script (recommended: `"effect-tsgo oxlint --type-aware"`).', "package.json");
  } else if (tsgoVersion !== undefined && oxlintVersion !== undefined && !lintScript.includes("effect-tsgo oxlint")) {
    pushFinding("scripts-no-effect-tsgo-oxlint", "warn", "Both @effect/tsgo and oxlint are installed, but the lint script does not run `effect-tsgo oxlint`.", "package.json");
  }
  if (checkScript === undefined) {
    pushFinding("scripts-missing-check", "warn", "package.json is missing a combined `check` (or `verify`) script.", "package.json");
  }
  if (tsgoVersion !== undefined) {
    const prepareScript = scripts.prepare;
    if (prepareScript === undefined) {
      pushFinding("scripts-missing-prepare-tsgo-patch", "warn", "package.json is missing a `prepare` script running `effect-tsgo patch --typescript --oxlint` for TypeScript 7 editor support.", "package.json");
    } else if (!prepareScript.includes("effect-tsgo patch")) {
      pushFinding("scripts-prepare-no-tsgo-patch", "warn", 'package.json `prepare` script does not run `effect-tsgo patch` (recommended: `"effect-tsgo patch --typescript --oxlint"`).', "package.json");
    }
  }
  const usesPrettier = allDepsFlat.prettier !== undefined || Object.values(scripts).some((script) => /\bprettier\b/u.test(script));
  if (usesPrettier) {
    pushFinding("formatter-prettier-legacy", "warn", 'Repository still references `prettier`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`).', "package.json");
  }
  const hasOxfmtConfig = yield* fsSvc.exists(path4.join(repoDir, ".oxfmtrc.json"));
  const usesOxfmt = allDepsFlat.oxfmt !== undefined || Object.values(scripts).some((script) => /\boxfmt\b/u.test(script)) || hasOxfmtConfig;
  if (usesOxfmt) {
    pushFinding("formatter-oxfmt-legacy", "warn", 'Repository still references `oxfmt`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`) and remove `oxfmt` and `.oxfmtrc.json`.', hasOxfmtConfig ? ".oxfmtrc.json" : "package.json");
  }
  const formatCheckScript = scripts["format:check"];
  if (formatCheckScript === undefined) {
    pushFinding("scripts-missing-format-check", "warn", 'package.json is missing a `format:check` script (recommended: `"bun fmt --check"`).', "package.json");
  }
  const hasAlchemy = allDepsFlat.alchemy !== undefined || Object.keys(allDepsFlat).some((dep) => dep.startsWith("@alchemy.run/"));
  const parentDir = path4.dirname(repoDir);
  const parentHasGit = parentDir !== repoDir && (yield* fsSvc.exists(path4.join(parentDir, ".git")));
  if (tsgoVersion !== undefined) {
    const repoVscodePath = path4.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path4.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath)) ? repoVscodePath : parentHasGit && (yield* fsSvc.exists(parentVscodePath)) ? parentVscodePath : undefined;
    if (vscodeSettingsPath === undefined) {
      pushFinding("vscode-ts7-settings-missing", "warn", 'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.', ".vscode/settings.json");
    } else {
      const vscodeResult = yield* readJsoncFile(vscodeSettingsPath).pipe(Effect5.map((value) => Result5.succeed(value)), Effect5.catchTag("DoctorFsError", (error) => Effect5.succeed(Result5.fail(error.message))));
      if (Result5.isFailure(vscodeResult) || !isRecord4(vscodeResult.success)) {
        pushFinding("vscode-ts7-settings-invalid", "warn", Result5.isFailure(vscodeResult) ? vscodeResult.failure : ".vscode/settings.json root must be a JSON object.", ".vscode/settings.json");
      } else {
        const settings = vscodeResult.success;
        const missingKeys = [];
        if (settings["js/ts.experimental.useTsgo"] !== true) {
          missingKeys.push('"js/ts.experimental.useTsgo": true');
        }
        const tsdkPath = settings["js/ts.tsdk.path"];
        if (!Predicate4.isString(tsdkPath) || !tsdkPath.includes("typescript/bin")) {
          missingKeys.push('"js/ts.tsdk.path": "./node_modules/typescript/bin"');
        }
        if (missingKeys.length > 0) {
          pushFinding("vscode-ts7-settings-incomplete", "warn", `.vscode/settings.json is missing TypeScript 7 editor setting(s): ${missingKeys.join(", ")}.`, ".vscode/settings.json");
        }
      }
    }
  }
  const hasEnvExample = (yield* fsSvc.exists(path4.join(repoDir, ".env.example"))) || parentHasGit && (yield* fsSvc.exists(path4.join(parentDir, ".env.example")));
  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path4.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path4.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc.readText(candidate).pipe(Effect5.orElseSucceed(() => ""));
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
    const agentsPath = path4.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path4.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(agentsPath).pipe(Effect5.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(parentAgentsPath).pipe(Effect5.orElseSucceed(() => ""));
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
  const workflowsRoot = (yield* fsSvc.exists(path4.join(repoDir, ".github", "workflows"))) ? path4.join(repoDir, ".github", "workflows") : parentHasGit ? path4.join(parentDir, ".github", "workflows") : path4.join(repoDir, ".github", "workflows");
  const emptyWfEntries = [];
  const workflowFiles = (yield* fsSvc.listDir(workflowsRoot).pipe(Effect5.orElseSucceed(() => emptyWfEntries))).filter((name) => /\.(?:ya?ml)$/u.test(name));
  const workflowJobNames = [];
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc.readText(path4.join(workflowsRoot, wfName)).pipe(Effect5.orElseSucceed(() => ""));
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
    if (tsgoVersion !== undefined && !usesReusableVerify && !expandedCiText.includes("effect-tsgo tsc")) {
      pushFinding("ci-missing-effect-tsgo-tsc", "error", "@effect/tsgo is installed, but no CI workflow runs `effect-tsgo tsc`.", ".github/workflows");
    }
    if (oxlintVersion !== undefined && !usesReusableVerify && !expandedCiText.includes("effect-tsgo oxlint")) {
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
  } else if ((yield* fsSvc.exists(path4.join(repoDir, ".git"))) || parentHasGit) {
    pushFinding("ci-workflow-missing", "warn", "Git repository has no `.github/workflows/*.yml` CI workflows.", ".github/workflows");
  }
  if (scripts.prepare !== undefined && scripts.prepare.trim().length > 0) {
    const scanRoot = parentHasGit ? parentDir : repoDir;
    const dockerfiles = yield* findDockerfiles(scanRoot);
    for (const dockerfilePath of dockerfiles) {
      const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect5.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(dfText)) {
        const relFile = path4.relative(repoDir, dockerfilePath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
    for (const wfName of workflowFiles) {
      const wfPath = path4.join(workflowsRoot, wfName);
      const wfText = yield* fsSvc.readText(wfPath).pipe(Effect5.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(wfText)) {
        const relFile = path4.relative(repoDir, wfPath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
  }
  const hasViteWebAppInDir = Effect5.fn("hasViteWebAppInDir")(function* (pkg) {
    const pkgDir = path4.dirname(pkg.filePath);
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
      if (yield* fsSvc.exists(path4.join(pkgDir, htmlRel))) {
        return true;
      }
    }
    if (scan.viteConfigSpecifiers.some((spec) => isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec)) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
      return true;
    }
    return false;
  });
  for (const pkg of allPkgs) {
    const relPkgFile = path4.relative(repoDir, pkg.filePath) || "package.json";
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
      const baseName = path4.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path4.relative(repoDir, file.fullPath);
        pushFinding("vite-import-outside-entry", "error", `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`, relFile);
      }
    }
  }
  if (options?.github === true) {
    const githubSvcOption = yield* Effect5.serviceOption(DoctorGitHub);
    if (Option.isSome(githubSvcOption)) {
      const rawRepoUrl = rootPkg.repositoryUrl ?? (yield* readGitOriginUrl(repoDir));
      const repoRef = rawRepoUrl !== undefined ? parseGitHubRepositoryUrl(rawRepoUrl) : undefined;
      if (repoRef === undefined) {
        pushFinding("github-repository-url-missing", "warn", "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.", "package.json");
      } else {
        const ghResult = yield* githubSvcOption.value.inspectDefaultBranchProtection(repoRef).pipe(Effect5.map((state) => Result5.succeed(state)), Effect5.catchTag("DoctorGitHubError", (err) => Effect5.succeed(Result5.fail(err.message))));
        if (Result5.isFailure(ghResult)) {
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
var inspectRepositories = Effect5.fn("inspectRepositories")(function* (dirs, options) {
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

// src/github.ts
import { spawn as spawn2 } from "node:child_process";
import { Context as Context3, Effect as Effect6, Layer as Layer3, Predicate as Predicate5, Result as Result6, Schema as Schema5 } from "effect";
class DoctorGitHubError2 extends Schema5.TaggedError()("DoctorGitHubError", {
  repo: Schema5.String,
  message: Schema5.String
}) {
}

class DoctorGitHub2 extends Context3.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer3.succeed(DoctorGitHub2, DoctorGitHub2.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh2(target)
  }));
}
function isRecord5(value) {
  return Predicate5.isObject(value) && !Array.isArray(value);
}
var runGhApi2 = Effect6.fn("runGhApi")(function* (host, endpoint) {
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
    catch: (error) => new DoctorGitHubError2({
      repo: endpoint,
      message: error instanceof Error ? error.message : String(error)
    })
  });
});
function parseJsonObject2(text) {
  const parsed = parseJsonc(text);
  if (Result6.isFailure(parsed) || !isRecord5(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray2(text) {
  const parsed = parseJsonc(text);
  if (Result6.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh2 = Effect6.fn("inspectGitHubViaGh")(function* (target) {
  const repoSlug = `${target.owner}/${target.repo}`;
  const repoRes = yield* runGhApi2(target.host, `repos/${repoSlug}`);
  if (repoRes.exitCode !== 0) {
    return yield* new DoctorGitHubError2({
      repo: repoSlug,
      message: repoRes.stderr.trim() || `gh api exited ${String(repoRes.exitCode)}`
    });
  }
  const repoObj = parseJsonObject2(repoRes.stdout);
  const defaultBranch = repoObj !== undefined && Predicate5.isString(repoObj.default_branch) ? repoObj.default_branch : "main";
  let hasProtectionOrRuleset = false;
  let requiresPullRequest = false;
  const requiredChecks = new Set;
  let note;
  const protRes = yield* runGhApi2(target.host, `repos/${repoSlug}/branches/${defaultBranch}/protection`);
  if (protRes.exitCode === 0) {
    const protObj = parseJsonObject2(protRes.stdout);
    if (protObj !== undefined) {
      hasProtectionOrRuleset = true;
      if (isRecord5(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord5(protObj.required_status_checks)) {
        const contexts = protObj.required_status_checks.contexts;
        if (Array.isArray(contexts)) {
          for (const ctx of contexts) {
            if (Predicate5.isString(ctx))
              requiredChecks.add(ctx);
          }
        }
        const checks = protObj.required_status_checks.checks;
        if (Array.isArray(checks)) {
          for (const entry of checks) {
            if (isRecord5(entry) && Predicate5.isString(entry.context)) {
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
      if (!isRecord5(summary))
        continue;
      if (summary.enforcement !== "active")
        continue;
      if (summary.target !== "branch")
        continue;
      const id = summary.id;
      if (!Predicate5.isNumber(id))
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
        if (!isRecord5(rule))
          continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (rule.type === "required_status_checks" && isRecord5(rule.parameters)) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord5(entry) && Predicate5.isString(entry.context)) {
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
  "  effect-doctor [options] [dir...]",
  "  effect-doctor docs [options] [dir...]",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, and verify-* feature maps (works on any repo)",
  "",
  "Options:",
  "  --docs                   Also run Markdown doc checks alongside TypeScript/Effect checks",
  "  --json                   Output machine-readable JSON",
  "  --strict                 Exit with code 1 when warnings are present",
  "  --github                 Audit GitHub branch rulesets and required status checks via gh CLI",
  "  --max-agents-bytes <N>   Override AGENTS.md byte budget (default: 6144)",
  "  --allow-public-guides    Allow docs/guide/ for public Di\xE1taxis documentation",
  "  -h, --help               Show this help message"
].join(`
`);
var runCli = Effect7.fn("effect-doctor")(function* (args) {
  if (args.help) {
    yield* Console.log(USAGE);
    return 0;
  }
  if (args.error !== undefined) {
    yield* Console.error(`Error: ${args.error}

${USAGE}`);
    return 2;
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
    yield* Console.log(JSON.stringify(report, null, 2));
  } else {
    yield* Console.log(formatReport(report));
  }
  return report.exitCode;
});
var parsed = parseCliArgs(process.argv.slice(2));
var runtimeLayer = Layer4.merge(DoctorFileSystem.live, DoctorGitHub2.live);
var exitCode = await Effect7.runPromise(runCli(parsed).pipe(Effect7.provide(runtimeLayer)));
process.exitCode = exitCode;
