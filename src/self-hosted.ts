/**
 * Finds GitHub Actions jobs that can run on a self-hosted runner and use a tool
 * there, such as Rust or Playwright. It follows conditions, matrices, scripts in
 * `package.json`, composite actions and workflows of the same repository. What
 * it can't read or tell passes.
 */
import * as path from "node:path";
import { Effect, Option, Predicate, Result } from "effect";
import * as Yaml from "effect/encoding/Yaml";
import { CHECKS_FILE, parseChecks } from "./checks.ts";
import { listCommands, parseTests, TESTS_FILE } from "./tests.ts";
import {
  baseName,
  findVerb,
  FOLDER_FLAGS,
  takesNext,
} from "./command-flags.ts";
import { DoctorFileSystem } from "./fs.ts";
import {
  canRun,
  evaluate,
  fillTexts,
  isKnown,
  known,
  matrixRows,
  parseJson,
  toText,
  UNKNOWN,
  Value,
} from "./github-expressions.ts";
import type { Scope, Values } from "./github-expressions.ts";
import { isRecord } from "./package-names.ts";
import { readPowerShell } from "./powershell-commands.ts";
import type { Tool } from "./self-hosted-tools.ts";
import { Command, KEYWORDS, readCommands } from "./shell-commands.ts";
import type { Shell as PlainShell } from "./shell-commands.ts";
import { readJsoncFile } from "./tsconfig.ts";

export interface SelfHostedUse {
  /** The name of the workflow's file. */
  readonly file: string;
  readonly job: string;
  /** What makes the runner self-hosted, such as `vars.CI_RUNNER`. */
  readonly runner: string;
  /** What uses the tool, such as `cargo test`. */
  readonly use: string;
  /** The scripts, actions and workflows that lead to it, the nearest first. */
  readonly through: ReadonlyArray<string>;
}

type Shell = PlainShell | "powershell";
type ToolUse = Pick<SelfHostedUse, "use" | "through">;
type Found<A> = Effect.Effect<A | undefined, never, DoctorFileSystem>;
type Fields = Readonly<Record<string, unknown>>;

