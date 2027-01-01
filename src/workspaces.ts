/** Finds the packages of a workspace through a `DoctorFileSystem`. */
import * as path from "node:path";
import { Effect } from "effect";
import * as Yaml from "effect/encoding/Yaml";
import { DoctorFileSystem, DoctorFsError } from "./fs.ts";
import type { DirEntry } from "./fs.ts";
import { isRecord } from "./package-names.ts";
import { getStringArray } from "./tsconfig.ts";

const GLOB_RE = /[*?[{(]/u;
/** These can stand for any number of folders. */
const DEEP_GLOB_RE = /\*\*|[{(]/u;
/** Build output, which can hold a copy of a `package.json`. */
const OUTPUT_FOLDERS = new Set<string>(["dist", "target", "coverage"]);

export function normPosix(p: string): string {
  return p.replaceAll("\\", "/").replace(/^\.\//u, "").replace(/\/+$/u, "");
}

/** The patterns in the `workspaces` of a `package.json`. */
export function readWorkspacePatterns(
  manifest: unknown,
): ReadonlyArray<string> {
  if (!isRecord(manifest)) return [];
  const raw = manifest["workspaces"];
  return getStringArray(isRecord(raw) ? raw["packages"] : raw);
}

/** The settings that pnpm reads from a file of its own, such as `packages`. */
export const readPnpmWorkspace = Effect.fn("readPnpmWorkspace")(function* (
  root: string,
) {
  const fsSvc = yield* DoctorFileSystem;
  const file = path.join(root, "pnpm-workspace.yaml");
  if (!(yield* fsSvc.exists(file))) return {};
  const settings = yield* Effect.fromResult(
    Yaml.parse(yield* fsSvc.readText(file)),
  ).pipe(
    Effect.mapError(
      ({ message }) =>
        new DoctorFsError({ path: file, message: `Invalid YAML: ${message}` }),
    ),
  );
  return isRecord(settings) ? settings : {};
});

/**
 * The folders with a `package.json` that the patterns name, from `root`. A pattern
 * after `!` takes folders out. `onPassedOver` gets each folder where nothing was found
 * because it has no `package.json`, is missing or can't be read.
 */
export const findWorkspaceFolders = Effect.fn("findWorkspaceFolders")(
  function* (
    root: string,
    patterns: ReadonlyArray<string>,
    onPassedOver: (folder: string) => void = () => undefined,
  ) {
    const fsSvc = yield* DoctorFileSystem;
    const given = patterns.map((pattern) => pattern.trim());
    const wanted = given
      .filter((pattern) => !pattern.startsWith("!"))
      .map(normPosix);
    const unwanted = given
      .filter((pattern) => pattern.startsWith("!"))
      .map((pattern) => normPosix(pattern.slice(1)));
    const fits = (folder: string, pattern: string) =>
      folder === pattern ||
      path.posix.matchesGlob(folder, pattern) ||
      // For Bun and npm, `packages/**` names `packages` too.
      (pattern.endsWith("/**") &&
        path.posix.matchesGlob(folder, pattern.slice(0, -3)));
    const found = new Set<string>();

    /** Goes `depth` folders down from `folder`. */
    const walk = (
      folder: string,
      pattern: string,
      depth: number,
    ): Effect.Effect<void> =>
      Effect.gen(function* () {
        // The root is no member of its own workspace.
        const isWanted =
          folder !== "" &&
          folder !== "." &&
          fits(folder, pattern) &&
          !unwanted.some((other) => fits(folder, other));
        const isPackage =
          isWanted &&
          (yield* fsSvc.exists(path.join(root, folder, "package.json")));
        if (isPackage) found.add(folder);
        const isPassedOver = isWanted && !isPackage;
        if (isPassedOver && depth === 0) onPassedOver(folder);
        if (depth === 0) return;
        const isDeep = depth === Number.POSITIVE_INFINITY;
        const noEntries: ReadonlyArray<DirEntry> = [];
        const entries = yield* fsSvc
          .readDirEntries(path.join(root, folder))
          .pipe(
            Effect.orElseSucceed(() => {
              onPassedOver(folder);
              return noEntries;
            }),
          );
        // It can be a link that leads nowhere.
        if (
          isPassedOver &&
          entries.some(({ name }) => name === "package.json")
        ) {
          onPassedOver(folder);
        }
        for (const { name, isDirectory, isSymbolicLink } of entries) {
          if (
            name === "node_modules" ||
            // Bun's `*` fits a hidden folder, and Node's doesn't.
            (name.startsWith(".") && !pattern.includes("/.")) ||
            (isDeep && OUTPUT_FOLDERS.has(name))
          ) {
            continue;
          }
          const inner = folder === "" ? name : `${folder}/${name}`;
          if (isDirectory) {
            yield* walk(inner, pattern, depth - 1);
          } else if (isSymbolicLink) {
            // Below a link, a search without an end could go round in circles.
            yield* walk(inner, pattern, isDeep ? 0 : depth - 1);
          }
        }
      });

    for (const pattern of wanted) {
      const parts = pattern.split("/");
      const glob = parts.findIndex((part) => GLOB_RE.test(part));
      const start = glob === -1 ? parts : parts.slice(0, glob);
      const depth = DEEP_GLOB_RE.test(pattern)
        ? Number.POSITIVE_INFINITY
        : parts.length - start.length;
      yield* walk(start.join("/"), pattern, depth);
    }
    return [...found].sort();
  },
);
