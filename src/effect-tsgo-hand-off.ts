import type { SpawnSyncReturns } from "node:child_process";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitEnvironment } from "./git-env.ts";

type Command = readonly [program: string, ...args: ReadonlyArray<string>];

/** A run that reads a whole project, unless every target turns out to be a file. */
export interface ProjectRun {
  /** The paths that Oxlint is asked to lint. `tsc` always reads its project. */
  readonly targets: ReadonlyArray<string>;
  /** Everything in the arguments that could be a path, the targets included. */
  readonly mentions: ReadonlyArray<string>;
}

type Setting =
  | { readonly setting: "off" | "absent" }
  | { readonly setting: "malformed"; readonly problem: string }
  | { readonly setting: "present"; readonly command: Command };

export type Facts =
  | Exclude<Setting, { readonly setting: "present" }>
  | {
      readonly setting: "present";
      readonly command: Command;
      /** The mentions that exist on disk. */
      readonly existing: ReadonlyMap<string, "file" | "directory">;
      /** `node_modules` is a link, so the packages belong to another folder. */
      readonly linkedPackages: boolean;
      /** Git lists the current folder and every existing mention. */
      readonly listedByGit: boolean;
    };

export type Decision =
  | {
      readonly kind: "run-here";
      readonly reason:
        | "off"
        | "absent"
        | "names-only-files"
        | "absolute-path"
        | "linked-packages"
        | "not-listed-by-git";
    }
  | { readonly kind: "hand-off"; readonly argv: Command }
  | { readonly kind: "stop"; readonly problem: string };

// Besides help and version, these start a server, write files that a copy of the
// project would lose, or read files that Git ignores.
const LOCAL_TSC_OPTIONS = new Set(
  "watch w version v help h ? all init showconfig lsp api".split(" "),
);
const LOCAL_OXLINT_OPTIONS = new Set(
  "--help -h --version -V --lsp --init --fix --fix-suggestions --fix-dangerously --no-ignore".split(
    " ",
  ),
);
const OXLINT_OPTIONS_WITH_VALUE = new Set(
  "-c --config --tsconfig -A --allow -W --warn -D --deny --ignore-path --ignore-pattern --max-warnings -f --format --debug --threads --report-unused-disable-directives-severity".split(
    " ",
  ),
);

function possiblePaths(args: ReadonlyArray<string>): ReadonlyArray<string> {
  return args
    .flatMap((arg) => {
      if (arg.startsWith("@")) return [arg, arg.slice(1)];
      if (!arg.startsWith("-")) return [arg];
      if (arg.includes("=")) return [arg.slice(arg.indexOf("=") + 1)];
      return arg.startsWith("--") ? [] : [arg.slice(2)];
    })
    .filter((candidate) => candidate.length > 0);
}

/** The project run that `args` ask for, or undefined for any other command. */
export function parseProjectRun(
  args: ReadonlyArray<string>,
): ProjectRun | undefined {
  const [tool = "", ...rest] = args;
  if (tool === "tsc" || tool.startsWith("tsc@")) {
    // tsc takes one dash or two, and capitals make no difference.
    const options = rest.map((arg) =>
      arg.startsWith("-") ? arg.replace(/^--?/u, "").toLowerCase() : undefined,
    );
    const noEmit = options.lastIndexOf("noemit");
    const writes = noEmit === -1 || rest[noEmit + 1]?.toLowerCase() === "false";
    const local = options.some(
      (option) => option !== undefined && LOCAL_TSC_OPTIONS.has(option),
    );
    return writes || local
      ? undefined
      : { targets: [], mentions: possiblePaths(rest) };
  }
  if (tool !== "oxlint") return undefined;

  const targets: Array<string> = [];
  let typeAware = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i] ?? "";
    const [option = ""] = arg.split("=", 1);
    if (LOCAL_OXLINT_OPTIONS.has(option)) return undefined;
    if (arg === "--type-aware" || arg === "--type-check") typeAware = true;
    else if (OXLINT_OPTIONS_WITH_VALUE.has(arg)) i += 1;
    else if (!arg.startsWith("-")) targets.push(arg);
  }
  return typeAware ? { targets, mentions: possiblePaths(rest) } : undefined;
}

