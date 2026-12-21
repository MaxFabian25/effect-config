#!/usr/bin/env node
// @bun

// src/bin.ts
import { parseArgs } from "util";
import { Console as Console2, Effect as Effect8, Layer as Layer4, Result as Result10 } from "effect";

// src/checks.ts
import * as fs2 from "node:fs";
import * as path2 from "node:path";
import { Console, Effect, Result as Result3, Schema as Schema2 } from "effect";

// src/ci.ts
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Option, Result as Result2, Schema } from "effect";

// src/jsonc.ts
import { Result } from "effect";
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
    return Result.succeed(parsed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return Result.fail(message);
  }
}

// src/ci.ts
class CiError extends Schema.TaggedError()("CiError", { message: Schema.String }) {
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
  return run.status === 0 ? Result2.succeed(run.stdout) : Result2.fail(`git ${args.join(" ")}: ${run.error?.message ?? run.stderr.trim()}`);
}
var decodePullRequest = Schema.decodeUnknownResult(Schema.Struct({
  pull_request: Schema.Struct({
    head: Schema.Struct({ sha: Schema.String })
  })
}), { onExcessProperty: "ignore" });
function isPullRequest(place) {
  return place.env["GITHUB_EVENT_NAME"] === "pull_request";
}
function pullRequestBase(place) {
  return Result2.gen(function* () {
    const event = yield* Result2.try({
      try: () => fs.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
      catch: () => "GITHUB_EVENT_PATH holds no event"
    });
    const { pull_request } = yield* Result2.mapError(Result2.flatMap(parseJsonc(event), decodePullRequest), () => "the event names no pull request");
    const parents = yield* Result2.mapError(git(place, "rev-parse", "--verify", "HEAD^2^{commit}"), () => "the checkout is not the pull request's merge with both parents (fetch-depth: 2)");
    if (parents.trim() !== pull_request.head.sha) {
      return yield* Result2.fail("the checked-out merge is not one of this pull request's head");
    }
    return (yield* git(place, "rev-parse", "--verify", "HEAD^1^{commit}")).trim();
  });
}
function changedFiles(place, base) {
  return Result2.gen(function* () {
    const root = (yield* git(place, "rev-parse", "--show-toplevel")).trim();
    const here = fs.realpathSync(place.cwd);
    const differ = yield* git(place, "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-relative", "-z", base, "--");
    const added = yield* git(place, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/");
    const files = `${differ}${added}`.split("\x00").filter((file) => file !== "");
    return [...new Set(files)].map((file) => path.relative(here, path.join(root, file))).sort();
  });
}
function appendToActions(place, name, text) {
  const file = Option.fromNullishOr(place.env[name]);
  if (Option.isSome(file) && file.value !== "") {
    fs.appendFileSync(file.value, `${text}
`);
  }
}

// src/checks.ts
var CHECKS_FILE = ".effect-checks.json";
var Globs = Schema2.Array(Schema2.NonEmptyString.check(Schema2.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig = Schema2.Struct({
  $schema: Schema2.optional(Schema2.String),
  checks: Schema2.Array(Schema2.Struct({
    name: Schema2.NonEmptyString,
    paths: Globs,
    run: Schema2.optional(Schema2.NonEmptyString)
  })),
  ignore: Schema2.optional(Globs)
});
var GLOBAL = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches(globs) {
  return (file) => globs.some((glob) => path2.posix.matchesGlob(file, glob));
}
var decodeConfig = Schema2.decodeUnknownResult(ChecksConfig, {
  onExcessProperty: "error"
});
function parseChecks(text) {
  return Result3.mapError(Result3.flatMap(parseJsonc(text), (value) => Result3.mapError(decodeConfig(value), (error) => error.message)), (message) => `${CHECKS_FILE}: ${message}`);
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
function findBase(place, { all, base }) {
  if (all)
    return Result3.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place))
      return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result3.fail(`a ${event} run checks everything`);
    }
  }
  const from = (revision) => Result3.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
  return base === undefined ? Result3.orElse(from("origin/HEAD"), () => from("origin/main")) : from(base);
}
var runChecks = Effect.fn("runChecks")(function* (place, options) {
  const file = path2.join(place.cwd, CHECKS_FILE);
  if (!fs2.existsSync(file)) {
    yield* Console.log(`No ${CHECKS_FILE}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect.fromResult(Result3.mapError(parseChecks(fs2.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const tracked = yield* Effect.fromResult(Result3.mapError(git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), (message) => new CiError({ message })));
  const present = tracked.split("\x00").filter((name) => name !== "" && fs2.existsSync(path2.join(place.cwd, name)));
  const dead = findDeadGlobs(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE}: ${dead.join("; ")}`
    });
  }
  const base = findBase(place, options);
  const changed = Result3.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result3.isSuccess(changed) ? selectChecks(config, changed.success) : selectAll(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console.log(reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`);
  }
  appendToActions(place, "GITHUB_OUTPUT", `checks=${JSON.stringify([...selected.reasons.keys()])}`);
  if (options.list)
    return 0;
  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result3.getOrElse(base, () => "")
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
import * as path4 from "node:path";
import { Effect as Effect3, Predicate, Result as Result4, Schema as Schema4 } from "effect";

// src/fs.ts
import * as fs3 from "node:fs/promises";
import * as path3 from "node:path";
import { Context, Effect as Effect2, Layer, Match, Schema as Schema3 } from "effect";

class DoctorFsError extends Schema3.TaggedError()("DoctorFsError", {
  path: Schema3.String,
  message: Schema3.String
}) {
}

class DoctorFileSystem extends Context.Service()("effect-config/fs/DoctorFileSystem") {
  static live = Layer.succeed(DoctorFileSystem, DoctorFileSystem.of({
    exists: (filePath) => Effect2.tryPromise({
      try: async () => {
        await fs3.access(filePath);
        return true;
      },
      catch: () => false
    }).pipe(Effect2.orElseSucceed(() => false)),
    readText: (filePath) => Effect2.tryPromise({
      try: (signal) => fs3.readFile(filePath, { encoding: "utf8", signal }),
      catch: (error) => new DoctorFsError({
        path: filePath,
        message: error instanceof Error ? error.message : String(error)
      })
    }),
    listDir: (dirPath) => Effect2.tryPromise({
      try: () => fs3.readdir(dirPath),
      catch: (error) => new DoctorFsError({
        path: dirPath,
        message: error instanceof Error ? error.message : String(error)
      })
    }),
    readDirEntries: (dirPath) => Effect2.tryPromise({
      try: async () => {
        const entries = await fs3.readdir(dirPath, { withFileTypes: true });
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
    resolve: (...segments) => path3.resolve(...segments)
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
var PositiveInt = Schema4.Int.pipe(Schema4.check(Schema4.isGreaterThan(0)));
var DocsConfigSchema = Schema4.Struct({
  maxAgentsBytes: Schema4.optional(PositiveInt),
  maxSkillBytes: Schema4.optional(PositiveInt),
  allowPublicGuides: Schema4.optional(Schema4.Boolean),
  allowedDocsSubdirs: Schema4.optional(Schema4.Array(Schema4.String)),
  ignorePaths: Schema4.optional(Schema4.Array(Schema4.String)),
  requireReferenceMetadata: Schema4.optional(Schema4.Boolean)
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
  return relPath.split(path4.sep).join("/");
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
var walkRepo = Effect3.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path4.join(repoDir, relDir);
    const entriesResult = yield* Effect3.result(fsSvc.readDirEntries(absDir));
    if (Result4.isFailure(entriesResult))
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
  const absTarget = decoded.startsWith("/") ? path4.resolve(repoDir, decoded.slice(1)) : path4.resolve(repoDir, path4.dirname(fromFileRel), decoded);
  const rel = path4.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path4.isAbsolute(rel)) {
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
var loadPackageScripts = Effect3.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect3.result(fsSvc.readText(pkgJsonPath));
  if (Result4.isFailure(textResult))
    return;
  const parsed = parseJsonSafe(textResult.success);
  if (!parsed.ok)
    return;
  if (!isRecord(parsed.value) || !isRecord(parsed.value["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.value["scripts"]));
});
var loadRepoName = Effect3.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path4.join(repoDir, "package.json");
  const textResult = yield* Effect3.result(fsSvc.readText(pkgPath));
  if (Result4.isSuccess(textResult)) {
    const parsed = parseJsonSafe(textResult.success);
    if (parsed.ok && isRecord(parsed.value) && Predicate.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path4.basename(repoDir);
});
var inspectRepoDocs = Effect3.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect3.result(fsSvc.readDirEntries(repoDir));
  if (Result4.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path4.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect3.result(fsSvc.readText(configPath));
    if (Result4.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME);
    } else {
      const parsed = parseJsonSafe(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME);
      } else {
        const decoded = Schema4.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result4.isFailure(decoded)) {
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
  const readCached = Effect3.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect3.result(fsSvc.readText(path4.join(repoDir, rel)));
    if (Result4.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts(path4.join(repoDir, "package.json"));
  const nestedScriptsCache = new Map;
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path4.dirname(agentsRel);
    let localScripts;
    if (dirRel !== ".") {
      if (nestedScriptsCache.has(dirRel)) {
        localScripts = nestedScriptsCache.get(dirRel);
      } else {
        localScripts = yield* loadPackageScripts(path4.join(repoDir, dirRel, "package.json"));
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
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path4.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path4.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path4.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path4.join(repoDir, "node_modules", ".bin", ref.name)));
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
        const base = path4.basename(featRel).toLowerCase();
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
        const base = path4.basename(docRel).toLowerCase();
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
      const base = path4.basename(docRel).toLowerCase();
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
    ...files.filter((rel) => path4.basename(rel) === "README.md"),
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
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path4.join(repoDir, targetRel)));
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
      const ok = text !== undefined && hasReferenceProvenance(text);
      dirHasProvenance.set(dirRel, ok);
      return ok;
    });
    for (const refRel of referenceFiles) {
      if (path4.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance(text))
        continue;
      let inherited = false;
      let cursor = path4.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path4.dirname(cursor);
      }
      if (!inherited) {
        pushFinding("docs-reference-missing-metadata", "warn", `${refRel} lacks provenance frontmatter (\`source\` and \`captured_at\`), and no ancestor README.md under docs/reference/ declares it.`, refRel);
      }
    }
  }
  return findings;
});
var inspectDocsRepositories = Effect3.fn("inspectDocsRepositories")(function* (dirs, options) {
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
import * as path6 from "node:path";
import { Effect as Effect6, Option as Option2, Predicate as Predicate4, Result as Result8 } from "effect";

// src/docs.ts
import * as path5 from "node:path";
import { Effect as Effect4, Predicate as Predicate2, Result as Result5, Schema as Schema5 } from "effect";
var DEFAULT_MAX_AGENTS_BYTES2 = 6144;
var DEFAULT_MAX_SKILL_BYTES2 = 15000;
var DOCS_CONFIG_FILENAME2 = ".effect-docs.json";
var PositiveInt2 = Schema5.Int.pipe(Schema5.check(Schema5.isGreaterThan(0)));
var DocsConfigSchema2 = Schema5.Struct({
  maxAgentsBytes: Schema5.optional(PositiveInt2),
  maxSkillBytes: Schema5.optional(PositiveInt2),
  allowPublicGuides: Schema5.optional(Schema5.Boolean),
  allowedDocsSubdirs: Schema5.optional(Schema5.Array(Schema5.String)),
  ignorePaths: Schema5.optional(Schema5.Array(Schema5.String)),
  requireReferenceMetadata: Schema5.optional(Schema5.Boolean)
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
  return relPath.split(path5.sep).join("/");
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
var walkRepo2 = Effect4.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path5.join(repoDir, relDir);
    const entriesResult = yield* Effect4.result(fsSvc.readDirEntries(absDir));
    if (Result5.isFailure(entriesResult))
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
  const absTarget = decoded.startsWith("/") ? path5.resolve(repoDir, decoded.slice(1)) : path5.resolve(repoDir, path5.dirname(fromFileRel), decoded);
  const rel = path5.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path5.isAbsolute(rel)) {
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
var loadPackageScripts2 = Effect4.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect4.result(fsSvc.readText(pkgJsonPath));
  if (Result5.isFailure(textResult))
    return;
  const parsed = parseJsonSafe2(textResult.success);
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
    const parsed = parseJsonSafe2(textResult.success);
    if (parsed.ok && isRecord2(parsed.value) && Predicate2.isString(parsed.value["name"]) && parsed.value["name"].length > 0) {
      return parsed.value["name"];
    }
  }
  return path5.basename(repoDir);
});
var inspectRepoDocs2 = Effect4.fn("inspectRepoDocs")(function* (rawDir, options) {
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
  const configPath = path5.join(repoDir, DOCS_CONFIG_FILENAME2);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect4.result(fsSvc.readText(configPath));
    if (Result5.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME2}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME2);
    } else {
      const parsed = parseJsonSafe2(configText.success);
      if (!parsed.ok) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME2} is not valid JSON: ${parsed.message}`, DOCS_CONFIG_FILENAME2);
      } else {
        const decoded = Schema5.decodeUnknownResult(DocsConfigSchema2, {
          onExcessProperty: "error"
        })(parsed.value);
        if (Result5.isFailure(decoded)) {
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
  const rootScripts = yield* loadPackageScripts2(path5.join(repoDir, "package.json"));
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
        localScripts = yield* loadPackageScripts2(path5.join(repoDir, dirRel, "package.json"));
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
      if (WIP_FILENAME_RE2.test(docRel)) {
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
    if (topSegment !== undefined && WIP_SUBDIRS2.has(topSegment)) {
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
    if (WIP_FILENAME_RE2.test(docRel)) {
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
      const ok = text !== undefined && hasReferenceProvenance2(text);
      dirHasProvenance.set(dirRel, ok);
      return ok;
    });
    for (const refRel of referenceFiles) {
      if (path5.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance2(text))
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
  return findings;
});
var inspectDocsRepositories2 = Effect4.fn("inspectDocsRepositories")(function* (dirs, options) {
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
import { Context as Context2, Effect as Effect5, Layer as Layer2, Predicate as Predicate3, Result as Result6, Schema as Schema6 } from "effect";
class DoctorGitHubError extends Schema6.TaggedError()("DoctorGitHubError", {
  repo: Schema6.String,
  message: Schema6.String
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
var runGhApi = Effect5.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect5.tryPromise({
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
  if (Result6.isFailure(parsed) || !isRecord3(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray(text) {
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
var inspectGitHubViaGh = Effect5.fn("inspectGitHubViaGh")(function* (target) {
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
import { Result as Result7, Schema as Schema7 } from "effect";
import { parse, TomlError } from "smol-toml";
var runsWithBun = Schema7.is(Schema7.Struct({ bun: Schema7.Literal(true) }));
var hasMinimumReleaseAge = Schema7.is(Schema7.Struct({
  minimumReleaseAge: Schema7.Finite.check(Schema7.isGreaterThanOrEqualTo(86400))
}));
var hasPrintWidth = Schema7.is(Schema7.Struct({ printWidth: Schema7.Literal(80) }));
var hasInstallLinker = Schema7.is(Schema7.Struct({ linker: Schema7.String }));
function extractBunfigLinker(input) {
  const parsed = Result7.try(() => parse(input));
  if (Result7.isFailure(parsed))
    return;
  const install = parsed.success["install"];
  return hasInstallLinker(install) ? install.linker : undefined;
}
function inspectBunfig(input) {
  const findings = [];
  const report = (code, message) => {
    findings.push({ code, severity: "error", message, file: "bunfig.toml" });
  };
  const parsed = Result7.try(() => parse(input));
  if (Result7.isFailure(parsed)) {
    const error = parsed.failure;
    const location = error instanceof TomlError ? ` at line ${error.line}, column ${error.column}` : "";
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
    if (/\b(?:effect-tsgo|effect-config\s+tsgo)\s+oxlint\b/u.test(segment) && /(?:^|\s)--type-aware(?:\s|$)/u.test(segment) && /(?:^|\s)--type-check(?:\s|$)/u.test(segment)) {
      return true;
    }
  }
  return false;
}
function hasEffectTsgoCommand(text, subcommand) {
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
var readJsoncFile = Effect6.fn("readJsoncFile")(function* (filePath) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result8.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`
    });
  }
  return parsed.success;
});
var readPackageJson = Effect6.fn("readPackageJson")(function* (filePath) {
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
    name: Predicate4.isString(raw.name) ? raw.name : path6.basename(path6.dirname(filePath)),
    packageManager: Predicate4.isString(raw.packageManager) ? raw.packageManager : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces
  };
  return info;
});
var collectWorkspacePackageJsons = Effect6.fn("collectWorkspacePackageJsons")(function* (repoDir, workspaces) {
  const fsSvc = yield* DoctorFileSystem;
  const results = [];
  for (const pattern of workspaces) {
    if (pattern.endsWith("/*")) {
      const parentDir = path6.join(repoDir, pattern.slice(0, -2));
      const emptyEntries = [];
      const entries = yield* fsSvc.listDir(parentDir).pipe(Effect6.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        const pkgPath = path6.join(parentDir, entry, "package.json");
        if (yield* fsSvc.exists(pkgPath)) {
          const parsed = yield* readPackageJson(pkgPath).pipe(Effect6.orElseSucceed(() => {
            return;
          }));
          if (parsed !== undefined) {
            results.push(parsed);
          }
        }
      }
    } else if (!pattern.includes("*")) {
      const pkgPath = path6.join(repoDir, pattern, "package.json");
      if (yield* fsSvc.exists(pkgPath)) {
        const parsed = yield* readPackageJson(pkgPath).pipe(Effect6.orElseSucceed(() => {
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
var resolveTsconfigExtendsPath = Effect6.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect6.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [basePath, `${basePath}.json`, path6.join(basePath, "tsconfig.json")];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  if (specifier.startsWith(".") || path6.isAbsolute(specifier)) {
    return yield* tryCandidates(path6.resolve(fromDir, specifier));
  }
  let searchDir = fromDir;
  for (let depth = 0;depth < 8; depth += 1) {
    const direct = path6.join(searchDir, "node_modules", specifier);
    const resolvedDirect = yield* tryCandidates(direct);
    if (resolvedDirect !== undefined) {
      return resolvedDirect;
    }
    const parts = specifier.split("/");
    const pkgName = specifier.startsWith("@") && parts.length >= 2 ? `${parts[0] ?? ""}/${parts[1] ?? ""}` : parts[0] ?? "";
    const subpath = specifier.startsWith("@") ? `./${parts.slice(2).join("/")}` : `./${parts.slice(1).join("/")}`;
    const pkgJsonPath = path6.join(searchDir, "node_modules", pkgName, "package.json");
    if (pkgName.length > 0 && (yield* fsSvc.exists(pkgJsonPath))) {
      const pkgRaw = yield* readJsoncFile(pkgJsonPath).pipe(Effect6.orElseSucceed(() => {
        return;
      }));
      if (isRecord4(pkgRaw) && isRecord4(pkgRaw.exports)) {
        const mapped = pkgRaw.exports[subpath];
        if (Predicate4.isString(mapped)) {
          const resolvedExport = yield* tryCandidates(path6.resolve(path6.dirname(pkgJsonPath), mapped));
          if (resolvedExport !== undefined) {
            return resolvedExport;
          }
        }
      }
    }
    const parent = path6.dirname(searchDir);
    if (parent === searchDir)
      break;
    searchDir = parent;
  }
  return;
});
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect6.gen(function* () {
  const normalizedPath = path6.resolve(tsconfigPath);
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
    const resolvedExt = yield* resolveTsconfigExtendsPath(path6.dirname(normalizedPath), ext);
    if (resolvedExt === undefined) {
      unresolvedExtends.push(ext);
      continue;
    }
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect6.orElseSucceed(() => ({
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
var findSupportedTsgolintVersions = Effect6.fn("findSupportedTsgolintVersions")(function* (repoDir, declaredTsgoVersion) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0;depth < 6; depth += 1) {
    const pkgPath = path6.join(searchDir, "node_modules", "@effect", "tsgo", "package.json");
    const bundlePath = path6.join(searchDir, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
    if ((yield* fsSvc.exists(pkgPath)) && (yield* fsSvc.exists(bundlePath))) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(Effect6.orElseSucceed(() => {
        return;
      }));
      if (isRecord4(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const bundleText = yield* fsSvc.readText(bundlePath).pipe(Effect6.orElseSucceed(() => ""));
        const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    const parent = path6.dirname(searchDir);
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
var findSourceFilesForViteBoundary = Effect6.fn("findSourceFilesForViteBoundary")(function* (pkgDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect6.gen(function* () {
    if (depth > 6)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect6.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry.startsWith("dist-") || entry === "out" || entry === "build" || entry === "tests" || entry === "test" || entry === "__tests__" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path6.join(currentDir, entry);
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
    yield* walk(path6.join(pkgDir, sourceRoot), 0);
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
var findDockerfiles = Effect6.fn("findDockerfiles")(function* (rootDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect6.gen(function* () {
    if (depth > 3)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect6.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry === "dist" || entry === "out" || entry.startsWith(".")) {
        continue;
      }
      const fullPath = path6.join(currentDir, entry);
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
var findUntypedJsTests = Effect6.fn("findUntypedJsTests")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect6.gen(function* () {
    if (depth > 4)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.listDir(currentDir).pipe(Effect6.orElseSucceed(() => emptyEntries));
    for (const entry of entries) {
      if (entry === "node_modules" || entry.startsWith("."))
        continue;
      const fullPath = path6.join(currentDir, entry);
      if (UNTYPED_JS_TEST_RE.test(entry)) {
        found.push(path6.relative(repoDir, fullPath));
      } else if (!entry.includes(".")) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const testRoot of ["tests", "test"]) {
    yield* walk(path6.join(repoDir, testRoot), 0);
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
var readGitOriginUrl = Effect6.fn("readGitOriginUrl")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const candidates = [
    path6.join(repoDir, ".git", "config"),
    path6.join(path6.dirname(repoDir), ".git", "config")
  ];
  for (const candidate of candidates) {
    if (yield* fsSvc.exists(candidate)) {
      const text = yield* fsSvc.readText(candidate).pipe(Effect6.orElseSucceed(() => ""));
      const match = GIT_ORIGIN_URL_RE.exec(text);
      if (match !== null && match[1] !== undefined) {
        return match[1];
      }
    }
  }
  return;
});
var inspectRepository = Effect6.fn("inspectRepository")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const pkgPath = path6.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding("package-json-missing", "error", `No package.json found in ${repoDir}`, "package.json");
    return {
      path: repoDir,
      name: path6.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkgResult = yield* readPackageJson(pkgPath).pipe(Effect6.map((value) => Result8.succeed(value)), Effect6.catchTag("DoctorFsError", (error) => Effect6.succeed(Result8.fail(error.message))));
  if (Result8.isFailure(rootPkgResult)) {
    pushFinding("package-json-invalid", "error", rootPkgResult.failure, "package.json");
    return {
      path: repoDir,
      name: path6.basename(repoDir),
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
    const relFile = path6.relative(repoDir, pkg.filePath) || "package.json";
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
  const parentDir = path6.dirname(repoDir);
  const parentHasGit = parentDir !== repoDir && (yield* fsSvc.exists(path6.join(parentDir, ".git")));
  const hasEffectConfig = allDepsFlat["effect-config"] !== undefined;
  const hasTsgo = tsgoVersion !== undefined || hasEffectConfig;
  const hasOxlint = oxlintVersion !== undefined || hasEffectConfig;
  const scanRoot = parentHasGit ? parentDir : repoDir;
  const repoDockerfiles = yield* findDockerfiles(scanRoot);
  const isBunProject = rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") || (yield* fsSvc.exists(path6.join(repoDir, "bun.lock")));
  let bunfigLinker;
  if (isBunProject) {
    const bunfigPath = path6.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding("bunfig-missing", "error", "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.", "bunfig.toml");
    } else {
      const bunfigText = yield* fsSvc.readText(bunfigPath).pipe(Effect6.orElseSucceed(() => ""));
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
        const relFile = path6.relative(repoDir, pkg.filePath) || "package.json";
        const typesBun = pkg.devDependencies["@types/bun"] ?? pkg.dependencies["@types/bun"];
        if (typesBun !== undefined && typesBun.trim() !== bunVersion) {
          pushFinding("bun-types-mismatch", "error", `@types/bun (${typesBun}) does not match packageManager bun@${bunVersion}. Pin both to ${bunVersion}.`, relFile);
        }
      }
      for (const dockerfilePath of repoDockerfiles) {
        const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect6.orElseSucceed(() => ""));
        const relFile = path6.relative(repoDir, dockerfilePath);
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
    const pkgDir = path6.dirname(pkg.filePath);
    let viteConfigPath;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path6.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers = viteConfigPath !== undefined ? extractImportedSpecifiers(yield* fsSvc.readText(viteConfigPath).pipe(Effect6.orElseSucceed(() => ""))) : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc.readText(fullPath).pipe(Effect6.orElseSucceed(() => ""));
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
  const tsconfigPath = path6.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* resolveTsconfig(tsconfigPath).pipe(Effect6.map((value) => Result8.succeed(value)), Effect6.catchTag("DoctorFsError", (error) => Effect6.succeed(Result8.fail(error.message))));
    if (Result8.isFailure(resolvedResult)) {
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
  const oxlintPath = path6.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* readJsoncFile(oxlintPath).pipe(Effect6.map((value) => Result8.succeed(value)), Effect6.catchTag("DoctorFsError", (error) => Effect6.succeed(Result8.fail(error.message))));
    if (Result8.isFailure(oxlintResult)) {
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
        if (isIsolatedWorkspace && !directTsgo && extendsList.some((entry) => entry.includes("node_modules/@effect/tsgo/"))) {
          pushFinding("oxlint-isolated-tsgo-extends", "error", 'Workspace bundles @effect/tsgo through effect-config under Bun\'s isolated linker, so `"./node_modules/@effect/tsgo/..."` is not hoisted. Remove that entry; `"./node_modules/effect-config/oxlint/base.json"` already extends `@effect/tsgo`\'s recommended preset.', ".oxlintrc.json");
        }
        if (yield* fsSvc.exists(path6.join(repoDir, "node_modules", "effect-config", "package.json"))) {
          for (const entry of extendsList) {
            if ((entry.startsWith("./node_modules/") || entry.startsWith("node_modules/")) && !(yield* fsSvc.exists(path6.join(repoDir, entry)))) {
              pushFinding("oxlint-extends-missing-target", "error", `Oxlint extends entry "${entry}" does not exist on disk under node_modules. Extend "./node_modules/effect-config/oxlint/base.json" instead (it bundles @effect/tsgo's recommended preset).`, ".oxlintrc.json");
            }
          }
        }
      }
    }
  } else if (hasTsgo || hasOxlint) {
    pushFinding("oxlint-config-missing", "warn", "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.", ".oxlintrc.json");
  }
  if (rootPkg.name !== "effect-config" && (yield* fsSvc.exists(path6.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts")))) {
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
  const hasOxfmtConfig = yield* fsSvc.exists(path6.join(repoDir, ".oxfmtrc.json"));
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
    const repoVscodePath = path6.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path6.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath)) ? repoVscodePath : parentHasGit && (yield* fsSvc.exists(parentVscodePath)) ? parentVscodePath : undefined;
    if (vscodeSettingsPath === undefined) {
      pushFinding("vscode-ts7-settings-missing", "warn", 'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.', ".vscode/settings.json");
    } else {
      const vscodeResult = yield* readJsoncFile(vscodeSettingsPath).pipe(Effect6.map((value) => Result8.succeed(value)), Effect6.catchTag("DoctorFsError", (error) => Effect6.succeed(Result8.fail(error.message))));
      if (Result8.isFailure(vscodeResult) || !isRecord4(vscodeResult.success)) {
        pushFinding("vscode-ts7-settings-invalid", "warn", Result8.isFailure(vscodeResult) ? vscodeResult.failure : ".vscode/settings.json root must be a JSON object.", ".vscode/settings.json");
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
  const hasEnvExample = (yield* fsSvc.exists(path6.join(repoDir, ".env.example"))) || parentHasGit && (yield* fsSvc.exists(path6.join(parentDir, ".env.example")));
  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path6.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path6.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc.readText(candidate).pipe(Effect6.orElseSucceed(() => ""));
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
    const agentsPath = path6.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path6.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(agentsPath).pipe(Effect6.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(parentAgentsPath).pipe(Effect6.orElseSucceed(() => ""));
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
  const workflowsRoot = (yield* fsSvc.exists(path6.join(repoDir, ".github", "workflows"))) ? path6.join(repoDir, ".github", "workflows") : parentHasGit ? path6.join(parentDir, ".github", "workflows") : path6.join(repoDir, ".github", "workflows");
  const emptyWfEntries = [];
  const workflowFiles = (yield* fsSvc.listDir(workflowsRoot).pipe(Effect6.orElseSucceed(() => emptyWfEntries))).filter((name) => /\.(?:ya?ml)$/u.test(name));
  const workflowJobNames = [];
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc.readText(path6.join(workflowsRoot, wfName)).pipe(Effect6.orElseSucceed(() => ""));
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
  } else if ((yield* fsSvc.exists(path6.join(repoDir, ".git"))) || parentHasGit) {
    pushFinding("ci-workflow-missing", "warn", "Git repository has no `.github/workflows/*.yml` CI workflows.", ".github/workflows");
  }
  if (scripts.prepare !== undefined && scripts.prepare.trim().length > 0) {
    for (const dockerfilePath of repoDockerfiles) {
      const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect6.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(dfText)) {
        const relFile = path6.relative(repoDir, dockerfilePath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
    for (const wfName of workflowFiles) {
      const wfPath = path6.join(workflowsRoot, wfName);
      const wfText = yield* fsSvc.readText(wfPath).pipe(Effect6.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(wfText)) {
        const relFile = path6.relative(repoDir, wfPath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
  }
  const hasViteWebAppInDir = Effect6.fn("hasViteWebAppInDir")(function* (pkg) {
    const pkgDir = path6.dirname(pkg.filePath);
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
      if (yield* fsSvc.exists(path6.join(pkgDir, htmlRel))) {
        return true;
      }
    }
    if (scan.viteConfigSpecifiers.some((spec) => isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec)) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
      return true;
    }
    return false;
  });
  for (const pkg of allPkgs) {
    const relPkgFile = path6.relative(repoDir, pkg.filePath) || "package.json";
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
      const baseName = path6.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path6.relative(repoDir, file.fullPath);
        pushFinding("vite-import-outside-entry", "error", `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`, relFile);
      }
    }
  }
  if (options?.github === true) {
    const githubSvcOption = yield* Effect6.serviceOption(DoctorGitHub);
    if (Option2.isSome(githubSvcOption)) {
      const rawRepoUrl = rootPkg.repositoryUrl ?? (yield* readGitOriginUrl(repoDir));
      const repoRef = rawRepoUrl !== undefined ? parseGitHubRepositoryUrl(rawRepoUrl) : undefined;
      if (repoRef === undefined) {
        pushFinding("github-repository-url-missing", "warn", "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.", "package.json");
      } else {
        const ghResult = yield* githubSvcOption.value.inspectDefaultBranchProtection(repoRef).pipe(Effect6.map((state) => Result8.succeed(state)), Effect6.catchTag("DoctorGitHubError", (err) => Effect6.succeed(Result8.fail(err.message))));
        if (Result8.isFailure(ghResult)) {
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
var inspectRepositories = Effect6.fn("inspectRepositories")(function* (dirs, options) {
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
import * as path7 from "node:path";
import { fileURLToPath } from "node:url";
function isRecord5(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = fs4.realpathSync(pkgRoot);
  const candidates = [
    path7.join(realPkgRoot, "node_modules"),
    path7.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (dirs.includes(dir))
      continue;
    if (fs4.existsSync(path7.join(dir, "oxlint")) || fs4.existsSync(path7.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  return dirs;
}
function appendNodePath(existing, bundledDirs, delimiter2 = path7.delimiter) {
  const parts = existing === undefined || existing.length === 0 ? [] : existing.split(delimiter2).filter((entry) => entry.length > 0);
  for (const dir of bundledDirs) {
    if (dir.length > 0 && !parts.includes(dir)) {
      parts.push(dir);
    }
  }
  return parts.length === 0 ? undefined : parts.join(delimiter2);
}
function extractEffectTsgoBin(pkgJson) {
  if (!isRecord5(pkgJson)) {
    throw new Error("@effect/tsgo/package.json root must be a JSON object.");
  }
  const bin = pkgJson["bin"];
  if (typeof bin === "string" && bin.length > 0) {
    return bin;
  }
  if (isRecord5(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function runBundledEffectTsgo(options) {
  const here = path7.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path7.resolve(here, "..");
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const requireFromHere = createRequire(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const tsgoPkgJson = JSON.parse(fs4.readFileSync(tsgoPkgJsonPath, "utf8"));
  const tsgoBin = path7.resolve(path7.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const result = spawnSync2(process.execPath, [tsgoBin, ...options.args], {
    env: nextEnv,
    stdio: "inherit"
  });
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}

// src/github.ts
import { spawn as spawn2 } from "node:child_process";
import { Context as Context3, Effect as Effect7, Layer as Layer3, Predicate as Predicate5, Result as Result9, Schema as Schema8 } from "effect";
class DoctorGitHubError2 extends Schema8.TaggedError()("DoctorGitHubError", {
  repo: Schema8.String,
  message: Schema8.String
}) {
}

class DoctorGitHub2 extends Context3.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer3.succeed(DoctorGitHub2, DoctorGitHub2.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh2(target)
  }));
}
function isRecord6(value) {
  return Predicate5.isObject(value) && !Array.isArray(value);
}
var runGhApi2 = Effect7.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect7.tryPromise({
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
  if (Result9.isFailure(parsed) || !isRecord6(parsed.success)) {
    return;
  }
  return parsed.success;
}
function parseJsonArray2(text) {
  const parsed = parseJsonc(text);
  if (Result9.isFailure(parsed) || !Array.isArray(parsed.success)) {
    return;
  }
  const items = [];
  for (const item of parsed.success) {
    items.push(item);
  }
  return items;
}
var inspectGitHubViaGh2 = Effect7.fn("inspectGitHubViaGh")(function* (target) {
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
      if (isRecord6(protObj.required_pull_request_reviews)) {
        requiresPullRequest = true;
      }
      if (isRecord6(protObj.required_status_checks)) {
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
            if (isRecord6(entry) && Predicate5.isString(entry.context)) {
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
      if (!isRecord6(summary))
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
        if (!isRecord6(rule))
          continue;
        if (rule.type === "pull_request") {
          requiresPullRequest = true;
        }
        if (rule.type === "required_status_checks" && isRecord6(rule.parameters)) {
          const rsc = rule.parameters.required_status_checks;
          if (Array.isArray(rsc)) {
            for (const entry of rsc) {
              if (isRecord6(entry) && Predicate5.isString(entry.context)) {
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
  "  effect-config [options] [dir...]",
  "  effect-config docs [options] [dir...]",
  "  effect-config checks [--base <revision>] [--all] [--list]",
  "  effect-config tsgo <args...>",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, and verify-* feature maps (works on any repo)",
  "  checks                   Run the commands in .effect-checks.json whose paths a change touches",
  "  tsgo                     Run the bundled @effect/tsgo CLI with effect-config's bundled toolchain on NODE_PATH",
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
var runCli = Effect8.fn("effect-doctor")(function* (args) {
  if (args.help) {
    yield* Console2.log(USAGE);
    return 0;
  }
  if (args.error !== undefined) {
    yield* Console2.error(`Error: ${args.error}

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
    yield* Console2.log(JSON.stringify(report, null, 2));
  } else {
    yield* Console2.log(formatReport(report));
  }
  return report.exitCode;
});
var usageError = (message) => Effect8.as(Console2.error(`Error: ${message}

${USAGE}`), 2);
function checksCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "checks")
    return;
  const place = { cwd: process.cwd(), env: process.env };
  const parsed = Result10.try(() => parseArgs({
    args,
    options: {
      base: { type: "string" },
      all: { type: "boolean", default: false },
      list: { type: "boolean", default: false }
    }
  }));
  return Result10.isSuccess(parsed) ? runChecks(place, {
    ...parsed.success.values,
    base: parsed.success.values.base
  }) : usageError(String(parsed.failure));
}
var argv = process.argv.slice(2);
if (argv[0] === "tsgo") {
  const currentEnv = process.env;
  process.exitCode = runBundledEffectTsgo({
    entryUrl: import.meta.url,
    args: argv.slice(1),
    env: currentEnv
  });
} else {
  const checks = checksCommand(argv)?.pipe(Effect8.catch((error) => Effect8.as(Console2.error(`Error: ${error.message}`), 2)));
  const runtimeLayer = Layer4.merge(DoctorFileSystem.live, DoctorGitHub2.live);
  process.exitCode = checks === undefined ? await Effect8.runPromise(runCli(parseCliArgs(argv)).pipe(Effect8.provide(runtimeLayer))) : await Effect8.runPromise(checks);
}
