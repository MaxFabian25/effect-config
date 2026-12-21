import * as path from "node:path";
import { Effect, Option, Predicate, Result } from "effect";
import { inspectRepoDocs } from "./docs.ts";
import { DoctorFileSystem, DoctorFsError, formatReport } from "./fs.ts";
import type {
  DirEntry,
  DoctorReport,
  Finding,
  RepoSummary,
  Severity,
} from "./fs.ts";
import {
  DoctorGitHub,
  findMissingTypeScriptStatusChecks,
  parseGitHubRepositoryUrl,
} from "./github.ts";
import { parseJsonc } from "./jsonc.ts";
import { extractBunfigLinker, inspectBunfig } from "./toml.ts";

export { DoctorFileSystem, DoctorFsError, formatReport };
export type { DirEntry, DoctorReport, Finding, RepoSummary, Severity };

const INDEPENDENT_EFFECT_PACKAGES = new Set<string>([
  "@effect/tsgo",
  "@effect/language-service",
  "@effect/ui",
  "@effect/ui-kit",
  "@effect/build-utils",
  "@effect/docgen",
]);

const RETIRED_EFFECT_UI_PACKAGES = new Set<string>([
  "@effect/ui",
  "@effect/ui-kit",
]);

const KNOWN_TSGO_TSGOLINT_COMPAT: Readonly<
  Record<string, ReadonlyArray<string>>
> = {
  "0.73.7": ["7.0.2006", "7.0.2008"],
  "0.74.0": ["7.0.2009"],
  "0.74.1": ["7.0.2006", "7.0.2009"],
  "0.74.3": ["7.0.2006", "7.0.2009"],
  "0.77.1": ["7.0.2009"],
  "0.79.0": ["7.1.2000"],
};

const EXACT_SEMVER_RE =
  /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const EXACT_BUN_PM_RE = /^bun@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/u;
const DOCKERFILE_ARG_RE = /^\s*ARG\s+([A-Za-z_][A-Za-z0-9_]*)=(.+?)\s*$/u;
const DOCKERFILE_FROM_BUN_RE =
  /^\s*FROM\s+(?:--\S+\s+)*(?:docker\.io\/)?oven\/bun:([^\s@]+)/iu;
const BUN_IMAGE_TAG_SEMVER_RE =
  /^(\d+\.\d+\.\d+)(?:-(?:slim|debian|alpine|distroless))?$/u;
const RETIRED_EFFECT_UI_TARBALL_RE = /pkg\.pr\.new\/Effect-TS\/ui\b/u;
const RETIRED_EFFECT_UI_AGENTS_MD_RE =
  /node_modules\/@effect\/ui(?:-kit)?\/AGENTS\.md\b/u;
const JS_LANGUAGE_BOUNDARY_GLOB_RE =
  /^(?:\*\*\/)?(?:\*\.)?(?:m?js|cjs|jsx)$|^\*\*\/\*\.(?:m?js|cjs|jsx)$|^\*\.(?:m?js|cjs|jsx)$/u;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

function getStringMap(value: unknown): Record<string, string> {
  const result: Record<string, string> = {};
  if (!isRecord(value)) return result;
  for (const [key, entry] of Object.entries(value)) {
    if (Predicate.isString(entry)) {
      result[key] = entry;
    }
  }
  return result;
}

function getStringArray(value: unknown): ReadonlyArray<string> {
  if (!Array.isArray(value)) return [];
  const items: Array<string> = [];
  for (const entry of value) {
    if (Predicate.isString(entry)) {
      items.push(entry);
    }
  }
  return items;
}

function isExactSemver(spec: string): boolean {
  return EXACT_SEMVER_RE.test(spec.trim());
}

export function parseExactBunPackageManager(
  spec: string | undefined,
): string | undefined {
  if (spec === undefined) return undefined;
  const match = EXACT_BUN_PM_RE.exec(spec.trim());
  return match?.[1];
}

export interface DockerfileBunReference {
  readonly raw: string;
  readonly version: string | undefined;
}

export function extractDockerfileBunVersions(
  dockerfileText: string,
): ReadonlyArray<DockerfileBunReference> {
  const args = new Map<string, string>();
  const refs: Array<DockerfileBunReference> = [];
  for (const rawLine of dockerfileText.split(/\r?\n/u)) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
    const argMatch = DOCKERFILE_ARG_RE.exec(trimmed);
    if (argMatch?.[1] !== undefined && argMatch[2] !== undefined) {
      args.set(argMatch[1], argMatch[2].replace(/^["']|["']$/gu, ""));
      continue;
    }
    const fromMatch = DOCKERFILE_FROM_BUN_RE.exec(trimmed);
    if (fromMatch?.[1] === undefined) continue;
    const resolved = fromMatch[1].replace(
      /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/gu,
      (full, name: string) => args.get(name) ?? full,
    );
    // Leave unresolved dynamic build args (e.g. ARG BUN_VERSION with no default) alone.
    if (resolved.includes("$")) continue;
    const semverMatch = BUN_IMAGE_TAG_SEMVER_RE.exec(resolved);
    refs.push({
      raw: resolved,
      version: semverMatch?.[1],
    });
  }
  return refs;
}

export function hasCombinedTypeCheck(text: string): boolean {
  const unfolded = text.replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (
      /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:--tsrs-lint(?:=[^\s]+)?\s+)?oxlint\b/u.test(
        segment,
      ) &&
      /(?:^|\s)--type-aware(?:\s|$)/u.test(segment) &&
      /(?:^|\s)--type-check(?:\s|$)/u.test(segment)
    ) {
      return true;
    }
  }
  return false;
}

function hasEffectTsgoCommand(text: string, subcommand: string): boolean {
  if (subcommand === "tsc") {
    return /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:tsc|tsrs)(?:@[^\s]+)?\b/u.test(
      text,
    );
  }
  if (subcommand === "oxlint") {
    return /\b(?:effect-tsgo|effect-config\s+tsgo)\s+(?:--tsrs-lint(?:=[^\s]+)?\s+)?oxlint\b/u.test(
      text,
    );
  }
  return new RegExp(
    `\\b(?:effect-tsgo|effect-config\\s+tsgo)\\s+${subcommand}\\b`,
    "u",
  ).test(text);
}

function isCoReleasedEffectPackage(pkgName: string): boolean {
  if (pkgName === "effect") return true;
  if (!pkgName.startsWith("@effect/")) return false;
  return !INDEPENDENT_EFFECT_PACKAGES.has(pkgName);
}

function isRuleDisabled(value: unknown): boolean {
  if (value === "off" || value === 0) return true;
  if (Array.isArray(value) && value.length > 0) {
    const first: unknown = value[0];
    return first === "off" || first === 0;
  }
  return false;
}

const JS_ONLY_EXTENSIONS = new Set<string>(["js", "jsx", "mjs", "cjs"]);

function isJsBoundaryGlob(glob: string): boolean {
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
  // Allow brace-expanded JS-only globs such as `**/*.{js,jsx,mjs,cjs}`
  const braceMatch = /\.\{([A-Za-z0-9,\s]+)\}$/u.exec(normalized);
  if (braceMatch !== null) {
    const rawList = braceMatch[1];
    if (rawList !== undefined) {
      const exts = rawList
        .split(",")
        .map((ext) => ext.trim())
        .filter((ext) => ext.length > 0);
      return (
        exts.length > 0 && exts.every((ext) => JS_ONLY_EXTENSIONS.has(ext))
      );
    }
  }
  return false;
}

