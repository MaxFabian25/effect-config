import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { Effect, Predicate, Result } from "effect";
import { DoctorFileSystem, DoctorFsError } from "./fs.ts";
import { parseJsonc } from "./jsonc.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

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

    if (specifier.startsWith(".") || path.isAbsolute(specifier)) {
      return yield* tryCandidates(path.resolve(fromDir, specifier));
    }

    // Package specifier (e.g. "effect-config/tsconfig/ui.json", "astro/tsconfigs/strict").
    // An install links a package of the workspace, and its folders start from where it really lies.
    let searchDir = fromDir;
    for (let depth = 0; depth < 8; depth += 1) {
      const direct = path.join(searchDir, "node_modules", specifier);
      const resolvedDirect = yield* tryCandidates(direct);
      if (resolvedDirect !== undefined) {
        return yield* followLink(resolvedDirect);
      }

      // Check package.json exports map for package specifier
      const parts = specifier.split("/");
      const pkgName =
        specifier.startsWith("@") && parts.length >= 2
          ? `${parts[0] ?? ""}/${parts[1] ?? ""}`
          : (parts[0] ?? "");
      const subpath = specifier.startsWith("@")
        ? `./${parts.slice(2).join("/")}`
        : `./${parts.slice(1).join("/")}`;
      const pkgJsonPath = path.join(
        searchDir,
        "node_modules",
        pkgName,
        "package.json",
      );
      if (pkgName.length > 0 && (yield* fsSvc.exists(pkgJsonPath))) {
        const pkgRaw = yield* readJsoncFile(pkgJsonPath).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        if (isRecord(pkgRaw) && isRecord(pkgRaw["exports"])) {
          const mapped = pkgRaw["exports"][subpath];
          if (Predicate.isString(mapped)) {
            const resolvedExport = yield* tryCandidates(
              path.resolve(path.dirname(pkgJsonPath), mapped),
            );
            if (resolvedExport !== undefined) {
              return yield* followLink(resolvedExport);
            }
          }
        }
      }

      const parent = path.dirname(searchDir);
      if (parent === searchDir) break;
      searchDir = parent;
    }

    return undefined;
  },
);

interface ResolvedTsconfig {
  readonly compilerOptions: Record<string, unknown>;
  /** The folder of the file that sets `paths`, because its targets start there. */
  readonly pathsDir: string | undefined;
  readonly unresolvedExtends: ReadonlyArray<string>;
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

    return { compilerOptions: mergedOptions, pathsDir, unresolvedExtends };
  });

/** What a `tsconfig.json`, with everything it extends, says about where an import leads. */
export interface TsconfigPaths {
  /** Each alias from `paths` with its targets as absolute paths. */
  readonly aliases: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly outDirs: ReadonlyArray<string>;
  /** The folders that a file in `outDirs` can have been built from. */
  readonly rootDirs: ReadonlyArray<string>;
}

export const resolveTsconfigPaths = Effect.fn("resolveTsconfigPaths")(
  function* (tsconfigPath: string) {
    const configDir = path.dirname(path.resolve(tsconfigPath));
    const { compilerOptions, pathsDir } = yield* resolveTsconfig(tsconfigPath);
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
    const result: TsconfigPaths = {
      aliases,
      outDirs: [folder("outDir"), folder("declarationDir")].filter(
        Predicate.isNotUndefined,
      ),
      // Without `rootDir`, older versions of TypeScript take the folder that holds all sources.
      rootDirs:
        rootDir === undefined
          ? [configDir, path.join(configDir, "src")]
          : [rootDir],
    };
    return result;
  },
);