export function decide(
  args: ReadonlyArray<string>,
  run: ProjectRun,
  facts: Facts,
): Decision {
  if (facts.setting === "malformed") {
    return { kind: "stop", problem: facts.problem };
  }
  if (facts.setting !== "present") {
    return { kind: "run-here", reason: facts.setting };
  }
  const { existing } = facts;
  if (
    run.targets.length > 0 &&
    run.targets.every((target) => existing.get(target) === "file")
  ) {
    return { kind: "run-here", reason: "names-only-files" };
  }
  if ([...existing.keys()].some((mention) => path.isAbsolute(mention))) {
    return { kind: "run-here", reason: "absolute-path" };
  }
  if (facts.linkedPackages) {
    return { kind: "run-here", reason: "linked-packages" };
  }
  if (!facts.listedByGit) {
    return { kind: "run-here", reason: "not-listed-by-git" };
  }
  return {
    kind: "hand-off",
    argv: [...facts.command, "effect-tsgo", ...args],
  };
}

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function settingFile(env: NodeJS.ProcessEnv): string {
  const configHome =
    env["XDG_CONFIG_HOME"] || path.join(os.homedir(), ".config");
  return path.join(configHome, "effect-config", "hand-off.json");
}

function isWord(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function readSetting(env: NodeJS.ProcessEnv): Setting {
  if (env["EFFECT_CONFIG_HAND_OFF"] === "off") return { setting: "off" };
  const file = settingFile(env);
  let content: unknown;
  try {
    // oxlint-disable-next-line anti-slop/no-raw-json-parse -- This command starts without Effect, and the lines below check the value
    content = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return errorCode(error) === "ENOENT"
      ? { setting: "absent" }
      : {
          setting: "malformed",
          problem: `effect-tsgo can't read ${file}: ${String(error)}`,
        };
  }
  const command: unknown =
    typeof content === "object" && content !== null && "command" in content
      ? content.command
      : undefined;
  if (Array.isArray(command) && command.every(isWord)) {
    const [program, ...args] = command;
    if (program !== undefined) {
      return { setting: "present", command: [program, ...args] };
    }
  }
  return {
    setting: "malformed",
    problem: `effect-tsgo can't use ${file}: "command" must be a list with at least one text, and no text may be empty.`,
  };
}

/** Whether a folder from `cwd` up to the top of its worktree links its packages. */
function linksPackages(cwd: string): boolean {
  for (let folder = cwd; ; folder = path.dirname(folder)) {
    const packages = path.join(folder, "node_modules");
    if (fs.lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink()) {
      return true;
    }
    if (
      folder === path.dirname(folder) ||
      fs.existsSync(path.join(folder, ".git"))
    ) {
      return false;
    }
  }
}

/** Fails for a path that is ignored, outside the worktree or an empty folder. */
function listsAll(
  cwd: string,
  env: NodeJS.ProcessEnv,
  paths: ReadonlyArray<string>,
): boolean {
  const listed = spawnSync(
    "git",
    [
      "--literal-pathspecs",
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "--error-unmatch",
      "--",
      ...paths,
    ],
    { cwd, env: gitEnvironment(env), stdio: "ignore" },
  );
  return listed.status === 0;
}

function readFacts(
  run: ProjectRun,
  env: NodeJS.ProcessEnv,
  cwd: string,
): Facts {
  const setting = readSetting(env);
  if (setting.setting !== "present") return setting;

  const existing = new Map<string, "file" | "directory">();
  const realPaths = [fs.realpathSync(cwd)];
  for (const mention of run.mentions) {
    const target = path.resolve(cwd, mention);
    const found = fs.statSync(target, { throwIfNoEntry: false });
    if (found === undefined) continue;
    existing.set(mention, found.isDirectory() ? "directory" : "file");
    realPaths.push(fs.realpathSync(target));
  }
  return {
    ...setting,
    existing,
    linkedPackages: linksPackages(cwd),
    listedByGit: listsAll(cwd, env, realPaths),
  };
}

/** The exit status of a finished child. A signal that ended it ends this process too. */
export function exitStatus(result: SpawnSyncReturns<Buffer>): number {
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.signal !== null) {
    process.kill(process.pid, result.signal);
  }
  return result.status ?? 1;
}

/**
 * Runs a whole-project check through the command in this computer's setting.
 * Returns its exit status, or undefined when the check has to run here.
 */
export function runHandedOff(options: {
  readonly args: ReadonlyArray<string>;
  readonly env: NodeJS.ProcessEnv;
  readonly cwd: string;
}): number | undefined {
  const { args, env, cwd } = options;
  const run = parseProjectRun(args);
  if (run === undefined) return undefined;

  const decision = decide(args, run, readFacts(run, env, cwd));
  if (decision.kind === "run-here") return undefined;
  if (decision.kind === "stop") {
    process.stderr.write(`${decision.problem}\n`);
    return 1;
  }

  const [program, ...rest] = decision.argv;
  const result = spawnSync(program, rest, {
    cwd,
    env: { ...env, EFFECT_CONFIG_HAND_OFF: "off" },
    stdio: "inherit",
  });
  if (errorCode(result.error) === "ENOENT") {
    process.stderr.write(
      `effect-tsgo runs here, because "${program}" from ${settingFile(env)} isn't installed.\n`,
    );
    return undefined;
  }
  return exitStatus(result);
}
