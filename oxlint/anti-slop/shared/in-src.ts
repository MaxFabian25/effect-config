import * as path from "node:path";

/** Whether `filename` is inside a `src` folder of the repository at `cwd`. */
export function isInSrc(cwd: string, filename: string): boolean {
  const relative = (
    cwd.length > 0 && path.isAbsolute(filename)
      ? path.relative(cwd, filename)
      : filename
  ).replaceAll("\\", "/");
  return (
    !relative.startsWith("../") &&
    (relative.startsWith("src/") || relative.includes("/src/"))
  );
}
