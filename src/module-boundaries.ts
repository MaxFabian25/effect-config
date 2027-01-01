/**
 * Generalized Bun + TypeScript workspace module-boundary and cycle ratchet CLI.
 *
 * Checks:
 *  1. Entry-point encapsulation (`no-deep-internal-import`): cross-package imports
 *     must target a declared `package.json` `exports` entry rather than reaching
 *     into another package's internal files via relative paths, unexported subpaths,
 *     or `tsconfig.json` path aliases.
 *  2. Cross-seam / dependency DAG isolation (`no-cross-seam-leak`): a workspace
 *     package may only import workspace packages declared in its own `dependencies`
 *     or `peerDependencies` (plus any explicit `forbidden` zone rules in
 *     `boundaries.config.json`).
 *  3. Acyclic module graph (`no-circular-dependency`): deterministic Tarjan SCC +
 *     canonicalized elementary cycle detection across scanned source files, with
 *     optional `--runtime-only` (ignoring type-only edges) and baseline ratcheting.
 *  4. Nothing missed without a word (`unknown-import-form`): an import whose form this
 *     file doesn't know is a violation, because its target went unchecked.
 */
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import { builtinModules } from "node:module";
import * as path from "node:path";
import { Console, Effect, Predicate, Result, Schema } from "effect";
import { DoctorFileSystem } from "./fs.ts";
import {
  conditionChains,
  findEnvironments,
  walkEntry,
} from "./import-conditions.ts";
import type { Environment, Reader } from "./import-conditions.ts";
import { extractModuleImports, isRuntimeKind } from "./import-reader.ts";
import type { ImportKind } from "./import-reader.ts";
import { parseJsonc } from "./jsonc.ts";
import {
  allTargets,
  exportEntries,
  isRecord,
  lookUp,
  matchPattern,
  targetsOf,
} from "./package-names.ts";
import { getStringArray, resolveTsconfigPaths } from "./tsconfig.ts";
import type { TsconfigPaths } from "./tsconfig.ts";
import {
  findWorkspaceFolders,
  normPosix,
  readPnpmWorkspace,
  readWorkspacePatterns,
} from "./workspaces.ts";

export { extractModuleImports };

export class ModuleBoundaryError extends Schema.TaggedError<
  ModuleBoundaryError,
  { readonly brand: unique symbol }
>()("ModuleBoundaryError", {
  message: Schema.String,
}) {}

const ZoneRuleSchema = Schema.Struct({
  from: Schema.NonEmptyString,
  to: Schema.NonEmptyString,
  rule: Schema.NonEmptyString,
});

const BoundaryConfigSchema = Schema.Struct({
  scanRoots: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  excludeDirs: Schema.optional(Schema.Array(Schema.NonEmptyString)),
  includeTests: Schema.optional(Schema.Boolean),
  enforcePackageJsonDag: Schema.optional(Schema.Boolean),
  enforceEntrypointEncapsulation: Schema.optional(Schema.Boolean),
  enforceAcyclic: Schema.optional(Schema.Boolean),
  runtimeOnly: Schema.optional(Schema.Boolean),
  zones: Schema.optional(
    Schema.Record(Schema.NonEmptyString, Schema.NonEmptyString),
  ),
  forbidden: Schema.optional(Schema.Array(ZoneRuleSchema)),
});

const BaselineFileSchema = Schema.Struct({
  version: Schema.optional(Schema.Finite),
  violations: Schema.Array(Schema.String),
  cycles: Schema.Array(Schema.String),
  sccs: Schema.optional(Schema.Array(Schema.String)),
  /**
   * Each import inside a group whose list of cycles was cut. It is empty where no list was cut, but
   * the baseline would look as if one was. Otherwise the field is left out, because earlier
   * versions refuse a baseline with a field that they don't know. An import that lies on a cycle
   * only under some conditions ends with `CONDITIONAL`.
   */
  imports: Schema.optional(Schema.Array(Schema.String)),
});

export type ZoneRule = typeof ZoneRuleSchema.Type;
export type ModuleBoundaryConfig = typeof BoundaryConfigSchema.Type;
export type ModuleBoundaryBaseline = typeof BaselineFileSchema.Type;

export interface WorkspacePackage {
  readonly dirRel: string;
  readonly name: string;
  readonly entryFilesRel: ReadonlySet<string>;
  /** For each name without a `*`, the likeliest file and the entry itself. */
  readonly exportSubpaths: ReadonlyMap<
    string,
    { readonly fileRel: string; readonly entry: unknown }
  >;
  /**
   * The entry in `exports` of each name with a `*` that the package exports, and of each name
   * that leads nowhere, such as to `null`.
   */
  readonly wildcardExports: ReadonlyMap<string, unknown>;
  readonly allowedWorkspaceDeps: ReadonlySet<string>;
  /** What decides what the package is built from. */
  readonly scope: ImportScope;
}

export interface ModuleBoundaryViolation {
  readonly key: string;
  readonly rule: string;
  readonly from: string;
  readonly to: string;
  readonly specifier: string;
  readonly kind: ImportKind;
}

export interface ModuleScc {
  readonly key: string;
  readonly nodes: ReadonlyArray<string>;
}

export interface ModuleCycle {
  readonly key: string;
  readonly nodes: ReadonlyArray<string>;
}

/** A cyclic group where the search stopped at `MAX_CYCLES_PER_SCC`, so it may have more cycles. */
export interface CutCycleGroup {
  readonly files: ReadonlyArray<string>;
  /** Each import from one of these files to another, as `from -> to`. */
  readonly imports: ReadonlyArray<string>;
  /** Those of `imports` that lie on a cycle only under some conditions. */
  readonly conditionalImports: ReadonlyArray<string>;
}

export interface BaselineRatchetResult {
  readonly baselinePath: string;
  readonly newViolations: ReadonlyArray<ModuleBoundaryViolation>;
  readonly newCycles: ReadonlyArray<ModuleCycle>;
  readonly staleViolations: ReadonlyArray<string>;
  readonly staleCycles: ReadonlyArray<string>;
  /** Imports in a cut group that the baseline doesn't have. Each one closes a new cycle. */
  readonly newImports: ReadonlyArray<string>;
  readonly staleImports: ReadonlyArray<string>;
  /** Imports that may be new, because an earlier version cut the list without recording them. */
  readonly uncheckedImports: ReadonlyArray<string>;
}

export interface ModuleBoundaryReport {
  readonly root: string;
  readonly filesScanned: number;
  readonly workspacesDetected: number;
  readonly runtimeOnly: boolean;
  readonly violations: ReadonlyArray<ModuleBoundaryViolation>;
  readonly sccs: ReadonlyArray<ModuleScc>;
  readonly cycles: ReadonlyArray<ModuleCycle>;
  readonly cutGroups: ReadonlyArray<CutCycleGroup>;
  readonly ratchet?: BaselineRatchetResult | undefined;
  /** What went unchecked without failing the check, one sentence or two for each. */
  readonly warnings: ReadonlyArray<string>;
  readonly exitCode: number;
}

export interface CheckModuleBoundariesOptions {
  readonly config?: ModuleBoundaryConfig | undefined;
  readonly runtimeOnly?: boolean | undefined;
  readonly strict?: boolean | undefined;
  readonly baselinePath?: string | undefined;
}

/** What decides, for the files of one folder, where a name leads. */
interface ImportScope {
  /** The nearest `tsconfig.json`, then the one in the root. */
  readonly tsconfigs: ReadonlyArray<TsconfigPaths>;
  /** The nearest `package.json`. */
  readonly manifest:
    | { readonly dir: string; readonly fields: Record<string, unknown> }
    | undefined;
  /**
   * What can't be read in the `tsconfig.json` of this folder and of those above it. The user hears
   * of it once something asks for this scope.
   */
  readonly warnings: ReadonlyArray<string>;
}

/** A file that an import leads to. */
interface Place {
  readonly fileRel: string;
  readonly ws: WorkspacePackage | undefined;
  /** Whether the import enters `ws` where that package lets others in. */
  readonly isDeclared: boolean;
}

/** Where one name leads. */
interface ImportTarget {
  /** The one file that counts without regard to conditions. A message names it first. */
  readonly likeliest: Place | undefined;
  /** The source of `likeliest`, where that is only an output folder. */
  readonly source?: Place | undefined;
  /** What decides under given conditions, when the name has an entry with conditions. */
  readonly conditional?: ConditionalEntry | undefined;
}

interface ConditionalEntry {
  readonly entry: unknown;
  /**
   * Where a target of `entry` leads, `null` when it is no valid target, and undefined when this
   * reader goes on to the next condition. An empty target leads to nothing that is checked.
   */
  readonly follow: (
    target: string,
    reader: Reader,
  ) => ImportTarget | null | undefined;
}

