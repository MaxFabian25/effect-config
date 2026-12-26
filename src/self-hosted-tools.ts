/** The tools that a self-hosted runner must not use, and what counts as using them. */

import { baseName, findVerb, takesNext } from "./command-flags.ts";

export interface Tool {
  /** How a command without wrappers such as `sudo` uses the tool, or undefined. */
  readonly describe: (words: ReadonlyArray<string>) => string | undefined;
  /** Actions that install it. */
  readonly action: RegExp;
  /** Container images that hold it. */
  readonly image?: RegExp;
}

/** What only tells something. */
const LOOK_RE = /^(?:--version|-v?Vv?|--help|-h)$/u;

/** Flags of an installation that take a folder or a group. */
const INSTALL_VALUE_RE =
  /^(?:--(?:group|without|only|project|directory|target|extra)|-G)$/u;

/** The package that a package manager installs, or undefined. */
function describeInstall(
  words: ReadonlyArray<string>,
  managers: ReadonlySet<string>,
  installs: RegExp,
  packages: RegExp,
): string | undefined {
  const [word = "", ...args] = words;
  const name = baseName(word);
  const install = args.findIndex((arg) => installs.test(arg));
  const isValue = (flag: string): boolean =>
    takesNext(flag, name) ||
    INSTALL_VALUE_RE.test(flag) ||
    // For uv, a package follows.
    (flag === "--with" && name === "poetry");
  const item = args.find(
    (arg, at) =>
      at > install && packages.test(arg) && !isValue(args[at - 1] ?? ""),
  );
  // `npm run i18n add playwright` starts a script.
  const isScript = args.slice(0, Math.max(install, 0)).includes("run");
  return managers.has(name) && install !== -1 && !isScript && item !== undefined
    ? `\`${name} ${args[install] ?? ""} ${item}\``
    : undefined;
}

const RUST_TOOLS = new Set<string>([
  "cargo",
  "rustc",
  "rustup",
  "rustup-init",
  "rustup-init.sh",
]);
const RUST_PACKAGE_RE = /^(?:rust|rustc|cargo|rustup|rustup-init)(?:@.*)?$/u;
const RUST_DOWNLOAD_RE =
  /\b(?:sh|win)\.rustup\.rs\b|\bstatic\.rust-lang\.org\b/u;
/** What builds and installs nothing. */
const RUST_CLEAN_UP_RE =
  /^(?:version|help|clean|uninstall|(?:self|toolchain|target|component) (?:uninstall|remove|list))\b/u;
