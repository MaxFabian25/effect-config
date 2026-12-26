/** Reads the files of GitHub Actions workflows. */
import { Predicate, Result } from "effect";
import * as Yaml from "effect/encoding/Yaml";
import { evaluate } from "./github-expressions.ts";
import type { Scope, Value, Values } from "./github-expressions.ts";
import { isRecord } from "./package-names.ts";

export type Fields = Readonly<Record<string, unknown>>;

/** These workflows take `CI_RUNNER` unless the caller names a runner. */
export const SHARED_WORKFLOW_RE =
  /^MaxFabian25\/effect-config\/\.github\/workflows\/(effect-verify|run-tests)(?:-pairs)?\.yml@/iu;
export const LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/([^/@]+)$/u;

export const asFields = (value: unknown): Fields =>
  isRecord(value) ? value : {};
export const asList = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

export function readYaml(text: string): Fields | undefined {
  const parsed = Yaml.parse(text);
  return Result.isSuccess(parsed) && isRecord(parsed.success)
    ? parsed.success
    : undefined;
}

/** Each workflow that can be read, by the name of its file. */
export const readWorkflows = (
  texts: ReadonlyMap<string, string>,
): ReadonlyMap<string, Fields> =>
  new Map(
    [...texts].flatMap(([file, text]) => {
      const workflow = readYaml(text);
      return workflow === undefined ? [] : [[file, workflow] as const];
    }),
  );

/** The events that start a workflow, with their settings. */
export function readEvents(on: unknown): Fields {
  const names = Predicate.isString(on)
    ? [on]
    : asList(on).filter(Predicate.isString);
  return names.length === 0
    ? asFields(on)
    : Object.fromEntries(names.map((name) => [name, null]));
}

/** The values of the inputs that a workflow or an action declares. */
export const readInputs = (
  declared: unknown,
  passed: unknown,
  scope: Scope,
  fallback: (input: Fields) => ReadonlyArray<Value>,
): Values => {
  const given = new Map(
    Object.entries(asFields(passed)).map(
      ([name, value]) => [name.toLowerCase(), value] as const,
    ),
  );
  return new Map(
    Object.entries(asFields(declared)).map(([name, input]) => {
      const key = name.toLowerCase();
      return [
        key,
        given.has(key)
          ? evaluate(given.get(key), scope)
          : fallback(asFields(input)),
      ] as const;
    }),
  );
};

/** What GitHub takes for an input that nobody passes. */
export function defaultOf(input: Fields): unknown {
  const { default: value, type } = input;
  if (value !== undefined && value !== null) return value;
  if (type === "boolean") return false;
  return type === "number" ? 0 : "";
}