const OWN_LABEL_RE = /self-hosted/iu;
/** GitHub's own runners. A larger one can have any name, mostly with the system's version in it. */
const GITHUB_LABEL_RE =
  /^(?:ubuntu|macos|windows)-|(?:^|[^a-z])(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
/** Clouds that rent out runners. */
const CLOUD_LABEL_RE =
  /^(?:(?:blacksmith|buildjet|codspeed|depot|namespace-profile|nscloud|tenki|ubicloud|warp)-|ghcr\.io\/cirruslabs\/)/iu;
/** `windows`, `win11` or `self-hosted-win-x64`, but not `darwin`. */
const WINDOWS_LABEL_RE = /(?<![a-z])win(?:dows)?(?![a-z])/iu;
const UNIX_LABEL_RE = /linux|ubuntu|macos|darwin/iu;
const RUNNER_VARIABLE_RE = /^CI_(?:\w+_)?RUNNER$|SELF_HOSTED/u;
/** These workflows take `CI_RUNNER` unless the caller names a runner. */
const SHARED_WORKFLOW_RE =
  /^MaxFabian25\/effect-config\/\.github\/workflows\/(effect-verify|run-tests)(?:-pairs)?\.yml@/iu;
const LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/([^/@]+)$/u;
/** Actions that run the text of their input `command` or `run` on the runner. */
const COMMAND_ACTION_RE =
  /^(?:nick-(?:fields|invision)\/retry|wandalen\/wretry\.action|gabrielbb\/xvfb-action|coactions\/setup-xvfb)@/iu;

/** Commands that start the command after them, with their flags that take the next word. */
const WRAPPERS: ReadonlyMap<string, RegExp | undefined> = new Map([
  ["sudo", /^(?:-[ugpCDRTUrth]|--(?:user|group|prompt|chdir|host))$/u],
  ["env", /^(?:-[uC]|--(?:unset|chdir))$/u],
  ["exec", /^-a$/u],
  ["command", undefined],
  ["call", undefined],
  ["corepack", undefined],
  [
    "start-process",
    /^-(?:argumentlist|args|credential|redirectstandard\w+|verb|windowstyle|workingdirectory)$/iu,
  ],
  ["time", /^-[fo]$/u],
  ["timeout", /^(?:-[sk]|--(?:signal|kill-after))$/u],
  ["nice", /^(?:-n|--adjustment)$/u],
  ["ionice", /^(?:-[cn]|--(?:class|classdata))$/u],
  ["nohup", undefined],
  ["setsid", undefined],
  ["stdbuf", /^-[ioe]$/u],
  ["xargs", /^(?:-[InPLdsaE]|--(?:max-args|max-procs|max-lines|delimiter))$/u],
  ["caffeinate", /^-[tw]$/u],
  ["bunx", /^(?:-p|--(?:package|cwd))$/u],
  ["npx", /^(?:-[pw]|--(?:package|prefix|workspace))$/u],
  ["uvx", /^(?:-p|--(?:from|with|python))$/u],
  ["xvfb-run", /^(?:-[nsefpw]|--(?:server-num|server-args|error-file|wait))$/u],
  ["cross-env", undefined],
  ["dotenv", /^-[evc]$/u],
  ["dotenv-cli", /^-[evc]$/u],
  ["c8", /^(?:-[ronx]|--(?:reporter|reports-dir|include|exclude))$/u],
  ["nyc", /^(?:-[rnx]|--(?:reporter|report-dir|include|exclude))$/u],
]);
/** Commands that start what follows a marker, as in `percy exec -- playwright test`. */
const MARKED: ReadonlyMap<string, { verb: RegExp; marker: RegExp }> = new Map([
  ["mise", { verb: /^(?:x|exec)$/u, marker: /^--$/u }],
  ["percy", { verb: /^exec$/u, marker: /^--$/u }],
  // `npx @percy/cli exec -- …`
  ["cli", { verb: /^exec$/u, marker: /^--$/u }],
  ["doppler", { verb: /^run$/u, marker: /^--$/u }],
  ["infisical", { verb: /^run$/u, marker: /^--$/u }],
  ["op", { verb: /^run$/u, marker: /^--$/u }],
  ["nix", { verb: /^(?:develop|shell)$/u, marker: /^(?:-c|--command)$/u }],
]);
/** Flags of `docker run`, `docker exec` and their like in Compose that take no word. */
const CONTAINER_SWITCH_RE =
  /^(?:-[itdPqT]+|--(?:rm|init|interactive|tty|detach|privileged|read-only|publish-all|quiet|no-healthcheck|oom-kill-disable|no-(?:tty|TTY|deps)|build|service-ports|use-aliases|remove-orphans|quiet-pull))$|^--[\w-]+=|^-[a-zA-Z]./u;
const CONTAINER_TOOL_RE = /^(?:docker|podman|nerdctl)$/u;
const COMPOSE_RE = /^(?:docker|podman)-compose$/u;
const PRINT_RE = /^(?:echo|printf|write-(?:host|output))$/iu;
/** `uv run` and its like start the command after them. */
const PYTHON_RUNNERS = new Set<string>([
  "uv",
  "pipx",
  "poetry",
  "pipenv",
  "pdm",
  "rye",
]);
/** Each word that they get is a command or the name of a script. */
const SCRIPT_STARTERS = new Set<string>([
  "concurrently",
  "npm-run-all",
  "run-p",
  "run-s",
  "start-server-and-test",
  "start-test",
]);
const SHELLS = new Set<string>(["bash", "sh", "zsh", "dash"]);
const POWERSHELL_RE = /^(?:pwsh|powershell)$/u;
const CHANGE_FOLDER_RE =
  /^(?:cd|chdir|sl|pushd|popd|(?:set|push|pop)-location)$/iu;
const ASSIGNMENT_RE = /^\w+\+?=/u;
const WRAPPER_ARGUMENT_RE = /^(?:-.*|\w+=.*|\{\}|\d+(?:\.\d+)?[smhd]?)$/su;

const SCRIPT_RUNNERS = new Set<string>(["bun", "npm", "pnpm", "yarn"]);
const NPM_SHORTHANDS: ReadonlyMap<string, string> = new Map([
  ["test", "test"],
  ["tst", "test"],
  ["t", "test"],
  ["start", "start"],
  ["stop", "stop"],
  ["restart", "restart"],
]);
/** Commands of pnpm or Yarn alone that come before a script of the same name. */
const PNPM_OR_YARN_BUILT_IN = new Set<string>([
  "approve-builds",
  "bin",
  "cache",
  "config",
  "constraints",
  "dedupe",
  "deploy",
  "dlx",
  "doctor",
  "env",
  "fetch",
  "help",
  "import",
  "licenses",
  "list",
  "login",
  "logout",
  "ls",
  "node",
  "npm",
  "pack",
  "plugin",
  "prune",
  "rebuild",
  "root",
  "self-update",
  "server",
  "set",
  "setup",
  "store",
  "up",
  "version",
  "versions",
  "workspace",
  "workspaces",
]);
/** Commands of Bun, pnpm or Yarn that do. */
const BUILT_IN = new Set<string>([
  "add",
  "audit",
  "create",
  "exec",
  "info",
  "init",
  "link",
  "outdated",
  "patch",
  "pm",
  "publish",
  "remove",
  "repl",
  "unlink",
  "update",
  "upgrade",
  "why",
  "x",
]);
/** Commands of Bun alone that do, as Bun 1.5.0 runs them. */
const BUN_BUILT_IN = new Set<string>([
  "a",
  "build",
  "c",
  "completions",
  "config",
  "dedupe",
  "deploy",
  "discord",
  "help",
  "list",
  "login",
  "logout",
  "patch-commit",
  "prune",
  "rm",
  "test",
  "uninstall",
  "up",
  "whoami",
]);
const INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
];
/** With these, the script belongs to other packages than the one in the folder. */
const ELSEWHERE_RE =
  /^(?:--filter|--workspaces?|--recursive|--global|-[Frwg])(?:=|$)/u;
/** `-w` names a workspace for npm. For pnpm, it stands for the root. */
const isElsewhereFlag = (flag: string, runner: string): boolean =>
  ELSEWHERE_RE.test(flag) && !(flag === "-w" && runner === "pnpm");

