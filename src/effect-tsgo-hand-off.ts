import type { SpawnSyncReturns } from "node:child_process";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { gitEnvironment } from "./git-env.ts";

type Command = readonly [program: string, ...args: ReadonlyArray<string>];

/** A check of a whole project, in one of the forms that lose nothing when they run in a copy. */
interface ProjectCheck {
  /** `tsc` reads the project at a path. Oxlint lints the paths, unless they are all files. */
  readonly tool: "tsc" | "oxlint";
  readonly paths: ReadonlyArray<string>;
}

type Setting =
  | { readonly kind: "none" }
  | { readonly kind: "malformed"; readonly problem: string }
  | { readonly kind: "command"; readonly command: Command };

/**
 * Knows `tsc --noEmit [-p PATH]` and `oxlint --type-aware|--type-check [PATH...]`.
 * Returns undefined for every other form, because many options write files,
 * read a file of arguments or print paths, and new versions add more.
 */
export function parseProjectCheck(
  args: ReadonlyArray<string>,
): ProjectCheck | undefined {
  const [tool = "", ...rest] = args;
  const paths: Array<string> = [];
  let asked = false;
  if (tool === "tsc" || tool.startsWith("tsc@")) {
    for (let i = 0; i < rest.length; i += 1) {
      const next = rest[i + 1];
      if (rest[i] === "--noEmit") asked = true;
      else if (
        (rest[i] === "-p" || rest[i] === "--project") &&
        next !== undefined &&
        isPath(next)
      ) {
        paths.push(next);
        i += 1;
      } else return undefined;
    }
    return asked ? { tool: "tsc", paths } : undefined;
  }
  if (tool !== "oxlint") return undefined;
  for (const arg of rest) {
    if (arg === "--type-aware" || arg === "--type-check") asked = true;
    else if (isPath(arg)) paths.push(arg);
    else return undefined;
  }
  return asked ? { tool, paths } : undefined;
}

/** Whether an argument can name a path that another computer has too. */
function isPath(arg: string): boolean {
  return arg.length > 0 && !/^[-@]/u.test(arg) && !path.isAbsolute(arg);
}

/** Whether a copy of the files that Git lists, with its own packages, holds what `check` reads. */
function fitsInCopy(
  check: ProjectCheck,
  cwd: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const targets = check.paths.map((target) => path.resolve(cwd, target));
  const kinds = targets.map((target) =>
    fs.statSync(target, { throwIfNoEntry: false }),
  );
  if (kinds.includes(undefined)) return false;
  if (
    check.tool === "oxlint" &&
    targets.length > 0 &&
    kinds.every((kind) => kind?.isFile())
  ) {
    return false;
  }
  const folderOf = (target: string, i: number) =>
    kinds[i]?.isDirectory() ? target : path.dirname(target);
  const folders = [cwd, ...targets.map(folderOf)];
  const configs = folders
    .flatMap((folder) => [
      path.join(folder, "tsconfig.json"),
      path.join(folder, ".oxlintrc.json"),
    ])
    .filter((file) => fs.existsSync(file));
  const real = targets.map((target) => fs.realpathSync(target));
  return (
    ![cwd, ...real.map(folderOf)].some(borrowsFiles) &&
    listsAll(cwd, env, [cwd, ...targets, ...real, ...configs])
  );
}

/** Whether packages are linked or files belong to a submodule, from `start` up to the top of the worktree. */
function borrowsFiles(start: string): boolean {
  for (let folder = start; ; folder = path.dirname(folder)) {
    const packages = path.join(folder, "node_modules");
    if (
      fs.lstatSync(packages, { throwIfNoEntry: false })?.isSymbolicLink() ||
      fs.existsSync(path.join(folder, ".gitmodules"))
    ) {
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

function errorCode(error: unknown): unknown {
  return error instanceof Error && "code" in error ? error.code : undefined;
}

function settingFile(env: NodeJS.ProcessEnv): string {
  const xdg = env["XDG_CONFIG_HOME"] ?? "";
  const configHome = path.isAbsolute(xdg)
    ? xdg
    : path.join(env["HOME"] || os.homedir(), ".config");
  return path.join(configHome, "effect-config", "hand-off.json");
}

function isWord(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function readSetting(env: NodeJS.ProcessEnv): Setting {
  if (env["EFFECT_CONFIG_HAND_OFF"] === "off") return { kind: "none" };
  let file: string;
  let text: string;
  try {
    file = settingFile(env);
    text = fs.readFileSync(file, "utf8");
  } catch {
    // Most computers have no setting, and some no readable home folder.
    return { kind: "none" };
  }
  let content: unknown;
  try {
    // oxlint-disable-next-line anti-slop/no-raw-json-parse -- This command starts without Effect, and the lines below check the value
    content = JSON.parse(text);
  } catch (error) {
    return {
      kind: "malformed",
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
      return { kind: "command", command: [program, ...args] };
    }
  }
  return {
    kind: "malformed",
    problem: `effect-tsgo can't use ${file}: "command" must be a list with at least one text, and no text may be empty.`,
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
  const check = parseProjectCheck(args);
  if (check === undefined) return undefined;
  const setting = readSetting(env);
  if (setting.kind === "none") return undefined;
  if (setting.kind === "malformed") {
    process.stderr.write(`${setting.problem}\n`);
    return 1;
  }
  if (!fitsInCopy(check, fs.realpathSync(cwd), env)) return undefined;

  const [program, ...before] = setting.command;
  const result = spawnSync(program, [...before, "effect-tsgo", ...args], {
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
