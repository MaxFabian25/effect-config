import * as path from "node:path";
import { Effect, Predicate, Result, Schema } from "effect";
import { DoctorFileSystem } from "./fs.ts";
import type { DoctorReport, Finding, RepoSummary, Severity } from "./fs.ts";
import { parseJsonc } from "./jsonc.ts";
import { findRepeatedSentences } from "./repeated-sentences.ts";

export const DEFAULT_MAX_AGENTS_BYTES = 6_144;
export const DEFAULT_MAX_SKILL_BYTES = 15_000;
export const DOCS_CONFIG_FILENAME = ".effect-docs.json";

const PositiveInt = Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0)));

export const DocsConfigSchema = Schema.Struct({
  maxAgentsBytes: Schema.optional(PositiveInt),
  maxSkillBytes: Schema.optional(PositiveInt),
  allowPublicGuides: Schema.optional(Schema.Boolean),
  allowedDocsSubdirs: Schema.optional(Schema.Array(Schema.String)),
  ignorePaths: Schema.optional(Schema.Array(Schema.String)),
  requireReferenceMetadata: Schema.optional(Schema.Boolean),
  allowedCopyPaths: Schema.optional(Schema.Array(Schema.String)),
  temporaryPaths: Schema.optional(Schema.Array(Schema.String)),
});

export type DocsConfig = typeof DocsConfigSchema.Type;

export interface DocsInspectOptions {
  readonly strict?: boolean | undefined;
  readonly maxAgentsBytes?: number | undefined;
  readonly allowPublicGuides?: boolean | undefined;
}

const ALWAYS_IGNORED_DIRS = new Set<string>([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
]);

const BUILD_IGNORED_DIRS = new Set<string>([
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".astro",
  ".turbo",
  "coverage",
]);

const WIP_FILENAME_RE = /(?:^|\/)(?:.*-(?:research|plan|transition)\.md)$/iu;
const WIP_SUBDIRS = new Set<string>(["research", "setup-evidence", "reviews"]);

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;
/** A target can hold pairs of brackets, such as `app/(auth)/page.tsx`. */
const MARKDOWN_LINK_RE =
  /!?\[(?:[^[\]]|\[[^\]]*\])*\]\((\s*(?:<[^>\n]*>|(?:\([^()\s]*\)|[^()\s])*)[^)]*)\)/gu;