const asFields = (value: unknown): Fields => (isRecord(value) ? value : {});
const asList = (value: unknown): ReadonlyArray<unknown> =>
  Array.isArray(value) ? value : [];

function firstFound<A, B>(
  items: Iterable<A>,
  find: (item: A) => Found<B>,
): Found<B> {
  return Effect.gen(function* () {
    for (const item of items) {
      const found = yield* find(item);
      if (found !== undefined) return found;
    }
    return undefined;
  });
}

interface Started {
  readonly words: ReadonlyArray<string>;
  /** In a container or another folder that nobody can tell. */
  readonly isElsewhere: boolean;
}

/** The command without what comes before it, such as `if` or `sudo`. */
function unwrap(command: ReadonlyArray<string>): Started {
  const nothing: Started = { words: [], isElsewhere: false };
  let words = command;
  let isElsewhere = false;
  let at = 0;
  /** Goes past flags and their words. */
  const skip = (isFlag: RegExp, hasValue: (flag: string) => boolean) => {
    for (let flag = words[at]; flag !== undefined; flag = words[at]) {
      if (!isFlag.test(flag)) return;
      at += hasValue(flag) ? 2 : 1;
    }
  };
  for (;;) {
    const word = words[at];
    if (word === undefined) return nothing;
    const name = baseName(word);
    const next = words[at + 1] ?? "";
    const verb = SCRIPT_RUNNERS.has(name) ? findVerb(words, at) : -1;
    const marked = MARKED.get(name);
    const isCompose =
      COMPOSE_RE.test(name) ||
      (CONTAINER_TOOL_RE.test(name) && next === "compose");
    if (KEYWORDS.has(word) || ASSIGNMENT_RE.test(word)) {
      at += 1;
    } else if (word === "function") {
      at += 2;
    } else if (name === "yarn" && /^workspaces?$/u.test(words[verb] ?? "")) {
      // `yarn workspace web …` is what pnpm calls `--filter web …`.
      const flag = words[verb] === "workspace" ? "--filter" : "--recursive";
      const start = words[verb + 1] === "foreach" ? verb + 2 : verb + 1;
      words = [word, flag, ...words.slice(start)];
      at = 0;
    } else if (/^(?:x|exec|dlx)$/u.test(words[verb] ?? "")) {
      const flags = words.slice(at, verb).map((flag) => flag.split("=")[0]);
      isElsewhere ||= flags.some(
        (flag = "") => FOLDER_FLAGS.has(flag) || isElsewhereFlag(flag, name),
      );
      at = verb + 1;
      skip(WRAPPER_ARGUMENT_RE, (flag) =>
        /^(?:-[pw]|--package|--workspace)$/u.test(flag),
      );
    } else if (WRAPPERS.has(name)) {
      const start = at + 1;
      at = start;
      const flags = WRAPPERS.get(name);
      skip(WRAPPER_ARGUMENT_RE, (flag) => flags?.test(flag) === true);
      // `command -v` only looks a command up.
      const isLook = words
        .slice(start, at)
        .some((flag) => /^-p?[vV]/u.test(flag));
      if (name === "command" && isLook) return nothing;
    } else if (PYTHON_RUNNERS.has(name) && next === "run") {
      at += 2;
      skip(WRAPPER_ARGUMENT_RE, (flag) =>
        /^(?:-p|--(?:with|spec|python|project|directory|extra|group|package|env-file))$/u.test(
          flag,
        ),
      );
    } else if (marked?.verb.test(next)) {
      const start = at;
      const marker = words.findIndex(
        (arg, index) => index > start && marked.marker.test(arg),
      );
      if (marker === -1) return nothing;
      at = marker + 1;
    } else if (
      isCompose ||
      (CONTAINER_TOOL_RE.test(name) && /^(?:run|exec)$/u.test(next))
    ) {
      if (isCompose) {
        at += next === "compose" ? 2 : 1;
        skip(/^-/u, (flag) =>
          /^(?:-[fp]|--(?:file|profile|project-name|project-directory|env-file|ansi|progress|parallel))$/u.test(
            flag,
          ),
        );
        if (!/^(?:run|exec)$/u.test(words[at] ?? "")) return nothing;
        at += 1;
      } else {
        at += 2;
      }
      skip(/^-/u, (flag) => !CONTAINER_SWITCH_RE.test(flag));
      // The image, the container or the service.
      at += 1;
      isElsewhere = true;
    } else {
      return { words: words.slice(at), isElsewhere };
    }
  }
}

export interface ScriptCall {
  readonly names: ReadonlyArray<string>;
  readonly folder: string | undefined;
  /** What runs where no script has that name, such as `playwright test`. */
  readonly command: ReadonlyArray<string>;
}

