/** Reads the JUnit report of Bun or Vitest: which test files passed, which failed and which left a test out. */
import * as path from "node:path";
import { Result } from "effect";

export interface FileResults {
  /** Without a failure. */
  readonly passed: ReadonlySet<string>;
  readonly failed: ReadonlySet<string>;
  /** With a skipped test or without any test, perhaps because this machine lacks what they need. */
  readonly incomplete: ReadonlySet<string>;
}

const TAG =
  /<(\/?)(testsuites?|testcase|failure|error|skipped)\b((?:\s+[\w:.-]+="[^"]*")*)\s*(\/?)>/gu;
const ENTITIES: Readonly<Record<string, string>> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
};

function attribute(attributes: string, name: string): string | undefined {
  return [...attributes.matchAll(/\s([\w:.-]+)="([^"]*)"/gu)]
    .find(([, key]) => key === name)?.[2]
    ?.replaceAll(/&(?:amp|lt|gt|quot|apos);/gu, (one) => ENTITIES[one] ?? one);
}

/** The failed tests that an opening tag counts, which also shows a failure whose own tag is missing. */
const failures = (attributes: string): number =>
  Number(attribute(attributes, "failures") ?? 0) +
  Number(attribute(attributes, "errors") ?? 0);

/**
 * Bun names the file on each suite and test. Vitest gives each file one suite
 * with the path as its name. A report without its end says nothing, because
 * the runner stopped while it wrote. The results name each file as Git does,
 * with `/` on Windows too.
 */
export function readJunit(
  text: string,
  cwd: string,
  { isAbsolute, relative, sep }: path.PlatformPath = path,
): Result.Result<FileResults, string> {
  const xml = text.replaceAll(/<!\[CDATA\[.*?\]\]>/gsu, "");
  if (!/<\/testsuites>\s*$|<testsuites\b[^>]*\/>\s*$/u.test(xml)) {
    return Result.fail("the report of the tests has no end");
  }
  const seen = new Set<string>();
  const failed = new Set<string>();
  const skipped = new Set<string>();
  const tested = new Set<string>();
  const open: Array<string | undefined> = [];
  let total = 0;
  for (const [, closes, tag = "", attributes = "", empty] of xml.matchAll(
    TAG,
  )) {
    if (tag === "testsuites") {
      total += failures(attributes);
      continue;
    }
    if (closes) {
      if (tag === "testsuite") open.pop();
      continue;
    }
    const around = open.at(-1);
    if (tag === "failure" || tag === "error" || tag === "skipped") {
      if (around !== undefined) {
        (tag === "skipped" ? skipped : failed).add(around);
      }
      continue;
    }
    const named =
      attribute(attributes, "file") ??
      around ??
      (tag === "testsuite" ? attribute(attributes, "name") : undefined);
    const file =
      named === undefined
        ? undefined
        : path.posix.normalize(
            (isAbsolute(named) ? relative(cwd, named) : named).replaceAll(
              sep,
              "/",
            ),
          );
    if (file !== undefined) {
      seen.add(file);
      if (tag === "testcase") tested.add(file);
      if (tag === "testsuite" && failures(attributes) > 0) failed.add(file);
    }
    if (tag === "testsuite" && !empty) open.push(file);
  }
  if (total > 0 && failed.size === 0) {
    return Result.fail(
      `the report of the tests counts ${total} failure(s) and names no file`,
    );
  }
  return Result.succeed({
    passed: new Set([...seen].filter((file) => !failed.has(file))),
    failed,
    incomplete: skipped.union(seen.difference(tested)),
  });
}
