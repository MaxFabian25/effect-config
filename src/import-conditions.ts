/**
 * Which conditions of `exports` and `imports` in a `package.json` hold together, and where an
 * entry then leads.
 */
import { isRecord } from "./package-names.ts";

/** A running program stops at a target that it can't use. TypeScript skips one without types. */
export type Reader = "program" | "types";

/** One set of conditions that a tool can set for a whole program. */
export interface Environment {
  readonly reader: Reader;
  /** All that hold, except `default`, `import` and `require`. */
  readonly conditions: ReadonlySet<string>;
  /** Whether an `import` statement runs as `require`, as after a build to CommonJS. */
  readonly isCompiled: boolean;
}

/**
 * What the runtimes and bundlers set of these names. `worker` is a worker in a bundle for the
 * browser, and `workerd` is Cloudflare. A name that isn't here may be a platform too, so it never
 * holds together with these, unless an entry nests the two.
 */
const PLATFORMS: ReadonlyArray<ReadonlyArray<string>> = [
  [],
  ["node"],
  ["node", "module"],
  ["node", "node-addons", "module-sync"],
  ["bun", "node", "node-addons", "module-sync"],
  ["deno", "node"],
  ["browser"],
  ["browser", "module"],
  ["browser", "worker"],
  ["browser", "worker", "module"],
  ["browser", "worker", "workerd"],
];
const PLATFORM_NAMES = new Set<string>(PLATFORMS.flat());

/** People add these to any platform. Two names of one list never hold together. */
const ADDED: ReadonlyArray<ReadonlyArray<string>> = [
  ["source"],
  ["react-server"],
  ["development", "production"],
];
const ADDED_NAMES = new Set<string>(ADDED.flat());

const TYPES_RE = /^types(?:@|$)/u;

/** The major and minor version of TypeScript that this package brings along. */
export const TYPESCRIPT_VERSION = [7, 1] as const;

const COMPARATOR_RE =
  /(?<sign>[<>]=?|[=~^])?\s*v?(?<version>[\d*x]+(?:\.[\d*x]+)*)/gu;

/** Whether the range in `types@range` holds for that version. One in another form doesn't. */
export function isTypesVersion(range: string): boolean {
  const [major, minor] = TYPESCRIPT_VERSION;
  return range.split("||").some((part) => {
    if (part.replaceAll(COMPARATOR_RE, "").trim() !== "") return false;
    return [...part.matchAll(COMPARATOR_RE)].every(({ groups }) => {
      const given = (groups?.["version"] ?? "").split(".").map(Number);
      const [wantedMajor = Number.NaN, wantedMinor = Number.NaN] = given;
      if (Number.isNaN(wantedMajor)) return true;
      const order =
        major - wantedMajor ||
        (Number.isNaN(wantedMinor) ? 0 : minor - wantedMinor);
      switch (groups?.["sign"]) {
        case ">":
          return order > 0;
        case ">=":
          return order >= 0;
        case "<":
          return order < 0;
        case "<=":
          return order <= 0;
        case "^":
          return major === wantedMajor && order >= 0;
        case undefined:
        default:
          return order === 0;
      }
    });
  });
}

/**
 * Where `entry` leads, in the order of the file: the first condition that holds counts, and so
 * does a `null` under it. `visit` returns undefined for a target that the reader skips, and
 * `null` for one where the lookup fails. In an array, a running program goes on after `null`.
 */
export function walkEntry<A>(
  entry: unknown,
  reader: Reader,
  holds: (condition: string) => boolean,
  visit: (target: string) => A | null | undefined,
): A | null | undefined {
  if (typeof entry === "string") return visit(entry);
  if (Array.isArray(entry)) {
    const isTypes = reader === "types";
    let last: null | undefined =
      entry.length === 0 && !isTypes ? null : undefined;
    for (const item of entry) {
      const found = walkEntry(item, reader, holds, visit);
      if (found === undefined) last = undefined;
      else if (found === null && !isTypes) last = null;
      else return found;
    }
    return last;
  }
  if (!isRecord(entry)) return null;
  for (const [condition, inner] of Object.entries(entry)) {
    if (condition !== "default" && !holds(condition)) continue;
    const found = walkEntry(inner, reader, holds, visit);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** The conditions on the way to each end of `entry`, except `default`. */
export function conditionChains(
  entry: unknown,
  chain: ReadonlyArray<string> = [],
): ReadonlyArray<ReadonlyArray<string>> {
  if (Array.isArray(entry) && entry.length > 0) {
    return entry.flatMap((item) => conditionChains(item, chain));
  }
  if (!isRecord(entry)) return [chain];
  return Object.entries(entry).flatMap(([condition, inner]) =>
    conditionChains(
      inner,
      condition === "default" ? chain : [...chain, condition],
    ),
  );
}

/** Each way to take one option from every list. */
function combine(
  lists: ReadonlyArray<ReadonlyArray<ReadonlyArray<string>>>,
): ReadonlyArray<ReadonlyArray<string>> {
  let found: ReadonlyArray<ReadonlyArray<string>> = [[]];
  for (const options of lists) {
    found = found.flatMap((names) =>
      options.map((option) => [...names, ...option]),
    );
  }
  return found;
}

/**
 * Every environment that can lead one of these entries elsewhere. Only sets that a real tool is
 * known to set count, so that no cycle joins files that never load together.
 */
export function findEnvironments(
  chains: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<Environment> {
  const used = new Set(chains.flat());
  const onlyUsed = (names: ReadonlyArray<string>) =>
    names.filter((name) => used.has(name));
  const isUnknown = (name: string) =>
    !PLATFORM_NAMES.has(name) &&
    !ADDED_NAMES.has(name) &&
    !TYPES_RE.test(name) &&
    name !== "import" &&
    name !== "require";

  const platforms = [
    ...PLATFORMS,
    ...[...used].filter(isUnknown).map((name) => [name]),
    // Names that one entry nests hold together, as far as a tool can set those that are known.
    ...chains
      .filter((chain) => chain.some(isUnknown))
      .map((chain) =>
        chain.filter((name) => isUnknown(name) || PLATFORM_NAMES.has(name)),
      )
      .filter((chain) =>
        PLATFORMS.some((names) =>
          chain.every((name) => isUnknown(name) || names.includes(name)),
        ),
      ),
  ].map(onlyUsed);
  const added = ADDED.map((names) => [
    [],
    ...onlyUsed(names).map((name) => [name]),
  ]);
  const types = [...used].filter(
    (name) =>
      name === "types" ||
      (TYPES_RE.test(name) && isTypesVersion(name.slice("types@".length))),
  );

  const sets = [
    ...combine([platforms, ...added]).map((names) => ({
      reader: "program" as const,
      names,
    })),
    ...[[], onlyUsed(["node"])].map((names) => ({
      reader: "types" as const,
      names: [...types, ...names],
    })),
  ];
  const byKey = new Map<string, Environment>();
  const isSplit = used.has("import") || used.has("require");
  for (const { reader, names } of sets) {
    for (const isCompiled of isSplit ? [false, true] : [false]) {
      const conditions = new Set(names.toSorted((a, b) => a.localeCompare(b)));
      const key = [reader, String(isCompiled), ...conditions].join(" ");
      byKey.set(key, { reader, conditions, isCompiled });
    }
  }
  return [...byKey.values()];
}