/** The scripts in `package.json` that a command starts. */
export function readScriptCall(
  words: ReadonlyArray<string>,
): ScriptCall | undefined {
  const [word = "", ...args] = words;
  const runner = baseName(word);
  if (!SCRIPT_RUNNERS.has(runner)) return undefined;
  const isInstall = (name: string) => /^(?:install|i|ci)$/u.test(name);
  let folder: string | undefined;
  let isRun = false;
  /** With `--filter`, the script belongs to another package. */
  let isElsewhere = false;
  /** With `--ignore-scripts`, only the named script itself runs. */
  let isAlone = false;
  let name: string | undefined;
  let command: ReadonlyArray<string> = [];
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    const [flag = "", value] = arg.split("=", 2);
    if (arg === "--" && name !== undefined) break;
    if (FOLDER_FLAGS.has(flag)) {
      folder = value ?? args[at + 1] ?? "?";
      if (value === undefined) at += 1;
    } else if (isElsewhereFlag(arg, runner)) {
      isElsewhere = true;
      if (takesNext(arg, runner)) at += 1;
    } else if (/^(?:--version|-v|--help|-h)$/u.test(arg)) {
      return undefined;
    } else if (arg.startsWith("-")) {
      isAlone ||= arg === "--ignore-scripts";
      if (takesNext(arg, runner)) at += 1;
    } else if (!isRun && /^run(?:-script)?$/u.test(arg)) {
      isRun = true;
    } else if (name === undefined) {
      name = arg;
      if (runner !== "npm") command = args.slice(at);
      // What follows belongs to the script, except that npm reads flags up to `--`.
      if (runner !== "npm" && (isRun || !isInstall(arg))) break;
    }
  }
  if (!isRun) {
    if (name === undefined ? runner === "yarn" : isInstall(name)) {
      return {
        names: isElsewhere || isAlone ? [] : INSTALL_SCRIPTS,
        folder,
        command: [],
      };
    }
    if (runner === "npm") name = NPM_SHORTHANDS.get(name ?? "");
    else if (
      BUILT_IN.has(name ?? "") ||
      (runner === "bun" ? BUN_BUILT_IN : PNPM_OR_YARN_BUILT_IN).has(
        name ?? "",
      ) ||
      // Bun's own checker and formatter, which a script of the same name otherwise hides.
      (runner === "bun" &&
        /^(?:check|fmt)$/u.test(name ?? "") &&
        args.includes("--no-script"))
    ) {
      return undefined;
    }
  }
  if (name === undefined) return undefined;
  const names = isAlone ? [name] : [`pre${name}`, name, `post${name}`];
  return { names: isElsewhere ? [] : names, folder, command };
}

/** What `concurrently`, `run-s` and their like start. */
function readStarted(words: ReadonlyArray<string>): ReadonlyArray<string> {
  const starter = baseName(words[0] ?? "");
  return words.slice(1).flatMap((word, index) => {
    if (word.startsWith("-") || /^(?:-n|--names)$/u.test(words[index] ?? "")) {
      return [];
    }
    // `concurrently npm:e2e` starts a script, and `concurrently e2e` a command.
    const script = /^(?:npm|pnpm|yarn|bun|node):(.+)$/su.exec(word)?.[1];
    if (starter === "concurrently") {
      // Its `*` goes past colons.
      return [
        script === undefined ? word : `npm run ${script.replaceAll("*", "**")}`,
      ];
    }
    const isCommand = starter.startsWith("start-") && /\s/u.test(word);
    return [isCommand ? word : `npm run ${word}`];
  });
}

/** Whether a script fits a pattern. `*` stops at a colon, and `**` doesn't. */
function fits(script: string, pattern: string): boolean {
  const star = pattern.indexOf("*");
  if (star === -1) return script === pattern;
  if (!script.startsWith(pattern.slice(0, star))) return false;
  const stars = /^\*+/u.exec(pattern.slice(star))?.[0].length ?? 1;
  const after = pattern.slice(star + stars);
  const rest = script.slice(star);
  const colon = stars === 1 ? rest.indexOf(":") : -1;
  const end = colon === -1 ? rest.length : colon;
  for (let at = 0; at <= end; at += 1) {
    if (fits(rest.slice(at), after)) return true;
  }
  return false;
}

/** The scripts that a name stands for, as in `run-s "test:*"`. */
const matchScripts = (name: string, scripts: Fields): ReadonlyArray<string> =>
  Object.keys(scripts).filter((script) => fits(script, name));

/** The script that a shell gets with `-c`. */
function readInlineScript(words: ReadonlyArray<string>): string | undefined {
  let isInline = false;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at] ?? "";
    if (word === "--") return isInline ? words[at + 1] : undefined;
    // What follows the flags is the script or a file.
    if (!/^[-+]/u.test(word)) return isInline ? word : undefined;
    if (/^-[a-z]*c/u.test(word)) isInline = true;
    // `-o` takes the name of an option.
    if (/^[-+][a-z]*o/iu.test(word)) at += 1;
  }
  return undefined;
}

