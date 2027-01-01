import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Effect, Predicate, Result } from "effect";
import { DoctorFileSystem, DoctorFsError } from "./fs.ts";
import { parseJsonc } from "./jsonc.ts";
import { exportEntries, isRecord, targetsOf } from "./package-names.ts";

export function getStringArray(value: unknown): ReadonlyArray<string> {
  return Array.isArray(value) ? value.filter(Predicate.isString) : [];
}

export const readJsoncFile = Effect.fn("readJsoncFile")(function* (
  filePath: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const text = yield* fsSvc.readText(filePath);
  const parsed = parseJsonc(text);
  if (Result.isFailure(parsed)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: `Invalid JSON/JSONC: ${parsed.failure}`,
    });
  }
  return parsed.success;
});

/** Where a link leads, or `filePath` itself where the disk has no such file. */
const followLink = (filePath: string): Effect.Effect<string> =>
  Effect.tryPromise({
    // oxlint-disable-next-line anti-slop/require-try-promise-abort-signal -- node:fs/promises fs.realpath has no AbortSignal parameter
    try: () => fsp.realpath(filePath),
    catch: () => undefined,
  }).pipe(Effect.orElseSucceed(() => filePath));

/**
 * Where a config from `dir/node_modules` really lies, which a config in `fromDir` extends.
 * A worktree can use the `node_modules` of another checkout through a link, or because it
 * lies inside that checkout. The checkout's own packages then come from there, and the
 * worktree's copy counts.
 */
const followInstalled = Effect.fnUntraced(function* (
  fromDir: string,
  dir: string,
  config: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const real = yield* followLink(config);
  let checkout = fromDir;
  while (
    checkout !== dir &&
    !(yield* fsSvc.exists(path.join(checkout, ".git")))
  ) {
    checkout = path.dirname(checkout);
  }
  let here = yield* followLink(checkout);
  let there = path.dirname(yield* followLink(path.join(dir, "node_modules")));
  while (here !== there && path.basename(here) === path.basename(there)) {
    here = path.dirname(here);
    there = path.dirname(there);
  }
  if (here === there || !real.startsWith(there + path.sep)) return real;
  const own = path.join(here, path.relative(there, real));
  return (yield* fsSvc.exists(own)) ? own : real;
});

const resolveTsconfigExtendsPath = Effect.fn("resolveTsconfigExtendsPath")(
  function* (fromDir: string, specifier: string) {
    const fsSvc = yield* DoctorFileSystem;

    const tryCandidates = Effect.fn("tryCandidates")(function* (
      basePath: string,
    ) {
      // The plain path comes last, because it can be a folder, such as `node_modules/@tsconfig/bun`.
      const candidates = basePath.endsWith(".json")
        ? [basePath]
        : [`${basePath}.json`, path.join(basePath, "tsconfig.json"), basePath];
      for (const candidate of candidates) {
        if (yield* fsSvc.exists(candidate)) {
          return candidate;
        }
      }
      return undefined;
    });

    const firstConfig = Effect.fnUntraced(function* (
      paths: ReadonlyArray<string>,
    ) {
      for (const candidate of paths) {
        const config = yield* tryCandidates(candidate);
        if (config !== undefined) return config;
      }
      return undefined;
    });

    if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
      return yield* tryCandidates(path.resolve(fromDir, specifier));
    }

    // Package specifier (e.g. "effect-config/tsconfig/ui.json", "astro/tsconfigs/strict").
    // An install links a package of the workspace, and its folders start from where it really lies.
    const parts = specifier.split("/");
    const nameLength = specifier.startsWith("@") ? 2 : 1;
    const inner = parts.slice(nameLength).join("/");
    let searchDir = fromDir;
    for (;;) {
      const pkgDir = path.join(
        searchDir,
        "node_modules",
        ...parts.slice(0, nameLength),
      );
      const pkgRaw = yield* readJsoncFile(
        path.join(pkgDir, "package.json"),
      ).pipe(Effect.orElseSucceed(() => undefined));
      const fields = isRecord(pkgRaw) ? pkgRaw : {};
      const exported = targetsOf(
        exportEntries(fields["exports"]),
        inner === "" ? "." : `./${inner}`,
        // The entry of the package itself mostly names a script.
      ).filter((target) => /^\.\/.*(?<!\.[cm]?[jt]sx?)$/u.test(target));
      const byFolder =
        inner === ""
          ? getStringArray([fields["tsconfig"], "tsconfig.json"])
          : [inner];
      const found = yield* firstConfig(
        [...exported, ...byFolder].map((target) => path.join(pkgDir, target)),
      );
      if (found !== undefined) {
        return yield* followInstalled(fromDir, searchDir, found);
      }

      const parent = path.dirname(searchDir);
      if (parent === searchDir) return undefined;
      searchDir = parent;
    }
  },
);