/** Only a title can follow the target. Otherwise the line is text that starts with a label. */
const MARKDOWN_REF_DEF_RE =
  /^ {0,3}\[(?!\^)[^\]\n]+\]:[ \t]*(?:\r?\n[ \t]*)?(<[^>\n]*>|\S+)(?=[ \t]*$|[ \t]+["'(].*["')][ \t]*$)/gmu;
const CODE_OR_COMMENT_RE = /`[^`\n]+`|<!--[\s\S]*?-->/gu;
const SCRIPT_REF_RE =
  /`(bun|npm|pnpm|yarn)\s+run\s+([A-Za-z0-9:._/-]+)(?:\s[^`]*)?`/gu;

const CODE_MARK_RE = /`([^`\n]+)`/gu;
const HOME_OR_ROOT_RE = /^(?:~|\$HOME|\$\{HOME\})?\//u;
const PLACEHOLDER_RE = /[<>{}[\]*?$…]|\.{3}|YYYY|^[A-Z_-]+$/u;

export interface ScriptReference {
  readonly runner: "bun" | "npm" | "pnpm" | "yarn";
  readonly name: string;
}

function toPosix(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

export function stripCodeFences(markdown: string): string {
  const lines = markdown.split(/\r?\n/u);
  const kept: Array<string> = [];
  let fenceChar: string | undefined;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trimStart();
    if (fenceChar === undefined) {
      // With another backtick after it, the mark opens inline code.
      const open = /^(`{3,}(?!.*`)|~{3,})/u.exec(trimmed);
      if (open !== null && open[1] !== undefined) {
        fenceChar = open[1][0];
        fenceLen = open[1].length;
        kept.push("");
        continue;
      }
      kept.push(line);
    } else {
      const closeRe = new RegExp(
        `^${fenceChar}{${String(fenceLen)},}\\s*$`,
        "u",
      );
      if (closeRe.test(trimmed)) {
        fenceChar = undefined;
        fenceLen = 0;
      }
      kept.push("");
    }
  }

  return kept.join("\n");
}

function stripInlineCode(markdown: string): string {
  return markdown.replace(/`[^`\n]+`/gu, "");
}

function cleanLinkTarget(raw: string): string {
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

export function extractMarkdownLinks(markdown: string): ReadonlyArray<string> {
  // The pattern matches inline code too, because that can show the marks of a comment.
  const withoutComments = stripCodeFences(markdown).replace(
    CODE_OR_COMMENT_RE,
    (match) => (match.startsWith("`") ? match : ""),
  );
  const body = stripInlineCode(withoutComments);
  const targets: Array<string> = [];
  const pushTarget = (raw: string | undefined) => {
    if (raw === undefined) return;
    const cleaned = cleanLinkTarget(raw);
    if (cleaned.length === 0) return;
    if (cleaned.startsWith("#")) return;
    if (URI_SCHEME_RE.test(cleaned)) return;
    if (cleaned.startsWith("//")) return;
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

/** Paths inside code marks, also those that a command such as `cat a/b.md` names. */
function extractCodePaths(markdown: string): ReadonlyArray<string> {
  const paths: Array<string> = [];
  for (const match of markdown.matchAll(CODE_MARK_RE)) {
    for (const word of (match[1] ?? "").split(/[\s"'`=,;()|]+/u)) {
      const cleaned = word.replace(/[.:]+$/u, "");
      if (cleaned.includes("/")) paths.push(cleaned);
    }
  }
  return paths;
}

/**
 * Whether a path names one entry below a temporary folder, such as
 * `tasks/a-task/notes.md`. The folder itself and a placeholder such as
 * `tasks/<name>/` only say where such entries go. A path from the home folder or
 * the root can lead into another checkout, so it may hold the folder at any depth.
 */
function isBelowTemporaryFolder(target: string, folder: string): boolean {
  const segments = target.split("/").filter((s) => s !== "" && s !== ".");
  const wanted = folder.split("/").filter((s) => s !== "" && s !== ".");
  if (wanted.length === 0) return false;
  const lastStart = HOME_OR_ROOT_RE.test(target) ? segments.length : 0;
  for (let start = 0; start <= lastStart; start += 1) {
    const entry = segments[start + wanted.length];
    if (
      entry !== undefined &&
      !PLACEHOLDER_RE.test(entry) &&
      wanted.every((name, i) => segments[start + i] === name)
    ) {
      return true;
    }
  }
  return false;
}

export function extractBacktickScripts(
  markdown: string,
): ReadonlyArray<ScriptReference> {
  const body = stripCodeFences(markdown);
  const scripts: Array<ScriptReference> = [];
  for (const match of body.matchAll(SCRIPT_REF_RE)) {
    const runner = match[1];
    const name = match[2];
    if (
      (runner !== "bun" &&
        runner !== "npm" &&
        runner !== "pnpm" &&
        runner !== "yarn") ||
      name === undefined
    ) {
      continue;
    }
    if (name.startsWith("-")) continue;
    if (/[<>$*{}]/u.test(name)) continue;
    scripts.push({ runner, name });
  }
  return scripts;
}

export function parseYamlFrontmatter(
  markdown: string,
): Readonly<Record<string, string>> | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(markdown);
  if (match === null || match[1] === undefined) return undefined;
  const result: Record<string, string> = {};
  for (const line of match[1].split(/\r?\n/u)) {
    const kv = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line.trim());
    if (kv === null || kv[1] === undefined || kv[2] === undefined) continue;
    const value = kv[2].trim().replace(/^["']|["']$/gu, "");
    if (value.length > 0) {
      result[kv[1].toLowerCase()] = value;
    }
  }
  return result;
}

function hasReferenceProvenance(markdown: string): boolean {
  const fm = parseYamlFrontmatter(markdown);
  if (fm === undefined) return false;
  const hasSource =
    (fm["source"] !== undefined && fm["source"].length > 0) ||
    (fm["source_url"] !== undefined && fm["source_url"].length > 0);
  const hasDate =
    (fm["captured_at"] !== undefined && fm["captured_at"].length > 0) ||
    (fm["captured"] !== undefined && fm["captured"].length > 0);
  return hasSource && hasDate;
}

function isIgnoredRelPath(
  relPosix: string,
  ignorePrefixes: ReadonlyArray<string>,
): boolean {
  for (const raw of ignorePrefixes) {
    const normalized = raw.replace(/^\.\/+/u, "").replace(/\/+$/u, "");
    if (normalized.length === 0) continue;
    if (relPosix === normalized || relPosix.startsWith(`${normalized}/`)) {
      return true;
    }
  }
  return false;
}

interface WalkResult {
  readonly files: ReadonlyArray<string>;
  readonly dirs: ReadonlySet<string>;
}

/** The files that Git does not ignore and their folders, or undefined outside Git. */
const loadGitPaths = Effect.fn("loadGitPaths")(function* (repoDir: string) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined) return undefined;
  const paths = new Set<string>();
  for (const file of gitFiles) {
    // macOS can store a letter such as å in two parts, which Git lists as one.
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path.posix.dirname(current);
    }
  }
  return paths;
});

const walkRepo = Effect.fn("walkRepo")(function* (
  repoDir: string,
  ignorePrefixes: ReadonlyArray<string>,
) {
  const fsSvc = yield* DoctorFileSystem;
  const files: Array<string> = [];
  const dirs = new Set<string>([""]);
  const stack: Array<string> = [""];
  const gitPaths = yield* loadGitPaths(repoDir);

  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined) break;
    const absDir = relDir.length === 0 ? repoDir : path.join(repoDir, relDir);
    const entriesResult = yield* Effect.result(fsSvc.readDirEntries(absDir));
    if (Result.isFailure(entriesResult)) continue;
    // A nested `.git` marks another checkout, such as a worktree or a submodule.
    if (
      relDir.length > 0 &&
      entriesResult.success.some((entry) => entry.name === ".git")
    ) {
      continue;
    }

    const insideDocsOrAgents =
      relDir === "docs" ||
      relDir.startsWith("docs/") ||
      relDir === ".agents" ||
      relDir.startsWith(".agents/");

    for (const entry of entriesResult.success) {
      if (entry.isSymbolicLink) continue;
      if (entry.isDirectory) {
        if (ALWAYS_IGNORED_DIRS.has(entry.name)) continue;
        if (!insideDocsOrAgents && BUILD_IGNORED_DIRS.has(entry.name)) continue;
      }
      const relPath =
        relDir.length === 0 ? entry.name : `${relDir}/${entry.name}`;
      if (gitPaths !== undefined && !gitPaths.has(relPath.normalize("NFC"))) {
        continue;
      }
      if (isIgnoredRelPath(relPath, ignorePrefixes)) continue;

      if (entry.isDirectory) {
        dirs.add(relPath);
        stack.push(relPath);
      } else {
        files.push(relPath);
      }
    }
  }

  files.sort();
  return { files, dirs } satisfies WalkResult;
});

function resolveLinkRelPath(
  repoDir: string,
  fromFileRel: string,
  rawTarget: string,
): { readonly insideRepo: boolean; readonly relPosix: string } {
  const withoutHash = rawTarget.split("#")[0] ?? "";
  const withoutQuery = withoutHash.split("?")[0] ?? "";
  const decoded = decodeURIComponentSafe(withoutQuery);
  const absTarget = decoded.startsWith("/")
    ? path.resolve(repoDir, decoded.slice(1))
    : path.resolve(repoDir, path.dirname(fromFileRel), decoded);
  const rel = path.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { insideRepo: false, relPosix: toPosix(rel) };
  }
  return { insideRepo: true, relPosix: toPosix(rel).replace(/\/+$/u, "") };
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

const decodeJsonUnknown = Schema.decodeUnknownResult(
  Schema.fromJsonString(Schema.Unknown),
  { onExcessProperty: "error" },
);

function parseJsonSafe(
  text: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly message: string } {
  const parsed = decodeJsonUnknown(text);
  return Result.isSuccess(parsed)
    ? { ok: true, value: parsed.success }
    : { ok: false, message: parsed.failure.message };
}

const loadPackageScripts = Effect.fn("loadPackageScripts")(function* (
  pkgJsonPath: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect.result(fsSvc.readText(pkgJsonPath));
  if (Result.isFailure(textResult)) return undefined;
  const parsed = parseJsonc(textResult.success);
  if (Result.isFailure(parsed)) return undefined;
  if (!isRecord(parsed.success) || !isRecord(parsed.success["scripts"])) {
    return new Set<string>();
  }
  return new Set<string>(Object.keys(parsed.success["scripts"]));
});

const loadRepoName = Effect.fn("loadRepoName")(function* (repoDir: string) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path.join(repoDir, "package.json");
  const textResult = yield* Effect.result(fsSvc.readText(pkgPath));
  if (Result.isSuccess(textResult)) {
    const parsed = parseJsonSafe(textResult.success);
    if (
      parsed.ok &&
      isRecord(parsed.value) &&
      Predicate.isString(parsed.value["name"]) &&
      parsed.value["name"].length > 0
    ) {
      return parsed.value["name"];
    }
  }
  return path.basename(repoDir);
});

