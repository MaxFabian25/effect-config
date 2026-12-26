/** The flags of npm, pnpm, Yarn and Bun, and where the command after them stands. */

export function baseName(word: string): string {
  return word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(/\.(?:exe|cmd)$/u, "");
}

export const FOLDER_FLAGS: ReadonlySet<string> = new Set([
  "--cwd",
  "--prefix",
  "--dir",
  "-C",
]);
/** Other flags that take the next word. */
const VALUE_FLAGS = new Set<string>([
  "--backend",
  "--cache",
  "--cache-dir",
  "--cache-folder",
  "--define",
  "--env-file",
  "--exclude",
  "--filter",
  "--from",
  "--include",
  "--jobs",
  "--linker",
  "--loader",
  "--loglevel",
  "--network-concurrency",
  "--network-timeout",
  "--omit",
  "--port",
  "--preload",
  "--registry",
  "--reporter",
  "--shell",
  "--store-dir",
  "--userconfig",
  "--workspace",
  "-F",
]);

export const takesNext = (flag: string, runner: string): boolean =>
  FOLDER_FLAGS.has(flag) ||
  VALUE_FLAGS.has(flag) ||
  // `-w` names a workspace for npm. For pnpm, it stands for the root.
  (flag === "-w" && runner === "npm");

/** Where the command of a script runner stands, after the runner's own flags. */
export function findVerb(words: ReadonlyArray<string>, runner: number): number {
  const name = baseName(words[runner] ?? "");
  let at = runner + 1;
  for (let flag = words[at]; flag?.startsWith("-"); flag = words[at]) {
    at += takesNext(flag, name) ? 2 : 1;
  }
  return at;
}