interface ResolvedTsconfig {
  readonly compilerOptions: Record<string, unknown>;
  /** The folder of the file that sets `paths`, because its targets start there. */
  readonly pathsDir: string | undefined;
  readonly unresolvedExtends: ReadonlyArray<string>;
  /** Each path under `references` in the file itself. What it extends passes none on. */
  readonly references: ReadonlyArray<string>;
}

const CONFIG_DIR = "${configDir}";

/** A folder in `compilerOptions` starts from the file that sets it, not from the one that inherits it. */
function withAbsoluteFolders(
  options: Record<string, unknown>,
  dir: string,
): Record<string, unknown> {
  const result = { ...options };
  for (const key of ["baseUrl", "outDir", "declarationDir", "rootDir"]) {
    const folder = result[key];
    if (Predicate.isString(folder) && !folder.startsWith(CONFIG_DIR)) {
      result[key] = path.resolve(dir, folder);
    }
  }
  return result;
}

export const resolveTsconfig = (
  tsconfigPath: string,
  visited: ReadonlySet<string> = new Set(),
): Effect.Effect<ResolvedTsconfig, DoctorFsError, DoctorFileSystem> =>
  Effect.gen(function* () {
    const normalizedPath = path.resolve(tsconfigPath);
    if (visited.has(normalizedPath)) {
      return {
        compilerOptions: {},
        pathsDir: undefined,
        unresolvedExtends: [],
        references: [],
      };
    }
    const nextVisited = new Set(visited);
    nextVisited.add(normalizedPath);

    const raw = yield* readJsoncFile(normalizedPath);
    if (!isRecord(raw)) {
      return yield* new DoctorFsError({
        path: normalizedPath,
        message: "tsconfig.json root must be a JSON object",
      });
    }

    const dir = path.dirname(normalizedPath);
    const mergedOptions: Record<string, unknown> = {};
    let pathsDir: string | undefined;
    const unresolvedExtends: Array<string> = [];
    const extList: ReadonlyArray<string> = Predicate.isString(raw["extends"])
      ? [raw["extends"]]
      : getStringArray(raw["extends"]);

    for (const ext of extList) {
      const resolvedExt = yield* resolveTsconfigExtendsPath(dir, ext);
      if (resolvedExt === undefined) {
        unresolvedExtends.push(ext);
        continue;
      }
      const parentConfig = yield* resolveTsconfig(
        resolvedExt,
        nextVisited,
      ).pipe(
        Effect.orElseSucceed((): ResolvedTsconfig => ({
          compilerOptions: {},
          pathsDir: undefined,
          unresolvedExtends: [ext],
          references: [],
        })),
      );
      Object.assign(mergedOptions, parentConfig.compilerOptions);
      pathsDir = parentConfig.pathsDir ?? pathsDir;
      for (const missing of parentConfig.unresolvedExtends) {
        unresolvedExtends.push(missing);
      }
    }

    if (isRecord(raw["compilerOptions"])) {
      Object.assign(
        mergedOptions,
        withAbsoluteFolders(raw["compilerOptions"], dir),
      );
      if (raw["compilerOptions"]["paths"] !== undefined) pathsDir = dir;
    }

    const references = Array.isArray(raw["references"])
      ? raw["references"]
      : [];
    return {
      compilerOptions: mergedOptions,
      pathsDir,
      unresolvedExtends,
      references: getStringArray(
        references.map((entry: unknown) =>
          isRecord(entry) ? entry["path"] : undefined,
        ),
      ),
    };
  });