/** One import, with what decides whether `import` or `require` holds for it. */
interface FollowedImport {
  readonly specifier: string;
  readonly kind: ImportKind;
  readonly target: ImportTarget;
  /** Whether a build to CommonJS can turn this `import` into `require`. */
  readonly canBeCompiled: boolean;
}

const decodeBoundaryConfig = Schema.decodeUnknownResult(BoundaryConfigSchema, {
  onExcessProperty: "error",
});
const decodeBaselineFile = Schema.decodeUnknownResult(BaselineFileSchema, {
  onExcessProperty: "error",
});

const NODE_BUILTINS = new Set<string>(builtinModules);

const SOURCE_FILE_RE = /\.(?:[cm]?[tj]s|[tj]sx)$/u;
const TEST_FILE_RE = /\.(?:test|spec)\.(?:[cm]?[tj]s|[tj]sx)$/u;
const DECL_FILE_RE = /\.d\.[cm]?ts$/u;
const TS_SOURCE_RE = /(?<!\.d)\.(?:[cm]?ts|tsx)$/u;
const DEFAULT_EXCLUDED_DIRS = new Set<string>([
  "node_modules",
  ".git",
  "dist",
  "target",
  "crates",
  ".venv",
  ".sync",
  "coverage",
]);

const JS_TO_TS_EXTS: Readonly<Record<string, ReadonlyArray<string>>> = {
  ".js": [".ts", ".tsx", ".mts", ".cts"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts", ".ts"],
  ".cjs": [".cts", ".ts"],
};
const EXT_CANDIDATES = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
] as const;
const INDEX_CANDIDATES = [
  "index.ts",
  "index.tsx",
  "index.mts",
  "index.cts",
  "index.js",
  "index.jsx",
  "index.mjs",
  "index.cjs",
] as const;

const MAX_CYCLES_PER_SCC = 250;

const CONDITIONAL = " (conditional)";

/** The zone of a file that lies in no zone and no package. */
const OTHER_ZONE = "other";

function inDir(rel: string, dir: string): boolean {
  if (dir === "" || dir === ".") return true;
  return rel === dir || rel.startsWith(`${dir}/`);
}

function isFileSync(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

/** Whether the disk has nothing by this name, going by what reading it threw. */
function isMissing(error: unknown): boolean {
  const code = Predicate.hasProperty(error, "code") ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR";
}

/**
 * Whether the disk has a file by this path, or a link that leads nowhere. The path itself is
 * looked up, because a listing of its folder can show the name in other letter case. Where
 * the folder is shut, there may be one.
 */
const isNamed = (absPath: string): Effect.Effect<boolean> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.stat accepts no AbortSignal
    try: () => fsp.stat(absPath),
    catch: () => undefined,
  }).pipe(
    Effect.map((stats) => stats.isFile()),
    Effect.catch(() =>
      Effect.tryPromise({
        // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.lstat accepts no AbortSignal
        try: () => fsp.lstat(absPath),
        catch: isMissing,
      }).pipe(
        Effect.as(true),
        Effect.catch((isGone) => Effect.succeed(!isGone)),
      ),
    ),
  );

/** The real path of `absPath` in the letter case of the disk, or undefined where nothing is there. */
const realPathOf = (absPath: string): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.realpath accepts no AbortSignal
    try: () => fsp.realpath(absPath),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Whether `absDir` is there, but can't be listed. */
const isShutFolder = (absDir: string): Effect.Effect<boolean> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.readdir accepts no AbortSignal
    try: () => fsp.readdir(absDir),
    catch: isMissing,
  }).pipe(
    Effect.as(false),
    Effect.catch((isGone) => Effect.succeed(!isGone)),
  );

const isReadableFolder = (absPath: string): Effect.Effect<boolean> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.readdir accepts no AbortSignal
    try: () => fsp.readdir(absPath),
    catch: () => undefined,
  }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );

/** These names in quotes, for a message. */
function quoted(names: Iterable<string>): string {
  return [...names].map((name) => `"${name}"`).join(", ");
}

/** A nested `.git` marks another checkout, such as a worktree or a submodule. */
function isNestedCheckout(absDir: string): boolean {
  return fs.existsSync(path.join(absDir, ".git"));
}

/** Whether `dirRel` is, or lies inside, another checkout below `root`. */
function isInNestedCheckout(root: string, dirRel: string): boolean {
  const names = dirRel.split("/").filter((name) => name.length > 0);
  return names.some((_, i) =>
    isNestedCheckout(path.join(root, ...names.slice(0, i + 1))),
  );
}

function readJsoncSync(filePath: string): Result.Result<unknown, string> {
  try {
    const text = fs.readFileSync(filePath, "utf8");
    return parseJsonc(text);
  } catch (error) {
    return Result.fail(error instanceof Error ? error.message : String(error));
  }
}

function isBuildOutput(rel: string): boolean {
  return rel.split("/").some((name) => DEFAULT_EXCLUDED_DIRS.has(name));
}

/**
 * The first of several files that one import can lead to, where a source comes before a
 * declaration file and both come before a build output.
 */
function preferSource(
  candidates: ReadonlyArray<string | undefined>,
): string | undefined {
  const rank = (rel: string) => {
    if (isBuildOutput(rel)) return 2;
    return DECL_FILE_RE.test(rel) ? 1 : 0;
  };
  return candidates
    .filter(Predicate.isNotUndefined)
    .toSorted((a, b) => rank(a) - rank(b))[0];
}

/**
 * The file that an import of the folder `absDir` leads to. Bun reads `main` and `module`
 * before the `index` file, and TypeScript reads `types`. A TypeScript source comes before a
 * script, so that a build into any folder doesn't change where the import leads.
 */
function resolveFolder(root: string, absDir: string): string | undefined {
  const parsed = readJsoncSync(path.join(absDir, "package.json"));
  const manifest =
    Result.isSuccess(parsed) && isRecord(parsed.success) ? parsed.success : {};
  const named = (field: string): string | undefined => {
    const entry = manifest[field];
    if (!Predicate.isString(entry)) return undefined;
    const absEntry = path.resolve(absDir, entry);
    return resolveFile(root, absEntry) ?? resolveFolderIndex(root, absEntry);
  };
  const found = [
    named("main"),
    named("module"),
    resolveFolderIndex(root, absDir),
    named("types"),
    named("typings"),
  ];
  return preferSource([
    ...found.filter((rel) => rel !== undefined && TS_SOURCE_RE.test(rel)),
    ...found,
  ]);
}

function resolveFolderIndex(root: string, absDir: string): string | undefined {
  const found = INDEX_CANDIDATES.map((idx) => path.join(absDir, idx)).find(
    isFileSync,
  );
  return found && normPosix(path.relative(root, found));
}

function resolveFileCandidate(
  root: string,
  rawAbs: string,
): string | undefined {
  return resolveFile(root, rawAbs) ?? resolveFolder(root, rawAbs);
}

function resolveFile(root: string, rawAbs: string): string | undefined {
  if (isFileSync(rawAbs)) return normPosix(path.relative(root, rawAbs));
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
  return undefined;
}

/** Whether a folder below `root`, or one above it there, is a link. */
const isLinked = Effect.fnUntraced(function* (root: string, dirRel: string) {
  const fsSvc = yield* DoctorFileSystem;
  let parent = root;
  for (const part of dirRel.split("/")) {
    const entries = yield* fsSvc
      .readDirEntries(parent)
      .pipe(Effect.orElseSucceed(() => []));
    if (entries.some((entry) => entry.name === part && entry.isSymbolicLink)) {
      return true;
    }
    parent = path.join(parent, part);
  }
  return false;
});