const DOWNLOADERS = new Set<string>([
  "curl",
  "wget",
  "iwr",
  "irm",
  "invoke-webrequest",
  "invoke-restmethod",
]);
const SYSTEM_MANAGERS = new Set<string>([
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

function describeRust(words: ReadonlyArray<string>): string | undefined {
  const [word = "", ...rest] = words;
  const name = baseName(word);
  // `cargo +nightly test` names a toolchain first.
  const args = rest.filter((arg) => !arg.startsWith("+"));
  if (RUST_TOOLS.has(name)) {
    const isLook = args.length <= 2 && args.some((arg) => LOOK_RE.test(arg));
    if (isLook || RUST_CLEAN_UP_RE.test(args.join(" "))) return undefined;
    const verb = args.find((arg) => /^[a-z][\w-]*$/u.test(arg));
    return `\`${verb === undefined ? name : `${name} ${verb}`}\``;
  }
  if (DOWNLOADERS.has(name) && args.some((arg) => RUST_DOWNLOAD_RE.test(arg))) {
    return "the Rust installer";
  }
  const installs = /^(?:install|add|use|-S[yu]*)$/u;
  return describeInstall(words, SYSTEM_MANAGERS, installs, RUST_PACKAGE_RE);
}

export const RUST: Tool = {
  describe: describeRust,
  action:
    /^(?:swatinem\/rust-cache|dtolnay\/rust-toolchain|actions-rust-lang\/setup-rust-toolchain|actions-rs\/[\w-]+|moonrepo\/setup-rust)(?=@)/iu,
};

/** A version can come from a command or a variable, as in `@$(jq -r .v ui/v.json)`. */
const VERSION_RE = /(?<=\w)@(?:\$\(.*\)|\$\{.*\}|`.*`|[^\\/]*)/su;
/** `playwright`, `@playwright/test` and `node_modules/playwright/cli.js`. */
const PLAYWRIGHT_RE =
  /(?:^|[\\/]|^npm:)(?:@playwright[\\/]test|playwright(?:-core)?)(?:[\\/]cli(?:\.[cm]?js)?|\.ps1|\.cmd|\.exe)?$/iu;
/** The files of Playwright that an interpreter can start. */
const PLAYWRIGHT_FILE_RE =
  /[\\/]cli(?:\.[cm]?js)?$|[\\/]\.?bin[\\/]playwright$|\.ps1$/iu;
/** Other commands that start Playwright, whatever follows. */
const PLAYWRIGHT_WRAPPER_RE =
  /(?:^|[\\/])(?:@playwright[\\/](?:mcp|cli)|playwright-(?:cli|mcp|test)|test-storybook)$/iu;
/** What starts no browser and installs none. */
const PLAYWRIGHT_LOOKS = new Set<string>([
  "help",
  "uninstall",
  "clear-cache",
  "merge-reports",
  "show-report",
  "show-trace",
]);
const PLAYWRIGHT_PACKAGE_RE =
  /^(?:@playwright\/[\w-]+|(?:pytest-)?playwright(?:-(?:core|chromium|firefox|webkit|cli|test))?|microsoft\.playwright(?:\.cli)?)(?:(?:@|\[|[=<>~!]=).*)?$/iu;
const LIBRARY_MANAGERS = new Set<string>([
  "bun",
  "npm",
  "pnpm",
  "yarn",
  "pip",
  "pip3",
  "pipx",
  "uv",
  "poetry",
  "dotnet",
]);
const JAVA_RUNNER_RE = /^(?:mvnw?|gradlew?|java)(?:\.cmd|\.bat)?$/u;
const INTERPRETER_RE = /^(?:node|bun|deno|pwsh|powershell|py|python[\d.]*)$/u;

function describePlaywright(words: ReadonlyArray<string>): string | undefined {
  let [word = "", ...args] = words;
  if (INTERPRETER_RE.test(baseName(word))) {
    // `node node_modules/playwright/cli.js`, `python -m playwright`
    const flag = args.findIndex((arg) => /^-f(?:ile)?$/iu.test(arg));
    const first = flag === -1 ? findVerb(words, 0) - 1 : flag + 1;
    // `deno run -A npm:playwright install`
    const file =
      args[first] === "run" && baseName(word) === "deno"
        ? findVerb(words, first + 1) - 1
        : first;
    const path = args[file] ?? "";
    const isStarted =
      args[file - 1] === "-m" ||
      path.startsWith("npm:") ||
      PLAYWRIGHT_FILE_RE.test(path);
    if (isStarted) {
      word = path;
      args = args.slice(file + 1);
    }
  }
  word = word.replace(VERSION_RE, "");
  if (PLAYWRIGHT_WRAPPER_RE.test(word)) {
    return args.some((arg) => LOOK_RE.test(arg)) ? undefined : `\`${word}\``;
  }
  if (PLAYWRIGHT_RE.test(word)) {
    const verb = args.find((arg) => !arg.startsWith("-"));
    const isLook = args.some(
      (arg) => LOOK_RE.test(arg) || arg === "--list" || arg === "--dry-run",
    );
    return verb === undefined || isLook || PLAYWRIGHT_LOOKS.has(verb)
      ? undefined
      : `\`playwright ${verb}\``;
  }
  if (
    JAVA_RUNNER_RE.test(baseName(word)) &&
    args.some((arg) => arg.includes("com.microsoft.playwright.CLI"))
  ) {
    return "Playwright's command for Java";
  }
  return describeInstall(
    [word, ...args],
    LIBRARY_MANAGERS,
    /^(?:install|i|add)$/u,
    PLAYWRIGHT_PACKAGE_RE,
  );
}

export const PLAYWRIGHT: Tool = {
  describe: describePlaywright,
  action: /^microsoft\/playwright-github-action(?=@)/iu,
  image: /^mcr\.microsoft\.com\/playwright(?![\w-])/iu,
};