function extractTsgoSupportedTsgolintVersions(
  bundleText: string,
): ReadonlyArray<string> | undefined {
  const marker = "var components = {";
  const start = bundleText.indexOf(marker);
  if (start < 0) return undefined;
  const slice = bundleText.slice(start, start + 12000);
  const sectionMatch = /"oxlint-tsgolint"\s*:\s*\{([\s\S]*?)\n\t\}/u.exec(
    slice,
  );
  if (sectionMatch === null) return undefined;
  const body = sectionMatch[1];
  if (body === undefined) return undefined;
  const versions: Array<string> = [];
  for (const match of body.matchAll(
    /"(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)"\s*:\s*\{/gu,
  )) {
    const ver = match[1];
    if (ver !== undefined) {
      versions.push(ver);
    }
  }
  return versions.length > 0 ? versions : undefined;
}

interface PackageJsonInfo {
  readonly filePath: string;
  readonly name: string;
  readonly packageManager?: string | undefined;
  readonly repositoryUrl?: string | undefined;
  readonly dependencies: Record<string, string>;
  readonly devDependencies: Record<string, string>;
  readonly scripts: Record<string, string>;
  readonly workspaces: ReadonlyArray<string>;
}

const readJsoncFile = Effect.fn("readJsoncFile")(function* (filePath: string) {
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

const readPackageJson = Effect.fn("readPackageJson")(function* (
  filePath: string,
) {
  const raw = yield* readJsoncFile(filePath);
  if (!isRecord(raw)) {
    return yield* new DoctorFsError({
      path: filePath,
      message: "package.json root must be a JSON object",
    });
  }

  let workspaces: ReadonlyArray<string> = [];
  if (Array.isArray(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces);
  } else if (isRecord(raw.workspaces)) {
    workspaces = getStringArray(raw.workspaces.packages);
  }

  let repositoryUrl: string | undefined;
  if (Predicate.isString(raw.repository)) {
    repositoryUrl = raw.repository;
  } else if (
    isRecord(raw.repository) &&
    Predicate.isString(raw.repository.url)
  ) {
    repositoryUrl = raw.repository.url;
  }

  const info: PackageJsonInfo = {
    filePath,
    name: Predicate.isString(raw.name)
      ? raw.name
      : path.basename(path.dirname(filePath)),
    packageManager: Predicate.isString(raw.packageManager)
      ? raw.packageManager
      : undefined,
    repositoryUrl,
    dependencies: getStringMap(raw.dependencies),
    devDependencies: getStringMap(raw.devDependencies),
    scripts: getStringMap(raw.scripts),
    workspaces,
  };
  return info;
});

const collectWorkspacePackageJsons = Effect.fn("collectWorkspacePackageJsons")(
  function* (repoDir: string, workspaces: ReadonlyArray<string>) {
    const fsSvc = yield* DoctorFileSystem;
    const results: Array<PackageJsonInfo> = [];

    for (const pattern of workspaces) {
      if (pattern.endsWith("/*")) {
        const parentDir = path.join(repoDir, pattern.slice(0, -2));
        const emptyEntries: ReadonlyArray<string> = [];
        const entries = yield* fsSvc
          .listDir(parentDir)
          .pipe(Effect.orElseSucceed(() => emptyEntries));
        for (const entry of entries) {
          const pkgPath = path.join(parentDir, entry, "package.json");
          if (yield* fsSvc.exists(pkgPath)) {
            const parsed = yield* readPackageJson(pkgPath).pipe(
              Effect.orElseSucceed(() => undefined),
            );
            if (parsed !== undefined) {
              results.push(parsed);
            }
          }
        }
      } else if (!pattern.includes("*")) {
        const pkgPath = path.join(repoDir, pattern, "package.json");
        if (yield* fsSvc.exists(pkgPath)) {
          const parsed = yield* readPackageJson(pkgPath).pipe(
            Effect.orElseSucceed(() => undefined),
          );
          if (parsed !== undefined) {
            results.push(parsed);
          }
        }
      }
    }

    return results;
  },
);

const resolveTsconfigExtendsPath = Effect.fn("resolveTsconfigExtendsPath")(
  function* (fromDir: string, specifier: string) {
    const fsSvc = yield* DoctorFileSystem;

    const tryCandidates = Effect.fn("tryCandidates")(function* (
      basePath: string,
    ) {
      const candidates = basePath.endsWith(".json")
        ? [basePath]
        : [basePath, `${basePath}.json`, path.join(basePath, "tsconfig.json")];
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

    // Package specifier (e.g. "effect-config/tsconfig/ui.json", "astro/tsconfigs/strict")
    let searchDir = fromDir;
    for (let depth = 0; depth < 8; depth += 1) {
      const direct = path.join(searchDir, "node_modules", specifier);
      const resolvedDirect = yield* tryCandidates(direct);
      if (resolvedDirect !== undefined) {
        return resolvedDirect;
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
        if (isRecord(pkgRaw) && isRecord(pkgRaw.exports)) {
          const mapped = pkgRaw.exports[subpath];
          if (Predicate.isString(mapped)) {
            const resolvedExport = yield* tryCandidates(
              path.resolve(path.dirname(pkgJsonPath), mapped),
            );
            if (resolvedExport !== undefined) {
              return resolvedExport;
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
  readonly unresolvedExtends: ReadonlyArray<string>;
}

const resolveTsconfig = (
  tsconfigPath: string,
  visited: ReadonlySet<string> = new Set(),
): Effect.Effect<ResolvedTsconfig, DoctorFsError, DoctorFileSystem> =>
  Effect.gen(function* () {
    const normalizedPath = path.resolve(tsconfigPath);
    if (visited.has(normalizedPath)) {
      return { compilerOptions: {}, unresolvedExtends: [] };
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

    const mergedOptions: Record<string, unknown> = {};
    const unresolvedExtends: Array<string> = [];
    const extList: ReadonlyArray<string> = Predicate.isString(raw.extends)
      ? [raw.extends]
      : getStringArray(raw.extends);

    for (const ext of extList) {
      const resolvedExt = yield* resolveTsconfigExtendsPath(
        path.dirname(normalizedPath),
        ext,
      );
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
          unresolvedExtends: [ext],
        })),
      );
      Object.assign(mergedOptions, parentConfig.compilerOptions);
      for (const missing of parentConfig.unresolvedExtends) {
        unresolvedExtends.push(missing);
      }
    }

    if (isRecord(raw.compilerOptions)) {
      Object.assign(mergedOptions, raw.compilerOptions);
    }

    return {
      compilerOptions: mergedOptions,
      unresolvedExtends,
    };
  });

function findEffectLanguageServicePlugin(
  compilerOptions: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const plugins = compilerOptions.plugins;
  if (!Array.isArray(plugins)) return undefined;
  for (const entry of plugins) {
    if (isRecord(entry) && entry.name === "@effect/language-service") {
      return entry;
    }
  }
  return undefined;
}

function gitignoreHasPattern(
  content: string,
  kind: "env" | "alchemy",
): boolean {
  for (const rawLine of content.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#") || line.startsWith("!")) {
      continue;
    }
    if (kind === "env") {
      if (
        line === ".env" ||
        line === ".env*" ||
        line === ".env.*" ||
        line === ".env.local" ||
        line === "**/.env" ||
        line === "**/.env*" ||
        line === "**/.env.*"
      ) {
        return true;
      }
    } else if (
      line === ".alchemy" ||
      line === ".alchemy/" ||
      line === "**/.alchemy" ||
      line === "**/.alchemy/"
    ) {
      return true;
    }
  }
  return false;
}

const findSupportedTsgolintVersions = Effect.fn(
  "findSupportedTsgolintVersions",
)(function* (repoDir: string, declaredTsgoVersion: string) {
  const fsSvc = yield* DoctorFileSystem;
  let searchDir = repoDir;
  for (let depth = 0; depth < 6; depth += 1) {
    const pkgPath = path.join(
      searchDir,
      "node_modules",
      "@effect",
      "tsgo",
      "package.json",
    );
    const bundlePath = path.join(
      searchDir,
      "node_modules",
      "@effect",
      "tsgo",
      "dist",
      "effect-tsgo.cjs",
    );
    if ((yield* fsSvc.exists(pkgPath)) && (yield* fsSvc.exists(bundlePath))) {
      const pkgRaw = yield* readJsoncFile(pkgPath).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (isRecord(pkgRaw) && pkgRaw.version === declaredTsgoVersion) {
        const bundleText = yield* fsSvc
          .readText(bundlePath)
          .pipe(Effect.orElseSucceed(() => ""));
        const extracted = extractTsgoSupportedTsgolintVersions(bundleText);
        if (extracted !== undefined) {
          return extracted;
        }
      }
    }
    const parent = path.dirname(searchDir);
    if (parent === searchDir) break;
    searchDir = parent;
  }

  return KNOWN_TSGO_TSGOLINT_COMPAT[declaredTsgoVersion];
});

const UNTYPED_JS_TEST_RE = /\.(?:test|spec)\.(?:m?js|cjs)$/u;
const PRODUCTION_BUN_INSTALL_RE =
  /\bbun\s+(?:install|i)\b[^\n;&|]*--production\b/u;

const VITE_PACKAGES = new Set<string>(["vite", "@tailwindcss/vite"]);
const WEB_UI_FRAMEWORK_PACKAGES = new Set<string>([
  "@effect/ui-devtools",
  "astro",
  "react",
  "react-dom",
  "vue",
  "svelte",
  "solid-js",
  "preact",
  "lit",
  "@builder.io/qwik",
]);
const VITE_CONFIG_FILENAMES: ReadonlyArray<string> = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.cts",
  "vite.config.js",
  "vite.config.mjs",
  "vite.config.cjs",
];
const WEB_INDEX_HTML_CANDIDATES: ReadonlyArray<string> = [
  "index.html",
  "ui/index.html",
  "public/index.html",
];
const SOURCE_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?)$/u;
const TEST_OR_DTS_FILE_RE =
  /(?:\.(?:test|spec)\.(?:[cm]?[jt]sx?)|\.d\.[cm]?ts)$/u;
const ALLOWED_VITE_ENTRY_BASENAME_RE =
  /^(?:entry\.server|vite-entry|entry\.vite|vite\.config)\.(?:[cm]?[jt]sx?)$/u;

const VITE_BOUNDARY_EXACT_SPECIFIERS = new Set<string>([
  "vite",
  "@tailwindcss/vite",
  "effect/ui/html/HtmlServerVite",
  "effect/ui/html/MarkdownVite",
  "@effect/ui/html/HtmlServerVite",
  "@effect/ui/html/MarkdownVite",
  "@effect/ui-devtools/DevToolsVite",
  "@effect/ui-devtools/node",
  "@effect/ui-devtools/node/DevToolsVite",
]);

function isEffectUiSpecifier(specifier: string): boolean {
  return (
    specifier === "effect/ui" ||
    specifier.startsWith("effect/ui/") ||
    specifier === "virtual:effect/ui/document"
  );
}

function isEffectUiDevtoolsSpecifier(specifier: string): boolean {
  return (
    specifier === "@effect/ui-devtools" ||
    specifier.startsWith("@effect/ui-devtools/")
  );
}

export function isViteBoundarySpecifier(specifier: string): boolean {
  return (
    VITE_BOUNDARY_EXACT_SPECIFIERS.has(specifier) ||
    specifier.startsWith("vite/") ||
    specifier.startsWith("virtual:") ||
    specifier.startsWith("@tailwindcss/vite/")
  );
}

interface SimpleToken {
  readonly kind: "ident" | "string" | "punct";
  readonly value: string;
}

function tokenizeForImports(source: string): ReadonlyArray<SimpleToken> {
  const tokens: Array<SimpleToken> = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source[i];
    if (ch === undefined) break;

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }

    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < len && source[i] !== "\n") {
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
        if (c === undefined) break;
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
            if (inner === "{") depth += 1;
            else if (inner === "}") depth -= 1;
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
        if (next === undefined || !/[A-Za-z0-9_$]/u.test(next)) break;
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

export function extractImportedSpecifiers(
  source: string,
): ReadonlyArray<string> {
  const tokens = tokenizeForImports(source);
  const specifiers: Array<string> = [];
  const seen = new Set<string>();

  const add = (value: string) => {
    if (!seen.has(value)) {
      seen.add(value);
      specifiers.push(value);
    }
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === undefined || tok.kind !== "ident") continue;
    const prev = tokens[i - 1];
    if (prev !== undefined && prev.kind === "punct" && prev.value === ".") {
      continue;
    }

    const next = tokens[i + 1];
    if (next === undefined) continue;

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
      if (
        next.kind === "punct" &&
        next.value === "(" &&
        arg !== undefined &&
        arg.kind === "string" &&
        afterArg !== undefined &&
        afterArg.kind === "punct" &&
        (afterArg.value === ")" || afterArg.value === ",")
      ) {
        add(arg.value);
      }
    }
  }

  return specifiers;
}

const findSourceFilesForViteBoundary = Effect.fn(
  "findSourceFilesForViteBoundary",
)(function* (pkgDir: string) {
  const fsSvc = yield* DoctorFileSystem;
  const found: Array<string> = [];

  const walk = (
    currentDir: string,
    depth: number,
  ): Effect.Effect<void, never, DoctorFileSystem> =>
    Effect.gen(function* () {
      if (depth > 6) return;
      const emptyEntries: ReadonlyArray<string> = [];
      const entries = yield* fsSvc
        .listDir(currentDir)
        .pipe(Effect.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        if (
          entry === "node_modules" ||
          entry === "dist" ||
          entry.startsWith("dist-") ||
          entry === "out" ||
          entry === "build" ||
          entry === "tests" ||
          entry === "test" ||
          entry === "__tests__" ||
          entry.startsWith(".")
        ) {
          continue;
        }
        const fullPath = path.join(currentDir, entry);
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
    yield* walk(path.join(pkgDir, sourceRoot), 0);
  }
  return found.sort();
});

function findProductionBunInstallsWithoutIgnoreScripts(text: string): boolean {
  const unfolded = text.replace(/\\\r?\n/gu, " ");
  for (const segment of unfolded.split(/\r?\n|&&|\|\||;/u)) {
    if (
      PRODUCTION_BUN_INSTALL_RE.test(segment) &&
      !/--ignore-scripts\b/u.test(segment)
    ) {
      return true;
    }
  }
  return false;
}

const findDockerfiles = Effect.fn("findDockerfiles")(function* (
  rootDir: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const found: Array<string> = [];

  const walk = (
    currentDir: string,
    depth: number,
  ): Effect.Effect<void, never, DoctorFileSystem> =>
    Effect.gen(function* () {
      if (depth > 3) return;
      const emptyEntries: ReadonlyArray<string> = [];
      const entries = yield* fsSvc
        .listDir(currentDir)
        .pipe(Effect.orElseSucceed(() => emptyEntries));
      // A nested `.git` marks another checkout, such as a worktree or a submodule.
      if (depth > 0 && entries.includes(".git")) return;
      for (const entry of entries) {
        if (
          entry === "node_modules" ||
          entry === "dist" ||
          entry === "out" ||
          entry.startsWith(".")
        ) {
          continue;
        }
        const fullPath = path.join(currentDir, entry);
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

const findUntypedJsTests = Effect.fn("findUntypedJsTests")(function* (
  repoDir: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const found: Array<string> = [];

  const walk = (
    currentDir: string,
    depth: number,
  ): Effect.Effect<void, never, DoctorFileSystem> =>
    Effect.gen(function* () {
      if (depth > 4) return;
      const emptyEntries: ReadonlyArray<string> = [];
      const entries = yield* fsSvc
        .listDir(currentDir)
        .pipe(Effect.orElseSucceed(() => emptyEntries));
      for (const entry of entries) {
        if (entry === "node_modules" || entry.startsWith(".")) continue;
        const fullPath = path.join(currentDir, entry);
        if (UNTYPED_JS_TEST_RE.test(entry)) {
          found.push(path.relative(repoDir, fullPath));
        } else if (!entry.includes(".")) {
          yield* walk(fullPath, depth + 1);
        }
      }
    });

  for (const testRoot of ["tests", "test"]) {
    yield* walk(path.join(repoDir, testRoot), 0);
  }
  return found.sort();
});

function expandScriptCommands(
  text: string,
  scripts: Readonly<Record<string, string>>,
): string {
  const seen = new Set<string>();
  const queue: Array<string> = [text];
  const parts: Array<string> = [text];
  const scriptCallRe = /\b(?:bun|npm|pnpm)\s+run\s+([A-Za-z0-9:_-]+)/gu;

  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    for (const match of current.matchAll(scriptCallRe)) {
      const name = match[1];
      if (name === undefined || seen.has(name)) continue;
      seen.add(name);
      const body = scripts[name];
      if (body !== undefined) {
        parts.push(body);
        queue.push(body);
      }
    }
  }
  return parts.join("\n");
}

function extractWorkflowJobNames(yamlText: string): ReadonlyArray<string> {
  const names: Array<string> = [];
  const lines = yamlText.split(/\r?\n/u);
  let inJobs = false;
  let currentJobId: string | undefined;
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
    if (!inJobs) continue;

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

const GIT_ORIGIN_URL_RE =
  /\[remote\s+"origin"\][\s\S]*?^\s*url\s*=\s*(\S+)\s*$/mu;

const readGitOriginUrl = Effect.fn("readGitOriginUrl")(function* (
  repoDir: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const candidates = [
    path.join(repoDir, ".git", "config"),
    path.join(path.dirname(repoDir), ".git", "config"),
  ];
  for (const candidate of candidates) {
    if (yield* fsSvc.exists(candidate)) {
      const text = yield* fsSvc
        .readText(candidate)
        .pipe(Effect.orElseSucceed(() => ""));
      const match = GIT_ORIGIN_URL_RE.exec(text);
      if (match !== null && match[1] !== undefined) {
        return match[1];
      }
    }
  }
  return undefined;
});

export interface InspectRepositoryOptions {
  readonly github?: boolean | undefined;
  readonly docs?: boolean | undefined;
  readonly maxAgentsBytes?: number | undefined;
  readonly allowPublicGuides?: boolean | undefined;
}

export const inspectRepository = Effect.fn("inspectRepository")(function* (
  rawDir: string,
  options?: InspectRepositoryOptions,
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

  const pkgPath = path.join(repoDir, "package.json");
  if (!(yield* fsSvc.exists(pkgPath))) {
    pushFinding(
      "package-json-missing",
      "error",
      `No package.json found in ${repoDir}`,
      "package.json",
    );
    return {
      path: repoDir,
      name: path.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0,
    } satisfies RepoSummary;
  }

  const rootPkgResult = yield* readPackageJson(pkgPath).pipe(
    Effect.map((value) => Result.succeed(value)),
    Effect.catchTag("DoctorFsError", (error) =>
      Effect.succeed(Result.fail(error.message)),
    ),
  );
  if (Result.isFailure(rootPkgResult)) {
    pushFinding(
      "package-json-invalid",
      "error",
      rootPkgResult.failure,
      "package.json",
    );
    return {
      path: repoDir,
      name: path.basename(repoDir),
      findings,
      errorCount: 1,
      warnCount: 0,
    } satisfies RepoSummary;
  }

  const rootPkg = rootPkgResult.success;
  const workspacePkgs = yield* collectWorkspacePackageJsons(
    repoDir,
    rootPkg.workspaces,
  );
  const allPkgs: ReadonlyArray<PackageJsonInfo> = [rootPkg, ...workspacePkgs];

  // Aggregate dependencies across root + workspaces (preserving file attribution)
  const effectVersions = new Map<
    string,
    Array<{ readonly pkg: string; readonly file: string }>
  >();
  const allDepsFlat: Record<string, string> = {};

  for (const pkg of allPkgs) {
    const relFile = path.relative(repoDir, pkg.filePath) || "package.json";
    const combined: Array<readonly [string, string]> = [
      ...Object.entries(pkg.dependencies),
      ...Object.entries(pkg.devDependencies),
    ];

    for (const [depName, spec] of combined) {
      allDepsFlat[depName] ??= spec;

      if (RETIRED_EFFECT_UI_PACKAGES.has(depName)) {
        const replacement =
          depName === "@effect/ui-kit" ? "effect/ui/kit" : "effect/ui";
        pushFinding(
          "effect-ui-retired-package",
          "error",
          `${depName} is a retired standalone package (merged into effect@4.2.0). Remove ${depName} and import from \`${replacement}\` instead.`,
          relFile,
        );
        continue;
      }

      if (RETIRED_EFFECT_UI_TARBALL_RE.test(spec)) {
        pushFinding(
          "effect-ui-retired-tarball",
          "error",
          `${depName} uses archived pkg.pr.new tarball "${spec}". Effect-TS/ui was merged into effect@4.2.0; pin ${depName} to an exact npm version matching \`effect\`.`,
          relFile,
        );
        continue;
      }

      if (isCoReleasedEffectPackage(depName)) {
        if (!isExactSemver(spec)) {
          pushFinding(
            "effect-pin-range",
            "error",
            `${depName} is pinned to "${spec}"; pin effect and co-released @effect/* packages to an exact version.`,
            relFile,
          );
        } else {
          const list = effectVersions.get(spec) ?? [];
          list.push({ pkg: depName, file: relFile });
          effectVersions.set(spec, list);
        }
      }
    }
  }

  // 1. Co-released Effect version parity within repo
  let detectedEffectVersion: string | undefined;
  if (effectVersions.size === 1) {
    detectedEffectVersion = effectVersions.keys().next().value;
  } else if (effectVersions.size > 1) {
    const summary = [...effectVersions.entries()]
      .map(
        ([ver, items]) =>
          `${ver} (${items.map((item) => item.pkg).join(", ")})`,
      )
      .join("; ");
    pushFinding(
      "effect-version-parity",
      "error",
      `Co-released Effect packages disagree on version: ${summary}. Pin them to one exact version.`,
      "package.json",
    );
  }

  // 3. @effect/tsgo, oxlint, oxlint-tsgolint, @oxlint/plugins exact pins + lockstep compatibility
  const lintToolchainPackages = [
    "@effect/tsgo",
    "oxlint",
    "oxlint-tsgolint",
    "@oxlint/plugins",
  ] as const;

  for (const toolPkg of lintToolchainPackages) {
    const spec = allDepsFlat[toolPkg];
    if (spec !== undefined && !isExactSemver(spec)) {
      pushFinding(
        "lint-pin-range",
        "error",
        `${toolPkg} uses "${spec}"; pin lint/compiler toolchain packages to exact versions.`,
        "package.json",
      );
    }
  }

  const oxlintVersion = allDepsFlat.oxlint;
  const oxlintPluginsVersion = allDepsFlat["@oxlint/plugins"];
  if (
    oxlintVersion !== undefined &&
    oxlintPluginsVersion !== undefined &&
    oxlintVersion !== oxlintPluginsVersion
  ) {
    pushFinding(
      "oxlint-plugins-mismatch",
      "error",
      `oxlint (${oxlintVersion}) and @oxlint/plugins (${oxlintPluginsVersion}) must match exactly.`,
      "package.json",
    );
  }

  const tsgoVersion = allDepsFlat["@effect/tsgo"];
  const tsgolintVersion = allDepsFlat["oxlint-tsgolint"];
  if (
    tsgoVersion !== undefined &&
    tsgolintVersion !== undefined &&
    isExactSemver(tsgoVersion) &&
    isExactSemver(tsgolintVersion)
  ) {
    const supported = yield* findSupportedTsgolintVersions(
      repoDir,
      tsgoVersion,
    );
    if (supported !== undefined && !supported.includes(tsgolintVersion)) {
      pushFinding(
        "tsgo-tsgolint-incompatible",
        "error",
        `@effect/tsgo@${tsgoVersion} supports oxlint-tsgolint ${supported.join(" / ")}, not ${tsgolintVersion}. Bump @effect/tsgo and oxlint-tsgolint in lockstep.`,
        "package.json",
      );
    }
  }

  // 4. bunfig.toml and Bun pin parity checks (when packageManager is Bun or bun.lock exists)
  const parentDir = path.dirname(repoDir);
  const parentHasGit =
    parentDir !== repoDir &&
    (yield* fsSvc.exists(path.join(parentDir, ".git")));
  const hasEffectConfig = allDepsFlat["effect-config"] !== undefined;
  const hasTsgo = tsgoVersion !== undefined || hasEffectConfig;
  const hasOxlint = oxlintVersion !== undefined || hasEffectConfig;
  const hasOwnGit = yield* fsSvc.exists(path.join(repoDir, ".git"));
  const scanRoot = parentHasGit && !hasOwnGit ? parentDir : repoDir;
  const repoDockerfiles = yield* findDockerfiles(scanRoot);

  const isBunProject =
    (rootPkg.packageManager !== undefined &&
      rootPkg.packageManager.startsWith("bun@")) ||
    (yield* fsSvc.exists(path.join(repoDir, "bun.lock")));
  let bunfigLinker: string | undefined;
  if (isBunProject) {
    const bunfigPath = path.join(repoDir, "bunfig.toml");
    if (!(yield* fsSvc.exists(bunfigPath))) {
      pushFinding(
        "bunfig-missing",
        "error",
        "Bun project is missing bunfig.toml with [run] bun = true, [install] minimumReleaseAge = 86400, and [fmt] printWidth = 80.",
        "bunfig.toml",
      );
    } else {
      const bunfigText = yield* fsSvc
        .readText(bunfigPath)
        .pipe(Effect.orElseSucceed(() => ""));
      bunfigLinker = extractBunfigLinker(bunfigText);
      findings.push(...inspectBunfig(bunfigText));
    }

    const bunVersion = parseExactBunPackageManager(rootPkg.packageManager);
    if (
      rootPkg.packageManager !== undefined &&
      rootPkg.packageManager.startsWith("bun@") &&
      bunVersion === undefined
    ) {
      pushFinding(
        "bun-package-manager-range",
        "error",
        `packageManager "${rootPkg.packageManager}" must pin an exact Bun version such as "bun@1.5.0".`,
        "package.json",
      );
    } else if (bunVersion === undefined) {
      pushFinding(
        "bun-package-manager-missing",
        "warn",
        'Bun project is missing an exact `"packageManager": "bun@X.Y.Z"` pin in package.json so local shells (mise) and CI stay aligned.',
        "package.json",
      );
    } else {
      for (const pkg of allPkgs) {
        const relFile = path.relative(repoDir, pkg.filePath) || "package.json";
        const typesBun =
          pkg.devDependencies["@types/bun"] ?? pkg.dependencies["@types/bun"];
        if (typesBun !== undefined && typesBun.trim() !== bunVersion) {
          pushFinding(
            "bun-types-mismatch",
            "error",
            `@types/bun (${typesBun}) does not match packageManager bun@${bunVersion}. Pin both to ${bunVersion}.`,
            relFile,
          );
        }
      }

      for (const dockerfilePath of repoDockerfiles) {
        const dfText = yield* fsSvc
          .readText(dockerfilePath)
          .pipe(Effect.orElseSucceed(() => ""));
        const relFile = path.relative(repoDir, dockerfilePath);
        for (const ref of extractDockerfileBunVersions(dfText)) {
          if (ref.version === undefined) {
            pushFinding(
              "bun-dockerfile-unpinned",
              "error",
              `Dockerfile ${relFile} uses unpinned \`oven/bun:${ref.raw}\`; pin it to \`${bunVersion}\` to match packageManager.`,
              relFile,
            );
          } else if (ref.version !== bunVersion) {
            pushFinding(
              "bun-dockerfile-mismatch",
              "error",
              `Dockerfile ${relFile} uses \`oven/bun:${ref.raw}\` (${ref.version}), which does not match packageManager bun@${bunVersion}.`,
              relFile,
            );
          }
        }
      }
    }
  }

  // Pre-scan source files and vite.config.* imports per package for UI & Vite checks
  interface PackageImportScan {
    readonly viteConfigPath?: string | undefined;
    readonly viteConfigSpecifiers: ReadonlyArray<string>;
    readonly sourceFiles: ReadonlyArray<{
      readonly fullPath: string;
      readonly specifiers: ReadonlyArray<string>;
    }>;
  }
  const pkgImportScans = new Map<string, PackageImportScan>();
  for (const pkg of allPkgs) {
    const pkgDir = path.dirname(pkg.filePath);
    let viteConfigPath: string | undefined;
    for (const cfgName of VITE_CONFIG_FILENAMES) {
      const candidate = path.join(pkgDir, cfgName);
      if (yield* fsSvc.exists(candidate)) {
        viteConfigPath = candidate;
        break;
      }
    }
    const viteConfigSpecifiers =
      viteConfigPath !== undefined
        ? extractImportedSpecifiers(
            yield* fsSvc
              .readText(viteConfigPath)
              .pipe(Effect.orElseSucceed(() => "")),
          )
        : [];
    const sourceFilePaths = yield* findSourceFilesForViteBoundary(pkgDir);
    const sourceFiles: Array<{
      readonly fullPath: string;
      readonly specifiers: ReadonlyArray<string>;
    }> = [];
    for (const fullPath of sourceFilePaths) {
      const sourceText = yield* fsSvc
        .readText(fullPath)
        .pipe(Effect.orElseSucceed(() => ""));
      sourceFiles.push({
        fullPath,
        specifiers: extractImportedSpecifiers(sourceText),
      });
    }
    pkgImportScans.set(pkg.filePath, {
      viteConfigPath,
      viteConfigSpecifiers,
      sourceFiles,
    });
  }

  // 5. tsconfig.json checks (with extends resolution!)
  const hasEffect =
    allDepsFlat.effect !== undefined ||
    allDepsFlat["@effect/tsgo"] !== undefined ||
    Object.keys(allDepsFlat).some((dep) => dep.startsWith("@effect/"));
  const hasEffectUiDevtools = allDepsFlat["@effect/ui-devtools"] !== undefined;
  let usesEffectUi = hasEffectUiDevtools;
  if (!usesEffectUi) {
    for (const scan of pkgImportScans.values()) {
      if (
        scan.viteConfigSpecifiers.some(isEffectUiSpecifier) ||
        scan.sourceFiles.some((file) =>
          file.specifiers.some(isEffectUiSpecifier),
        )
      ) {
        usesEffectUi = true;
        break;
      }
    }
  }
  const tsconfigPath = path.join(repoDir, "tsconfig.json");
  if (yield* fsSvc.exists(tsconfigPath)) {
    const resolvedResult = yield* resolveTsconfig(tsconfigPath).pipe(
      Effect.map((value) => Result.succeed(value)),
      Effect.catchTag("DoctorFsError", (error) =>
        Effect.succeed(Result.fail(error.message)),
      ),
    );
    if (Result.isFailure(resolvedResult)) {
      pushFinding(
        "tsconfig-invalid",
        "error",
        resolvedResult.failure,
        "tsconfig.json",
      );
    } else {
      const { compilerOptions, unresolvedExtends } = resolvedResult.success;
      if (unresolvedExtends.length > 0) {
        pushFinding(
          "tsconfig-unresolved-extends",
          "warn",
          `Could not resolve tsconfig extends (${unresolvedExtends.join(", ")}); install dependencies so inherited options can be verified.`,
          "tsconfig.json",
        );
      }
      if (compilerOptions.strict !== true) {
        pushFinding(
          "tsconfig-strict",
          "error",
          'tsconfig.json (including extended presets) must enable `"strict": true`.',
          "tsconfig.json",
        );
      }
      if (compilerOptions.exactOptionalPropertyTypes !== true) {
        pushFinding(
          "tsconfig-exact-optional-property-types",
          "error",
          'tsconfig.json (including extended presets) must enable `"exactOptionalPropertyTypes": true`.',
          "tsconfig.json",
        );
      }
      if (compilerOptions.noUncheckedIndexedAccess !== true) {
        pushFinding(
          "tsconfig-unchecked-indexed-access",
          "error",
          'tsconfig.json (including extended presets) must enable `"noUncheckedIndexedAccess": true`.',
          "tsconfig.json",
        );
      }
      if (hasEffect) {
        const plugin = findEffectLanguageServicePlugin(compilerOptions);
        if (plugin === undefined) {
          pushFinding(
            "tsconfig-effect-plugin",
            "error",
            'tsconfig.json (including extended presets) must configure the `"@effect/language-service"` plugin in `compilerOptions.plugins`.',
            "tsconfig.json",
          );
        } else {
          if (usesEffectUi) {
            const allowedUnstable = getStringArray(plugin.allowedUnstableApis);
            if (!allowedUnstable.includes("effect/ui")) {
              pushFinding(
                "tsconfig-effect-ui-allowlist",
                "warn",
                'Repo uses effect/ui, but `@effect/language-service` `allowedUnstableApis` does not include `"effect/ui"`.',
                "tsconfig.json",
              );
            }
          }
          if (hasEffectUiDevtools) {
            const allowedExperimental = getStringArray(
              plugin.allowedExperimentalApis,
            );
            if (!allowedExperimental.includes("@effect/ui-devtools")) {
              pushFinding(
                "tsconfig-effect-ui-devtools-allowlist",
                "warn",
                'Repo depends on @effect/ui-devtools, but `@effect/language-service` `allowedExperimentalApis` does not include `"@effect/ui-devtools"`.',
                "tsconfig.json",
              );
            }
          }
        }
      }
    }
  } else if (hasEffect) {
    pushFinding(
      "tsconfig-missing",
      "error",
      "No tsconfig.json found in repository root.",
      "tsconfig.json",
    );
  }

  const isIsolatedWorkspace =
    rootPkg.workspaces.length > 0 && bunfigLinker !== "hoisted";
  const directTsgo =
    rootPkg.dependencies["@effect/tsgo"] !== undefined ||
    rootPkg.devDependencies["@effect/tsgo"] !== undefined;
  const missingDirectToolchain =
    isIsolatedWorkspace &&
    allDepsFlat["effect-config"] !== undefined &&
    directTsgo
      ? ["typescript", "oxlint", "oxlint-tsgolint", "@oxlint/plugins"].filter(
          (pkg) =>
            rootPkg.dependencies[pkg] === undefined &&
            rootPkg.devDependencies[pkg] === undefined,
        )
      : [];

  let flaggedPartialToolchain = false;
  if (missingDirectToolchain.length > 0) {
    const usesBareEffectTsgo = Object.values(rootPkg.scripts).some((script) =>
      /\beffect-tsgo\b/u.test(script),
    );
    if (usesBareEffectTsgo) {
      flaggedPartialToolchain = true;
      pushFinding(
        "workspace-partial-bundled-toolchain",
        "error",
        `Workspace declares direct \`@effect/tsgo\` alongside \`effect-config\` without direct ${missingDirectToolchain.join(", ")} while running bare \`effect-tsgo\`. Under Bun's isolated linker, direct \`@effect/tsgo\` shadows \`effect-config\`'s \`effect-tsgo\` bin wrapper in \`node_modules/.bin/\`. Remove direct \`@effect/tsgo\` so \`effect-config\` supplies all five bundled toolchain packages, pin all five directly, or invoke \`effect-config tsgo\` instead of bare \`effect-tsgo\`.`,
        "package.json",
      );
    }
  }

  // 6. .oxlintrc.json checks
  const oxlintPath = path.join(repoDir, ".oxlintrc.json");
  if (yield* fsSvc.exists(oxlintPath)) {
    const oxlintResult = yield* readJsoncFile(oxlintPath).pipe(
      Effect.map((value) => Result.succeed(value)),
      Effect.catchTag("DoctorFsError", (error) =>
        Effect.succeed(Result.fail(error.message)),
      ),
    );
    if (Result.isFailure(oxlintResult)) {
      pushFinding(
        "oxlint-config-invalid",
        "error",
        oxlintResult.failure,
        ".oxlintrc.json",
      );
    } else if (isRecord(oxlintResult.success)) {
      const cfg = oxlintResult.success;
      if (isRecord(cfg.rules)) {
        if (isRuleDisabled(cfg.rules["effecttsgo/experimental-api-usage"])) {
          pushFinding(
            "oxlint-disabled-experimental-api",
            "error",
            "Do not disable `effecttsgo/experimental-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedExperimentalApis` in tsconfig.json.",
            ".oxlintrc.json",
          );
        }
        if (isRuleDisabled(cfg.rules["effecttsgo/unstable-api-usage"])) {
          pushFinding(
            "oxlint-disabled-unstable-api",
            "error",
            "Do not disable `effecttsgo/unstable-api-usage` globally in .oxlintrc.json; allowlist specific packages via `allowedUnstableApis` in tsconfig.json.",
            ".oxlintrc.json",
          );
        }
      }

      if (Array.isArray(cfg.overrides)) {
        for (const override of cfg.overrides) {
          if (!isRecord(override)) continue;
          const files = getStringArray(override.files);
          const disallowed = files.filter((glob) => !isJsBoundaryGlob(glob));
          if (disallowed.length > 0) {
            const overrideRules = isRecord(override.rules)
              ? Object.values(override.rules)
              : [];
            const disablesAnyRule =
              overrideRules.length === 0 ||
              overrideRules.some((value) => isRuleDisabled(value));
            if (disablesAnyRule) {
              pushFinding(
                "oxlint-grandfathering-override",
                "error",
                `Per-file or TypeScript grandfathering override detected in .oxlintrc.json (${disallowed.join(", ")}). Only narrow JS/MJS language-boundary overrides or tightening-only overrides are allowed.`,
                ".oxlintrc.json",
              );
            }
          }
        }
      }

      if (allDepsFlat["effect-config"] !== undefined) {
        const extendsList = Predicate.isString(cfg.extends)
          ? [cfg.extends]
          : getStringArray(cfg.extends);
        if (
          !extendsList.some((entry) => entry.includes("effect-config/oxlint/"))
        ) {
          pushFinding(
            "oxlint-extends-effect-config",
            "warn",
            'effect-config is installed, but .oxlintrc.json does not extend `"./node_modules/effect-config/oxlint/base.json"`.',
            ".oxlintrc.json",
          );
        }
        if (
          isIsolatedWorkspace &&
          !directTsgo &&
          extendsList.some((entry) =>
            entry.includes("node_modules/@effect/tsgo/"),
          )
        ) {
          pushFinding(
            "oxlint-isolated-tsgo-extends",
            "error",
            'Workspace bundles @effect/tsgo through effect-config under Bun\'s isolated linker, so `"./node_modules/@effect/tsgo/..."` is not hoisted. Remove that entry; `"./node_modules/effect-config/oxlint/base.json"` already extends `@effect/tsgo`\'s recommended preset.',
            ".oxlintrc.json",
          );
        }
        if (
          yield* fsSvc.exists(
            path.join(repoDir, "node_modules", "effect-config", "package.json"),
          )
        ) {
          for (const entry of extendsList) {
            if (
              (entry.startsWith("./node_modules/") ||
                entry.startsWith("node_modules/")) &&
              !(yield* fsSvc.exists(path.join(repoDir, entry)))
            ) {
              pushFinding(
                "oxlint-extends-missing-target",
                "error",
                `Oxlint extends entry "${entry}" does not exist on disk under node_modules. Extend "./node_modules/effect-config/oxlint/base.json" instead (it bundles @effect/tsgo's recommended preset).`,
                ".oxlintrc.json",
              );
            }
          }
        }
      }
    }
  } else if (hasTsgo || hasOxlint) {
    pushFinding(
      "oxlint-config-missing",
      "warn",
      "Oxlint / @effect/tsgo is installed, but .oxlintrc.json is missing.",
      ".oxlintrc.json",
    );
  }

  if (
    rootPkg.name !== "effect-config" &&
    (yield* fsSvc.exists(
      path.join(repoDir, "tools", "oxlint", "anti-slop", "index.ts"),
    ))
  ) {
    pushFinding(
      "oxlint-copied-anti-slop",
      "error",
      "Local vendored `tools/oxlint/anti-slop/` detected. Delete the local copy and extend `effect-config/oxlint/base.json` instead.",
      "tools/oxlint/anti-slop/index.ts",
    );
  }

  // 7. package.json scripts (`typecheck`, `lint`, `check`)
  const scripts = rootPkg.scripts;
  const scriptValues = Object.values(scripts);
  const hasCombinedScript = scriptValues.some(hasCombinedTypeCheck);
  const typecheckScript =
    scripts.typecheck ?? scripts["check:tsgo"] ?? scripts.check;
  const lintScript = scripts.lint ?? scripts["lint:ts"];
  const checkScript = scripts.check ?? scripts.verify;

  if (typecheckScript === undefined && !hasCombinedScript) {
    pushFinding(
      "scripts-missing-typecheck",
      "warn",
      'package.json is missing a `typecheck` script (recommended: `"effect-tsgo tsc --noEmit"` or single-pass `"effect-tsgo oxlint --type-aware --type-check"`).',
      "package.json",
    );
  } else if (
    hasTsgo &&
    !hasCombinedScript &&
    !scriptValues.some((script) => hasEffectTsgoCommand(script, "tsc"))
  ) {
    pushFinding(
      "scripts-no-effect-tsgo-tsc",
      "warn",
      "@effect/tsgo is installed, but no package.json script runs `effect-tsgo tsc` or `effect-tsgo oxlint --type-aware --type-check`.",
      "package.json",
    );
  }

  if (lintScript === undefined && !hasCombinedScript) {
    pushFinding(
      "scripts-missing-lint",
      "warn",
      'package.json is missing a `lint` script (recommended: `"effect-tsgo oxlint --type-aware"`).',
      "package.json",
    );
  } else if (
    hasTsgo &&
    hasOxlint &&
    !hasCombinedScript &&
    (lintScript === undefined || !hasEffectTsgoCommand(lintScript, "oxlint"))
  ) {
    pushFinding(
      "scripts-no-effect-tsgo-oxlint",
      "warn",
      "Both @effect/tsgo and oxlint are installed, but the lint script does not run `effect-tsgo oxlint`.",
      "package.json",
    );
  }

  if (checkScript === undefined) {
    pushFinding(
      "scripts-missing-check",
      "warn",
      "package.json is missing a combined `check` (or `verify`) script.",
      "package.json",
    );
  }

  if (hasTsgo) {
    const prepareScript = scripts.prepare;
    if (prepareScript === undefined) {
      pushFinding(
        "scripts-missing-prepare-tsgo-patch",
        "warn",
        "package.json is missing a `prepare` script running `effect-tsgo patch --typescript --oxlint` for TypeScript 7 editor support.",
        "package.json",
      );
    } else if (!hasEffectTsgoCommand(prepareScript, "patch")) {
      pushFinding(
        "scripts-prepare-no-tsgo-patch",
        "warn",
        'package.json `prepare` script does not run `effect-tsgo patch` (recommended: `"effect-tsgo patch --typescript --oxlint"`).',
        "package.json",
      );
    }
  }

  const usesPrettier =
    allDepsFlat.prettier !== undefined ||
    Object.values(scripts).some((script) => /\bprettier\b/u.test(script));
  if (usesPrettier) {
    pushFinding(
      "formatter-prettier-legacy",
      "warn",
      'Repository still references `prettier`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`).',
      "package.json",
    );
  }

  const hasOxfmtConfig = yield* fsSvc.exists(
    path.join(repoDir, ".oxfmtrc.json"),
  );
  const usesOxfmt =
    allDepsFlat.oxfmt !== undefined ||
    Object.values(scripts).some((script) => /\boxfmt\b/u.test(script)) ||
    hasOxfmtConfig;
  if (usesOxfmt) {
    pushFinding(
      "formatter-oxfmt-legacy",
      "warn",
      'Repository still references `oxfmt`. Migrate to built-in `bun fmt` (`[fmt] printWidth = 80` in `bunfig.toml`, `"format": "bun fmt"`, `"format:check": "bun fmt --check"`) and remove `oxfmt` and `.oxfmtrc.json`.',
      hasOxfmtConfig ? ".oxfmtrc.json" : "package.json",
    );
  }

  const formatCheckScript = scripts["format:check"];
  if (formatCheckScript === undefined) {
    pushFinding(
      "scripts-missing-format-check",
      "warn",
      'package.json is missing a `format:check` script (recommended: `"bun fmt --check"`).',
      "package.json",
    );
  }

  // 8. .gitignore check when alchemy or .env.example is present
  const hasAlchemy =
    allDepsFlat.alchemy !== undefined ||
    Object.keys(allDepsFlat).some((dep) => dep.startsWith("@alchemy.run/"));

  // 7b. .vscode/settings.json TS 7 editor configuration
  if (hasTsgo) {
    const repoVscodePath = path.join(repoDir, ".vscode", "settings.json");
    const parentVscodePath = path.join(parentDir, ".vscode", "settings.json");
    const vscodeSettingsPath = (yield* fsSvc.exists(repoVscodePath))
      ? repoVscodePath
      : parentHasGit && (yield* fsSvc.exists(parentVscodePath))
        ? parentVscodePath
        : undefined;

    if (vscodeSettingsPath === undefined) {
      pushFinding(
        "vscode-ts7-settings-missing",
        "warn",
        'Missing `.vscode/settings.json` configuring TypeScript 7 (`"js/ts.experimental.useTsgo": true` and `"js/ts.tsdk.path": "./node_modules/typescript/bin"`). Copy from `effect-config/vscode/settings.json`.',
        ".vscode/settings.json",
      );
    } else {
      const vscodeResult = yield* readJsoncFile(vscodeSettingsPath).pipe(
        Effect.map((value) => Result.succeed(value)),
        Effect.catchTag("DoctorFsError", (error) =>
          Effect.succeed(Result.fail(error.message)),
        ),
      );
      if (Result.isFailure(vscodeResult) || !isRecord(vscodeResult.success)) {
        pushFinding(
          "vscode-ts7-settings-invalid",
          "warn",
          Result.isFailure(vscodeResult)
            ? vscodeResult.failure
            : ".vscode/settings.json root must be a JSON object.",
          ".vscode/settings.json",
        );
      } else {
        const settings = vscodeResult.success;
        const missingKeys: Array<string> = [];
        if (settings["js/ts.experimental.useTsgo"] !== true) {
          missingKeys.push('"js/ts.experimental.useTsgo": true');
        }
        const tsdkPath = settings["js/ts.tsdk.path"];
        if (
          !Predicate.isString(tsdkPath) ||
          !tsdkPath.includes("typescript/bin")
        ) {
          missingKeys.push(
            '"js/ts.tsdk.path": "./node_modules/typescript/bin"',
          );
        }
        if (missingKeys.length > 0) {
          pushFinding(
            "vscode-ts7-settings-incomplete",
            "warn",
            `.vscode/settings.json is missing TypeScript 7 editor setting(s): ${missingKeys.join(", ")}.`,
            ".vscode/settings.json",
          );
        }
      }
    }
  }
  const hasEnvExample =
    (yield* fsSvc.exists(path.join(repoDir, ".env.example"))) ||
    (parentHasGit &&
      (yield* fsSvc.exists(path.join(parentDir, ".env.example"))));

  if (hasAlchemy || hasEnvExample) {
    const gitignoreCandidates = [path.join(repoDir, ".gitignore")];
    if (parentHasGit) {
      gitignoreCandidates.push(path.join(parentDir, ".gitignore"));
    }
    let combinedGitignore = "";
    for (const candidate of gitignoreCandidates) {
      if (yield* fsSvc.exists(candidate)) {
        const text = yield* fsSvc
          .readText(candidate)
          .pipe(Effect.orElseSucceed(() => ""));
        combinedGitignore += `\n${text}`;
      }
    }

    if (!gitignoreHasPattern(combinedGitignore, "env")) {
      pushFinding(
        "gitignore-missing-env",
        "error",
        "Repository uses Alchemy or .env.example, but .gitignore does not ignore `.env` / `.env.*`.",
        ".gitignore",
      );
    }
    if (hasAlchemy && !gitignoreHasPattern(combinedGitignore, "alchemy")) {
      pushFinding(
        "gitignore-missing-alchemy",
        "error",
        "Repository uses Alchemy, but .gitignore does not ignore `.alchemy/`.",
        ".gitignore",
      );
    }
  }

  // 9. AGENTS.md pointer to node_modules/effect/AGENTS.md
  if (allDepsFlat.effect !== undefined) {
    const agentsPath = path.join(repoDir, "AGENTS.md");
    const parentAgentsPath = path.join(parentDir, "AGENTS.md");
    let agentsText = "";
    let hasAgents = false;
    if (yield* fsSvc.exists(agentsPath)) {
      hasAgents = true;
      agentsText = yield* fsSvc
        .readText(agentsPath)
        .pipe(Effect.orElseSucceed(() => ""));
    } else if (parentHasGit && (yield* fsSvc.exists(parentAgentsPath))) {
      hasAgents = true;
      agentsText = yield* fsSvc
        .readText(parentAgentsPath)
        .pipe(Effect.orElseSucceed(() => ""));
    }

    if (!hasAgents || !agentsText.includes("node_modules/effect/AGENTS.md")) {
      pushFinding(
        "agents-md-missing-effect-pointer",
        "warn",
        "AGENTS.md is missing or does not point agents to `node_modules/effect/AGENTS.md`.",
        "AGENTS.md",
      );
    }

    if (hasAgents && RETIRED_EFFECT_UI_AGENTS_MD_RE.test(agentsText)) {
      pushFinding(
        "agents-md-retired-effect-ui-pointer",
        "error",
        "AGENTS.md points to a retired `node_modules/@effect/ui*/AGENTS.md` path (merged into effect@4.2.0). Point agents to `node_modules/effect/AGENTS.md` instead.",
        "AGENTS.md",
      );
    }
  }

  // 10. Untyped JavaScript test files in tests/ or test/
  const untypedJsTests = yield* findUntypedJsTests(repoDir);
  if (untypedJsTests.length > 0) {
    const preview = untypedJsTests.slice(0, 3).join(", ");
    const suffix =
      untypedJsTests.length > 3
        ? ` (+${String(untypedJsTests.length - 3)} more)`
        : "";
    pushFinding(
      "untyped-js-tests",
      "error",
      `Found ${String(untypedJsTests.length)} untyped JS/MJS test file(s) (${preview}${suffix}) that bypass Oxlint's TypeScript rules. Migrate tests to strict TypeScript.`,
      untypedJsTests[0],
    );
  }

  // 11. CI workflow contract (.github/workflows/*.yml)
  const workflowsRoot = (yield* fsSvc.exists(
    path.join(repoDir, ".github", "workflows"),
  ))
    ? path.join(repoDir, ".github", "workflows")
    : parentHasGit
      ? path.join(parentDir, ".github", "workflows")
      : path.join(repoDir, ".github", "workflows");
  const emptyWfEntries: ReadonlyArray<string> = [];
  const workflowFiles = (yield* fsSvc
    .listDir(workflowsRoot)
    .pipe(Effect.orElseSucceed(() => emptyWfEntries))).filter((name) =>
    /\.(?:ya?ml)$/u.test(name),
  );

  const workflowJobNames: Array<string> = [];
  if (workflowFiles.length > 0) {
    let combinedWorkflowText = "";
    for (const wfName of workflowFiles) {
      const wfText = yield* fsSvc
        .readText(path.join(workflowsRoot, wfName))
        .pipe(Effect.orElseSucceed(() => ""));
      combinedWorkflowText += `\n${wfText}`;
      if (/\bpull_request\b|\bmerge_group\b/u.test(wfText)) {
        for (const jobName of extractWorkflowJobNames(wfText)) {
          workflowJobNames.push(jobName);
        }
      }
    }

    const expandedCiText = expandScriptCommands(combinedWorkflowText, scripts);
    const usesReusableVerify =
      /uses:\s*\S+\/\.github\/workflows\/effect-verify\.yml@/u.test(
        combinedWorkflowText,
      );
    const reusableDisablesFormat =
      usesReusableVerify && /run-format:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesAudit =
      usesReusableVerify && /run-audit:\s*false\b/u.test(combinedWorkflowText);
    const reusableDisablesActionlint =
      usesReusableVerify &&
      /run-actionlint:\s*false\b/u.test(combinedWorkflowText);
    const reusableEnablesFaults =
      usesReusableVerify && /run-faults:\s*true\b/u.test(combinedWorkflowText);

    const hasCombinedInCi = hasCombinedTypeCheck(expandedCiText);
    if (
      missingDirectToolchain.length > 0 &&
      !flaggedPartialToolchain &&
      /\beffect-tsgo\b/u.test(combinedWorkflowText)
    ) {
      pushFinding(
        "workspace-partial-bundled-toolchain",
        "error",
        `Workspace declares direct \`@effect/tsgo\` alongside \`effect-config\` without direct ${missingDirectToolchain.join(", ")} while a CI workflow runs bare \`effect-tsgo\`. Under Bun's isolated linker, direct \`@effect/tsgo\` shadows \`effect-config\`'s \`effect-tsgo\` bin wrapper in \`node_modules/.bin/\`. Remove direct \`@effect/tsgo\`, pin all five directly, or invoke \`effect-config tsgo\` in workflows.`,
        ".github/workflows",
      );
    }
    if (
      hasTsgo &&
      !usesReusableVerify &&
      !hasEffectTsgoCommand(expandedCiText, "tsc") &&
      !hasCombinedInCi
    ) {
      pushFinding(
        "ci-missing-effect-tsgo-tsc",
        "error",
        "@effect/tsgo is installed, but no CI workflow runs `effect-tsgo tsc` or `effect-tsgo oxlint --type-aware --type-check`.",
        ".github/workflows",
      );
    }

    if (
      hasOxlint &&
      !usesReusableVerify &&
      !hasEffectTsgoCommand(expandedCiText, "oxlint") &&
      !hasCombinedInCi
    ) {
      pushFinding(
        "ci-missing-oxlint",
        "error",
        "oxlint is installed, but no CI workflow runs `effect-tsgo oxlint`.",
        ".github/workflows",
      );
    }

    const hasFormatInCi =
      (usesReusableVerify && !reusableDisablesFormat) ||
      /\bbun\s+fmt\b/u.test(expandedCiText) ||
      /\bformat:check\b/u.test(combinedWorkflowText);
    if (!hasFormatInCi) {
      pushFinding(
        "ci-missing-format-check",
        "warn",
        "No CI workflow checks formatting (expected `bun fmt --check` / `bun run format:check`).",
        ".github/workflows",
      );
    }

    const hasAuditInCi =
      !isBunProject ||
      (usesReusableVerify && !reusableDisablesAudit) ||
      /\bbun\s+audit\b/u.test(expandedCiText);
    if (!hasAuditInCi) {
      pushFinding(
        "ci-missing-bun-audit",
        "warn",
        "No CI workflow runs `bun audit` to check locked dependencies for vulnerabilities.",
        ".github/workflows",
      );
    }

    const hasActionlintInCi =
      (usesReusableVerify && !reusableDisablesActionlint) ||
      /\bactionlint\b/u.test(expandedCiText);
    if (!hasActionlintInCi) {
      pushFinding(
        "ci-missing-actionlint",
        "warn",
        "No CI workflow runs `actionlint` to validate workflow files.",
        ".github/workflows",
      );
    }

    const allScriptsText = Object.entries(scripts)
      .map(([key, value]) => `${key}: ${value}`)
      .join("\n");
    const hasFaultChecks =
      reusableEnablesFaults ||
      /\b(verify:faults|check-design-faults|verify:mutations|plant\.py)\b/u.test(
        `${expandedCiText}\n${allScriptsText}`,
      );
    if (!hasFaultChecks) {
      pushFinding(
        "ci-missing-fault-checks",
        "warn",
        "Repository has no planted-error check (`verify:faults` or equivalent) proving its checks fail on broken code.",
        "package.json",
      );
    }
  } else if (hasOwnGit || parentHasGit) {
    pushFinding(
      "ci-workflow-missing",
      "warn",
      "Git repository has no `.github/workflows/*.yml` CI workflows.",
      ".github/workflows",
    );
  }

  // 11b. Production `bun install --production` without `--ignore-scripts` when `prepare` exists
  if (scripts.prepare !== undefined && scripts.prepare.trim().length > 0) {
    for (const dockerfilePath of repoDockerfiles) {
      const dfText = yield* fsSvc
        .readText(dockerfilePath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(dfText)) {
        const relFile = path.relative(repoDir, dockerfilePath);
        pushFinding(
          "production-install-missing-ignore-scripts",
          "error",
          `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`,
          relFile,
        );
      }
    }
    for (const wfName of workflowFiles) {
      const wfPath = path.join(workflowsRoot, wfName);
      const wfText = yield* fsSvc
        .readText(wfPath)
        .pipe(Effect.orElseSucceed(() => ""));
      if (findProductionBunInstallsWithoutIgnoreScripts(wfText)) {
        const relFile = path.relative(repoDir, wfPath);
        pushFinding(
          "production-install-missing-ignore-scripts",
          "error",
          `Production \`bun install\` in ${relFile} omits \`--ignore-scripts\`, so package.json \`prepare\` will fail when devDependencies are excluded.`,
          relFile,
        );
      }
    }
  }

  // 11c. Vite boundary enforcement (replaceable outer adapter only)
  const hasViteWebAppInDir = Effect.fn("hasViteWebAppInDir")(function* (
    pkg: PackageJsonInfo,
  ) {
    const pkgDir = path.dirname(pkg.filePath);
    const scan = pkgImportScans.get(pkg.filePath);
    if (scan?.viteConfigPath === undefined) {
      return false;
    }

    const depNames = [
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies),
    ];
    if (depNames.some((dep) => WEB_UI_FRAMEWORK_PACKAGES.has(dep))) {
      return true;
    }

    for (const htmlRel of WEB_INDEX_HTML_CANDIDATES) {
      if (yield* fsSvc.exists(path.join(pkgDir, htmlRel))) {
        return true;
      }
    }

    if (
      scan.viteConfigSpecifiers.some(
        (spec) =>
          isEffectUiSpecifier(spec) || isEffectUiDevtoolsSpecifier(spec),
      ) ||
      scan.sourceFiles.some((file) => file.specifiers.some(isEffectUiSpecifier))
    ) {
      return true;
    }

    return false;
  });

  for (const pkg of allPkgs) {
    const relPkgFile = path.relative(repoDir, pkg.filePath) || "package.json";
    const viteDeps = [
      ...Object.keys(pkg.dependencies),
      ...Object.keys(pkg.devDependencies),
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
        pushFinding(
          "vite-in-non-web-package",
          "error",
          `Package \`${pkg.name}\` declares Vite tooling (${viteDeps.join(", ")}) without a hosted web-app setup (requires \`vite.config.*\` plus \`effect/ui\`, a web UI framework, or \`index.html\`). Remove Vite and use \`Bun.build\` for CLIs, APIs, containers, and libraries.`,
          relPkgFile,
        );
      }
    }

    const scan = pkgImportScans.get(pkg.filePath);
    for (const file of scan?.sourceFiles ?? []) {
      const baseName = path.basename(file.fullPath);
      if (ALLOWED_VITE_ENTRY_BASENAME_RE.test(baseName)) {
        continue;
      }
      const leaked = file.specifiers.filter(isViteBoundarySpecifier);
      if (leaked.length > 0) {
        const relFile = path.relative(repoDir, file.fullPath);
        pushFinding(
          "vite-import-outside-entry",
          "error",
          `File \`${relFile}\` imports Vite-only module(s) (${leaked.join(", ")}) outside the thin Vite entry wrapper (\`entry.server.*\` or \`vite-entry.*\`). Move Vite wiring into the entry file or \`vite.config.*\` so application code stays bundler-agnostic.`,
          relFile,
        );
      }
    }
  }

  // 12. Optional live GitHub ruleset and required status check audit (--github)
  if (options?.github === true) {
    const githubSvcOption = yield* Effect.serviceOption(DoctorGitHub);
    if (Option.isSome(githubSvcOption)) {
      const rawRepoUrl =
        rootPkg.repositoryUrl ?? (yield* readGitOriginUrl(repoDir));
      const repoRef =
        rawRepoUrl !== undefined
          ? parseGitHubRepositoryUrl(rawRepoUrl)
          : undefined;
      if (repoRef === undefined) {
        pushFinding(
          "github-repository-url-missing",
          "warn",
          "Cannot audit GitHub rulesets because neither package.json `repository.url` nor `.git/config` origin URL could be parsed.",
          "package.json",
        );
      } else {
        const ghResult = yield* githubSvcOption.value
          .inspectDefaultBranchProtection(repoRef)
          .pipe(
            Effect.map((state) => Result.succeed(state)),
            Effect.catchTag("DoctorGitHubError", (err) =>
              Effect.succeed(Result.fail(err.message)),
            ),
          );
        if (Result.isFailure(ghResult)) {
          pushFinding(
            "github-audit-failed",
            "warn",
            `GitHub ruleset check failed for ${repoRef.owner}/${repoRef.repo}: ${ghResult.failure}`,
          );
        } else {
          const state = ghResult.success;
          if (!state.hasProtectionOrRuleset) {
            pushFinding(
              "github-ruleset-missing",
              "error",
              `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} has no active branch protection or ruleset.${state.note !== undefined ? ` ${state.note}` : ""}`,
            );
          } else {
            if (!state.requiresPullRequest) {
              pushFinding(
                "github-ruleset-no-pr-rule",
                "error",
                `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} does not require pull requests before merging.`,
              );
            }
            if (state.requiredStatusChecks.length === 0) {
              pushFinding(
                "github-ruleset-no-status-checks",
                "error",
                `Default branch \`${state.defaultBranch}\` on ${repoRef.owner}/${repoRef.repo} has no required status checks.`,
              );
            } else {
              const missingTsChecks = findMissingTypeScriptStatusChecks(
                state,
                workflowJobNames,
              );
              if (missingTsChecks.length > 0) {
                pushFinding(
                  "github-ruleset-missing-ts-check",
                  "error",
                  `GitHub required status checks on \`${state.defaultBranch}\` omit TypeScript/Effect CI job(s): ${missingTsChecks.join(", ")}.`,
                );
              }
            }
          }
        }
      }
    }
  }

  if (options?.docs === true) {
    const docFindings = yield* inspectRepoDocs(repoDir, {
      maxAgentsBytes: options.maxAgentsBytes,
      allowPublicGuides: options.allowPublicGuides,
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
    warnCount,
  } satisfies RepoSummary;
});

export interface InspectOptions {
  readonly strict?: boolean | undefined;
  readonly github?: boolean | undefined;
  readonly docs?: boolean | undefined;
  readonly maxAgentsBytes?: number | undefined;
  readonly allowPublicGuides?: boolean | undefined;
}

export const inspectRepositories = Effect.fn("inspectRepositories")(function* (
  dirs: ReadonlyArray<string>,
  options?: InspectOptions,
) {
  const targets = dirs.length > 0 ? dirs : ["."];
  const repos: Array<RepoSummary> = [];

  for (const dir of targets) {
    const summary = yield* inspectRepository(dir, {
      github: options?.github,
      docs: options?.docs,
      maxAgentsBytes: options?.maxAgentsBytes,
      allowPublicGuides: options?.allowPublicGuides,
    });
    repos.push(summary);
  }

  const crossRepoFindings: Array<Finding> = [];
  if (repos.length > 1) {
    const effectVerByRepo = new Map<string, Array<string>>();

    for (const repo of repos) {
      if (repo.effectVersion !== undefined) {
        const list = effectVerByRepo.get(repo.effectVersion) ?? [];
        list.push(repo.name);
        effectVerByRepo.set(repo.effectVersion, list);
      }
    }

    if (effectVerByRepo.size > 1) {
      const detail = [...effectVerByRepo.entries()]
        .map(([ver, names]) => `${ver}: ${names.join(", ")}`)
        .join(" | ");
      crossRepoFindings.push({
        code: "cross-repo-effect-version-drift",
        severity: "warn",
        message: `effect versions differ across repositories (${detail}).`,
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
  const exitCode = totalErrors > 0 || (strict && totalWarnings > 0) ? 1 : 0;

  return {
    repos,
    crossRepoFindings,
    totalErrors,
    totalWarnings,
    exitCode,
  } satisfies DoctorReport;
});
