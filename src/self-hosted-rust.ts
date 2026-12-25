/**
 * Finds GitHub Actions jobs that can run on a self-hosted runner and build Rust
 * or install its tools there. It follows conditions, matrices, scripts in
 * `package.json`, composite actions and workflows of the same repository. What
 * it can't read or tell passes.
 */
import * as path from "node:path";
import { Effect, Predicate, Result } from "effect";
import * as Yaml from "effect/encoding/Yaml";
import { CHECKS_FILE, parseChecks } from "./checks.ts";
import { DoctorFileSystem } from "./fs.ts";
import {
  canRun,
  evaluate,
  fillTexts,
  isKnown,
  known,
  matrixRows,
  toText,
  UNKNOWN,
  Value,
} from "./github-expressions.ts";
import type { Scope, Values } from "./github-expressions.ts";
import { isRecord } from "./package-names.ts";
import { Command, readCommands } from "./shell-commands.ts";
import { readJsoncFile } from "./tsconfig.ts";

export interface SelfHostedRust {
  /** The name of the workflow's file. */
  readonly file: string;
  readonly job: string;
  /** What makes the runner self-hosted, such as `vars.CI_RUNNER`. */
  readonly runner: string;
  /** What uses Rust, such as `cargo test`. */
  readonly use: string;
  /** The scripts, actions and workflows that lead to it, the nearest first. */
  readonly through: ReadonlyArray<string>;
}

type RustUse = Pick<SelfHostedRust, "use" | "through">;
type Found<A> = Effect.Effect<A | undefined, never, DoctorFileSystem>;
type Fields = Readonly<Record<string, unknown>>;

const RUST_TOOLS = new Set<string>([
  "cargo",
  "rustc",
  "rustup",
  "rustup-init",
  "rustup-init.sh",
]);
const RUST_ACTION_RE =
  /^(?:swatinem\/rust-cache|dtolnay\/rust-toolchain|actions-rust-lang\/setup-rust-toolchain|actions-rs\/[\w-]+|moonrepo\/setup-rust)(?=@)/iu;
const RUST_PACKAGE_RE = /^(?:rust|rustc|cargo|rustup|rustup-init)(?:@.*)?$/u;
const RUST_DOWNLOAD_RE =
  /\b(?:sh|win)\.rustup\.rs\b|\bstatic\.rust-lang\.org\b/u;
/** What builds and installs nothing. */
const VERSION_RE = /^(?:--version|-v?Vv?|version|--help)$/u;
const CLEAN_UP_RE =
  /^(?:clean|uninstall|(?:self|toolchain|target|component) (?:uninstall|remove))\b/u;
const DOWNLOADERS = new Set<string>([
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod",
]);
const PACKAGE_MANAGERS = new Set<string>([
  "apt",
  "apt-get",
  "brew",
  "dnf",
  "yum",
  "apk",
  "pacman",
  "mise",
  "choco",
  "winget",
]);
const INSTALLS = new Set<string>(["install", "add", "use", "-S", "-Sy"]);

/** GitHub's own runners. A larger one can have any name, mostly with the system's version in it. */
const GITHUB_LABEL_RE =
  /^(?:ubuntu|macos|windows)-|(?:^|[^a-z])(?:ubuntu|macos|windows)-(?:latest|\d)/iu;
/** Clouds that rent out runners. */
const CLOUD_LABEL_RE =
  /^(?:blacksmith|buildjet|depot|namespace-profile|nscloud|warp)-/iu;
const RUNNER_VARIABLE_RE = /^CI_(?:\w+_)?RUNNER$|SELF_HOSTED/u;
/** These workflows take `CI_RUNNER` unless the caller names a runner. */
const SHARED_WORKFLOW_RE =
  /^MaxFabian25\/effect-config\/\.github\/workflows\/(effect-verify|run-tests)\.yml@/iu;
const LOCAL_WORKFLOW_RE = /^\.\/\.github\/workflows\/([^/@]+)$/u;

