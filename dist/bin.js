#!/usr/bin/env node

// src/bin.ts
import { parseArgs } from "util";
import { Console as Console10, Effect as Effect21, Layer as Layer4, Result as Result24 } from "effect";

// src/audit.ts
import { spawn as spawn2 } from "node:child_process";
import * as fs3 from "node:fs";
import * as os from "node:os";
import * as path3 from "node:path";
import { Console as Console2, Effect as Effect3, Result as Result4, Schedule, Schema as Schema3 } from "effect";

// src/checks.ts
import * as fs2 from "node:fs";
import * as path2 from "node:path";
import { Console, Effect as Effect2, Result as Result3, Schema as Schema2 } from "effect";

// src/ci.ts
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { Effect, Option, Result as Result2, Schema } from "effect";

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

// src/jsonc.ts
import { Result } from "effect";
import { Jsonc } from "effect/encoding";
function parseJsonc(input) {
  return Result.mapError(Jsonc.parse(input, { allowTrailingComma: true }), (error) => error.message);
}

// src/ci.ts
class CiError extends Schema.TaggedError()("CiError", { message: Schema.String }) {
}
var bash = (place, command, args, output) => spawnSync("bash", ["-euo", "pipefail", "-c", command, "bash", ...args], {
  cwd: place.cwd,
  env: place.env,
  encoding: "utf8",
  stdio: [output === "pipe" ? "ignore" : "inherit", output, "inherit"],
  maxBuffer: 256 * 1024 * 1024
});
var runShell = (place, command, args = []) => bash(place, command, args, "inherit").status ?? 1;
var runShellBeside = (place, command, args, output) => Effect.callback((resume) => {
  const isHeld = output === "hold";
  const child = spawn("bash", [
    "-euo",
    "pipefail",
    "-c",
    isHeld ? `exec 2>&1
${command}` : command,
    "bash",
    ...args
  ], {
    cwd: place.cwd,
    env: place.env,
    stdio: isHeld ? ["ignore", "pipe", "inherit"] : "inherit"
  });
  const chunks = [];
  child.stdout?.on("data", (chunk) => chunks.push(chunk));
  const end = (exitCode) => resume(Effect.succeed({
    exitCode,
    output: Buffer.concat(chunks).toString("utf8")
  }));
  child.on("close", (code) => end(code ?? 1));
  child.on("error", () => end(1));
  return Effect.sync(() => child.kill());
});
function readShell(place, command) {
  const ran = bash(place, command, [], "pipe");
  return ran.status === 0 ? Result2.succeed(ran.stdout) : Result2.fail(`${command}: ${ran.error?.message ?? `exit code ${ran.status ?? ran.signal}`}`);
}
function git(place, ...args) {
  const run = spawnSync("git", [...args], {
    cwd: place.cwd,
    env: gitEnvironment(place.env),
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
var PAIR = "EFFECT_TESTS_PAIR";
function pullRequestBase(place) {
  return Result2.gen(function* () {
    const event = yield* Result2.try({
      try: () => fs.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
      catch: () => "GITHUB_EVENT_PATH holds no event"
    });
    const { pull_request } = yield* Result2.mapError(Result2.flatMap(parseJsonc(event), decodePullRequest), () => "the event names no pull request");
    const parents = yield* Result2.mapError(git(place, "rev-parse", "--verify", "HEAD^2^{commit}"), () => "the checkout is not the pull request's merge with both parents (fetch-depth: 2)");
    const { sha } = pull_request.head;
    const pair = place.env[PAIR] ?? "";
    const isOwn = pair === "" ? parents.trim() === sha : pair.startsWith(`${sha} `) && (yield* git(place, "log", "-1", "--format=%P", "HEAD^2")).trim() === pair;
    if (!isOwn) {
      return yield* Result2.fail("the checked-out merge is not one of this pull request's head");
    }
    return (yield* git(place, "rev-parse", "--verify", "HEAD^1^{commit}")).trim();
  });
}
var splitNames = (output) => output.split("\x00").filter((name) => name !== "");
var listFiles = (place) => Result2.map(git(place, "ls-files", "-z", "--cached", "--others", "--exclude-standard"), splitNames);
function changedFiles(place, base) {
  return Result2.gen(function* () {
    const root = (yield* git(place, "rev-parse", "--show-toplevel")).trim();
    const here = fs.realpathSync(place.cwd);
    const differ = yield* git(place, "diff", "--name-only", "--no-renames", "--no-ext-diff", "--no-relative", "-z", base, "--");
    const added = yield* git(place, "ls-files", "--others", "--exclude-standard", "--full-name", "-z", ":/");
    return [...new Set(splitNames(`${differ}${added}`))].map((file) => path.relative(here, path.join(root, file))).sort();
  });
}
function appendToActions(place, text) {
  const file = Option.fromNullishOr(place.env["GITHUB_OUTPUT"]);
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
var forkPoint = (place, revision) => Result3.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
var branchBase = (place) => Result3.orElse(forkPoint(place, "origin/HEAD"), () => forkPoint(place, "origin/main"));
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
  return base === undefined ? branchBase(place) : forkPoint(place, base);
}
var runChecks = Effect2.fn("runChecks")(function* (place, options) {
  const file = path2.join(place.cwd, CHECKS_FILE);
  if (!fs2.existsSync(file)) {
    yield* Console.log(`No ${CHECKS_FILE}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect2.fromResult(Result3.mapError(parseChecks(fs2.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const listed = yield* Effect2.fromResult(Result3.mapError(listFiles(place), (message) => new CiError({ message })));
  const present = listed.filter((name) => fs2.existsSync(path2.join(place.cwd, name)));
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
  appendToActions(place, `checks=${JSON.stringify([...selected.reasons.keys()])}`);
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

// src/audit.ts
var LOCK = "bun.lock";
var REGISTRY_SETTINGS = [".npmrc", "bunfig.toml"];
var LEVELS = ["low", "moderate", "high", "critical"];

class AuditError extends Schema3.TaggedError()("AuditError", { message: Schema3.String }) {
}
var decodeNotices = Schema3.decodeUnknownResult(Schema3.Record(Schema3.String, Schema3.Array(Schema3.Struct({
  url: Schema3.String,
  title: Schema3.String,
  severity: Schema3.String
}))), { onExcessProperty: "ignore" });
var failed = (message) => new AuditError({ message });
var reaches = (severity, level) => {
  const rank = LEVELS.findIndex((one) => one === severity);
  return rank === -1 || rank >= LEVELS.indexOf(level);
};
var readNotices = (place, cwd, { level, retryAfter = 5000 }) => Effect3.callback((resume) => {
  const child = spawn2("bun", ["audit", "--json"], {
    cwd,
    env: place.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (text) => stdout += text);
  child.stderr.setEncoding("utf8").on("data", (text) => stderr += text);
  child.on("error", (error) => resume(Effect3.fail(failed(error.message))));
  child.on("close", () => resume(Effect3.succeed({ stdout, stderr })));
  return Effect3.sync(() => child.kill());
}).pipe(Effect3.flatMap(({ stderr, stdout }) => Effect3.fromResult(Result4.mapError(Result4.flatMap(parseJsonc(stdout), decodeNotices), () => failed(stderr.trim() || "bun audit gave no list")))), Effect3.retry({ schedule: Schedule.exponential(retryAfter, 3), times: 2 }), Effect3.map((found) => Object.entries(found).flatMap(([name, notices]) => notices.filter(({ severity }) => reaches(severity, level)).map((notice) => ({ package: name, ...notice })))));
var decodePush = Schema3.decodeUnknownResult(Schema3.Struct({ before: Schema3.String }), { onExcessProperty: "ignore" });
var findBase2 = Effect3.fnUntraced(function* (place) {
  if (isPullRequest(place)) {
    return yield* Effect3.fromResult(Result4.mapError(pullRequestBase(place), (reason) => failed(`There is no commit to compare with: ${reason}`)));
  }
  if (place.env["GITHUB_EVENT_NAME"] !== "push") {
    return Result4.getOrUndefined(branchBase(place));
  }
  const commit = (revision) => Result4.map(git(place, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`), (text) => text.trim());
  const before = yield* Effect3.try({
    try: () => fs3.readFileSync(place.env["GITHUB_EVENT_PATH"] ?? "", "utf8"),
    catch: () => failed("GITHUB_EVENT_PATH holds no event")
  }).pipe(Effect3.map((text) => Result4.flatMap(Result4.flatMap(parseJsonc(text), decodePush), ({ before: sha }) => commit(sha))));
  return Result4.getOrUndefined(Result4.orElse(before, () => commit("HEAD^1")));
});
var lockAt = (place, base) => Result4.gen(function* () {
  const listed = yield* git(place, "ls-tree", "--name-only", base, "--", LOCK);
  if (listed.trim() === "")
    return;
  return yield* git(place, "show", `${base}:./${LOCK}`);
}).pipe(Result4.mapError(failed));
var readNoticesOf = (place, lock, options) => Effect3.acquireUseRelease(Effect3.sync(() => fs3.mkdtempSync(path3.join(os.tmpdir(), "effect-config-audit-"))), (folder) => Effect3.sync(() => {
  fs3.writeFileSync(path3.join(folder, LOCK), lock);
  fs3.writeFileSync(path3.join(folder, "package.json"), "{}");
  for (const name of REGISTRY_SETTINGS) {
    const file = path3.join(place.cwd, name);
    if (fs3.existsSync(file)) {
      fs3.copyFileSync(file, path3.join(folder, name));
    }
  }
}).pipe(Effect3.andThen(readNotices(place, folder, options))), (folder) => Effect3.sync(() => fs3.rmSync(folder, { recursive: true, force: true })));
var keyOf = (notice) => `${notice.package} ${notice.url}`;
var lineOf = (notice) => `  ${notice.package}: ${notice.title} (${notice.severity}) ${notice.url}`;
var runAudit = Effect3.fn("runAudit")(function* (place, options) {
  for (const name of ["package.json", LOCK]) {
    if (!fs3.existsSync(path3.join(place.cwd, name))) {
      return yield* failed(`This folder has no ${name}, so nothing is locked`);
    }
  }
  const lock = fs3.readFileSync(path3.join(place.cwd, LOCK), "utf8");
  const base = yield* findBase2(place);
  const before = base === undefined ? lock : yield* Effect3.fromResult(lockAt(place, base));
  if (before === lock) {
    const found = yield* Effect3.result(readNotices(place, place.cwd, options));
    const why = base === undefined ? "There is no commit to compare with, so this fails for no notice" : `This change leaves ${LOCK} as it is, so it brings in no notice`;
    if (Result4.isFailure(found)) {
      yield* Console2.log(`${why}. The list can't be read now: ${found.failure.message}`);
      return 0;
    }
    yield* Console2.log([
      `${why}. Published notices about the locked packages: ${found.success.length}`,
      ...found.success.map(lineOf)
    ].join(`
`));
    return 0;
  }
  const [now, old] = yield* Effect3.all([
    readNotices(place, place.cwd, options),
    before === undefined ? Effect3.succeed([]) : readNoticesOf(place, before, options)
  ], { concurrency: 2 }).pipe(Effect3.mapError(({ message }) => failed(`This change moves ${LOCK}, and the list of notices can't be read: ${message}`)));
  const known = new Set(old.map(keyOf));
  const added = now.filter((notice) => !known.has(keyOf(notice)));
  const shared = now.filter((notice) => known.has(keyOf(notice)));
  if (shared.length > 0) {
    yield* Console2.log(["The base has these notices too:", ...shared.map(lineOf)].join(`
`));
  }
  if (added.length === 0) {
    yield* Console2.log("This change brings in no new notice.");
    return 0;
  }
  yield* Console2.error([
    "This change brings in packages with these notices:",
    ...added.map(lineOf),
    "Take a version without them. `bun audit fix` looks for one."
  ].join(`
`));
  return 1;
});

// src/boundaries.ts
import * as path6 from "node:path";
import { Effect as Effect6, Predicate as Predicate3, Result as Result6, Schema as Schema5 } from "effect";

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
import { spawn as spawn3 } from "node:child_process";
import * as fs4 from "node:fs/promises";
import * as path4 from "node:path";
import { Context, Effect as Effect4, Layer, Match, Schema as Schema4 } from "effect";
function countFindings(findings) {
  const errorCount = findings.filter(({ severity }) => severity === "error").length;
  return { errorCount, warnCount: findings.length - errorCount };
}

class DoctorFsError extends Schema4.TaggedError()("DoctorFsError", {
  path: Schema4.String,
  message: Schema4.String
}) {
}
var fsError = (filePath) => (error) => new DoctorFsError({
  path: filePath,
  message: error instanceof Error ? error.message : String(error)
});
function listGitFiles(dirPath, signal) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const proc = spawn3("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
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
    exists: (filePath) => Effect4.tryPromise({
      try: async () => {
        await fs4.access(filePath);
        return true;
      },
      catch: () => false
    }).pipe(Effect4.orElseSucceed(() => false)),
    readText: (filePath) => Effect4.tryPromise({
      try: (signal) => fs4.readFile(filePath, { encoding: "utf8", signal }),
      catch: fsError(filePath)
    }),
    listDir: (dirPath) => Effect4.tryPromise({
      try: () => fs4.readdir(dirPath),
      catch: fsError(dirPath)
    }),
    readDirEntries: (dirPath) => Effect4.tryPromise({
      try: async () => {
        const entries = await fs4.readdir(dirPath, { withFileTypes: true });
        return entries.map((entry) => ({
          name: entry.name,
          isDirectory: entry.isDirectory(),
          isSymbolicLink: entry.isSymbolicLink()
        }));
      },
      catch: fsError(dirPath)
    }),
    gitFiles: (dirPath) => Effect4.tryPromise({
      try: (signal) => listGitFiles(dirPath, signal),
      catch: () => {
        return;
      }
    }).pipe(Effect4.orElseSucceed(() => {
      return;
    })),
    resolve: (...segments) => path4.resolve(...segments)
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
import * as path5 from "node:path";
import { Effect as Effect5, Predicate as Predicate2, Result as Result5 } from "effect";
function getStringArray(value) {
  return Array.isArray(value) ? value.filter(Predicate2.isString) : [];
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
var followLink = (filePath) => Effect5.tryPromise({
  try: () => fsp.realpath(filePath),
  catch: () => {
    return;
  }
}).pipe(Effect5.orElseSucceed(() => filePath));
var followInstalled = Effect5.fnUntraced(function* (fromDir, dir, config) {
  const fsSvc = yield* DoctorFileSystem;
  const real = yield* followLink(config);
  let checkout = fromDir;
  while (checkout !== dir && !(yield* fsSvc.exists(path5.join(checkout, ".git")))) {
    checkout = path5.dirname(checkout);
  }
  let here = yield* followLink(checkout);
  let there = path5.dirname(yield* followLink(path5.join(dir, "node_modules")));
  while (here !== there && path5.basename(here) === path5.basename(there)) {
    here = path5.dirname(here);
    there = path5.dirname(there);
  }
  if (here === there || !real.startsWith(there + path5.sep))
    return real;
  const own = path5.join(here, path5.relative(there, real));
  return (yield* fsSvc.exists(own)) ? own : real;
});
var resolveTsconfigExtendsPath = Effect5.fn("resolveTsconfigExtendsPath")(function* (fromDir, specifier) {
  const fsSvc = yield* DoctorFileSystem;
  const tryCandidates = Effect5.fn("tryCandidates")(function* (basePath) {
    const candidates = basePath.endsWith(".json") ? [basePath] : [`${basePath}.json`, path5.join(basePath, "tsconfig.json"), basePath];
    for (const candidate of candidates) {
      if (yield* fsSvc.exists(candidate)) {
        return candidate;
      }
    }
    return;
  });
  const firstConfig = Effect5.fnUntraced(function* (paths) {
    for (const candidate of paths) {
      const config = yield* tryCandidates(candidate);
      if (config !== undefined)
        return config;
    }
    return;
  });
  if (specifier.startsWith(".") || path5.isAbsolute(specifier)) {
    return yield* tryCandidates(path5.resolve(fromDir, specifier));
  }
  const parts = specifier.split("/");
  const nameLength = specifier.startsWith("@") ? 2 : 1;
  const inner = parts.slice(nameLength).join("/");
  let searchDir = fromDir;
  for (;; ) {
    const pkgDir = path5.join(searchDir, "node_modules", ...parts.slice(0, nameLength));
    const pkgRaw = yield* readJsoncFile(path5.join(pkgDir, "package.json")).pipe(Effect5.orElseSucceed(() => {
      return;
    }));
    const fields = isRecord(pkgRaw) ? pkgRaw : {};
    const exported = targetsOf(exportEntries(fields["exports"]), inner === "" ? "." : `./${inner}`).filter((target) => /^\.\/.*(?<!\.[cm]?[jt]sx?)$/u.test(target));
    const byFolder = inner === "" ? getStringArray([fields["tsconfig"], "tsconfig.json"]) : [inner];
    const found = yield* firstConfig([...exported, ...byFolder].map((target) => path5.join(pkgDir, target)));
    if (found !== undefined) {
      return yield* followInstalled(fromDir, searchDir, found);
    }
    const parent = path5.dirname(searchDir);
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
      result[key] = path5.resolve(dir, folder);
    }
  }
  return result;
}
var resolveTsconfig = (tsconfigPath, visited = new Set) => Effect5.gen(function* () {
  const normalizedPath = path5.resolve(tsconfigPath);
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
  if (!isRecord(raw)) {
    return yield* new DoctorFsError({
      path: normalizedPath,
      message: "tsconfig.json root must be a JSON object"
    });
  }
  const dir = path5.dirname(normalizedPath);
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
    const parentConfig = yield* resolveTsconfig(resolvedExt, nextVisited).pipe(Effect5.orElseSucceed(() => ({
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
  if (isRecord(raw["compilerOptions"])) {
    Object.assign(mergedOptions, withAbsoluteFolders(raw["compilerOptions"], dir));
    if (raw["compilerOptions"]["paths"] !== undefined)
      pathsDir = dir;
  }
  return { compilerOptions: mergedOptions, pathsDir, unresolvedExtends };
});
var resolveTsconfigPaths = Effect5.fn("resolveTsconfigPaths")(function* (tsconfigPath) {
  const configDir = path5.dirname(path5.resolve(tsconfigPath));
  const { compilerOptions, pathsDir, unresolvedExtends } = yield* resolveTsconfig(tsconfigPath);
  const absolute = (folder, from) => path5.resolve(from, folder.replace(CONFIG_DIR, () => configDir));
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
  const result = {
    aliases,
    outDirs: [folder("outDir"), folder("declarationDir")].filter(Predicate2.isNotUndefined),
    rootDirs: rootDir === undefined ? [configDir, path5.join(configDir, "src")] : [rootDir],
    unresolvedExtends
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

class BoundaryAuditError extends Schema5.TaggedError()("BoundaryAuditError", {
  path: Schema5.String,
  message: Schema5.String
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
var walkSourceFiles = Effect6.fn("walkBoundarySourceFiles")(function* (repoDir, currentDir) {
  const fsSvc = yield* DoctorFileSystem;
  const entries = yield* fsSvc.readDirEntries(currentDir).pipe(Effect6.orElseSucceed(() => []));
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  const files = [];
  if (currentDir !== repoDir && entries.some((e) => e.name === ".git")) {
    return files;
  }
  for (const entry of sorted) {
    if (entry.isSymbolicLink)
      continue;
    const full = path6.join(currentDir, entry.name);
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
var loadRepoName = Effect6.fn("loadBoundaryRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path6.join(repoDir, "package.json");
  const textResult = yield* Effect6.result(fsSvc.readText(pkgPath));
  if (Result6.isSuccess(textResult)) {
    const parsed = parseJsonc(textResult.success);
    if (Result6.isSuccess(parsed) && isRecord(parsed.success) && Predicate3.isString(parsed.success["name"]) && parsed.success["name"].length > 0) {
      return parsed.success["name"];
    }
  }
  return path6.basename(repoDir);
});
var inspectRepoBoundaries = Effect6.fn("inspectRepoBoundaries")(function* (repoPath) {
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
  const oxlintPath = path6.join(resolvedDir, ".oxlintrc.json");
  const oxlintConfig = (yield* fsSvc.exists(oxlintPath)) ? parseJsonc(yield* fsSvc.readText(oxlintPath).pipe(Effect6.orElseSucceed(() => ""))) : undefined;
  if (oxlintConfig === undefined || Result6.isFailure(oxlintConfig) || !hasStrictBoundariesExtend(oxlintConfig.success)) {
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
    const relPosix = toPosix(path6.relative(resolvedDir, fullPath));
    if (relPosix.startsWith("oxlint/anti-slop/"))
      continue;
    const textResult = yield* Effect6.result(fsSvc.readText(fullPath));
    if (Result6.isFailure(textResult))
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
var inspectBoundaryRepositories = Effect6.fn("inspectBoundaryRepositories")(function* (dirs, options = {}) {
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
import * as fs5 from "node:fs";
import * as path7 from "node:path";
import { Console as Console3, Effect as Effect7, Result as Result7, Schema as Schema6 } from "effect";
var CHECKS_FILE2 = ".effect-checks.json";
var Globs2 = Schema6.Array(Schema6.NonEmptyString.check(Schema6.makeFilter((glob) => /^!(?!\()/u.test(glob) ? "a pattern can't start with !" : undefined)));
var ChecksConfig2 = Schema6.Struct({
  $schema: Schema6.optional(Schema6.String),
  checks: Schema6.Array(Schema6.Struct({
    name: Schema6.NonEmptyString,
    paths: Globs2,
    run: Schema6.optional(Schema6.NonEmptyString)
  })),
  ignore: Schema6.optional(Globs2)
});
var GLOBAL2 = /(?:^|\/)(?:\.github\/(?:workflows|actions)\/.+|\.cargo\/[^/]+|package\.json|bunfig\.toml|bun\.lockb?|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|pnpm-workspace\.yaml|yarn\.lock|\.npmrc|[jt]sconfig[^/]*\.json|vite\.config\.\w+|Cargo\.(?:toml|lock)|rust-toolchain(?:\.toml)?|pyproject\.toml|uv\.lock|poetry\.lock|requirements[^/]*\.txt|setup\.(?:py|cfg)|Package\.(?:swift|resolved)|go\.(?:mod|sum)|\.?mise\.toml|\.tool-versions|\.gitattributes|\.gitmodules|\.effect-checks\.json)$/u;
function matches2(globs) {
  return (file) => globs.some((glob) => path7.posix.matchesGlob(file, glob));
}
var decodeConfig2 = Schema6.decodeUnknownResult(ChecksConfig2, {
  onExcessProperty: "error"
});
function parseChecks2(text) {
  return Result7.mapError(Result7.flatMap(parseJsonc(text), (value) => Result7.mapError(decodeConfig2(value), (error) => error.message)), (message) => `${CHECKS_FILE2}: ${message}`);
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
var forkPoint2 = (place, revision) => Result7.map(git(place, "merge-base", revision, "HEAD"), (commit) => commit.trim());
var branchBase2 = (place) => Result7.orElse(forkPoint2(place, "origin/HEAD"), () => forkPoint2(place, "origin/main"));
function findBase3(place, { all, base }) {
  if (all)
    return Result7.fail("--all was given");
  if (base === undefined) {
    if (isPullRequest(place))
      return pullRequestBase(place);
    const event = place.env["GITHUB_EVENT_NAME"];
    if (event !== undefined && event !== "") {
      return Result7.fail(`a ${event} run checks everything`);
    }
  }
  return base === undefined ? branchBase2(place) : forkPoint2(place, base);
}
var runChecks2 = Effect7.fn("runChecks")(function* (place, options) {
  const file = path7.join(place.cwd, CHECKS_FILE2);
  if (!fs5.existsSync(file)) {
    yield* Console3.log(`No ${CHECKS_FILE2}, so there is nothing to run here.`);
    return 0;
  }
  const config = yield* Effect7.fromResult(Result7.mapError(parseChecks2(fs5.readFileSync(file, "utf8")), (message) => new CiError({ message })));
  const listed = yield* Effect7.fromResult(Result7.mapError(listFiles(place), (message) => new CiError({ message })));
  const present = listed.filter((name) => fs5.existsSync(path7.join(place.cwd, name)));
  const dead = findDeadGlobs2(config, present);
  if (dead.length > 0) {
    return yield* new CiError({
      message: `${CHECKS_FILE2}: ${dead.join("; ")}`
    });
  }
  const base = findBase3(place, options);
  const changed = Result7.flatMap(base, (commit) => changedFiles(place, commit));
  const selected = Result7.isSuccess(changed) ? selectChecks2(config, changed.success) : selectAll2(config, changed.failure);
  for (const { name } of config.checks) {
    const reason = selected.reasons.get(name);
    yield* Console3.log(reason === undefined ? `skip ${name}` : `run ${name}: ${reason}`);
  }
  appendToActions(place, `checks=${JSON.stringify([...selected.reasons.keys()])}`);
  if (options.list)
    return 0;
  const env = {
    ...place.env,
    BASE_SHA: selected.everything ? "" : Result7.getOrElse(base, () => "")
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

// src/docs.ts
import * as path8 from "node:path";
import { Effect as Effect8, Predicate as Predicate4, Result as Result8, Schema as Schema7 } from "effect";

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
var PositiveInt = Schema7.Int.pipe(Schema7.check(Schema7.isGreaterThan(0)));
var DocsConfigSchema = Schema7.Struct({
  maxAgentsBytes: Schema7.optional(PositiveInt),
  maxSkillBytes: Schema7.optional(PositiveInt),
  allowPublicGuides: Schema7.optional(Schema7.Boolean),
  allowedDocsSubdirs: Schema7.optional(Schema7.Array(Schema7.String)),
  ignorePaths: Schema7.optional(Schema7.Array(Schema7.String)),
  requireReferenceMetadata: Schema7.optional(Schema7.Boolean),
  allowedCopyPaths: Schema7.optional(Schema7.Array(Schema7.String)),
  temporaryPaths: Schema7.optional(Schema7.Array(Schema7.String))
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
  return relPath.split(path8.sep).join("/");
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
  const hasSource = fm["source"] !== undefined || fm["source_url"] !== undefined;
  const hasDate = fm["captured_at"] !== undefined || fm["captured"] !== undefined;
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
var loadGitPaths = Effect8.fn("loadGitPaths")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined)
    return;
  const paths = new Set;
  for (const file of gitFiles) {
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path8.posix.dirname(current);
    }
  }
  return paths;
});
var walkRepo = Effect8.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  const gitPaths = yield* loadGitPaths(repoDir);
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path8.join(repoDir, relDir);
    const entriesResult = yield* Effect8.result(fsSvc.readDirEntries(absDir));
    if (Result8.isFailure(entriesResult))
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
  const absTarget = decoded.startsWith("/") ? path8.resolve(repoDir, decoded.slice(1)) : path8.resolve(repoDir, path8.dirname(fromFileRel), decoded);
  const rel = path8.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path8.isAbsolute(rel)) {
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
var decodeJsonUnknown = Schema7.decodeUnknownResult(Schema7.fromJsonString(Schema7.Unknown), { onExcessProperty: "error" });
var loadPackageScripts = Effect8.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect8.result(fsSvc.readText(pkgJsonPath));
  if (Result8.isFailure(textResult))
    return;
  const parsed = parseJsonc(textResult.success);
  if (Result8.isFailure(parsed))
    return;
  if (!isRecord(parsed.success) || !isRecord(parsed.success["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.success["scripts"]));
});
var loadRepoName2 = Effect8.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path8.join(repoDir, "package.json");
  const textResult = yield* Effect8.result(fsSvc.readText(pkgPath));
  if (Result8.isSuccess(textResult)) {
    const parsed = decodeJsonUnknown(textResult.success);
    if (Result8.isSuccess(parsed) && isRecord(parsed.success) && Predicate4.isString(parsed.success["name"]) && parsed.success["name"].length > 0) {
      return parsed.success["name"];
    }
  }
  return path8.basename(repoDir);
});
var inspectRepoDocs = Effect8.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect8.result(fsSvc.readDirEntries(repoDir));
  if (Result8.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path8.join(repoDir, DOCS_CONFIG_FILENAME);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect8.result(fsSvc.readText(configPath));
    if (Result8.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME);
    } else {
      const parsed = decodeJsonUnknown(configText.success);
      if (Result8.isFailure(parsed)) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME} is not valid JSON: ${parsed.failure.message}`, DOCS_CONFIG_FILENAME);
      } else {
        const decoded = Schema7.decodeUnknownResult(DocsConfigSchema, {
          onExcessProperty: "error"
        })(parsed.success);
        if (Result8.isFailure(decoded)) {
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
  const readCached = Effect8.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect8.result(fsSvc.readText(path8.join(repoDir, rel)));
    if (Result8.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts(path8.join(repoDir, "package.json"));
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path8.dirname(agentsRel);
    const localScripts = dirRel === "." ? undefined : yield* loadPackageScripts(path8.join(repoDir, dirRel, "package.json"));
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
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path8.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path8.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path8.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path8.join(repoDir, "node_modules", ".bin", ref.name)));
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
      if (!groupsSkills && !(yield* fsSvc.exists(path8.join(repoDir, dirRel, "SKILL.md")))) {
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
        const base = path8.basename(featRel).toLowerCase();
        liveFeatureBasenames.set(base, featRel);
        if (!linkedInReadme.has(featRel)) {
          pushFinding("docs-orphan-feature-file", "warn", `Feature map file ${featRel} is not linked from ${readmeRel}.`, featRel);
        }
      }
    }
  }
  const reportShadow = (docRel) => {
    const base = path8.basename(docRel).toLowerCase();
    const liveFeature = liveFeatureBasenames.get(base);
    if (liveFeature === undefined)
      return false;
    pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
    return true;
  };
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length === 1) {
      if (WIP_FILENAME_RE.test(docRel)) {
        pushFinding("docs-wip-research-file", "error", `${docRel} is an ephemeral research/plan/transition doc. Graduate invariants into code, tests, docs/adr/, or verify-*/features/ and delete it.`, docRel);
      } else if (insideDocs.toLowerCase() !== "readme.md" && !reportShadow(docRel)) {
        pushFinding("docs-taxonomy-root-file", "error", `${docRel} sits at the root of docs/. Move decisions to docs/adr/, immutable external specs to docs/reference/, or product behavior to verify-*/features/ and delete it.`, docRel);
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
      if (!reportShadow(docRel)) {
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
    ...files.filter((rel) => path8.basename(rel) === "README.md"),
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
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path8.join(repoDir, targetRel)));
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
    const checkDirProvenance = Effect8.fn("checkDirProvenance")(function* (dirRel) {
      const readmeRel = `${dirRel}/README.md`;
      if (!fileSet.has(readmeRel))
        return false;
      const text = yield* readCached(readmeRel);
      return text !== undefined && hasReferenceProvenance(text);
    });
    for (const refRel of referenceFiles) {
      if (path8.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance(text))
        continue;
      let inherited = false;
      let cursor = path8.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path8.dirname(cursor);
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
var inspectDocsRepositories = Effect8.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName2(repoDir);
    const findings = yield* inspectRepoDocs(repoDir, options);
    repos.push({
      path: repoDir,
      name,
      findings,
      ...countFindings(findings)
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
import * as path14 from "node:path";
import { Effect as Effect14, Option as Option5, Predicate as Predicate10, Result as Result16 } from "effect";

// src/docs.ts
import * as path9 from "node:path";
import { Effect as Effect9, Predicate as Predicate5, Result as Result9, Schema as Schema8 } from "effect";
var DEFAULT_MAX_AGENTS_BYTES2 = 6144;
var DEFAULT_MAX_SKILL_BYTES2 = 15000;
var DOCS_CONFIG_FILENAME2 = ".effect-docs.json";
var PositiveInt2 = Schema8.Int.pipe(Schema8.check(Schema8.isGreaterThan(0)));
var DocsConfigSchema2 = Schema8.Struct({
  maxAgentsBytes: Schema8.optional(PositiveInt2),
  maxSkillBytes: Schema8.optional(PositiveInt2),
  allowPublicGuides: Schema8.optional(Schema8.Boolean),
  allowedDocsSubdirs: Schema8.optional(Schema8.Array(Schema8.String)),
  ignorePaths: Schema8.optional(Schema8.Array(Schema8.String)),
  requireReferenceMetadata: Schema8.optional(Schema8.Boolean),
  allowedCopyPaths: Schema8.optional(Schema8.Array(Schema8.String)),
  temporaryPaths: Schema8.optional(Schema8.Array(Schema8.String))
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
  return relPath.split(path9.sep).join("/");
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
  const hasSource = fm["source"] !== undefined || fm["source_url"] !== undefined;
  const hasDate = fm["captured_at"] !== undefined || fm["captured"] !== undefined;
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
var loadGitPaths2 = Effect9.fn("loadGitPaths")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const gitFiles = yield* fsSvc.gitFiles(repoDir);
  if (gitFiles === undefined)
    return;
  const paths = new Set;
  for (const file of gitFiles) {
    let current = file.normalize("NFC");
    while (current !== "." && !paths.has(current)) {
      paths.add(current);
      current = path9.posix.dirname(current);
    }
  }
  return paths;
});
var walkRepo2 = Effect9.fn("walkRepo")(function* (repoDir, ignorePrefixes) {
  const fsSvc = yield* DoctorFileSystem;
  const files = [];
  const dirs = new Set([""]);
  const stack = [""];
  const gitPaths = yield* loadGitPaths2(repoDir);
  while (stack.length > 0) {
    const relDir = stack.pop();
    if (relDir === undefined)
      break;
    const absDir = relDir.length === 0 ? repoDir : path9.join(repoDir, relDir);
    const entriesResult = yield* Effect9.result(fsSvc.readDirEntries(absDir));
    if (Result9.isFailure(entriesResult))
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
  const absTarget = decoded.startsWith("/") ? path9.resolve(repoDir, decoded.slice(1)) : path9.resolve(repoDir, path9.dirname(fromFileRel), decoded);
  const rel = path9.relative(repoDir, absTarget);
  if (rel.startsWith("..") || path9.isAbsolute(rel)) {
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
var decodeJsonUnknown2 = Schema8.decodeUnknownResult(Schema8.fromJsonString(Schema8.Unknown), { onExcessProperty: "error" });
var loadPackageScripts2 = Effect9.fn("loadPackageScripts")(function* (pkgJsonPath) {
  const fsSvc = yield* DoctorFileSystem;
  const textResult = yield* Effect9.result(fsSvc.readText(pkgJsonPath));
  if (Result9.isFailure(textResult))
    return;
  const parsed = parseJsonc(textResult.success);
  if (Result9.isFailure(parsed))
    return;
  if (!isRecord(parsed.success) || !isRecord(parsed.success["scripts"])) {
    return new Set;
  }
  return new Set(Object.keys(parsed.success["scripts"]));
});
var loadRepoName3 = Effect9.fn("loadRepoName")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const pkgPath = path9.join(repoDir, "package.json");
  const textResult = yield* Effect9.result(fsSvc.readText(pkgPath));
  if (Result9.isSuccess(textResult)) {
    const parsed = decodeJsonUnknown2(textResult.success);
    if (Result9.isSuccess(parsed) && isRecord(parsed.success) && Predicate5.isString(parsed.success["name"]) && parsed.success["name"].length > 0) {
      return parsed.success["name"];
    }
  }
  return path9.basename(repoDir);
});
var inspectRepoDocs2 = Effect9.fn("inspectRepoDocs")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const rootCheck = yield* Effect9.result(fsSvc.readDirEntries(repoDir));
  if (Result9.isFailure(rootCheck)) {
    pushFinding("docs-dir-missing", "error", `Target directory ${repoDir} does not exist or cannot be read: ${rootCheck.failure.message}`);
    return findings;
  }
  let config = {};
  const configPath = path9.join(repoDir, DOCS_CONFIG_FILENAME2);
  if (yield* fsSvc.exists(configPath)) {
    const configText = yield* Effect9.result(fsSvc.readText(configPath));
    if (Result9.isFailure(configText)) {
      pushFinding("docs-config-invalid", "error", `Failed to read ${DOCS_CONFIG_FILENAME2}: ${configText.failure.message}`, DOCS_CONFIG_FILENAME2);
    } else {
      const parsed = decodeJsonUnknown2(configText.success);
      if (Result9.isFailure(parsed)) {
        pushFinding("docs-config-invalid", "error", `${DOCS_CONFIG_FILENAME2} is not valid JSON: ${parsed.failure.message}`, DOCS_CONFIG_FILENAME2);
      } else {
        const decoded = Schema8.decodeUnknownResult(DocsConfigSchema2, {
          onExcessProperty: "error"
        })(parsed.success);
        if (Result9.isFailure(decoded)) {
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
  const readCached = Effect9.fn("readCached")(function* (rel) {
    const existing = textCache.get(rel);
    if (existing !== undefined)
      return existing;
    const res = yield* Effect9.result(fsSvc.readText(path9.join(repoDir, rel)));
    if (Result9.isFailure(res))
      return;
    textCache.set(rel, res.success);
    return res.success;
  });
  const rootScripts = yield* loadPackageScripts2(path9.join(repoDir, "package.json"));
  for (const agentsRel of agentsFiles) {
    const text = yield* readCached(agentsRel);
    if (text === undefined)
      continue;
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxAgentsBytes) {
      pushFinding("docs-agents-size", "error", `${agentsRel} is ${String(bytes)} bytes (limit ${String(maxAgentsBytes)}). Encode recurring rules in types, linters, hooks, or tests and delete the prose instead of growing AGENTS.md.`, agentsRel);
    }
    const dirRel = path9.dirname(agentsRel);
    const localScripts = dirRel === "." ? undefined : yield* loadPackageScripts2(path9.join(repoDir, dirRel, "package.json"));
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
          const isLocalFile = dirRel !== "." && (yield* fsSvc.exists(path9.join(repoDir, dirRel, ref.name))) || (yield* fsSvc.exists(path9.join(repoDir, ref.name)));
          if (isLocalFile)
            continue;
          const isLocalBin = dirRel !== "." && (yield* fsSvc.exists(path9.join(repoDir, dirRel, "node_modules", ".bin", ref.name))) || (yield* fsSvc.exists(path9.join(repoDir, "node_modules", ".bin", ref.name)));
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
      if (!groupsSkills && !(yield* fsSvc.exists(path9.join(repoDir, dirRel, "SKILL.md")))) {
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
        const base = path9.basename(featRel).toLowerCase();
        liveFeatureBasenames.set(base, featRel);
        if (!linkedInReadme.has(featRel)) {
          pushFinding("docs-orphan-feature-file", "warn", `Feature map file ${featRel} is not linked from ${readmeRel}.`, featRel);
        }
      }
    }
  }
  const reportShadow = (docRel) => {
    const base = path9.basename(docRel).toLowerCase();
    const liveFeature = liveFeatureBasenames.get(base);
    if (liveFeature === undefined)
      return false;
    pushFinding("docs-shadow-verify-feature", "error", `${docRel} duplicates live-verified feature map ${liveFeature}. Fold missing edge cases into tests or ${liveFeature} and delete ${docRel}.`, docRel);
    return true;
  };
  for (const docRel of docsFiles) {
    const insideDocs = docRel.slice("docs/".length);
    const segments = insideDocs.split("/");
    const topSegment = segments[0];
    if (segments.length === 1) {
      if (WIP_FILENAME_RE2.test(docRel)) {
        pushFinding("docs-wip-research-file", "error", `${docRel} is an ephemeral research/plan/transition doc. Graduate invariants into code, tests, docs/adr/, or verify-*/features/ and delete it.`, docRel);
      } else if (insideDocs.toLowerCase() !== "readme.md" && !reportShadow(docRel)) {
        pushFinding("docs-taxonomy-root-file", "error", `${docRel} sits at the root of docs/. Move decisions to docs/adr/, immutable external specs to docs/reference/, or product behavior to verify-*/features/ and delete it.`, docRel);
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
      if (!reportShadow(docRel)) {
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
    ...files.filter((rel) => path9.basename(rel) === "README.md"),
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
      const existsOnDisk = existsAsFile || existsAsDir || (yield* fsSvc.exists(path9.join(repoDir, targetRel)));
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
    const checkDirProvenance = Effect9.fn("checkDirProvenance")(function* (dirRel) {
      const readmeRel = `${dirRel}/README.md`;
      if (!fileSet.has(readmeRel))
        return false;
      const text = yield* readCached(readmeRel);
      return text !== undefined && hasReferenceProvenance2(text);
    });
    for (const refRel of referenceFiles) {
      if (path9.basename(refRel).toLowerCase() === "readme.md")
        continue;
      const text = yield* readCached(refRel);
      if (text !== undefined && hasReferenceProvenance2(text))
        continue;
      let inherited = false;
      let cursor = path9.dirname(refRel);
      while (cursor.startsWith("docs/reference")) {
        if (yield* checkDirProvenance(cursor)) {
          inherited = true;
          break;
        }
        if (cursor === "docs/reference")
          break;
        cursor = path9.dirname(cursor);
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
var inspectDocsRepositories2 = Effect9.fn("inspectDocsRepositories")(function* (dirs, options) {
  const fsSvc = yield* DoctorFileSystem;
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const rawDir of targets) {
    const repoDir = fsSvc.resolve(rawDir);
    const name = yield* loadRepoName3(repoDir);
    const findings = yield* inspectRepoDocs2(repoDir, options);
    repos.push({
      path: repoDir,
      name,
      findings,
      ...countFindings(findings)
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
import { spawn as spawn4 } from "node:child_process";
import { Context as Context2, Effect as Effect10, Layer as Layer2, Result as Result10, Schema as Schema9 } from "effect";

class DoctorGitHubError extends Schema9.TaggedError()("DoctorGitHubError", {
  repo: Schema9.String,
  message: Schema9.String,
  status: Schema9.optional(Schema9.Finite)
}) {
}

class DoctorGitHub extends Context2.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer2.succeed(DoctorGitHub, DoctorGitHub.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh(target)
  }));
}
var REPO_URL_RES = [
  /^(?:git\+)?https?:\/\/([^/]+)\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^(?:git\+)?ssh:\/\/git@([^/:]+)(?::\d+)?\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/u,
  /^git@([^:]+):([^/]+)\/([^/]+?)(?:\.git)?$/u
];
var SHORT_REPO_RE = /^(?:github:)?(\w[\w-]*)\/([\w.-]+)$/u;
function parseGitHubRepositoryUrl(rawUrl) {
  const trimmed = rawUrl.trim().replace(SHORT_REPO_RE, "git@github.com:$1/$2");
  for (const pattern of REPO_URL_RES) {
    const [, host, owner, repo] = pattern.exec(trimmed) ?? [];
    if (host !== undefined && owner !== undefined && repo !== undefined) {
      return { host, owner, repo };
    }
  }
  return;
}
var runGhApi = Effect10.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect10.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn4("gh", args, {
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
var HTTP_STATUS_RE = /\(HTTP (\d{3})\)/u;
var request = Effect10.fn("request")(function* (host, endpoint, schema) {
  const { exitCode, stdout, stderr } = yield* runGhApi(host, endpoint);
  if (exitCode !== 0) {
    const status = HTTP_STATUS_RE.exec(stderr)?.[1];
    return yield* new DoctorGitHubError({
      repo: endpoint,
      message: stderr.trim() || `gh api exited ${String(exitCode)}`,
      status: status === undefined ? undefined : Number(status)
    });
  }
  return yield* Schema9.decodeEffect(Schema9.fromJsonString(schema))(stdout).pipe(Effect10.mapError((error) => new DoctorGitHubError({
    repo: endpoint,
    message: `unexpected answer from ${endpoint}: ${error.message}`
  })));
});
var Checks = Schema9.Array(Schema9.Struct({ context: Schema9.String }));
var StatusChecks = Schema9.Struct({
  contexts: Schema9.optional(Schema9.Array(Schema9.String)),
  checks: Schema9.optional(Checks)
});
var Repository = Schema9.Struct({ default_branch: Schema9.String });
var Protection = Schema9.Struct({
  required_pull_request_reviews: Schema9.optional(Schema9.Unknown),
  required_status_checks: Schema9.optional(StatusChecks)
});
var Branch = Schema9.Struct({
  protection: Schema9.Struct({
    enabled: Schema9.Boolean,
    required_status_checks: Schema9.optional(StatusChecks)
  })
});
var Rules = Schema9.Array(Schema9.Struct({
  type: Schema9.String,
  parameters: Schema9.optional(Schema9.Struct({ required_status_checks: Schema9.optional(Checks) }))
}));
var listChecks = (required) => [
  ...required?.contexts ?? [],
  ...(required?.checks ?? []).map(({ context }) => context)
];
var isPlanLimit = (error) => error.status === 403 && /upgrade to github/iu.test(error.message);
var NO_CLASSIC = {
  isProtected: false,
  requiresPullRequest: false,
  checks: []
};
var readClassicProtection = Effect10.fn("readClassicProtection")(function* (host, branchPath) {
  const read = yield* Effect10.result(request(host, `${branchPath}/protection`, Protection));
  if (Result10.isSuccess(read)) {
    const protection = read.success;
    return {
      isProtected: true,
      requiresPullRequest: protection.required_pull_request_reviews !== undefined,
      checks: listChecks(protection.required_status_checks)
    };
  }
  const error = read.failure;
  if (error.status === 404 && error.message.includes("Branch not protected")) {
    return NO_CLASSIC;
  }
  if (isPlanLimit(error))
    return NO_CLASSIC;
  if (error.status !== 403 && error.status !== 404)
    return yield* error;
  const { protection } = yield* request(host, branchPath, Branch);
  return protection.enabled ? {
    isProtected: true,
    requiresPullRequest: undefined,
    checks: listChecks(protection.required_status_checks)
  } : NO_CLASSIC;
});
var RULES_PER_PAGE = 100;
var readRules = Effect10.fn("readRules")(function* (host, rulesPath) {
  const rules = [];
  for (let page = 1;; page += 1) {
    const read = yield* Effect10.result(request(host, `${rulesPath}?per_page=${String(RULES_PER_PAGE)}&page=${String(page)}`, Rules));
    if (Result10.isFailure(read)) {
      if (isPlanLimit(read.failure))
        return;
      return yield* read.failure;
    }
    rules.push(...read.success);
    if (read.success.length < RULES_PER_PAGE)
      return rules;
  }
});
var inspectGitHubViaGh = Effect10.fn("inspectGitHubViaGh")(function* (target) {
  const repoPath = `repos/${target.owner}/${target.repo}`;
  const { default_branch: defaultBranch } = yield* request(target.host, repoPath, Repository);
  const branch = encodeURIComponent(defaultBranch);
  const [classic, found] = yield* Effect10.all([
    readClassicProtection(target.host, `${repoPath}/branches/${branch}`),
    readRules(target.host, `${repoPath}/rules/branches/${branch}`)
  ], { concurrency: 2 });
  const rules = found ?? [];
  const requiresPullRequest = rules.some(({ type }) => type === "pull_request") || classic.requiresPullRequest;
  if (requiresPullRequest === undefined) {
    return yield* new DoctorGitHubError({
      repo: repoPath,
      message: `only an administrator can see whether the classic protection of \`${defaultBranch}\` requires pull requests`
    });
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset: classic.isProtected || rules.length > 0,
    requiresPullRequest,
    requiredStatusChecks: [
      ...new Set([
        ...classic.checks,
        ...rules.flatMap(({ type, parameters }) => type === "required_status_checks" ? (parameters?.required_status_checks ?? []).map(({ context }) => context) : [])
      ])
    ],
    note: found === undefined ? "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository)." : undefined
  };
});
var TS_JOB_NAME_RE = /\b(typescript|effect|verify|check|lint)\b/iu;
function fitsName(check, name) {
  const text = check.toLowerCase();
  const [first = "", ...parts] = name.toLowerCase().split("?");
  const last = parts.pop();
  if (last === undefined)
    return text === first;
  if (!text.startsWith(first))
    return false;
  let at = first.length;
  for (const part of parts) {
    const found = text.indexOf(part, at);
    if (found === -1)
      return false;
    at = found + part.length;
  }
  return text.length - last.length >= at && text.endsWith(last);
}
function findMissingTypeScriptStatusChecks(state, checkNames) {
  if (state.requiredStatusChecks.length === 0)
    return [];
  return checkNames.filter((name) => TS_JOB_NAME_RE.test(name) && !state.requiredStatusChecks.some((check) => fitsName(check, name)));
}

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

// src/toml.ts
import { Result as Result11, Schema as Schema10 } from "effect";
import * as Toml from "effect/encoding/Toml";
var runsWithBun = Schema10.is(Schema10.Struct({ bun: Schema10.Literal(true) }));
var hasMinimumReleaseAge = Schema10.is(Schema10.Struct({
  minimumReleaseAge: Schema10.Finite.check(Schema10.isGreaterThanOrEqualTo(86400))
}));
var hasPrintWidth = Schema10.is(Schema10.Struct({ printWidth: Schema10.Literal(80) }));
var hasTimeout = Schema10.is(Schema10.Struct({ timeout: Schema10.Unknown }));
var hasInstallLinker = Schema10.is(Schema10.Struct({ linker: Schema10.String }));
var TOML_LOCATION_RE = /\bat line (\d+), column (\d+)\b/u;
function extractBunfigLinker(input) {
  const parsed = Toml.parse(input);
  if (Result11.isFailure(parsed))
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
  if (Result11.isFailure(parsed)) {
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
  const installs = /^(?:install|add|use|-S[yu]*)$/u;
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
import * as path12 from "node:path";
import { Effect as Effect12, Option as Option4, Predicate as Predicate8, Result as Result15 } from "effect";

// src/tests.ts
import * as fs6 from "node:fs";
import * as os2 from "node:os";
import * as path11 from "node:path";
import { gzipSync } from "node:zlib";
import { Clock, Console as Console4, Effect as Effect11, Fiber, Option as Option2, Result as Result13, Schema as Schema11 } from "effect";

// src/junit.ts
import * as path10 from "node:path";
import { Result as Result12 } from "effect";
var TAG = /<(\/?)(testsuites?|testcase|failure|error|skipped)\b((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/gu;
var ENTITIES = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'"
};
function attribute(attributes, name) {
  return [...attributes.matchAll(/\s([\w:.-]+)="([^"]*)"/gu)].find(([, key]) => key === name)?.[2]?.replaceAll(/&(?:amp|lt|gt|quot|apos);/gu, (one) => ENTITIES[one] ?? one);
}
var failures = (attributes) => Number(attribute(attributes, "failures") ?? 0) + Number(attribute(attributes, "errors") ?? 0);
function readJunit(text, cwd, { isAbsolute, relative, sep } = path10) {
  const xml = text.replaceAll(/<!\[CDATA\[.*?\]\]>/gsu, "");
  if (!/<\/testsuites>\s*$|<testsuites\b[^>]*\/>\s*$/u.test(xml)) {
    return Result12.fail("the report of the tests has no end");
  }
  const seen = new Set;
  const failed = new Set;
  const skipped = new Set;
  const tested = new Set;
  const open = [];
  let total = 0;
  for (const [, closes, tag = "", attributes = "", empty] of xml.matchAll(TAG)) {
    if (tag === "testsuites") {
      total += failures(attributes);
      continue;
    }
    if (closes) {
      if (tag === "testsuite")
        open.pop();
      continue;
    }
    const around = open.at(-1);
    if (tag === "failure" || tag === "error" || tag === "skipped") {
      if (around !== undefined) {
        (tag === "skipped" ? skipped : failed).add(around);
      }
      continue;
    }
    const named = attribute(attributes, "file") ?? around ?? (tag === "testsuite" ? attribute(attributes, "name") : undefined);
    const file = named === undefined ? undefined : path10.posix.normalize((isAbsolute(named) ? relative(cwd, named) : named).replaceAll(sep, "/"));
    if (file !== undefined) {
      seen.add(file);
      if (tag === "testcase")
        tested.add(file);
      if (tag === "testsuite" && failures(attributes) > 0)
        failed.add(file);
    }
    if (tag === "testsuite" && !empty)
      open.push(file);
  }
  if (total > 0 && failed.size === 0) {
    return Result12.fail(`the report of the tests counts ${total} failure(s) and names no file`);
  }
  return Result12.succeed({
    passed: new Set([...seen].filter((file) => !failed.has(file))),
    failed,
    incomplete: skipped.union(seen.difference(tested))
  });
}

// src/tests.ts
var TESTS_FILE = ".effect-tests.json";
var TestsConfig = Schema11.Struct({
  $schema: Schema11.optional(Schema11.String),
  files: Globs,
  run: Schema11.NonEmptyString,
  runner: Schema11.optional(Schema11.Literals(["bun", "vitest"])),
  select: Schema11.optional(Schema11.NonEmptyString),
  also: Schema11.optional(Schema11.Record(Schema11.NonEmptyString, Schema11.NonEmptyString)),
  alsoAtOnce: Schema11.optional(Schema11.Int.check(Schema11.isGreaterThanOrEqualTo(1))),
  alsoBesideFromGiB: Schema11.optional(Schema11.Finite.check(Schema11.isGreaterThan(0))),
  daily: Schema11.optional(Schema11.Array(Schema11.NonEmptyString)),
  parts: Schema11.optional(Schema11.Record(Schema11.NonEmptyString, Globs)),
  inputs: Schema11.optional(Schema11.NonEmptyString),
  selectInputs: Schema11.optional(Schema11.Boolean),
  sameMachines: Schema11.optional(Schema11.Boolean),
  skipped: Schema11.optional(Schema11.Array(Schema11.Struct({
    files: Globs,
    on: Schema11.optional(Schema11.NonEmptyArray(Schema11.Literals(["darwin", "linux", "win32"]))),
    why: Schema11.NonEmptyString
  }))),
  unexplainedSkips: Schema11.optional(Schema11.Literals(["fail", "warn"])),
  anyProcessor: Schema11.optional(Schema11.NonEmptyString)
});
var decodeConfig3 = Schema11.decodeUnknownResult(TestsConfig, {
  onExcessProperty: "error"
});
var memoryInGiB = Effect11.sync(() => {
  const all = os2.totalmem();
  const limit = process.constrainedMemory();
  return (limit > 0 ? Math.min(limit, all) : all) / 2 ** 30;
});
var Selection = Schema11.Union([
  Schema11.Array(Schema11.String),
  Schema11.Struct({ everything: Schema11.String })
]);
var decodeSelection = Schema11.decodeUnknownResult(Selection, {
  onExcessProperty: "error"
});
var Kept = Schema11.Struct({
  head: Schema11.String,
  at: Schema11.Finite,
  ran: Schema11.optional(Schema11.String)
});
var Passed = Schema11.Struct({
  tree: Schema11.String,
  base: Schema11.optional(Schema11.String),
  head: Schema11.String,
  pair: Schema11.optional(Schema11.Array(Schema11.String)),
  system: Schema11.String,
  inputs: Schema11.String,
  passed: Schema11.Array(Schema11.String),
  kept: Schema11.optional(Schema11.Record(Schema11.String, Kept)),
  failed: Schema11.optional(Schema11.Array(Schema11.String))
});
var decodePassed = Schema11.decodeUnknownResult(Passed, {
  onExcessProperty: "error"
});
var EARLIER = "EFFECT_TESTS_EARLIER";
var RECORD = "EFFECT_TESTS_RECORD";
var SETTINGS = "EFFECT_TESTS_SETTINGS";
var LONGEST = 30 * 60 * 60 * 1000;
var REPORT = {
  bun: (file) => ["--reporter=junit", `--reporter-outfile=${file}`],
  vitest: (file, reporter) => [
    "--reporter=default",
    "--reporter=junit",
    `--outputFile.junit=${file}`,
    `--reporter=${reporter}`
  ]
};
var NO_UNCAUGHT = "no-uncaught-error";
var REPORTER = `import { writeFileSync } from "node:fs";
export default class {
  onTestRunEnd(files, errors, reason) {
    if (errors.length === 0 && reason !== "interrupted")
      writeFileSync(new URL("${NO_UNCAUGHT}", import.meta.url), "");
  }
}
`;
var failWith = (message) => new CiError({ message });
var readText = (file) => Effect11.try({
  try: () => fs6.readFileSync(file, "utf8"),
  catch: (error) => failWith(String(error))
});
var encodePassed = Schema11.encodeEffect(Schema11.fromJsonString(Passed));
var parseTests = (text) => Result13.mapError(Result13.gen(function* () {
  const value = yield* parseJsonc(text);
  const config = yield* Result13.mapError(decodeConfig3(value), (error) => error.message);
  const { also = {}, daily = [] } = config;
  const unknown = daily.find((name) => !Object.hasOwn(also, name));
  return unknown === undefined ? config : yield* Result13.fail(`"daily" names ${unknown}, which "also" lacks`);
}), (message) => `${TESTS_FILE}: ${message}`);
var listCommands = ({
  also,
  anyProcessor = "",
  inputs = "",
  run,
  select = ""
}) => [
  run,
  select,
  inputs,
  anyProcessor,
  ...Object.values(also ?? {})
];
function select(place, command, base, known, baseInputs = "") {
  if (command === undefined) {
    return { everything: `${TESTS_FILE} has no "select"` };
  }
  const selection = Result13.gen(function* () {
    const said = yield* readShell({
      ...place,
      env: { ...place.env, BASE_SHA: base, BASE_INPUTS: baseInputs }
    }, command);
    return yield* Result13.mapError(Result13.flatMap(parseJsonc(said), decodeSelection), (error) => typeof error === "string" ? error : error.message);
  });
  if (Result13.isFailure(selection)) {
    return { everything: `the selection failed: ${selection.failure}` };
  }
  const names = selection.success;
  if ("everything" in names)
    return names;
  const unknown = names.find((name) => !known.has(name));
  if (unknown !== undefined) {
    return {
      everything: `the selection names ${unknown}, which is no test here`
    };
  }
  const changed = changedFiles(place, base);
  if (Result13.isFailure(changed))
    return { everything: changed.failure };
  const missed = changed.success.find((file) => known.has(file) && !names.includes(file));
  return missed === undefined ? names : { everything: `the selection leaves out ${missed}, which changed` };
}
var REST = "rest";
function namesOf(parts, part, known) {
  const fail = (message) => Result13.fail(`${TESTS_FILE}: ${message}`);
  if (Object.hasOwn(parts, REST)) {
    return fail(`"parts" can't define "${REST}", which holds all other tests`);
  }
  const owners = new Map;
  for (const [owner, globs] of Object.entries(parts)) {
    for (const glob of globs) {
      const found = [...known].filter(matches([glob]));
      if (found.length === 0) {
        return fail(`the part "${owner}" lists ${glob}, which matches no test`);
      }
      for (const name of found) {
        const other = owners.get(name) ?? owner;
        if (other !== owner) {
          return fail(`${name} is in the parts "${other}" and "${owner}"`);
        }
        owners.set(name, owner);
      }
    }
  }
  if (part !== REST && !Object.hasOwn(parts, part)) {
    return fail(`"parts" has no "${part}"`);
  }
  return Result13.succeed(new Set([...known].filter((name) => (owners.get(name) ?? REST) === part)));
}
var comparable = ({ selectInputs = false }, { inputs, system }) => (record) => record.system === system && (record.inputs === inputs || selectInputs && !record.inputs.endsWith(`
`) && record.inputs.split(`
`, 1)[0] === inputs.split(`
`, 1)[0]);
var decodeNames = Schema11.decodeUnknownResult(Schema11.Array(Schema11.String), {
  onExcessProperty: "error"
});
function acrossProcessors(place, { anyProcessor }, { system }) {
  if (anyProcessor === undefined)
    return (record) => record;
  const platform = (name) => name.split("-", 1)[0];
  let names;
  return (record) => {
    if (record.system === system || platform(record.system) !== platform(system)) {
      return record;
    }
    names ??= new Set(Result13.getOrElse(Result13.flatMap(Result13.flatMap(readShell(place, anyProcessor), parseJsonc), decodeNames), () => []));
    const counts = (name) => names?.has(name) === true;
    return {
      ...record,
      system,
      passed: record.passed.filter(counts),
      ...record.kept && {
        kept: Object.fromEntries(Object.entries(record.kept).filter(([name]) => counts(name)))
      }
    };
  };
}
function nameContent(place, config) {
  return Result13.gen(function* () {
    const left = yield* git(place, "status", "--porcelain");
    if (left !== "") {
      return yield* Result13.fail("the checkout holds changes without a commit");
    }
    const commit = (name) => Result13.map(git(place, "rev-parse", "--verify", name), (sha) => sha.trim());
    const inputs = config.inputs === undefined ? "" : (yield* readShell(place, config.inputs)).trim();
    if (config.inputs !== undefined && inputs === "") {
      return yield* Result13.fail(`"inputs" printed nothing`);
    }
    const pair = place.env[PAIR] ?? "";
    return {
      ...pair !== "" && { pair: pair.split(" ") },
      tree: yield* commit("HEAD^{tree}"),
      base: isPullRequest(place) ? yield* commit("HEAD^1^{commit}") : undefined,
      head: yield* commit(isPullRequest(place) ? "HEAD^2^{commit}" : "HEAD^{commit}"),
      system: `${process.platform}-${process.arch}`,
      inputs: `${place.env[SETTINGS] ?? ""}
${inputs}`
    };
  });
}
var readRecords = Effect11.fnUntraced(function* (folder) {
  const names = yield* Effect11.try({
    try: () => fs6.readdirSync(folder),
    catch: (error) => failWith(String(error))
  }).pipe(Effect11.orElseSucceed(() => []));
  return yield* Effect11.forEach(names.filter((name) => name.endsWith(".json")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })), (name) => readText(path11.join(folder, name)).pipe(Effect11.flatMap((text) => Effect11.fromResult(Result13.flatMap(parseJsonc(text), decodePassed))), Effect11.option), { concurrency: 1 });
});
function rebuild(place, { base, head, pair, tree }) {
  const merge = (one, other) => Result13.map(git(place, "merge-tree", "--write-tree", one, other), (merged) => merged.trim());
  const commit = (content, ...parents) => Result13.map(git(place, "-c", "user.name=tests", "-c", "user.email=tests@localhost", "commit-tree", content, ...parents.flatMap((parent) => ["-p", parent]), "-m", "Content of an earlier run"), (sha) => sha.trim());
  return Result13.gen(function* () {
    if (base === undefined)
      return yield* Result13.fail("it has no base");
    const [first, second] = pair ?? [];
    const tested = first === undefined || second === undefined ? head : yield* commit(yield* merge(first, second), first, second);
    if ((yield* merge(base, tested)) !== tree) {
      return yield* Result13.fail("its content can't be made again");
    }
    return yield* commit(tree);
  });
}
function carry(place, config, wanted, known, { inputs }, sources) {
  const carried = new Map;
  const left = new Set(wanted);
  const refused = [];
  for (const { commit, names, record } of sources) {
    const later = refused.filter(({ head }) => Result13.isSuccess(git(place, "merge-base", "--is-ancestor", record.head, head)));
    const open = names.filter((name) => left.has(name) && !later.some((refusal) => refusal.names.has(name)));
    if (open.length === 0)
      continue;
    const from = commit();
    if (Result13.isFailure(from))
      continue;
    const since = select(place, config.select, from.success, known, record.inputs === inputs ? "" : record.inputs.slice(record.inputs.indexOf(`
`) + 1));
    const affected = "everything" in since ? known : new Set(since);
    refused.push({ head: record.head, names: affected });
    for (const name of open) {
      if (affected.has(name))
        continue;
      carried.set(name, record);
      left.delete(name);
    }
  }
  return carried;
}
var readMain = Effect11.fnUntraced(function* (place, config, folder, content, wanted, across) {
  const failed = new Set;
  const failures = [];
  const lost = yield* readText(path11.join(folder, "lost")).pipe(Effect11.option);
  const records = (yield* readRecords(folder)).map(Option2.filter((record) => record.failed !== undefined));
  if (Option2.isNone(lost) || records.some(Option2.isNone)) {
    return {
      failed,
      sources: [],
      complete: false,
      isAfterFailures: () => false,
      ran: new Map
    };
  }
  const contains = (later, earlier) => Result13.isSuccess(git(place, "merge-base", "--is-ancestor", earlier, later));
  const all = records.flatMap(Option2.toArray);
  const here = all.map(across).filter(({ head, system }) => system === content.system && contains(content.head, head));
  const usable = here.filter(comparable(config, content));
  const passes = here.flatMap(({ kept = {} }) => Object.entries(kept).flatMap(([name, { ran }]) => ran === undefined ? [] : [{ name, head: ran }]));
  for (const { head, names } of [
    ...all.map((record) => ({ head: record.head, names: record.failed ?? [] })),
    ...lost.value.split(`
`).filter((sha) => sha !== "").map((sha) => ({ head: sha, names: wanted }))
  ]) {
    if (names.length === 0)
      continue;
    const later = new Set([...new Set(passes.map((pass) => pass.head))].filter((sha) => sha !== head && contains(sha, head)));
    const answered = new Set(passes.filter((pass) => later.has(pass.head)).map(({ name }) => name));
    for (const name of names)
      if (!answered.has(name))
        failed.add(name);
    failures.push({ head, names: new Set(names), later });
  }
  const now = yield* Clock.currentTimeMillis;
  return {
    failed,
    sources: usable.map((record) => ({
      record,
      names: Object.entries(record.kept ?? {}).filter(([name, { at, ran = "" }]) => now - at < LONGEST && failures.every(({ later, names }) => !names.has(name) || later.has(ran))).map(([name]) => name),
      commit: () => Result13.succeed(record.head)
    })),
    complete: true,
    isAfterFailures: (name, commit) => failures.every(({ head, names }) => !names.has(name) || contains(commit, head)),
    ran: new Map(passes.filter(({ head, name }) => failures.every(({ later, names }) => !names.has(name) || later.has(head))).map(({ head, name }) => [name, head]).reverse())
  };
});
var plan = Effect11.fnUntraced(function* (place, config, wanted, known, content) {
  const reuses = ["pull_request", "push"].includes(place.env["GITHUB_EVENT_NAME"] ?? "");
  const folder = place.env[EARLIER] ?? "";
  if (!reuses || folder === "" || Result13.isFailure(content)) {
    return {
      run: wanted,
      same: new Set,
      ran: new Map,
      carried: new Map,
      failed: new Set,
      leftToDaily: new Set
    };
  }
  const { inputs, tree } = content.success;
  const isSame = (record) => record.tree === tree && record.inputs === inputs;
  const across = acrossProcessors(place, config, content.success);
  const earlier = (yield* readRecords(folder)).flatMap(Option2.toArray).map(across).filter(comparable(config, content.success));
  const passed = new Set(earlier.filter(isSame).flatMap((record) => record.passed).filter((name) => known.has(name)));
  const pulls = earlier.filter((record) => !isSame(record)).map((record) => ({
    record,
    names: record.passed,
    commit: () => rebuild(place, record)
  }));
  const { complete, failed, isAfterFailures, ran, sources } = isPullRequest(place) ? {
    complete: false,
    failed: new Set,
    isAfterFailures: () => true,
    ran: new Map,
    sources: []
  } : yield* readMain(place, config, path11.join(folder, "main"), content.success, wanted, across);
  const same = passed.difference(failed);
  const carried = carry(place, config, wanted.filter((name) => !same.has(name)), known, content.success, [
    ...sources,
    ...pulls.map((pull) => ({
      ...pull,
      names: pull.names.filter((name) => !failed.has(name) && isAfterFailures(name, pull.record.base ?? ""))
    }))
  ]);
  const open = wanted.filter((name) => !same.has(name) && !carried.has(name));
  const leftToDaily = new Set(complete ? open.filter((name) => config.daily?.includes(name) && !failed.has(name)) : []);
  return {
    run: open.filter((name) => !leftToDaily.has(name)),
    same,
    ran,
    carried,
    failed,
    leftToDaily
  };
});
var maySkip = ({ skipped = [] }, file) => skipped.some(({ files, on }) => matches(files)(file) && (on === undefined || on.some((system) => system === process.platform)));
var runFiles = Effect11.fnUntraced(function* (place, config, files) {
  const folder = yield* Effect11.acquireRelease(Effect11.try({
    try: () => fs6.mkdtempSync(path11.join(os2.tmpdir(), "effect-tests-")),
    catch: (error) => failWith(String(error))
  }), (made) => Effect11.sync(() => fs6.rmSync(made, { recursive: true, force: true })));
  const report = path11.join(folder, "report.xml");
  const reporter = path11.join(folder, "reporter.mjs");
  const noUncaught = path11.join(folder, NO_UNCAUGHT);
  if (config.runner === "vitest") {
    yield* Effect11.try({
      try: () => fs6.writeFileSync(reporter, REPORTER),
      catch: (error) => failWith(String(error))
    });
  }
  const { exitCode } = yield* runShellBeside(place, `${config.run} "$@"`, [
    ...REPORT[config.runner ?? "bun"](report, reporter),
    ...files.map((file) => `./${file}`)
  ], "show");
  const results = yield* readText(report).pipe(Effect11.mapError(() => "the tests left no report"), Effect11.flatMap((text) => Effect11.fromResult(readJunit(text, place.cwd))), Effect11.result);
  const unclear = {
    unexplained: [],
    passed: new Set,
    failed: files,
    exitCode: exitCode === 0 ? 1 : exitCode
  };
  if (Result13.isFailure(results)) {
    yield* Console4.error(`::error::After the tests: ${results.failure}.`);
    return unclear;
  }
  const { incomplete, passed } = results.success;
  const failed = files.filter((file) => !passed.has(file));
  if (exitCode === 0 && failed.length > 0) {
    yield* Console4.error(`::error::The test command ended with 0, but its report shows no pass for ${failed.join(", ")}.`);
    return unclear;
  }
  const mayHideError = config.runner === "vitest" && !fs6.existsSync(noUncaught);
  if (exitCode !== 0 && (failed.length === 0 || mayHideError)) {
    return unclear;
  }
  const unexplained = files.filter((file) => incomplete.has(file) && !maySkip(config, file));
  const isRefused = config.unexplainedSkips === "fail";
  if (unexplained.length > 0) {
    yield* Console4.log(`::${isRefused ? "error" : "warning"} title=Tests that did not run::These files skipped a test or hold none here: ${unexplained.join(", ")}. The tests need something that this machine lacks, or nobody meant to skip them. When that is right on ${process.platform}, give the reason under "skipped" in ${TESTS_FILE}.`);
  }
  return {
    unexplained: isRefused ? unexplained : [],
    passed: (config.sameMachines ? passed : passed.difference(incomplete)).difference(new Set(isRefused ? unexplained : [])),
    failed,
    exitCode
  };
}, Effect11.scoped);
function whyNoSecondTry(place, base, failed, before) {
  const after = git(place, "status", "--porcelain");
  if (Result13.isFailure(before) || Result13.isFailure(after)) {
    return "Git can't read the checkout";
  }
  if (before.success !== after.success) {
    return "the checkout now holds other files";
  }
  if (!isPullRequest(place))
    return;
  const changed = Result13.flatMap(base, (commit) => changedFiles(place, commit));
  if (Result13.isFailure(changed))
    return "the pull request's files are unknown";
  const own = changed.success.find((file) => failed.includes(file));
  return own === undefined ? undefined : `this pull request changes ${own}`;
}
var appendSummary = Effect11.fnUntraced(function* (place, text) {
  const file = place.env["GITHUB_STEP_SUMMARY"] ?? "";
  if (file === "")
    return;
  yield* Effect11.try({
    try: () => fs6.appendFileSync(file, `${text}
`),
    catch: (error) => failWith(String(error))
  });
});
var listNames = Effect11.fnUntraced(function* (title, names) {
  const all = [...names].sort();
  if (all.length === 0)
    return;
  yield* Console4.log(`::group::${title} (${all.length})
${all.join(`
`)}`);
  yield* Console4.log("::endgroup::");
});
var runTests = Effect11.fn("runTests")(function* (place, options) {
  const config = yield* readText(path11.join(place.cwd, TESTS_FILE)).pipe(Effect11.flatMap((text) => Effect11.fromResult(Result13.mapError(parseTests(text), failWith))));
  if (options.part !== undefined && config.runner === "vitest") {
    return yield* failWith("--part works only with Bun's runner. Vitest also runs each file whose path contains a chosen one, so a test could run in two parts");
  }
  const listed = yield* Effect11.fromResult(Result13.mapError(listFiles(place), failWith));
  const files = listed.filter(matches(config.files)).filter((file) => fs6.existsSync(path11.join(place.cwd, file))).sort();
  if (files.length === 0) {
    return yield* failWith(`${TESTS_FILE}: "files" matches no file`);
  }
  const dead = (config.skipped ?? []).flatMap((row) => row.files).find((glob) => !files.some(matches([glob])));
  if (dead !== undefined) {
    return yield* failWith(`${TESTS_FILE}: "skipped" lists ${dead}, which matches no test file`);
  }
  const also = Object.entries(config.also ?? {});
  const known = new Set([...files, ...also.map(([name]) => name)]);
  const own = options.part === undefined ? known : yield* Effect11.fromResult(Result13.mapError(namesOf(config.parts ?? {}, options.part, known), failWith));
  const base = findBase(place, options);
  const selection = Result13.isSuccess(base) ? select(place, config.select, base.success, known) : { everything: base.failure };
  const chosen = "everything" in selection ? known : new Set(selection);
  const wanted = [...own].filter((name) => chosen.has(name));
  if ("everything" in selection) {
    yield* Console4.log(`Every test is selected: ${selection.everything}.`);
  }
  const content = nameContent(place, config);
  if (Result13.isFailure(content) && isPullRequest(place)) {
    yield* Console4.log(`Every pass counts only here: ${content.failure}.`);
  }
  const { carried, failed, leftToDaily, ran, run, same } = yield* plan(place, config, wanted, known, content);
  yield* listNames("Passed on exactly this content", wanted.filter((name) => same.has(name)));
  yield* listNames("Passed for an earlier push or in a merged pull request, and the change since can't affect them", carried.keys());
  yield* listNames("Failed on main, and not passed on a later commit", failed);
  yield* listNames("Left to the daily run", leftToDaily);
  yield* listNames("To run", run);
  yield* Console4.log(`${run.length} of ${own.size} to run, ${wanted.length - run.length - leftToDaily.size} passed before, ${leftToDaily.size} left to the daily run, ${own.size - wanted.length} not affected.`);
  if (chosen.size === 0) {
    const changed = Result13.flatMap(base, (commit) => changedFiles(place, commit));
    const names = Result13.getOrElse(changed, () => []);
    const said = `No test reads what changed: ${names.slice(0, 20).join(", ") || "no file"}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`;
    yield* Console4.log(`::notice title=Nothing to test::${said}`);
    yield* appendSummary(place, `**Nothing to test:** ${said}`);
  }
  if (options.list)
    return 0;
  const passed = new Set(same);
  const kept = new Map([...carried].flatMap(([name, record]) => {
    const pass = record.kept?.[name];
    return pass === undefined ? [] : [[name, pass]];
  }));
  const inPulls = [...carried.keys()].filter((name) => !kept.has(name));
  const passesNow = Effect11.fnUntraced(function* (names, reused) {
    if (Result13.isFailure(content))
      return;
    const { head } = content.success;
    const at = yield* Clock.currentTimeMillis;
    for (const name of names) {
      kept.set(name, { head, at, ran: reused ? reused.get(name) : head });
    }
  });
  yield* passesNow(same, ran);
  if (!isPullRequest(place))
    yield* passesNow(inPulls, ran);
  const keep = Effect11.fnUntraced(function* () {
    const name = place.env[RECORD] ?? "";
    if (name === "" || Result13.isFailure(content))
      return;
    const record = yield* encodePassed({
      ...content.success,
      passed: [...passed].sort(),
      ...!isPullRequest(place) && {
        kept: Object.fromEntries(kept),
        failed: run.filter((name) => !kept.has(name))
      }
    }).pipe(Effect11.mapError((error) => failWith(error.message)));
    const packed = gzipSync(record).toString("base64");
    yield* Console4.log(`::group::Results for later runs
effect-tests-record ${name} ${packed}
::endgroup::`);
  });
  yield* keep();
  const checks = also.filter(([name]) => run.includes(name));
  const runCheck = Effect11.fnUntraced(function* ([name, command], output) {
    const title = `
${name}: ${command}`;
    if (output === "show")
      yield* Console4.log(title);
    const ended = yield* runShellBeside(place, command, [], output);
    if (output === "hold")
      yield* Console4.log(`${title}
${ended.output}`);
    if (ended.exitCode === 0) {
      passed.add(name);
      yield* passesNow([name]);
      yield* keep();
    } else
      yield* Console4.error(`${name} failed.`);
    return ended.exitCode;
  });
  const together = config.alsoAtOnce === undefined ? undefined : Effect11.forEach(checks, (check) => runCheck(check, "hold"), {
    concurrency: config.alsoAtOnce
  });
  const startsBeside = (yield* memoryInGiB) >= (config.alsoBesideFromGiB ?? 0);
  const beside = together !== undefined && startsBeside ? yield* Effect11.forkChild(together) : undefined;
  const now = run.filter((name) => files.includes(name));
  const unexplained = new Set;
  const runAllFiles = Effect11.fnUntraced(function* () {
    if (now.length === 0)
      return 0;
    const before = git(place, "status", "--porcelain");
    const first = yield* runFiles(place, config, now);
    for (const file of first.passed)
      if (known.has(file))
        passed.add(file);
    for (const file of first.unexplained)
      unexplained.add(file);
    yield* passesNow(now.filter((file) => !first.failed.includes(file) && !unexplained.has(file)));
    yield* keep();
    if (first.exitCode !== 0) {
      const again = first.failed;
      const reason = whyNoSecondTry(place, base, again, before);
      if (reason !== undefined) {
        yield* Console4.log(`::notice::No second try, because ${reason}.`);
        return first.exitCode;
      }
      yield* Console4.log(`::notice::${again.length} test file(s) failed and run once more: ${again.join(", ")}`);
      const second = yield* runFiles(place, config, again);
      for (const file of second.passed)
        if (known.has(file))
          passed.add(file);
      for (const file of second.unexplained)
        unexplained.add(file);
      yield* passesNow(again.filter((file) => !second.failed.includes(file) && !unexplained.has(file)));
      yield* keep();
      if (second.exitCode !== 0)
        return second.exitCode;
      const said = `failed, and passed on the second try: ${again.join(", ")}`;
      yield* Console4.log(`::warning title=Unreliable test::These files ${said}. The log of the first try names the failure.`);
      yield* appendSummary(place, `**Unreliable:** ${said}`);
    }
    return 0;
  });
  const ofFiles = yield* runAllFiles();
  if (together !== undefined) {
    const ofChecks = yield* beside === undefined ? together : Fiber.join(beside);
    const failure = [ofFiles, ...ofChecks].find((exitCode) => exitCode !== 0);
    if (failure !== undefined)
      return failure;
  } else {
    if (ofFiles !== 0)
      return ofFiles;
    for (const check of checks) {
      const exitCode = yield* runCheck(check, "show");
      if (exitCode !== 0)
        return exitCode;
    }
  }
  return unexplained.size > 0 ? 1 : 0;
});

// src/github-expressions.ts
import { Array as Arr, Data, Equal, Option as Option3, Predicate as Predicate6, Schema as Schema12 } from "effect";
var Value = Data.taggedEnum();
var isKnown = Value.$is("Known");
var known = (value) => Value.Known({ value });
var UNKNOWN = Value.Unknown();
var MAX_VALUES = 64;
var MAX_ROWS = 256;
var TOKEN_RE = /\s*(?:('(?:[^']|'')*')|(-?(?:0x[\da-f]+|\d+(?:\.\d+)?(?:e[+-]?\d+)?))|([a-z_][\w-]*)|(\|\||&&|[=!<>]=|[<>!()[\],.*]))/iy;
var EXPRESSION_RE = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/gu;
var Json = Schema12.fromJsonString(Schema12.Unknown);
var parseJson = Schema12.decodeUnknownOption(Json, {
  onExcessProperty: "error"
});
var printJson = Schema12.encodeUnknownOption(Json);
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
  if (context === "github" || context === "needs") {
    const values = scope.run?.[context].get(name) ?? [UNKNOWN];
    return values.map((value) => dig(value, rest));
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
    return first.map((value) => isKnown(value) ? Option3.match(parseJson(value.value), {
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
  return Option3.getOrElse(printJson(value), () => "");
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
  if (!Array.isArray(setting) && !isRecord(setting)) {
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
function readRecords2(setting, scope) {
  return evaluate(setting, scope).flatMap((value) => isKnown(value) && Array.isArray(value.value) ? value.value.filter(isRecord).map((entry) => new Map(Object.entries(entry).map(([key, item]) => [key.toLowerCase(), evaluateDeep(item, scope)]))) : []);
}
function matrixRows(strategy, scope) {
  const setting = isRecord(strategy) ? strategy["matrix"] : undefined;
  if (setting === undefined || setting === null)
    return [new Map];
  return evaluate(setting, scope).flatMap((matrix) => {
    if (!isKnown(matrix) || !isRecord(matrix.value))
      return [undefined];
    const { include, exclude, ...axes } = matrix.value;
    let rows = [new Map];
    for (const [key, setting] of Object.entries(axes)) {
      const items = evaluate(setting, scope).flatMap((value) => isKnown(value) && Array.isArray(value.value) ? value.value.map((item) => evaluateDeep(item, scope)) : [[UNKNOWN]]);
      const choices = rows.length * items.length > MAX_ROWS ? [items.flat()] : items;
      rows = rows.flatMap((row) => choices.map((choice) => new Map([...row, [key.toLowerCase(), choice]])));
    }
    const names = new Set(Object.keys(axes).map((key) => key.toLowerCase()));
    const excluded = readRecords2(exclude, scope);
    const jobs = names.size === 0 ? [] : rows.filter((row) => !excluded.some((entry) => [...entry].every(([key, item]) => Equal.equals(row.get(key), item)))).map((row) => ({ row, all: row }));
    for (const entry of readRecords2(include, scope)) {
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

// src/workflows.ts
import { Predicate as Predicate7, Result as Result14 } from "effect";
import * as Yaml from "effect/encoding/Yaml";
var SHARED_WORKFLOW_RE = /^MaxFabian25\/effect-config\/\.github\/workflows\/(effect-verify|run-tests)(?:-pairs)?\.yml@/iu;
var LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/([^/@]+)$/u;
var asFields = (value) => isRecord(value) ? value : {};
var asList = (value) => Array.isArray(value) ? value : [];
function readYaml(text) {
  const parsed = Yaml.parse(text);
  return Result14.isSuccess(parsed) && isRecord(parsed.success) ? parsed.success : undefined;
}
var readWorkflows = (texts) => new Map([...texts].flatMap(([file, text]) => {
  const workflow = readYaml(text);
  return workflow === undefined ? [] : [[file, workflow]];
}));
function readEvents(on) {
  const names = Predicate7.isString(on) ? [on] : asList(on).filter(Predicate7.isString);
  return names.length === 0 ? asFields(on) : Object.fromEntries(names.map((name) => [name, null]));
}
var readInputs = (declared, passed, scope, fallback) => {
  const given = new Map(Object.entries(asFields(passed)).map(([name, value]) => [name.toLowerCase(), value]));
  return new Map(Object.entries(asFields(declared)).map(([name, input]) => {
    const key = name.toLowerCase();
    return [
      key,
      given.has(key) ? evaluate(given.get(key), scope) : fallback(asFields(input))
    ];
  }));
};
function defaultOf(input) {
  const { default: value, type } = input;
  if (value !== undefined && value !== null)
    return value;
  if (type === "boolean")
    return false;
  return type === "number" ? 0 : "";
}

// src/self-hosted.ts
var OWN_LABEL_RE = /self-hosted/iu;
var GITHUB_LABEL_RE = /^(?:ubuntu|macos|windows)-|(?:^|[^a-z])(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
var CLOUD_LABEL_RE = /^(?:(?:blacksmith|buildjet|codspeed|depot|namespace-profile|nscloud|tenki|ubicloud|warp)-|ghcr\.io\/cirruslabs\/)/iu;
var WINDOWS_LABEL_RE = /(?<![a-z])win(?:dows)?(?![a-z])/iu;
var UNIX_LABEL_RE = /linux|ubuntu|macos|darwin/iu;
var RUNNER_VARIABLE_RE = /^CI_(?:\w+_)?RUNNER$|SELF_HOSTED/u;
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
  "dlx",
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
  "exec",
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
var BUN_BUILT_IN = new Set([
  "a",
  "build",
  "c",
  "completions",
  "config",
  "dedupe",
  "deploy",
  "discord",
  "help",
  "list",
  "login",
  "logout",
  "patch-commit",
  "prune",
  "rm",
  "test",
  "uninstall",
  "up",
  "whoami"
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
function firstFound(items, find) {
  return Effect12.gen(function* () {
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
    else if (BUILT_IN.has(name ?? "") || (runner === "bun" ? BUN_BUILT_IN : PNPM_OR_YARN_BUILT_IN).has(name ?? "") || runner === "bun" && /^(?:check|compile|fmt|lint)$/u.test(name ?? "") && args.includes("--no-script")) {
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
  const folder = path12.posix.normalize(path12.posix.join(from, to.replaceAll("\\", "/")));
  return folder.startsWith("..") ? undefined : folder;
}
function readFolder(setting, scope) {
  const [folder, ...others] = evaluate(setting ?? ".", scope);
  return folder !== undefined && isKnown(folder) && others.length === 0 ? enter(".", toText(folder.value) || ".") : undefined;
}
function readShell2(settings, scope) {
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
var findSelfHosted = Effect12.fn("findSelfHosted")(function* (tool, root, workflowTexts) {
  const fsSvc = yield* DoctorFileSystem;
  const workflows = readWorkflows(workflowTexts);
  const packages = new Map;
  const readScripts = Effect12.fnUntraced(function* (folder) {
    let current = folder;
    for (;; ) {
      const read = packages.get(current);
      if (read !== undefined)
        return { folder: current, scripts: read };
      const file = path12.join(root, current, "package.json");
      if (yield* fsSvc.exists(file)) {
        const pkg = yield* readJsoncFile(file).pipe(Effect12.orElseSucceed(() => {
          return;
        }));
        const scripts = asFields(asFields(pkg)["scripts"]);
        packages.set(current, scripts);
        return { folder: current, scripts };
      }
      if (current === ".")
        return { folder: current, scripts: {} };
      current = path12.posix.dirname(current);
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
        return Effect12.undefined;
      }
      const image = findPulledImage(command.words);
      if (image !== undefined)
        return Effect12.succeed(image);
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
  const findInWords = Effect12.fnUntraced(function* (words, folder, seen) {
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
    if (name === "effect-config" && words[1] === "tests") {
      return folder === undefined ? undefined : yield* findInTests(folder, seen);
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
        return Effect12.undefined;
      seen.add(key);
      const file = path12.posix.join(pkg.folder, "package.json");
      return through(`script \`${script}\` in ${file}`, findInScript(body, pkg.folder, seen));
    });
  });
  const findInChecks = Effect12.fnUntraced(function* (folder, seen) {
    const file = path12.posix.join(folder, CHECKS_FILE);
    if (seen.has(file))
      return;
    seen.add(file);
    const text = yield* fsSvc.readText(path12.join(root, file)).pipe(Effect12.orElseSucceed(() => ""));
    const config = parseChecks(text);
    if (Result15.isFailure(config))
      return;
    return yield* firstFound(config.success.checks, ({ name, run }) => through(`check \`${name}\` in ${file}`, findInScript(run ?? "", folder, seen)));
  });
  const findInTests = Effect12.fnUntraced(function* (folder, seen) {
    const file = path12.posix.join(folder, TESTS_FILE);
    if (seen.has(file))
      return;
    seen.add(file);
    const text = yield* fsSvc.readText(path12.join(root, file)).pipe(Effect12.orElseSucceed(() => ""));
    const config = parseTests(text);
    if (Result15.isFailure(config))
      return;
    return yield* firstFound(listCommands(config.success), (command) => through(file, findInScript(command, folder, seen)));
  });
  const searched = new Map;
  const search = Effect12.fnUntraced(function* (script, folder, shell) {
    const key = [shell, folder, script].join("\x00");
    if (!searched.has(key)) {
      searched.set(key, yield* findInScript(script, folder, new Set, shell));
    }
    return searched.get(key);
  });
  const through = (step, found) => Effect12.map(found, (result) => result === undefined ? undefined : { use: result.use, through: [...result.through, step] });
  const actions = new Map;
  const readAction = Effect12.fnUntraced(function* (folder) {
    if (actions.has(folder))
      return actions.get(folder);
    let action;
    for (const name of ["action.yaml", "action.yml"]) {
      const file = path12.join(root, folder, name);
      if (!(yield* fsSvc.exists(file)))
        continue;
      const text = yield* fsSvc.readText(file).pipe(Effect12.orElseSucceed(() => ""));
      action = asFields(readYaml(text));
    }
    actions.set(folder, action);
    return action;
  });
  const findInAction = Effect12.fnUntraced(function* (uses, passed, scope, trail) {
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
    ]) : Effect12.succeed(image);
    return yield* through(`the action ${uses}`, found);
  });
  const findInSteps = (steps, defaults, scope, trail) => firstFound(asList(steps).map(asFields), (step) => {
    if (!canRun(step["if"], scope))
      return Effect12.undefined;
    const { uses, run } = step;
    if (Predicate8.isString(uses)) {
      const image = uses.startsWith("docker://") ? describeImage(uses) : undefined;
      if (image !== undefined)
        return Effect12.succeed(image);
      const action = tool.action.exec(uses)?.[0];
      if (action !== undefined) {
        return Effect12.succeed({ use: `\`${action}\``, through: [] });
      }
      if (uses.startsWith("./")) {
        return findInAction(uses, step["with"], scope, trail);
      }
      if (!COMMAND_ACTION_RE.test(uses))
        return Effect12.undefined;
      const passed = asFields(step["with"]);
      const command = passed["command"] ?? passed["run"];
      const own = asFields(defaults.at(-1));
      const shell = readShell2([passed["shell"], own["shell"]], scope);
      if (shell === undefined)
        return Effect12.undefined;
      const folder = passed["working-directory"] ?? passed["current_path"];
      return firstFound(fillTexts(toText(command), scope), (script) => search(script, readFolder(folder, scope), shell));
    }
    if (!Predicate8.isString(run))
      return Effect12.undefined;
    const settings = (key) => [step, ...defaults.map(asFields)].map((place) => place[key]);
    const shell = readShell2(settings("shell"), scope);
    if (shell === undefined)
      return Effect12.undefined;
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
    const labels = isRecord(value.value) ? [value.value["labels"]] : asList(value.value);
    return labels.flatMap((label) => readLabels(label, scope));
  });
  const findOwnLabel = (labels) => labels.find((label) => label.startsWith("vars.") ? RUNNER_VARIABLE_RE.test(label.slice("vars.".length)) : label !== "" && !label.includes("?") && (OWN_LABEL_RE.test(label) || !(GITHUB_LABEL_RE.test(label) || CLOUD_LABEL_RE.test(label))));
  const findInSharedWorkflow = Effect12.fnUntraced(function* (name, passed, scope) {
    const own = passed["runs-on"] ?? "";
    const pullRequestRunner = findOwnLabel(readLabels(own, scope));
    const runner = pullRequestRunner ?? findOwnLabel(readLabels(passed["main-runs-on"] ?? "", scope));
    const isOpen = evaluate(own, scope).some((value) => isKnown(value) && toText(value.value) === "");
    if (runner === undefined && !isOpen)
      return;
    const folder = readFolder(passed["working-directory"], scope);
    const takesPullRequests = pullRequestRunner !== undefined || isOpen;
    const fill = (input) => Predicate8.isString(passed[input]) ? fillTexts(passed[input], scope) : [];
    const checksAfterTests = fill("after-tests-command").some((command) => command !== "");
    const scripts = [
      "setup-command",
      "check-command",
      "pull-request-first-command",
      "pull-request-command",
      "test-command",
      "pull-request-test-command",
      "after-tests-setup-command",
      "after-tests-command"
    ].flatMap((input) => (takesPullRequests || !input.startsWith("pull-request-")) && (checksAfterTests || input !== "after-tests-setup-command") ? fill(input) : []);
    if (name === "run-tests") {
      for (const groups of evaluate(passed["pull-request-test-groups"], scope)) {
        const listed = isKnown(groups) ? parseJson(groups.value) : Option4.none();
        scripts.push(...asList(Option4.getOrUndefined(listed)).map((group) => toText(asFields(group)["run"])));
      }
    } else {
      scripts.push("bun install", "effect-config checks", "effect-config tests");
      if (canRun(passed["run-format"], scope)) {
        scripts.push("bun run format:check");
      }
    }
    const found = yield* firstFound(scripts, (script) => search(script, folder));
    return found && { ...found, runner: runner ?? "vars.CI_RUNNER" };
  });
  const findInJob = (workflow, job, inputs, trail) => {
    const outer = { inputs, matrix: undefined };
    if (!canRun(job["if"], outer))
      return Effect12.undefined;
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
          return Effect12.undefined;
        }
        const passed = readInputs(asFields(readEvents(called["on"])["workflow_call"])["inputs"], job["with"], scope, (input) => [known(defaultOf(input))]);
        return firstFound(Object.entries(asFields(called["jobs"])), ([id, inner]) => Effect12.map(findInJob(called, asFields(inner), passed, [...trail, file]), (found) => found && {
          ...found,
          through: [...found.through, `job \`${id}\` of ${file}`]
        }));
      }
      const labels = readLabels(job["runs-on"], scope);
      const runner = findOwnLabel(labels);
      if (runner === undefined)
        return Effect12.undefined;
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
      ]).map((place) => isRecord(place) ? place["image"] : place).flatMap((name) => fillTexts(toText(name), scope)).map(describeImage).find((use) => use !== undefined);
      return image === undefined ? Effect12.map(findInSteps(job["steps"], defaults, scope, []), (found) => found && { ...found, runner }) : Effect12.succeed({ ...image, runner });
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

// src/workflow-checks.ts
import { Predicate as Predicate9 } from "effect";
var SHARED_CHECKS = new Map([
  ["effect-verify", "Effect verify"],
  ["run-tests", "Test"]
]);
var EVENTS = new Map([
  [
    "pull_request",
    new Map([
      ["event_name", [known("pull_request")]],
      ["ref", [known("refs/pull/1/merge")]]
    ])
  ],
  ["merge_group", new Map([["event_name", [known("merge_group")]]])]
]);
function matrixSuffix(strategy, matrix) {
  if (matrix === undefined)
    return " (?)";
  if (matrix.size === 0)
    return "";
  const { include, exclude: _, ...axes } = asFields(strategy["matrix"]);
  if (include !== undefined && Object.keys(axes).length > 0)
    return " (?)";
  const values = [...matrix.values()].map(([value, ...others]) => value !== undefined && isKnown(value) && others.length === 0 && !Predicate9.isObjectOrArray(value.value) ? toText(value.value) : "?").filter((value) => value !== "");
  return values.length === 0 ? "" : ` (${values.join(", ")})`;
}
var cutName = (name) => name.length > 100 ? `${name.slice(0, 97)}...` : name;
var SKIPPED = [known({ result: "skipped" })];
var RUNS_ANYWAY_RE = /\b(?:always|cancelled|failure)\s*\(/iu;
function findSkipped(jobs, context, github) {
  const skipped = new Map;
  const behind = new Set;
  const isBehind = (job) => [job["needs"]].flat().some((id) => behind.has(toText(id).toLowerCase()));
  const isSkipped = (job) => isBehind(job) && !RUNS_ANYWAY_RE.test(toText(job["if"])) || !canRun(job["if"], {
    ...context,
    matrix: undefined,
    run: { github, needs: skipped }
  });
  for (let size = -1;size !== skipped.size + behind.size; ) {
    size = skipped.size + behind.size;
    for (const [id, value] of Object.entries(jobs)) {
      const job = asFields(value);
      const isLeftOut = isSkipped(job);
      if (isLeftOut)
        skipped.set(id.toLowerCase(), SKIPPED);
      if (isLeftOut || isBehind(job))
        behind.add(id.toLowerCase());
    }
  }
  return skipped;
}
function pullRequestChecks(workflowTexts) {
  const workflows = readWorkflows(workflowTexts);
  const readJobs = (workflow, inputs, github, trail) => {
    const jobs = asFields(workflow["jobs"]);
    const needs = findSkipped(jobs, { inputs }, github);
    const outer = { inputs, matrix: undefined, run: { github, needs } };
    return Object.entries(jobs).flatMap(([id, value]) => {
      if (needs.has(id.toLowerCase()))
        return [];
      const job = asFields(value);
      if (job["continue-on-error"] === true)
        return [];
      const strategy = asFields(job["strategy"]);
      return matrixRows(strategy, outer).flatMap((matrix) => {
        const scope = { ...outer, matrix };
        const setting = toText(job["name"]);
        const names = setting.includes("${{") ? fillTexts(setting, scope) : [cutName(`${setting || id}${matrixSuffix(strategy, matrix)}`)];
        const { uses } = job;
        if (!Predicate9.isString(uses))
          return names;
        const inner = readCalled(uses, job["with"], scope, github, trail);
        return names.flatMap((name) => inner.map((check) => `${name} / ${check}`));
      });
    });
  };
  const readCalled = (uses, passed, scope, github, trail) => {
    const shared = SHARED_WORKFLOW_RE.exec(uses)?.[1]?.toLowerCase() ?? "";
    const file = LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? "";
    if (trail.includes(file))
      return [];
    const called = workflows.get(file);
    if (called === undefined)
      return [SHARED_CHECKS.get(shared) ?? "?"];
    const inputs = readInputs(asFields(readEvents(called["on"])["workflow_call"])["inputs"], passed, scope, (input) => evaluate(defaultOf(input), scope));
    return readJobs(called, inputs, github, [...trail, file]);
  };
  const checks = [...workflows].flatMap(([file, workflow]) => Object.keys(readEvents(workflow["on"])).flatMap((event) => {
    const github = EVENTS.get(event);
    return github === undefined ? [] : readJobs(workflow, undefined, github, [file]);
  }));
  return [...new Set(checks)];
}

// src/workspaces.ts
import * as path13 from "node:path";
import { Effect as Effect13 } from "effect";
import * as Yaml2 from "effect/encoding/Yaml";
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
var readPnpmWorkspace = Effect13.fn("readPnpmWorkspace")(function* (root) {
  const fsSvc = yield* DoctorFileSystem;
  const file = path13.join(root, "pnpm-workspace.yaml");
  if (!(yield* fsSvc.exists(file)))
    return {};
  const settings = yield* Effect13.fromResult(Yaml2.parse(yield* fsSvc.readText(file))).pipe(Effect13.mapError(({ message }) => new DoctorFsError({ path: file, message: `Invalid YAML: ${message}` })));
  return isRecord(settings) ? settings : {};
});
var findWorkspaceFolders = Effect13.fn("findWorkspaceFolders")(function* (root, patterns, onPassedOver = () => {
  return;
}) {
  const fsSvc = yield* DoctorFileSystem;
  const given = patterns.map((pattern) => pattern.trim());
  const wanted = given.filter((pattern) => !pattern.startsWith("!")).map(normPosix);
  const unwanted = given.filter((pattern) => pattern.startsWith("!")).map((pattern) => normPosix(pattern.slice(1)));
  const fits = (folder, pattern) => folder === pattern || path13.posix.matchesGlob(folder, pattern) || pattern.endsWith("/**") && path13.posix.matchesGlob(folder, pattern.slice(0, -3));
  const found = new Set;
  const walk = (folder, pattern, depth) => Effect13.gen(function* () {
    const isWanted = folder !== "" && folder !== "." && fits(folder, pattern) && !unwanted.some((other) => fits(folder, other));
    const isPackage = isWanted && (yield* fsSvc.exists(path13.join(root, folder, "package.json")));
    if (isPackage)
      found.add(folder);
    const isPassedOver = isWanted && !isPackage;
    if (isPassedOver && depth === 0)
      onPassedOver(folder);
    if (depth === 0)
      return;
    const isDeep = depth === Number.POSITIVE_INFINITY;
    const noEntries = [];
    const entries = yield* fsSvc.readDirEntries(path13.join(root, folder)).pipe(Effect13.orElseSucceed(() => {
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

// src/doctor.ts
var INDEPENDENT_EFFECT_PACKAGES = new Set([
  "@effect/tsgo",
  "@effect/language-service",
  "@effect/build-utils",
  "@effect/docgen"
]);
var RETIRED_EFFECT_UI_PACKAGES = new Set([
  "@effect/ui",
  "@effect/ui-kit"
]);
var LINT_TOOLCHAIN_PACKAGES = new Set([
  "@effect/tsgo",
  "oxlint",
  "oxlint-tsgolint",
  "@oxlint/plugins"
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
var DOCKERFILE_FROM_BUN_RE = /^\s*FROM\s+(?:--\S+\s+)*(?:docker\.io\/)?oven\/bun(?::([^\s@]+)|(?=\s|$))/iu;
var BUN_IMAGE_TAG_SEMVER_RE = /^(\d+\.\d+\.\d+)(?:-(?:slim|debian|alpine|distroless))?$/u;
var RETIRED_EFFECT_UI_TARBALL_RE = /pkg\.pr\.new\/Effect-TS\/ui\b/u;
var RETIRED_EFFECT_UI_AGENTS_MD_RE = /node_modules\/@effect\/ui(?:-kit)?\/AGENTS\.md\b/u;
var JS_LANGUAGE_BOUNDARY_GLOB_RE = /^(?:\*\*\/)?(?:\*\.)?(?:m?js|cjs|jsx)$|^\*\*\/\*\.(?:m?js|cjs|jsx)$|^\*\.(?:m?js|cjs|jsx)$/u;
function getStringMap(value) {
  const result = {};
  if (!isRecord(value))
    return result;
  for (const [key, entry] of Object.entries(value)) {
    if (Predicate10.isString(entry)) {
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
    if (fromMatch === null)
      continue;
    const resolved = (fromMatch[1] ?? "latest").replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/gu, (full, name) => args.get(name) ?? full);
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
var EFFECT_TSGO_COMMANDS = {
  tsc: /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:tsc|tsrs)(?:@[^\s]+)?\b/u,
  oxlint: /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:--tsrs-lint(?:=[^\s]+)?\s+)?oxlint\b/u,
  patch: /\b(?:effect-tsgo|effect-config\s+tsgo)\s+patch\b/u
};
function hasCombinedTypeCheck(text) {
  const unfolded = text.replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (EFFECT_TSGO_COMMANDS.oxlint.test(segment) && /(?:^|\s)--type-aware(?:\s|$)/u.test(segment) && /(?:^|\s)--type-check(?:\s|$)/u.test(segment)) {
      return true;
    }
  }
  return false;
}
function hasEffectTsgoCommand(text, subcommand) {
  return EFFECT_TSGO_COMMANDS[subcommand].test(text);
}
function isCoReleasedEffectPackage(pkgName) {
  if (pkgName === "effect")
    return true;
  if (!pkgName.startsWith("@effect/"))
    return false;
  return !INDEPENDENT_EFFECT_PACKAGES.has(pkgName);
}
function isRuleDisabled(value) {
  const level = Array.isArray(value) ? value[0] : value;
  return level === "off" || level === "allow" || level === 0;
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
function extractUpstreamTsgolintVersions(raw) {
  if (!isRecord(raw) || !isRecord(raw["components"]))
    return;
  const tsgolint = raw["components"]["oxlint-tsgolint"];
  if (!isRecord(tsgolint))
    return;
  const versions = Object.keys(tsgolint);
  return versions.length > 0 ? versions : undefined;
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
var readCatalogs = (holders) => new Map(holders.filter(isRecord).flatMap(({ catalog, catalogs }) => [
  ...isRecord(catalog) ? [["catalog:", getStringMap(catalog)]] : [],
  ...Object.entries(isRecord(catalogs) ? catalogs : {}).map(([name, versions]) => [`catalog:${name}`, getStringMap(versions)])
]));
var readPackageJson = Effect14.fn("readPackageJson")(function* (filePath) {
  const raw = yield* readJsoncFile(filePath);
  if (!isRecord(raw)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: "package.json root must be a JSON object"
    });
  }
  let repositoryUrl;
  if (Predicate10.isString(raw.repository)) {
    repositoryUrl = raw.repository;
  } else if (isRecord(raw.repository) && Predicate10.isString(raw.repository.url)) {
    repositoryUrl = raw.repository.url;
  }
  const info = {
    filePath,
    name: Predicate10.isString(raw.name) ? raw.name : path14.basename(path14.dirname(filePath)),
    packageManager: Predicate10.isString(raw.packageManager) ? raw.packageManager : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces: readWorkspacePatterns(raw),
    catalogs: readCatalogs([raw, raw.workspaces])
  };
  return info;
});
function resolveCatalogs(pkg, catalogs) {
  const resolve = (deps) => Object.fromEntries(Object.entries(deps).map(([name, spec]) => [
    name,
    catalogs.get(spec.trim())?.[name] ?? spec
  ]));
  return {
    ...pkg,
    dependencies: resolve(pkg.dependencies),
    devDependencies: resolve(pkg.devDependencies)
  };
}
function findEffectLanguageServicePlugin(compilerOptions) {
  const plugins = compilerOptions.plugins;
  if (!Array.isArray(plugins))
    return;
  for (const entry of plugins) {
    if (isRecord(entry) && entry.name === "@effect/language-service") {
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
var findSupportedTsgolintVersions = Effect14.fn("findSupportedTsgolintVersions")(function* (repoDir, declaredTsgoVersion) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0;depth < 6; depth += 1) {
    const pkgPath = path14.join(searchDir, "node_modules", "@effect", "tsgo", "package.json");
    if (yield* fsSvc.exists(pkgPath)) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(Effect14.orElseSucceed(() => {
        return;
      }));
      if (isRecord(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const platformDir = path14.join(searchDir, "node_modules", "@effect", `tsgo-${process.platform}-${process.arch}`);
        const platformPkgPath = path14.join(platformDir, "package.json");
        const upstreamPath = path14.join(platformDir, "lib", "upstream.json");
        if ((yield* fsSvc.exists(platformPkgPath)) && (yield* fsSvc.exists(upstreamPath))) {
          const platformPkgRaw = yield* readJsoncFile(platformPkgPath).pipe(Effect14.orElseSucceed(() => {
            return;
          }));
          if (isRecord(platformPkgRaw) && platformPkgRaw.version === declaredTsgoVersion) {
            const upstreamRaw = yield* readJsoncFile(upstreamPath).pipe(Effect14.orElseSucceed(() => {
              return;
            }));
            const fromUpstream = extractUpstreamTsgolintVersions(upstreamRaw);
            if (fromUpstream !== undefined) {
              return fromUpstream;
            }
          }
        }
        const bundlePath = path14.join(searchDir, "node_modules", "@effect", "tsgo", "dist", "effect-tsgo.cjs");
        if (yield* fsSvc.exists(bundlePath)) {
          const bundleText = yield* fsSvc.readText(bundlePath).pipe(Effect14.orElseSucceed(() => ""));
          const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
          if (extracted !== undefined) {
            return extracted;
          }
        }
      }
    }
    const parent = path14.dirname(searchDir);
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
var RELEVANT_IMPORT_HINT_RE = /vite|virtual:|effect\/ui|@effect\/ui/u;
function mayContainRelevantImport(sourceText) {
  if (RELEVANT_IMPORT_HINT_RE.test(sourceText))
    return true;
  if (!sourceText.includes("\\"))
    return false;
  return RELEVANT_IMPORT_HINT_RE.test(sourceText.replace(/\\(?:\r\n|\r|\n)?/gu, ""));
}
function extractImportedSpecifiers(source, file = "source.ts") {
  return extractModuleImports(source, file).map(({ specifier }) => specifier);
}
var findFiles = Effect14.fn("findFiles")(function* (roots, options) {
  const fsSvc = yield* DoctorFileSystem;
  const found = [];
  const walk = (currentDir, depth) => Effect14.gen(function* () {
    if (depth > options.maxDepth)
      return;
    const emptyEntries = [];
    const entries = yield* fsSvc.readDirEntries(currentDir).pipe(Effect14.orElseSucceed(() => emptyEntries));
    if (options.skipNestedCheckouts === true && depth > 0 && entries.some(({ name }) => name === ".git")) {
      return;
    }
    for (const { name, isDirectory, isSymbolicLink } of entries) {
      if (name.startsWith(".") || options.skip(name))
        continue;
      const fullPath = path14.join(currentDir, name);
      if (!isDirectory && options.matches(name)) {
        found.push(fullPath);
      } else if (isDirectory || isSymbolicLink) {
        yield* walk(fullPath, depth + 1);
      }
    }
  });
  for (const root of roots)
    yield* walk(root, 0);
  return found.sort();
});
var NON_SOURCE_FOLDERS = new Set([
  "node_modules",
  "dist",
  "out",
  "build",
  "tests",
  "test",
  "__tests__"
]);
var findSourceFilesForViteBoundary = (pkgDir) => findFiles(["src", "server", "ui"].map((name) => path14.join(pkgDir, name)), {
  maxDepth: 6,
  skip: (name) => NON_SOURCE_FOLDERS.has(name) || name.startsWith("dist-"),
  matches: (name) => SOURCE_FILE_EXT_RE.test(name)
}).pipe(Effect14.map((files) => files.filter((file) => !TEST_OR_DTS_FILE_RE.test(file))));
function removeCommentLines(text) {
  return text.replace(/^[ \t]*#.*\n?/gmu, "");
}
function findProductionBunInstallsWithoutIgnoreScripts(text) {
  const unfolded = removeCommentLines(text).replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (PRODUCTION_BUN_INSTALL_RE.test(segment) && !/--ignore-scripts\b/u.test(segment)) {
      return true;
    }
  }
  return false;
}
var findDockerfiles = (rootDir) => findFiles([rootDir], {
  maxDepth: 3,
  skip: (name) => ["node_modules", "dist", "out"].includes(name),
  matches: (name) => name === "Dockerfile" || name.startsWith("Dockerfile."),
  skipNestedCheckouts: true
});
var findUntypedJsTests = (repoDir) => findFiles(["tests", "test"].map((name) => path14.join(repoDir, name)), {
  maxDepth: 4,
  skip: (name) => name === "node_modules",
  matches: (name) => UNTYPED_JS_TEST_RE.test(name)
}).pipe(Effect14.map((files) => files.map((file) => path14.relative(repoDir, file))));
var SCRIPT_CALL_RE = /(?<![\w.@-])(?=((?:bun|npm|pnpm|yarn)[ \t]+[^\n;&|<>()\]},"'`#]+))/gu;
function expandScriptCommands(text, scripts, home) {
  const seen = new Set;
  const parts = [text];
  const queue = [
    text.replace(/^[ \t]*(?:-[ \t]+)?name:.*$/gmu, "")
  ];
  for (let next = queue.shift();next !== undefined; next = queue.shift()) {
    const unfolded = next.replace(/\\\r?\n/gu, " ").replace(/\b((?:bun|npm|pnpm|yarn)\s+run(?:-script)?)\s+/gu, "$1 ");
    for (const [, command = ""] of unfolded.matchAll(SCRIPT_CALL_RE)) {
      const call = readScriptCall(command.trim().split(/\s+/u));
      if (call === undefined)
        continue;
      const folder = path14.posix.join(call.folder ?? ".", "/");
      if (folder !== "./" && folder !== path14.posix.join(home, "/"))
        continue;
      for (const name of call.names) {
        const body = scripts[name];
        if (body === undefined || seen.has(name))
          continue;
        seen.add(name);
        parts.push(body);
        queue.push(body);
      }
    }
  }
  return parts.join(`
`);
}
var GIT_ORIGIN_URL_RE = /\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(\S+)\s*$/mu;
var readGitOriginUrl = Effect14.fn("readGitOriginUrl")(function* (repoDir) {
  const fsSvc = yield* DoctorFileSystem;
  const read = (...segments) => fsSvc.readText(path14.resolve(...segments)).pipe(Effect14.orElseSucceed(() => ""));
  for (const dir of [repoDir, path14.dirname(repoDir)]) {
    const link = /^gitdir:\s*(.+)/u.exec(yield* read(dir, ".git"));
    const gitDir = path14.resolve(dir, link?.[1]?.trim() ?? ".git");
    const commonDir = (yield* read(gitDir, "commondir")).trim();
    const match = GIT_ORIGIN_URL_RE.exec(yield* read(gitDir, commonDir, "config"));
    if (match?.[1] !== undefined)
      return match[1];
  }
  return;
});
var inspectRepository = Effect14.fn("inspectRepository")(function* (rawDir, options) {
  const fsSvc = yield* DoctorFileSystem;
  const repoDir = fsSvc.resolve(rawDir);
  const findings = [];
  const pushFinding = (code, severity, message, file) => {
    findings.push({ code, severity, message, file });
  };
  const pkgPath = path14.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding("package-json-missing", "error", `No package.json found in ${repoDir}`, "package.json");
    return {
      path: repoDir,
      name: path14.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const rootPkgResult = yield* Effect14.result(readPackageJson(pkgPath));
  if (Result16.isFailure(rootPkgResult)) {
    pushFinding("package-json-invalid", "error", rootPkgResult.failure.message, "package.json");
    return {
      path: repoDir,
      name: path14.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0
    };
  }
  const pnpmResult = yield* Effect14.result(readPnpmWorkspace(repoDir));
  if (Result16.isFailure(pnpmResult)) {
    pushFinding("pnpm-workspace-invalid", "error", pnpmResult.failure.message, "pnpm-workspace.yaml");
  }
  const pnpm = Result16.isSuccess(pnpmResult) ? pnpmResult.success : {};
  const catalogs = new Map([
    ...readCatalogs([pnpm]),
    ...rootPkgResult.success.catalogs
  ]);
  const byDefault = catalogs.get("catalog:") ?? catalogs.get("catalog:default");
  if (byDefault !== undefined) {
    catalogs.set("catalog:", byDefault).set("catalog:default", byDefault);
  }
  const rootPkg = resolveCatalogs(rootPkgResult.success, catalogs);
  const workspacePkgs = [];
  for (const folder of yield* findWorkspaceFolders(repoDir, [
    ...rootPkg.workspaces,
    ...getStringArray(pnpm["packages"])
  ])) {
    const file = path14.join(folder, "package.json");
    const result = yield* Effect14.result(readPackageJson(path14.join(repoDir, file)));
    if (Result16.isSuccess(result)) {
      workspacePkgs.push(resolveCatalogs(result.success, catalogs));
    } else {
      pushFinding("package-json-invalid", "error", result.failure.message, file);
    }
  }
  const allPkgs = [rootPkg, ...workspacePkgs];
  const effectVersions = new Map;
  const allDepsFlat = {};
  for (const pkg of allPkgs) {
    const relFile = path14.relative(repoDir, pkg.filePath);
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
      if (LINT_TOOLCHAIN_PACKAGES.has(depName) && !isExactSemver(spec)) {
        pushFinding("lint-pin-range", "error", `${depName} uses "${spec}"; pin lint/compiler toolchain packages to exact versions.`, relFile);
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
  const parentDir = path14.dirname(repoDir);
  const parentHasGit = parentDir !== repoDir && (yield* fsSvc.exists(path14.join(parentDir, ".git")));
  const hasEffectConfig = allDepsFlat["effect-config"] !== undefined;
  const hasTsgo = tsgoVersion !== undefined || hasEffectConfig;
  const hasOxlint = oxlintVersion !== undefined || hasEffectConfig;
  const hasOwnGit = yield* fsSvc.exists(path14.join(repoDir, ".git"));
  const scanRoot = parentHasGit && !hasOwnGit ? parentDir : repoDir;
  const repoDockerfiles = yield* findDockerfiles(scanRoot);
  const isBunProject = rootPkg.packageManager !== undefined && rootPkg.packageManager.startsWith("bun@") || (yield* fsSvc.exists(path14.join(repoDir, "bun.lock")));
  let bunfigLinker;
  if (isBunProject) {
    const bunfigPath = path14.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding("bunfig-missing", "error", "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.", "bunfig.toml");
    } else {
      const bunfigText = yield* fsSvc.readText(bunfigPath).pipe(Effect14.orElseSucceed(() => ""));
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
        const relFile = path14.relative(repoDir, pkg.filePath);
        const typesBun = pkg.devDependencies["@types/bun"] ?? pkg.dependencies["@types/bun"];
        if (typesBun !== undefined && typesBun.trim() !== bunVersion) {
          pushFinding("bun-types-mismatch", "error", `@types/bun (${typesBun}) does not match packageManager bun@${bunVersion}. Pin both to ${bunVersion}.`, relFile);
        }
      }
      for (const dockerfilePath of repoDockerfiles) {
        const dfText = yield* fsSvc.readText(dockerfilePath).pipe(Effect14.orElseSucceed(() => ""));
        const relFile = path14.relative(repoDir, dockerfilePath);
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
    const pkgDir = path14.dirname(pkg.filePath);
    let viteConfigPath;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path14.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers = viteConfigPath !== undefined ? extractImportedSpecifiers(yield* fsSvc.readText(viteConfigPath).pipe(Effect14.orElseSucceed(() => "")), viteConfigPath) : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc.readText(fullPath).pipe(Effect14.orElseSucceed(() => ""));
      if (!mayContainRelevantImport(sourceText)) {
        continue;
      }
      sourceFiles.push({
        fullPath,
        specifiers: extractImportedSpecifiers(sourceText, fullPath)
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
  const tsconfigPath = path14.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* Effect14.result(resolveTsconfig(tsconfigPath));
    if (Result16.isFailure(resolvedResult)) {
      pushFinding("tsconfig-invalid", "error", resolvedResult.failure.message, "tsconfig.json");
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
  const oxlintPath = path14.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* Effect14.result(readJsoncFile(oxlintPath));
    if (Result16.isFailure(oxlintResult)) {
      pushFinding("oxlint-config-invalid", "error", oxlintResult.failure.message, ".oxlintrc.json");
    } else if (isRecord(oxlintResult.success)) {
      const cfg = oxlintResult.success;
      if (isRecord(cfg.rules)) {
        if (isRuleDisabled(cfg.rules["effecttsgo/experimental-api-usage"])) {
          pushFinding("oxlint-disabled-experimental-api", "error", "Do not disable `effecttsgo/experimental-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedExperimentalApis` in tsconfig.json.", ".oxlintrc.json");
        }
        if (isRuleDisabled(cfg.rules["effecttsgo/unstable-api-usage"])) {
          pushFinding("oxlint-disabled-unstable-api", "error", "Do not disable `effecttsgo/unstable-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedUnstableApis` in tsconfig.json.", ".oxlintrc.json");
        }
      }
      if (Array.isArray(cfg.overrides)) {
        for (const override of cfg.overrides) {
          if (!isRecord(override))
            continue;
          const files = getStringArray(override.files);
          const disallowed = files.filter((glob) => !isJsBoundaryGlob(glob));
          if (disallowed.length > 0) {
            const overrideRules = isRecord(override.rules) ? Object.values(override.rules) : [];
            const disablesAnyRule = overrideRules.some((value) => isRuleDisabled(value));
            if (disablesAnyRule) {
              pushFinding("oxlint-grandfathering-override", "error", `Per-file or TypeScript grandfathering override detected in .oxlintrc.json (${disallowed.join(", ")}). Only narrow JS/MJS language-boundary overrides or tightening-only overrides are allowed.`, ".oxlintrc.json");
            }
          }
        }
      }
      if (allDepsFlat["effect-config"] !== undefined) {
        const extendsList = Predicate10.isString(cfg.extends) ? [cfg.extends] : getStringArray(cfg.extends);
        if (!extendsList.some((entry) => entry.includes("effect-config/oxlint/"))) {
          pushFinding("oxlint-extends-effect-config", "warn", 'effect-config is installed, but .oxlintrc.json does not extend `"./node_modules/effect-config/oxlint/base.json"`.', ".oxlintrc.json");
        }
        if (isIsolatedWorkspace && !directTsgo && extendsList.some((entry) => entry.includes("node_modules/@effect/tsgo/"))) {
          pushFinding("oxlint-isolated-tsgo-extends", "error", 'Workspace bundles @effect/tsgo through effect-config under Bun\'s isolated linker, so `"./node_modules/@effect/tsgo/..."` is not hoisted. Remove that entry; `"./node_modules/effect-config/oxlint/base.json"` already extends `@effect/tsgo`\'s recommended preset.', ".oxlintrc.json");
        }
        if (yield* fsSvc.exists(path14.join(repoDir, "node_modules", "effect-config", "package.json"))) {
          for (const entry of extendsList) {
            if ((entry.startsWith("./node_modules/") || entry.startsWith("node_modules/")) && !(yield* fsSvc.exists(path14.join(repoDir, entry)))) {
              pushFinding("oxlint-extends-missing-target", "error", `Oxlint extends entry "${entry}" does not exist on disk under node_modules. Extend "./node_modules/effect-config/oxlint/base.json" instead (it bundles @effect/tsgo's recommended preset).`, ".oxlintrc.json");
            }
          }
        }
      }
    }
  } else if (hasTsgo || hasOxlint) {
    pushFinding("oxlint-config-missing", "warn", "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.", ".oxlintrc.json");
  }
  if (rootPkg.name !== "effect-config" && (yield* fsSvc.exists(path14.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts")))) {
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
  const hasOxfmtConfig = yield* fsSvc.exists(path14.join(repoDir, ".oxfmtrc.json"));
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
    const repoVscodePath = path14.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path14.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath)) ? repoVscodePath : parentHasGit && (yield* fsSvc.exists(parentVscodePath)) ? parentVscodePath : undefined;
    if (vscodeSettingsPath === undefined) {
      pushFinding("vscode-ts7-settings-missing", "warn", 'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.', ".vscode/settings.json");
    } else {
      const vscodeResult = yield* Effect14.result(readJsoncFile(vscodeSettingsPath));
      if (Result16.isFailure(vscodeResult) || !isRecord(vscodeResult.success)) {
        pushFinding("vscode-ts7-settings-invalid", "warn", Result16.isFailure(vscodeResult) ? vscodeResult.failure.message : ".vscode/settings.json root must be a JSON object.", ".vscode/settings.json");
      } else {
        const settings = vscodeResult.success;
        const missingKeys = [];
        if (settings["js/ts.experimental.useTsgo"] !== true) {
          missingKeys.push('"js/ts.experimental.useTsgo": true');
        }
        const tsdkPath = settings["js/ts.tsdk.path"];
        if (!Predicate10.isString(tsdkPath) || !tsdkPath.includes("typescript/bin")) {
          missingKeys.push('"js/ts.tsdk.path": "./node_modules/typescript/bin"');
        }
        if (missingKeys.length > 0) {
          pushFinding("vscode-ts7-settings-incomplete", "warn", `.vscode/settings.json is missing TypeScript 7 editor setting(s): ${missingKeys.join(", ")}.`, ".vscode/settings.json");
        }
      }
    }
  }
  const hasEnvExample = (yield* fsSvc.exists(path14.join(repoDir, ".env.example"))) || parentHasGit && (yield* fsSvc.exists(path14.join(parentDir, ".env.example")));
  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path14.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path14.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc.readText(candidate).pipe(Effect14.orElseSucceed(() => ""));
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
    const agentsPath = path14.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path14.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(agentsPath).pipe(Effect14.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc.readText(parentAgentsPath).pipe(Effect14.orElseSucceed(() => ""));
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
  const workflowsRoot = (yield* fsSvc.exists(path14.join(repoDir, ".github", "workflows"))) ? path14.join(repoDir, ".github", "workflows") : parentHasGit ? path14.join(parentDir, ".github", "workflows") : path14.join(repoDir, ".github", "workflows");
  const emptyWfEntries = [];
  const workflowFiles = (yield* fsSvc.listDir(workflowsRoot).pipe(Effect14.orElseSucceed(() => emptyWfEntries))).filter((name) => /\.(?:ya?ml)$/u.test(name));
  const workflowTexts = new Map;
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc.readText(path14.join(workflowsRoot, wfName)).pipe(Effect14.orElseSucceed(() => ""));
      combinedWorkflowText += `
${removeCommentLines(wfText)}`;
      workflowTexts.set(wfName, wfText);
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
      const uses = yield* findSelfHosted(tool, path14.dirname(path14.dirname(workflowsRoot)), workflowTexts);
      for (const { file, job, runner, use, through } of uses) {
        const trail = through.length > 0 ? ` through ${through.join(", ")}` : "";
        pushFinding(code, "error", `Job \`${job}\` can run on a self-hosted runner (\`${runner}\`) and uses ${use}${trail}. ${advice}`, `.github/workflows/${file}`);
      }
    }
    const expandedCiText = expandScriptCommands(combinedWorkflowText, scripts, path14.relative(path14.resolve(workflowsRoot, "../.."), path14.resolve(repoDir)));
    const usesReusableVerify = /uses:\s*\S+\/\.github\/workflows\/effect-verify(?:-pairs)?\.yml@/u.test(combinedWorkflowText);
    const reusableDisablesFormat = usesReusableVerify && /run-format:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesAudit = usesReusableVerify && /run-audit:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesActionlint = usesReusableVerify && /run-actionlint:\s*false\b/u.test(combinedWorkflowText);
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
    const hasAuditInCi = !isBunProject || usesReusableVerify && !reusableDisablesAudit || /\b(?:bun|effect-config)\s+audit\b/u.test(expandedCiText);
    if (!hasAuditInCi) {
      pushFinding("ci-missing-bun-audit", "warn", "No CI workflow runs `effect-config audit` or `bun audit` to check locked dependencies for vulnerabilities.", ".github/workflows");
    }
    const hasActionlintInCi = usesReusableVerify && !reusableDisablesActionlint || /\bactionlint\b/u.test(expandedCiText);
    if (!hasActionlintInCi) {
      pushFinding("ci-missing-actionlint", "warn", "No CI workflow runs `actionlint` to validate workflow files.", ".github/workflows");
    }
  } else if (hasOwnGit || parentHasGit) {
    pushFinding("ci-workflow-missing", "warn", "Git repository has no `.github/workflows/*.yml` CI workflows.", ".github/workflows");
  }
  if (scripts.prepare !== undefined && scripts.prepare.trim().length > 0) {
    for (const filePath of [
      ...repoDockerfiles,
      ...workflowFiles.map((name) => path14.join(workflowsRoot, name))
    ]) {
      const text = yield* fsSvc.readText(filePath).pipe(Effect14.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(text)) {
        const relFile = path14.relative(repoDir, filePath);
        pushFinding("production-install-missing-ignore-scripts", "error", `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`, relFile);
      }
    }
  }
  const hasViteWebAppInDir = Effect14.fn("hasViteWebAppInDir")(function* (pkg) {
    const pkgDir = path14.dirname(pkg.filePath);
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
      if (yield* fsSvc.exists(path14.join(pkgDir, htmlRel))) {
        return true;
      }
    }
    if (scan.viteConfigSpecifiers.some((spec) => isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec)) || scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))) {
      return true;
    }
    return false;
  });
  for (const pkg of allPkgs) {
    const relPkgFile = path14.relative(repoDir, pkg.filePath);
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
      const baseName = path14.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path14.relative(repoDir, file.fullPath);
        pushFinding("vite-import-outside-entry", "error", `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`, relFile);
      }
    }
  }
  if (options?.github === true) {
    const githubSvcOption = yield* Effect14.serviceOption(DoctorGitHub);
    if (Option5.isSome(githubSvcOption)) {
      const repoRef = parseGitHubRepositoryUrl(rootPkg.repositoryUrl ?? "") ?? parseGitHubRepositoryUrl((yield* readGitOriginUrl(repoDir)) ?? "");
      if (repoRef === undefined) {
        pushFinding("github-repository-url-missing", "warn", "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.", "package.json");
      } else {
        const ghResult = yield* Effect14.result(githubSvcOption.value.inspectDefaultBranchProtection(repoRef));
        if (Result16.isFailure(ghResult)) {
          pushFinding("github-audit-failed", "warn", `GitHub ruleset check failed for ${repoRef.owner}/${repoRef.repo}: ${ghResult.failure.message}`);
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
              const missingTsChecks = findMissingTypeScriptStatusChecks(state, pullRequestChecks(workflowTexts));
              const hasGap = missingTsChecks.some((name) => name.includes("?"));
              if (missingTsChecks.length > 0) {
                pushFinding("github-ruleset-missing-ts-check", "error", `GitHub required status checks on \`${state.defaultBranch}\` omit TypeScript/Effect CI job(s): ${missingTsChecks.join(", ")}.${hasGap ? " A `?` stands for a part of the name that only a run or another repository knows." : ""}`);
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
  return {
    path: repoDir,
    name: rootPkg.name,
    effectVersion: detectedEffectVersion,
    findings,
    ...countFindings(findings)
  };
});
var inspectRepositories = Effect14.fn("inspectRepositories")(function* (dirs, options) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos = [];
  for (const dir of targets) {
    repos.push(yield* inspectRepository(dir, options));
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
  let totalWarnings = crossRepoFindings.length;
  for (const repo of repos) {
    totalErrors += repo.errorCount;
    totalWarnings += repo.warnCount;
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
import * as fs7 from "node:fs";
import { createRequire } from "node:module";
import * as path15 from "node:path";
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
function isRecord2(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var TOOLCHAIN_PACKAGES = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
];
var GUARDED_PACKAGES = new Set(TOOLCHAIN_PACKAGES);
var TYPESCRIPT_PACKAGES = ["typescript", "@typescript/native"];
var TSRS_REPLACEMENT_TARGETS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "win32-x64",
  "win32-arm64"
]);
function requireFrom(location) {
  return createRequire(location);
}
function pathExists(target) {
  return fs7.existsSync(target);
}
function realPath(target) {
  return fs7.realpathSync(target);
}
function safeRealPath(target) {
  try {
    return realPath(target);
  } catch {
    return path15.resolve(target);
  }
}
function isWithinDir(candidate, dir) {
  const rel = path15.relative(dir, candidate);
  return rel === "" || !rel.startsWith("..") && !path15.isAbsolute(rel);
}
function addUniqueDir(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && pathExists(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules(pkgRoot) {
  const realPkgRoot = realPath(pkgRoot);
  const candidates = [
    path15.join(realPkgRoot, "node_modules"),
    path15.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (pathExists(path15.join(dir, "oxlint")) || pathExists(path15.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES) {
      const pkgDir = path15.join(dir, ...pkg.split("/"));
      if (!pathExists(pkgDir))
        continue;
      const realPkgDir = realPath(pkgDir);
      const nestedNodeModules = path15.join(realPkgDir, "node_modules");
      addUniqueDir(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path15.dirname(path15.dirname(realPkgDir)) : path15.dirname(realPkgDir);
      if (path15.basename(parentNodeModules) === "node_modules") {
        addUniqueDir(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot(pkgRoot, cwd) {
  const realCwd = realPath(cwd);
  const realPkgRoot = realPath(pkgRoot);
  const sep = path15.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path15.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path15.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath(existing, bundledDirs, delimiter2 = path15.delimiter) {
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
  const bin = isRecord2(pkgJson) ? pkgJson["bin"] : undefined;
  if (isRecord2(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function withFewThreads(args) {
  const typed = args.includes("--type-aware") || args.includes("--type-check");
  const chosen = args.some((arg) => /^--threads(?:=|$)/u.test(arg));
  return typed && !chosen ? ["--threads=2", ...args] : args;
}
function parseProxyInvocation(argv) {
  const arg0 = argv[0];
  let tsrsLint;
  if (arg0 === "--tsrs-lint") {
    tsrsLint = { version: undefined };
  } else if (arg0 !== undefined && arg0.startsWith("--tsrs-lint=")) {
    tsrsLint = { version: arg0.slice(12) };
  }
  const [first, ...args] = tsrsLint === undefined ? argv : argv.slice(1);
  if (first === undefined)
    return;
  const sep = first.indexOf("@");
  const tool = sep === -1 ? first : first.slice(0, sep);
  if (tool !== "tsc" && tool !== "tsrs" && tool !== "oxlint" && tool !== "vp") {
    return;
  }
  return {
    tool,
    version: sep === -1 ? undefined : first.slice(sep + 1),
    tsrsLint,
    args
  };
}
function isGlibc() {
  if (process.platform !== "linux")
    return false;
  const reportApi = process.report;
  const report = typeof reportApi?.getReport === "function" ? reportApi.getReport() : undefined;
  return isRecord2(report) && isRecord2(report["header"]) && typeof report["header"]["glibcVersionRuntime"] === "string";
}
function toRecordOfRecords(value) {
  if (!isRecord2(value))
    return;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isRecord2(entry))
      out[key] = entry;
  }
  return out;
}
function loadJson(requireFn, filePath) {
  try {
    return requireFn(filePath);
  } catch {
    return;
  }
}
function loadUpstreamManifest(requireFromTsgo, platformDir) {
  const raw = loadJson(requireFromTsgo, path15.join(platformDir, "lib", "upstream.json"));
  if (!isRecord2(raw) || raw["schemaVersion"] !== 5)
    return;
  const tags = toRecordOfRecords(raw["tags"]);
  const components = toRecordOfRecords(raw["components"]);
  if (tags === undefined || components === undefined)
    return;
  return { tags, components };
}
function selectVersion(upstream, component, requested, installed) {
  const compMap = upstream.components[component];
  const tagMap = upstream.tags[component];
  if (compMap === undefined || tagMap === undefined)
    return;
  if (requested !== undefined) {
    if (requested === "")
      return;
    const tagVal = Object.hasOwn(tagMap, requested) ? tagMap[requested] : undefined;
    const resolved = typeof tagVal === "string" ? tagVal : requested;
    return Object.hasOwn(compMap, resolved) ? resolved : undefined;
  }
  if (installed !== undefined && Object.hasOwn(compMap, installed)) {
    return installed;
  }
  const latest = tagMap["latest"];
  return typeof latest === "string" && Object.hasOwn(compMap, latest) ? latest : undefined;
}
function packagedComponentPath(platformDir, upstream, component, version, fileName) {
  const latestTs = upstream.tags["typescript"]?.["latest"];
  if (component === "typescript" && version === latestTs) {
    return path15.join(platformDir, "lib", fileName);
  }
  return path15.join(platformDir, "artifacts", component, version, fileName);
}
function toExecutablePath(filePath) {
  return process.platform === "win32" && filePath.length >= 248 ? path15.win32.toNamespacedPath(filePath) : filePath;
}
function ensureExecutable(filePath) {
  if (!pathExists(filePath))
    return false;
  if (process.platform === "win32")
    return true;
  try {
    fs7.accessSync(filePath, fs7.constants.X_OK);
    return true;
  } catch {
    try {
      fs7.chmodSync(filePath, 493);
      return true;
    } catch {
      return false;
    }
  }
}
function isTrustedResolution(resolved, realProjectRoot, realBundledDirs) {
  const resolvedAbs = path15.resolve(resolved);
  const resolvedReal = safeRealPath(resolved);
  if (realProjectRoot.length > 0 && (isWithinDir(resolvedAbs, realProjectRoot) || isWithinDir(resolvedReal, realProjectRoot))) {
    return true;
  }
  for (const dir of realBundledDirs) {
    if (isWithinDir(resolvedAbs, dir) || isWithinDir(resolvedReal, dir)) {
      return true;
    }
  }
  return false;
}
function readInstalledPkg(packageJsonPath) {
  const parsed = requireFrom(packageJsonPath)(packageJsonPath);
  if (!isRecord2(parsed) || typeof parsed["version"] !== "string") {
    throw new Error(`${packageJsonPath} does not contain a version.`);
  }
  const binRaw = parsed["bin"];
  const bin = typeof binRaw === "string" || isRecord2(binRaw) ? binRaw : undefined;
  return { packageJsonPath, version: parsed["version"], bin };
}
function nodeModulesAbove(from) {
  const dirs = [];
  for (let dir = from;; dir = path15.dirname(dir)) {
    if (path15.basename(dir) !== "node_modules") {
      dirs.push(path15.join(dir, "node_modules"));
    }
    if (dir === path15.dirname(dir))
      return dirs;
  }
}
function findPackageJson(dirs, pkgName) {
  const found = dirs.map((dir) => path15.join(dir, pkgName, "package.json")).find(pathExists);
  return found === undefined ? undefined : realPath(found);
}
function resolvePackage(from, pkgName, nodePath, realProjectRoot, bundledDirs, realBundledDirs) {
  const found = findPackageJson([...nodeModulesAbove(from), ...nodePath], pkgName);
  if (found === undefined)
    return;
  const trusted = !GUARDED_PACKAGES.has(pkgName) || isTrustedResolution(found, realProjectRoot, realBundledDirs);
  return readInstalledPkg(trusted ? found : findPackageJson(bundledDirs, pkgName) ?? found);
}
function packageBinPath(installed, binName) {
  const raw = typeof installed.bin === "string" ? installed.bin : isRecord2(installed.bin) ? installed.bin[binName] : undefined;
  if (typeof raw !== "string" || raw.length === 0)
    return;
  return path15.resolve(path15.dirname(installed.packageJsonPath), raw);
}
function isNativeTypescriptVersion(version) {
  const match = /^\s*(\d+)/u.exec(version);
  return match !== null && Number(match[1]) >= 7;
}
function oxlintPlatformTarget(glibc) {
  const { platform, arch } = process;
  if (arch !== "x64" && arch !== "arm64")
    return;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return;
  }
  const packageTarget = `${platform}-${arch}`;
  const codeTarget = platform === "linux" ? `${packageTarget}-${glibc ? "gnu" : "musl"}` : packageTarget;
  const oxlintTarget = platform === "win32" ? `${codeTarget}-msvc` : codeTarget;
  return {
    oxlintBinding: `oxlint.${oxlintTarget}.node`,
    tsgolintExecutable: platform === "win32" ? "tsgolint.exe" : "tsgolint"
  };
}
function tsrsReplacementPath(platformDir, upstream, version, env, glibc) {
  const { platform, arch } = process;
  if (platform === "linux" && !glibc)
    return;
  const target = platform === "linux" ? `${platform}-${arch}-gnu` : `${platform}-${arch}`;
  if (!TSRS_REPLACEMENT_TARGETS.has(target))
    return;
  const exeName = platform === "win32" ? "tsrs.exe" : "tsrs";
  const overrideDir = env["EFFECT_TSGO_TSRS_DIR"];
  if (overrideDir !== undefined && overrideDir.length > 0) {
    if (!path15.isAbsolute(overrideDir))
      return;
  }
  const exe = overrideDir !== undefined && overrideDir.length > 0 ? path15.join(overrideDir, version, exeName) : packagedComponentPath(platformDir, upstream, "tsrs", version, exeName);
  if (!pathExists(path15.join(path15.dirname(exe), "lib.d.ts")))
    return;
  if (!ensureExecutable(exe))
    return;
  return toExecutablePath(exe);
}
function normalizePreload(filePath) {
  const normalized = process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
  return /["\\]/u.test(normalized) ? undefined : normalized;
}
function resolveDirectProxy(options) {
  const invocation = parseProxyInvocation(options.args);
  if (invocation === undefined)
    return;
  const requireFromTsgo = requireFrom(options.tsgoPkgJsonPath);
  const platformPkgName = `@effect/tsgo-${process.platform}-${process.arch}`;
  let platformPkgJsonPath;
  try {
    platformPkgJsonPath = requireFromTsgo.resolve(`${platformPkgName}/package.json`);
  } catch {
    return;
  }
  const platformDir = path15.dirname(platformPkgJsonPath);
  const upstream = loadUpstreamManifest(requireFromTsgo, platformDir);
  if (upstream === undefined)
    return;
  const realProjectRoot = safeRealPath(options.projectRoot);
  const realBundledDirs = options.bundledDirs.map(safeRealPath);
  const cwdScope = safeRealPath(options.cwd);
  const nodePath = (options.env["NODE_PATH"] ?? "").split(path15.delimiter).filter((dir) => dir.length > 0);
  const findInScope = (scope, pkgName) => resolvePackage(scope, pkgName, nodePath, realProjectRoot, options.bundledDirs, realBundledDirs);
  if (invocation.tool === "tsc") {
    if (invocation.tsrsLint !== undefined)
      return;
    let installedTs;
    if (invocation.version === undefined) {
      for (const pkgName of TYPESCRIPT_PACKAGES) {
        const found = findInScope(cwdScope, pkgName);
        if (found !== undefined && isNativeTypescriptVersion(found.version)) {
          installedTs = found.version;
          break;
        }
      }
    }
    const ver = selectVersion(upstream, "typescript", invocation.version, installedTs);
    if (ver === undefined)
      return;
    const exeName = process.platform === "win32" ? "tsc.exe" : "tsc";
    const exe = packagedComponentPath(platformDir, upstream, "typescript", ver, exeName);
    if (!ensureExecutable(exe))
      return;
    return {
      command: toExecutablePath(exe),
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  const glibc = isGlibc();
  const vitePlusPkg = findInScope(cwdScope, "vite-plus");
  const scopes = vitePlusPkg === undefined ? [cwdScope] : [cwdScope, path15.dirname(vitePlusPkg.packageJsonPath)];
  const findInstalledTsrs = (vitePlusFirst) => {
    const ordered = vitePlusFirst ? [...scopes].reverse() : scopes;
    for (const scope of ordered) {
      const found = findInScope(scope, "tsrs");
      if (found !== undefined)
        return found.version;
    }
    return;
  };
  if (invocation.tool === "tsrs") {
    if (invocation.tsrsLint !== undefined)
      return;
    const installedTsrs = invocation.version === undefined ? findInstalledTsrs(false) : undefined;
    const ver = selectVersion(upstream, "tsrs", invocation.version, installedTsrs);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    return {
      command: exe,
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  if (invocation.version !== undefined)
    return;
  if (process.platform === "linux" && !glibc)
    return;
  const target = oxlintPlatformTarget(glibc);
  if (target === undefined)
    return;
  if (invocation.tool === "vp" && vitePlusPkg === undefined)
    return;
  let oxlintPkg;
  let tsgolintPkg;
  for (const scope of scopes) {
    const foundOxlint = findInScope(scope, "oxlint");
    if (foundOxlint !== undefined) {
      oxlintPkg = foundOxlint;
      tsgolintPkg = findInScope(scope, "oxlint-tsgolint");
      break;
    }
  }
  if (oxlintPkg === undefined)
    return;
  const oxlintComp = upstream.components["oxlint"];
  if (oxlintComp === undefined || !Object.hasOwn(oxlintComp, oxlintPkg.version)) {
    return;
  }
  const binding = packagedComponentPath(platformDir, upstream, "oxlint", oxlintPkg.version, target.oxlintBinding);
  if (!pathExists(binding))
    return;
  const installedTsrs = findInstalledTsrs(invocation.tool === "vp");
  const tsrsIsLinter = invocation.tsrsLint === undefined && tsgolintPkg === undefined && installedTsrs !== undefined;
  let tsrsBinary;
  if (installedTsrs !== undefined) {
    const tsrsComp = upstream.components["tsrs"];
    if (tsrsComp !== undefined && Object.hasOwn(tsrsComp, installedTsrs)) {
      tsrsBinary = tsrsReplacementPath(platformDir, upstream, installedTsrs, options.env, glibc);
    }
    if (tsrsIsLinter && tsrsBinary === undefined)
      return;
  }
  let linter;
  if (invocation.tsrsLint !== undefined) {
    if (invocation.tsrsLint.version === "")
      return;
    const ver = selectVersion(upstream, "tsrs", invocation.tsrsLint.version, invocation.tsrsLint.version === undefined ? findInstalledTsrs(false) : undefined);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    linter = { kind: "tsrs", executable: exe };
  } else if (tsrsIsLinter && tsrsBinary !== undefined) {
    linter = { kind: "tsrs", executable: tsrsBinary };
  } else if (tsgolintPkg !== undefined) {
    const tsgolintComp = upstream.components["oxlint-tsgolint"];
    if (tsgolintComp === undefined || !Object.hasOwn(tsgolintComp, tsgolintPkg.version)) {
      return;
    }
    const exe = packagedComponentPath(platformDir, upstream, "oxlint-tsgolint", tsgolintPkg.version, target.tsgolintExecutable);
    if (!ensureExecutable(exe))
      return;
    linter = { kind: "tsgolint", executable: toExecutablePath(exe) };
  }
  let bridgePath;
  try {
    bridgePath = requireFromTsgo.resolve("@effect/tsgo/oxlint-bridge");
  } catch {
    return;
  }
  const normalizedBridge = normalizePreload(bridgePath);
  if (normalizedBridge === undefined)
    return;
  const targetBin = invocation.tool === "vp" ? vitePlusPkg !== undefined ? packageBinPath(vitePlusPkg, "vp") : undefined : packageBinPath(oxlintPkg, "oxlint");
  if (targetBin === undefined)
    return;
  const nextEnv = { ...options.env };
  nextEnv["OXLINT_TSGOLINT_CHECKER_SCHEDULING"] ??= "affinity";
  if (linter !== undefined) {
    delete nextEnv["EFFECT_TSGO_TSGOLINT_MODE"];
    nextEnv["EFFECT_TSGO_TSGOLINT_PATH"] = linter.executable;
    if (linter.kind === "tsrs") {
      nextEnv["EFFECT_TSGO_TSGOLINT_MODE"] = "tsrs";
    }
  }
  nextEnv["EFFECT_TSGO_OXLINT_BINDING"] = binding;
  if (tsrsBinary !== undefined) {
    nextEnv["TSRS_BINARY"] = tsrsBinary;
  }
  nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedBridge}"`, normalizedBridge);
  nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedBridge}"`, normalizedBridge);
  return {
    command: process.execPath,
    args: [
      targetBin,
      ...invocation.tool === "oxlint" ? withFewThreads(invocation.args) : invocation.args
    ],
    cwd: options.cwd,
    env: nextEnv
  };
}
function bundledEffectTsgo(options) {
  const here = path15.dirname(fileURLToPath(options.entryUrl));
  const pkgRoot = path15.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules(pkgRoot);
  const projectRoot = resolveProjectRoot(pkgRoot, cwd);
  const requireFromHere = requireFrom(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path15.join(here, "effect-tsgo-guard.cjs"),
    path15.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find(pathExists);
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = normalizePreload(guardPath);
    if (normalizedGuard !== undefined) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path15.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  let direct;
  try {
    direct = resolveDirectProxy({
      args: options.args,
      cwd,
      env: nextEnv,
      bundledDirs,
      projectRoot,
      tsgoPkgJsonPath
    });
  } catch {}
  if (direct !== undefined) {
    return direct;
  }
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path15.resolve(path15.dirname(tsgoPkgJsonPath), extractEffectTsgoBin(tsgoPkgJson));
  return {
    command: process.execPath,
    args: [tsgoBin, ...options.args],
    cwd,
    env: nextEnv
  };
}
function runBundledEffectTsgo(options) {
  const { command, args, cwd, env } = bundledEffectTsgo(options);
  if (process.platform !== "win32" && options.cwd === undefined && typeof process.execve === "function") {
    try {
      process.execve(command, [command, ...args], env);
    } catch {}
  }
  return exitStatus(spawnSync2(command, args, { cwd, env, stdio: "inherit" }));
}

// src/github.ts
import { spawn as spawn5 } from "node:child_process";
import { Context as Context3, Effect as Effect15, Layer as Layer3, Result as Result17, Schema as Schema13 } from "effect";

class DoctorGitHubError2 extends Schema13.TaggedError()("DoctorGitHubError", {
  repo: Schema13.String,
  message: Schema13.String,
  status: Schema13.optional(Schema13.Finite)
}) {
}

class DoctorGitHub2 extends Context3.Service()("effect-config/github/DoctorGitHub") {
  static live = Layer3.succeed(DoctorGitHub2, DoctorGitHub2.of({
    inspectDefaultBranchProtection: (target) => inspectGitHubViaGh2(target)
  }));
}
var runGhApi2 = Effect15.fn("runGhApi")(function* (host, endpoint) {
  return yield* Effect15.tryPromise({
    try: (signal) => {
      const { promise, resolve, reject } = Promise.withResolvers();
      const args = host === "github.com" ? ["api", endpoint] : ["api", "--hostname", host, endpoint];
      const proc = spawn5("gh", args, {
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
var HTTP_STATUS_RE2 = /\(HTTP (\d{3})\)/u;
var request2 = Effect15.fn("request")(function* (host, endpoint, schema) {
  const { exitCode, stdout, stderr } = yield* runGhApi2(host, endpoint);
  if (exitCode !== 0) {
    const status = HTTP_STATUS_RE2.exec(stderr)?.[1];
    return yield* new DoctorGitHubError2({
      repo: endpoint,
      message: stderr.trim() || `gh api exited ${String(exitCode)}`,
      status: status === undefined ? undefined : Number(status)
    });
  }
  return yield* Schema13.decodeEffect(Schema13.fromJsonString(schema))(stdout).pipe(Effect15.mapError((error) => new DoctorGitHubError2({
    repo: endpoint,
    message: `unexpected answer from ${endpoint}: ${error.message}`
  })));
});
var Checks2 = Schema13.Array(Schema13.Struct({ context: Schema13.String }));
var StatusChecks2 = Schema13.Struct({
  contexts: Schema13.optional(Schema13.Array(Schema13.String)),
  checks: Schema13.optional(Checks2)
});
var Repository2 = Schema13.Struct({ default_branch: Schema13.String });
var Protection2 = Schema13.Struct({
  required_pull_request_reviews: Schema13.optional(Schema13.Unknown),
  required_status_checks: Schema13.optional(StatusChecks2)
});
var Branch2 = Schema13.Struct({
  protection: Schema13.Struct({
    enabled: Schema13.Boolean,
    required_status_checks: Schema13.optional(StatusChecks2)
  })
});
var Rules2 = Schema13.Array(Schema13.Struct({
  type: Schema13.String,
  parameters: Schema13.optional(Schema13.Struct({ required_status_checks: Schema13.optional(Checks2) }))
}));
var listChecks2 = (required) => [
  ...required?.contexts ?? [],
  ...(required?.checks ?? []).map(({ context }) => context)
];
var isPlanLimit2 = (error) => error.status === 403 && /upgrade to github/iu.test(error.message);
var NO_CLASSIC2 = {
  isProtected: false,
  requiresPullRequest: false,
  checks: []
};
var readClassicProtection2 = Effect15.fn("readClassicProtection")(function* (host, branchPath) {
  const read = yield* Effect15.result(request2(host, `${branchPath}/protection`, Protection2));
  if (Result17.isSuccess(read)) {
    const protection = read.success;
    return {
      isProtected: true,
      requiresPullRequest: protection.required_pull_request_reviews !== undefined,
      checks: listChecks2(protection.required_status_checks)
    };
  }
  const error = read.failure;
  if (error.status === 404 && error.message.includes("Branch not protected")) {
    return NO_CLASSIC2;
  }
  if (isPlanLimit2(error))
    return NO_CLASSIC2;
  if (error.status !== 403 && error.status !== 404)
    return yield* error;
  const { protection } = yield* request2(host, branchPath, Branch2);
  return protection.enabled ? {
    isProtected: true,
    requiresPullRequest: undefined,
    checks: listChecks2(protection.required_status_checks)
  } : NO_CLASSIC2;
});
var RULES_PER_PAGE2 = 100;
var readRules2 = Effect15.fn("readRules")(function* (host, rulesPath) {
  const rules = [];
  for (let page = 1;; page += 1) {
    const read = yield* Effect15.result(request2(host, `${rulesPath}?per_page=${String(RULES_PER_PAGE2)}&page=${String(page)}`, Rules2));
    if (Result17.isFailure(read)) {
      if (isPlanLimit2(read.failure))
        return;
      return yield* read.failure;
    }
    rules.push(...read.success);
    if (read.success.length < RULES_PER_PAGE2)
      return rules;
  }
});
var inspectGitHubViaGh2 = Effect15.fn("inspectGitHubViaGh")(function* (target) {
  const repoPath = `repos/${target.owner}/${target.repo}`;
  const { default_branch: defaultBranch } = yield* request2(target.host, repoPath, Repository2);
  const branch = encodeURIComponent(defaultBranch);
  const [classic, found] = yield* Effect15.all([
    readClassicProtection2(target.host, `${repoPath}/branches/${branch}`),
    readRules2(target.host, `${repoPath}/rules/branches/${branch}`)
  ], { concurrency: 2 });
  const rules = found ?? [];
  const requiresPullRequest = rules.some(({ type }) => type === "pull_request") || classic.requiresPullRequest;
  if (requiresPullRequest === undefined) {
    return yield* new DoctorGitHubError2({
      repo: repoPath,
      message: `only an administrator can see whether the classic protection of \`${defaultBranch}\` requires pull requests`
    });
  }
  return {
    defaultBranch,
    hasProtectionOrRuleset: classic.isProtected || rules.length > 0,
    requiresPullRequest,
    requiredStatusChecks: [
      ...new Set([
        ...classic.checks,
        ...rules.flatMap(({ type, parameters }) => type === "required_status_checks" ? (parameters?.required_status_checks ?? []).map(({ context }) => context) : [])
      ])
    ],
    note: found === undefined ? "GitHub rulesets API returned HTTP 403 (plan does not enable rulesets on this private repository)." : undefined
  };
});

// src/module-boundaries.ts
import * as fs8 from "node:fs";
import * as fsp2 from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path16 from "node:path";
import { Console as Console5, Effect as Effect16, Predicate as Predicate11, Result as Result18, Schema as Schema14 } from "effect";
class ModuleBoundaryError extends Schema14.TaggedError()("ModuleBoundaryError", {
  message: Schema14.String
}) {
}
var ZoneRuleSchema = Schema14.Struct({
  from: Schema14.NonEmptyString,
  to: Schema14.NonEmptyString,
  rule: Schema14.NonEmptyString
});
var BoundaryConfigSchema = Schema14.Struct({
  scanRoots: Schema14.optional(Schema14.Array(Schema14.NonEmptyString)),
  excludeDirs: Schema14.optional(Schema14.Array(Schema14.NonEmptyString)),
  includeTests: Schema14.optional(Schema14.Boolean),
  enforcePackageJsonDag: Schema14.optional(Schema14.Boolean),
  enforceEntrypointEncapsulation: Schema14.optional(Schema14.Boolean),
  enforceAcyclic: Schema14.optional(Schema14.Boolean),
  runtimeOnly: Schema14.optional(Schema14.Boolean),
  zones: Schema14.optional(Schema14.Record(Schema14.NonEmptyString, Schema14.NonEmptyString)),
  forbidden: Schema14.optional(Schema14.Array(ZoneRuleSchema))
});
var BaselineFileSchema = Schema14.Struct({
  version: Schema14.optional(Schema14.Finite),
  violations: Schema14.Array(Schema14.String),
  cycles: Schema14.Array(Schema14.String),
  sccs: Schema14.optional(Schema14.Array(Schema14.String)),
  imports: Schema14.optional(Schema14.Array(Schema14.String))
});
function byDepth(a, b) {
  return b.prefix.length - a.prefix.length || compareCodepoints(a.prefix, b.prefix);
}
var decodeBoundaryConfig = Schema14.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error"
});
var decodeBaselineFile = Schema14.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error"
});
var NODE_BUILTINS = new Set(builtinModules);
var SOURCE_FILE_RE2 = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
var TEST_FILE_RE2 = /\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)$/u;
var DECL_FILE_RE2 = /\.d\.[cm]?ts$/u;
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
    return fs8.statSync(absPath).isFile();
  } catch {
    return false;
  }
}
function isMissing(error) {
  const code = Predicate11.hasProperty(error, "code") ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}
var isNamed = (absPath) => Effect16.tryPromise({
  try: () => fsp2.stat(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect16.map((stats) => stats.isFile()), Effect16.catch(() => Effect16.tryPromise({
  try: () => fsp2.lstat(absPath),
  catch: isMissing
}).pipe(Effect16.as(true), Effect16.catch((isGone) => Effect16.succeed(!isGone)))));
var isShutFolder = (absDir) => Effect16.tryPromise({
  try: () => fsp2.readdir(absDir),
  catch: isMissing
}).pipe(Effect16.as(false), Effect16.catch((isGone) => Effect16.succeed(!isGone)));
var realPathOf = (absPath) => Effect16.tryPromise({
  try: () => fsp2.realpath(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect16.orElseSucceed(() => {
  return;
}));
function diskSpelling(root) {
  const fold = (name) => name.normalize("NFC").toLowerCase();
  const listings = new Map;
  const listingOf = Effect16.fnUntraced(function* (dir) {
    const known = listings.get(dir);
    if (known !== undefined)
      return known;
    const fsSvc = yield* DoctorFileSystem;
    const names = yield* fsSvc.listDir(dir).pipe(Effect16.orElseSucceed(() => []));
    const listing = {
      names: new Set(names),
      byFold: new Map(names.map((name) => [fold(name), name]))
    };
    listings.set(dir, listing);
    return listing;
  });
  return Effect16.fnUntraced(function* (rel) {
    const fsSvc = yield* DoctorFileSystem;
    const names = [];
    for (const name of rel.split("/")) {
      const dir = path16.join(root, ...names);
      const listing = yield* listingOf(dir);
      const other = listing.names.has(name) ? undefined : listing.byFold.get(fold(name));
      const isSame = other !== undefined && (yield* fsSvc.exists(path16.join(dir, name)));
      names.push(isSame ? other : name);
    }
    return names.join("/");
  });
}
var isReadableFolder = (absPath) => Effect16.tryPromise({
  try: () => fsp2.readdir(absPath),
  catch: () => {
    return;
  }
}).pipe(Effect16.as(true), Effect16.orElseSucceed(() => false));
function quoted(names) {
  return [...names].map((name) => `"${name}"`).join(", ");
}
function isNestedCheckout(absDir) {
  return fs8.existsSync(path16.join(absDir, ".git"));
}
function isInNestedCheckout(root, dirRel) {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) => isNestedCheckout(path16.join(root, ...names.slice(0, i + 1))));
}
function readJsoncSync(filePath) {
  try {
    const text = fs8.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result18.fail(error instanceof Error ? error.message : String(error));
  }
}
var readManifest = Effect16.fnUntraced(function* (root, dir) {
  const file = path16.join(dir, "package.json");
  const parsed = readJsoncSync(file);
  if (Result18.isSuccess(parsed) && isRecord(parsed.success)) {
    return { fields: parsed.success, warning: undefined };
  }
  if (!(yield* isNamed(file))) {
    return { fields: undefined, warning: undefined };
  }
  const reason = Result18.isFailure(parsed) ? parsed.failure : "it holds no object";
  return {
    fields: undefined,
    warning: `${normPosix(path16.relative(root, file))} can't be read (${reason}). Any package, name or workspace that it declares went unchecked.`
  };
});
function isBuildOutput(rel) {
  return rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
}
function preferSource(candidates) {
  const rank = (rel) => {
    if (isBuildOutput(rel))
      return 2;
    return DECL_FILE_RE2.test(rel) ? 1 : 0;
  };
  return candidates.filter(Predicate11.isNotUndefined).toSorted((a, b) => rank(a) - rank(b))[0];
}
function resolveFolder(root, absDir) {
  const parsed = readJsoncSync(path16.join(absDir, "package.json"));
  const manifest = Result18.isSuccess(parsed) && isRecord(parsed.success) ? parsed.success : {};
  const named = (field) => {
    const entry = manifest[field];
    if (!Predicate11.isString(entry))
      return;
    const absEntry = path16.resolve(absDir, entry);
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
  const found = INDEX_CANDIDATES.map((idx) => path16.join(absDir, idx)).find(isFileSync);
  return found && normPosix(path16.relative(root, found));
}
function resolveFileCandidate(root, rawAbs) {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}
function resolveFile(root, rawAbs) {
  if (isFileSync(rawAbs))
    return normPosix(path16.relative(root, rawAbs));
  for (const [jsExt, tsExts] of Object.entries(JS_TO_TS_EXTS)) {
    if (rawAbs.endsWith(jsExt)) {
      const stem = rawAbs.slice(0, -jsExt.length);
      for (const tsExt of tsExts) {
        const candidate = `${stem}${tsExt}`;
        if (isFileSync(candidate)) {
          return normPosix(path16.relative(root, candidate));
        }
      }
      break;
    }
  }
  for (const ext of EXT_CANDIDATES) {
    const candidate = `${rawAbs}${ext}`;
    if (isFileSync(candidate)) {
      return normPosix(path16.relative(root, candidate));
    }
  }
  return;
}
var isLinked = Effect16.fnUntraced(function* (root, dirRel) {
  const fsSvc = yield* DoctorFileSystem;
  let parent = root;
  for (const part of dirRel.split("/")) {
    const entries = yield* fsSvc.readDirEntries(parent).pipe(Effect16.orElseSucceed(() => []));
    if (entries.some((entry) => entry.name === part && entry.isSymbolicLink)) {
      return true;
    }
    parent = path16.join(parent, part);
  }
  return false;
});
var discoverWorkspaces = Effect16.fnUntraced(function* (root, pnpmPatterns, scopeOf, excludeDirs, warn) {
  const warnUnlessExcluded = (dirRel, warning) => {
    if (!dirRel.split("/").some((name) => excludeDirs.has(name)))
      warn(warning);
  };
  const manifestOf = Effect16.fnUntraced(function* (dirRel) {
    const { fields, warning } = yield* readManifest(root, path16.join(root, dirRel));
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
  const onlyOwn = (found) => Effect16.filter(found.filter((dirRel) => !isBuildOutput(dirRel) && !dirRel.startsWith("../")), (dirRel) => Effect16.map(isLinked(root, dirRel), (linked) => !linked));
  const dirs = yield* onlyOwn(folders);
  for (const dirRel of yield* onlyOwn([...passedOver])) {
    if (yield* isShutFolder(path16.join(root, dirRel))) {
      warnUnlessExcluded(dirRel, shutFolder(dirRel));
    } else {
      yield* manifestOf(dirRel);
    }
  }
  const rawPackages = [];
  for (const dirRel of dirs) {
    const pkg = yield* manifestOf(dirRel);
    const name = pkg?.["name"];
    if (pkg === undefined || !Predicate11.isString(name) || name.length === 0) {
      continue;
    }
    rawPackages.push({ dirRel, name, pkg });
  }
  const wsNames = new Set(rawPackages.map(({ name }) => name));
  const workspaces = [];
  for (const { dirRel, name, pkg } of rawPackages) {
    const { tsconfigs, warnings } = yield* scopeOf(path16.join(root, dirRel));
    const [tsconfig] = tsconfigs;
    const entryFilesRel = new Set;
    let mainSource;
    const exportSubpaths = new Map;
    const wildcardExports = new Map;
    const addExportMapping = (subpath, relTargets) => {
      const fullSpec = subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const targets = relTargets.map((target) => normPosix(path16.posix.join(dirRel, target)));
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
    const entry = resolveFolder(root, path16.join(root, dirRel));
    if (entry !== undefined)
      entryFilesRel.add(entry);
    const rawExports = pkg["exports"];
    if (Predicate11.isString(rawExports) || isRecord(rawExports)) {
      const entries = Object.entries(exportEntries(rawExports));
      for (const [sub, target] of entries) {
        if (sub.startsWith("."))
          addExportMapping(sub, allTargets(target));
      }
    } else {
      const { main } = pkg;
      if (Predicate11.isString(main)) {
        addExportMapping(".", [main]);
        mainSource = sourceOfFolder(root, path16.join(root, dirRel, main), tsconfig);
      } else if (entry !== undefined) {
        addExportMapping(".", [path16.posix.relative(dirRel, entry)]);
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
  } else if (Predicate11.isString(name) && `${specifier}/`.startsWith(`${name}/`)) {
    targets = targetsOf(exportEntries(fields["exports"]), `.${specifier.slice(name.length)}`);
  }
  const file = preferSource(filesOfTargets(root, targets.filter((target) => target.startsWith("./")).map((target) => path16.join(dir, target)).filter((abs) => inDir(normPosix(abs), normPosix(dir))), tsconfigs[0]));
  if (file !== undefined)
    return { file };
  const bare = targets.find((target) => !/^[.#/]/u.test(target));
  return specifier.startsWith("#") && bare !== undefined ? { bare } : {};
}
function filesOfTargets(root, targets, tsconfig) {
  return targets.map((target) => path16.resolve(root, target)).flatMap((abs) => [
    sourceOfOutput(root, abs, tsconfig),
    resolveFileCandidate(root, abs)
  ]).filter(Predicate11.isNotUndefined);
}
function sourceOfOutput(root, abs, tsconfig) {
  const script = abs.replace(/\.d\.([cm]?)ts$/u, ".$1js");
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir)))
      continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path16.join(rootDir, path16.relative(outDir, script));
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
      const source = path16.join(rootDir, path16.relative(outDir, abs));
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
    entries = fs8.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error))
      onShut(dir);
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink())
      continue;
    const full = path16.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name) || isNestedCheckout(full))
        continue;
      if (!includeTests && (entry.name === "tests" || entry.name === "test" || entry.name === "__tests__")) {
        continue;
      }
      out.push(...walkSources(full, excludeDirs, includeTests, onShut));
    } else if (entry.isFile() && SOURCE_FILE_RE2.test(entry.name)) {
      if (DECL_FILE_RE2.test(entry.name))
        continue;
      if (!includeTests && (TEST_FILE_RE2.test(entry.name) || entry.name === "testing.ts")) {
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
var checkModuleBoundaries = Effect16.fn("checkModuleBoundaries")(function* (rootInput, options = {}) {
  const givenRoot = path16.resolve(rootInput);
  if (!fs8.existsSync(givenRoot)) {
    return yield* new ModuleBoundaryError({
      message: `Target directory does not exist: ${givenRoot}`
    });
  }
  const root = fs8.realpathSync.native(givenRoot);
  const config = options.config ?? {};
  const runtimeOnly = options.runtimeOnly ?? config.runtimeOnly ?? false;
  const warnings = new Set;
  const warn = (warning) => {
    warnings.add(warning);
  };
  const scopes = new Map;
  const scopeOf = (dir) => Effect16.gen(function* () {
    const known = scopes.get(dir);
    if (known !== undefined)
      return known;
    const isTop = dir === root || path16.dirname(dir) === dir;
    const outer = isTop ? { tsconfigs: [], manifest: undefined, warnings: [] } : yield* scopeOf(path16.dirname(dir));
    const tsconfigPath = path16.join(dir, "tsconfig.json");
    const tsconfigRel = normPosix(path16.relative(root, tsconfigPath));
    const found = [];
    const own = (yield* isNamed(tsconfigPath)) ? yield* resolveTsconfigPaths(tsconfigPath).pipe(Effect16.catch((error) => {
      found.push(`${tsconfigRel} can't be read (${error.message}). Any import through "paths" or "outDir" from there went unchecked.`);
      return Effect16.undefined;
    })) : undefined;
    if (own !== undefined && own.unresolvedExtends.length > 0) {
      found.push(`${tsconfigRel} extends ${quoted(new Set(own.unresolvedExtends))}, which can't be read. Any import through "paths" or "outDir" from there went unchecked.`);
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
  const pnpm = yield* readPnpmWorkspace(root).pipe(Effect16.mapError((error) => new ModuleBoundaryError({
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
    if (!(yield* isReadableFolder(path16.join(root, scanRoot)))) {
      unreadable.push(scanRoot);
    }
  }
  if (unreadable.length > 0) {
    return yield* new ModuleBoundaryError({
      message: `"scanRoots" names what is missing or no readable folder in ${root}: ${quoted(unreadable)}`
    });
  }
  const onDisk = diskSpelling(root);
  const isOutside = (rel) => path16.isAbsolute(rel) || inDir(rel, "..");
  const writtenZones = [];
  const diskZones = [];
  const unknownZones = [];
  for (const [zone, given] of Object.entries(config.zones ?? {})) {
    const absZone = path16.resolve(root, given.replaceAll("\\", "/"));
    const zoneRel = normPosix(path16.relative(root, absZone));
    const real = yield* realPathOf(absZone);
    const realRel = real && normPosix(path16.relative(root, real));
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
    const absRoot = path16.join(root, scanRoot);
    const found = walkSources(absRoot, excludeDirs, includeTests, (dir) => {
      warn(shutFolder(normPosix(path16.relative(root, dir))));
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
    const inner = path16.posix.join(ws.dirRel, specifier.slice(ws.name.length + 1));
    const inside = resolveFileCandidate(root, path16.join(root, inner));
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
  const zonesOfFile = Effect16.fnUntraced(function* (rel) {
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
    const fromRel = normPosix(path16.relative(root, absPath));
    const fromWs = workspaceOfFile(fromRel);
    const fromZones = yield* zonesOfFile(fromRel);
    const src = yield* Effect16.tryPromise({
      try: (signal) => fsp2.readFile(absPath, { encoding: "utf8", signal }),
      catch: (error) => new ModuleBoundaryError({
        message: error instanceof Error ? error.message : String(error)
      })
    });
    const imports = extractModuleImports(src, fromRel);
    const scope = yield* scopeOf(path16.dirname(absPath));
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
        const fileRel = resolveFileCandidate(root, path16.resolve(absPath, "..", specifier));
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
    const resolvedBaseline = path16.resolve(options.baselinePath);
    const baselineRaw = readJsoncSync(resolvedBaseline);
    if (Result18.isFailure(baselineRaw)) {
      return yield* new ModuleBoundaryError({
        message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`
      });
    }
    const baselineDecoded = decodeBaselineFile(baselineRaw.success);
    if (Result18.isFailure(baselineDecoded)) {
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
}, Effect16.provide(DoctorFileSystem.live));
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
var writeBaseline = Effect16.fnUntraced(function* (target, report) {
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
  yield* Effect16.tryPromise({
    try: () => fsp2.mkdir(path16.dirname(target), { recursive: true }),
    catch: failed
  });
  yield* Effect16.tryPromise({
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
var runModuleBoundariesCli = Effect16.fn("runModuleBoundariesCli")(function* (argv) {
  const parsed = parseModuleBoundariesArgs(argv);
  if (parsed.help) {
    yield* Console5.log(MODULE_BOUNDARIES_USAGE);
    return 0;
  }
  if (parsed.error !== undefined) {
    yield* Console5.error(`Error: ${parsed.error}

${MODULE_BOUNDARIES_USAGE}`);
    return 2;
  }
  const resolvedRoot = path16.resolve(parsed.root);
  const defaultCfgPath = path16.join(resolvedRoot, "boundaries.config.json");
  const effectiveCfgPath = parsed.configPath !== undefined ? path16.resolve(parsed.configPath) : isFileSync(defaultCfgPath) ? defaultCfgPath : undefined;
  let config = {};
  if (effectiveCfgPath !== undefined) {
    const rawCfg = readJsoncSync(effectiveCfgPath);
    if (Result18.isFailure(rawCfg)) {
      yield* Console5.error(`Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`);
      return 2;
    }
    const decoded = decodeBoundaryConfig(rawCfg.success);
    if (Result18.isFailure(decoded)) {
      yield* Console5.error(`Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`);
      return 2;
    }
    config = decoded.success;
  }
  const effectiveBaseline = parsed.baselinePath ?? (parsed.updateBaselinePath !== undefined && isFileSync(path16.resolve(parsed.updateBaselinePath)) ? parsed.updateBaselinePath : undefined);
  const report = yield* checkModuleBoundaries(resolvedRoot, {
    config,
    runtimeOnly: parsed.runtimeOnly ? true : undefined,
    baselinePath: effectiveBaseline
  });
  for (const warning of report.warnings) {
    yield* Console5.error(`WARN ${warning}`);
  }
  if (parsed.writeBaselinePath !== undefined) {
    const target = path16.resolve(parsed.writeBaselinePath);
    const snapshot = yield* writeBaseline(target, report);
    if (parsed.json) {
      yield* Console5.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console5.log([
        `Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
        ...cutNotes(report)
      ].join(`
`));
    }
    return 0;
  }
  if (parsed.updateBaselinePath !== undefined) {
    const target = path16.resolve(parsed.updateBaselinePath);
    if (report.exitCode !== 0) {
      if (parsed.json) {
        yield* Console5.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console5.error(formatModuleBoundaryReport(report));
      }
      return report.exitCode;
    }
    const snapshot = yield* writeBaseline(target, report);
    if (parsed.json) {
      yield* Console5.log(JSON.stringify(report, null, 2));
    } else {
      yield* Console5.log([
        `Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
        ...cutNotes(report)
      ].join(`
`));
    }
    return 0;
  }
  if (parsed.json) {
    yield* Console5.log(JSON.stringify(report, null, 2));
  } else if (report.exitCode === 0) {
    yield* Console5.log(formatModuleBoundaryReport(report));
  } else {
    yield* Console5.error(formatModuleBoundaryReport(report));
  }
  return report.exitCode;
});

// src/limits-command.ts
import * as fs11 from "node:fs";
import * as path20 from "node:path";
import { Console as Console7, DateTime, Effect as Effect18, Option as Option6, Result as Result21, Schema as Schema16 } from "effect";

// src/limits.ts
import { createHash } from "node:crypto";
import * as path17 from "node:path";
import { Predicate as Predicate12, Result as Result19 } from "effect";
import { Toml as Toml2 } from "effect/encoding";
var SPELLED = "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
var WORDS = SPELLED.split("|");
var PLAIN_NUMBER = String.raw`\d[\d.,_]*\d|\d|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|fifty|hundred`;
var NUMBER = `${PLAIN_NUMBER}|one|an?`;
var LENGTH = "words?|characters?|chars?|bytes?|[KM]i?B|lines?|sentences?|clauses?|paragraphs?|pages?|bullets?|slides?|headings?|columns?|rows?|items?|entries";
var LOOKS = "rounds?|pass(?:es)?|tries|attempts?|retries|times|looks?|reviews?|rechecks?|checks?|iterations?|search(?:es)?|quer(?:y|ies)|questions?";
var FOUND = "findings?|cases?|examples?|points?|options?|sources?|topics?|candidates?|suggestions?|ideas?|reasons?";
var MONEY = "dollars?|euros?|USD|EUR|DKK|kroner|kr";
var AMOUNT = `${LENGTH}|${LOOKS}|${FOUND}|${MONEY}`;
var WRITING = "words?|characters?|lines?|sentences?|paragraphs?|pages?|bullets?|slides?";
var TIME = "days?|weeks?|months?";
var COUNTED = String.raw`(?! times (?:an?|as|its|larger|longer|more|that|the)\b)(?:[ -](?!(?:or|and|to|of|in|per|for|a|the|more)\b)[a-z][\w'’-]*){0,3}?[ -](?:${AMOUNT})\b`;
var COUNT = String.raw`(?:(?:${NUMBER})${COUNTED}|(?:[$€£] ?|(?:USD|EUR|DKK) )\d[\d.,]*)`;
var SEVERAL = String.raw`(?:(?:${PLAIN_NUMBER})${COUNTED}|(?:[$€£] ?|(?:USD|EUR|DKK) )\d[\d.,]*)`;
var ORDER = "add|allow|answer|ask|be|check|cite|cut|do|end|fit|fix|give|hold|include|keep|leave|limit|list|look|make|name|open|pick|plan|propose|put|quote|raise|read|repeat|reply|report|retry|return|review|run|say|search|send|set|show|spend|start|stay|stop|take|try|use|write";
var TRY = "look|retry|search|try";
var LOOK = `${TRY}|ask|check|read|recheck|repair|review|run|test`;
var KEEP = "cut|end|fit|hold|keep|limit|reduce|shorten|stay|stop|trim|write";
var OPENS = String.raw`^|[.;:(] ?|\band |\bthen |\bso `;
var LIMITS = [
  new RegExp(String.raw`\b(?:at most|(?:no|not|never) more than|no longer than|a maximum of|max(?:imum|\.)?) (?:(?:the|about|around) )?${COUNT}`, "giu"),
  new RegExp(String.raw`\b(?:(?:in|to) (?:under|fewer than|less than)|within) (?:${NUMBER})(?: [a-z]+)? (?:${WRITING})\b`, "giu"),
  new RegExp(String.raw`\b${COUNT} (?:at (?:the )?most|or (?:less|fewer)|maximum|max)(?![\w-])`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:${ORDER})\b(?:(?!\b(?:if|when|that|which|files?)\b)[^.;:]){0,80}?\bup to ${SEVERAL}`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:${KEEP})\b(?:(?!\b(?:if|when|that|which|files?)\b)[^.;:]){0,80}?\b(?:to|under|below|within|fewer than|less than) ${SEVERAL}`, "giu"),
  new RegExp(String.raw`\bonly the (?:first|top|last|newest|best|worst) (?:${NUMBER}) (?:[a-z-]+ ){0,2}(?:${AMOUNT})\b`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:${ORDER}) only (?:the )?(?:${NUMBER}) (?:[a-z-]+ ){0,2}(?:${AMOUNT})\b`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:(?:${ORDER}) )?only the (?:first|top|last|newest|best|worst) (?:${LOOKS}|${FOUND})\b`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:${ORDER}) the top (?:${PLAIN_NUMBER}) (?:[a-z-]+ ){0,2}(?:${AMOUNT})\b`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:(?:${TRY}) (?:(?:it|them|again) )?|(?:${LOOK}) (?:[\w'’-]+ ){0,4}(?:only|just) )once(?=[.,;:)]|$)`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:cut|fit|hold|keep|limit|shorten|trim)\b(?:(?!\b(?:if|when|that|which|files?)\b)[^.;:]){0,80}?\bto (?:one|a single) (?:${WRITING})\b`, "giu"),
  new RegExp(String.raw`\b(?:stays?|keeps?) (?:under|below|within) (?:${PLAIN_NUMBER}) (?:${WRITING})\b`, "giu"),
  new RegExp(String.raw`(?<=${OPENS})(?:monitor|observe|watch)(?: (?:it|them|this))? for (?:${NUMBER}|${SPELLED}) (?:${TIME})\b`, "giu"),
  new RegExp(String.raw`\b(?:an?|set the) (?:limit|cap|budget|ceiling|maximum) (?:of|at) ${SEVERAL}`, "giu"),
  new RegExp(String.raw`\b(?:stop|end|finish|give up) after ${SEVERAL}`, "giu"),
  new RegExp(String.raw`\bafter (?:${SEVERAL}|(?:a|the) (?:second|third) [^,.;:]{1,30}), (?:stop|end|finish|give up)\b`, "giu"),
  new RegExp(String.raw`\b(?:\d+|${SPELLED})[ -](?:${TIME}) (?:of )?(?:(?!(?:from|to|in|for|before|after|and|or|the)\b)[\w-]+ ){0,3}(?:watch(?:ing)?|trial|canary|soak|telemetry|observation|probation)\b`, "giu"),
  new RegExp(String.raw`\b(?:repair|fix|add|do|review|read|check|ask|run|report|change|say|write|search)(?:e?s)? nothing (?:more|further)\b`, "giu"),
  new RegExp(String.raw`(?<!\b(?:have|has|had|is|are|was|were|be|there|if|with) )\b(?:no|without) (?:further|second|third) (?:rounds?|reviews?|looks?|checks?|questions?|tries|attempts?|search(?:es)?|runs?|passes)\b`, "giu")
];
var TELLS = /\b(?:had|was|were|held|found|took|got|made|ran|gave|sent|used|needed|lasted|reached|measured|counted|saw|observed|contained|returned|cost)\b[^.;:()]{0,40}$|\b(?:if|when|whenever|unless|while|until|once|whether|where)\b[^.;:,()]*$/iu;
var DOES = /\b(?:(?:has|have|is|are|can)\b(?: [\w'’-]+){0,4}|(?!(?:plus|this|always|thus|perhaps|besides|sometimes|its)\b)[a-z]{2,}[^s\W]s) ?$/iu;
var LIMITED = /\b(?:agent|author|brief|builder|gist|helper|answer|headline|reply|report|reviewer|summary|title|worker|you)s?\b(?!-)[^.;:,()]*$/iu;
var RETELLS = /\b(?:article|author|book|documentation|docs|guidance|guideline|paper|source|spec|specification|standard|study)s?\b[^.;]* (?:advises?|allows?|asks?|calls?|finds?|recommends?|requires?|says?|sets?|suggests?) /iu;
var ABOUT_A_PROGRAM = /^(?:It|This (?:command|tool|script|program|check|file)|`[^`]+`) |§(?!.*[.;]\s)/u;
var CALL = /`[^`]*\([^`]*`/gu;
var MONTH = "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec";
var DAY = new RegExp(String.raw`\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\.? (?:${MONTH})\b|\b(?:${MONTH}) \d{1,2}\b`, "u");
var LOOKED = /\b(?:as of|added|changed|checked|verified|updated|current|seen|read|valid|measured|documented|documentation|released?|version|written)\b[^.;]{0,30}$/iu;
var HAPPENED = /\b(?:was|were|had|did|didn['’]t|went|took|lost|broke|ran|cost|came|made|got|left|kept|sent|cut|hit|hid|gave|found|read|wrote|stood|saw|said|told|knew|grew|fell|held|paid|led|met|spent|built|bought|thought|brought|caught|began|forgot|chose|rose|threw|shut|(?!(?:bleed|breed|embed|exceed|feed|indeed|need|proceed|seed|shed|speed|succeed)\b)[a-z]{2,}ed)\b/iu;
var CAUSE = /\b(?:because|since|otherwise)\b([^.;]*)/giu;
var HARMS = /\b(?:bans|blocks|breaks|charges|corrupts|costs|crashes|deletes|drops|fails|freezes|hangs|hides|loses|misses|overflows|overwrites|refuses|rejects|stops working|times out|truncates|wastes)\b|\b(?:shows|gets|triggers|hits) (?:an?|the) (?:[\w'’-]+ ){0,2}(?:ban|block|bot check|captcha|error|rate limit|warning)\b|\b(?:can['’]t|cannot) be undone\b|\b(?:can|could|may|might|will|would) (?:[\w'’-]+ ){0,2}(?:ban|block|charge|corrupt|delete|destroy|erase|leak|lock|lose|overwrite|publish|send)\b/iu;
var WENT_WRONG = /\b(?:an?|the|one|two|three|several|some|many)\b(?: (?!(?:that|which|who|whatever|if|when)\b)[\w'’-]+){1,6} (?:(?:was|were|got|had been) (?:blocked|corrupted|cut off|deleted|hidden|lost|missed|overwritten|rejected|truncated|wasted)|broke|crashed|froze|hid|lost|missed|overflowed|overran|overwrote|ran out|timed out|wasted)\b/iu;
var CONDITION = /\b(?:if|when|whenever|unless|while|until|once|whether|where|each|every|any|whatever|that|which)\b[^.;:,()]*$/iu;
var QUOTED = /["“][^"“”]{2,}["”]/u;
var ISSUE = /(?<![\w&])(?:[\w.-]+\/[\w.-]+)?#\d+\b|\/(?:issues|pull)\/\d+\b/u;
var PAGE_LINK = /\]\((?![a-z][a-z0-9+.-]*:)([^)\s#]*)(?:#([^)\s]*))?\)/giu;
var IS_TIME = /(?:^|_)(?:AGE|DAYS|HOURS|MINUTES|MS|SECONDS|TIMEOUT)(?:_|$)/u;
var CONSTANT = /^\s*(?:export\s+)?(?:const\s+|let\s+)?((?:[A-Z][A-Z0-9]*_)*(?:LIMIT|BUDGET|MAX|MAXIMUM|CAP|MOST)(?:_[A-Z0-9]+)*)\s*(?::\s*\w+\s*)?=\s*([\d_]+)\b/u;
var visible = (text) => text.replace(LINK_RE, "$1").replace(/[*_`]/gu, "").replace(/\s+/gu, " ").trim().toLowerCase();
var normalWords = (text) => visible(text).replace(/["“”]/gu, "").replace(/\s+/gu, " ").trim();
var sentenceId = (sentence) => createHash("sha256").update(visible(sentence)).digest("hex").slice(0, 8);
function markdownPassages(text, firstLine) {
  const blocks = textBlocks(stripCodeFences2(text));
  const rows = new Map;
  const lines = text.split(/\r?\n/u);
  const passages = [];
  let lead = "";
  const parents = [];
  for (const block of blocks) {
    const line = block[0]?.line ?? 1;
    const own = block.map((part) => part.text).join(" ");
    const raw = lines[line - 1] ?? "";
    if (raw.trimStart().startsWith("|")) {
      rows.set(line, `${rows.get(line) ?? ""} ${own}`);
      passages.push({
        line: firstLine + line - 1,
        text: own,
        beside: raw,
        note: "",
        isConstant: false
      });
      continue;
    }
    const indent = /^(\s*)(?:[-*+]|\d+[.)])\s/u.exec(raw)?.[1]?.length;
    if (indent === undefined) {
      parents.length = 0;
      lead = own.endsWith(":") ? own : "";
    } else {
      while ((parents.at(-1)?.indent ?? -1) >= indent)
        parents.pop();
    }
    passages.push({
      line: firstLine + line - 1,
      text: own,
      beside: indent === undefined ? own : [own, lead, ...parents.map((parent) => parent.text)].join(`
`),
      note: "",
      isConstant: false
    });
    if (indent !== undefined)
      parents.push({ indent, text: own });
  }
  return passages;
}
var TOML_PART = /#[ \t]?(.*)|([\w-]+)[ \t]*=|(\[)|('''[\s\S]*?'''|"""(?:[^\\]|\\[\s\S])*?"""|"(?:[^"\\\n]|\\.)*"|'[^'\n]*')/gu;
function tomlText(raw) {
  if (raw.startsWith("'") || !raw.includes("\\")) {
    return raw.replace(/^('''|"""|'|")([\s\S]*)\1$/u, "$2");
  }
  const parsed = Result19.getOrUndefined(Toml2.parse(`text = ${raw}`))?.["text"];
  return Predicate12.isString(parsed) ? parsed : raw;
}
function tomlPassages(text, { pairs = [], quotes = [] }) {
  const own = [];
  const quoted = [];
  let note = "";
  let isNoteOpen = false;
  let key = "";
  let place = 0;
  for (const match of text.matchAll(TOML_PART)) {
    const [, comment, nextKey, opens, raw] = match;
    if (comment !== undefined) {
      note = isNoteOpen ? `${note} ${comment}` : comment;
      isNoteOpen = true;
      continue;
    }
    isNoteOpen = false;
    if (nextKey !== undefined)
      key = nextKey;
    if (raw === undefined) {
      if (nextKey !== undefined || opens !== undefined)
        place = 0;
      continue;
    }
    const line = text.slice(0, match.index).split(`
`).length;
    const found = markdownPassages(tomlText(raw), line);
    if (quotes.includes(key) || pairs.includes(key) && place === 0) {
      quoted.push(...found);
    } else {
      own.push(...found.map((passage) => ({ ...passage, note })));
    }
    place += 1;
  }
  return { own, quoted };
}
function constantPassages(text) {
  const passages = [];
  let comment = "";
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const said = /^\s*(?:#|\/\/|\/\*+|\*+\/?)\s?(.*?)(?:\*\/)?\s*$/u.exec(line);
    if (said) {
      comment += `${said[1] ?? ""} `;
      continue;
    }
    const name = CONSTANT.exec(line)?.[1];
    if (name !== undefined && !IS_TIME.test(name)) {
      passages.push({
        line: index + 1,
        text: line.trim(),
        beside: `${comment}${line}`,
        note: "",
        isConstant: true
      });
    }
    comment = "";
  }
  return passages;
}
function sentencesOf(passage) {
  return passage.isConstant ? [passage.text] : passage.text.split(SENTENCE_BREAK_RE).map((sentence) => sentence.trim()).filter((sentence) => sentence !== "");
}
function limitsIn(passage, sentence) {
  if (passage.isConstant)
    return [sentence.replace(/[;\s]+$/u, "")];
  const text = sentence.replace(LINK_RE, "$1").replace(/[*_]/gu, "").replace(/\s+/gu, " ");
  const told = text.replace(CALL, (code) => "§".repeat(code.length));
  const found = LIMITS.flatMap((pattern) => [...text.matchAll(pattern)].filter((match) => {
    const earlier = told.slice(0, match.index);
    return !(TELLS.test(earlier) || RETELLS.test(earlier) || ABOUT_A_PROGRAM.test(earlier) || DOES.test(earlier) && !LIMITED.test(earlier));
  }));
  const kept = [];
  for (const match of found.sort((a, b) => a[0].length - b[0].length)) {
    const isApart = ({ 0: words, index }) => match.index >= index + words.length || index >= match.index + match[0].length;
    if (kept.every(isApart))
      kept.push(match);
  }
  return [
    ...new Set(kept.sort((a, b) => a.index - b.index).map(([hit]) => hit))
  ];
}
var SPELLED_NUMBER = new RegExp(String.raw`\b(?:${SPELLED})\b`, "iu");
var ANY_NUMBER = new RegExp(String.raw`\b(?:${NUMBER})\b`, "gu");
var ANY_THING = new RegExp(String.raw`\b(?:${AMOUNT}|${TIME})\b`, "giu");
var numberIn = (limit) => {
  const word = /\d[\d.,_]*\d|\d/u.exec(limit)?.[0];
  if (word !== undefined)
    return Number(word.replace(/[,_]/gu, ""));
  const spelled = SPELLED_NUMBER.exec(limit)?.[0];
  return spelled === undefined ? Number.NaN : WORDS.indexOf(spelled.toLowerCase()) + 1;
};
var thingsIn = (limit) => [...visible(limit).matchAll(ANY_THING)].map(([word]) => word.replace(/s$/u, ""));
function names(text, limit) {
  const said = visible(text);
  const own = visible(limit);
  if (said.includes(own))
    return true;
  const count = numberIn(own);
  if (Number.isNaN(count))
    return false;
  return (said.match(ANY_NUMBER) ?? []).some((word) => numberIn(word) === count) && thingsIn(own).some((word) => said.includes(word));
}
function givesReason(text, settings) {
  const day = DAY.exec(text);
  if (day !== null && settings.answer !== undefined && settings.answer.test(text)) {
    return true;
  }
  const decides = settings.deciders.some((decider) => text.toLowerCase().includes(decider.toLowerCase()));
  if (decides && (day !== null || QUOTED.test(text)))
    return true;
  const told = text.split(SENTENCE_BREAK_RE);
  return told.some((sentence) => {
    const on = DAY.exec(sentence);
    if (on !== null && HAPPENED.test(sentence) && !LOOKED.test(sentence.slice(0, on.index))) {
      return true;
    }
    const wrong = WENT_WRONG.exec(sentence);
    if (wrong !== null && !CONDITION.test(sentence.slice(0, wrong.index))) {
      return true;
    }
    return [...sentence.matchAll(CAUSE)].some(([, cause = ""]) => HAPPENED.test(cause) || HARMS.test(cause));
  });
}
function losesReason(before, after, settings) {
  const kept = new Set(markdownPassages(after, 1).map(({ text }) => text));
  return markdownPassages(before, 1).some(({ beside, text }) => !kept.has(text) && (givesReason(beside, settings) || ISSUE.test(beside)));
}
function linkedPart(page, anchor) {
  if (anchor === undefined || anchor === "")
    return page;
  const slug = (heading) => visible(heading).replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s/gu, "-");
  const lines = stripCodeFences2(page).split(/\r?\n/u);
  const level = (line) => /^(#{1,6})\s/u.exec(line)?.[1]?.length;
  const from = lines.findIndex((line) => level(line) !== undefined && slug(line.replace(/^#+\s+/u, "")) === anchor.toLowerCase());
  if (from === -1)
    return "";
  const depth = level(lines[from] ?? "") ?? 1;
  const to = lines.findIndex((line, at) => at > from && (level(line) ?? 7) <= depth);
  return lines.slice(from, to === -1 ? undefined : to).join(`
`);
}
var linksOf = (file, text) => [...text.matchAll(PAGE_LINK)].map(([, target = "", anchor]) => ({
  anchor,
  page: target === "" ? file : path17.posix.normalize(path17.posix.join(path17.posix.dirname(file), target))
})).filter(({ page }) => page.endsWith(".md") && !page.startsWith("../"));
var linkedPages = (texts) => [
  ...new Set([...texts].flatMap(([file, text]) => linksOf(file, text).map(({ page }) => page)))
];
function hasReason(file, passage, limit, settings, pages) {
  if (givesReason(passage.beside, settings) || ISSUE.test(passage.beside)) {
    return true;
  }
  if (names(passage.note, limit) && givesReason(passage.note, settings)) {
    return true;
  }
  return linksOf(file, passage.beside).some(({ anchor, page }) => markdownPassages(linkedPart(pages.get(page) ?? "", anchor), 1).some((part) => names(part.text, limit) && givesReason(part.beside, settings)));
}
var wordsOf = (text) => new Set(visible(text).match(/\p{L}{3,}/gu));
var IS_ORDER = new RegExp(String.raw`^(?:${ORDER})$`, "u");
var singular = (word) => word.replace(/s$/u, "");
var kindOf = (limit) => thingsIn(limit).join(" ") || visible(limit);
function likeness(was, is) {
  if (was.passage.isConstant !== is.passage.isConstant)
    return 0;
  const before = numberIn(was.limit);
  const count = numberIn(is.limit);
  const isSameFile = was.file === is.file;
  if (is.passage.isConstant) {
    const old = CONSTANT.exec(was.limit)?.[1] ?? "";
    const name = CONSTANT.exec(is.limit)?.[1] ?? "";
    if (old === name)
      return isSameFile ? 3 : 2;
    const isRenamed = old.endsWith(`_${name}`) || name.endsWith(`_${old}`);
    return isRenamed && count === before ? 1 : 0;
  }
  const oldWords = wordsOf(was.sentence);
  const words = wordsOf(is.sentence);
  const shared = [...words].filter((word) => oldWords.has(word)).length;
  const alike = shared / Math.max(words.size, oldWords.size, 1);
  if (kindOf(was.limit) === kindOf(is.limit) && shared * 2 >= Math.min(words.size, oldWords.size)) {
    const step = Math.abs(count - before) / (count + before);
    return (isSameFile ? 2 : 1) + alike - (Number.isNaN(step) ? 0 : step / 10);
  }
  const things = thingsIn(is.limit);
  return isSameFile && count === before && thingsIn(was.limit).some((thing) => things.includes(thing)) ? (1 + alike) / 4 : 0;
}
function earlierLimits(was, is) {
  const pairs = new Map;
  const free = new Set(was);
  const pair = (later, earlier) => {
    pairs.set(later, earlier);
    free.delete(earlier);
  };
  const sameWords = ({ limit, sentence }) => `${visible(sentence)}
${visible(limit)}`;
  const exact = [
    (placed) => [placed.file, placed.passage.beside, sameWords(placed)].join(`
`),
    (placed) => [placed.file, sameWords(placed)].join(`
`),
    sameWords
  ];
  for (const key of exact) {
    const byKey = Map.groupBy(free, key);
    for (const later of is) {
      if (pairs.has(later))
        continue;
      const same = (byKey.get(key(later)) ?? []).filter((one) => free.has(one));
      const earlier = same.find(({ hasReason }) => hasReason === later.hasReason) ?? same[0];
      if (earlier !== undefined)
        pair(later, earlier);
    }
  }
  const alike = is.filter((later) => !pairs.has(later)).flatMap((later) => [...free].map((earlier) => ({
    earlier,
    later,
    score: likeness(earlier, later)
  }))).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score);
  for (const { earlier, later } of alike) {
    if (!pairs.has(later) && free.has(earlier))
      pair(later, earlier);
  }
  return pairs;
}
function repeats(added, standing) {
  if (numberIn(added.limit) !== numberIn(standing.limit))
    return false;
  if (added.passage.isConstant || standing.passage.isConstant) {
    const name = CONSTANT.exec(added.limit)?.[1];
    return name !== undefined && name === CONSTANT.exec(standing.limit)?.[1];
  }
  if (added.file !== standing.file || kindOf(added.limit) !== kindOf(standing.limit)) {
    return false;
  }
  const about = [
    ...wordsOf(visible(standing.sentence).replace(visible(standing.limit), " "))
  ].filter((word) => !IS_ORDER.test(word));
  const words = [...wordsOf(added.sentence)];
  const shared = about.filter((word) => words.some((other) => singular(other) === singular(word))).length;
  return about.length > 0 && shared * 4 >= about.length * 3;
}
var constantNames = (text) => constantPassages(text).flatMap((passage) => {
  const name = CONSTANT.exec(passage.text)?.[1];
  return name === undefined ? [] : [name];
});
function findNewLimits(files, settings, pages, oldPages) {
  const isIgnored = matches(settings.ignore ?? []);
  const isText = matches(settings.texts);
  const isTest = matches(settings.tests ?? []);
  const measured = settings.measured ?? [];
  const passagesOf = (file, text) => {
    if (isText(file) && !isIgnored(file)) {
      return path17.extname(file) === ".toml" ? tomlPassages(text, settings) : { own: markdownPassages(text, 1), quoted: [] };
    }
    const isMeasure = isTest(file) && measured.some((name) => text.includes(name));
    return { own: isMeasure ? constantPassages(text) : [], quoted: [] };
  };
  const isOwnMeasure = (file, text) => /\.(?:py|[cm]?[jt]s)$/u.test(file) && measured.some((name) => text.includes(name));
  const limitsOf = (file, passages, linked) => passages.flatMap((passage) => sentencesOf(passage).flatMap((sentence) => limitsIn(passage, sentence).map((limit) => ({
    file,
    passage,
    sentence,
    limit,
    hasReason: hasReason(file, passage, limit, settings, linked)
  }))));
  const was = files.flatMap(({ file, before, after }) => {
    const { own } = passagesOf(file, before);
    const moved = file.endsWith(".md") ? markdownPassages(before, 1) : isOwnMeasure(file, before) ? constantPassages(before) : [];
    const { quoted } = passagesOf(file, after);
    return limitsOf(file, [...own.length > 0 ? own : moved, ...quoted], oldPages);
  });
  const is = files.flatMap(({ file, after }) => limitsOf(file, passagesOf(file, after).own, pages));
  const earlier = earlierLimits(was, is);
  const isNew = (placed) => {
    const old = earlier.get(placed);
    return old === undefined || old.hasReason || numberIn(placed.limit) < numberIn(old.limit);
  };
  const standing = is.filter((placed) => !isNew(placed));
  return [
    ...Map.groupBy(is.filter((placed) => !placed.hasReason && isNew(placed) && (earlier.has(placed) || !standing.some((other) => repeats(placed, other)))), ({ file, passage, sentence }) => `${file}:${String(passage.line)}:${sentence}`).values()
  ].flatMap(([placed]) => placed === undefined ? [] : [
    {
      file: placed.file,
      line: placed.passage.line,
      sentence: placed.sentence,
      limit: placed.limit,
      id: sentenceId(placed.sentence)
    }
  ]);
}

// src/ratchet.ts
import { spawn as spawn6, spawnSync as spawnSync3 } from "node:child_process";
import * as fs10 from "node:fs";
import * as os3 from "node:os";
import * as path19 from "node:path";
import { fileURLToPath as fileURLToPath3 } from "node:url";
import { Console as Console6, Effect as Effect17, Result as Result20, Schema as Schema15 } from "effect";

// src/effect-tsgo-env.ts
import * as fs9 from "node:fs";
import { createRequire as createRequire2 } from "node:module";
import * as path18 from "node:path";
import { fileURLToPath as fileURLToPath2 } from "node:url";
function isRecord3(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var TOOLCHAIN_PACKAGES2 = [
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo"
];
var GUARDED_PACKAGES2 = new Set(TOOLCHAIN_PACKAGES2);
var TYPESCRIPT_PACKAGES2 = ["typescript", "@typescript/native"];
var TSRS_REPLACEMENT_TARGETS2 = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64-gnu",
  "linux-arm64-gnu",
  "win32-x64",
  "win32-arm64"
]);
function requireFrom2(location) {
  return createRequire2(location);
}
function pathExists2(target) {
  return fs9.existsSync(target);
}
function realPath2(target) {
  return fs9.realpathSync(target);
}
function safeRealPath2(target) {
  try {
    return realPath2(target);
  } catch {
    return path18.resolve(target);
  }
}
function isWithinDir2(candidate, dir) {
  const rel = path18.relative(dir, candidate);
  return rel === "" || !rel.startsWith("..") && !path18.isAbsolute(rel);
}
function addUniqueDir2(dirs, dir) {
  if (dir.length > 0 && !dirs.includes(dir) && pathExists2(dir)) {
    dirs.push(dir);
  }
}
function resolveBundledNodeModules2(pkgRoot) {
  const realPkgRoot = realPath2(pkgRoot);
  const candidates = [
    path18.join(realPkgRoot, "node_modules"),
    path18.dirname(realPkgRoot)
  ];
  const dirs = [];
  for (const dir of candidates) {
    if (pathExists2(path18.join(dir, "oxlint")) || pathExists2(path18.join(dir, "typescript"))) {
      dirs.push(dir);
    }
  }
  const baseDirs = [...dirs];
  for (const dir of baseDirs) {
    for (const pkg of TOOLCHAIN_PACKAGES2) {
      const pkgDir = path18.join(dir, ...pkg.split("/"));
      if (!pathExists2(pkgDir))
        continue;
      const realPkgDir = realPath2(pkgDir);
      const nestedNodeModules = path18.join(realPkgDir, "node_modules");
      addUniqueDir2(dirs, nestedNodeModules);
      const parentNodeModules = pkg.startsWith("@") ? path18.dirname(path18.dirname(realPkgDir)) : path18.dirname(realPkgDir);
      if (path18.basename(parentNodeModules) === "node_modules") {
        addUniqueDir2(dirs, parentNodeModules);
      }
    }
  }
  return dirs;
}
function resolveProjectRoot2(pkgRoot, cwd) {
  const realCwd = realPath2(cwd);
  const realPkgRoot = realPath2(pkgRoot);
  const sep = path18.sep;
  const marker = `${sep}node_modules${sep}`;
  const markerIdx = realPkgRoot.indexOf(marker);
  if (markerIdx > 0) {
    const owner = realPkgRoot.slice(0, markerIdx);
    const rel = path18.relative(owner, realCwd);
    if (rel === "" || !rel.startsWith("..") && !path18.isAbsolute(rel)) {
      return owner;
    }
  }
  return realCwd;
}
function appendNodePath2(existing, bundledDirs, delimiter = path18.delimiter) {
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
  const bin = isRecord3(pkgJson) ? pkgJson["bin"] : undefined;
  if (isRecord3(bin)) {
    const entry = bin["effect-tsgo"];
    if (typeof entry === "string" && entry.length > 0) {
      return entry;
    }
  }
  throw new Error("@effect/tsgo/package.json does not declare an effect-tsgo bin entry.");
}
function withFewThreads2(args) {
  const typed = args.includes("--type-aware") || args.includes("--type-check");
  const chosen = args.some((arg) => /^--threads(?:=|$)/u.test(arg));
  return typed && !chosen ? ["--threads=2", ...args] : args;
}
function parseProxyInvocation2(argv) {
  const arg0 = argv[0];
  let tsrsLint;
  if (arg0 === "--tsrs-lint") {
    tsrsLint = { version: undefined };
  } else if (arg0 !== undefined && arg0.startsWith("--tsrs-lint=")) {
    tsrsLint = { version: arg0.slice(12) };
  }
  const [first, ...args] = tsrsLint === undefined ? argv : argv.slice(1);
  if (first === undefined)
    return;
  const sep = first.indexOf("@");
  const tool = sep === -1 ? first : first.slice(0, sep);
  if (tool !== "tsc" && tool !== "tsrs" && tool !== "oxlint" && tool !== "vp") {
    return;
  }
  return {
    tool,
    version: sep === -1 ? undefined : first.slice(sep + 1),
    tsrsLint,
    args
  };
}
function isGlibc2() {
  if (process.platform !== "linux")
    return false;
  const reportApi = process.report;
  const report = typeof reportApi?.getReport === "function" ? reportApi.getReport() : undefined;
  return isRecord3(report) && isRecord3(report["header"]) && typeof report["header"]["glibcVersionRuntime"] === "string";
}
function toRecordOfRecords2(value) {
  if (!isRecord3(value))
    return;
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    if (isRecord3(entry))
      out[key] = entry;
  }
  return out;
}
function loadJson2(requireFn, filePath) {
  try {
    return requireFn(filePath);
  } catch {
    return;
  }
}
function loadUpstreamManifest2(requireFromTsgo, platformDir) {
  const raw = loadJson2(requireFromTsgo, path18.join(platformDir, "lib", "upstream.json"));
  if (!isRecord3(raw) || raw["schemaVersion"] !== 5)
    return;
  const tags = toRecordOfRecords2(raw["tags"]);
  const components = toRecordOfRecords2(raw["components"]);
  if (tags === undefined || components === undefined)
    return;
  return { tags, components };
}
function selectVersion2(upstream, component, requested, installed) {
  const compMap = upstream.components[component];
  const tagMap = upstream.tags[component];
  if (compMap === undefined || tagMap === undefined)
    return;
  if (requested !== undefined) {
    if (requested === "")
      return;
    const tagVal = Object.hasOwn(tagMap, requested) ? tagMap[requested] : undefined;
    const resolved = typeof tagVal === "string" ? tagVal : requested;
    return Object.hasOwn(compMap, resolved) ? resolved : undefined;
  }
  if (installed !== undefined && Object.hasOwn(compMap, installed)) {
    return installed;
  }
  const latest = tagMap["latest"];
  return typeof latest === "string" && Object.hasOwn(compMap, latest) ? latest : undefined;
}
function packagedComponentPath2(platformDir, upstream, component, version, fileName) {
  const latestTs = upstream.tags["typescript"]?.["latest"];
  if (component === "typescript" && version === latestTs) {
    return path18.join(platformDir, "lib", fileName);
  }
  return path18.join(platformDir, "artifacts", component, version, fileName);
}
function toExecutablePath2(filePath) {
  return process.platform === "win32" && filePath.length >= 248 ? path18.win32.toNamespacedPath(filePath) : filePath;
}
function ensureExecutable2(filePath) {
  if (!pathExists2(filePath))
    return false;
  if (process.platform === "win32")
    return true;
  try {
    fs9.accessSync(filePath, fs9.constants.X_OK);
    return true;
  } catch {
    try {
      fs9.chmodSync(filePath, 493);
      return true;
    } catch {
      return false;
    }
  }
}
function isTrustedResolution2(resolved, realProjectRoot, realBundledDirs) {
  const resolvedAbs = path18.resolve(resolved);
  const resolvedReal = safeRealPath2(resolved);
  if (realProjectRoot.length > 0 && (isWithinDir2(resolvedAbs, realProjectRoot) || isWithinDir2(resolvedReal, realProjectRoot))) {
    return true;
  }
  for (const dir of realBundledDirs) {
    if (isWithinDir2(resolvedAbs, dir) || isWithinDir2(resolvedReal, dir)) {
      return true;
    }
  }
  return false;
}
function readInstalledPkg2(packageJsonPath) {
  const parsed = requireFrom2(packageJsonPath)(packageJsonPath);
  if (!isRecord3(parsed) || typeof parsed["version"] !== "string") {
    throw new Error(`${packageJsonPath} does not contain a version.`);
  }
  const binRaw = parsed["bin"];
  const bin = typeof binRaw === "string" || isRecord3(binRaw) ? binRaw : undefined;
  return { packageJsonPath, version: parsed["version"], bin };
}
function nodeModulesAbove2(from) {
  const dirs = [];
  for (let dir = from;; dir = path18.dirname(dir)) {
    if (path18.basename(dir) !== "node_modules") {
      dirs.push(path18.join(dir, "node_modules"));
    }
    if (dir === path18.dirname(dir))
      return dirs;
  }
}
function findPackageJson2(dirs, pkgName) {
  const found = dirs.map((dir) => path18.join(dir, pkgName, "package.json")).find(pathExists2);
  return found === undefined ? undefined : realPath2(found);
}
function resolvePackage2(from, pkgName, nodePath, realProjectRoot, bundledDirs, realBundledDirs) {
  const found = findPackageJson2([...nodeModulesAbove2(from), ...nodePath], pkgName);
  if (found === undefined)
    return;
  const trusted = !GUARDED_PACKAGES2.has(pkgName) || isTrustedResolution2(found, realProjectRoot, realBundledDirs);
  return readInstalledPkg2(trusted ? found : findPackageJson2(bundledDirs, pkgName) ?? found);
}
function packageBinPath2(installed, binName) {
  const raw = typeof installed.bin === "string" ? installed.bin : isRecord3(installed.bin) ? installed.bin[binName] : undefined;
  if (typeof raw !== "string" || raw.length === 0)
    return;
  return path18.resolve(path18.dirname(installed.packageJsonPath), raw);
}
function isNativeTypescriptVersion2(version) {
  const match = /^\s*(\d+)/u.exec(version);
  return match !== null && Number(match[1]) >= 7;
}
function oxlintPlatformTarget2(glibc) {
  const { platform, arch } = process;
  if (arch !== "x64" && arch !== "arm64")
    return;
  if (platform !== "linux" && platform !== "darwin" && platform !== "win32") {
    return;
  }
  const packageTarget = `${platform}-${arch}`;
  const codeTarget = platform === "linux" ? `${packageTarget}-${glibc ? "gnu" : "musl"}` : packageTarget;
  const oxlintTarget = platform === "win32" ? `${codeTarget}-msvc` : codeTarget;
  return {
    oxlintBinding: `oxlint.${oxlintTarget}.node`,
    tsgolintExecutable: platform === "win32" ? "tsgolint.exe" : "tsgolint"
  };
}
function tsrsReplacementPath2(platformDir, upstream, version, env, glibc) {
  const { platform, arch } = process;
  if (platform === "linux" && !glibc)
    return;
  const target = platform === "linux" ? `${platform}-${arch}-gnu` : `${platform}-${arch}`;
  if (!TSRS_REPLACEMENT_TARGETS2.has(target))
    return;
  const exeName = platform === "win32" ? "tsrs.exe" : "tsrs";
  const overrideDir = env["EFFECT_TSGO_TSRS_DIR"];
  if (overrideDir !== undefined && overrideDir.length > 0) {
    if (!path18.isAbsolute(overrideDir))
      return;
  }
  const exe = overrideDir !== undefined && overrideDir.length > 0 ? path18.join(overrideDir, version, exeName) : packagedComponentPath2(platformDir, upstream, "tsrs", version, exeName);
  if (!pathExists2(path18.join(path18.dirname(exe), "lib.d.ts")))
    return;
  if (!ensureExecutable2(exe))
    return;
  return toExecutablePath2(exe);
}
function normalizePreload2(filePath) {
  const normalized = process.platform === "win32" ? filePath.replaceAll("\\", "/") : filePath;
  return /["\\]/u.test(normalized) ? undefined : normalized;
}
function resolveDirectProxy2(options) {
  const invocation = parseProxyInvocation2(options.args);
  if (invocation === undefined)
    return;
  const requireFromTsgo = requireFrom2(options.tsgoPkgJsonPath);
  const platformPkgName = `@effect/tsgo-${process.platform}-${process.arch}`;
  let platformPkgJsonPath;
  try {
    platformPkgJsonPath = requireFromTsgo.resolve(`${platformPkgName}/package.json`);
  } catch {
    return;
  }
  const platformDir = path18.dirname(platformPkgJsonPath);
  const upstream = loadUpstreamManifest2(requireFromTsgo, platformDir);
  if (upstream === undefined)
    return;
  const realProjectRoot = safeRealPath2(options.projectRoot);
  const realBundledDirs = options.bundledDirs.map(safeRealPath2);
  const cwdScope = safeRealPath2(options.cwd);
  const nodePath = (options.env["NODE_PATH"] ?? "").split(path18.delimiter).filter((dir) => dir.length > 0);
  const findInScope = (scope, pkgName) => resolvePackage2(scope, pkgName, nodePath, realProjectRoot, options.bundledDirs, realBundledDirs);
  if (invocation.tool === "tsc") {
    if (invocation.tsrsLint !== undefined)
      return;
    let installedTs;
    if (invocation.version === undefined) {
      for (const pkgName of TYPESCRIPT_PACKAGES2) {
        const found = findInScope(cwdScope, pkgName);
        if (found !== undefined && isNativeTypescriptVersion2(found.version)) {
          installedTs = found.version;
          break;
        }
      }
    }
    const ver = selectVersion2(upstream, "typescript", invocation.version, installedTs);
    if (ver === undefined)
      return;
    const exeName = process.platform === "win32" ? "tsc.exe" : "tsc";
    const exe = packagedComponentPath2(platformDir, upstream, "typescript", ver, exeName);
    if (!ensureExecutable2(exe))
      return;
    return {
      command: toExecutablePath2(exe),
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  const glibc = isGlibc2();
  const vitePlusPkg = findInScope(cwdScope, "vite-plus");
  const scopes = vitePlusPkg === undefined ? [cwdScope] : [cwdScope, path18.dirname(vitePlusPkg.packageJsonPath)];
  const findInstalledTsrs = (vitePlusFirst) => {
    const ordered = vitePlusFirst ? [...scopes].reverse() : scopes;
    for (const scope of ordered) {
      const found = findInScope(scope, "tsrs");
      if (found !== undefined)
        return found.version;
    }
    return;
  };
  if (invocation.tool === "tsrs") {
    if (invocation.tsrsLint !== undefined)
      return;
    const installedTsrs = invocation.version === undefined ? findInstalledTsrs(false) : undefined;
    const ver = selectVersion2(upstream, "tsrs", invocation.version, installedTsrs);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath2(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    return {
      command: exe,
      args: invocation.args,
      cwd: options.cwd,
      env: options.env
    };
  }
  if (invocation.version !== undefined)
    return;
  if (process.platform === "linux" && !glibc)
    return;
  const target = oxlintPlatformTarget2(glibc);
  if (target === undefined)
    return;
  if (invocation.tool === "vp" && vitePlusPkg === undefined)
    return;
  let oxlintPkg;
  let tsgolintPkg;
  for (const scope of scopes) {
    const foundOxlint = findInScope(scope, "oxlint");
    if (foundOxlint !== undefined) {
      oxlintPkg = foundOxlint;
      tsgolintPkg = findInScope(scope, "oxlint-tsgolint");
      break;
    }
  }
  if (oxlintPkg === undefined)
    return;
  const oxlintComp = upstream.components["oxlint"];
  if (oxlintComp === undefined || !Object.hasOwn(oxlintComp, oxlintPkg.version)) {
    return;
  }
  const binding = packagedComponentPath2(platformDir, upstream, "oxlint", oxlintPkg.version, target.oxlintBinding);
  if (!pathExists2(binding))
    return;
  const installedTsrs = findInstalledTsrs(invocation.tool === "vp");
  const tsrsIsLinter = invocation.tsrsLint === undefined && tsgolintPkg === undefined && installedTsrs !== undefined;
  let tsrsBinary;
  if (installedTsrs !== undefined) {
    const tsrsComp = upstream.components["tsrs"];
    if (tsrsComp !== undefined && Object.hasOwn(tsrsComp, installedTsrs)) {
      tsrsBinary = tsrsReplacementPath2(platformDir, upstream, installedTsrs, options.env, glibc);
    }
    if (tsrsIsLinter && tsrsBinary === undefined)
      return;
  }
  let linter;
  if (invocation.tsrsLint !== undefined) {
    if (invocation.tsrsLint.version === "")
      return;
    const ver = selectVersion2(upstream, "tsrs", invocation.tsrsLint.version, invocation.tsrsLint.version === undefined ? findInstalledTsrs(false) : undefined);
    if (ver === undefined)
      return;
    const exe = tsrsReplacementPath2(platformDir, upstream, ver, options.env, glibc);
    if (exe === undefined)
      return;
    linter = { kind: "tsrs", executable: exe };
  } else if (tsrsIsLinter && tsrsBinary !== undefined) {
    linter = { kind: "tsrs", executable: tsrsBinary };
  } else if (tsgolintPkg !== undefined) {
    const tsgolintComp = upstream.components["oxlint-tsgolint"];
    if (tsgolintComp === undefined || !Object.hasOwn(tsgolintComp, tsgolintPkg.version)) {
      return;
    }
    const exe = packagedComponentPath2(platformDir, upstream, "oxlint-tsgolint", tsgolintPkg.version, target.tsgolintExecutable);
    if (!ensureExecutable2(exe))
      return;
    linter = { kind: "tsgolint", executable: toExecutablePath2(exe) };
  }
  let bridgePath;
  try {
    bridgePath = requireFromTsgo.resolve("@effect/tsgo/oxlint-bridge");
  } catch {
    return;
  }
  const normalizedBridge = normalizePreload2(bridgePath);
  if (normalizedBridge === undefined)
    return;
  const targetBin = invocation.tool === "vp" ? vitePlusPkg !== undefined ? packageBinPath2(vitePlusPkg, "vp") : undefined : packageBinPath2(oxlintPkg, "oxlint");
  if (targetBin === undefined)
    return;
  const nextEnv = { ...options.env };
  nextEnv["OXLINT_TSGOLINT_CHECKER_SCHEDULING"] ??= "affinity";
  if (linter !== undefined) {
    delete nextEnv["EFFECT_TSGO_TSGOLINT_MODE"];
    nextEnv["EFFECT_TSGO_TSGOLINT_PATH"] = linter.executable;
    if (linter.kind === "tsrs") {
      nextEnv["EFFECT_TSGO_TSGOLINT_MODE"] = "tsrs";
    }
  }
  nextEnv["EFFECT_TSGO_OXLINT_BINDING"] = binding;
  if (tsrsBinary !== undefined) {
    nextEnv["TSRS_BINARY"] = tsrsBinary;
  }
  nextEnv["NODE_OPTIONS"] = prependRuntimeOption2(nextEnv["NODE_OPTIONS"], `--require "${normalizedBridge}"`, normalizedBridge);
  nextEnv["BUN_OPTIONS"] = prependRuntimeOption2(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedBridge}"`, normalizedBridge);
  return {
    command: process.execPath,
    args: [
      targetBin,
      ...invocation.tool === "oxlint" ? withFewThreads2(invocation.args) : invocation.args
    ],
    cwd: options.cwd,
    env: nextEnv
  };
}
function bundledEffectTsgo2(options) {
  const here = path18.dirname(fileURLToPath2(options.entryUrl));
  const pkgRoot = path18.resolve(here, "..");
  const cwd = options.cwd ?? process.cwd();
  const bundledDirs = resolveBundledNodeModules2(pkgRoot);
  const projectRoot = resolveProjectRoot2(pkgRoot, cwd);
  const requireFromHere = requireFrom2(options.entryUrl);
  const tsgoPkgJsonPath = requireFromHere.resolve("@effect/tsgo/package.json");
  const nextEnv = { ...options.env };
  const nextNodePath = appendNodePath2(options.env["NODE_PATH"], bundledDirs);
  if (nextNodePath !== undefined) {
    nextEnv["NODE_PATH"] = nextNodePath;
  }
  const guardCandidates = [
    path18.join(here, "effect-tsgo-guard.cjs"),
    path18.join(pkgRoot, "dist", "effect-tsgo-guard.cjs")
  ];
  const guardPath = guardCandidates.find(pathExists2);
  if (bundledDirs.length > 0 && guardPath !== undefined) {
    const normalizedGuard = normalizePreload2(guardPath);
    if (normalizedGuard !== undefined) {
      nextEnv["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] = bundledDirs.join(path18.delimiter);
      nextEnv["EFFECT_CONFIG_PROJECT_ROOT"] = projectRoot;
      nextEnv["NODE_OPTIONS"] = prependRuntimeOption2(nextEnv["NODE_OPTIONS"], `--require "${normalizedGuard}"`, normalizedGuard);
      nextEnv["BUN_OPTIONS"] = prependRuntimeOption2(nextEnv["BUN_OPTIONS"], `"--preload=${normalizedGuard}"`, normalizedGuard);
    }
  }
  let direct;
  try {
    direct = resolveDirectProxy2({
      args: options.args,
      cwd,
      env: nextEnv,
      bundledDirs,
      projectRoot,
      tsgoPkgJsonPath
    });
  } catch {}
  if (direct !== undefined) {
    return direct;
  }
  const tsgoPkgJson = requireFromHere(tsgoPkgJsonPath);
  const tsgoBin = path18.resolve(path18.dirname(tsgoPkgJsonPath), extractEffectTsgoBin2(tsgoPkgJson));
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

class RatchetError extends Schema15.TaggedError()("RatchetError", { message: Schema15.String }) {
}
var Settings = Schema15.Struct({
  ignore: Schema15.optionalKey(Schema15.Array(Schema15.String)),
  exempt: Schema15.optionalKey(Schema15.Record(Schema15.String, Schema15.String.check(Schema15.isPattern(/\S/u))))
});
var decodeSettings = Schema15.decodeUnknownResult(Settings, {
  onExcessProperty: "error"
});
var decodeReport = Schema15.decodeUnknownResult(Schema15.Struct({
  diagnostics: Schema15.Array(Schema15.Struct({
    code: Schema15.optionalKey(Schema15.String),
    message: Schema15.String,
    filename: Schema15.String,
    labels: Schema15.Array(Schema15.Struct({ span: Schema15.Struct({ line: Schema15.Int }) }))
  }))
}), { onExcessProperty: "ignore" });
var ownText = (cause) => cause instanceof Error ? cause.message : String(cause);
var attempt = (what, run) => Effect17.try({
  try: run,
  catch: (cause) => new RatchetError({ message: `Cannot ${what}: ${ownText(cause)}` })
});
var orFail = (result, what) => Effect17.fromResult(Result20.mapError(result, (reason) => new RatchetError({ message: `${what}: ${reason}` })));
var packageRoot = path19.resolve(path19.dirname(fileURLToPath3(import.meta.url)), "..");
var readReport = (stdout) => Result20.flatMap(Result20.mapError(parseJsonc(stdout.slice(Math.max(0, stdout.search(/\{\s*"diagnostics"/u)))), String), (value) => Result20.mapError(decodeReport(value), String));
var lint = Effect17.fn("lint")(function* (files, settings, env) {
  if (files.size === 0)
    return { found: [], unreadable: [] };
  const run = yield* Effect17.acquireUseRelease(attempt("make a folder for copies", () => fs10.mkdtempSync(path19.join(os3.tmpdir(), "effect-ratchet-"))), (copies) => Effect17.gen(function* () {
    const command = yield* attempt("prepare Oxlint copies", () => {
      for (const [file, text] of [...files, ...OWN_FILES]) {
        const target = path19.join(copies, file);
        fs10.mkdirSync(path19.dirname(target), { recursive: true });
        fs10.writeFileSync(target, text.replace(/(?<=\b(?:eslint|oxlint)-)disable/gu, "ignored"));
      }
      return bundledEffectTsgo2({
        entryUrl: import.meta.url,
        args: [
          "oxlint",
          `--config=${path19.join(packageRoot, "oxlint", "ratchet.json")}`,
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
    });
    return yield* Effect17.tryPromise({
      try: (signal) => {
        const { promise, resolve } = Promise.withResolvers();
        const proc = spawn6(command.command, [...command.args], {
          cwd: command.cwd,
          env: command.env,
          signal,
          stdio: ["ignore", "pipe", "pipe"]
        });
        const outChunks = [];
        const errChunks = [];
        proc.stdout.on("data", (chunk) => outChunks.push(chunk));
        proc.stderr.on("data", (chunk) => errChunks.push(chunk));
        proc.once("error", (error) => {
          resolve({
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            error
          });
        });
        proc.once("close", () => {
          resolve({
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            error: undefined
          });
        });
        return promise;
      },
      catch: (cause) => new RatchetError({
        message: `Cannot run Oxlint: ${ownText(cause)}`
      })
    });
  }), (copies) => Effect17.sync(() => fs10.rmSync(copies, { recursive: true, force: true })));
  const report = yield* orFail(Result20.mapError(readReport(run.stdout), (reason) => run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || reason)), "Oxlint gave no report");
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
var readSettings = Effect17.fn("readSettings")(function* (root) {
  const target = path19.join(root, RATCHET_FILE);
  const text = yield* attempt(`read ${target}`, () => fs10.existsSync(target) ? fs10.readFileSync(target, "utf8") : "{}");
  const settings = yield* orFail(Result20.flatMap(Result20.mapError(parseJsonc(text), String), (value) => Result20.mapError(decodeSettings(value), String)), `${target} isn't valid`);
  const gone = yield* attempt("look for files", () => Object.keys(settings.exempt ?? {}).filter((file) => !fs10.existsSync(path19.join(root, file))));
  if (gone.length > 0) {
    return yield* new RatchetError({
      message: `\`exempt\` in ${RATCHET_FILE} names ${gone.join(", ")}, which is gone. Remove or repair the path.`
    });
  }
  return settings;
});
var readNow = (root, files) => attempt("read the changed files", () => {
  const isFile = (file) => fs10.lstatSync(path19.join(root, file), { throwIfNoEntry: false })?.isFile();
  return new Map(files.filter(isFile).map((file) => [file, fs10.readFileSync(path19.join(root, file), "utf8")]));
});
var CAT_FILE_HEADER_RE = /^[0-9a-f]{40,} (\S+) (\d+)$/u;
function parseCatFileBatch(files, output) {
  const result = new Map;
  let offset = 0;
  for (const file of files) {
    if (offset >= output.length)
      break;
    const nl = output.indexOf(10, offset);
    if (nl === -1)
      break;
    const header = output.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const match = CAT_FILE_HEADER_RE.exec(header);
    if (match === null)
      continue;
    const type = match[1];
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) {
      break;
    }
    if (type === "blob") {
      result.set(file, output.subarray(offset, offset + size).toString("utf8"));
    }
    offset += size + 1;
  }
  return result;
}
var readBefore = (project, base, files) => Effect17.try({
  try: () => {
    if (files.length === 0)
      return new Map;
    const batchable = files.filter((file) => !/\s/u.test(file));
    const fallback = files.filter((file) => /\s/u.test(file));
    const out = new Map;
    let remaining = fallback;
    if (batchable.length > 0) {
      const ran = spawnSync3("git", ["cat-file", "--batch"], {
        cwd: project.cwd,
        env: gitEnvironment(project.env),
        input: batchable.map((file) => `${base}:${file}
`).join(""),
        maxBuffer: 256 * 1024 * 1024
      });
      if (ran.status === 0 && Buffer.isBuffer(ran.stdout)) {
        for (const [file, text] of parseCatFileBatch(batchable, ran.stdout)) {
          out.set(file, text);
        }
      } else {
        remaining = files;
      }
    }
    for (const file of remaining) {
      const text = git(project, "show", `${base}:${file}`);
      if (Result20.isSuccess(text))
        out.set(file, text.success);
    }
    return out;
  },
  catch: () => new Map
}).pipe(Effect17.orElseSucceed(() => new Map));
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
var showAll = Effect17.fn("showAll")(function* (found) {
  const files = new Map;
  for (const { file } of found)
    files.set(file, (files.get(file) ?? 0) + 1);
  yield* Console6.log([
    `${String(found.length)} place(s) in ${String(files.size)} file(s) are outside Effect.`,
    ...[...files].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([file, times]) => `${String(times).padStart(6)} ${file}`)
  ].join(`
`));
  return 0;
});
var runRatchet = Effect17.fn("runRatchet")(function* ({ cwd, env }, { all }) {
  const root = (yield* orFail(git({ cwd, env }, "rev-parse", "--show-toplevel"), "This isn't a Git repository")).trim();
  const project = { cwd: root, env };
  const settings = yield* readSettings(root);
  const counts = (file) => CODE.test(file) && settings.exempt?.[file] === undefined;
  if (all) {
    const listed = yield* orFail(listFiles(project), "Cannot list the files");
    const files = [...new Set(listed)].filter(counts);
    const { found, unreadable } = yield* lint(yield* readNow(root, files), settings, env);
    for (const { file, message } of unreadable) {
      yield* Console6.error(`Oxlint can't read ${file}: ${message}`);
    }
    return yield* showAll(found);
  }
  const base = yield* orFail(isPullRequest(project) ? pullRequestBase(project) : branchBase(project), "There is no commit to compare with");
  const changed = yield* orFail(changedFiles(project, base), "Cannot list the changed files");
  const files = changed.map((file) => file.replaceAll("\\", "/")).filter(counts);
  const beforeFiles = yield* readBefore(project, base, files);
  const nowFiles = yield* readNow(root, files);
  const [before, now] = yield* Effect17.all([lint(beforeFiles, settings, env), lint(nowFiles, settings, env)], { concurrency: 2 });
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
  yield* Console6.log([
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

// src/limits-command.ts
var LIMITS_FILE = ".effect-limits.json";
var RECORD2 = "effect-limits.jsonl";
var PASS_LINE = /^[ \t*-]*Not a limit:[^[\n]*\[([0-9a-f]{8})\][ \t,:-]*(.*)$/gimu;
var WHY = "<why it limits nothing>";

class LimitsError extends Schema16.TaggedError()("LimitsError", { message: Schema16.String }) {
}
var Names = Schema16.Array(Schema16.NonEmptyString);
var decodeSettings2 = Schema16.decodeUnknownResult(Schema16.Struct({
  $schema: Schema16.optionalKey(Schema16.String),
  texts: Globs,
  ignore: Schema16.optionalKey(Globs),
  quotes: Schema16.optionalKey(Names),
  pairs: Schema16.optionalKey(Names),
  tests: Schema16.optionalKey(Globs),
  measured: Schema16.optionalKey(Names),
  deciders: Schema16.NonEmptyArray(Schema16.NonEmptyString),
  answer: Schema16.optionalKey(Schema16.NonEmptyString),
  rule: Schema16.optionalKey(Schema16.NonEmptyString)
}), { onExcessProperty: "error" });
var Refusal = Schema16.Struct({
  day: Schema16.String,
  commit: Schema16.String,
  file: Schema16.String,
  id: Schema16.String,
  sentence: Schema16.String
});
var RefusalLine = Schema16.fromJsonString(Refusal);
var encodeRefusal = Schema16.encodeEffect(RefusalLine);
var decodeRefusal = Schema16.decodeUnknownOption(RefusalLine, {
  onExcessProperty: "error"
});
var orFail2 = (result, what) => Effect18.fromResult(Result21.mapError(result, (reason) => new LimitsError({ message: `${what}: ${reason}` })));
var attempt2 = (what, run) => Effect18.try({
  try: run,
  catch: (cause) => new LimitsError({ message: `Cannot ${what}: ${String(cause)}` })
});
var passLines = (messages) => new Map([...messages.matchAll(PASS_LINE)].map(([, id = "", why = ""]) => [id.toLowerCase(), why.trim()]).filter(([, why]) => /\p{L}{3}/u.test(why) && why !== WHY));
var opening = (sentence) => normalWords(sentence).replace(/[[\]]/gu, "").split(" ").slice(0, 10).join(" ");
function refusalText(limit, settings) {
  const [decider = ""] = settings.deciders;
  return [
    `${limit.file}:${String(limit.line)} brings in a limit without its reason: "${limit.limit}"`,
    `  ${limit.sentence}`,
    "",
    "  The limit can also just go. Take it out unless you know what goes wrong without it. Otherwise:",
    "  - Put the reason into the same sentence, bullet, paragraph or table row, or link from there to the place that has it. In a test it is the comment above the constant. One of these is a reason:",
    `    - A choice, with its day: "${decider} chose this on 3 March 2026".${settings.answer === undefined ? "" : " The day and the name of the earlier answer are enough."}`,
    `    - A harm that has happened: "On 3 March 2026 a report of nine pages hid the question on its last one." One that can't be undone counts before it happens: "because more tries can lock the account".`,
    "  - When the check is wrong, because the sentence limits nothing or its reason does stand there, put this line into the message of a commit on this branch. An empty commit will do.",
    `    Not a limit: "${opening(limit.sentence)}" [${limit.id}] ${WHY}`
  ].join(`
`);
}
var annotation = (limits) => `::error title=New limit without a reason::${limits.map(({ file, id, sentence }) => `${id} ${file}: ${sentence}`).join(`
`).replaceAll("%", "%25").replaceAll(`
`, "%0A")}`;
var recordFile = Effect18.fn("recordFile")(function* (place) {
  const folder = yield* orFail2(git(place, "rev-parse", "--path-format=absolute", "--git-common-dir"), "Cannot find the folder of Git");
  return path20.join(folder.trim(), RECORD2);
});
var readRecord = Effect18.fn("readRecord")(function* (file) {
  const text = yield* attempt2(`read ${file}`, () => fs11.existsSync(file) ? fs11.readFileSync(file, "utf8") : "");
  return text.split(`
`).filter((line) => line !== "").flatMap((line) => Option6.toArray(decodeRefusal(line)));
});
var record = Effect18.fn("record")(function* (place, commit, limits) {
  const file = yield* recordFile(place);
  const nameOf = (one) => `${one.id} ${one.file}`;
  const known = new Set((yield* readRecord(file)).map(nameOf));
  const day = DateTime.formatIso(yield* DateTime.now).slice(0, 10);
  const lines = yield* Effect18.forEach(limits.filter((limit) => !known.has(nameOf(limit))), (limit) => encodeRefusal({
    day,
    commit,
    file: limit.file,
    id: limit.id,
    sentence: limit.sentence
  }), { concurrency: 1 }).pipe(Effect18.mapError((error) => new LimitsError({ message: error.message })));
  if (lines.length === 0)
    return;
  yield* attempt2(`write ${file}`, () => fs11.appendFileSync(file, `${lines.join(`
`)}
`));
});
var showRefusals = Effect18.fn("showRefusals")(function* (place) {
  const refused = yield* readRecord(yield* recordFile(place));
  const messages = yield* orFail2(git(place, "log", "--all", "-i", "--grep=Not a limit:", "--format=%B"), "Cannot read the commits");
  const lines = passLines(messages);
  yield* Console7.log([
    `${String(refused.length)} sentence(s) refused in this clone, ${String(refused.filter(({ id }) => lines.has(id)).length)} of them wrongly, as a commit's message says.`,
    ...refused.map(({ commit, day, file, id, sentence }) => {
      const why = lines.get(id);
      return `${day} ${commit.slice(0, 9)} ${file}: ${sentence}${why === undefined ? "" : `
  Not a limit: ${why}`}`;
    })
  ].join(`
`));
  return 0;
});
var readSettings2 = Effect18.fn("readSettings")(function* (target, text) {
  const { answer, ...settings } = yield* orFail2(Result21.flatMap(Result21.mapError(parseJsonc(text), String), (value) => Result21.mapError(decodeSettings2(value), String)), `${target} isn't valid`);
  if (answer === undefined)
    return settings;
  const pattern = yield* attempt2(`use \`answer\` in ${target}`, () => new RegExp(answer, "u"));
  return { ...settings, answer: pattern };
});
var CAN_HOLD = /\.(?:md|toml|py|[cm]?[jt]s)$/u;
var splitNames2 = (names) => names.split("\x00").filter((name) => name !== "");
function filesWith(place, tip, names) {
  if (names.length === 0)
    return [];
  const found = git(place, "grep", "-lzF", ...names.flatMap((name) => ["-e", name]), ...tip === undefined ? [] : [tip]);
  return splitNames2(Result21.getOrElse(found, () => "")).map((name) => tip === undefined ? name : name.slice(tip.length + 1));
}
var runLimits = Effect18.fn("runLimits")(function* ({ cwd, env }, options) {
  const root = (yield* orFail2(git({ cwd, env }, "rev-parse", "--show-toplevel"), "This isn't a Git repository")).trim();
  const place = { cwd: root, env };
  if (options.refusals)
    return yield* showRefusals(place);
  const head = yield* orFail2(git(place, "rev-parse", "--verify", `${options.head ?? "HEAD"}^{commit}`), "There is no commit to check").pipe(Effect18.map((commit) => commit.trim()));
  const tip = options.head === undefined ? undefined : head;
  const readAt = (revision, names) => revision === undefined ? readNow(root, names) : readBefore(place, revision, names);
  const written = (yield* readAt(tip, [LIMITS_FILE])).get(LIMITS_FILE);
  if (written === undefined) {
    yield* Console7.log(`No ${LIMITS_FILE}, so there is nothing to check here.`);
    return 0;
  }
  const settings = yield* readSettings2(tip === undefined ? path20.join(root, LIMITS_FILE) : `${tip.slice(0, 9)}:${LIMITS_FILE}`, written);
  const listed = yield* orFail2(tip === undefined ? listFiles(place) : Result21.map(git(place, "ls-tree", "-r", "--name-only", "-z", tip), splitNames2), "Cannot list the files");
  const dead = findDeadGlobs({
    checks: [
      { name: "texts", paths: settings.texts },
      { name: "tests", paths: settings.tests ?? [] }
    ]
  }, listed);
  if (dead.length > 0) {
    return yield* new LimitsError({
      message: `${LIMITS_FILE}: ${dead.join("; ")}`
    });
  }
  const from = (revision) => git(place, "merge-base", revision, head);
  const branchStart = Result21.orElse(from("origin/HEAD"), () => from("origin/main"));
  const base = (yield* orFail2(options.base !== undefined ? from(options.base) : tip === undefined && isPullRequest(place) ? pullRequestBase(place) : branchStart, "There is no commit to compare with")).trim();
  const changed = yield* orFail2(tip === undefined ? changedFiles(place, base) : Result21.map(git(place, "diff", "--name-only", "--no-renames", "-z", base, tip), splitNames2), "Cannot list the changed files");
  const edited = changed.map((file) => file.replaceAll("\\", "/")).filter((file) => CAN_HOLD.test(file));
  const editedBefore = yield* readAt(base, edited);
  const editedAfter = yield* readAt(tip, edited);
  const poorer = edited.filter((file) => file.endsWith(".md") && losesReason(editedBefore.get(file) ?? "", editedAfter.get(file) ?? "", settings));
  const isTest = matches(settings.tests ?? []);
  const constants = edited.filter(isTest).flatMap((file) => {
    const old = new Set(constantNames(editedBefore.get(file) ?? ""));
    return constantNames(editedAfter.get(file) ?? "").filter((name) => !old.has(name));
  });
  const files = [
    ...new Set([
      ...edited,
      ...filesWith(place, tip, poorer.map((page) => path20.posix.basename(page))).filter(matches(settings.texts)),
      ...filesWith(place, tip, constants).filter(isTest)
    ])
  ];
  const before = yield* readAt(base, files);
  const after = yield* readAt(tip, files);
  const found = findNewLimits(files.map((file) => ({
    file,
    before: before.get(file) ?? "",
    after: after.get(file) ?? ""
  })), settings, yield* readAt(tip, linkedPages(after)), yield* readAt(base, linkedPages(before)));
  const lines = passLines(yield* orFail2(git(place, "log", "--format=%B", `${base}..${head}`), "Cannot read the commits"));
  const refused = found.filter(({ id }) => !lines.has(id));
  const passed = found.length - refused.length;
  const note = passed === 0 ? "" : ` A commit's message lets ${String(passed)} other sentence(s) through.`;
  if (refused.length === 0) {
    yield* Console7.log(`PASS effect-limits: no new limit without its reason (${base.slice(0, 9)}).${note}`);
    return 0;
  }
  yield* record(place, head, refused).pipe(Effect18.catch((error) => Console7.error(`Warning: ${error.message}`)));
  yield* Console7.log([
    `FAIL effect-limits: ${String(refused.length)} new limit(s) without a reason (${base.slice(0, 9)}).${note}`,
    ...refused.map((limit) => refusalText(limit, settings)),
    ...settings.rule === undefined ? [] : [settings.rule],
    ...env["GITHUB_ACTIONS"] === "true" ? [annotation(refused)] : []
  ].join(`

`));
  return 1;
});

// src/ratchet.ts
import { spawn as spawn7, spawnSync as spawnSync4 } from "node:child_process";
import * as fs12 from "node:fs";
import * as os4 from "node:os";
import * as path21 from "node:path";
import { fileURLToPath as fileURLToPath4 } from "node:url";
import { Console as Console8, Effect as Effect19, Result as Result22, Schema as Schema17 } from "effect";
var RATCHET_FILE2 = ".effect-ratchet.json";
var THROW_RULE2 = "anti-slop(no-throw-outside-try)";
var CODE2 = /\.[cm]?[jt]sx?$/u;
var NEVER_COUNTED2 = [
  "**/*.d.ts",
  "**/*.{test,spec}.*",
  "**/{test,tests,__tests__,e2e}/**",
  "**/{dist,node_modules}/**"
];
var PROBE2 = "effect-ratchet/probe.ts";
var NOTHING_SKIPPED2 = "effect-ratchet/skip";
var OWN_FILES2 = [
  [PROBE2, `export async function probe() {}
`],
  [NOTHING_SKIPPED2, ""]
];

class RatchetError2 extends Schema17.TaggedError()("RatchetError", { message: Schema17.String }) {
}
var Settings2 = Schema17.Struct({
  ignore: Schema17.optionalKey(Schema17.Array(Schema17.String)),
  exempt: Schema17.optionalKey(Schema17.Record(Schema17.String, Schema17.String.check(Schema17.isPattern(/\S/u))))
});
var decodeSettings3 = Schema17.decodeUnknownResult(Settings2, {
  onExcessProperty: "error"
});
var decodeReport2 = Schema17.decodeUnknownResult(Schema17.Struct({
  diagnostics: Schema17.Array(Schema17.Struct({
    code: Schema17.optionalKey(Schema17.String),
    message: Schema17.String,
    filename: Schema17.String,
    labels: Schema17.Array(Schema17.Struct({ span: Schema17.Struct({ line: Schema17.Int }) }))
  }))
}), { onExcessProperty: "ignore" });
var ownText2 = (cause) => cause instanceof Error ? cause.message : String(cause);
var attempt3 = (what, run) => Effect19.try({
  try: run,
  catch: (cause) => new RatchetError2({ message: `Cannot ${what}: ${ownText2(cause)}` })
});
var orFail3 = (result, what) => Effect19.fromResult(Result22.mapError(result, (reason) => new RatchetError2({ message: `${what}: ${reason}` })));
var packageRoot2 = path21.resolve(path21.dirname(fileURLToPath4(import.meta.url)), "..");
var readReport2 = (stdout) => Result22.flatMap(Result22.mapError(parseJsonc(stdout.slice(Math.max(0, stdout.search(/\{\s*"diagnostics"/u)))), String), (value) => Result22.mapError(decodeReport2(value), String));
var lint2 = Effect19.fn("lint")(function* (files, settings, env) {
  if (files.size === 0)
    return { found: [], unreadable: [] };
  const run = yield* Effect19.acquireUseRelease(attempt3("make a folder for copies", () => fs12.mkdtempSync(path21.join(os4.tmpdir(), "effect-ratchet-"))), (copies) => Effect19.gen(function* () {
    const command = yield* attempt3("prepare Oxlint copies", () => {
      for (const [file, text] of [...files, ...OWN_FILES2]) {
        const target = path21.join(copies, file);
        fs12.mkdirSync(path21.dirname(target), { recursive: true });
        fs12.writeFileSync(target, text.replace(/(?<=\b(?:eslint|oxlint)-)disable/gu, "ignored"));
      }
      return bundledEffectTsgo2({
        entryUrl: import.meta.url,
        args: [
          "oxlint",
          `--config=${path21.join(packageRoot2, "oxlint", "ratchet.json")}`,
          "--format=json",
          "--no-error-on-unmatched-pattern",
          "--no-ignore=vcs",
          `--ignore-path=${NOTHING_SKIPPED2}`,
          ...[...NEVER_COUNTED2, ...settings.ignore ?? []].map((glob) => `--ignore-pattern=${glob}`),
          "."
        ],
        env,
        cwd: copies
      });
    });
    return yield* Effect19.tryPromise({
      try: (signal) => {
        const { promise, resolve } = Promise.withResolvers();
        const proc = spawn7(command.command, [...command.args], {
          cwd: command.cwd,
          env: command.env,
          signal,
          stdio: ["ignore", "pipe", "pipe"]
        });
        const outChunks = [];
        const errChunks = [];
        proc.stdout.on("data", (chunk) => outChunks.push(chunk));
        proc.stderr.on("data", (chunk) => errChunks.push(chunk));
        proc.once("error", (error) => {
          resolve({
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            error
          });
        });
        proc.once("close", () => {
          resolve({
            stdout: Buffer.concat(outChunks).toString("utf8"),
            stderr: Buffer.concat(errChunks).toString("utf8"),
            error: undefined
          });
        });
        return promise;
      },
      catch: (cause) => new RatchetError2({
        message: `Cannot run Oxlint: ${ownText2(cause)}`
      })
    });
  }), (copies) => Effect19.sync(() => fs12.rmSync(copies, { recursive: true, force: true })));
  const report = yield* orFail3(Result22.mapError(readReport2(run.stdout), (reason) => run.error?.message ?? (run.stderr.trim() || run.stdout.trim().slice(0, 2000) || reason)), "Oxlint gave no report");
  const all = report.diagnostics.map(({ code, message, filename, labels }) => {
    const file = filename.replaceAll("\\", "/");
    const line = labels[0]?.span.line ?? 1;
    const text = files.get(file)?.split(`
`)[line - 1]?.trim() ?? "";
    const isThrow = code === THROW_RULE2;
    return { code, found: { file, line, message, isThrow, text } };
  }).sort(({ found: a }, { found: b }) => a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1);
  if (!all.some(({ found }) => found.file === PROBE2)) {
    return yield* new RatchetError2({
      message: `Oxlint skipped the file that shows whether it works. Look for a glob under \`ignore\` in ${RATCHET_FILE2} that covers every file.`
    });
  }
  const places = (isPlace) => all.filter(({ code, found }) => found.file !== PROBE2 && (code?.startsWith("anti-slop(") ?? false) === isPlace).map(({ found }) => found);
  return { found: places(true), unreadable: places(false) };
});
var readSettings3 = Effect19.fn("readSettings")(function* (root) {
  const target = path21.join(root, RATCHET_FILE2);
  const text = yield* attempt3(`read ${target}`, () => fs12.existsSync(target) ? fs12.readFileSync(target, "utf8") : "{}");
  const settings = yield* orFail3(Result22.flatMap(Result22.mapError(parseJsonc(text), String), (value) => Result22.mapError(decodeSettings3(value), String)), `${target} isn't valid`);
  const gone = yield* attempt3("look for files", () => Object.keys(settings.exempt ?? {}).filter((file) => !fs12.existsSync(path21.join(root, file))));
  if (gone.length > 0) {
    return yield* new RatchetError2({
      message: `\`exempt\` in ${RATCHET_FILE2} names ${gone.join(", ")}, which is gone. Remove or repair the path.`
    });
  }
  return settings;
});
var readNow2 = (root, files) => attempt3("read the changed files", () => {
  const isFile = (file) => fs12.lstatSync(path21.join(root, file), { throwIfNoEntry: false })?.isFile();
  return new Map(files.filter(isFile).map((file) => [file, fs12.readFileSync(path21.join(root, file), "utf8")]));
});
var CAT_FILE_HEADER_RE2 = /^[0-9a-f]{40,} (\S+) (\d+)$/u;
function parseCatFileBatch2(files, output) {
  const result = new Map;
  let offset = 0;
  for (const file of files) {
    if (offset >= output.length)
      break;
    const nl = output.indexOf(10, offset);
    if (nl === -1)
      break;
    const header = output.subarray(offset, nl).toString("utf8");
    offset = nl + 1;
    const match = CAT_FILE_HEADER_RE2.exec(header);
    if (match === null)
      continue;
    const type = match[1];
    const size = Number(match[2]);
    if (!Number.isSafeInteger(size) || size < 0 || offset + size > output.length) {
      break;
    }
    if (type === "blob") {
      result.set(file, output.subarray(offset, offset + size).toString("utf8"));
    }
    offset += size + 1;
  }
  return result;
}
var readBefore2 = (project, base, files) => Effect19.try({
  try: () => {
    if (files.length === 0)
      return new Map;
    const batchable = files.filter((file) => !/\s/u.test(file));
    const fallback = files.filter((file) => /\s/u.test(file));
    const out = new Map;
    let remaining = fallback;
    if (batchable.length > 0) {
      const ran = spawnSync4("git", ["cat-file", "--batch"], {
        cwd: project.cwd,
        env: gitEnvironment(project.env),
        input: batchable.map((file) => `${base}:${file}
`).join(""),
        maxBuffer: 256 * 1024 * 1024
      });
      if (ran.status === 0 && Buffer.isBuffer(ran.stdout)) {
        for (const [file, text] of parseCatFileBatch2(batchable, ran.stdout)) {
          out.set(file, text);
        }
      } else {
        remaining = files;
      }
    }
    for (const file of remaining) {
      const text = git(project, "show", `${base}:${file}`);
      if (Result22.isSuccess(text))
        out.set(file, text.success);
    }
    return out;
  },
  catch: () => new Map
}).pipe(Effect19.orElseSucceed(() => new Map));
function unpaired2(before, now, key) {
  const left = new Map;
  for (const place of before) {
    left.set(key(place), [...left.get(key(place)) ?? [], place]);
  }
  const added = now.filter((place) => left.get(key(place))?.pop() === undefined);
  return { before: [...left.values()].flat(), now: added };
}
function newPlaces2(before, now) {
  const code = ({ message, text }) => `${message}
${text}`;
  const inFile = unpaired2(before, now, (place) => `${place.file}
${code(place)}`);
  return unpaired2(inFile.before, inFile.now, code).now;
}
var showAll2 = Effect19.fn("showAll")(function* (found) {
  const files = new Map;
  for (const { file } of found)
    files.set(file, (files.get(file) ?? 0) + 1);
  yield* Console8.log([
    `${String(found.length)} place(s) in ${String(files.size)} file(s) are outside Effect.`,
    ...[...files].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).map(([file, times]) => `${String(times).padStart(6)} ${file}`)
  ].join(`
`));
  return 0;
});
var runRatchet2 = Effect19.fn("runRatchet")(function* ({ cwd, env }, { all }) {
  const root = (yield* orFail3(git({ cwd, env }, "rev-parse", "--show-toplevel"), "This isn't a Git repository")).trim();
  const project = { cwd: root, env };
  const settings = yield* readSettings3(root);
  const counts = (file) => CODE2.test(file) && settings.exempt?.[file] === undefined;
  if (all) {
    const listed = yield* orFail3(listFiles(project), "Cannot list the files");
    const files = [...new Set(listed)].filter(counts);
    const { found, unreadable } = yield* lint2(yield* readNow2(root, files), settings, env);
    for (const { file, message } of unreadable) {
      yield* Console8.error(`Oxlint can't read ${file}: ${message}`);
    }
    return yield* showAll2(found);
  }
  const base = yield* orFail3(isPullRequest(project) ? pullRequestBase(project) : branchBase(project), "There is no commit to compare with");
  const changed = yield* orFail3(changedFiles(project, base), "Cannot list the changed files");
  const files = changed.map((file) => file.replaceAll("\\", "/")).filter(counts);
  const beforeFiles = yield* readBefore2(project, base, files);
  const nowFiles = yield* readNow2(root, files);
  const [before, now] = yield* Effect19.all([lint2(beforeFiles, settings, env), lint2(nowFiles, settings, env)], { concurrency: 2 });
  const broken = now.unreadable[0];
  if (broken !== undefined) {
    return yield* new RatchetError2({
      message: `Oxlint couldn't check ${broken.file}: ${broken.message}. Repair it, or add its path to \`ignore\` in ${RATCHET_FILE2} when it isn't code of this repository.`
    });
  }
  const was = before.found;
  const is = now.found;
  const throws = (places) => places.filter(({ isThrow }) => isThrow).length;
  const hasNewThrow = throws(is) > throws(was);
  const isPass = is.length <= was.length && !hasNewThrow;
  const added = newPlaces2(was, is).map(({ file, line, message }) => `  ${file}:${String(line)} ${message}`);
  yield* Console8.log([
    `${isPass ? "PASS" : "FAIL"} effect-ratchet: ${String(is.length)} place(s) in the changed files are outside Effect, before ${String(was.length)} (${base.slice(0, 9)}).`,
    ...hasNewThrow ? [
      `\`throw\` statements: ${String(throws(is))}, before ${String(throws(was))}. This number can only fall, whatever else the change converts.`
    ] : [],
    ...added.length > 0 ? ["These places are new or changed:", ...added] : [],
    ...isPass ? [] : [
      `Make the new code an Effect with a typed error. A file that can't use Effect belongs under \`exempt\` in ${RATCHET_FILE2}, with the reason.`
    ]
  ].join(`
`));
  return isPass ? 0 : 1;
});

// src/tests.ts
import * as fs13 from "node:fs";
import * as os5 from "node:os";
import * as path22 from "node:path";
import { gzipSync as gzipSync2 } from "node:zlib";
import { Clock as Clock2, Console as Console9, Effect as Effect20, Fiber as Fiber2, Option as Option7, Result as Result23, Schema as Schema18 } from "effect";
var TESTS_FILE2 = ".effect-tests.json";
var TestsConfig2 = Schema18.Struct({
  $schema: Schema18.optional(Schema18.String),
  files: Globs,
  run: Schema18.NonEmptyString,
  runner: Schema18.optional(Schema18.Literals(["bun", "vitest"])),
  select: Schema18.optional(Schema18.NonEmptyString),
  also: Schema18.optional(Schema18.Record(Schema18.NonEmptyString, Schema18.NonEmptyString)),
  alsoAtOnce: Schema18.optional(Schema18.Int.check(Schema18.isGreaterThanOrEqualTo(1))),
  alsoBesideFromGiB: Schema18.optional(Schema18.Finite.check(Schema18.isGreaterThan(0))),
  daily: Schema18.optional(Schema18.Array(Schema18.NonEmptyString)),
  parts: Schema18.optional(Schema18.Record(Schema18.NonEmptyString, Globs)),
  inputs: Schema18.optional(Schema18.NonEmptyString),
  selectInputs: Schema18.optional(Schema18.Boolean),
  sameMachines: Schema18.optional(Schema18.Boolean),
  skipped: Schema18.optional(Schema18.Array(Schema18.Struct({
    files: Globs,
    on: Schema18.optional(Schema18.NonEmptyArray(Schema18.Literals(["darwin", "linux", "win32"]))),
    why: Schema18.NonEmptyString
  }))),
  unexplainedSkips: Schema18.optional(Schema18.Literals(["fail", "warn"])),
  anyProcessor: Schema18.optional(Schema18.NonEmptyString)
});
var decodeConfig4 = Schema18.decodeUnknownResult(TestsConfig2, {
  onExcessProperty: "error"
});
var memoryInGiB2 = Effect20.sync(() => {
  const all = os5.totalmem();
  const limit = process.constrainedMemory();
  return (limit > 0 ? Math.min(limit, all) : all) / 2 ** 30;
});
var Selection2 = Schema18.Union([
  Schema18.Array(Schema18.String),
  Schema18.Struct({ everything: Schema18.String })
]);
var decodeSelection2 = Schema18.decodeUnknownResult(Selection2, {
  onExcessProperty: "error"
});
var Kept2 = Schema18.Struct({
  head: Schema18.String,
  at: Schema18.Finite,
  ran: Schema18.optional(Schema18.String)
});
var Passed2 = Schema18.Struct({
  tree: Schema18.String,
  base: Schema18.optional(Schema18.String),
  head: Schema18.String,
  pair: Schema18.optional(Schema18.Array(Schema18.String)),
  system: Schema18.String,
  inputs: Schema18.String,
  passed: Schema18.Array(Schema18.String),
  kept: Schema18.optional(Schema18.Record(Schema18.String, Kept2)),
  failed: Schema18.optional(Schema18.Array(Schema18.String))
});
var decodePassed2 = Schema18.decodeUnknownResult(Passed2, {
  onExcessProperty: "error"
});
var EARLIER2 = "EFFECT_TESTS_EARLIER";
var RECORD3 = "EFFECT_TESTS_RECORD";
var SETTINGS2 = "EFFECT_TESTS_SETTINGS";
var LONGEST2 = 30 * 60 * 60 * 1000;
var REPORT2 = {
  bun: (file) => ["--reporter=junit", `--reporter-outfile=${file}`],
  vitest: (file, reporter) => [
    "--reporter=default",
    "--reporter=junit",
    `--outputFile.junit=${file}`,
    `--reporter=${reporter}`
  ]
};
var NO_UNCAUGHT2 = "no-uncaught-error";
var REPORTER2 = `import { writeFileSync } from "node:fs";
export default class {
  onTestRunEnd(files, errors, reason) {
    if (errors.length === 0 && reason !== "interrupted")
      writeFileSync(new URL("${NO_UNCAUGHT2}", import.meta.url), "");
  }
}
`;
var failWith2 = (message) => new CiError({ message });
var readText2 = (file) => Effect20.try({
  try: () => fs13.readFileSync(file, "utf8"),
  catch: (error) => failWith2(String(error))
});
var encodePassed2 = Schema18.encodeEffect(Schema18.fromJsonString(Passed2));
var parseTests2 = (text) => Result23.mapError(Result23.gen(function* () {
  const value = yield* parseJsonc(text);
  const config = yield* Result23.mapError(decodeConfig4(value), (error) => error.message);
  const { also = {}, daily = [] } = config;
  const unknown = daily.find((name) => !Object.hasOwn(also, name));
  return unknown === undefined ? config : yield* Result23.fail(`"daily" names ${unknown}, which "also" lacks`);
}), (message) => `${TESTS_FILE2}: ${message}`);
function select2(place, command, base, known, baseInputs = "") {
  if (command === undefined) {
    return { everything: `${TESTS_FILE2} has no "select"` };
  }
  const selection = Result23.gen(function* () {
    const said = yield* readShell({
      ...place,
      env: { ...place.env, BASE_SHA: base, BASE_INPUTS: baseInputs }
    }, command);
    return yield* Result23.mapError(Result23.flatMap(parseJsonc(said), decodeSelection2), (error) => typeof error === "string" ? error : error.message);
  });
  if (Result23.isFailure(selection)) {
    return { everything: `the selection failed: ${selection.failure}` };
  }
  const names = selection.success;
  if ("everything" in names)
    return names;
  const unknown = names.find((name) => !known.has(name));
  if (unknown !== undefined) {
    return {
      everything: `the selection names ${unknown}, which is no test here`
    };
  }
  const changed = changedFiles(place, base);
  if (Result23.isFailure(changed))
    return { everything: changed.failure };
  const missed = changed.success.find((file) => known.has(file) && !names.includes(file));
  return missed === undefined ? names : { everything: `the selection leaves out ${missed}, which changed` };
}
var REST2 = "rest";
function namesOf2(parts, part, known) {
  const fail = (message) => Result23.fail(`${TESTS_FILE2}: ${message}`);
  if (Object.hasOwn(parts, REST2)) {
    return fail(`"parts" can't define "${REST2}", which holds all other tests`);
  }
  const owners = new Map;
  for (const [owner, globs] of Object.entries(parts)) {
    for (const glob of globs) {
      const found = [...known].filter(matches([glob]));
      if (found.length === 0) {
        return fail(`the part "${owner}" lists ${glob}, which matches no test`);
      }
      for (const name of found) {
        const other = owners.get(name) ?? owner;
        if (other !== owner) {
          return fail(`${name} is in the parts "${other}" and "${owner}"`);
        }
        owners.set(name, owner);
      }
    }
  }
  if (part !== REST2 && !Object.hasOwn(parts, part)) {
    return fail(`"parts" has no "${part}"`);
  }
  return Result23.succeed(new Set([...known].filter((name) => (owners.get(name) ?? REST2) === part)));
}
var comparable2 = ({ selectInputs = false }, { inputs, system }) => (record) => record.system === system && (record.inputs === inputs || selectInputs && !record.inputs.endsWith(`
`) && record.inputs.split(`
`, 1)[0] === inputs.split(`
`, 1)[0]);
var decodeNames2 = Schema18.decodeUnknownResult(Schema18.Array(Schema18.String), {
  onExcessProperty: "error"
});
function acrossProcessors2(place, { anyProcessor }, { system }) {
  if (anyProcessor === undefined)
    return (record) => record;
  const platform = (name) => name.split("-", 1)[0];
  let names;
  return (record) => {
    if (record.system === system || platform(record.system) !== platform(system)) {
      return record;
    }
    names ??= new Set(Result23.getOrElse(Result23.flatMap(Result23.flatMap(readShell(place, anyProcessor), parseJsonc), decodeNames2), () => []));
    const counts = (name) => names?.has(name) === true;
    return {
      ...record,
      system,
      passed: record.passed.filter(counts),
      ...record.kept && {
        kept: Object.fromEntries(Object.entries(record.kept).filter(([name]) => counts(name)))
      }
    };
  };
}
function nameContent2(place, config) {
  return Result23.gen(function* () {
    const left = yield* git(place, "status", "--porcelain");
    if (left !== "") {
      return yield* Result23.fail("the checkout holds changes without a commit");
    }
    const commit = (name) => Result23.map(git(place, "rev-parse", "--verify", name), (sha) => sha.trim());
    const inputs = config.inputs === undefined ? "" : (yield* readShell(place, config.inputs)).trim();
    if (config.inputs !== undefined && inputs === "") {
      return yield* Result23.fail(`"inputs" printed nothing`);
    }
    const pair = place.env[PAIR] ?? "";
    return {
      ...pair !== "" && { pair: pair.split(" ") },
      tree: yield* commit("HEAD^{tree}"),
      base: isPullRequest(place) ? yield* commit("HEAD^1^{commit}") : undefined,
      head: yield* commit(isPullRequest(place) ? "HEAD^2^{commit}" : "HEAD^{commit}"),
      system: `${process.platform}-${process.arch}`,
      inputs: `${place.env[SETTINGS2] ?? ""}
${inputs}`
    };
  });
}
var readRecords3 = Effect20.fnUntraced(function* (folder) {
  const names = yield* Effect20.try({
    try: () => fs13.readdirSync(folder),
    catch: (error) => failWith2(String(error))
  }).pipe(Effect20.orElseSucceed(() => []));
  return yield* Effect20.forEach(names.filter((name) => name.endsWith(".json")).sort((a, b) => a.localeCompare(b, "en", { numeric: true })), (name) => readText2(path22.join(folder, name)).pipe(Effect20.flatMap((text) => Effect20.fromResult(Result23.flatMap(parseJsonc(text), decodePassed2))), Effect20.option), { concurrency: 1 });
});
function rebuild2(place, { base, head, pair, tree }) {
  const merge = (one, other) => Result23.map(git(place, "merge-tree", "--write-tree", one, other), (merged) => merged.trim());
  const commit = (content, ...parents) => Result23.map(git(place, "-c", "user.name=tests", "-c", "user.email=tests@localhost", "commit-tree", content, ...parents.flatMap((parent) => ["-p", parent]), "-m", "Content of an earlier run"), (sha) => sha.trim());
  return Result23.gen(function* () {
    if (base === undefined)
      return yield* Result23.fail("it has no base");
    const [first, second] = pair ?? [];
    const tested = first === undefined || second === undefined ? head : yield* commit(yield* merge(first, second), first, second);
    if ((yield* merge(base, tested)) !== tree) {
      return yield* Result23.fail("its content can't be made again");
    }
    return yield* commit(tree);
  });
}
function carry2(place, config, wanted, known, { inputs }, sources) {
  const carried = new Map;
  const left = new Set(wanted);
  const refused = [];
  for (const { commit, names, record } of sources) {
    const later = refused.filter(({ head }) => Result23.isSuccess(git(place, "merge-base", "--is-ancestor", record.head, head)));
    const open = names.filter((name) => left.has(name) && !later.some((refusal) => refusal.names.has(name)));
    if (open.length === 0)
      continue;
    const from = commit();
    if (Result23.isFailure(from))
      continue;
    const since = select2(place, config.select, from.success, known, record.inputs === inputs ? "" : record.inputs.slice(record.inputs.indexOf(`
`) + 1));
    const affected = "everything" in since ? known : new Set(since);
    refused.push({ head: record.head, names: affected });
    for (const name of open) {
      if (affected.has(name))
        continue;
      carried.set(name, record);
      left.delete(name);
    }
  }
  return carried;
}
var readMain2 = Effect20.fnUntraced(function* (place, config, folder, content, wanted, across) {
  const failed = new Set;
  const failures = [];
  const lost = yield* readText2(path22.join(folder, "lost")).pipe(Effect20.option);
  const records = (yield* readRecords3(folder)).map(Option7.filter((record) => record.failed !== undefined));
  if (Option7.isNone(lost) || records.some(Option7.isNone)) {
    return {
      failed,
      sources: [],
      complete: false,
      isAfterFailures: () => false,
      ran: new Map
    };
  }
  const contains = (later, earlier) => Result23.isSuccess(git(place, "merge-base", "--is-ancestor", earlier, later));
  const all = records.flatMap(Option7.toArray);
  const here = all.map(across).filter(({ head, system }) => system === content.system && contains(content.head, head));
  const usable = here.filter(comparable2(config, content));
  const passes = here.flatMap(({ kept = {} }) => Object.entries(kept).flatMap(([name, { ran }]) => ran === undefined ? [] : [{ name, head: ran }]));
  for (const { head, names } of [
    ...all.map((record) => ({ head: record.head, names: record.failed ?? [] })),
    ...lost.value.split(`
`).filter((sha) => sha !== "").map((sha) => ({ head: sha, names: wanted }))
  ]) {
    if (names.length === 0)
      continue;
    const later = new Set([...new Set(passes.map((pass) => pass.head))].filter((sha) => sha !== head && contains(sha, head)));
    const answered = new Set(passes.filter((pass) => later.has(pass.head)).map(({ name }) => name));
    for (const name of names)
      if (!answered.has(name))
        failed.add(name);
    failures.push({ head, names: new Set(names), later });
  }
  const now = yield* Clock2.currentTimeMillis;
  return {
    failed,
    sources: usable.map((record) => ({
      record,
      names: Object.entries(record.kept ?? {}).filter(([name, { at, ran = "" }]) => now - at < LONGEST2 && failures.every(({ later, names }) => !names.has(name) || later.has(ran))).map(([name]) => name),
      commit: () => Result23.succeed(record.head)
    })),
    complete: true,
    isAfterFailures: (name, commit) => failures.every(({ head, names }) => !names.has(name) || contains(commit, head)),
    ran: new Map(passes.filter(({ head, name }) => failures.every(({ later, names }) => !names.has(name) || later.has(head))).map(({ head, name }) => [name, head]).reverse())
  };
});
var plan2 = Effect20.fnUntraced(function* (place, config, wanted, known, content) {
  const reuses = ["pull_request", "push"].includes(place.env["GITHUB_EVENT_NAME"] ?? "");
  const folder = place.env[EARLIER2] ?? "";
  if (!reuses || folder === "" || Result23.isFailure(content)) {
    return {
      run: wanted,
      same: new Set,
      ran: new Map,
      carried: new Map,
      failed: new Set,
      leftToDaily: new Set
    };
  }
  const { inputs, tree } = content.success;
  const isSame = (record) => record.tree === tree && record.inputs === inputs;
  const across = acrossProcessors2(place, config, content.success);
  const earlier = (yield* readRecords3(folder)).flatMap(Option7.toArray).map(across).filter(comparable2(config, content.success));
  const passed = new Set(earlier.filter(isSame).flatMap((record) => record.passed).filter((name) => known.has(name)));
  const pulls = earlier.filter((record) => !isSame(record)).map((record) => ({
    record,
    names: record.passed,
    commit: () => rebuild2(place, record)
  }));
  const { complete, failed, isAfterFailures, ran, sources } = isPullRequest(place) ? {
    complete: false,
    failed: new Set,
    isAfterFailures: () => true,
    ran: new Map,
    sources: []
  } : yield* readMain2(place, config, path22.join(folder, "main"), content.success, wanted, across);
  const same = passed.difference(failed);
  const carried = carry2(place, config, wanted.filter((name) => !same.has(name)), known, content.success, [
    ...sources,
    ...pulls.map((pull) => ({
      ...pull,
      names: pull.names.filter((name) => !failed.has(name) && isAfterFailures(name, pull.record.base ?? ""))
    }))
  ]);
  const open = wanted.filter((name) => !same.has(name) && !carried.has(name));
  const leftToDaily = new Set(complete ? open.filter((name) => config.daily?.includes(name) && !failed.has(name)) : []);
  return {
    run: open.filter((name) => !leftToDaily.has(name)),
    same,
    ran,
    carried,
    failed,
    leftToDaily
  };
});
var maySkip2 = ({ skipped = [] }, file) => skipped.some(({ files, on }) => matches(files)(file) && (on === undefined || on.some((system) => system === process.platform)));
var runFiles2 = Effect20.fnUntraced(function* (place, config, files) {
  const folder = yield* Effect20.acquireRelease(Effect20.try({
    try: () => fs13.mkdtempSync(path22.join(os5.tmpdir(), "effect-tests-")),
    catch: (error) => failWith2(String(error))
  }), (made) => Effect20.sync(() => fs13.rmSync(made, { recursive: true, force: true })));
  const report = path22.join(folder, "report.xml");
  const reporter = path22.join(folder, "reporter.mjs");
  const noUncaught = path22.join(folder, NO_UNCAUGHT2);
  if (config.runner === "vitest") {
    yield* Effect20.try({
      try: () => fs13.writeFileSync(reporter, REPORTER2),
      catch: (error) => failWith2(String(error))
    });
  }
  const { exitCode } = yield* runShellBeside(place, `${config.run} "$@"`, [
    ...REPORT2[config.runner ?? "bun"](report, reporter),
    ...files.map((file) => `./${file}`)
  ], "show");
  const results = yield* readText2(report).pipe(Effect20.mapError(() => "the tests left no report"), Effect20.flatMap((text) => Effect20.fromResult(readJunit(text, place.cwd))), Effect20.result);
  const unclear = {
    unexplained: [],
    passed: new Set,
    failed: files,
    exitCode: exitCode === 0 ? 1 : exitCode
  };
  if (Result23.isFailure(results)) {
    yield* Console9.error(`::error::After the tests: ${results.failure}.`);
    return unclear;
  }
  const { incomplete, passed } = results.success;
  const failed = files.filter((file) => !passed.has(file));
  if (exitCode === 0 && failed.length > 0) {
    yield* Console9.error(`::error::The test command ended with 0, but its report shows no pass for ${failed.join(", ")}.`);
    return unclear;
  }
  const mayHideError = config.runner === "vitest" && !fs13.existsSync(noUncaught);
  if (exitCode !== 0 && (failed.length === 0 || mayHideError)) {
    return unclear;
  }
  const unexplained = files.filter((file) => incomplete.has(file) && !maySkip2(config, file));
  const isRefused = config.unexplainedSkips === "fail";
  if (unexplained.length > 0) {
    yield* Console9.log(`::${isRefused ? "error" : "warning"} title=Tests that did not run::These files skipped a test or hold none here: ${unexplained.join(", ")}. The tests need something that this machine lacks, or nobody meant to skip them. When that is right on ${process.platform}, give the reason under "skipped" in ${TESTS_FILE2}.`);
  }
  return {
    unexplained: isRefused ? unexplained : [],
    passed: (config.sameMachines ? passed : passed.difference(incomplete)).difference(new Set(isRefused ? unexplained : [])),
    failed,
    exitCode
  };
}, Effect20.scoped);
function whyNoSecondTry2(place, base, failed, before) {
  const after = git(place, "status", "--porcelain");
  if (Result23.isFailure(before) || Result23.isFailure(after)) {
    return "Git can't read the checkout";
  }
  if (before.success !== after.success) {
    return "the checkout now holds other files";
  }
  if (!isPullRequest(place))
    return;
  const changed = Result23.flatMap(base, (commit) => changedFiles(place, commit));
  if (Result23.isFailure(changed))
    return "the pull request's files are unknown";
  const own = changed.success.find((file) => failed.includes(file));
  return own === undefined ? undefined : `this pull request changes ${own}`;
}
var appendSummary2 = Effect20.fnUntraced(function* (place, text) {
  const file = place.env["GITHUB_STEP_SUMMARY"] ?? "";
  if (file === "")
    return;
  yield* Effect20.try({
    try: () => fs13.appendFileSync(file, `${text}
`),
    catch: (error) => failWith2(String(error))
  });
});
var listNames2 = Effect20.fnUntraced(function* (title, names) {
  const all = [...names].sort();
  if (all.length === 0)
    return;
  yield* Console9.log(`::group::${title} (${all.length})
${all.join(`
`)}`);
  yield* Console9.log("::endgroup::");
});
var runTests2 = Effect20.fn("runTests")(function* (place, options) {
  const config = yield* readText2(path22.join(place.cwd, TESTS_FILE2)).pipe(Effect20.flatMap((text) => Effect20.fromResult(Result23.mapError(parseTests2(text), failWith2))));
  if (options.part !== undefined && config.runner === "vitest") {
    return yield* failWith2("--part works only with Bun's runner. Vitest also runs each file whose path contains a chosen one, so a test could run in two parts");
  }
  const listed = yield* Effect20.fromResult(Result23.mapError(listFiles(place), failWith2));
  const files = listed.filter(matches(config.files)).filter((file) => fs13.existsSync(path22.join(place.cwd, file))).sort();
  if (files.length === 0) {
    return yield* failWith2(`${TESTS_FILE2}: "files" matches no file`);
  }
  const dead = (config.skipped ?? []).flatMap((row) => row.files).find((glob) => !files.some(matches([glob])));
  if (dead !== undefined) {
    return yield* failWith2(`${TESTS_FILE2}: "skipped" lists ${dead}, which matches no test file`);
  }
  const also = Object.entries(config.also ?? {});
  const known = new Set([...files, ...also.map(([name]) => name)]);
  const own = options.part === undefined ? known : yield* Effect20.fromResult(Result23.mapError(namesOf2(config.parts ?? {}, options.part, known), failWith2));
  const base = findBase(place, options);
  const selection = Result23.isSuccess(base) ? select2(place, config.select, base.success, known) : { everything: base.failure };
  const chosen = "everything" in selection ? known : new Set(selection);
  const wanted = [...own].filter((name) => chosen.has(name));
  if ("everything" in selection) {
    yield* Console9.log(`Every test is selected: ${selection.everything}.`);
  }
  const content = nameContent2(place, config);
  if (Result23.isFailure(content) && isPullRequest(place)) {
    yield* Console9.log(`Every pass counts only here: ${content.failure}.`);
  }
  const { carried, failed, leftToDaily, ran, run, same } = yield* plan2(place, config, wanted, known, content);
  yield* listNames2("Passed on exactly this content", wanted.filter((name) => same.has(name)));
  yield* listNames2("Passed for an earlier push or in a merged pull request, and the change since can't affect them", carried.keys());
  yield* listNames2("Failed on main, and not passed on a later commit", failed);
  yield* listNames2("Left to the daily run", leftToDaily);
  yield* listNames2("To run", run);
  yield* Console9.log(`${run.length} of ${own.size} to run, ${wanted.length - run.length - leftToDaily.size} passed before, ${leftToDaily.size} left to the daily run, ${own.size - wanted.length} not affected.`);
  if (chosen.size === 0) {
    const changed = Result23.flatMap(base, (commit) => changedFiles(place, commit));
    const names = Result23.getOrElse(changed, () => []);
    const said = `No test reads what changed: ${names.slice(0, 20).join(", ") || "no file"}${names.length > 20 ? ` and ${names.length - 20} more` : ""}.`;
    yield* Console9.log(`::notice title=Nothing to test::${said}`);
    yield* appendSummary2(place, `**Nothing to test:** ${said}`);
  }
  if (options.list)
    return 0;
  const passed = new Set(same);
  const kept = new Map([...carried].flatMap(([name, record]) => {
    const pass = record.kept?.[name];
    return pass === undefined ? [] : [[name, pass]];
  }));
  const inPulls = [...carried.keys()].filter((name) => !kept.has(name));
  const passesNow = Effect20.fnUntraced(function* (names, reused) {
    if (Result23.isFailure(content))
      return;
    const { head } = content.success;
    const at = yield* Clock2.currentTimeMillis;
    for (const name of names) {
      kept.set(name, { head, at, ran: reused ? reused.get(name) : head });
    }
  });
  yield* passesNow(same, ran);
  if (!isPullRequest(place))
    yield* passesNow(inPulls, ran);
  const keep = Effect20.fnUntraced(function* () {
    const name = place.env[RECORD3] ?? "";
    if (name === "" || Result23.isFailure(content))
      return;
    const record = yield* encodePassed2({
      ...content.success,
      passed: [...passed].sort(),
      ...!isPullRequest(place) && {
        kept: Object.fromEntries(kept),
        failed: run.filter((name) => !kept.has(name))
      }
    }).pipe(Effect20.mapError((error) => failWith2(error.message)));
    const packed = gzipSync2(record).toString("base64");
    yield* Console9.log(`::group::Results for later runs
effect-tests-record ${name} ${packed}
::endgroup::`);
  });
  yield* keep();
  const checks = also.filter(([name]) => run.includes(name));
  const runCheck = Effect20.fnUntraced(function* ([name, command], output) {
    const title = `
${name}: ${command}`;
    if (output === "show")
      yield* Console9.log(title);
    const ended = yield* runShellBeside(place, command, [], output);
    if (output === "hold")
      yield* Console9.log(`${title}
${ended.output}`);
    if (ended.exitCode === 0) {
      passed.add(name);
      yield* passesNow([name]);
      yield* keep();
    } else
      yield* Console9.error(`${name} failed.`);
    return ended.exitCode;
  });
  const together = config.alsoAtOnce === undefined ? undefined : Effect20.forEach(checks, (check) => runCheck(check, "hold"), {
    concurrency: config.alsoAtOnce
  });
  const startsBeside = (yield* memoryInGiB2) >= (config.alsoBesideFromGiB ?? 0);
  const beside = together !== undefined && startsBeside ? yield* Effect20.forkChild(together) : undefined;
  const now = run.filter((name) => files.includes(name));
  const unexplained = new Set;
  const runAllFiles = Effect20.fnUntraced(function* () {
    if (now.length === 0)
      return 0;
    const before = git(place, "status", "--porcelain");
    const first = yield* runFiles2(place, config, now);
    for (const file of first.passed)
      if (known.has(file))
        passed.add(file);
    for (const file of first.unexplained)
      unexplained.add(file);
    yield* passesNow(now.filter((file) => !first.failed.includes(file) && !unexplained.has(file)));
    yield* keep();
    if (first.exitCode !== 0) {
      const again = first.failed;
      const reason = whyNoSecondTry2(place, base, again, before);
      if (reason !== undefined) {
        yield* Console9.log(`::notice::No second try, because ${reason}.`);
        return first.exitCode;
      }
      yield* Console9.log(`::notice::${again.length} test file(s) failed and run once more: ${again.join(", ")}`);
      const second = yield* runFiles2(place, config, again);
      for (const file of second.passed)
        if (known.has(file))
          passed.add(file);
      for (const file of second.unexplained)
        unexplained.add(file);
      yield* passesNow(again.filter((file) => !second.failed.includes(file) && !unexplained.has(file)));
      yield* keep();
      if (second.exitCode !== 0)
        return second.exitCode;
      const said = `failed, and passed on the second try: ${again.join(", ")}`;
      yield* Console9.log(`::warning title=Unreliable test::These files ${said}. The log of the first try names the failure.`);
      yield* appendSummary2(place, `**Unreliable:** ${said}`);
    }
    return 0;
  });
  const ofFiles = yield* runAllFiles();
  if (together !== undefined) {
    const ofChecks = yield* beside === undefined ? together : Fiber2.join(beside);
    const failure = [ofFiles, ...ofChecks].find((exitCode) => exitCode !== 0);
    if (failure !== undefined)
      return failure;
  } else {
    if (ofFiles !== 0)
      return ofFiles;
    for (const check of checks) {
      const exitCode = yield* runCheck(check, "show");
      if (exitCode !== 0)
        return exitCode;
    }
  }
  return unexplained.size > 0 ? 1 : 0;
});

// src/bin.ts
var FLAGS = {
  doctor: [
    "--json",
    "--strict",
    "--github",
    "--docs",
    "--max-agents-bytes",
    "--allow-public-guides"
  ],
  docs: ["--json", "--strict", "--max-agents-bytes", "--allow-public-guides"],
  boundaries: ["--json", "--strict"]
};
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
    if (FLAGS.doctor.includes(arg) && !FLAGS[command].includes(arg)) {
      error = `\`effect-config ${command}\` doesn't use ${arg}, only ${FLAGS[command].join(", ")}.`;
      break;
    }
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
  const docsFlag = allowPublicGuides ? "--allow-public-guides" : maxAgentsBytes === undefined ? undefined : "--max-agents-bytes";
  if (command === "doctor" && !docs && docsFlag !== undefined) {
    error ??= `Without --docs, \`effect-config\` doesn't use ${docsFlag}.`;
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
  "  effect-config [--json] [--strict] [--github] [--docs [--max-agents-bytes <N>] [--allow-public-guides]] [dir...]",
  "  effect-config docs [--json] [--strict] [--max-agents-bytes <N>] [--allow-public-guides] [dir...]",
  "  effect-config boundaries [--json] [--strict] [dir...]",
  "  effect-config module-boundaries [options] [dir]",
  "  effect-config ratchet [--all]",
  "  effect-config limits [--base <revision>] [--head <commit>] [--refusals]",
  "  effect-config audit [--audit-level=<level>]",
  "  effect-config checks [--base <revision>] [--all] [--list]",
  "  effect-config tests [--base <revision>] [--all] [--list] [--part <name>]",
  "  effect-config tsgo <args...>",
  "",
  "Inspect one or more repositories for TypeScript/Effect 4 config drift, boundary hygiene, module boundaries, or Markdown doc hygiene.",
  "",
  "Subcommands:",
  "  docs                     Audit AGENTS.md budgets, 4-class docs/ taxonomy, links, scripts, orphans, verify-* feature maps, repeated sentences, and pointers into temporary folders (works on any repo)",
  "  boundaries               Audit Effect boundary hygiene (raw JSON.parse, raw throws in Effect, manual Effect.run* in tests, Data.TaggedError, strict-boundaries preset)",
  "  module-boundaries        Check workspace entry-point encapsulation, package.json DAG seams, and circular dependencies with optional baseline ratchets",
  "  ratchet                  Fail when a change adds code that can fail without being an Effect (--all counts it in every file)",
  "  limits                   Fail when a change adds a limit without its reason to the texts for agents that .effect-limits.json names (--refusals lists the earlier refusals)",
  "  audit                    Fail when a change brings in a package with a published security notice (--audit-level is low, moderate, high or critical, default high)",
  "  checks                   Run the commands in .effect-checks.json whose paths a change touches",
  "  tests                    Run the test files in .effect-tests.json that a change can affect and that have not passed yet",
  "  tsgo                     Run the bundled @effect/tsgo CLI with effect-config's bundled toolchain on NODE_PATH",
  "",
  "Options (each command refuses those that it doesn't use):",
  "  --docs                   Also run Markdown doc checks alongside TypeScript/Effect checks",
  "  --json                   Output machine-readable JSON",
  "  --strict                 Exit with code 1 when warnings or findings are present",
  "  --github                 Audit GitHub branch rulesets and required status checks via gh CLI",
  "  --max-agents-bytes <N>   Override AGENTS.md byte budget (default: 6144)",
  "  --allow-public-guides    Allow docs/guide/ for public Di\xE1taxis documentation",
  "  -h, --help               Show this help message"
].join(`
`);
var runCli = Effect21.fn("effect-doctor")(function* (args) {
  if (args.help) {
    yield* Console10.log(USAGE);
    return 0;
  }
  if (args.error !== undefined) {
    yield* Console10.error(`Error: ${args.error}

${USAGE}`);
    return 2;
  }
  if (args.command === "boundaries") {
    const boundaryReport = yield* inspectBoundaryRepositories(args.dirs, {
      strict: args.strict
    }).pipe(Effect21.catchTag("BoundaryAuditError", (error) => Effect21.as(Console10.error(`Error: ${error.message}`), undefined)));
    if (boundaryReport === undefined)
      return 2;
    if (args.json) {
      yield* Console10.log(JSON.stringify(boundaryReport, null, 2));
    } else {
      yield* Console10.log(formatBoundaryAuditReport(boundaryReport));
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
    yield* Console10.log(JSON.stringify(report, null, 2));
  } else {
    yield* Console10.log(formatReport(report));
  }
  return report.exitCode;
});
var usageError = (message) => Effect21.as(Console10.error(`Error: ${message}

${USAGE}`), 2);
function checksCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  const run = { checks: runChecks2, tests: runTests2 }[name ?? ""];
  if (run === undefined)
    return;
  const place = { cwd: process.cwd(), env: process.env };
  const parsed = Result24.try(() => parseArgs({
    args,
    options: {
      base: { type: "string" },
      all: { type: "boolean", default: false },
      list: { type: "boolean", default: false },
      part: { type: "string", multiple: true, default: [] }
    }
  }));
  if (Result24.isFailure(parsed))
    return usageError(String(parsed.failure));
  const { all, base, list, part } = parsed.success.values;
  if (part.length > 0 && name === "checks") {
    return usageError("checks has no --part");
  }
  return part.length > 1 ? usageError("tests takes one --part") : run(place, { all, base, list, part: part[0] });
}
function ratchetCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "ratchet")
    return;
  const parsed = Result24.try(() => parseArgs({ args, options: { all: { type: "boolean", default: false } } }));
  return Result24.isSuccess(parsed) ? runRatchet2({ cwd: process.cwd(), env: process.env }, parsed.success.values) : usageError(String(parsed.failure));
}
function limitsCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "limits")
    return;
  return Effect21.suspend(() => {
    const parsed = Result24.try(() => parseArgs({
      args,
      options: {
        base: { type: "string" },
        head: { type: "string" },
        refusals: { type: "boolean", default: false }
      }
    }));
    if (Result24.isFailure(parsed))
      return usageError(String(parsed.failure));
    const { base, head, refusals } = parsed.success.values;
    return runLimits({ cwd: process.cwd(), env: process.env }, { base, head, refusals });
  });
}
function auditCommand(argv) {
  const [name, ...args] = argv;
  if (args.includes("--help") || args.includes("-h"))
    return;
  if (name !== "audit")
    return;
  return Effect21.suspend(() => {
    const parsed = Result24.try(() => parseArgs({
      args,
      options: { "audit-level": { type: "string", default: "high" } }
    }));
    if (Result24.isFailure(parsed))
      return usageError(String(parsed.failure));
    const given = parsed.success.values["audit-level"];
    const level = LEVELS.find((one) => one === given);
    return level === undefined ? usageError(`--audit-level can't be ${given}`) : runAudit({ cwd: process.cwd(), env: process.env }, { level });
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
  process.exitCode = await Effect21.runPromise(runModuleBoundariesCli(argv.slice(1)).pipe(Effect21.catch((error) => Effect21.as(Console10.error(`Error: ${error.message}`), 2))));
} else {
  const command = checksCommand(argv) ?? ratchetCommand(argv) ?? limitsCommand(argv) ?? auditCommand(argv);
  const checks = command?.pipe(Effect21.catch((error) => Effect21.as(Console10.error(`Error: ${error.message}`), 2)));
  const runtimeLayer = Layer4.merge(DoctorFileSystem.live, DoctorGitHub2.live);
  process.exitCode = checks === undefined ? await Effect21.runPromise(runCli(parseCliArgs(argv)).pipe(Effect21.provide(runtimeLayer))) : await Effect21.runPromise(checks);
}