const discoverWorkspaces = Effect.fnUntraced(function* (
  root: string,
  pnpmPatterns: ReadonlyArray<string>,
  scopeOf: (dir: string) => Effect.Effect<ImportScope, never, DoctorFileSystem>,
  readManifest: (
    dir: string,
  ) => Effect.Effect<
    Record<string, unknown> | undefined,
    never,
    DoctorFileSystem
  >,
  onPassedOver: (dirRel: string) => void,
) {
  const patterns = [
    ...readWorkspacePatterns(yield* readManifest(root)),
    ...pnpmPatterns,
  ];
  if (patterns.length === 0) return [];

  const folders = yield* findWorkspaceFolders(root, patterns, onPassedOver);
  const dirs = yield* Effect.filter(
    folders.filter(
      (dirRel) => !isBuildOutput(dirRel) && !dirRel.startsWith("../"),
    ),
    (dirRel) => Effect.map(isLinked(root, dirRel), (linked) => !linked),
  );

  const rawPackages: Array<{
    readonly dirRel: string;
    readonly name: string;
    readonly pkg: Record<string, unknown>;
  }> = [];
  for (const dirRel of dirs) {
    const pkg = yield* readManifest(path.join(root, dirRel));
    const name = pkg?.["name"];
    if (pkg === undefined || !Predicate.isString(name) || name.length === 0) {
      continue;
    }
    rawPackages.push({ dirRel, name, pkg });
  }

  const wsNames = new Set(rawPackages.map(({ name }) => name));

  const workspaces: Array<WorkspacePackage> = [];
  for (const { dirRel, name, pkg } of rawPackages) {
    const scope = yield* scopeOf(path.join(root, dirRel));
    const [tsconfig] = scope.tsconfigs;
    const entryFilesRel = new Set<string>();
    const exportSubpaths = new Map<
      string,
      { fileRel: string; entry: unknown }
    >();
    const wildcardExports = new Map<string, unknown>();

    const addExportMapping = (subpath: string, exported: unknown) => {
      const fullSpec =
        subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const targets = allTargets(exported).map((target) =>
        pathInPackage(dirRel, target),
      );
      const [first] = targets;
      if (fullSpec.includes("*") || first === undefined) {
        wildcardExports.set(fullSpec, exported);
        return;
      }
      const files = filesOfTargets(root, targets, tsconfig);
      for (const file of files) entryFilesRel.add(file);
      const source = sourceOfFolder(root, exported, dirRel, tsconfig);
      if (source !== undefined) entryFilesRel.add(source);
      exportSubpaths.set(fullSpec, {
        fileRel: preferSource(files) ?? first,
        entry: exported,
      });
    };

    // An alias to the folder can lead to another entry than `exports` or `main`, such as `types`.
    const entry = resolveFolder(root, path.join(root, dirRel));
    if (entry !== undefined) entryFilesRel.add(entry);

    const rawExports = pkg["exports"];
    if (Predicate.isString(rawExports) || isRecord(rawExports)) {
      const entries = Object.entries(exportEntries(rawExports));
      for (const [sub, target] of entries) {
        if (sub.startsWith(".")) addExportMapping(sub, target);
      }
    } else {
      if (Predicate.isString(pkg["main"])) {
        addExportMapping(".", pkg["main"]);
      } else if (entry !== undefined) {
        addExportMapping(".", path.posix.relative(dirRel, entry));
      }
    }

    const allowedWorkspaceDeps = new Set<string>();
    for (const depField of ["dependencies", "peerDependencies"] as const) {
      const depMap = pkg[depField];
      if (!isRecord(depMap)) continue;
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
      scope,
    });
  }

  // Match deepest nested workspace directories first.
  workspaces.sort(
    (a, b) =>
      b.dirRel.length - a.dirRel.length || a.dirRel.localeCompare(b.dirRel),
  );
  return workspaces;
});

function resolveAlias(
  root: string,
  specifier: string,
  tsconfigs: ImportScope["tsconfigs"],
): string | undefined {
  for (const { aliases } of tsconfigs) {
    const match = matchPattern(aliases.keys(), specifier);
    if (match === undefined) continue;
    const found = preferSource(
      (aliases.get(match.pattern) ?? []).map((target) =>
        resolveFileCandidate(
          root,
          target.replace("*", () => match.matched),
        ),
      ),
    );
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Where a name leads that the importing package gives itself, either a `#name` from
 * `imports` or its own name through `exports`. `file` is the likeliest one. Without one, `bare`
 * is the package that a `#name` stands for.
 */
function resolveOwnName(
  root: string,
  specifier: string,
  { manifest, tsconfigs }: ImportScope,
  placeOf: (fileRel: string) => Place,
  resolveBare: (name: string) => ImportTarget | undefined,
): {
  readonly file?: string | undefined;
  readonly bare?: string | undefined;
  readonly conditional?: ConditionalEntry | undefined;
} {
  if (manifest === undefined) return {};
  const { dir, fields } = manifest;
  const name = fields["name"];
  const isPrivate = specifier.startsWith("#");
  let entries: unknown;
  let key = specifier;
  if (isPrivate) {
    entries = fields["imports"];
  } else if (
    Predicate.isString(name) &&
    `${specifier}/`.startsWith(`${name}/`)
  ) {
    entries = exportEntries(fields["exports"]);
    key = `.${specifier.slice(name.length)}`;
  }
  if (!isRecord(entries)) return {};

  const [tsconfig] = tsconfigs;
  const targets = targetsOf(entries, key);
  const isBare = (target: string) => isPrivate && !/^[.#/]/u.test(target);
  const { entry, fill } = lookUp(entries, key);
  const file = preferSource(
    filesOfTargets(
      root,
      targets
        .map((target) => targetInside(dir, target))
        .filter(Predicate.isNotUndefined),
      tsconfig,
    ),
  );
  return {
    file,
    bare: file === undefined ? targets.find(isBare) : undefined,
    conditional: conditionalEntry(root, dir, tsconfig, entry, placeOf, {
      fill,
      resolveBare: (target) =>
        isBare(target) ? (resolveBare(target) ?? NOWHERE) : undefined,
    }),
  };
}

/** The path from the root of a file that the package in `dirRel` names. */
function pathInPackage(dirRel: string, target: string): string {
  return normPosix(path.posix.join(dirRel, target));
}

/** The path that a target of `exports` or `imports` names, where the lookup accepts it. */
function targetInside(dir: string, target: string): string | undefined {
  const abs = path.join(dir, target);
  return target.startsWith("./") && inDir(normPosix(abs), normPosix(dir))
    ? abs
    : undefined;
}

/** Where a name leads that leads to no file of the repository. */
const NOWHERE: ImportTarget = { likeliest: undefined };

/** What an entry of the package in `dir` decides by conditions, unless it is only one path. */
function conditionalEntry(
  root: string,
  dir: string,
  tsconfig: TsconfigPaths | undefined,
  entry: unknown,
  placeOf: (fileRel: string) => Place,
  options: {
    readonly fill?: (target: string) => string;
    readonly resolveBare?: (target: string) => ImportTarget | undefined;
  } = {},
): ConditionalEntry | undefined {
  if (!isRecord(entry) && !Array.isArray(entry)) return undefined;
  const known = new Map<string, ImportTarget | null | undefined>();
  const find = (given: string, reader: Reader) => {
    const target = options.fill?.(given) ?? given;
    const bare = options.resolveBare?.(target);
    if (bare !== undefined) return bare;
    const abs = targetInside(dir, target);
    if (abs === undefined) return reader === "types" ? undefined : null;
    const file =
      reader === "types"
        ? typesOf(root, abs, tsconfig)
        : (sourceOfOutput(root, abs, tsconfig) ??
          folderBehind(root, abs, tsconfig) ??
          resolveFileCandidate(root, abs));
    if (file === undefined) return reader === "types" ? undefined : NOWHERE;
    return isBuildOutput(file) || DECL_FILE_RE.test(file)
      ? NOWHERE
      : { likeliest: placeOf(file) };
  };
  return {
    entry,
    follow: (target, reader) => {
      const key = `${reader} ${target}`;
      if (!known.has(key)) known.set(key, find(target, reader));
      return known.get(key);
    },
  };
}

/** The file that TypeScript reads for the target `abs`. It skips a script without types. */
function typesOf(
  root: string,
  abs: string,
  tsconfig: TsconfigPaths | undefined,
): string | undefined {
  const source = sourceOfOutput(root, abs, tsconfig);
  if (source !== undefined && TS_SOURCE_RE.test(source)) return source;
  const { dir, name, ext } = path.parse(abs);
  const beside = path.join(dir, name);
  const found = [
    ...(JS_TO_TS_EXTS[ext] ?? []).map((tsExt) => `${beside}${tsExt}`),
    `${beside}.d${ext.replace("js", "ts").replace("x", "")}`,
    abs,
  ].find(
    (file) =>
      (TS_SOURCE_RE.test(file) || DECL_FILE_RE.test(file)) && isFileSync(file),
  );
  return found && normPosix(path.relative(root, found));
}

/** The entry that decides for `target`, and those of the packages that it names. */
function entriesBehind(target: ImportTarget): ReadonlyArray<unknown> {
  const { conditional } = target;
  if (conditional === undefined) return [];
  return [
    conditional.entry,
    ...allTargets(conditional.entry).flatMap((name) => {
      const inner = conditional.follow(name, "program");
      return inner ? entriesBehind(inner) : [];
    }),
  ];
}

/** Where an import leads in this environment, or undefined where that is nothing to check. */
function placeUnder(
  { kind, canBeCompiled, target }: FollowedImport,
  { reader, conditions, isCompiled }: Environment,
): Place | undefined {
  const syntax =
    kind === "require-call" || (isCompiled && canBeCompiled)
      ? "require"
      : "import";
  const holds = (condition: string) =>
    condition === syntax || conditions.has(condition);
  const placeOf = (given: ImportTarget): Place | undefined => {
    const { conditional } = given;
    if (conditional === undefined) return given.source ?? given.likeliest;
    const inner = walkEntry(conditional.entry, reader, holds, (name) =>
      conditional.follow(name, reader),
    );
    return inner ? placeOf(inner) : undefined;
  };
  return placeOf(target);
}

type ImportGraph = ReadonlyMap<string, ReadonlyArray<string>>;

/**
 * Who imports whom, once by the likeliest file of each name and once for each environment. One
 * graph for all would hold cycles that never run, such as from a file for Node to a file for
 * the browser and back.
 */
function buildGraphs(
  importsOf: ReadonlyMap<string, ReadonlyArray<FollowedImport>>,
  environments: ReadonlyArray<Environment>,
  runtimeOnly: boolean,
): ReadonlyArray<ImportGraph> {
  const build = (follow: (given: FollowedImport) => Place | undefined) =>
    new Map(
      [...importsOf].map(([from, imports]) => [
        from,
        [
          ...new Set(
            imports
              .filter(({ kind }) => !runtimeOnly || isRuntimeKind(kind))
              .map((given) => follow(given)?.fileRel)
              .filter(Predicate.isNotUndefined),
          ),
        ].sort(),
      ]),
    );
  const graphs = [
    build(({ target }) => target.likeliest),
    ...environments
      // Only TypeScript reads `types`, and it isn't there when the program runs.
      .filter(({ reader }) => !runtimeOnly || reader === "program")
      .map((environment) => build((given) => placeUnder(given, environment))),
  ];
  return [
    ...new Map(
      graphs.map((graph) => [
        [...graph].map(([from, to]) => [from, ...to].join(" -> ")).join("\n"),
        graph,
      ]),
    ).values(),
  ];
}

/**
 * Every file that exists for these targets of a package, each a path from `root` or an
 * absolute one. The source of a build output comes right before it.
 */
function filesOfTargets(
  root: string,
  targets: ReadonlyArray<string>,
  tsconfig: TsconfigPaths | undefined,
): ReadonlyArray<string> {
  return targets
    .map((target) => path.resolve(root, target))
    .flatMap((abs) => [
      sourceOfOutput(root, abs, tsconfig),
      resolveFileCandidate(root, abs),
    ])
    .filter(Predicate.isNotUndefined);
}

/** The source that TypeScript builds the file `abs` from, going by `outDir` and `rootDir`. */
function sourceOfOutput(
  root: string,
  abs: string,
  tsconfig: TsconfigPaths | undefined,
): string | undefined {
  const script = abs.replace(/\.d\.([cm]?)ts$/u, ".$1js");
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir))) continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path.join(rootDir, path.relative(outDir, script));
      const found = resolveFile(root, source);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** The `index` file that the output folder `abs` is built from, going by `outDir` and `rootDir`. */
function folderBehind(
  root: string,
  abs: string,
  tsconfig: TsconfigPaths | undefined,
): string | undefined {
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir))) continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const inner = path.relative(outDir, abs);
      const found = resolveFolderIndex(root, path.join(rootDir, inner));
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** The source of an entry of the package in `dirRel` that is only an output folder, such as `dist`. */
function sourceOfFolder(
  root: string,
  entry: unknown,
  dirRel: string,
  tsconfig: TsconfigPaths | undefined,
): string | undefined {
  if (!Predicate.isString(entry)) return undefined;
  const abs = path.join(root, pathInPackage(dirRel, entry));
  return sourceOfOutput(root, abs, tsconfig) === undefined
    ? folderBehind(root, abs, tsconfig)
    : undefined;
}

