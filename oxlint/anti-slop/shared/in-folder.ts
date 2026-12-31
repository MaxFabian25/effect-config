import * as path from "node:path";

/** `scripts` for `./scripts/`, and an empty text for the whole repository, `.` */
const plainFolder = (folder: string): string =>
  path.posix
    .normalize(folder.replaceAll("\\", "/"))
    .replace(/^\/+|\/+$/gu, "")
    .replace(/^\.$/u, "");

/**
 * The first of `folders` that holds `filename`, at the top of the repository at
 * `cwd` or deeper, as `src` holds `packages/a/src/b.ts`.
 */
export function folderAround(
  cwd: string,
  filename: string,
  folders: ReadonlyArray<string>,
): string | undefined {
  const relative = (
    cwd.length > 0 && path.isAbsolute(filename)
      ? path.relative(cwd, filename)
      : filename
  ).replaceAll("\\", "/");
  if (relative.startsWith("../")) return undefined;
  return folders.find((folder) => {
    const plain = plainFolder(folder);
    return plain === "" || `/${relative}`.includes(`/${plain}/`);
  });
}

/** Whether `filename` is inside a `src` folder of the repository at `cwd`. */
export const isInSrc = (cwd: string, filename: string): boolean =>
  folderAround(cwd, filename, ["src"]) !== undefined;
