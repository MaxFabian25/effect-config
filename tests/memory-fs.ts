import * as path from "node:path";
import { Effect } from "effect";
import { DoctorFileSystem, DoctorFsError } from "../src/fs.ts";

export function makeMemoryFs(files: Readonly<Record<string, string>>) {
  const normalized = new Map<string, string>();
  for (const [key, value] of Object.entries(files)) {
    normalized.set(path.resolve(key), value);
  }

  return DoctorFileSystem.of({
    exists: (filePath) => {
      const resolved = path.resolve(filePath);
      if (normalized.has(resolved)) return Effect.succeed(true);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      for (const key of normalized.keys()) {
        if (key.startsWith(prefix)) return Effect.succeed(true);
      }
      return Effect.succeed(false);
    },
    readText: (filePath) => {
      const resolved = path.resolve(filePath);
      const content = normalized.get(resolved);
      if (content === undefined) {
        return new DoctorFsError({ path: resolved, message: "ENOENT" });
      }
      return Effect.succeed(content);
    },
    listDir: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const entries = new Set<string>();
      for (const fileKey of normalized.keys()) {
        if (fileKey.startsWith(prefix)) {
          const rest = fileKey.slice(prefix.length);
          const first = rest.split(path.sep)[0];
          if (first !== undefined && first.length > 0) entries.add(first);
        }
      }
      if (entries.size === 0) {
        return new DoctorFsError({ path: resolved, message: "ENOENT" });
      }
      return Effect.succeed([...entries]);
    },
    readDirEntries: (dirPath) => {
      const resolved = path.resolve(dirPath);
      const prefix = resolved.endsWith(path.sep)
        ? resolved
        : `${resolved}${path.sep}`;
      const entryMap = new Map<string, boolean>();
      for (const fileKey of normalized.keys()) {
        if (fileKey.startsWith(prefix)) {
          const rest = fileKey.slice(prefix.length);
          const parts = rest.split(path.sep);
          const first = parts[0];
          if (first !== undefined && first.length > 0) {
            const isDir = parts.length > 1;
            const prev = entryMap.get(first);
            entryMap.set(first, prev === true || isDir);
          }
        }
      }
      if (entryMap.size === 0) {
        return new DoctorFsError({ path: resolved, message: "ENOENT" });
      }
      return Effect.succeed(
        [...entryMap.entries()].map(([name, isDirectory]) => ({
          name,
          isDirectory,
          isSymbolicLink: false,
        })),
      );
    },
    gitFiles: () => Effect.undefined,
    resolve: (...segments) => path.resolve(...segments),
  });
}