function walkSources(
  dir: string,
  excludeDirs: ReadonlySet<string>,
  includeTests: boolean,
  onUnreadable: (dir: string) => void,
): Array<string> {
  const out: Array<string> = [];
  let entries: Array<fs.Dirent>;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) onUnreadable(dir);
    return out;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (excludeDirs.has(entry.name) || isNestedCheckout(full)) continue;
      if (
        !includeTests &&
        (entry.name === "tests" ||
          entry.name === "test" ||
          entry.name === "__tests__")
      ) {
        continue;
      }
      out.push(...walkSources(full, excludeDirs, includeTests, onUnreadable));
    } else if (entry.isFile() && SOURCE_FILE_RE.test(entry.name)) {
      if (DECL_FILE_RE.test(entry.name)) continue;
      if (
        !includeTests &&
        (TEST_FILE_RE.test(entry.name) || entry.name === "testing.ts")
      ) {
        continue;
      }
      out.push(full);
    }
  }
  return out;
}

function compareCodepoints(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Canonicalize a cycle `[n0, ..., nk-1, n0]` by starting at its lexicographically smallest node. */
export function canonicalizeCycle(
  loopNodes: ReadonlyArray<string>,
): ModuleCycle {
  const unique =
    loopNodes.length > 1 && loopNodes[0] === loopNodes.at(-1)
      ? loopNodes.slice(0, -1)
      : [...loopNodes];
  if (unique.length === 0) {
    return { key: "", nodes: [] };
  }
  let minIdx = 0;
  for (let i = 1; i < unique.length; i += 1) {
    if (compareCodepoints(unique[i] ?? "", unique[minIdx] ?? "") < 0) {
      minIdx = i;
    }
  }
  const rotated = [
    ...unique.slice(minIdx),
    ...unique.slice(0, minIdx),
    unique[minIdx] ?? "",
  ];
  return {
    key: rotated.join(" -> "),
    nodes: rotated,
  };
}

/** Tarjan's strongly connected components algorithm returning cyclic SCCs sorted deterministically. */
export function findCyclicSccs(
  adjacency: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<ModuleScc> {
  const nodes = [...adjacency.keys()].sort();
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: Array<string> = [];
  const sccs: Array<ModuleScc> = [];

  const strongConnect = (v: string) => {
    indices.set(v, nextIndex);
    lowlink.set(v, nextIndex);
    nextIndex += 1;
    stack.push(v);
    onStack.add(v);

    for (const w of adjacency.get(v) ?? []) {
      if (!adjacency.has(w)) continue;
      if (!indices.has(w)) {
        strongConnect(w);
        lowlink.set(
          v,
          Math.min(lowlink.get(v) ?? nextIndex, lowlink.get(w) ?? nextIndex),
        );
      } else if (onStack.has(w)) {
        lowlink.set(
          v,
          Math.min(lowlink.get(v) ?? nextIndex, indices.get(w) ?? nextIndex),
        );
      }
    }

    if (lowlink.get(v) === indices.get(v)) {
      const component: Array<string> = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        component.push(w);
        if (w === v) break;
      }
      const isSelfLoop =
        component.length === 1 && (adjacency.get(v) ?? []).includes(v);
      if (component.length > 1 || isSelfLoop) {
        const sortedNodes = component.sort();
        sccs.push({
          key: sortedNodes.join(" | "),
          nodes: sortedNodes,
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

/** Extract canonicalized elementary cycles deterministically from each cyclic SCC using Johnson's algorithm. */
export function findElementaryCycles(
  adjacency: ReadonlyMap<string, ReadonlyArray<string>>,
  sccs: ReadonlyArray<ModuleScc>,
): ReadonlyArray<ModuleCycle> {
  const byKey = new Map<string, ModuleCycle>();

  for (const scc of sccs) {
    const sccNodes = scc.nodes;
    let foundInScc = 0;

    for (let startIdx = 0; startIdx < sccNodes.length; startIdx += 1) {
      if (foundInScc >= MAX_CYCLES_PER_SCC) break;
      const start = sccNodes[startIdx];
      if (start === undefined) continue;

      const allowed = new Set<string>(sccNodes.slice(startIdx));
      const pathStack: Array<string> = [];
      const blocked = new Set<string>();
      const blockMap = new Map<string, Set<string>>();

      const unblock = (u: string) => {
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

      const circuit = (v: string): boolean => {
        if (foundInScc >= MAX_CYCLES_PER_SCC) return false;
        let foundCycle = false;
        pathStack.push(v);
        blocked.add(v);

        const neighbors = adjacency.get(v) ?? [];
        for (const w of neighbors) {
          if (foundInScc >= MAX_CYCLES_PER_SCC) break;
          if (!allowed.has(w)) continue;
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
            if (!allowed.has(w)) continue;
            let deps = blockMap.get(w);
            if (deps === undefined) {
              deps = new Set<string>();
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

/** The imports along `a -> b -> a`, which are `a -> b` and `b -> a`. */
function importsAlong(cycleKey: string): ReadonlyArray<string> {
  const files = cycleKey.split(" -> ");
  return files.slice(1).map((to, i) => `${files[i] ?? ""} -> ${to}`);
}

function importsWithin(
  scc: ModuleScc,
  adjacency: ReadonlyMap<string, ReadonlyArray<string>>,
): ReadonlyArray<string> {
  const files = new Set(scc.nodes);
  return scc.nodes.flatMap((from) =>
    (adjacency.get(from) ?? [])
      .filter((to) => files.has(to))
      .map((to) => `${from} -> ${to}`),
  );
}

/** Whether the search stopped in the group of `files`, given the first file of each cycle found. */
function isCut(
  files: ReadonlySet<string>,
  cycleStarts: ReadonlyArray<string>,
): boolean {
  return (
    cycleStarts.filter((start) => files.has(start)).length >= MAX_CYCLES_PER_SCC
  );
}

function uniqueByKey<A extends { readonly key: string }>(
  items: ReadonlyArray<A>,
): ReadonlyArray<A> {
  return [...new Map(items.map((item) => [item.key, item])).values()].sort(
    (a, b) => compareCodepoints(a.key, b.key),
  );
}

/** The cycles of all graphs, and every import that lies on one. The first graph holds always. */
function findCycles(graphs: ReadonlyArray<ImportGraph>) {
  const searches = graphs.map((graph) => {
    const sccs = findCyclicSccs(graph);
    const cycles = findElementaryCycles(graph, sccs);
    const starts = cycles.map((cycle) => cycle.nodes[0] ?? "");
    const cut = sccs.filter((scc) => isCut(new Set(scc.nodes), starts));
    const cutFiles = new Set(cut.flatMap((scc) => scc.nodes));
    return {
      graph,
      sccs,
      cycles,
      cut,
      complete: cycles.filter((cycle) => !cutFiles.has(cycle.nodes[0] ?? "")),
    };
  });
  const sccs = uniqueByKey(searches.flatMap((search) => search.sccs));
  const cutKeys = new Set(
    searches.flatMap((search) => search.cut.map((scc) => scc.key)),
  );
  const unconditional = new Set(
    searches
      .slice(0, 1)
      .flatMap(({ graph, sccs: groups }) =>
        groups.flatMap((group) => importsWithin(group, graph)),
      ),
  );
  /** The imports of every group that shares a file with these, in whichever graph. */
  const importsAround = (files: ReadonlySet<string>) =>
    searches.flatMap(({ graph, sccs: groups }) =>
      groups
        .filter((group) => group.nodes.some((file) => files.has(file)))
        .flatMap((group) => importsWithin(group, graph)),
    );
  return {
    sccs,
    cycles: uniqueByKey(searches.flatMap((search) => search.cycles)),
    /** The cycles of the groups whose list wasn't cut. */
    completeCycles: uniqueByKey(searches.flatMap((search) => search.complete)),
    cutGroups: sccs
      .filter((scc) => cutKeys.has(scc.key))
      .map((scc) => {
        const imports = [...new Set(importsAround(new Set(scc.nodes)))];
        return {
          files: scc.nodes,
          imports,
          conditionalImports: imports.filter((key) => !unconditional.has(key)),
        };
      }),
    unconditional,
    imports: new Set(
      searches.flatMap(({ graph, sccs: groups }) =>
        groups.flatMap((group) => importsWithin(group, graph)),
      ),
    ),
  };
}

/** The imports of all cut groups. Groups of different graphs can share some. */
function importsOfGroups(
  cutGroups: ReadonlyArray<CutCycleGroup>,
): ReadonlyArray<string> {
  return [...new Set(cutGroups.flatMap((group) => group.imports))];
}

/**
 * The groups of a baseline whose list of cycles looks cut, although it names no imports. Before
 * `imports` existed, a baseline kept only the files of a cut group.
 */
function unrecordedGroups({
  cycles,
  sccs = [],
  imports,
}: ModuleBoundaryBaseline): ReadonlyArray<ReadonlySet<string>> {
  if (imports !== undefined) return [];
  const starts = cycles.map((key) => key.split(" -> ")[0] ?? "");
  return sccs
    .map((key) => new Set(key.split(" | ")))
    .filter((files) => isCut(files, starts));
}

/**
 * Compares the cycles with those of the baseline. Which cycles a cut list holds changes with every
 * import, so a cut group is compared by its imports. That misses nothing, because each import
 * inside a cyclic group lies on a cycle: a new cycle needs an import that lay on none before. An
 * import that lay on one only under some conditions counts as new once it always does.
 */
function compareCycles(
  baseline: ModuleBoundaryBaseline,
  {
    cycles,
    completeCycles,
    cutGroups,
    unconditional,
    imports: currentImports,
  }: ReturnType<typeof findCycles>,
) {
  const listed = new Set(baseline.cycles);
  const recordedKeys = baseline.imports ?? [];
  const conditional = new Set(
    recordedKeys
      .filter((key) => key.endsWith(CONDITIONAL))
      .map((key) => key.slice(0, -CONDITIONAL.length)),
  );
  const recorded = new Set([
    ...recordedKeys.filter((key) => !key.endsWith(CONDITIONAL)),
    ...conditional,
  ]);
  const inCycles = new Set(baseline.cycles.flatMap(importsAlong));
  const isNowAlways = (key: string) =>
    conditional.has(key) && unconditional.has(key);
  const isRecorded = (key: string) => recorded.has(key) && !isNowAlways(key);
  const isKnown = (key: string) =>
    (recorded.has(key) || inCycles.has(key)) && !isNowAlways(key);

  const unrecorded = unrecordedGroups(baseline);
  const mayBeOld = (key: string) => {
    const [from = "", to = ""] = key.split(" -> ");
    return unrecorded.some((files) => files.has(from) && files.has(to));
  };

  const newImports = importsOfGroups(cutGroups).filter(
    (key) => !isKnown(key) && !mayBeOld(key),
  );
  // A baseline with a complete list can't say which of its imports are conditional. A cycle that it
  // lacks is then new, although each import is known.
  const isComplete = recorded.size === 0 && unrecorded.length === 0;
  const comparable =
    isComplete && newImports.length === 0 ? cycles : completeCycles;
  return {
    newCycles: comparable.filter(
      (c) =>
        !listed.has(c.key) &&
        !importsAlong(c.key).every((key) => isRecorded(key) || mayBeOld(key)),
    ),
    staleCycles: [...listed]
      .filter((cycle) =>
        importsAlong(cycle).some((key) => !currentImports.has(key)),
      )
      .sort(),
    newImports,
    staleImports: [...recorded]
      .filter((key) => !currentImports.has(key))
      .sort(),
    uncheckedImports: [...currentImports].filter(
      (key) => !isKnown(key) && mayBeOld(key),
    ),
  };
}

export const checkModuleBoundaries = Effect.fn("checkModuleBoundaries")(
  function* (rootInput: string, options: CheckModuleBoundariesOptions = {}) {
    const givenRoot = path.resolve(rootInput);
    if (!fs.existsSync(givenRoot)) {
      return yield* new ModuleBoundaryError({
        message: `Target directory does not exist: ${givenRoot}`,
      });
    }
    // A linked config package is read where it really lies, and its aliases must lead below `root`.
    // Under Node, only `native` also corrects the letter case of a root typed as `repo` for `Repo`.
    const root = fs.realpathSync.native(givenRoot);

    const config: ModuleBoundaryConfig = options.config ?? {};
    const runtimeOnly = options.runtimeOnly ?? config.runtimeOnly ?? false;
    const warnings = new Set<string>();
    const warnUnreadable = (absDir: string) => {
      warnings.add(
        `${normPosix(path.relative(root, absDir))} can't be read, so what lies there went unchecked.`,
      );
    };
    const readManifest = Effect.fnUntraced(function* (dir: string) {
      const file = path.join(dir, "package.json");
      const parsed = readJsoncSync(file);
      if (Result.isSuccess(parsed) && isRecord(parsed.success)) {
        return parsed.success;
      }
      if (yield* isNamed(file)) {
        const reason = Result.isFailure(parsed)
          ? parsed.failure
          : "it holds no object";
        warnings.add(
          `${normPosix(path.relative(root, file))} can't be read (${reason}). Its package, and every name or workspace that it declares, went unchecked.`,
        );
      }
      return undefined;
    });

    const scopes = new Map<string, ImportScope>();
    const scopeOf = (
      dir: string,
    ): Effect.Effect<ImportScope, never, DoctorFileSystem> =>
      Effect.gen(function* () {
        const known = scopes.get(dir);
        if (known !== undefined) return known;
        const isTop = dir === root || path.dirname(dir) === dir;
        const outer: ImportScope = isTop
          ? { tsconfigs: [], manifest: undefined, warnings: [] }
          : yield* scopeOf(path.dirname(dir));
        const tsconfigPath = path.join(dir, "tsconfig.json");
        const tsconfigRel = normPosix(path.relative(root, tsconfigPath));
        const found: Array<string> = [];
        // A link that leads nowhere is no file, but the user meant one.
        const own = (yield* isNamed(tsconfigPath))
          ? yield* resolveTsconfigPaths(tsconfigPath).pipe(
              Effect.catch((error) => {
                found.push(
                  `${tsconfigRel} can't be read (${error.message}). Any import through "paths" or "outDir" from there went unchecked.`,
                );
                return Effect.undefined;
              }),
            )
          : undefined;
        if (own !== undefined && own.unresolvedExtends.length > 0) {
          found.push(
            `${tsconfigRel} extends ${quoted(new Set(own.unresolvedExtends))}, which can't be read. Any import through "paths" or "outDir" from there went unchecked.`,
          );
        }
        if (own !== undefined && own.referencedOutputs.length > 0) {
          found.push(
            `${tsconfigRel} names ${quoted(own.referencedOutputs)} under "references", and only there an "outDir" is set. Any import that leads only into that folder went unchecked.`,
          );
        }
        const fields = yield* readManifest(dir);
        const scope: ImportScope = {
          tsconfigs:
            own === undefined
              ? outer.tsconfigs
              : [own, ...(scopes.get(root)?.tsconfigs ?? [])],
          manifest: fields === undefined ? outer.manifest : { dir, fields },
          warnings: [...outer.warnings, ...found],
        };
        scopes.set(dir, scope);
        return scope;
      });

    const pnpm = yield* readPnpmWorkspace(root).pipe(
      Effect.mapError(
        (error) =>
          new ModuleBoundaryError({
            message: `Failed to read ${error.path}: ${error.message}`,
          }),
      ),
    );
    const pnpmPatterns = getStringArray(pnpm["packages"]);
    const passedOver = new Set<string>();
    const workspaces = yield* discoverWorkspaces(
      root,
      pnpmPatterns,
      scopeOf,
      readManifest,
      (dirRel) => {
        passedOver.add(path.join(root, dirRel));
      },
    );
    for (const absDir of passedOver) {
      if (yield* isShutFolder(absDir)) warnUnreadable(absDir);
    }
    // For pnpm, the root is always a package too, and its code mostly lies in these folders.
    const ownRoots = pnpmPatterns.length > 0 ? ["src", "lib"] : [];
    const exportedTarget = (
      ws: WorkspacePackage,
      fileRel: string,
      entry: unknown,
      fill: (target: string) => string = (target) => target,
    ): ImportTarget => {
      const [tsconfig] = ws.scope.tsconfigs;
      const placeOf = (rel: string) => ({ fileRel: rel, ws, isDeclared: true });
      const source = sourceOfFolder(
        root,
        Predicate.isString(entry) ? fill(entry) : entry,
        ws.dirRel,
        tsconfig,
      );
      return {
        likeliest: placeOf(fileRel),
        source: source === undefined ? undefined : placeOf(source),
        conditional: conditionalEntry(
          root,
          path.join(root, ws.dirRel),
          tsconfig,
          entry,
          placeOf,
          { fill },
        ),
      };
    };
    const exportSpecToRel = new Map<
      string,
      ImportTarget & { readonly ws: WorkspacePackage }
    >();
    for (const ws of workspaces) {
      for (const [spec, { fileRel, entry }] of ws.exportSubpaths) {
        exportSpecToRel.set(spec, {
          ...exportedTarget(ws, fileRel, entry),
          ws,
        });
      }
    }

    const scanRoots =
      config.scanRoots ??
      (workspaces.length > 0
        ? [
            ...ownRoots,
            ...workspaces
              .map((w) => w.dirRel)
              // A submodule's packages bind their importers here; their own files are the submodule's to check.
              .filter((dirRel) => !isInNestedCheckout(root, dirRel)),
          ]
        : ["src", "packages", "apps", "lib"]);
    const unreadable: Array<string> = [];
    for (const scanRoot of config.scanRoots ?? []) {
      if (!(yield* isReadableFolder(path.join(root, scanRoot)))) {
        unreadable.push(scanRoot);
      }
    }
    if (unreadable.length > 0) {
      return yield* new ModuleBoundaryError({
        message: `"scanRoots" names what is missing or no readable folder in ${root}: ${quoted(unreadable)}`,
      });
    }
    const isOutside = (rel: string) => path.isAbsolute(rel) || inDir(rel, "..");
    const zones: Array<{ readonly zone: string; readonly prefix: string }> = [];
    const unknownZones: Array<string> = [];
    for (const [zone, given] of Object.entries(config.zones ?? {})) {
      const absZone = path.resolve(root, given);
      const prefix = normPosix(path.relative(root, absZone));
      const real = yield* realPathOf(absZone);
      const realRel = real && normPosix(path.relative(root, real));
      if (realRel === undefined || isOutside(prefix) || isOutside(realRel)) {
        unknownZones.push(given);
        continue;
      }
      // The disk may find `src/UI` for `src/ui`, and the scanned files have the name on the disk.
      const isSameName = realRel.toLowerCase() === prefix.toLowerCase();
      zones.push({ zone, prefix: isSameName ? realRel : prefix });
    }
    if (unknownZones.length > 0) {
      return yield* new ModuleBoundaryError({
        message: `"zones" names what is missing or outside ${root}: ${quoted(unknownZones)}`,
      });
    }
    const excludeDirs = new Set<string>([
      ...DEFAULT_EXCLUDED_DIRS,
      ...(config.excludeDirs ?? []),
    ]);
    const includeTests = config.includeTests ?? false;
    const enforceDag = config.enforcePackageJsonDag ?? true;
    const enforceEncap = config.enforceEntrypointEncapsulation ?? true;
    const enforceAcyclic = config.enforceAcyclic ?? true;

    const forbidden = config.forbidden ?? [];
    const zoneNames = new Set([
      ...Object.keys(config.zones ?? {}),
      ...workspaces.map(({ name }) => name),
      OTHER_ZONE,
    ]);
    const unknownNames = new Set(
      forbidden
        .flatMap(({ from, to }) => [from, to])
        .filter((name) => !zoneNames.has(name)),
    );
    if (unknownNames.size > 0) {
      return yield* new ModuleBoundaryError({
        message: `"forbidden" names ${quoted(unknownNames)}, but only these zones and packages exist: ${quoted(zoneNames)}`,
      });
    }
    const forbiddenMap = new Map<string, string>(
      forbidden.map((r) => [`${r.from}->${r.to}`, r.rule]),
    );

    const fileSet = new Set<string>();
    for (const scanRoot of scanRoots) {
      const absRoot = path.join(root, scanRoot);
      for (const file of walkSources(
        absRoot,
        excludeDirs,
        includeTests,
        warnUnreadable,
      )) {
        fileSet.add(file);
      }
    }
    const files = [...fileSet].sort();
    if (files.length === 0) {
      warnings.add(
        `no source file found in ${scanRoots.join(", ") || "scanRoots"}, so nothing was checked.`,
      );
    }

    const workspaceOfFile = (rel: string): WorkspacePackage | undefined =>
      workspaces.find((w) => inDir(rel, w.dirRel));

    /** Shows what can't be read in `scope`, now that an import or a checked file asks for it. */
    const warnOfScope = (scope: ImportScope | undefined) => {
      for (const warning of scope?.warnings ?? []) warnings.add(warning);
    };

    /** Where a file that an alias or the like names belongs, and whether others may enter there. */
    const enter = (fileRel: string): Place => {
      const ws = workspaceOfFile(fileRel);
      warnOfScope(ws?.scope);
      const isDeclared = ws === undefined || ws.entryFilesRel.has(fileRel);
      return { fileRel, ws, isDeclared };
    };

    const resolvePackage = (specifier: string): ImportTarget | undefined => {
      warnOfScope(workspaces.find(({ name }) => name === specifier)?.scope);
      const declared = exportSpecToRel.get(specifier);
      if (declared !== undefined) {
        warnOfScope(declared.ws.scope);
        return declared;
      }
      const ws = workspaces.find((w) => specifier.startsWith(`${w.name}/`));
      if (ws === undefined) return undefined;
      warnOfScope(ws.scope);
      const inner = path.posix.join(
        ws.dirRel,
        specifier.slice(ws.name.length + 1),
      );
      const inside = resolveFileCandidate(root, path.join(root, inner));
      const entries = Object.fromEntries(ws.wildcardExports);
      const exported = targetsOf(entries, specifier).map((target) =>
        pathInPackage(ws.dirRel, target),
      );
      const [tsconfig] = ws.scope.tsconfigs;
      if (exported[0] !== undefined) {
        const file = preferSource(filesOfTargets(root, exported, tsconfig));
        const isBuilt = filesOfTargets(root, exported, undefined).length > 0;
        // Before a build, nothing is there yet. A name that leads to a file by its folders goes deep.
        const isElsewhere = file !== undefined && file !== inside;
        if (isBuilt || isElsewhere || inside === undefined) {
          const { entry, fill } = lookUp(entries, specifier);
          return exportedTarget(ws, file ?? exported[0], entry, fill);
        }
      }
      const fileRel = inside ?? normPosix(inner);
      return { likeliest: { fileRel, ws, isDeclared: false } };
    };

    /** Follows a name in TypeScript's order: an alias, a name of the package itself, another package. */
    const resolveName = (
      specifier: string,
      scope: ImportScope,
    ): ImportTarget | undefined => {
      const viaPackage = resolvePackage(specifier);
      const viaAlias = (fileRel: string): ImportTarget => {
        const place = enter(fileRel);
        const other = viaPackage?.likeliest;
        const isExported =
          other?.isDeclared === true && other.ws?.name === place.ws?.name;
        return {
          likeliest: { ...place, isDeclared: place.isDeclared || isExported },
        };
      };
      const alias = resolveAlias(root, specifier, scope.tsconfigs);
      if (alias !== undefined && !isBuildOutput(alias)) return viaAlias(alias);

      const own = resolveOwnName(root, specifier, scope, enter, (bare) =>
        resolveName(bare, scope),
      );
      let other = viaPackage;
      if (own.file !== undefined) other = { likeliest: enter(own.file) };
      else if (own.bare !== undefined) other = resolveName(own.bare, scope);
      // An alias into `dist` counts last, because the others can name the source.
      const found =
        other ?? (alias === undefined ? undefined : viaAlias(alias));
      return own.conditional === undefined
        ? found
        : { ...(found ?? NOWHERE), conditional: own.conditional };
    };

    const sortedZones = zones.toSorted(
      (a, b) =>
        b.prefix.length - a.prefix.length ||
        compareCodepoints(a.prefix, b.prefix),
    );

    const zoneOfFile = (rel: string): string => {
      for (const { zone, prefix } of sortedZones) {
        if (inDir(rel, prefix)) return zone;
      }
      const ws = workspaceOfFile(rel);
      if (ws !== undefined) return ws.name;
      return OTHER_ZONE;
    };

    const violations: Array<ModuleBoundaryViolation> = [];
    const seenViolationKeys = new Set<string>();
    const importsOf = new Map<string, ReadonlyArray<FollowedImport>>();

    const pushViolation = (
      rule: string,
      from: string,
      to: string,
      specifier: string,
      kind: ImportKind,
    ) => {
      const key = `[${rule}] ${from} -> ${to} (${specifier})`;
      if (seenViolationKeys.has(key)) return;
      seenViolationKeys.add(key);
      violations.push({ key, rule, from, to, specifier, kind });
    };

    for (const absPath of files) {
      const fromRel = normPosix(path.relative(root, absPath));
      const src = yield* Effect.tryPromise({
        try: (signal) => fsp.readFile(absPath, { encoding: "utf8", signal }),
        catch: (error) =>
          new ModuleBoundaryError({
            message: error instanceof Error ? error.message : String(error),
          }),
      });
      const imports = extractModuleImports(src, fromRel);
      const scope = yield* scopeOf(path.dirname(absPath));
      warnOfScope(scope);
      const canBeCompiled =
        fromRel.endsWith(".cts") ||
        (/\.(?:[jt]s|[jt]sx)$/u.test(fromRel) &&
          scope.manifest?.fields["type"] !== "module");
      const followed: Array<FollowedImport> = [];

      for (const { specifier, kind } of imports) {
        if (
          specifier.startsWith("node:") ||
          specifier.startsWith("bun:") ||
          NODE_BUILTINS.has(specifier)
        ) {
          continue;
        }

        if (kind === "unknown-form") {
          pushViolation(
            "unknown-import-form",
            fromRel,
            specifier,
            specifier,
            kind,
          );
          continue;
        }

        let target: ImportTarget | undefined;
        if (specifier.startsWith(".")) {
          const fileRel = resolveFileCandidate(
            root,
            path.resolve(absPath, "..", specifier),
          );
          target =
            fileRel === undefined
              ? undefined
              : { likeliest: { ...enter(fileRel), isDeclared: false } };
        } else {
          target = resolveName(specifier, scope);
        }
        if (target === undefined) continue;
        followed.push({ specifier, kind, target, canBeCompiled });
      }

      importsOf.set(fromRel, followed);
    }

    const entries = new Set(
      [...importsOf.values()]
        .flat()
        .flatMap(({ target }) => entriesBehind(target)),
    );
    const environments = findEnvironments(
      [...entries].flatMap((entry) => conditionChains(entry)),
    );

    for (const [fromRel, followed] of importsOf) {
      const fromWs = workspaceOfFile(fromRel);
      const fromZone = zoneOfFile(fromRel);
      for (const given of followed) {
        const { specifier, kind, target } = given;
        const places = [
          target.likeliest,
          ...(target.conditional === undefined
            ? [target.source]
            : environments.map((environment) =>
                placeUnder(given, environment),
              )),
        ].filter(Predicate.isNotUndefined);

        // One message of each rule is enough for a package or a zone, however many files its
        // entry names. The likeliest file comes first, so that a baseline keeps its keys.
        const reported = new Set<string>();
        const reportOnce = (rule: string, to: string, targetRel: string) => {
          const key = `${rule} ${to}`;
          if (reported.has(key)) return;
          reported.add(key);
          pushViolation(rule, fromRel, targetRel, specifier, kind);
        };
        for (const { fileRel: targetRel, ws: targetWs, isDeclared } of places) {
          if (targetWs !== undefined && fromWs?.name !== targetWs.name) {
            // 1. Entry-point encapsulation check
            if (enforceEncap && !isDeclared) {
              reportOnce("no-deep-internal-import", targetWs.name, targetRel);
            }

            // 2. Cross-seam / workspace DAG check
            if (
              enforceDag &&
              fromWs !== undefined &&
              !fromWs.allowedWorkspaceDeps.has(targetWs.name)
            ) {
              reportOnce("no-cross-seam-leak", targetWs.name, targetRel);
            }
          }

          // 3. Explicit zone forbidden rules (if configured)
          const toZone = zoneOfFile(targetRel);
          const explicitRule = forbiddenMap.get(`${fromZone}->${toZone}`);
          if (explicitRule !== undefined) {
            reportOnce(explicitRule, toZone, targetRel);
          }
        }
      }
    }

    violations.sort((a, b) => compareCodepoints(a.key, b.key));

    const found = findCycles(
      enforceAcyclic ? buildGraphs(importsOf, environments, runtimeOnly) : [],
    );
    const { sccs, cycles, cutGroups } = found;

    let ratchet: BaselineRatchetResult | undefined;
    if (options.baselinePath !== undefined) {
      const resolvedBaseline = path.resolve(options.baselinePath);
      const baselineRaw = readJsoncSync(resolvedBaseline);
      if (Result.isFailure(baselineRaw)) {
        return yield* new ModuleBoundaryError({
          message: `Failed to read baseline ${resolvedBaseline}: ${baselineRaw.failure}`,
        });
      }
      const baselineDecoded = decodeBaselineFile(baselineRaw.success);
      if (Result.isFailure(baselineDecoded)) {
        return yield* new ModuleBoundaryError({
          message: `Invalid baseline schema in ${resolvedBaseline}: ${baselineDecoded.failure.message}`,
        });
      }

      const baselineViolationSet = new Set<string>(
        baselineDecoded.success.violations,
      );
      const currentViolationSet = new Set<string>(violations.map((v) => v.key));

      const newViolations = violations.filter(
        (v) => !baselineViolationSet.has(v.key),
      );
      const staleViolations = [...baselineViolationSet]
        .filter((k) => !currentViolationSet.has(k))
        .sort();

      ratchet = {
        baselinePath: resolvedBaseline,
        newViolations,
        staleViolations,
        ...compareCycles(baselineDecoded.success, found),
      };
    }

    const failed =
      ratchet !== undefined
        ? ratchet.newViolations.length > 0 ||
          ratchet.newCycles.length > 0 ||
          ratchet.newImports.length > 0
        : violations.length > 0 || cycles.length > 0;

    const report: ModuleBoundaryReport = {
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
      exitCode: failed ? 1 : 0,
    };
    return report;
  },
  // oxlint-disable-next-line effecttsgo/strict-effect-provide -- callers of this library function need no layer
  Effect.provide(DoctorFileSystem.live),
);

/** Says where the list of cycles was cut, and which imports the baseline can't judge. */
function cutNotes(report: ModuleBoundaryReport): ReadonlyArray<string> {
  const notes = report.cutGroups.map(
    ({ files, imports }) =>
      `INFO the list of cycles stops at ${String(MAX_CYCLES_PER_SCC)} for a group of ${String(files.length)} files, the first of which is ${files[0] ?? ""}. A baseline compares the group's ${String(imports.length)} imports instead.`,
  );
  const unchecked = report.ratchet?.uncheckedImports.length ?? 0;
  if (unchecked > 0) {
    notes.push(
      `INFO ${String(unchecked)} import(s) may be new, because an earlier version cut the baseline's list of cycles. Read them under ratchet.uncheckedImports in the --json output, then accept them via --update-baseline.`,
    );
  }
  return notes;
}

export function formatModuleBoundaryReport(
  report: ModuleBoundaryReport,
): string {
  const lines: Array<string> = [];
  const modeLabel = report.runtimeOnly ? "runtime-only" : "all-edges";

  if (report.ratchet !== undefined) {
    const r = report.ratchet;
    if (report.exitCode === 0) {
      lines.push(
        `PASS module-boundaries (${String(report.filesScanned)} files, ${String(report.workspacesDetected)} workspaces, ${modeLabel}, 0 new violations, 0 new cycles; baseline=${r.baselinePath})`,
      );
    } else {
      for (const v of r.newViolations) {
        lines.push(
          `FAIL [${v.rule}] ${v.from} -> ${v.to} (via "${v.specifier}", ${v.kind})`,
        );
      }
      for (const c of r.newCycles) {
        lines.push(`FAIL [no-circular-dependency] ${c.key}`);
      }
      for (const key of r.newImports) {
        lines.push(
          `FAIL [no-circular-dependency] ${key} (this import is on a cycle that the baseline doesn't have)`,
        );
      }
    }
    lines.push(...cutNotes(report));
    if (
      r.staleViolations.length > 0 ||
      r.staleCycles.length > 0 ||
      r.staleImports.length > 0
    ) {
      const resolvedImports =
        r.staleImports.length > 0
          ? `, ${String(r.staleImports.length)} resolved import(s)`
          : "";
      lines.push(
        `INFO baseline can be tightened (${String(r.staleViolations.length)} resolved violation(s), ${String(r.staleCycles.length)} resolved cycle(s)${resolvedImports}) via --update-baseline.`,
      );
    }
    return lines.join("\n");
  }

  if (report.violations.length === 0 && report.cycles.length === 0) {
    lines.push(
      `PASS module-boundaries (${String(report.filesScanned)} files, ${String(report.workspacesDetected)} workspaces, ${modeLabel}, 0 violations, 0 cycles, 0 SCCs)`,
    );
    return lines.join("\n");
  }

  for (const v of report.violations) {
    lines.push(
      `FAIL [${v.rule}] ${v.from} -> ${v.to} (via "${v.specifier}", ${v.kind})`,
    );
  }
  for (const scc of report.sccs) {
    lines.push(`SCC  [cyclic-scc] ${scc.key}`);
  }
  for (const c of report.cycles) {
    lines.push(`FAIL [no-circular-dependency] ${c.key}`);
  }
  lines.push(...cutNotes(report));
  return lines.join("\n");
}

/** Writes the report's keys to `target`, and returns what it wrote. */
const writeBaseline = Effect.fnUntraced(function* (
  target: string,
  report: ModuleBoundaryReport,
) {
  const lists: ModuleBoundaryBaseline = {
    version: 1,
    violations: report.violations.map((v) => v.key),
    cycles: report.cycles.map((c) => c.key),
    sccs: report.sccs.map((s) => s.key),
  };
  // The cycles of several environments can add up to a full list that looks cut.
  const looksCut = unrecordedGroups(lists).length > 0;
  const conditional = new Set(
    report.cutGroups.flatMap((group) => group.conditionalImports),
  );
  const imports = importsOfGroups(report.cutGroups).map((key) =>
    conditional.has(key) ? `${key}${CONDITIONAL}` : key,
  );
  const snapshot: ModuleBoundaryBaseline =
    report.cutGroups.length > 0 || looksCut ? { ...lists, imports } : lists;
  const failed = (error: unknown) =>
    new ModuleBoundaryError({
      message: error instanceof Error ? error.message : String(error),
    });
  yield* Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.mkdir accepts no AbortSignal
    try: () => fsp.mkdir(path.dirname(target), { recursive: true }),
    catch: failed,
  });
  yield* Effect.tryPromise({
    try: (signal) =>
      fsp.writeFile(target, `${JSON.stringify(snapshot, null, 2)}\n`, {
        encoding: "utf8",
        signal,
      }),
    catch: failed,
  });
  return snapshot;
});

interface ModuleBoundariesCliArgs {
  readonly root: string;
  readonly configPath: string | undefined;
  readonly baselinePath: string | undefined;
  readonly writeBaselinePath: string | undefined;
  readonly updateBaselinePath: string | undefined;
  readonly runtimeOnly: boolean;
  readonly json: boolean;
  readonly help: boolean;
  readonly error: string | undefined;
}

const MODULE_BOUNDARIES_USAGE = [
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
  "  -h, --help                 Show this help message",
].join("\n");

function parseModuleBoundariesArgs(
  argv: ReadonlyArray<string>,
): ModuleBoundariesCliArgs {
  let root = ".";
  let configPath: string | undefined;
  let baselinePath: string | undefined;
  let writeBaselinePath: string | undefined;
  let updateBaselinePath: string | undefined;
  let runtimeOnly = false;
  let json = false;
  let help = false;
  let error: string | undefined;
  let seenRoot = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) break;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--strict") {
      // Accepted for parity. Every violation already fails the check.
    } else if (arg === "--runtime-only") {
      runtimeOnly = true;
    } else if (
      arg === "--config" ||
      arg === "--baseline" ||
      arg === "--write-baseline" ||
      arg === "--update-baseline"
    ) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("-")) {
        error = `${arg} requires a file path.`;
        break;
      }
      if (arg === "--config") configPath = value;
      else if (arg === "--baseline") baselinePath = value;
      else if (arg === "--write-baseline") writeBaselinePath = value;
      else updateBaselinePath = value;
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
    error,
  };
}

export const runModuleBoundariesCli = Effect.fn("runModuleBoundariesCli")(
  function* (argv: ReadonlyArray<string>) {
    const parsed = parseModuleBoundariesArgs(argv);
    if (parsed.help) {
      yield* Console.log(MODULE_BOUNDARIES_USAGE);
      return 0;
    }
    if (parsed.error !== undefined) {
      yield* Console.error(
        `Error: ${parsed.error}\n\n${MODULE_BOUNDARIES_USAGE}`,
      );
      return 2;
    }

    const resolvedRoot = path.resolve(parsed.root);
    const defaultCfgPath = path.join(resolvedRoot, "boundaries.config.json");
    const effectiveCfgPath =
      parsed.configPath !== undefined
        ? path.resolve(parsed.configPath)
        : isFileSync(defaultCfgPath)
          ? defaultCfgPath
          : undefined;

    let config: ModuleBoundaryConfig = {};
    if (effectiveCfgPath !== undefined) {
      const rawCfg = readJsoncSync(effectiveCfgPath);
      if (Result.isFailure(rawCfg)) {
        yield* Console.error(
          `Error: Failed to read ${effectiveCfgPath}: ${rawCfg.failure}`,
        );
        return 2;
      }
      const decoded = decodeBoundaryConfig(rawCfg.success);
      if (Result.isFailure(decoded)) {
        yield* Console.error(
          `Error: Invalid ${effectiveCfgPath}: ${decoded.failure.message}`,
        );
        return 2;
      }
      config = decoded.success;
    }

    const effectiveBaseline =
      parsed.baselinePath ??
      (parsed.updateBaselinePath !== undefined &&
      isFileSync(path.resolve(parsed.updateBaselinePath))
        ? parsed.updateBaselinePath
        : undefined);

    const report = yield* checkModuleBoundaries(resolvedRoot, {
      config,
      runtimeOnly: parsed.runtimeOnly ? true : undefined,
      baselinePath: effectiveBaseline,
    });
    for (const warning of report.warnings) {
      yield* Console.error(`WARN ${warning}`);
    }

    if (parsed.writeBaselinePath !== undefined) {
      const target = path.resolve(parsed.writeBaselinePath);
      const snapshot = yield* writeBaseline(target, report);
      if (parsed.json) {
        yield* Console.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console.log(
          [
            `Wrote module-boundaries baseline to ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
            ...cutNotes(report),
          ].join("\n"),
        );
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
      const snapshot = yield* writeBaseline(target, report);
      if (parsed.json) {
        yield* Console.log(JSON.stringify(report, null, 2));
      } else {
        yield* Console.log(
          [
            `Updated module-boundaries baseline at ${target} (${String(snapshot.violations.length)} violation(s), ${String(snapshot.cycles.length)} cycle(s)).`,
            ...cutNotes(report),
          ].join("\n"),
        );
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
  },
);
