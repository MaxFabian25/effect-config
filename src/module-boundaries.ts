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
import { extractModuleImports, isRuntimeKind } from "./import-reader.ts";
import type { ImportKind } from "./import-reader.ts";
import { parseJsonc } from "./jsonc.ts";
import {
  allTargets,
  exportEntries,
  isRecord,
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
   * Each import inside a group whose list of cycles was cut. Without a cut group the field is left
   * out, because earlier versions refuse a baseline with a field that they don't know.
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
  readonly exportSubpaths: ReadonlyMap<string, string>;
  /** Each name with a `*` that the package exports, and each name that leads nowhere, such as to `null`. */
  readonly wildcardExports: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly allowedWorkspaceDeps: ReadonlySet<string>;
  /** The source of a `main` that names only an output folder, such as `dist`. */
  readonly mainSource: string | undefined;
  /** The nearest `tsconfig.json`, which says what the package is built from. */
  readonly tsconfig: TsconfigPaths | undefined;
  /** What can't be read in the config files that decide where its names lead. */
  readonly warnings: ReadonlyArray<string>;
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

/** A zone of the config by one of its paths, from the root. */
interface ZonePath {
  readonly zone: string;
  readonly prefix: string;
}

/** The deepest zone first. */
function byDepth(a: ZonePath, b: ZonePath): number {
  return (
    b.prefix.length - a.prefix.length || compareCodepoints(a.prefix, b.prefix)
  );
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
   * What can't be read in the config files of this folder and of those above it. The user hears
   * of it once a checked file lies here or imports something from here.
   */
  readonly warnings: ReadonlyArray<string>;
}

interface ImportTarget {
  readonly fileRel: string;
  /** The source that `fileRel` is built from, where that is only an output folder. */
  readonly source?: string | undefined;
  readonly ws: WorkspacePackage | undefined;
  /** Whether the import enters `ws` where that package lets others in. */
  readonly isDeclared: boolean;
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
 * Whether the disk has a file by this path, a link that leads nowhere, or a shut folder that may
 * hold one. The path itself is looked up, because a disk that ignores letter case can list the
 * file under another name.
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

/** The real path of `absPath` in the letter case of the disk, or undefined where nothing is there. */
const realPathOf = (absPath: string): Effect.Effect<string | undefined> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- fs.realpath accepts no AbortSignal
    try: () => fsp.realpath(absPath),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Gives a path below `root` the names that the disk lists for it. They differ from the given ones
 * only on a disk that finds a name in another letter case or Unicode form, because any other disk
 * lists each name that it finds. A link stays a link, and what isn't there stays as given.
 */
function diskSpelling(root: string) {
  const fold = (name: string) => name.normalize("NFC").toLowerCase();
  const listings = new Map<
    string,
    {
      readonly names: ReadonlySet<string>;
      readonly byFold: Map<string, string>;
    }
  >();
  const listingOf = Effect.fnUntraced(function* (dir: string) {
    const known = listings.get(dir);
    if (known !== undefined) return known;
    const fsSvc = yield* DoctorFileSystem;
    const names = yield* fsSvc
      .listDir(dir)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const listing = {
      names: new Set(names),
      byFold: new Map(names.map((name) => [fold(name), name])),
    };
    listings.set(dir, listing);
    return listing;
  });
  return Effect.fnUntraced(function* (rel: string) {
    const fsSvc = yield* DoctorFileSystem;
    const names: Array<string> = [];
    for (const name of rel.split("/")) {
      const dir = path.join(root, ...names);
      const listing = yield* listingOf(dir);
      const other = listing.names.has(name)
        ? undefined
        : listing.byFold.get(fold(name));
      // Without this, an unbuilt `Src` would count as `src` on a disk that tells them apart.
      const isSame =
        other !== undefined && (yield* fsSvc.exists(path.join(dir, name)));
      names.push(isSame ? other : name);
    }
    return names.join("/");
  });
}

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

/** The fields of the `package.json` in `dir`, and a warning where there is one that can't be read. */
const readManifest = Effect.fnUntraced(function* (root: string, dir: string) {
  const file = path.join(dir, "package.json");
  const parsed = readJsoncSync(file);
  if (Result.isSuccess(parsed) && isRecord(parsed.success)) {
    return { fields: parsed.success, warning: undefined };
  }
  if (!(yield* isNamed(file))) {
    return { fields: undefined, warning: undefined };
  }
  const reason = Result.isFailure(parsed)
    ? parsed.failure
    : "it holds no object";
  return {
    fields: undefined,
    warning: `${normPosix(path.relative(root, file))} can't be read (${reason}). Any package, name or workspace that it declares went unchecked.`,
  };
});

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
    ...found.filter(
      (rel) => rel !== undefined && /(?<!\.d)\.(?:[cm]?ts|tsx)$/u.test(rel),
    ),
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
  excludeDirs: ReadonlySet<string>,
  warn: (warning: string) => void,
) {
  const warnUnlessExcluded = (dirRel: string, warning: string) => {
    if (!dirRel.split("/").some((name) => excludeDirs.has(name))) warn(warning);
  };
  const manifestOf = Effect.fnUntraced(function* (dirRel: string) {
    const { fields, warning } = yield* readManifest(
      root,
      path.join(root, dirRel),
    );
    if (warning !== undefined) warnUnlessExcluded(dirRel, warning);
    return fields;
  });
  const patterns = [
    ...readWorkspacePatterns(yield* manifestOf("")),
    ...pnpmPatterns,
  ];
  if (patterns.length === 0) return [];

  const passedOver = new Set<string>();
  const folders = yield* findWorkspaceFolders(root, patterns, (folder) => {
    passedOver.add(folder);
  });
  const onlyOwn = (found: ReadonlyArray<string>) =>
    Effect.filter(
      found.filter(
        (dirRel) => !isBuildOutput(dirRel) && !dirRel.startsWith("../"),
      ),
      (dirRel) => Effect.map(isLinked(root, dirRel), (linked) => !linked),
    );
  const dirs = yield* onlyOwn(folders);
  for (const dirRel of yield* onlyOwn([...passedOver])) {
    if (yield* isShutFolder(path.join(root, dirRel))) {
      warnUnlessExcluded(dirRel, shutFolder(dirRel));
    } else {
      // The `package.json` can still be a link that leads nowhere.
      yield* manifestOf(dirRel);
    }
  }

  const rawPackages: Array<{
    readonly dirRel: string;
    readonly name: string;
    readonly pkg: Record<string, unknown>;
  }> = [];
  for (const dirRel of dirs) {
    const pkg = yield* manifestOf(dirRel);
    const name = pkg?.["name"];
    if (pkg === undefined || !Predicate.isString(name) || name.length === 0) {
      continue;
    }
    rawPackages.push({ dirRel, name, pkg });
  }

  const wsNames = new Set(rawPackages.map(({ name }) => name));

  const workspaces: Array<WorkspacePackage> = [];
  for (const { dirRel, name, pkg } of rawPackages) {
    const { tsconfigs, warnings } = yield* scopeOf(path.join(root, dirRel));
    const [tsconfig] = tsconfigs;
    const entryFilesRel = new Set<string>();
    let mainSource: string | undefined;
    const exportSubpaths = new Map<string, string>();
    const wildcardExports = new Map<string, ReadonlyArray<string>>();

    const addExportMapping = (
      subpath: string,
      relTargets: ReadonlyArray<string>,
    ) => {
      const fullSpec =
        subpath === "." ? name : `${name}/${subpath.replace(/^\.\//u, "")}`;
      const targets = relTargets.map((target) =>
        normPosix(path.posix.join(dirRel, target)),
      );
      const [first] = targets;
      if (fullSpec.includes("*") || first === undefined) {
        wildcardExports.set(fullSpec, targets);
        return;
      }
      const files = filesOfTargets(root, targets, tsconfig);
      for (const file of files) entryFilesRel.add(file);
      exportSubpaths.set(fullSpec, preferSource(files) ?? first);
    };

    // An alias to the folder can lead to another entry than `exports` or `main`, such as `types`.
    const entry = resolveFolder(root, path.join(root, dirRel));
    if (entry !== undefined) entryFilesRel.add(entry);

    const rawExports = pkg["exports"];
    if (Predicate.isString(rawExports) || isRecord(rawExports)) {
      const entries = Object.entries(exportEntries(rawExports));
      for (const [sub, target] of entries) {
        if (sub.startsWith(".")) addExportMapping(sub, allTargets(target));
      }
    } else {
      const { main } = pkg;
      if (Predicate.isString(main)) {
        addExportMapping(".", [main]);
        mainSource = sourceOfFolder(
          root,
          path.join(root, dirRel, main),
          tsconfig,
        );
      } else if (entry !== undefined) {
        addExportMapping(".", [path.posix.relative(dirRel, entry)]);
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
      mainSource,
      tsconfig,
      warnings,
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
 * `imports` or its own name through `exports`. `bare` is the package that a `#name` stands for.
 */
function resolveOwnName(
  root: string,
  specifier: string,
  { manifest, tsconfigs }: ImportScope,
): { readonly file?: string; readonly bare?: string } {
  if (manifest === undefined) return {};
  const { dir, fields } = manifest;
  const name = fields["name"];
  let targets: ReadonlyArray<string> = [];
  if (specifier.startsWith("#")) {
    const { imports } = fields;
    if (isRecord(imports)) targets = targetsOf(imports, specifier);
  } else if (
    Predicate.isString(name) &&
    `${specifier}/`.startsWith(`${name}/`)
  ) {
    targets = targetsOf(
      exportEntries(fields["exports"]),
      `.${specifier.slice(name.length)}`,
    );
  }
  const file = preferSource(
    filesOfTargets(
      root,
      targets
        .filter((target) => target.startsWith("./"))
        .map((target) => path.join(dir, target))
        .filter((abs) => inDir(normPosix(abs), normPosix(dir))),
      tsconfigs[0],
    ),
  );
  if (file !== undefined) return { file };
  const bare = targets.find((target) => !/^[.#/]/u.test(target));
  return specifier.startsWith("#") && bare !== undefined ? { bare } : {};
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
function sourceOfFolder(
  root: string,
  abs: string,
  tsconfig: TsconfigPaths | undefined,
): string | undefined {
  // A path without an ending can also name a file, and that one comes first.
  const file = resolveFile(root, abs) ?? sourceOfOutput(root, abs, tsconfig);
  if (file !== undefined) return undefined;
  for (const outDir of tsconfig?.outDirs ?? []) {
    if (!inDir(normPosix(abs), normPosix(outDir))) continue;
    for (const rootDir of tsconfig?.rootDirs ?? []) {
      const source = path.join(rootDir, path.relative(outDir, abs));
      const found = resolveFolderIndex(root, source);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

function shutFolder(dirRel: string): string {
  return `${dirRel || "."} can't be read, so what lies there went unchecked.`;
}

function walkSources(
  dir: string,
  excludeDirs: ReadonlySet<string>,
  includeTests: boolean,
  onShut: (dir: string) => void,
): Array<string> {
  const out: Array<string> = [];
  let entries: Array<fs.Dirent>;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!isMissing(error)) onShut(dir);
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
      out.push(...walkSources(full, excludeDirs, includeTests, onShut));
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

/**
 * Compares the cycles with those of the baseline. Which cycles a cut list holds changes with every
 * import, so a cut group is compared by its imports. That misses nothing, because each import
 * inside a cyclic group lies on a cycle: a new cycle needs an import that lay on none before.
 */
function compareCycles(
  baseline: ModuleBoundaryBaseline,
  cycles: ReadonlyArray<ModuleCycle>,
  cutGroups: ReadonlyArray<CutCycleGroup>,
  currentImports: ReadonlySet<string>,
) {
  const listed = new Set(baseline.cycles);
  const recorded = new Set(baseline.imports);
  const known = new Set([
    ...recorded,
    ...baseline.cycles.flatMap(importsAlong),
  ]);

  // Before `imports` existed, a baseline kept only the files of a cut group.
  const cycleStarts = baseline.cycles.map((key) => key.split(" -> ")[0] ?? "");
  const unrecordedGroups =
    baseline.imports === undefined
      ? (baseline.sccs ?? [])
          .map((key) => new Set(key.split(" | ")))
          .filter((files) => isCut(files, cycleStarts))
      : [];
  const mayBeOld = (key: string) => {
    const [from = "", to = ""] = key.split(" -> ");
    return unrecordedGroups.some((files) => files.has(from) && files.has(to));
  };

  const cutFiles = new Set(cutGroups.flatMap((group) => group.files));
  return {
    newCycles: cycles.filter(
      (c) =>
        !cutFiles.has(c.nodes[0] ?? "") &&
        !listed.has(c.key) &&
        !importsAlong(c.key).every((key) => recorded.has(key) || mayBeOld(key)),
    ),
    staleCycles: [...listed]
      .filter((cycle) =>
        importsAlong(cycle).some((key) => !currentImports.has(key)),
      )
      .sort(),
    newImports: cutGroups
      .flatMap((group) => group.imports)
      .filter((key) => !known.has(key) && !mayBeOld(key)),
    staleImports: [...recorded]
      .filter((key) => !currentImports.has(key))
      .sort(),
    uncheckedImports: [...currentImports].filter(
      (key) => !known.has(key) && mayBeOld(key),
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
    const warn = (warning: string) => {
      warnings.add(warning);
    };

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
        const { fields, warning } = yield* readManifest(root, dir);
        if (warning !== undefined) found.push(warning);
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
    const excludeDirs = new Set<string>([
      ...DEFAULT_EXCLUDED_DIRS,
      ...(config.excludeDirs ?? []),
    ]);
    const workspaces = yield* discoverWorkspaces(
      root,
      pnpmPatterns,
      scopeOf,
      excludeDirs,
      warn,
    );
    // For pnpm, the root is always a package too, and its code mostly lies in these folders.
    const ownRoots = pnpmPatterns.length > 0 ? ["src", "lib"] : [];
    const exportSpecToRel = new Map<string, ImportTarget>();
    for (const ws of workspaces) {
      for (const [spec, fileRel] of ws.exportSubpaths) {
        exportSpecToRel.set(spec, {
          ws,
          fileRel,
          source: ws.mainSource,
          isDeclared: true,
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
    const onDisk = diskSpelling(root);
    const isOutside = (rel: string) => path.isAbsolute(rel) || inDir(rel, "..");
    // Each zone by the path that the config has, and by the one that the disk has for it.
    const writtenZones: Array<ZonePath> = [];
    const diskZones: Array<ZonePath> = [];
    const unknownZones: Array<string> = [];
    for (const [zone, given] of Object.entries(config.zones ?? {})) {
      const absZone = path.resolve(root, given.replaceAll("\\", "/"));
      const zoneRel = normPosix(path.relative(root, absZone));
      const real = yield* realPathOf(absZone);
      const realRel = real && normPosix(path.relative(root, real));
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
        message: `"zones" names what is missing or outside ${root}: ${quoted(unknownZones)}`,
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
      const found = walkSources(absRoot, excludeDirs, includeTests, (dir) => {
        warn(shutFolder(normPosix(path.relative(root, dir))));
      });
      for (const file of found) fileSet.add(file);
    }
    const files = [...fileSet].sort();
    if (files.length === 0) {
      warn(
        `no source file found in ${scanRoots.join(", ") || "scanRoots"}, so nothing was checked.`,
      );
    }

    const workspaceOfFile = (rel: string): WorkspacePackage | undefined =>
      workspaces.find((w) => inDir(rel, w.dirRel));

    /** Where a file that an alias or the like names belongs, and whether others may enter there. */
    const enter = (fileRel: string): ImportTarget => {
      const ws = workspaceOfFile(fileRel);
      const isDeclared = ws === undefined || ws.entryFilesRel.has(fileRel);
      return { fileRel, ws, isDeclared };
    };

    const resolvePackage = (specifier: string): ImportTarget | undefined => {
      const declared = exportSpecToRel.get(specifier);
      if (declared !== undefined) return declared;
      const ws = workspaces.find((w) => specifier.startsWith(`${w.name}/`));
      if (ws === undefined) return undefined;
      const inner = path.posix.join(
        ws.dirRel,
        specifier.slice(ws.name.length + 1),
      );
      const inside = resolveFileCandidate(root, path.join(root, inner));
      const exported = targetsOf(
        Object.fromEntries(ws.wildcardExports),
        specifier,
      );
      if (exported[0] !== undefined) {
        const file = preferSource(filesOfTargets(root, exported, ws.tsconfig));
        const isBuilt = filesOfTargets(root, exported, undefined).length > 0;
        // Before a build, nothing is there yet. A name that leads to a file by its folders goes deep.
        const isElsewhere = file !== undefined && file !== inside;
        if (isBuilt || isElsewhere || inside === undefined) {
          return { fileRel: file ?? exported[0], ws, isDeclared: true };
        }
      }
      return { fileRel: inside ?? normPosix(inner), ws, isDeclared: false };
    };

    /** Follows a name in TypeScript's order: an alias, a name of the package itself, another package. */
    const resolveName = (
      specifier: string,
      scope: ImportScope,
    ): ImportTarget | undefined => {
      const viaPackage = resolvePackage(specifier);
      const viaAlias = (fileRel: string): ImportTarget => {
        const target = enter(fileRel);
        const isExported =
          viaPackage?.isDeclared === true &&
          viaPackage.ws?.name === target.ws?.name;
        return { ...target, isDeclared: target.isDeclared || isExported };
      };
      const alias = resolveAlias(root, specifier, scope.tsconfigs);
      if (alias !== undefined && !isBuildOutput(alias)) return viaAlias(alias);

      const own = resolveOwnName(root, specifier, scope);
      const other =
        own.file === undefined
          ? own.bare === undefined
            ? viaPackage
            : resolveName(own.bare, scope)
          : enter(own.file);
      // An alias into `dist` counts last, because the others can name the source.
      const found =
        other ?? (alias === undefined ? undefined : viaAlias(alias));
      if (found === undefined) {
        // Perhaps the name leads nowhere because a config of its package can't be read.
        workspaces
          .find((w) => `${specifier}/`.startsWith(`${w.name}/`))
          ?.warnings.forEach(warn);
      }
      return found;
    };

    const zoneIn = (zones: ReadonlyArray<ZonePath>, rel: string): string =>
      zones.find(({ prefix }) => inDir(rel, prefix))?.zone ??
      workspaceOfFile(rel)?.name ??
      OTHER_ZONE;
    /**
     * The zone of a file by the path as it is written, and by the one on the disk. They differ
     * only where the disk finds a name in other letter case than it lists.
     */
    const zonesOfFile = Effect.fnUntraced(function* (rel: string) {
      if (forbiddenMap.size === 0) return [];
      const written = zoneIn(writtenZones, rel);
      const listed = zoneIn(diskZones, yield* onDisk(rel));
      return written === listed ? [written] : [written, listed];
    });

    const violations: Array<ModuleBoundaryViolation> = [];
    const seenViolationKeys = new Set<string>();
    const cycleAdjacency = new Map<string, Array<string>>();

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
      const fromWs = workspaceOfFile(fromRel);
      const fromZones = yield* zonesOfFile(fromRel);
      const src = yield* Effect.tryPromise({
        try: (signal) => fsp.readFile(absPath, { encoding: "utf8", signal }),
        catch: (error) =>
          new ModuleBoundaryError({
            message: error instanceof Error ? error.message : String(error),
          }),
      });
      const imports = extractModuleImports(src, fromRel);
      const scope = yield* scopeOf(path.dirname(absPath));
      scope.warnings.forEach(warn);
      const cycleNeighbors = new Set<string>();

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
              : { ...enter(fileRel), isDeclared: false };
        } else {
          target = resolveName(specifier, scope);
        }
        if (target === undefined) continue;
        const { fileRel: targetRel, ws: targetWs, source } = target;
        targetWs?.warnings.forEach(warn);

        if (!runtimeOnly || isRuntimeKind(kind)) {
          cycleNeighbors.add(targetRel);
          if (source !== undefined) cycleNeighbors.add(source);
        }

        // 1. Entry-point encapsulation check
        if (
          enforceEncap &&
          targetWs !== undefined &&
          fromWs?.name !== targetWs.name &&
          !target.isDeclared
        ) {
          pushViolation(
            "no-deep-internal-import",
            fromRel,
            targetRel,
            specifier,
            kind,
          );
        }

        // 2. Cross-seam / workspace DAG check
        if (
          enforceDag &&
          fromWs !== undefined &&
          targetWs !== undefined &&
          fromWs.name !== targetWs.name &&
          !fromWs.allowedWorkspaceDeps.has(targetWs.name)
        ) {
          pushViolation(
            "no-cross-seam-leak",
            fromRel,
            targetRel,
            specifier,
            kind,
          );
        }

        // 3. Explicit zone forbidden rules (if configured)
        const reported = new Set<string>();
        for (const toRel of source === undefined
          ? [targetRel]
          : [targetRel, source]) {
          const toZones = yield* zonesOfFile(toRel);
          for (const rule of fromZones.flatMap((from) =>
            toZones.map((to) => forbiddenMap.get(`${from}->${to}`)),
          )) {
            // The source gives no second message for a rule that the folder already broke.
            if (rule === undefined || reported.has(rule)) continue;
            reported.add(rule);
            pushViolation(rule, fromRel, toRel, specifier, kind);
          }
        }
      }

      cycleAdjacency.set(fromRel, [...cycleNeighbors].sort());
    }

    violations.sort((a, b) => compareCodepoints(a.key, b.key));

    const sccs = enforceAcyclic ? findCyclicSccs(cycleAdjacency) : [];
    const cycles = enforceAcyclic
      ? findElementaryCycles(cycleAdjacency, sccs)
      : [];
    const cycleStarts = cycles.map((c) => c.nodes[0] ?? "");
    const cutGroups = sccs
      .filter((scc) => isCut(new Set(scc.nodes), cycleStarts))
      .map((scc) => ({
        files: scc.nodes,
        imports: importsWithin(scc, cycleAdjacency),
      }));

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
        ...compareCycles(
          baselineDecoded.success,
          cycles,
          cutGroups,
          new Set(sccs.flatMap((scc) => importsWithin(scc, cycleAdjacency))),
        ),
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
  const snapshot: ModuleBoundaryBaseline = {
    version: 1,
    violations: report.violations.map((v) => v.key),
    cycles: report.cycles.map((c) => c.key),
    sccs: report.sccs.map((s) => s.key),
    ...(report.cutGroups.length > 0 && {
      imports: report.cutGroups.flatMap((group) => group.imports),
    }),
  };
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
