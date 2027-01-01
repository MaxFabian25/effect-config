/** Looks up a name in `exports` or `imports` of a `package.json`, and in `paths`. */
import { Predicate } from "effect";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Predicate.isObject(value) && !Array.isArray(value);
}

/** Node and TypeScript take the first of these that an entry names. */
const CONDITIONS = new Set<string>(["node", "types", "import", "default"]);
/** These mostly name the source. Bundlers build a package from `source`. */
const SOURCE_CONDITIONS = new Set<string>(["bun", "source"]);

/** Every file that an entry of `exports` or `imports` can lead to, the likeliest first. */
export function allTargets(entry: unknown): ReadonlyArray<string> {
  if (Predicate.isString(entry)) return [entry];
  if (Array.isArray(entry)) return entry.flatMap(allTargets);
  if (!isRecord(entry)) return [];
  const rank = (key: string) =>
    SOURCE_CONDITIONS.has(key) ? 0 : CONDITIONS.has(key) ? 1 : 2;
  return Object.keys(entry)
    .toSorted((a, b) => rank(a) - rank(b))
    .flatMap((key) => allTargets(entry[key]));
}

/**
 * The pattern that TypeScript and Bun pick for a name, and what its `*` stands for. A
 * pattern without `*` comes first, then the one with the longest text before it.
 */
export function matchPattern(
  patterns: Iterable<string>,
  specifier: string,
): { readonly pattern: string; readonly matched: string } | undefined {
  let best: { pattern: string; matched: string; star: number } | undefined;
  for (const pattern of patterns) {
    if (pattern === specifier) return { pattern, matched: "" };
    const star = pattern.indexOf("*");
    const suffix = pattern.slice(star + 1);
    if (
      star === -1 ||
      star <= (best?.star ?? -1) ||
      specifier.length < pattern.length - 1 ||
      !specifier.startsWith(pattern.slice(0, star)) ||
      !specifier.endsWith(suffix)
    ) {
      continue;
    }
    const matched = specifier.slice(star, specifier.length - suffix.length);
    best = { pattern, matched, star };
  }
  return best;
}

/** The entries of `exports` by their path, where a package can also name just one. */
export function exportEntries(raw: unknown): Record<string, unknown> {
  const hasPaths =
    isRecord(raw) && Object.keys(raw).some((key) => key.startsWith("."));
  return hasPaths ? raw : { ".": raw };
}

/** The entry of `exports` or `imports` that counts for `key`, and how to fill in its `*`. */
export function lookUp(entries: Record<string, unknown>, key: string) {
  // Of two patterns with the same text before `*`, the longer one counts here, unlike in `paths`.
  const patterns = Object.keys(entries).toSorted((a, b) => b.length - a.length);
  const match = matchPattern(patterns, key);
  return {
    entry: match && entries[match.pattern],
    fill: (target: string) =>
      target.replaceAll("*", () => match?.matched ?? ""),
  };
}

/** Every file or package that `key` can lead to by the entries of `exports` or `imports`. */
export function targetsOf(
  entries: Record<string, unknown>,
  key: string,
): ReadonlyArray<string> {
  const { entry, fill } = lookUp(entries, key);
  return allTargets(entry).map(fill);
}