const KEYWORDS = new Set<string>([
  "if",
  "then",
  "elif",
  "else",
  "while",
  "until",
  "do",
  "!",
  "{",
  "}",
]);
/** Commands that start the command after them. */
const WRAPPERS = new Set<string>([
  "sudo",
  "env",
  "exec",
  "command",
  "time",
  "timeout",
  "nice",
  "ionice",
  "nohup",
  "setsid",
  "stdbuf",
  "xargs",
  "caffeinate",
]);
const SHELLS = new Set<string>(["bash", "sh", "zsh", "dash"]);
const ASSIGNMENT_RE = /^\w+\+?=/u;
const WRAPPER_ARGUMENT_RE = /^(?:-.*|\w+=.*|\{\}|\d+(?:\.\d+)?[smhd]?)$/su;

const SCRIPT_RUNNERS = new Set<string>(["bun", "npm", "pnpm", "yarn"]);
const NPM_SHORTHANDS = new Set<string>(["test", "start", "stop", "restart"]);
/** Commands of Bun, pnpm or Yarn that come before a script of the same name. */
const BUILT_IN = new Set<string>([
  "add",
  "audit",
  "create",
  "dlx",
  "exec",
  "fmt",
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
const INSTALL_SCRIPTS = [
  "preinstall",
  "install",
  "postinstall",
  "preprepare",
  "prepare",
  "postprepare",
];
const FOLDER_FLAGS = new Set<string>(["--cwd", "--prefix", "--dir", "-C"]);
/** With these, the script belongs to other packages than the one in the folder. */
const ELSEWHERE_RE =
  /^(?:--filter|--workspaces?|--recursive|--global|-[Frwg])(?:=|$)/u;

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

function baseName(word: string): string {
  return word
    .slice(Math.max(word.lastIndexOf("/"), word.lastIndexOf("\\")) + 1)
    .toLowerCase()
    .replace(/\.exe$/u, "");
}

/** The command without what comes before it, such as `if` or `sudo`. */
function unwrap(words: ReadonlyArray<string>): ReadonlyArray<string> {
  let at = 0;
  for (;;) {
    const word = words[at];
    if (word === undefined) return [];
    const name = baseName(word);
    const next = words[at + 1] ?? "";
    if (KEYWORDS.has(word) || ASSIGNMENT_RE.test(word)) {
      at += 1;
    } else if (WRAPPERS.has(name)) {
      // `command -v` only looks a command up.
      if (name === "command" && /^-[vV]$/u.test(next)) return [];
      at += 1;
      while (WRAPPER_ARGUMENT_RE.test(words[at] ?? "")) at += 1;
    } else if (name === "mise" && /^(?:x|exec)$/u.test(next)) {
      const dashes = words.indexOf("--", at);
      if (dashes === -1) return [];
      at = dashes + 1;
    } else if (
      /^(?:docker|podman)$/u.test(name) &&
      /^(?:run|exec)$/u.test(next)
    ) {
      const tool = words.findIndex((item, i) => i > at && RUST_TOOLS.has(item));
      return tool === -1 ? [] : words.slice(tool);
    } else {
      return words.slice(at);
    }
  }
}

/** How a command uses Rust itself. */
function describeRust(words: ReadonlyArray<string>): string | undefined {
  const [word = "", ...args] = words;
  const name = baseName(word);
  if (RUST_TOOLS.has(name)) {
    const isLook = args.length <= 2 && args.some((arg) => VERSION_RE.test(arg));
    if (isLook || CLEAN_UP_RE.test(args.join(" "))) return undefined;
    const verb = args.find((arg) => /^[a-z][\w-]*$/u.test(arg));
    return `\`${verb === undefined ? name : `${name} ${verb}`}\``;
  }
  if (DOWNLOADERS.has(name) && args.some((arg) => RUST_DOWNLOAD_RE.test(arg))) {
    return "the Rust installer";
  }
  const install = args.findIndex((arg) => INSTALLS.has(arg));
  const tool = args.slice(install + 1).find((arg) => RUST_PACKAGE_RE.test(arg));
  return PACKAGE_MANAGERS.has(name) && install !== -1 && tool !== undefined
    ? `\`${name} ${args[install] ?? ""} ${tool}\``
    : undefined;
}

interface ScriptCall {
  readonly names: ReadonlyArray<string>;
  readonly folder: string | undefined;
}

/** The scripts in `package.json` that a command starts. */
function readScriptCall(words: ReadonlyArray<string>): ScriptCall | undefined {
  const [word = "", ...args] = words;
  const runner = baseName(word);
  if (!SCRIPT_RUNNERS.has(runner)) return undefined;
  const isInstall = (name: string) => /^(?:install|i|ci)$/u.test(name);
  let folder: string | undefined;
  let isRun = false;
  let name: string | undefined;
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at] ?? "";
    const [flag = "", value] = arg.split("=", 2);
    if (FOLDER_FLAGS.has(flag)) {
      folder = value ?? args[at + 1] ?? "?";
      if (value === undefined) at += 1;
    } else if (ELSEWHERE_RE.test(arg) || arg === "--ignore-scripts") {
      return undefined;
    } else if (arg.startsWith("-")) {
      continue;
    } else if (!isRun && /^run(?:-script)?$/u.test(arg)) {
      isRun = true;
    } else if (name === undefined) {
      name = arg;
      // The other flags of a script belong to the script.
      if (isRun || !isInstall(arg)) break;
    }
  }
  if (!isRun) {
    if (name === undefined ? runner === "yarn" : isInstall(name)) {
      return { names: INSTALL_SCRIPTS, folder };
    }
    const isScript =
      runner === "npm"
        ? NPM_SHORTHANDS.has(name ?? "")
        : !BUILT_IN.has(name ?? "") &&
          !(runner === "bun" && /^(?:test|build)$/u.test(name ?? ""));
    if (!isScript) return undefined;
  }
  return name === undefined
    ? undefined
    : { names: [`pre${name}`, name, `post${name}`], folder };
}

