// Preloaded by effect-config's bundled effect-tsgo wrapper so ancestor
// node_modules directories outside the current project cannot shadow
// effect-config's bundled static toolchain (oxlint, oxlint-tsgolint,
// @oxlint-tsgolint/*, typescript, @effect/tsgo) under Bun's isolated linker.
import * as fs from "node:fs";
import Module from "node:module";
import * as path from "node:path";

type ResolveFilenameFn = (
  request: string,
  parent: unknown,
  isMain: boolean,
  options?: { readonly paths?: ReadonlyArray<string> },
) => string;

const GUARDED_EXACT = new Set<string>([
  "oxlint",
  "oxlint-tsgolint",
  "typescript",
  "@effect/tsgo",
]);
const GUARDED_PREFIXES = [
  "oxlint/",
  "oxlint-tsgolint/",
  "@oxlint-tsgolint/",
  "@oxlint/",
  "typescript/",
  "@typescript/",
  "@effect/tsgo/",
  "@effect/tsgo-",
] as const;

function isGuardedRequest(request: string): boolean {
  if (request.length === 0) return false;
  if (GUARDED_EXACT.has(request)) return true;
  for (const prefix of GUARDED_PREFIXES) {
    if (request.startsWith(prefix)) return true;
  }
  return false;
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isWithinDir(candidate: string, dir: string): boolean {
  if (dir.length === 0) return false;
  const rel = path.relative(dir, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function readInternalResolveFilename(
  mod: typeof Module,
): ResolveFilenameFn | undefined {
  const value: unknown = Reflect.get(mod, "_resolveFilename");
  if (typeof value !== "function") return undefined;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion anti-slop/require-safety-comment-for-type-assertion -- Node/Bun Module._resolveFilename is an internal runtime hook verified as a function at runtime
  return value as ResolveFilenameFn;
}

// oxlint-disable-next-line effecttsgo/process-env -- Preload hook runs outside Effect runtime before CLI bootstrap
const rawBundled = process.env["EFFECT_CONFIG_BUNDLED_NODE_MODULES"] ?? "";
const bundledDirs = rawBundled
  .split(path.delimiter)
  .filter((entry) => entry.length > 0);
// oxlint-disable-next-line effecttsgo/process-env -- Preload hook runs outside Effect runtime before CLI bootstrap
const rawProjectRoot = process.env["EFFECT_CONFIG_PROJECT_ROOT"] ?? "";

const originalResolveFilename = readInternalResolveFilename(Module);

if (bundledDirs.length > 0 && originalResolveFilename !== undefined) {
  const realBundledDirs = bundledDirs.map(safeRealpath);
  const realProjectRoot =
    rawProjectRoot.length > 0 ? safeRealpath(rawProjectRoot) : "";

  const resolveFromBundled = (
    request: string,
    parent: unknown,
    isMain: boolean,
  ): string | undefined => {
    for (const dir of bundledDirs) {
      try {
        return originalResolveFilename.call(Module, request, parent, isMain, {
          paths: [dir],
        });
      } catch {
        // Try next bundled directory.
      }
    }
    return undefined;
  };

  const isTrustedResolution = (resolved: string): boolean => {
    const resolvedAbs = path.resolve(resolved);
    const resolvedReal = safeRealpath(resolved);
    if (
      realProjectRoot.length > 0 &&
      (isWithinDir(resolvedAbs, realProjectRoot) ||
        isWithinDir(resolvedReal, realProjectRoot))
    ) {
      return true;
    }
    for (const dir of realBundledDirs) {
      if (isWithinDir(resolvedAbs, dir) || isWithinDir(resolvedReal, dir)) {
        return true;
      }
    }
    return false;
  };

  const guardedResolveFilename: ResolveFilenameFn = function (
    this: unknown,
    request,
    parent,
    isMain,
    options,
  ) {
    if (
      !isGuardedRequest(request) ||
      (options !== undefined && Array.isArray(options.paths))
    ) {
      return originalResolveFilename.call(
        this,
        request,
        parent,
        isMain,
        options,
      );
    }

    try {
      const resolved = originalResolveFilename.call(
        this,
        request,
        parent,
        isMain,
        options,
      );
      if (isTrustedResolution(resolved)) {
        return resolved;
      }
      const bundled = resolveFromBundled(request, parent, isMain);
      return bundled ?? resolved;
    } catch (error) {
      const bundled = resolveFromBundled(request, parent, isMain);
      if (bundled !== undefined) {
        return bundled;
      }
      throw error;
    }
  };

  Reflect.set(Module, "_resolveFilename", guardedResolveFilename);
}