/** A folder below the root, or undefined where nobody can tell. */
function enter(from: string | undefined, to: string): string | undefined {
  if (from === undefined || /^(?:[-/~\\]|[a-z]:)|[$?`]/iu.test(to)) {
    return undefined;
  }
  const folder = path.posix.normalize(
    path.posix.join(from, to.replaceAll("\\", "/")),
  );
  return folder.startsWith("..") ? undefined : folder;
}

/** The `working-directory` of a step or a shared workflow. */
function readFolder(setting: unknown, scope: Scope): string | undefined {
  const [folder, ...others] = evaluate(setting ?? ".", scope);
  return folder !== undefined && isKnown(folder) && others.length === 0
    ? enter(".", toText(folder.value) || ".")
    : undefined;
}

/** The events that start a workflow, with their settings. */
function readEvents(on: unknown): Fields {
  const names = Predicate.isString(on)
    ? [on]
    : asList(on).filter(Predicate.isString);
  return names.length === 0
    ? asFields(on)
    : Object.fromEntries(names.map((name) => [name, null]));
}

/**
 * How to read the script of a step, or undefined for one that is no shell's.
 * The first setting that isn't empty counts.
 */
function readShell(
  settings: ReadonlyArray<unknown>,
  scope: Scope,
): Shell | undefined {
  for (const setting of settings) {
    const [shell = UNKNOWN] = evaluate(setting ?? "", scope);
    if (!isKnown(shell)) return "posix";
    const name = baseName(toText(shell.value).trim().split(/\s/u)[0] ?? "");
    if (name === "") continue;
    if (POWERSHELL_RE.test(name)) return "powershell";
    if (name === "cmd") return "cmd";
    return SHELLS.has(name) ? "posix" : undefined;
  }
  return "posix";
}

/** Reads the workflows below `root` once and finds each job that uses the tool on its own runner. */
export const findSelfHosted = Effect.fn("findSelfHosted")(function* (
  tool: Tool,
  root: string,
  workflowTexts: ReadonlyMap<string, string>,
) {
  const fsSvc = yield* DoctorFileSystem;
  const readYaml = (text: string): Fields | undefined => {
    const parsed = Yaml.parse(text);
    return Result.isSuccess(parsed) && isRecord(parsed.success)
      ? parsed.success
      : undefined;
  };
  const workflows = new Map(
    [...workflowTexts].flatMap(([file, text]) => {
      const workflow = readYaml(text);
      return workflow === undefined ? [] : [[file, workflow] as const];
    }),
  );

  const packages = new Map<string, Fields>();
  /** The `package.json` that a script runner uses in a folder. */
  const readScripts = Effect.fnUntraced(function* (folder: string) {
    let current = folder;
    for (;;) {
      const read = packages.get(current);
      if (read !== undefined) return { folder: current, scripts: read };
      const file = path.join(root, current, "package.json");
      if (yield* fsSvc.exists(file)) {
        const pkg = yield* readJsoncFile(file).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        const scripts = asFields(asFields(pkg)["scripts"]);
        packages.set(current, scripts);
        return { folder: current, scripts };
      }
      if (current === ".") return { folder: current, scripts: {} };
      current = path.posix.dirname(current);
    }
  });

  /**
   * The scripts and checks that a search has gone through. It ends with the
   * first use of the tool, so one that it meets again holds none.
   */
  type Seen = Set<string>;

  const findInScript = (
    script: string,
    folder: string | undefined,
    seen: Seen,
    shell?: Shell,
  ): Found<ToolUse> => {
    const commands =
      shell === "powershell"
        ? readPowerShell(script)
        : readCommands(script, shell);
    return findInCommands(commands, folder, seen);
  };

  const findInCommands = (
    commands: ReadonlyArray<Command>,
    start: string | undefined,
    seen: Seen,
  ): Found<ToolUse> => {
    let folder = start;
    return firstFound(commands, (command) => {
      if (Command.$is("Group")(command)) {
        return findInCommands(command.commands, folder, seen);
      }
      const { words, isElsewhere } = unwrap(command.words);
      if (!isElsewhere && PRINT_RE.test(words[0] ?? "")) {
        return Effect.undefined;
      }
      const image = findPulledImage(command.words);
      if (image !== undefined) return Effect.succeed(image);
      if (CHANGE_FOLDER_RE.test(words[0] ?? "")) {
        const isFlag = /^-(?:literal)?path$/iu.test(words[1] ?? "");
        folder = enter(folder, words[isFlag ? 2 : 1] ?? "?");
      }
      return findInWords(words, isElsewhere ? undefined : folder, seen);
    });
  };

  const describeImage = (name: string): ToolUse | undefined => {
    const image = tool.image?.exec(name.replace(/^docker:\/\//u, ""))?.[0];
    return image === undefined
      ? undefined
      : { use: `the image \`${image}\``, through: [] };
  };

  /** The image that `docker pull`, `run`, `create` or `build` gets. */
  const findPulledImage = (
    words: ReadonlyArray<string>,
  ): ToolUse | undefined => {
    const start = words.findIndex((word) =>
      CONTAINER_TOOL_RE.test(baseName(word)),
    );
    const args = start === -1 ? [] : words.slice(start + 1);
    const verb = args.findIndex((arg) =>
      /^(?:pull|run|create|build)$/u.test(arg),
    );
    return verb === -1
      ? undefined
      : args
          .slice(verb + 1)
          .map((arg) => describeImage(arg.replace(/^[\w-]+=/u, "")))
          .find((use) => use !== undefined);
  };

  const findInWords = Effect.fnUntraced(function* (
    words: ReadonlyArray<string>,
    folder: string | undefined,
    seen: Seen,
  ): Effect.fn.Return<ToolUse | undefined, never, DoctorFileSystem> {
    const use = tool.describe(words);
    if (use !== undefined) return { use, through: [] };
    const name = baseName(words[0] ?? "");
    if (name === "eval") {
      return yield* findInScript(words.slice(1).join(" "), folder, seen);
    }
    if (SHELLS.has(name)) {
      return yield* findInScript(readInlineScript(words) ?? "", folder, seen);
    }
    const isPowerShell = POWERSHELL_RE.test(name);
    if (isPowerShell || name === "cmd") {
      // After `-File`, all belongs to that file.
      const flag = words.findIndex((word) =>
        (isPowerShell ? /^-[cf]/iu : /^\/[ck]$/iu).test(word),
      );
      const isScript = flag !== -1 && !/^-f/iu.test(words[flag] ?? "");
      const script = isScript ? words.slice(flag + 1).join(" ") : "";
      const shell = isPowerShell ? "powershell" : "cmd";
      return yield* findInScript(script, folder, seen, shell);
    }
    if (name === "effect-config" && words[1] === "checks") {
      return folder === undefined || words.includes("--list")
        ? undefined
        : yield* findInChecks(folder, seen);
    }
    if (name === "effect-config" && words[1] === "tests") {
      return folder === undefined
        ? undefined
        : yield* findInTests(folder, seen);
    }
    if (SCRIPT_STARTERS.has(name)) {
      return yield* firstFound(readStarted(words), (script) =>
        findInScript(script, folder, seen),
      );
    }
    const call = readScriptCall(words);
    if (call === undefined) return undefined;
    const place = enter(folder, call.folder ?? ".");
    const pkg = place === undefined ? undefined : yield* readScripts(place);
    const scripts = pkg?.scripts ?? {};
    const names = call.names.flatMap((script) => matchScripts(script, scripts));
    if (names.length === 0) {
      const inner = unwrap(call.command);
      return call.command.length === 0
        ? undefined
        : yield* findInWords(
            inner.words,
            inner.isElsewhere ? undefined : place,
            seen,
          );
    }
    if (pkg === undefined) return undefined;
    return yield* firstFound(names, (script) => {
      const body = pkg.scripts[script];
      const key = `${pkg.folder}#${script}`;
      if (!Predicate.isString(body) || seen.has(key)) return Effect.undefined;
      seen.add(key);
      const file = path.posix.join(pkg.folder, "package.json");
      return through(
        `script \`${script}\` in ${file}`,
        findInScript(body, pkg.folder, seen),
      );
    });
  });

  const findInChecks = Effect.fnUntraced(function* (
    folder: string,
    seen: Seen,
  ): Effect.fn.Return<ToolUse | undefined, never, DoctorFileSystem> {
    const file = path.posix.join(folder, CHECKS_FILE);
    if (seen.has(file)) return undefined;
    seen.add(file);
    const text = yield* fsSvc
      .readText(path.join(root, file))
      .pipe(Effect.orElseSucceed(() => ""));
    const config = parseChecks(text);
    if (Result.isFailure(config)) return undefined;
    return yield* firstFound(config.success.checks, ({ name, run }) =>
      through(
        `check \`${name}\` in ${file}`,
        findInScript(run ?? "", folder, seen),
      ),
    );
  });

  const findInTests = Effect.fnUntraced(function* (
    folder: string,
    seen: Seen,
  ): Effect.fn.Return<ToolUse | undefined, never, DoctorFileSystem> {
    const file = path.posix.join(folder, TESTS_FILE);
    if (seen.has(file)) return undefined;
    seen.add(file);
    const text = yield* fsSvc
      .readText(path.join(root, file))
      .pipe(Effect.orElseSucceed(() => ""));
    const config = parseTests(text);
    if (Result.isFailure(config)) return undefined;
    return yield* firstFound(listCommands(config.success), (command) =>
      through(file, findInScript(command, folder, seen)),
    );
  });

  /** Searches each script once, because a matrix can start it hundreds of times. */
  const searched = new Map<string, ToolUse | undefined>();
  const search = Effect.fnUntraced(function* (
    script: string,
    folder: string | undefined,
    shell?: Shell,
  ) {
    const key = [shell, folder, script].join("\0");
    if (!searched.has(key)) {
      searched.set(key, yield* findInScript(script, folder, new Set(), shell));
    }
    return searched.get(key);
  });

  const through = (step: string, found: Found<ToolUse>): Found<ToolUse> =>
    Effect.map(found, (result) =>
      result === undefined
        ? undefined
        : { use: result.use, through: [...result.through, step] },
    );

  /** What a caller passes, or else the default. */
  const readInputs = (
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

  const actions = new Map<string, Fields | undefined>();
  const readAction = Effect.fnUntraced(function* (folder: string) {
    if (actions.has(folder)) return actions.get(folder);
    let action: Fields | undefined;
    for (const name of ["action.yaml", "action.yml"]) {
      const file = path.join(root, folder, name);
      if (!(yield* fsSvc.exists(file))) continue;
      const text = yield* fsSvc
        .readText(file)
        .pipe(Effect.orElseSucceed(() => ""));
      action = asFields(readYaml(text));
    }
    actions.set(folder, action);
    return action;
  });

  const findInAction = Effect.fnUntraced(function* (
    uses: string,
    passed: unknown,
    scope: Scope,
    trail: ReadonlyArray<string>,
  ): Effect.fn.Return<ToolUse | undefined, never, DoctorFileSystem> {
    const folder = enter(".", uses);
    if (folder === undefined || trail.includes(folder)) return undefined;
    const action = yield* readAction(folder);
    if (action === undefined) return undefined;
    const inputs = readInputs(action["inputs"], passed, scope, (input) =>
      evaluate(input["default"] ?? "", { ...scope, inputs: undefined }),
    );
    // An action gets each input as text.
    const texts = new Map(
      [...inputs].map(([key, values]) => [
        key,
        values.map((value) =>
          isKnown(value) ? known(toText(value.value)) : value,
        ),
      ]),
    );
    const runs = asFields(action["runs"]);
    const image = describeImage(toText(runs["image"]));
    const found =
      image === undefined
        ? findInSteps(runs["steps"], [], { ...scope, inputs: texts }, [
            ...trail,
            folder,
          ])
        : Effect.succeed(image);
    return yield* through(`the action ${uses}`, found);
  });

  const findInSteps = (
    steps: unknown,
    /** The `defaults.run` of the job, of the workflow and of the runner. */
    defaults: ReadonlyArray<unknown>,
    scope: Scope,
    trail: ReadonlyArray<string>,
  ): Found<ToolUse> =>
    firstFound(asList(steps).map(asFields), (step) => {
      if (!canRun(step["if"], scope)) return Effect.undefined;
      const { uses, run } = step;
      if (Predicate.isString(uses)) {
        const image = uses.startsWith("docker://")
          ? describeImage(uses)
          : undefined;
        if (image !== undefined) return Effect.succeed(image);
        const action = tool.action.exec(uses)?.[0];
        if (action !== undefined) {
          return Effect.succeed({ use: `\`${action}\``, through: [] });
        }
        if (uses.startsWith("./")) {
          return findInAction(uses, step["with"], scope, trail);
        }
        if (!COMMAND_ACTION_RE.test(uses)) return Effect.undefined;
        const passed = asFields(step["with"]);
        const command = passed["command"] ?? passed["run"];
        // The runner's own shell comes last.
        const own = asFields(defaults.at(-1));
        const shell = readShell([passed["shell"], own["shell"]], scope);
        if (shell === undefined) return Effect.undefined;
        const folder = passed["working-directory"] ?? passed["current_path"];
        return firstFound(fillTexts(toText(command), scope), (script) =>
          search(script, readFolder(folder, scope), shell),
        );
      }
      if (!Predicate.isString(run)) return Effect.undefined;
      const settings = (key: string) =>
        [step, ...defaults.map(asFields)].map((place) => place[key]);
      const shell = readShell(settings("shell"), scope);
      if (shell === undefined) return Effect.undefined;
      const start = readFolder(
        settings("working-directory").find(Predicate.isNotNullish),
        scope,
      );
      return firstFound(fillTexts(run, scope), (script) =>
        search(script, start, shell),
      );
    });

  /** Each label that `runs-on` can have. A variable stands as `vars.NAME`. */
  const readLabels = (setting: unknown, scope: Scope): ReadonlyArray<string> =>
    evaluate(setting, scope).flatMap((value) => {
      if (Value.$is("Variable")(value)) return [`vars.${value.name}`];
      if (!isKnown(value)) return [];
      if (Predicate.isString(value.value)) return [value.value.trim()];
      const labels = isRecord(value.value)
        ? [value.value["labels"]]
        : asList(value.value);
      return labels.flatMap((label) => readLabels(label, scope));
    });

  /** The label that makes a runner self-hosted, or undefined where none does. */
  const findOwnLabel = (labels: ReadonlyArray<string>): string | undefined =>
    labels.find((label) =>
      label.startsWith("vars.")
        ? RUNNER_VARIABLE_RE.test(label.slice("vars.".length))
        : label !== "" &&
          !label.includes("?") &&
          (OWN_LABEL_RE.test(label) ||
            !(GITHUB_LABEL_RE.test(label) || CLOUD_LABEL_RE.test(label))),
    );

  /** What the shared workflows run for a caller. */
  const findInSharedWorkflow = Effect.fnUntraced(function* (
    name: string,
    passed: Fields,
    scope: Scope,
  ) {
    const own = passed["runs-on"] ?? "";
    const runner =
      findOwnLabel(readLabels(own, scope)) ??
      findOwnLabel(readLabels(passed["main-runs-on"] ?? "", scope));
    const isOpen = evaluate(own, scope).some(
      (value) => isKnown(value) && toText(value.value) === "",
    );
    if (runner === undefined && !isOpen) return undefined;

    const folder = readFolder(passed["working-directory"], scope);
    const scripts = [
      "setup-command",
      "check-command",
      "pull-request-command",
      "test-command",
      "pull-request-test-command",
    ].flatMap((input) =>
      Predicate.isString(passed[input]) ? fillTexts(passed[input], scope) : [],
    );
    if (name === "run-tests") {
      for (const groups of evaluate(
        passed["pull-request-test-groups"],
        scope,
      )) {
        const listed = isKnown(groups)
          ? parseJson(groups.value)
          : Option.none();
        scripts.push(
          ...asList(Option.getOrUndefined(listed)).map((group) =>
            toText(asFields(group)["run"]),
          ),
        );
      }
    } else {
      scripts.push(
        "bun install",
        "effect-config checks",
        "effect-config tests",
      );
      if (canRun(passed["run-format"], scope)) {
        scripts.push("bun run format:check");
      }
    }
    const found = yield* firstFound(scripts, (script) =>
      search(script, folder),
    );
    return found && { ...found, runner: runner ?? "vars.CI_RUNNER" };
  });

  type JobUse = Omit<SelfHostedUse, "file" | "job">;

  const findInJob = (
    workflow: Fields,
    job: Fields,
    inputs: Values | undefined,
    trail: ReadonlyArray<string>,
  ): Found<JobUse> => {
    // A job's `if` can't see the matrix.
    const outer: Scope = { inputs, matrix: undefined };
    if (!canRun(job["if"], outer)) return Effect.undefined;
    return firstFound(
      matrixRows(job["strategy"], outer),
      (matrix): Found<JobUse> => {
        const scope: Scope = { inputs, matrix };
        const { uses } = job;
        if (Predicate.isString(uses)) {
          const shared = SHARED_WORKFLOW_RE.exec(uses)?.[1]?.toLowerCase();
          if (shared !== undefined) {
            return findInSharedWorkflow(shared, asFields(job["with"]), scope);
          }
          const file = LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? "";
          const called = workflows.get(file);
          if (called === undefined || trail.includes(file)) {
            return Effect.undefined;
          }
          const passed = readInputs(
            asFields(readEvents(called["on"])["workflow_call"])["inputs"],
            job["with"],
            scope,
            (input) => [known(defaultOf(input))],
          );
          return firstFound(
            Object.entries(asFields(called["jobs"])),
            ([id, inner]) =>
              Effect.map(
                findInJob(called, asFields(inner), passed, [...trail, file]),
                (found) =>
                  found && {
                    ...found,
                    through: [...found.through, `job \`${id}\` of ${file}`],
                  },
              ),
          );
        }
        const labels = readLabels(job["runs-on"], scope);
        const runner = findOwnLabel(labels);
        if (runner === undefined) return Effect.undefined;
        const isWindows =
          WINDOWS_LABEL_RE.test(runner) ||
          (labels.some((label) => WINDOWS_LABEL_RE.test(label)) &&
            !labels.some((label) => UNIX_LABEL_RE.test(label)));
        const defaults = [
          ...[job, workflow].map((place) => asFields(place["defaults"])["run"]),
          { shell: isWindows ? "pwsh" : "bash" },
        ];
        const image = [
          job["container"],
          ...Object.values(asFields(job["services"])),
        ]
          .flatMap((place) => [
            place,
            // A matrix can hold the whole setting.
            ...evaluate(place, scope).map((value) =>
              isKnown(value) ? value.value : "",
            ),
          ])
          .map((place) => (isRecord(place) ? place["image"] : place))
          .flatMap((name) => fillTexts(toText(name), scope))
          .map(describeImage)
          .find((use) => use !== undefined);
        return image === undefined
          ? Effect.map(
              findInSteps(job["steps"], defaults, scope, []),
              (found) => found && { ...found, runner },
            )
          : Effect.succeed({ ...image, runner });
      },
    );
  };

  const calledFiles = new Set(
    [...workflows.values()].flatMap((workflow) =>
      Object.values(asFields(workflow["jobs"])).flatMap((job) => {
        const { uses } = asFields(job);
        return Predicate.isString(uses)
          ? [LOCAL_WORKFLOW_RE.exec(uses)?.[1] ?? ""]
          : [];
      }),
    ),
  );

  const findings: Array<SelfHostedUse> = [];
  for (const [file, workflow] of workflows) {
    const on = readEvents(workflow["on"]);
    const events = Object.keys(on);
    // Its callers decide what such a workflow does.
    const isOnlyCalled = events.length === 1 && events[0] === "workflow_call";
    if (isOnlyCalled && calledFiles.has(file)) continue;
    const inputs = readInputs(
      {
        ...asFields(asFields(on["workflow_call"])["inputs"]),
        ...asFields(asFields(on["workflow_dispatch"])["inputs"]),
      },
      undefined,
      { inputs: undefined, matrix: undefined },
      // Whoever starts the workflow can pass another value.
      (input) => [known(defaultOf(input)), UNKNOWN],
    );
    for (const [id, job] of Object.entries(asFields(workflow["jobs"]))) {
      const found = yield* findInJob(workflow, asFields(job), inputs, [file]);
      if (found !== undefined) findings.push({ file, job: id, ...found });
    }
  }
  return findings;
});

/** What GitHub takes for an input that nobody passes. */
function defaultOf(input: Fields): unknown {
  const { default: value, type } = input;
  if (value !== undefined && value !== null) return value;
  if (type === "boolean") return false;
  return type === "number" ? 0 : "";
}