/** A folder below the root, or undefined where nobody can tell. */
function enter(from: string | undefined, to: string): string | undefined {
  if (from === undefined || /^[/~\\]|[$?`]/u.test(to)) return undefined;
  const folder = path.posix.normalize(path.posix.join(from, to));
  return folder.startsWith("..") ? undefined : folder;
}

/** The `working-directory` of a step or a shared workflow. */
function readFolder(setting: unknown, scope: Scope): string | undefined {
  const [folder, ...others] = evaluate(setting ?? ".", scope);
  return folder !== undefined && isKnown(folder) && others.length === 0
    ? enter(".", toText(folder.value) || ".")
    : undefined;
}

/** Reads the workflows below `root` once and finds each job that uses Rust on its own runner. */
export const findSelfHostedRust = Effect.fn("findSelfHostedRust")(function* (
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

  /** The `package.json` that a script runner uses in a folder. */
  const readScripts = Effect.fnUntraced(function* (folder: string) {
    let current = folder;
    for (;;) {
      const file = path.join(root, current, "package.json");
      if (yield* fsSvc.exists(file)) {
        const pkg = yield* readJsoncFile(file).pipe(
          Effect.orElseSucceed(() => undefined),
        );
        return { folder: current, scripts: asFields(asFields(pkg)["scripts"]) };
      }
      if (current === ".") return { folder: current, scripts: {} };
      current = path.posix.dirname(current);
    }
  });

  const findInScript = (
    script: string,
    folder: string | undefined,
    trail: ReadonlyArray<string>,
  ): Found<RustUse> => findInCommands(readCommands(script), folder, trail);

  const findInCommands = (
    commands: ReadonlyArray<Command>,
    start: string | undefined,
    trail: ReadonlyArray<string>,
  ): Found<RustUse> => {
    let folder = start;
    return firstFound(commands, (command) => {
      if (Command.$is("Group")(command)) {
        return findInCommands(command.commands, folder, trail);
      }
      const words = unwrap(command.words);
      if (words[0] === "cd") folder = enter(folder, words[1] ?? "?");
      return findInWords(words, folder, trail);
    });
  };

  const findInWords = Effect.fnUntraced(function* (
    words: ReadonlyArray<string>,
    folder: string | undefined,
    trail: ReadonlyArray<string>,
  ): Effect.fn.Return<RustUse | undefined, never, DoctorFileSystem> {
    const use = describeRust(words);
    if (use !== undefined) return { use, through: [] };
    const name = baseName(words[0] ?? "");
    if (name === "eval") {
      return yield* findInScript(words.slice(1).join(" "), folder, trail);
    }
    if (SHELLS.has(name)) {
      const flag = words.findIndex((word) => /^-[a-z]*c$/u.test(word));
      return flag === -1
        ? undefined
        : yield* findInScript(words[flag + 1] ?? "", folder, trail);
    }
    const call = readScriptCall(words);
    const place = enter(folder, call?.folder ?? ".");
    if (call === undefined || place === undefined) return undefined;
    const pkg = yield* readScripts(place);
    return yield* firstFound(call.names, (script) => {
      const body = pkg.scripts[script];
      const key = `${pkg.folder}#${script}`;
      if (!Predicate.isString(body) || trail.includes(key)) {
        return Effect.undefined;
      }
      const file = path.posix.join(pkg.folder, "package.json");
      return through(
        `script \`${script}\` in ${file}`,
        findInScript(body, pkg.folder, [...trail, key]),
      );
    });
  });

  const through = (step: string, found: Found<RustUse>): Found<RustUse> =>
    Effect.map(found, (rust) =>
      rust === undefined
        ? undefined
        : { use: rust.use, through: [...rust.through, step] },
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

  const findInAction = Effect.fnUntraced(function* (
    uses: string,
    passed: unknown,
    scope: Scope,
    trail: ReadonlyArray<string>,
  ): Effect.fn.Return<RustUse | undefined, never, DoctorFileSystem> {
    const folder = enter(".", uses);
    if (folder === undefined || trail.includes(uses)) return undefined;
    for (const name of ["action.yml", "action.yaml"]) {
      const file = path.join(root, folder, name);
      if (!(yield* fsSvc.exists(file))) continue;
      const text = yield* fsSvc
        .readText(file)
        .pipe(Effect.orElseSucceed(() => ""));
      const action = asFields(readYaml(text));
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
      const found = findInSteps(
        asFields(action["runs"])["steps"],
        [],
        { ...scope, inputs: texts },
        [...trail, uses],
      );
      return yield* through(`the action ${uses}`, found);
    }
    return undefined;
  });

  const findInSteps = (
    steps: unknown,
    /** The `defaults.run` of the job and of the workflow. */
    defaults: ReadonlyArray<unknown>,
    scope: Scope,
    trail: ReadonlyArray<string>,
  ): Found<RustUse> =>
    firstFound(asList(steps).map(asFields), (step) => {
      if (!canRun(step["if"], scope)) return Effect.undefined;
      const { uses, run } = step;
      if (Predicate.isString(uses)) {
        const action = RUST_ACTION_RE.exec(uses)?.[0];
        if (action !== undefined) {
          return Effect.succeed({ use: `\`${action}\``, through: [] });
        }
        return uses.startsWith("./")
          ? findInAction(uses, step["with"], scope, trail)
          : Effect.undefined;
      }
      if (!Predicate.isString(run)) return Effect.undefined;
      const setting = (key: string) =>
        [step, ...defaults.map(asFields)].find(
          (place) => place[key] !== undefined && place[key] !== null,
        )?.[key];
      const shell = setting("shell") ?? "bash";
      if (
        !Predicate.isString(shell) ||
        !/^(?:bash|sh|zsh|pwsh|powershell|cmd)\b/u.test(shell)
      ) {
        return Effect.undefined;
      }
      const start = readFolder(setting("working-directory"), scope);
      return firstFound(fillTexts(run, scope), (script) =>
        findInScript(script, start, trail),
      );
    });

  /** What makes a runner self-hosted, or undefined for one that need not be. */
  const describeRunner = (
    setting: unknown,
    scope: Scope,
  ): string | undefined => {
    for (const value of evaluate(setting, scope)) {
      if (Value.$is("Variable")(value) && RUNNER_VARIABLE_RE.test(value.name)) {
        return `vars.${value.name}`;
      }
      if (!isKnown(value)) continue;
      if (Predicate.isString(value.value)) {
        const label = value.value.trim();
        if (
          label !== "" &&
          !label.includes("?") &&
          !GITHUB_LABEL_RE.test(label) &&
          !CLOUD_LABEL_RE.test(label)
        ) {
          return label;
        }
        continue;
      }
      const labels = isRecord(value.value)
        ? [value.value["labels"]]
        : asList(value.value);
      for (const label of labels) {
        const runner = describeRunner(label, scope);
        if (runner !== undefined) return runner;
      }
    }
    return undefined;
  };

  /** What the shared workflows run for a caller. */
  const findInSharedWorkflow = Effect.fnUntraced(function* (
    name: string,
    passed: Fields,
    scope: Scope,
  ) {
    const own = passed["runs-on"] ?? "";
    const runner = describeRunner(own, scope);
    const isOpen = evaluate(own, scope).some(
      (value) => isKnown(value) && toText(value.value) === "",
    );
    if (runner === undefined && !isOpen) return undefined;

    const folder = readFolder(passed["working-directory"], scope);
    const scripts = [
      "setup-command",
      "test-command",
      "pull-request-test-command",
    ].flatMap((input) =>
      Predicate.isString(passed[input]) ? fillTexts(passed[input], scope) : [],
    );
    if (name === "effect-verify") {
      scripts.push("bun install", "bun run format:check");
      if (canRun(passed["run-faults"] ?? false, scope)) {
        scripts.push("bun run verify:faults");
      }
    }
    const found = yield* firstFound(scripts, (script) =>
      findInScript(script, folder, []),
    );
    const listed =
      found === undefined && name === "effect-verify" && folder !== undefined
        ? yield* findInChecks(folder)
        : found;
    return listed === undefined
      ? undefined
      : { ...listed, runner: runner ?? "vars.CI_RUNNER" };
  });

  const findInChecks = Effect.fnUntraced(function* (folder: string) {
    const text = yield* fsSvc
      .readText(path.join(root, folder, CHECKS_FILE))
      .pipe(Effect.orElseSucceed(() => ""));
    const config = parseChecks(text);
    if (Result.isFailure(config)) return undefined;
    return yield* firstFound(config.success.checks, ({ name, run }) =>
      through(
        `check \`${name}\` in ${path.posix.join(folder, CHECKS_FILE)}`,
        findInScript(run ?? "", folder, []),
      ),
    );
  });

  type JobUse = Omit<SelfHostedRust, "file" | "job">;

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
            asFields(asFields(called["on"])["workflow_call"])["inputs"],
            job["with"],
            scope,
            (input) => [known(defaultOf(input))],
          );
          return firstFound(
            Object.entries(asFields(called["jobs"])),
            ([id, inner]) =>
              Effect.map(
                findInJob(called, asFields(inner), passed, [...trail, file]),
                (rust) =>
                  rust && {
                    ...rust,
                    through: [...rust.through, `job \`${id}\` of ${file}`],
                  },
              ),
          );
        }
        const runner = describeRunner(job["runs-on"], scope);
        if (runner === undefined) return Effect.undefined;
        const defaults = [job, workflow].map(
          (place) => asFields(place["defaults"])["run"],
        );
        return Effect.map(
          findInSteps(job["steps"], defaults, scope, []),
          (rust) => rust && { ...rust, runner },
        );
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

  const findings: Array<SelfHostedRust> = [];
  for (const [file, workflow] of workflows) {
    const on = asFields(workflow["on"]);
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
      const rust = yield* findInJob(workflow, asFields(job), inputs, [file]);
      if (rust !== undefined) findings.push({ file, job: id, ...rust });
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