export const inspectRepoDocs = Effect.fn("inspectRepoDocs")(function* (
  rawDir: string,
  options?: DocsInspectOptions,
) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings: Array<Finding> = [];

  const pushFinding = (
    code: string,
    severity: Severity,
    message: string,
    file?: string,
  ) => {
    findings.push({ code, severity, message, file });
  };

  const rootCheck = yield* Effect.result(fsSvc.readDirEntries(repoDir));
  if (Result.isFailure(rootCheck)) {
    pushFinding(
      "docs-dir-missing",
      "error",
      `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`,
    );
    return findings satisfies ReadonlyArray<Finding>;
  }

  let config: DocsConfig = {};
  const configPath = path.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect.result(fsSvc.readText(configPath));
    if (Result.isFailure(configText)) {
      pushFinding(
        "docs-config-invalid",
        "error",
        `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`,
        DOCS_CONFIG_FILENAME,
      );
    } else {
      const parsed = parseJsonSafe(configText.success);
      if (!parsed.ok) {
        pushFinding(
          "docs-config-invalid",
          "error",
          `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.message}`,
          DOCS_CONFIG_FILENAME,
        );
      } else {
        const decoded = Schema.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error",
        })(parsed.value);
        if (Result.isFailure(decoded)) {
          pushFinding(
            "docs-config-invalid",
            "error",
            `${DOCS_CONFIG_FILENAME} failed schema validation: ${String(decoded.failure)}`,
            DOCS_CONFIG_FILENAME,
          );
        } else {
          config = decoded.success;
        }
      }
    }
  }

  const maxAgentsBytes =
    options?.maxAgentsBytes ??
    config.maxAgentsBytes ??
    DEFAULT_MAX_AGENTS_BYTES;
  const maxSkillBytes = config.maxSkillBytes ?? DEFAULT_MAX_SKILL_BYTES;
  const allowPublicGuides =
    options?.allowPublicGuides === true || config.allowPublicGuides === true;
  const requireReferenceMetadata = config.requireReferenceMetadata !== false;
  const ignorePaths = config.ignorePaths ?? [];

  const allowedSubdirs = new Set<string>(["adr", "reference"]);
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
  const fileSet = new Set<string>(files);

  const agentsFiles = files.filter(
    (rel) => rel === "AGENTS.md" || rel.endsWith("/AGENTS.md"),
  );
  const docsFiles = files.filter(
    (rel) => rel.startsWith("docs/") && rel.toLowerCase().endsWith(".md"),
  );
  const skillMdFiles = files.filter((rel) =>
    /^\.agents\/skills\/[^/]+\/SKILL\.md$/u.test(rel),
  );
  const verifyFeatureFiles = files.filter((rel) =>
    /^\.agents\/skills\/verify-[^/]+\/features\/[^/]+\.md$/u.test(rel),
  );

  const textCache = new Map<string, string>();
  const readCached = Effect.fn("readCached")(function* (rel: string) {
    const existing = textCache.get(rel);
    if (existing !== undefined) return existing;
    const res = yield* Effect.result(fsSvc.readText(path.join(repoDir, rel)));
    if (Result.isFailure(res)) return undefined;
    textCache.set(rel, res.success);
    return res.success;
  });

  // 1. AGENTS.md byte budget and package.json script integrity
  const rootScripts = yield* loadPackageScripts(
    path.join(repoDir, "package.json"),
  );
  const nestedScriptsCache = new Map<string, ReadonlySet<string> | undefined>();

  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding(
        "docs-agents-size",
        "error",
        `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`,
        agentsRel,
      );
    }

    const dirRel = path.dirname(agentsRel);
    let localScripts: ReadonlySet<string> | undefined;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts(
          path.join(repoDir, dirRel, "package.json"),
        );
        nestedScriptsCache.set(dirRel, localScripts);
      }
    }

    const availableScripts = new Set<string>();
    if (rootScripts !== undefined) {
      for (const s of rootScripts) availableScripts.add(s);
    }
    if (localScripts !== undefined) {
      for (const s of localScripts) availableScripts.add(s);
    }

    if (rootScripts !== undefined || localScripts !== undefined) {
      const referenced = extractBacktickScripts(text);
      const checked = new Set<string>();
      for (const ref of referenced) {
        const key = `${ref.runner}:${ref.name}`;
        if (checked.has(key)) continue;
        checked.add(key);
        if (availableScripts.has(ref.name)) continue;

        if (ref.runner === "bun" || ref.runner === "yarn") {
          const isLocalFile =
            (dirRel !== "." &&
              (yield* fsSvc.exists(path.join(repoDir, dirRel, ref.name)))) ||
            (yield* fsSvc.exists(path.join(repoDir, ref.name)));
          if (isLocalFile) continue;

          const isLocalBin =
            (dirRel !== "." &&
              (yield* fsSvc.exists(
                path.join(repoDir, dirRel, "node_modules", ".bin", ref.name),
              ))) ||
            (yield* fsSvc.exists(
              path.join(repoDir, "node_modules", ".bin", ref.name),
            ));
          if (isLocalBin) continue;
        }

        pushFinding(
          "docs-missing-script",
          "error",
          `${agentsRel} references script \`${ref.name}\`, which is not defined in package.json.`,
          agentsRel,
        );
      }
    }
  }

  // 2. Project skill SKILL.md byte budget & skill directory hygiene
  for (const skillRel of skillMdFiles) {
    const text = yield* readCached(skillRel);
    if (text === undefined) continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxSkillBytes) {
      pushFinding(
        "docs-skill-size",
        "warn",
        `${skillRel} is ${String(bytes)} bytes (limit ${String(maxSkillBytes)}). Move branch-only detail into references/ behind conditional pointers.`,
        skillRel,
      );
    }
  }

  for (const dirRel of [...dirs].sort()) {
    if (/^\.agents\/skills\/[^/]+$/u.test(dirRel)) {
      const groupsSkills = files.some(
        (rel) => rel.startsWith(`${dirRel}/`) && rel.endsWith("/SKILL.md"),
      );
      // On disk, because the walk leaves out the files of a skill that is a submodule.
      if (
        !groupsSkills &&
        !(yield* fsSvc.exists(path.join(repoDir, dirRel, "SKILL.md")))
      ) {
        pushFinding(
          "docs-skill-missing-entrypoint",
          "warn",
          `${dirRel} is missing SKILL.md. Remove retired skill folders or restore ${dirRel}/SKILL.md.`,
          dirRel,
        );
      }
    } else if (/^\.codex\/skills\/[^/]+$/u.test(dirRel)) {
      const skillFile = `${dirRel}/SKILL.md`;
      pushFinding(
        "docs-shadow-codex-skills",
        "warn",
        `${dirRel} lives under .codex/skills/, a Codex-only shadow skill surface. Move active repo-local skills to .agents/skills/<name>/SKILL.md or delete retired ones.`,
        fileSet.has(skillFile) ? skillFile : dirRel,
      );
    }
  }

  // 3. Verification skill feature map hygiene and live feature basenames
  const verifySkillDirs = new Set<string>();
  for (const skillRel of skillMdFiles) {
    const match = /^(\.agents\/skills\/verify-[^/]+)\/SKILL\.md$/u.exec(
      skillRel,
    );
    if (match !== null && match[1] !== undefined) {
      verifySkillDirs.add(match[1]);
    }
  }

  const liveFeatureBasenames = new Map<string, string>();
  for (const skillDir of verifySkillDirs) {
    const readmeRel = `${skillDir}/features/README.md`;
    const siblings = verifyFeatureFiles.filter(
      (f) => f.startsWith(`${skillDir}/features/`) && f !== readmeRel,
    );
    if (!fileSet.has(readmeRel) || siblings.length === 0) {
      pushFinding(
        "docs-verify-skill-missing-features",
        "warn",
        `Verification skill ${skillDir} is missing features/README.md or has no feature map files beside it.`,
        `${skillDir}/SKILL.md`,
      );
    } else {
      const readmeText = yield* readCached(readmeRel);
      const linkedInReadme = new Set<string>();
      if (readmeText !== undefined) {
        for (const target of extractMarkdownLinks(readmeText)) {
          const resolved = resolveLinkRelPath(repoDir, readmeRel, target);
          if (resolved.insideRepo) {
            linkedInReadme.add(resolved.relPosix);
          }
        }
      }
      for (const featRel of siblings) {
        const base = path.basename(featRel).toLowerCase();
        liveFeatureBasenames.set(base, featRel);
        if (!linkedInReadme.has(featRel)) {
          pushFinding(
            "docs-orphan-feature-file",
            "warn",
            `Feature map file ${featRel} is not linked from ${readmeRel}.`,
            featRel,
          );
        }
      }
    }
  }

  // 4. Strict 4-class docs/ taxonomy & shadow feature detection
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];

    if (segments.length === 1) {
      if (WIP_FILENAME_RE.test(docRel)) {
        pushFinding(
          "docs-wip-research-file",
          "error",
          `${docRel} is an ephemeral research/plan/transition doc. Graduate invariants into code, tests, docs/adr/, or verify-*/features/ and delete it.`,
          docRel,
        );
      } else if (insideDocs.toLowerCase() !== "readme.md") {
        const base = path.basename(docRel).toLowerCase();
        const liveFeature = liveFeatureBasenames.get(base);
        if (liveFeature !== undefined) {
          pushFinding(
            "docs-shadow-verify-feature",
            "error",
            `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`,
            docRel,
          );
        } else {
          pushFinding(
            "docs-taxonomy-root-file",
            "error",
            `${docRel} sits at the root of docs/. Move decisions to docs/adr/, immutable external specs to docs/reference/, or product behavior to verify-*/features/ and delete it.`,
            docRel,
          );
        }
      }
      continue;
    }

    if (topSegment === "wiki") {
      pushFinding(
        "docs-disallowed-wiki",
        "error",
        `${docRel} lives under docs/wiki/. Repo-local wikis are disallowed under the 4-class Markdown model; graduate into ADRs, docs/reference/, or tests and delete docs/wiki/.`,
        docRel,
      );
      continue;
    }

    if (topSegment !== undefined && WIP_SUBDIRS.has(topSegment)) {
      pushFinding(
        "docs-wip-research-file",
        "error",
        `${docRel} sits in ephemeral folder docs/${topSegment}/. Graduate invariants into code, tests, or docs/adr/ and delete it.`,
        docRel,
      );
      continue;
    }

    if (topSegment !== undefined && !allowedSubdirs.has(topSegment)) {
      const base = path.basename(docRel).toLowerCase();
      const liveFeature = liveFeatureBasenames.get(base);
      if (liveFeature !== undefined) {
        pushFinding(
          "docs-shadow-verify-feature",
          "error",
          `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`,
          docRel,
        );
      } else {
        const allowedList = [...allowedSubdirs].sort().join(", ");
        pushFinding(
          "docs-taxonomy-unknown-subdir",
          "error",
          `${docRel} is under disallowed folder docs/${topSegment}/ (allowed: ${allowedList}).`,
          docRel,
        );
      }
      continue;
    }

    if (WIP_FILENAME_RE.test(docRel)) {
      pushFinding(
        "docs-wip-research-file",
        "error",
        `${docRel} looks like an ephemeral research/plan/transition doc. Graduate invariants into code, tests, or a concise ADR and delete it.`,
        docRel,
      );
    }
  }

  // 5. Link integrity across every AGENTS.md and README.md, docs/**, and .agents/skills/**
  const linkCheckedFiles = new Set<string>([
    ...agentsFiles,
    ...files.filter((rel) => path.basename(rel) === "README.md"),
    ...docsFiles,
    ...files.filter(
      (rel) =>
        rel.startsWith(".agents/skills/") && rel.toLowerCase().endsWith(".md"),
    ),
  ]);

  const outgoingFileLinks = new Map<string, Set<string>>();
  const outgoingDirLinks = new Map<string, Set<string>>();

  for (const mdRel of [...linkCheckedFiles].sort()) {
    const text = yield* readCached(mdRel);
    if (text === undefined) continue;
    const targets = extractMarkdownLinks(text);
    const linkedFiles = new Set<string>();
    const linkedDirs = new Set<string>();
    const reported = new Set<string>();

    for (const target of targets) {
      const resolved = resolveLinkRelPath(repoDir, mdRel, target);
      if (!resolved.insideRepo) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding(
            "docs-broken-link",
            "error",
            `Link \`${target}\` in ${mdRel} resolves outside the repository.`,
            mdRel,
          );
        }
        continue;
      }

      const targetRel = resolved.relPosix;
      if (targetRel.length === 0) continue;

      const existsAsFile = fileSet.has(targetRel);
      const existsAsDir = dirs.has(targetRel);
      const existsOnDisk =
        existsAsFile ||
        existsAsDir ||
        (yield* fsSvc.exists(path.join(repoDir, targetRel)));

      if (!existsOnDisk) {
        if (!reported.has(target)) {
          reported.add(target);
          pushFinding(
            "docs-broken-link",
            "error",
            `Broken link \`${target}\` in ${mdRel} (resolved to ${targetRel}, which does not exist).`,
            mdRel,
          );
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

  // 6. Orphan detection for valid docs/** files (reachable from AGENTS.md / README.md)
  const reachableFiles = new Set<string>();
  const reachableDirs = new Set<string>();
  const queue: Array<string> = [
    ...agentsFiles,
    ...(fileSet.has("README.md") ? ["README.md"] : []),
    ...skillMdFiles,
  ];
  for (const seed of queue) {
    reachableFiles.add(seed);
  }

  while (queue.length > 0) {
    const current = queue.pop();
    if (current === undefined) break;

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

  const isUnderReachableDir = (docRel: string): boolean => {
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
    if (
      segments.length > 1 &&
      topSegment !== undefined &&
      allowedSubdirs.has(topSegment) &&
      !WIP_FILENAME_RE.test(docRel)
    ) {
      const reachable =
        reachableFiles.has(docRel) || isUnderReachableDir(docRel);
      if (!reachable) {
        pushFinding(
          "docs-orphan-file",
          "warn",
          `${docRel} is not linked from AGENTS.md, README.md, or any reachable index. Link it where agents need it or delete it.`,
          docRel,
        );
      }
    }
  }

  // 7. External reference provenance metadata under docs/reference/
  if (requireReferenceMetadata) {
    const referenceFiles = docsFiles.filter((rel) =>
      rel.startsWith("docs/reference/"),
    );
    const dirHasProvenance = new Map<string, boolean>();

    const checkDirProvenance = Effect.fn("checkDirProvenance")(function* (
      dirRel: string,
    ) {
      const cached = dirHasProvenance.get(dirRel);
      if (cached !== undefined) return cached;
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
      if (path.basename(refRel).toLowerCase() === "readme.md") continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance(text)) continue;

      let inherited = false;
      let cursor = path.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference") break;
        cursor = path.dirname(cursor);
      }

      if (!inherited) {
        pushFinding(
          "docs-reference-missing-metadata",
          "warn",
          `${refRel} lacks provenance frontmatter (\`source\` and \`captured_at\`), and no ancestor README.md under docs/reference/ declares it.`,
          refRel,
        );
      }
    }
  }

  // 8. One home per fact, in a file that lasts
  const temporaryPaths = config.temporaryPaths ?? [];
  const lastingFiles = files.filter(
    (rel) =>
      rel.toLowerCase().endsWith(".md") &&
      !isIgnoredRelPath(rel, temporaryPaths),
  );
  const lastingTexts: Array<{ readonly file: string; readonly text: string }> =
    [];
  for (const file of lastingFiles) {
    const text = yield* readCached(file);
    if (text !== undefined) {
      lastingTexts.push({ file, text: stripCodeFences(text) });
    }
  }

  const allowedCopyPaths = config.allowedCopyPaths ?? [];
  for (const pair of findRepeatedSentences(
    lastingTexts.filter(
      ({ file }) => !isIgnoredRelPath(file, allowedCopyPaths),
    ),
  )) {
    const { first, second, sentence, count } = pair;
    const excerpt =
      sentence.length > 120 ? `${sentence.slice(0, 119).trimEnd()}…` : sentence;
    pushFinding(
      "docs-repeated-sentence",
      "error",
      `${first.file}:${String(first.line)} and ${second.file}:${String(second.line)} share ${count === 1 ? "a long sentence" : `${String(count)} long sentences, the first being`} "${excerpt}". Keep the text in one of the files and link to it from the other. If the copy is intended, list its path under allowedCopyPaths in ${DOCS_CONFIG_FILENAME}.`,
      second.file,
    );
  }

  for (const { file, text } of lastingTexts) {
    if (temporaryPaths.length === 0) break;
    const targets = new Map<string, string>();
    for (const target of extractCodePaths(text)) {
      // `tasks/get` reads as the name of a method. A folder has a slash, a date
      // or a file after it, or stands in a link.
      if (/^[^/~$]+\/[a-z]+$/iu.test(target)) continue;
      targets.set(target, target);
    }
    for (const target of extractMarkdownLinks(text)) {
      const fromElsewhere = HOME_OR_ROOT_RE.test(target);
      targets.set(
        target,
        fromElsewhere
          ? target
          : resolveLinkRelPath(repoDir, file, target).relPosix,
      );
    }
    for (const [target, resolved] of targets) {
      const folder = temporaryPaths.find((candidate) =>
        isBelowTemporaryFolder(resolved, candidate),
      );
      if (folder === undefined) continue;
      const line = text.slice(0, text.indexOf(target)).split("\n").length;
      pushFinding(
        "docs-temporary-target",
        "error",
        `${file}:${String(line)} points to \`${target}\`, which goes away with the temporary folder ${folder}. Move what the reader needs into a file that lasts and link to that, or remove the pointer.`,
        file,
      );
    }
  }

  return findings satisfies ReadonlyArray<Finding>;
});

export const inspectDocsRepositories = Effect.fn("inspectDocsRepositories")(
  function* (dirs: ReadonlyArray<string>, options?: DocsInspectOptions) {
    const fsSvc = yield* DoctorFileSystem;
    const targets = dirs.length > 0 ? dirs : ["."];
    const repos: Array<RepoSummary> = [];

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
        warnCount,
      });
    }

    let totalErrors = 0;
    let totalWarnings = 0;
    for (const repo of repos) {
      totalErrors += repo.errorCount;
      totalWarnings += repo.warnCount;
    }

    const strict = options?.strict === true;
    const exitCode = totalErrors > 0 || (strict && totalWarnings > 0) ? 1 : 0;

    return {
      repos,
      crossRepoFindings: [],
      totalErrors,
      totalWarnings,
      exitCode,
    } satisfies DoctorReport;
  },
);