/** What a `tsconfig.json`, with everything it extends, says about where an import leads. */
export interface TsconfigPaths {
  /** Each alias from `paths` with its targets as absolute paths. */
  readonly aliases: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly outDirs: ReadonlyArray<string>;
  /** The folders that a file in `outDirs` can have been built from. */
  readonly rootDirs: ReadonlyArray<string>;
  /** Each name under `extends`, also of an inherited config, whose file is missing or unreadable. */
  readonly unresolvedExtends: ReadonlyArray<string>;
  /** Each config file under `references` that sets an output folder missing from `outDirs`. */
  readonly referencedOutputs: ReadonlyArray<string>;
}

/**
 * The configs under `references` that set an output folder of their own, which isn't in
 * `outDirs`. A `tsconfig.json` beside a `package.json` is left out, because that package's
 * entries are looked up with it.
 */
const findReferencedOutputs = Effect.fnUntraced(function* (
  configDir: string,
  references: ReadonlyArray<string>,
  outDirs: ReadonlyArray<string>,
) {
  const fsSvc = yield* DoctorFileSystem;
  const found: Array<string> = [];
  for (const given of references) {
    const named = path.resolve(configDir, given);
    const file = given.endsWith(".json")
      ? named
      : path.join(named, "tsconfig.json");
    if (
      path.basename(file) === "tsconfig.json" &&
      (yield* fsSvc.exists(path.join(path.dirname(file), "package.json")))
    ) {
      continue;
    }
    const options = yield* resolveTsconfig(file).pipe(
      Effect.map(({ compilerOptions }) => compilerOptions),
      Effect.orElseSucceed((): Record<string, unknown> => ({})),
    );
    // Nothing is built there, whatever folder it inherits.
    if (options["noEmit"] === true) continue;
    const isNew = [options["outDir"], options["declarationDir"]]
      .filter(Predicate.isString)
      .map((folder) =>
        path.resolve(folder.replace(CONFIG_DIR, () => path.dirname(file))),
      )
      .some((folder) => !outDirs.includes(folder));
    if (isNew) found.push(given);
  }
  return found;
});

export const resolveTsconfigPaths = Effect.fn("resolveTsconfigPaths")(
  function* (tsconfigPath: string) {
    const configDir = path.dirname(path.resolve(tsconfigPath));
    const { compilerOptions, pathsDir, unresolvedExtends, references } =
      yield* resolveTsconfig(tsconfigPath);
    const absolute = (folder: string, from: string) =>
      path.resolve(
        from,
        folder.replace(CONFIG_DIR, () => configDir),
      );
    const folder = (key: string): string | undefined => {
      const value = compilerOptions[key];
      return Predicate.isString(value) ? absolute(value, configDir) : undefined;
    };

    const aliases = new Map<string, ReadonlyArray<string>>();
    const base = folder("baseUrl") ?? pathsDir ?? configDir;
    const paths = compilerOptions["paths"];
    for (const [alias, targets] of Object.entries(
      isRecord(paths) ? paths : {},
    )) {
      aliases.set(
        alias,
        getStringArray(targets).map((target) => absolute(target, base)),
      );
    }

    const rootDir = folder("rootDir");
    const outDirs = [folder("outDir"), folder("declarationDir")].filter(
      Predicate.isNotUndefined,
    );
    const result: TsconfigPaths = {
      aliases,
      outDirs,
      // Without `rootDir`, older versions of TypeScript take the folder that holds all sources.
      rootDirs:
        rootDir === undefined
          ? [configDir, path.join(configDir, "src")]
          : [rootDir],
      unresolvedExtends,
      referencedOutputs: yield* findReferencedOutputs(
        configDir,
        references,
        outDirs,
      ),
    };
    return result;
  },
);
