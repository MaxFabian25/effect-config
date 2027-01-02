# effect-config

Shared TypeScript 7, Oxlint, VS Code, and Effect 4 configuration presets, a command that checks a repository against them, and one CI pattern for every repository.

## Install

```bash
bun add -D --exact effect-config
```

To try a commit that isn't on npm yet, pin its SHA:

```bash
bun add -D "github:MaxFabian25/effect-config#<sha>"
```

`effect-config` bundles the exact lockstep static toolchain as direct dependencies and exposes the `effect-tsgo` binary alongside `@effect/tsgo`'s recommended preset and schemas, so both single-package repositories and isolated Bun workspaces work without duplicating these five pins in `devDependencies`:

- `@effect/tsgo` 0.79.0
- `oxlint` 1.98.0
- `oxlint-tsgolint` 7.1.2000
- `@oxlint/plugins` 1.98.0 (the same version as `oxlint`)
- `typescript` 7.1.2

When upgrading `effect-config`, remove all five direct pins from `devDependencies` (recommended, so `node_modules/.bin/effect-tsgo` resolves to `effect-config`'s wrapper and stays aligned with the rebuilt preset) or update all five together to the versions above. Keeping an older direct `@effect/tsgo` pin (such as `0.77.1`) fails before linting because it cannot load newer rules in `dist/effect-tsgo/recommended.json`, and in an isolated Bun workspace (`"workspaces"` in `package.json`) a direct `@effect/tsgo` shadows `node_modules/.bin/effect-tsgo` with the raw binary, which cannot see transitive `typescript` or `oxlint` unless all five are pinned directly or scripts invoke `effect-config tsgo ...` (`effect-config`'s collision-free wrapper subcommand).

Version 0.3.0 asks for two more changes when you come from 0.2.0. Take the line that extends `node_modules/@effect/tsgo/oxlint-presets/recommended.json` out of `.oxlintrc.json`, because `effect-config/oxlint/base.json` already brings that preset. Remove unused local variables and private class members as well, because `tsconfig/base.json` now sets `noUnusedLocals`. Lint can also report code that passed before, because the preset has three new rules.

Version 0.4.0 asks for these changes when you come from 0.3.0:

- Move `effect` to 4.2.2 or later in the same step. Bun doesn't warn when an installed version is below a peer range, and with an older `effect` the doctor calls a `tsconfig.json` with trailing commas invalid.
- Take `timeout` under `[test]` out of `bunfig.toml`, because the doctor warns about it.
- Run `effect-boundaries` and `effect-config docs` once and look at what they newly report. Both find more than before, and a workspace that only `pnpm-workspace.yaml` lists is checked for the first time.
- If you call `effect-verify.yml`, move its commit and the package in the same step. The workflow now runs `effect-config ratchet` on every pull request, and 0.3.0 doesn't have that command.

Version 0.5.0 asks for one change when you come from 0.4.0. Move every job that uses Rust or Playwright to a GitHub-hosted runner, or take them out of it, because the doctor now reports [Rust or Playwright on a self-hosted runner](#rust-or-playwright-on-a-self-hosted-runner). A repository that can't do that yet stays on 0.4.0.

Version 0.6.0 asks for these changes when you come from 0.5.0 and call `effect-verify.yml`:

- Give the calling job the four rights that [the example](#add-it-to-a-repository) names. Without them GitHub refuses to start the workflow.
- Move `branch`, `failure-note` and `issue-labels` from the job that calls `main-status.yml` to `effect-verify.yml`. Without `branch: master`, a repository on `master` no longer reports or moves `tested`. Then delete that job, because `effect-verify.yml` reports by itself now. A job that has it under `needs`, such as a deployment, now names the job that calls `effect-verify.yml`. Keep the job when your full run has other jobs too, and pass `report: false` to `effect-verify.yml`. Otherwise `tested` would move before the other jobs have passed.
- Require the check `verify / Effect verify` for a pull request, as before. On `main` the check is called `verify / Effect verify on main`.
- Copy the new `concurrency` lines, so that a push to `main` replaces an older one that still waits.

The next version asks for one change when you come from 0.6.0 and call `effect-verify.yml`. Move its commit and the package in the same step, because the workflow now runs [`effect-config audit`](#stop-a-change-that-brings-in-a-security-notice-effect-config-audit), and 0.6.0 doesn't have that command. A new notice about a package that you already have no longer fails a run, so look for those on a schedule.

The next version also ends with exit code 2 when `effect-config`, `effect-config docs` or `effect-config boundaries` gets a flag that it doesn't use. Before, `effect-config docs --github` passed without the GitHub audit. If a script or workflow now fails with this error, take the flag out, or call the command that uses it:

- `--github` and `--docs` belong to `effect-config` without a subcommand.
- `--max-agents-bytes` and `--allow-public-guides` belong to `effect-config docs` and `effect-config --docs`.

The next version also changes `effect-boundaries`:

- It stops with exit code 2 when `scanRoots` in `boundaries.config.json` names a folder that is missing or can't be read, when `zones` names what is missing or outside the repository, or when `forbidden` names neither a zone nor a package. Correct the name or take it out.
- A name of another package now leads to its source in more cases, so it can find cycles that it missed before. A cycle can also disappear without a repair, because only one file counts for each name: with `node` and `default` in an entry of `exports`, that is now the file under `node`. An entry of `exports` can also lead to another file than before, mostly to the source instead of a file in `dist`. A `main` that names only a folder now leads to the source too, so it can show cycles and forbidden zones that passed before. If you keep a baseline, look at what it newly reports, and then write the file again with `--write-baseline`.
- It warns, and still passes, when it can't read a `package.json`, a folder or the target of a linked `tsconfig.json`. It no longer warns about the `tsconfig.json` of a package that it doesn't check and that no checked file imports.

The next version also finds more with `oxlint/strict-boundaries.json` and `effect-config boundaries`: a `throw` or a `JSON.parse` in a callback of every function of Effect, and a test that runs an Effect at the end of a pipe. Lint can therefore fail on code that passed before. In 32 repositories that use the preset, it newly reports 5 places. `effect-config boundaries` no longer reports a `throw` in a short method such as `{ read() { … } }`.

For repositories that also install `vite-plus` (hosted web apps), keep `overrides` for `oxlint` and `@oxlint/plugins` matching `effect-config` when `vite-plus` pins a newer `oxlint` than `@effect/tsgo` supports.

## TypeScript presets and TS 7 editor setup

Extend one of the bundled presets from `tsconfig.json`:

- `effect-config/tsconfig/base.json`: Strict TypeScript 7 (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`, `erasableSyntaxOnly`, `moduleDetection: "force"`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noUnusedLocals`, `noErrorTruncation`) plus the `@effect/language-service` plugin (`diagnostics: false`, `allowedUnstableApis: ["effect/encoding", "effect/http", "effect/sql", "@effect/sql-pg", "@effect/vitest"]`).
- `effect-config/tsconfig/ui.json`: Extends `base.json`, adds DOM libs (`ESNext`, `DOM`, `DOM.Iterable`), and declares `allowedExperimentalApis` (`effect/ui`, `@effect/ui-devtools`) and `allowedUnstableApis` (`effect/encoding`, `effect/http`, `effect/sql`, `effect/ui`, `@effect/sql-pg`, `@effect/vitest`).
- `effect-config/tsconfig/lib.json`: Extends `base.json` and enables `declaration`, `declarationMap`, and `sourceMap`.

`diagnostics: false` avoids duplicate Effect diagnostics in VS Code/Cursor while keeping TS 7 quickinfo, refactors, and completions active; `effect-tsgo oxlint --type-aware` remains the single owner of Effect diagnostics (including `floating-effect` and stability allowlists).

Add `"prepare": "effect-tsgo patch --typescript --oxlint"` to `package.json` and copy `effect-config/vscode/settings.json` to `.vscode/settings.json` so VS Code/Cursor uses the workspace TypeScript 7 binary.

Example `tsconfig.json`:

```json
{
  "$schema": "./node_modules/effect-config/dist/effect-tsgo/schema.json",
  "extends": "effect-config/tsconfig/ui.json",
  "compilerOptions": {
    "types": ["bun", "vite/client"]
  },
  "include": ["src", "tests"]
}
```

## Oxlint presets

Oxlint resolves `extends` entries relative to each config file (not via Node package resolution) and resolves `jsPlugins` relative to the config file declaring them. `effect-config/oxlint/base.json` already extends the bundled `@effect/tsgo` recommended preset, so `.oxlintrc.json` only needs to extend `effect-config/oxlint/base.json` (or `react.json`):

```json
{
  "$schema": "./node_modules/effect-config/dist/effect-tsgo/oxlint-schema.json",
  "extends": ["./node_modules/effect-config/oxlint/base.json"]
}
```

Oxlint reads every file that Git doesn't ignore, so list `node_modules` in `.gitignore` before the first run. Without that line, a run on two small files took more than 50 seconds instead of 3.

`oxlint/base.json` loads the curated `anti-slop` JS plugin directly from `effect-config` (no vendored files needed in consumer repositories), enables high-signal global `@effect/tsgo` and TypeScript rules (`any-unknown-in-error-context`, `unsafe-effect-type-assertion`, `effect-try-without-catch`, `process-env-in-effect`, `global-console-in-effect`, `global-date-in-effect`, `global-timers-in-effect`, `promise-all-in-effect`, `promise-race-in-effect`, `new-promise`, `extends-native-error`, `service-not-as-class`, `global-random-in-effect`, `nested-effect-gen-yield`, `global-fetch-in-effect`, `prefer-schema-type-property`, `missing-concurrency-option`, `crypto-random-uuid-in-effect`, `deterministic-keys`, `sql-tagged-row-type-to-sql-schema`, `typescript/no-explicit-any`), and enforces `process-env`, `global-console`, and `strict-effect-provide` across `src/**/*.{ts,tsx}`.

For stricter Effect boundary hygiene (opt-in, leaving `oxlint/base.json` backwards-compatible for existing repositories), extend `./node_modules/effect-config/oxlint/strict-boundaries.json`:

```json
{
  "$schema": "./node_modules/effect-config/dist/effect-tsgo/oxlint-schema.json",
  "extends": ["./node_modules/effect-config/oxlint/strict-boundaries.json"]
}
```

`oxlint/strict-boundaries.json` extends `oxlint/base.json` and enables:

- `anti-slop/no-raw-json-parse`: disallows raw `JSON.parse(...)` inside `src/**` or in a function that a call into Effect runs (allowing `JSON.stringify`); decode with `Schema.decodeUnknownEffect(Schema.fromJsonString(...))` or `Schema.decodeUnknownSync(Schema.fromJsonString(...))`.
- `anti-slop/no-throw-in-effect`: disallows `throw` in a function that a call into Effect runs, because the error becomes an untyped defect there. Every function of `Effect`, `Stream`, `Layer`, `Channel`, `Sink`, `Schedule` and the `Ref` modules counts, such as `Effect.gen`, `Effect.forEach`, `Effect.catchTag` and `Stream.map`, and so does the `catch` of `Effect.try`. A `throw` is allowed in the `try` of `Effect.try` and `Effect.tryPromise`, in a plain function inside an Effect, and in a function that is only passed on, as in `Effect.succeed({ read: () => … })`. Yield a `Schema.TaggedError` or `Effect.fail(...)` instead.
- `anti-slop/no-run-promise-in-effect-test`: disallows `Effect.runPromise` and `Effect.runSync`, called or at the end of a pipe, inside `test(...)` / `it(...)` callbacks in Vitest test files (`vitest`, `vite-plus/test`, `@effect/vitest`), allowing `bun:test` files, lifecycle hooks, and standalone scripts; use `it.effect` or `it.live` from `@effect/vitest`.
- `effecttsgo/prefer-schema-tagged-error`: enforces `Schema.TaggedError` over `Data.TaggedError`.

To refuse `JSON.parse` in more folders, name the ones to add. `src` always counts. A name counts at the top of the repository and deeper, such as `packages/app/scripts`, and `.` stands for the whole repository. Patterns such as `scripts/**` are refused:

```json
{
  "rules": {
    "anti-slop/no-raw-json-parse": ["error", { "folders": ["scripts"] }]
  }
}
```

The four core boundary-enforcement `anti-slop` rules in `oxlint/base.json` prevent recurring agent mistakes mechanically:

- `anti-slop/require-try-promise-abort-signal`: requires `Effect.tryPromise` callbacks to accept and forward the `AbortSignal`, unless the work is wrapped in or piped into `Effect.uninterruptible`. A timeout, a race, a fork or `Effect.interruptible` between the two can still interrupt the work, so the rule reports that. Disable the rule on a line, and say why, when the API you call takes no signal or the work is uninterruptible in another way, as in the acquire step of `Effect.acquireRelease`.
- `anti-slop/require-excess-property-error`: requires calls that decode a value, such as `Schema.decodeUnknownSync`, to pass `{ onExcessProperty: "error" }`.
- `anti-slop/no-cloud-sdk-in-src`: blocks cloud-vendor and infrastructure SDK imports inside `src/` so application code stays cloud-free.
- `anti-slop/require-disable-comment-reason`: requires `-- <reason>` on every `oxlint-disable` or `eslint-disable` directive.

Run typechecking and linting in wrapper mode (including opt-in `@effect/tsgo` `tsrs` mode, or single-pass when Oxlint covers every file included by `tsconfig.json`):

```bash
effect-tsgo tsc --noEmit
effect-tsgo oxlint --type-aware
# Opt-in tsrs mode (always keep standalone tsrs --noEmit or tsc --noEmit alongside --tsrs-lint,
# because Oxlint skips .gitignore-matched files even when tsconfig.json includes them):
effect-tsgo tsrs@7.1.0 --noEmit
effect-tsgo --tsrs-lint oxlint --type-aware
# Single pass (only when Oxlint covers every tsconfig file):
effect-tsgo oxlint --type-aware --type-check
```

## Run whole-project checks on another computer

A type check or a type-aware lint of a whole project can need more memory than a small computer has. A setting on that computer makes `effect-tsgo` hand such a run to a command of your choice. Without the setting, every run stays on the computer that starts it.

Write the command to `effect-config/hand-off.json` in `$XDG_CONFIG_HOME`, or in `$HOME/.config` when that variable isn't set:

```json
{ "command": ["run-elsewhere", "--"] }
```

`effect-tsgo tsc --noEmit` then runs `run-elsewhere -- effect-tsgo tsc --noEmit` in the same folder and ends with its exit status. The command sets up the project on the other computer. It has to copy every file that `git ls-files -co --exclude-standard` lists and install the packages there.

Exactly these two forms are handed over, and every other run stays:

- `effect-tsgo tsc --noEmit`, with or without `-p PATH`, and also with a version, such as `tsc@7.0.2`.
- `effect-tsgo oxlint --type-aware`, `--type-check` or both, with or without folders and files to lint. A lint that names only files stays.

A check in one of these forms also stays when a copy would lack part of the project:

- The current folder, a path in the arguments, or the `tsconfig.json` or `.oxlintrc.json` in one of those folders is ignored by Git or outside the worktree.
- A path is absolute or doesn't exist.
- `node_modules` is a link, because its packages belong to another folder.
- The repository has submodules, because Git lists them without their files.

A handed-over check judges what a fresh clone with your changes holds, as CI does. It doesn't see source files that Git ignores, such as generated types, or files outside the worktree that a `tsconfig.json` includes. Keep the check on your own computer when those matter. `EFFECT_CONFIG_HAND_OFF=off` switches the setting off for one run:

```bash
EFFECT_CONFIG_HAND_OFF=off bun run check
```

The command gets the same variable, so it can't hand the run over again on this computer. Pass the variable on if the other computer has such a setting too. If the command isn't installed, `effect-tsgo` says so and runs the check itself. If the setting file holds something else than a command, `effect-tsgo` stops with exit status 1.

The setting reaches `bun run check` only when `node_modules/.bin/effect-tsgo` belongs to `effect-config`. A direct `@effect/tsgo` dependency puts its own command there. `effect-config tsgo` always runs the check itself.

## Formatting with `bun fmt`

Use Bun's built-in `bun fmt` instead of Prettier or `oxfmt` (zero formatter `devDependencies`). Configure `[fmt]` in `bunfig.toml`:

```toml
[fmt]
printWidth = 80
```

Add `ignorePatterns = [...]` under `[fmt]` when a repository needs to skip generated or vendored folders, and add:

```json
{
  "scripts": {
    "format": "bun fmt",
    "format:check": "bun fmt --check"
  }
}
```

## Tests: native Bun 1.5 `bun test` (Bun-only repos) and shared Vitest preset (web apps)

On Bun 1.5+, Bun-only repositories (CLIs, services, libraries, scripts) run tests natively with `bun test` and zero `vite-plus` overhead:

- Write plain tests with `"bun:test"` and Effect tests (`it.effect`, `it.layer`, `it.live`, `TestClock`) with `"@effect/vitest"` pinned to the exact `effect` version.
- Use `bun test --timeout 30000` in the `test` script when integration tests need more than Bun's 5-second default. Bun 1.5.0 ignores `timeout` under `[test]` in `bunfig.toml`. A plain `bun test` doesn't use the script, so pass `test-command: bun run test` to `effect-verify.yml` too.

For Vite web apps (or repositories that keep Vitest), use `effect-config/vitest` (`bunVitest` and `BUN_TEST_PATTERN`) together with `effect-test` (`node_modules/.bin/effect-test`) instead of copying custom Vitest pool workers and `scripts/run-tests.ts` across repositories. Write Effect tests with `it.effect` (and `it.live` for real time) from `@effect/vitest`, pinned to the same exact version as `effect`.

```bash
bun add -D --exact vite-plus @effect/vitest
```

```ts
// vite.config.ts
import { defineConfig } from "vite-plus";
import { bunVitest } from "effect-config/vitest";

export default defineConfig(bunVitest());
```

```json
{
  "scripts": {
    "test": "export BUN_TEST_OPTIONS=\"$BUN_OPTIONS\"; [ -z \"$BUN_OPTIONS\" ] || export BUN_OPTIONS=; env bun --no-env-file ./node_modules/.bin/effect-test"
  },
  "overrides": {
    "@oxlint/plugins": "$@oxlint/plugins",
    "oxlint": "$oxlint",
    "vite": "npm:@voidzero-dev/vite-plus-core@8.4.4001",
    "vitest": "5.1.2"
  }
}
```

Pass `{ envMode: "isolated" }` when a repository excludes local `.env` files during tests, and `{ bunMetaAliases: true }` when imported sources rely on `import.meta.dir` or `import.meta.path`. When `config.plugins` is set for a Vite web app, `bunVitest` keeps normal Vite `.env` and Oxc build settings outside Vitest.

To speed up pull-request checks, use declared path selection (`pull-request-test-command` / `pull-request-test-groups` or `effect-config checks`), and fall back to full runs on shared, unknown, or new files and on `main` and manual runs.

The overrides keep one copy of Oxlint, Vite and Vitest. `$oxlint` takes the version in your own `devDependencies`, which has to be one that `@effect/tsgo` accepts. Copy the versions of `vite` and `vitest` from the `package.json` of the `vite-plus` that you install. Set `flavor = "prettier"` under `[fmt]` in `bunfig.toml` as well, because `bun fmt` switches to another style when it finds `vite-plus`. It then skips TOML files.

If tests must ignore local `.env` files, pass `{ envMode: "isolated" }` as the second argument to `bunVitest`, and pass test inputs through the shell. `env = false` at the top of `bunfig.toml` keeps Bun from loading these files in other commands. It doesn't keep them out of the tests, because `effect-test` hands the files to its workers itself. If a test starts Bun itself, set `env = false` as well, because that process reads the files again.

## One CI pattern for every repository

1. A pull request runs the quick checks and the tests that its change can affect, merged into the newest `main`. A waiting run keeps the workflow file that it started with. When `main` has changed that file since, the run takes the newest `main` from before that change.
2. On `main` every test runs, on exactly the content that `main` holds. A test that a pull request passed on that same content counts and doesn't run twice. Manual runs run every test again. A repository can [run less there, and everything once a day](#run-less-on-main-and-everything-once-a-day).
3. While the newest full run on `main` fails, one open issue says so. It closes when `main` passes.
4. Nothing installs, releases or deploys a commit of `main` before its full run has passed.

### Add it to a repository

A Bun repository with `effect-config` in `devDependencies` needs this file, `.github/workflows/ci.yml`. Pin the workflow and the dependency (`github:MaxFabian25/effect-config#<sha>`) to one commit.

```yaml
name: CI
on:
  pull_request:
  push:
    branches: [main]
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: ci-${{ github.run_attempt == 1 && (github.event_name == 'pull_request' || github.event_name == 'push') && github.ref || github.run_id }}
  cancel-in-progress: ${{ github.event_name == 'pull_request' && github.run_attempt == 1 }}
jobs:
  verify:
    permissions:
      actions: read
      contents: write
      issues: write
      pull-requests: read
    uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@<sha>
    with:
      test-command: bun run test
```

Two settings matter besides the file. Issues have to be turned on, or a failing `main` can't open one. And a repository whose branch is called `master` names it twice: under `push`, and as `branch: master` for the shared workflow. Without the second one, nothing reports and `tested` never moves.

First attempts on the same branch or pull request share a `concurrency` group. A new push cancels an older check of a pull request. On `main` it lets the running check finish and replaces one that still waits, because the newest commit contains the older ones. Each manual run and rerun gets its own group, so that it can't replace the newest push.

The calling job grants four rights, because GitHub compares them with what the workflow can ask for in any run. The job for a pull request can only read. The job for `main` can write, and only its last steps, which report, get the token. They run after your code on the same machine, so code that wants to can still reach it. When your tests run code that you don't trust, pass `report: false` and report with `main-status.yml`, which has jobs of its own and waits for a runner again.

`effect-verify.yml` reads Bun's version from `packageManager` in `<working-directory>/package.json` by default (failing closed if missing or mismatched; pass `bun-version` only to override), checks types, lint, format, dependencies, the repository's setup and its workflows, and then runs the tests. Set `combined-type-check: true` only after verifying that Oxlint covers every file included by `tsconfig.json`. Set `run-docs: true` to check the Markdown too. `run-doctor: false` leaves the setup check out. On a pull request it also runs [the ratchet](#move-existing-code-to-effect-with-a-count-that-only-falls-effect-config-ratchet), which `run-ratchet: false` leaves out.

Two commands of your own can look at a pull request itself. `pull-request-first-command` runs as soon as the packages are installed, and a failure skips the checks and the tests. Use it for a mistake in the pull request's text, which no test would change. `pull-request-command` runs last, also after a failure. When the first command fails for a pair, each of the two is tested alone. Both find the pull request's number in `$PULL_REQUESTS` and a token in `$GITHUB_TOKEN`. Read the text from GitHub's API, because the run's event keeps the old text when somebody corrects it and starts the run again.

#### Add a check that needs a secret

A check in a job of its own waits for a runner again. To run it in the same job, give it to `after-tests-command`:

```yaml
jobs:
  verify:
    # The rights and `uses` stay the same.
    with:
      after-tests-name: Check the printer
      after-tests-setup-command: |
        if [ "$GITHUB_EVENT_NAME" = push ] && git diff --quiet origin/tested HEAD -- printer; then echo needed=false >> "$GITHUB_OUTPUT"; fi
      after-tests-command: PRINTER_KEY="$AFTER_TESTS_SECRET" bun run check:printer
    secrets:
      after-tests-secret: ${{ secrets.PRINTER_KEY }}
```

- **When it runs:** after the tests in every run, also when a check or a test has failed. It is left out when the packages, `setup-command` or `pull-request-first-command` failed. It may take 45 minutes (`after-tests-timeout-minutes`) and gets no second try.
- **When it fails,** the run fails, and `tested` stays where it is. The step has the name that you gave it, and the issue about `main` names what failed: `verify`, your check or both.
- **Only when it has to run:** `after-tests-setup-command` runs right before it, for up to 15 minutes, and gets no secret. Let it install what the check needs. When it writes `needed=false` to `$GITHUB_OUTPUT`, the check is left out and the run can pass. Compare a push with `origin/tested`, as above, and not with `HEAD^1`. That branch moves only when the check has passed too, so a change that failed or came earlier in the same push still counts.
- **The secret** is in `$AFTER_TESTS_SECRET` for the check alone. The packages and tests before it ran on the same machine, so code that wants to can still reach it. A fork's pull request gets none, so let the command pass or skip without it there.
- **Without a secret,** use [`.effect-checks.json`](#run-rust-swift-python-or-browser-checks-only-when-their-files-change), which picks the checks by their files for you.

#### Test two approved pull requests at once

When approved pull requests wait for a runner, call `effect-verify-pairs.yml` instead. It takes the same inputs and does the same, and grants two more rights:

```yaml
on:
  pull_request:
    types: [opened, synchronize, reopened, auto_merge_enabled]
jobs:
  verify:
    permissions:
      actions: write
      contents: write
      issues: write
      pull-requests: read
      statuses: write
    uses: MaxFabian25/effect-config/.github/workflows/effect-verify-pairs.yml@<sha>
    with:
      required-check: test
```

- **Who is paired:** a pull request counts as approved while auto-merge is on. When the run of one starts, it takes the approved one that has waited longest, if both merge into `main` without a conflict, and tests the two together. A pull request from a fork, or one whose commit has failed, is tested alone.
- **When both pass,** the first one merges by its own run. The other one gets the check that `required-check` names, merges by it, and its waiting run ends. This happens only while both are still approved at the commits that were tested. The run on `main` for either one finds the results of both.
- **When the pair fails,** each of the two is tested alone, and neither joins another pair with this commit. So a change that fails holds the other one up for one test.
- **A partner whose own run starts meanwhile** ends that run, so that the runner takes something else. The run starts again if the pair doesn't pass. If the pair's runner is lost, the next approved pull request that starts puts this right. Until then, somebody can restart the cancelled run by hand.
- **Your own commands:** `pull-request-first-command` and `pull-request-command` find the numbers of both pull requests in `$PULL_REQUESTS`, with a space between them. `HEAD^1` is `main`, and `HEAD^2` holds both changes. The token in `$GITHUB_TOKEN` can write to the repository and end or restart runs here, so give both only commands that you trust.
- **One partner, one run:** the run that takes a partner makes the reference `refs/pairs/<commit>`, which GitHub lets only one run do. It goes when the partner has merged by the pair, or when the run tests nothing with it after all. After a pair that didn't pass it stays, so that this commit isn't a partner again. It does no harm, and you can delete it once that commit's pull request is closed.
- **The branch's rule** has to ask for a check that comes from GitHub Actions or from any source, and not for an up-to-date branch.

In a repository with another language, or with several jobs, use `run-tests.yml` or jobs of your own, and report with `main-status.yml`:

```yaml
jobs:
  main:
    needs: verify
    if: always()
    permissions:
      actions: read
      contents: write
      issues: write
    uses: MaxFabian25/effect-config/.github/workflows/main-status.yml@<sha>
    with:
      results: ${{ toJSON(needs) }}
```

This is the `verify` job for Python and one for Swift:

```yaml
verify:
  uses: MaxFabian25/effect-config/.github/workflows/run-tests.yml@<sha>
  with:
    python-version: "3.14"
    test-command: uv run --with pytest pytest -q
```

```yaml
verify:
  uses: MaxFabian25/effect-config/.github/workflows/run-tests.yml@<sha>
  with:
    runs-on: macos-latest
    test-command: swift test
```

`run-tests.yml` installs only what you name: `python-version`, `node-version`, `bun-version`, and Git LFS with the stored files for `lfs: true`. Install the rest in `setup-command`, such as `npm ci`.

When neither workflow fits, write your own jobs and keep `main` as it is, with every job of the full run in `needs`. Keep the full run in one workflow, because each workflow that calls `main-status.yml` moves `tested` by itself. A job that is skipped on `main` counts as not passed.

If a job can lack a runner, keep it in `needs` and pass its exact ID on every run. Use the same condition for `runner-available` as for the job. For example, if `ios-build` uses `if: vars.MACOS_RUNNER != ''`, add these inputs beside `results`:

```yaml
unavailable-job: ios-build
runner-available: ${{ vars.MACOS_RUNNER != '' }}
```

When the runner is missing, GitHub can skip that job and report incomplete coverage in the summary. Every other job must pass, with at least one passing job. The summary names the skipped job. The workflow leaves `tested` and the issue unchanged.

If runs overlap, the latest failure or full pass decides whether the issue stays open. For example, a failed Linux test still opens an issue if a newer run passes Linux and skips the Mac. A cancellation or an unexpected skip counts as a failure. With `effect-verify.yml`, a run that somebody cancels while it still waits for a machine says nothing, and an older run that fails then opens the issue.

If you offer manual diagnostics, reserve a distinct `run-name` for them and skip the `main` job on those runs. On full runs, pass that name as `diagnostic-title` to `main-status.yml`. A newer `workflow_dispatch` run with that exact title then leaves the full run in charge of the issue. Pushes still count even with the same title. By default, all manual runs count.

The issue for a failing `main` says that the report left `tested` where it was. If a failure means something else in your repository, say so in `failure-note`, which replaces that sentence. For example, a job may check a commit after it was deployed:

```yaml
failure-note: "When only `deploy-check` failed, this commit may already be live."
```

### Choose the tests of a pull request

By default a pull request runs the full `test-command`. List the test files in `.effect-tests.json`, and `effect-verify.yml` runs `effect-config tests` instead:

```json
{
  "files": ["src/**/*.test.ts", "tests/**/*.test.ts"],
  "run": "bun test --parallel=3 --timeout 30000",
  "select": "bun scripts/affected.ts",
  "also": { "page check": "bun run check:page" }
}
```

- **`run`** gets the options for a report and the chosen files added at its end. It may fail only because of a test, so put a coverage limit or another check under `also`. Set `"runner": "vitest"` when it starts Vitest. With `bun test`, keep `--parallel`, because Bun writes no report when a test ends its process without it.
- **`select`** prints a JSON list of the test files that the difference between `$BASE_SHA` and the checkout can affect, or `{ "everything": "the reason" }`. Without it, every test runs. They all run too when the list leaves out a test file that the change edits. When the list is empty, the run says which files changed that no test reads.
- **`also`** holds commands that run after the test files. `select` can name them too. Each runs once per content.
- **`alsoAtOnce`** is a number, such as `2`. So many commands of `also` then run side by side, and they start together with the test files. Each command's output comes in one piece when it ends, and all of them run to their end after a failure, so the next run repeats only what failed. A command must not write where another one or a test reads, and it must leave no change that `git status` shows. Put the longest first. Without this setting they run one after another once the test files have passed, and the first failure ends the run.
- **`alsoBesideFromGiB`** is a number of GiB, such as `4`. Where the computer or the container has less memory, the commands of `alsoAtOnce` start once the test files have ended, and still run side by side. Set it when the files and the commands together need more than some of your machines have.
- **`parts`** shares the tests between jobs that run side by side, such as `{ "decks": ["tests/deck-*.test.ts", "page check"] }`. One job runs `effect-config tests --part decks`, and another `--part rest`, which holds everything that no part lists. Each test is in exactly one part, and a pattern that matches no test stops the run. `select` names the tests of all parts. Vitest also runs each file whose path contains a chosen one, so `--part` refuses `"runner": "vitest"`. `effect-verify.yml` runs the tests in one job, so this is for a workflow of your own.
- **`inputs`** is a command that prints what the tests read from outside the checkout, such as the commit of another repository. A pass counts later only when it prints the same.
- **`selectInputs`**, set to `true`, lets `select` also judge a change of `inputs`, so that not every test runs again after it. `select` then finds what `inputs` printed for the earlier pass in `$BASE_INPUTS`, and names the tests that the difference can affect as well. The variable is empty when `inputs` still prints the same.
- **`anyProcessor`** is a command that prints a JSON list of the names whose pass on one processor also counts on another with the same operating system, such as ARM and x64 on Linux. Leave out each test that compiles, starts a compiled program or names a platform, because its result can differ. A failure counts on every processor. Without this command, or when it fails, a pass counts only on its own processor.
- **`skipped`** says why tests may be skipped, in rows such as `{ "files": ["tests/mac.test.ts"], "on": ["linux", "win32"], "why": "These tests start Mac programs." }`. Without `on`, a row holds on every system. A row whose files are gone stops the run.
- **`unexplainedSkips`**, set to `"fail"`, fails the run when a file skips a test, or holds none, and no row of `skipped` explains it on this system. So a tool that disappears from a machine can't turn its tests off without a word. Set it to `"warn"`, or leave it out, to get a warning only.
- **`sameMachines`**, set to `true`, says that all runs on one system have the same tools, as on GitHub's own machines. A file with a skipped test then counts as passed in a pull request too, because `main` would skip that test again.

`bunx --no-install effect-config tests` runs the same choice on your computer, and `--list` only names it.

The command runs each test only when it has to:

- **On `main`,** it leaves out the files that ran and passed in a pull request on exactly the same content, system and `inputs`. When one file differs, everything runs. That full run is what finds a test that `select` misses. A file with a skipped test or without any test runs again, because the other machine may have what those tests need. Skip a single test with `test.skipIf(!hasTool)`, because no report shows a test that an `if` around it left out. The type check, lint, format, setup and workflow checks also run once per content. A pass counts only for a run with the same version of the workflow and the same settings of these checks, so give the workflow the same settings for every event.
- **On a later push to a pull request,** it also leaves out the files that passed for an earlier push, when `select` doesn't name them for the difference between the two.
- **A failed file** runs once more by itself, unless the pull request changes that file. If it then passes, the run passes with a warning called "Unreliable test". The passes of the other files are kept. When the report doesn't explain the failure, as after an uncaught error in Vitest, every file of the run counts as failed.
- **A run by hand** runs everything.

Each run writes the names of the files that passed into its own log, packed into one line, and later runs read them there. Logs don't count towards the storage of a private account, which can be full for the rest of a month. The run fails when the report and the exit code disagree or when a chosen file is missing from the report, so a broken test launcher can't hide a failure.

#### Test on several systems

Call the workflow once for each system with a `matrix`. It runs on GitHub's Linux, macOS and Windows machines. A pass counts only on the same system and processor.

```yaml
jobs:
  test:
    strategy:
      fail-fast: false
      matrix:
        os: [macos-latest, ubuntu-latest, windows-latest]
    # The rights stay the same.
    uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@<sha>
    with:
      runs-on: ${{ matrix.os }}
      report: false
      # The workflow downloads actionlint for Linux only.
      run-actionlint: ${{ matrix.os == 'ubuntu-latest' }}
```

Report with `main-status.yml` and `needs: test`, so that `tested` moves only when every system has passed.

#### Keep downloads and build results between runs

GitHub's own machines start empty. Two folders can last from one run to the next, such as those of a compiler that is a large download:

```yaml
with:
  runs-on: ${{ matrix.os }}
  tool-cache: my-compiler
  tool-cache-files: scripts/compiler.ts
  build-cache: my-build
  build-cache-files: |
    src/**
    bun.lock
  setup-command: echo "BUILD_DIR=$RUNNER_TEMP/my-build" >> "$GITHUB_ENV"
```

- **`tool-cache`** is a folder in `$RUNNER_TOOL_CACHE` for downloads. Your script puts them there when they are missing. A new download is saved when a file in `tool-cache-files` changes.
- **`build-cache`** is a folder in `$RUNNER_TEMP` for what a build tool can reuse. A run starts from the newest results of `main`, also when the sources have changed, so the tool itself has to notice what is out of date. Only a run on `main` that passed saves the folder. A change in `tool-cache-files` starts an empty one.

A self-hosted runner that keeps its disk doesn't need them.

#### Run less on `main`, and everything once a day

After a merge, `main` runs every test that has not passed on the same content. When your changes wait for the machine that runs them, let a push to `main` leave out the tests that no change can reach. Turn on the daily run in the same step:

```yaml
on:
  pull_request:
  push:
    branches: [main]
  schedule:
    - cron: "37 4 * * *"
  workflow_dispatch:
jobs:
  verify:
    # The rights and `uses` stay the same.
    with:
      main-affected-only: true
```

The price is that `tested` can move to a commit with a fault that `select` missed, until the daily run finds it. Leave this off where such a fault must not get that far.

- **A push** runs the tests that `select` names for the changes since the last run on `main`, except those that already passed for a merged pull request and that nothing merged since its run can affect. So after two merges, `main` runs the tests that both can affect. A push also runs those that last passed there more than 30 hours ago, so a daily run that stops can't go unnoticed.
- **The daily run** and a run by hand run everything. When one of them fails, the issue opens even if a newer push has passed. When `main-status.yml` reports instead (`report: false`), pass the time on to it for this: `chosen-at: ${{ needs.verify.outputs.chosen-at }}`, where `verify` is your job that calls `effect-verify.yml`.
- **One full run a day:** GitHub can start a scheduled run many hours late. When you have started a full run by hand by then, the scheduled one ends without a test. It looks for one that somebody started on the main branch since the time in `cron`, and that still runs, passed or failed. One that was cancelled doesn't count. So another scheduler can start the run on time with `gh workflow run`, and GitHub's own stays as the fallback. Everything runs when GitHub gives no answer, when `cron` names no single minute and hour, and when you start the scheduled run again. Write the time in UTC, without `timezone`.
- **Other jobs in the same workflow** still run then, because they don't know what `effect-verify.yml` found. To leave them out too, [ask before all of them](#leave-out-other-jobs-of-a-repeated-daily-run).
- **A failed test** runs on each push until it has run and passed on a later commit. The same holds for a test that a stopped run didn't get to. After a run that failed or was stopped in its tests and left no results, such as one that lost its runner, the next push runs everything.
- **Everything runs** when `select` fails or asks for it, when `inputs` prints something new without `selectInputs`, and after a change to the version or the settings of the workflow.

To keep a slow command out of every push, name it under `daily` too:

```json
{
  "also": { "page check": "bun run check:page" },
  "daily": ["page check"]
}
```

A push then leaves it to the daily run, also after a change to the workflow and when its last pass is older than 30 hours. After a failure or a stopped run, each push runs it until it has passed on a later commit, so the issue stays open that long. When the earlier results of `main` can't be read, a push runs it too, unless it has passed on exactly this content, such as in the pull request. A pull request still runs it when `select` names it.

`select` can name more tests on `main` than for a pull request, because only the daily run comes after it. `$GITHUB_EVENT_NAME` is `push` there.

To select tests with a command of your own, compare with `$BASE_SHA`, the commit that GitHub merged the pull request into:

```yaml
with:
  test-command: bun run test
  pull-request-test-command: bun run verify:affected --base "$BASE_SHA"
```

For a few independent groups of tests you can list their inputs directly in the caller of `run-tests.yml`:

```yaml
with:
  python-version: "3.14"
  test-command: uv run --with pytest pytest -q
  pull-request-test-command: uv run --with pytest pytest -q tests/test_cli.py
  pull-request-test-groups: |
    [
      {"paths": ["README.md", "tests/test_cli.py"]},
      {"paths": ["export.py", "tests/test_export.py"], "run": "uv run --with pytest pytest -q tests/test_export.py"}
    ]
```

List exact paths from the repository root in the JSON array. Include each test file and every file it reads. An edit to the README runs the CLI check alone. An edit to `export.py` also runs the export tests.

On each attempt, the workflow runs `pull-request-test-command` first and then each matching group once, in the order listed. Each command runs in its own Bash process. A failure stops that attempt.

Leave shared inputs out of the list. An unlisted file, an addition, a removal, a rename, a file mode change, or an uncertain comparison runs the full `test-command`. Include the quick checks in that command too.

On `main` and on a run by hand, the workflow runs `test-command` with `VP_REMOTE_CACHE=off`. Use a full command such as `bun --bun vp test run`. If it runs a Vite+ task instead, use `vp run --no-cache test` to turn off local results.

##### Leave out other jobs of a repeated daily run

Give the workflow a first job that asks once, and let every other job wait for it:

```yaml
jobs:
  today:
    # Keep this name. The report of a run by hand looks for it in a newer scheduled run.
    name: Look for a full run today
    if: github.event_name == 'schedule'
    continue-on-error: true
    runs-on: ubuntu-latest
    permissions:
      actions: read
    outputs:
      found: ${{ steps.look.outputs.found }}
    steps:
      - id: look
        uses: MaxFabian25/effect-config/.github/actions/find-full-run@<sha>
  verify:
    needs: today
    if: ${{ !cancelled() && needs.today.outputs.found != 'true' }}
    # The rest stays the same.
```

Give your other jobs the same `needs` and `if`, and add `needs.verify.result != 'skipped'` to the `if` of the job that calls `main-status.yml`, or it counts the jobs that were left out as a failure. Keep `today` out of that job's `needs`, because a push skips it, which would count as a failure too. The action goes by the job of `effect-verify.yml` or `effect-verify-pairs.yml`, so a workflow without one of them can't use it.

Without this, `main-status.yml` still leaves `tested` and the issue alone after such a run, also when one of your other jobs failed in it. A deployment has to ask for `needs.verify.outputs.tested == 'true'`, because `needs.verify.result` is `success` although nothing was tested.

### Run Rust, Swift, Python or browser checks only when their files change

List them in `.effect-checks.json`. `effect-verify.yml` runs them before the tests, and `bunx --no-install effect-config checks` runs the same choice on your computer. Leave out `--bun` there, because it makes every `node` that a check starts Bun.

```json
{
  "checks": [
    {
      "name": "rust",
      "paths": ["crates/**"],
      "run": "cargo test --locked --workspace"
    },
    { "name": "ios", "paths": ["apps/ios/**"] }
  ],
  "ignore": ["src/**", "tests/**", "docs/**", "**/*.md"]
}
```

- **`paths`** are the files that the check reads. **`ignore`** lists files that none of the checks reads.
- **Any doubt runs them all:** a file in neither list, a workflow, a lockfile, a manifest, compiler settings, this file, a base that can't be compared, or a run that is not for a pull request.
- **A path that matches no file is an error**, so a rename can't quietly switch a check off.
- **A check that uses Rust** needs a GitHub-hosted runner, because [the doctor reports it anywhere else](#rust-or-playwright-on-a-self-hosted-runner). Give `effect-verify.yml` the input `runs-on: ubuntu-latest`, or leave out `run` and give the check a job of its own there.
- **A check without `run`** belongs to a job of its own, for example on another runner. `effect-config checks --list` writes the chosen names to the step output `checks`. Put the condition on that job's steps, not on the job, so that it still passes on `main`.

### Use what has passed

`effect-verify.yml` and `main-status.yml` move the branch `tested` to each commit whose full run passed, and only forward. It creates the branch the first time.

- **Outside GitHub Actions**, let the installer or the host read `tested` instead of `main`.
- **In GitHub Actions**, put the release or deployment in the same workflow, with `needs: verify` and `if: needs.verify.outputs.tested == 'true'` (or `main`, if that job reports). A workflow on `push` to `tested` never starts, because GitHub starts none for a push that a workflow makes.

For a separate release workflow triggered by a tag or by hand, check out the
release and use [require-tested](.github/actions/require-tested/action.yml)
immediately before publishing. Pin it to the same commit as the shared workflows.
It reads the live tag or branch and `tested`. Both must point to the commit that
started the run, and the checkout must still be at that commit. If the full run
is still in progress, wait for it to pass and rerun the release.

### Unreliable tests

One unreliable test on `main` would hold back every deployment. So when a test command or a check fails, both workflows run the same command once more, unchanged. (`effect-config tests` repeats only the files that failed, as described above.) If it passes, the step passes with a warning called "Unreliable test". If it fails again, the step fails. This works for a command in any language.

There is no second try in these cases, and the log says which one it was:

- **The pull request changes a test file.** That is where an unreliable test comes in, so it has to pass the first time. The workflow goes by the usual names, such as `tests/`, `queue.test.ts`, `test_queue.py` and `QueueTests.swift`. When an older test is the one that failed, run the job again.
- **The checkout holds new or changed files after the first try.** Some test tools write a missing snapshot and fail, and would then pass. Files that Git ignores don't count.

Both tries share the step's time limit. The second one starts in the same checkout, so a test that fails only in a fresh one gets the warning on every run.

### Runners, time limits and permissions

- **Runner:** the workflows use the runner that the repository variable `CI_RUNNER` names. Without it they use `ubuntu-latest`, which costs paid minutes in a private repository and nothing in a public one. The input `runs-on` overrides both. A fork's pull request never uses `CI_RUNNER`. A repository with another owner can use these workflows on GitHub's runners only, so it leaves `CI_RUNNER` empty. `effect-verify.yml` downloads actionlint on Linux only, so install it yourself on a runner that isn't Linux or set `run-actionlint: false`.
- **Time limits:** time in GitHub's queue doesn't count towards a job's limit. When several runners share one computer and a runner takes a job before its turn, that wait does count. So the job gets 240 minutes (`timeout-minutes`), each step that runs tests or your setup gets 45 (`test-timeout-minutes`), which has to hold both tries, and each step that installs or downloads tools gets 15. The checkout has only the job's limit. A run that never gets its turn on the runner can't open an issue when the reporting job waits for the same runner. `tested` stays where it is, and the next push to `main` tests everything again.
- **Permissions:** a job for a pull request can only read, except [the one that tests two at once](#test-two-approved-pull-requests-at-once). On `main`, the job of `effect-verify.yml` may also write issues and move `tested`, and only its last steps get the token. In `main-status.yml`, one job may write issues and another may move `tested`, and neither runs code from your repository.

## Check a repository

Inspect one or more repositories for Effect 4, TypeScript 7, Bun, Oxlint, VS Code, CI, and GitHub ruleset drift (in a repo with `effect-config` installed):

```bash
bunx --no-install --bun effect-config .
bunx --no-install --bun effect-config --strict ../app-a ../app-b
bunx --no-install --bun effect-config --github ../app-a
bunx --no-install --bun effect-config --json ../app-a
```

The package also installs the same command as `effect-doctor`, its earlier name. Use `effect-config` in new scripts. The npm package called [`effect-doctor`](https://www.npmjs.com/package/effect-doctor) is a different project, and `bunx effect-doctor` downloads that one when `effect-config` isn't installed.

### Checks

In a workspace, the pin and Vite checks also read each package that `workspaces` in `package.json` or `packages` in `pnpm-workspace.yaml` names. They know nested patterns, such as `apps/*/web` and `packages/**`, and exclusions, such as `!packages/old`. With `**` or braces, they leave out `dist`, `target` and `coverage`. A package whose `package.json` can't be parsed is reported as `package-json-invalid`, and a broken `pnpm-workspace.yaml` as `pnpm-workspace-invalid`.

1. Exact pins and version parity across `effect` and co-released `@effect/*` packages.
2. Exact pins (`@effect/tsgo`, `oxlint`, `oxlint-tsgolint`, `@oxlint/plugins`), `oxlint` / `@oxlint/plugins` parity, and `@effect/tsgo` / `oxlint-tsgolint` lockstep compatibility. For a dependency on `catalog:` or `catalog:<name>`, all checks use the version from the catalogs in the root `package.json` and in `pnpm-workspace.yaml`.
3. Retired standalone `@effect/ui`, `@effect/ui-kit`, and `pkg.pr.new/Effect-TS/ui` tarball detection, plus `@effect/ui-devtools` exact-pin parity with `effect` (and cross-repo `effect` version drift when multiple directories are passed).
4. Bun projects need a valid `bunfig.toml` with `bun = true` under `[run]` and `printWidth = 80` under `[fmt]`. Under `[install]`, `minimumReleaseAge` must be a finite number of at least 86,400 seconds (one day). The checker ignores examples inside strings and reports malformed TOML as `bunfig-invalid`. It warns about `timeout` under `[test]`, which Bun 1.5.0 ignores (`bunfig-test-timeout`). Bun projects also require an exact `"packageManager": "bun@X.Y.Z"` pin matching any declared `@types/bun` version and the tag of every `FROM oven/bun` image in Dockerfiles (`bun-package-manager-missing`, `bun-package-manager-range`, `bun-types-mismatch`, `bun-dockerfile-unpinned`, `bun-dockerfile-mismatch`). An image without a tag counts as `latest`, unless a digest pins it.
5. Resolved `tsconfig.json` (`extends` followed) for `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, and the `@effect/language-service` plugin.
6. `.oxlintrc.json` absence of per-file grandfathering `overrides`, vendored `tools/oxlint/anti-slop/` copies, and global disables of `effecttsgo/experimental-api-usage` or `effecttsgo/unstable-api-usage`.
7. `package.json` `prepare` (`effect-tsgo patch`), `typecheck`, `lint`, `check`, and `format:check` scripts, plus legacy `prettier` and `oxfmt` detection.
8. `.vscode/settings.json` TypeScript 7 editor settings (`js/ts.experimental.useTsgo` and `js/ts.tsdk.path`).
9. `.gitignore` coverage of `.env` / `.env.*` (and `.alchemy/`) when Alchemy or `.env.example` is present.
10. `AGENTS.md` pointer to `node_modules/effect/AGENTS.md`.
11. Absence of untyped `.js` / `.mjs` test files under `tests/` or `test/`.
12. CI workflow coverage of `effect-tsgo tsc`, `effect-tsgo oxlint`, formatting (`bun fmt` / `format:check`), `effect-config audit` or `bun audit`, and `actionlint`. The checks follow scripts of the root `package.json`, also in short forms such as `bun check`, `npm test` and `yarn check`, but not a command that is built in, such as `bun test`. No job may use [Rust or Playwright on a self-hosted runner](#rust-or-playwright-on-a-self-hosted-runner) (`ci-self-hosted-rust-build`, `ci-self-hosted-playwright`).
13. Vite boundary enforcement: blocks `vite` / `@tailwindcss/vite` in non-web packages (`vite-in-non-web-package`) and blocks Vite-only imports (`vite`, `virtual:*`, `@tailwindcss/vite`, `effect/ui/html/HtmlServerVite`, `effect/ui/html/MarkdownVite`, `@effect/ui-devtools/node`, `@effect/ui-devtools/node/DevToolsVite`, `@effect/ui-devtools/DevToolsVite`, and legacy `@effect/ui/html/*` specifiers) inside source files outside `entry.server.*` / `vite-entry.*` / `vite.config.*` (`vite-import-outside-entry`).
14. Optional `--github` audit of the rules that apply to the default branch: rulesets, classic protection, pull-request requirements, and required TypeScript/Effect status checks. It compares the names that GitHub shows on a pull request, such as `verify / Effect verify` for the job `verify` that calls `effect-verify.yml`. When GitHub answers with an error, such as 502, it reports `github-audit-failed` and says nothing about the branch. Apart from "Branch not protected", only the answer that the plan of a private repository has no rulesets counts as no protection. The repository comes from `repository` in `package.json`, or else from the Git remote `origin`.

### Rust or Playwright on a self-hosted runner

The owner decided that self-hosted runners build no Rust and run no Playwright. Two checks report a job that can run on such a runner and does it anyway:

- **`ci-self-hosted-rust-build`** reports `cargo`, `rustc` and `rustup`, an installation of Rust, and an action such as `Swatinem/rust-cache` or `dtolnay/rust-toolchain`. A Rust build takes many gigabytes and all the cores of a machine that other jobs share.
- **`ci-self-hosted-playwright`** reports commands such as `playwright install`, `playwright test` and `test-storybook`, an installation of the package, and the image `mcr.microsoft.com/playwright`. Headless Chromium that a job drives directly passes, and so does a command that starts no browser, such as `playwright merge-reports`.

What both do:

- **A runner counts as self-hosted** when `runs-on` can be `self-hosted`, a label of your own, a variable such as `CI_RUNNER` or `CI_SHORT_RUNNER`, or one with `SELF_HOSTED` in its name. The doctor can't see a variable's value, so `${{ vars.CI_RUNNER || 'ubuntu-latest' }}` counts too.
- **GitHub's runners pass**, such as `ubuntu-latest`, `macos-15`, `windows-latest` and a larger one called `team-ubuntu-24.04`. So do rented ones, such as `depot-ubuntu-24.04`.
- **They follow** scripts in `package.json`, composite actions and workflows of the same repository, the commands that you give `effect-verify.yml` and `run-tests.yml`, and `.effect-checks.json`.
- **They leave out what can't run**, such as a step with `if: matrix.rust` in a row of the matrix without `rust`.
- **They don't look into** other files that a command starts, such as `scripts/build.sh`, a `Makefile` or a test that imports `playwright`. Of the actions from other repositories, they read the command only for a few, such as `nick-fields/retry`.
- **They pass a runner that they can't tell**, such as `group: builders`.

A `Cargo.toml` or a script that calls `cargo` or `playwright` can stay for use by hand, as long as no such job starts it.

Both checks are new in 0.5.0, and both report errors. A repository that still has such a job can go on in two ways until it's rewritten:

- **Move the job** to a runner of GitHub with `runs-on: ubuntu-latest`. It passes from then on. For a job that calls `effect-verify.yml` or `run-tests.yml`, put `runs-on: ubuntu-latest` below `with`.
- **Stay on 0.4.0** with `"effect-config": "0.4.0"` in `package.json`, and update once the job is gone.

## Check a repository's Markdown (`effect-config docs`)

Audit any repository (TypeScript, Rust, Python, or config repos) against the 4-class Markdown contract without spending LLM tokens. In a repo with `effect-config` installed:

```bash
bunx --no-install --bun effect-config docs --strict .
bunx --no-install --bun effect-config --docs --strict .
bunx --no-install --bun effect-config docs --json ../app-a ../app-b
```

In a repository without `effect-config` in `node_modules`, name an exact version, such as `bunx --bun effect-config@0.5.0 docs --strict .`.

In a Git repository, the checks read the files that Git tracks and new files that it does not ignore. Elsewhere, they read every file in the folder.

### Doc checks

1. `AGENTS.md` byte budget (default 6,144 bytes) and `package.json` script verification for backticked `bun run` / `npm run` / `pnpm run` commands.
2. Strict `docs/` taxonomy: allows `docs/adr/`, `docs/reference/`, and optional `docs/guide/` (with `--allow-public-guides` or `.effect-docs.json`); rejects `docs/wiki/`, `*-research.md`, `*-plan.md`, `*-transition.md`, and uncategorised root `docs/*.md` files.
3. Duplicate product truth detection: rejects static `docs/<name>.md` files that shadow live-verified `.agents/skills/verify-*/features/<name>.md` files.
4. Broken relative Markdown link detection across every `AGENTS.md` and `README.md`, `docs/**`, and `.agents/skills/**` (ignoring fenced code blocks and external URIs). None of the doc checks follows a link in an HTML comment.
5. Orphan detection for `docs/**` files unreachable from `AGENTS.md` or `README.md`, and unindexed files in `.agents/skills/verify-*/features/`.
6. Provenance frontmatter (`source` or `source_url` plus `captured_at` or `captured`) on `docs/reference/` files or their ancestor `README.md`.
7. Project skill folders: a `SKILL.md` byte budget (default 15,000 bytes), and no folder directly below `.agents/skills/` without a `SKILL.md` in it or in one of its subfolders. So `.agents/skills/workflows/finance/invoice/SKILL.md` passes, and a folder with only leftover notes doesn't. The byte budget covers skills directly below `.agents/skills/`.
8. One home per fact (`docs-repeated-sentence`): no sentence of 14 words or more stands word for word in two Markdown files. Each issue names one pair of files, however many sentences they share. The date that opens a dated entry, such as `2026-11-14:`, `2026-11-14 09:30 CET:` or `2026-11-14, finding:`, doesn't count as part of its sentence. Front matter, headings, block quotes, code blocks, HTML comments, `Source:` notes and sentences that link to a Markdown file may repeat.
9. Pointers that last (`docs-temporary-target`): no link or path in code marks names an entry below a folder in `temporaryPaths`. With `"temporaryPaths": ["tasks"]`, `tasks/2026-01-05-trial/notes.md` is an error, also after a home folder or another absolute path. `tasks/` and `tasks/<date>-<name>/` only say where such files go, so they pass.

Optional `.effect-docs.json` overrides (validated strictly with `{ onExcessProperty: "error" }`):

```json
{
  "maxAgentsBytes": 6144,
  "maxSkillBytes": 15000,
  "allowPublicGuides": false,
  "allowedDocsSubdirs": [],
  "ignorePaths": [],
  "requireReferenceMetadata": true,
  "allowedCopyPaths": [],
  "temporaryPaths": []
}
```

`ignorePaths` leaves files out of every check. `allowedCopyPaths` leaves files or folders out of the check for repeated sentences only. List the texts that must stand alone there, such as dated records, prompts, templates and licences. Versions up to 0.3.0 reject `allowedCopyPaths` and `temporaryPaths`, so update `effect-config` before you add them.

Pass `run-docs: true` to `.github/workflows/effect-verify.yml` to enforce the same Markdown checks in CI.

## Audit Effect boundary hygiene (`effect-config boundaries`)

Scan one or more repositories with a comment- and string-aware tokenizer for Effect boundary hygiene findings (`raw-json-parse`, `raw-throw-native-error`, `manual-effect-run-in-test`, `data-tagged-error`, and `strict-boundaries-preset`):

```bash
bunx --no-install --bun effect-config boundaries --strict .
bunx --no-install --bun effect-config boundaries --json ../app-a ../app-b
```

The first three judge code as the rules of `oxlint/strict-boundaries.json` do. The audit differs mainly in three ways: it reports only a `throw` of a built-in error such as `new Error(...)`, it looks for `JSON.parse` in `src/` and in Effects whatever folders the rule's option names, and it also reports lines on which a comment turns the rule off.

## Stop a change that brings in a security notice (`effect-config audit`)

`bun audit` fails for every published notice about a locked package. The list changes at any hour, so the same commit passes at ten and fails at a quarter past, and then every open pull request fails until somebody moves the package.

`effect-config audit` asks `bun audit` for the same list and fails only for a notice that the change brings in:

```bash
bunx --no-install --bun effect-config audit                      # before a push and in CI
bunx --no-install --bun effect-config audit --audit-level=moderate
```

It reads the notices about `bun.lock` as it is and as it was before the change. A notice that both have is printed and fails nothing.

| Where it runs                               | What it compares with                                                                    |
| ------------------------------------------- | ---------------------------------------------------------------------------------------- |
| A pull request in GitHub Actions            | The base in its merge commit (`fetch-depth: 2`)                                          |
| A push                                      | The commit before the push. In a checkout that lacks it, the parent of the newest commit |
| Your computer, a daily run or a run by hand | The point where the branch left `origin/HEAD` or `origin/main`                           |

- **When the list can't be read,** it asks two more times. Then a change that moves `bun.lock` fails, and any other one passes, because it can't bring in a notice.
- **Without a commit to compare with,** a pull request fails and says why. Any other run prints the notices and passes.
- **A notice about a package that you already have** no longer stops anything, so look for new ones apart from your changes. Run `bun audit --audit-level=high` on a schedule, or turn on an alert that reads `bun.lock`. On 31 December 2026, Dependabot's alerts named only the packages in `package.json` of a Bun project.

`effect-verify.yml` runs this command. Its inputs `audit-level` and `run-audit` change the level and turn it off.

## Move existing code to Effect with a count that only falls (`effect-config ratchet`)

The presets above check code that already uses Effect. The ratchet finds the rest: functions that can fail, or that read the clock, a setting or another outside value, without being an Effect.

```bash
bunx --no-install effect-config ratchet        # before a push and in CI
bunx --no-install effect-config ratchet --all  # how many places each file still has
```

It checks the files that a change touches as they were and as they are, and fails when they have more places outside Effect than before. It names the new and changed places when it passes too. So new code is an Effect, and old code can wait until somebody converts it. `throw` statements also count on their own: a change that leaves more of them than before fails, even when it converts something else. Code can move to another file. Nothing is saved, so two pull requests can't disagree about a number, and an update of the rules needs no work.

What "before" means: the point where the branch left `origin/HEAD` or `origin/main`, or, for a pull request in GitHub Actions, the base in its merge commit (`fetch-depth: 2`). The report names that commit. A run on `main` itself has nothing to compare, so it always passes. Files that aren't committed yet count too. Tests, declaration files, `dist` and files that Git ignores don't.

`.effect-ratchet.json` in the top folder of the repository is only for exceptions:

```json
{
  "ignore": ["vendor/**"],
  "exempt": { "src/preload.ts": "Runs before Effect can load." }
}
```

- `ignore` lists globs of code that belongs to somebody else, of built files that are committed, and of files that Oxlint can't read, such as templates. A `!` in front of a glob does nothing here.
- `exempt` names the files that stay outside Effect, each with the reason. A path that is gone or an empty reason is an error. When you must undo a conversion, name its files here until they are converted again.

`oxlint/ratchet.json` holds the three rules:

- `anti-slop/no-async-function`: reports every `async` function.
- `anti-slop/no-throw-outside-try`: reports every `throw` outside the `try` callback of `Effect.try` or `Effect.tryPromise`.
- `anti-slop/require-effect`: reports each use of something that can fail or that works on something outside the program, unless it's in a function that a call into `Effect`, `Stream` or another of Effect's modules runs. A use is a call, or passing the thing along, as in `(now = Date.now) => now()`.

A comment that turns off one of these rules has no effect here.

The presets leave these rules out, because they would report all the old code at once. When a folder has no `throw` left, let the linter keep it that way in `.oxlintrc.json`:

```json
{
  "overrides": [
    {
      "files": ["packages/store/src/**"],
      "rules": { "anti-slop/no-throw-outside-try": "error" }
    }
  ]
}
```

Where a library expects a `throw` from a callback, run the Effect there with `Effect.runSync` or `Effect.runPromise`. Its failure then reaches the library as a `throw` or a rejection. A new file that does this counts as outside Effect, so name it in `exempt` with the reason. The entry in `.oxlintrc.json` above can list that file too, which keeps `throw` out of it.

`require-effect` counts what it doesn't know. [`runtime-parts.ts`](oxlint/anti-slop/effect/shared/runtime-parts.ts) lists what only calculates, such as `Map`, `Math.max`, `node:path` and `createHash`. Every other name that the runtime or a page gives without an import counts, and so does every other built-in module:

| Counts                                                                                                                        | Doesn't count                                                                                 |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `fs.rmSync`, `Bun.file`, `process.env`, `fetch`, `Date.now`, `new Date()`, `console.log`, `setTimeout`                        | types, `typeof Bun`, `x instanceof Date`, imports of a built-in module                        |
| `JSON.parse`, `JSON.stringify`, `new URL(text)`, `new RegExp(text)`, `decodeURIComponent(text)`                               | `new URL("https://example.com")` and other text that stands in the code, `URL.canParse(text)` |
| `new Intl.DateTimeFormat("da")`, which uses the time zone of the computer                                                     | `new Intl.DateTimeFormat("da", { timeZone: "UTC" })`                                          |
| `new Response(body, { headers: HEADERS })`                                                                                    | the same when `HEADERS` is an object `as const`, which can't change                           |
| `Bun.file` also after `declare const Bun: …`, `process.title = "a"`                                                           | `process.title`, and `__VERSION__`, which a build fills in                                    |
| `new Promise`, `Promise.all`, `import("./file.ts")`, `require("./file.cjs")`                                                  | `import("node:path")`                                                                         |
| `Effect.runSync`, `runtime.runPromise` and `process.exitCode` in a function                                                   | the same at the top level of a file, where a program starts and ends                          |
| `Schema.decodeUnknownSync`, `Option.getOrThrow`, `DateTime.nowUnsafe` and every other name that ends in `OrThrow` or `Unsafe` | `Schema.decodeUnknownEffect`, `Option.getOrElse`                                              |

Fixed pieces inside a `${}` stand in the code too, as in ``new RegExp(String.raw`^${word}$`)`` with a `const word` whose value is fixed. Pieces that a `+`, `.join()` or `.source` puts together still count.

A plain function inside an Effect counts as plain code when it has a name, is returned or is handed on, such as `Effect.sync(() => ({ read: () => fs.readFileSync("a") }))` or `Files.of({ read: () => fs.readFileSync("a") })`, because somebody can call it later. `Layer.succeed`, `Effect.succeed` and `Effect.provideService` don't run a function, so code in there counts too.

Where another program asks for a plain function, such as a React handler or `export default { fetch }`, that file runs its Effects itself and belongs in `exempt`. For JSON text that can't fail, `Formatter.formatJson` from `effect` replaces `JSON.stringify`.

The ratchet doesn't see:

- a new `throw` when the same change removes another one, also in another package (the report still names it)
- a file with a name that Oxlint takes for a minified one, such as `page.min.js` or `per-min.ts`
- a function that returns another function's promise without `async`, or that calls another function that can throw
- a call into a library, or on a value that such a call returned, such as `socket.write`, `date.toISOString` or `formatter.format()` without a date
- a function in an Effect that another function receives and keeps for later, such as `once(() => fs.readFileSync("a"))`
- a function that is handed on by its name in an Effect, such as `Effect.sync(() => ({ now: Date.now }))`
- `path.resolve` with a relative path, which starts from the current folder
- a wrong value from the code itself, such as `new RegExp("(")`, `BigInt(0.5)`, `createHash("sha")`, `String.fromCodePoint(-1)` or a schema class made with a missing field
- a failure in `Effect.sync`, `Effect.gen` or `Effect.promise`, or in a callback in there, which has no typed error
- a program in a string, such as a script that another process runs.

## Ask each new limit for its reason (`effect-config limits`)

A rule for agents such as "at most 15 words" often comes from one bad day, and later agents keep to it although nobody knows why. This command fails when a change brings such a limit in without its reason.

```bash
bunx --no-install effect-config limits                # the branch and the files in the folder
bunx --no-install effect-config limits --head COMMIT  # one commit, as for a push
bunx --no-install effect-config limits --refusals     # what it has refused in this clone
```

It does nothing until `.effect-limits.json` in the top folder names the texts:

```json
{
  "texts": ["rules/**/*.md", "skills/**/*.md", "setup/*.toml"],
  "ignore": ["**/incidents.md"],
  "quotes": ["find", "note"],
  "pairs": ["replacements"],
  "tests": ["tests/**"],
  "measured": ["rules/", "SKILL.md"],
  "deciders": ["the maintainer"],
  "answer": "\\[[0-9a-f]{8}\\]",
  "rule": "Our rule about limits stands in rules/limits.md."
}
```

- `texts` lists Markdown that agents follow, and TOML files whose values end up in such texts. A pattern here or in `tests` that matches no file is an error.
- `ignore` lists pages that `texts` also matches although they limit nobody, such as a log of incidents.
- `quotes` names the keys of a TOML file whose values quote another author or describe the entry. A limit that stands there isn't yours.
- `pairs` names the keys of a TOML file that hold pairs, such as `[["old words", "new words"]]`. The first half counts as a quote.
- `tests` and `measured` find a limit on the size of these texts that stands in a test, such as `RULES_LIMIT = 9_000`. A test counts when it holds one of the names in `measured`.
- `deciders` says whose choice is a reason. The message shows the first one.
- `answer` is a pattern for the name of an earlier answer, and `rule` ends the message. You can leave out both, and everything else except `texts` and `deciders`.

**What it looks for:** a number with "at most", "no more than", "up to", "under" and the like, on the length of a text, rounds, looks, findings, cases or money. Also a trial or a watch of some days, "fixes nothing more", "try once" and "only the first finding". It compares with the point where the branch left `origin/HEAD` or `origin/main`, or with the base of a pull request in GitHub Actions (`fetch-depth: 0`).

**What counts as new:** each limit of the earlier text excuses one in the later text. So a sentence that moved, was wrapped anew or became looser passes. A limit that became stricter, lost its reason or went into a second page is refused, also when the reason stood on a page that it links to. A sentence that only repeats a limit of its own page passes, and so does a constant that another test has with the same number.

**What counts as a reason:** a choice of a decider with its day or words, the day and the name of an earlier answer, a harm that happened ("The last report was truncated"), "because" with something that happened or can't be undone, or a link to an issue. A day alone is none. The reason stands in the same sentence, paragraph, list item or table row, in the line that introduces the list, or on a page of the repository that the place links to. That page has to name the same limit. In a test, the reason is the comment above the constant. The command can't tell whether a reason is true, so a reviewer judges that.

**When it is wrong,** a line in the message of any commit on the branch lets the sentence through. The refusal prints the line, and you fill in the end:

```text
Not a limit: "the report took at most 40 lines" [5d41402a] a measured result
```

The name in brackets stands for the whole sentence, so the line covers no other one that begins with the same words, and it still holds after the sentence moved. The line stays in the history. `--refusals` lists the sentences that were refused in this clone, from `effect-limits.jsonl` in the folder of Git, and how many of them such a line called wrong. In GitHub Actions each refusal is also an annotation of the run.

**What it doesn't see:** a limit without these words, such as "be brief", "check once" or "one line for each part", a limit on hours or on how many agents work, and a limit that a program enforces. It leaves out sentences that describe a program, so it can miss a rule that is written like one, such as "a page has at most 40 lines".

**Before you let it refuse anything,** run it over your own history and read what it finds. Word patterns fit the texts that they were written on, so count the wrong ones on changes that nobody looked at while choosing your settings.

## Enforce workspace module boundaries and cycle ratchets (`effect-boundaries`)

Check entry-point encapsulation (`no-deep-internal-import`), workspace `package.json` dependency DAG seams (`no-cross-seam-leak`), explicit `boundaries.config.json` forbidden zone rules, and deterministic Tarjan SCC + canonicalized elementary circular dependencies (`no-circular-dependency`). An import whose form the checker doesn't know is an error too (`unknown-import-form`), because nothing checked where it leads:

```bash
bunx --no-install effect-boundaries --strict .
bunx --no-install effect-config module-boundaries --runtime-only --strict .
bunx --no-install effect-boundaries --write-baseline .module-boundaries-baseline.json .
bunx --no-install effect-boundaries --baseline .module-boundaries-baseline.json --strict .
bunx --no-install effect-boundaries --update-baseline .module-boundaries-baseline.json .
```

`effect-boundaries` finds the packages through `workspaces` in `package.json`, as a list or an object with nested globs, and through `packages` in `pnpm-workspace.yaml`. With the latter, it also checks `src` and `lib` in the top folder, because pnpm counts that folder as a package. Pass `--runtime-only` to ignore type-only import/export edges during cycle checks.

For each group of files that import each other, the list of cycles stops at 250, and the output says so. A baseline records the imports of such a group in `imports`, and a check compares those instead of the cycles, so a new import between these files fails and a removed one passes. Versions without this comparison can't read a baseline with that field. A baseline that they wrote still works, but it lacks the imports. Until you run `--update-baseline`, the output counts the imports that may be new, and `--json` lists them under `ratchet.uncheckedImports`.

The checker looks up a name in this order, as TypeScript does:

1. **An alias** from `compilerOptions.paths`, also one that `tsconfig.json` inherits through `extends`. The `tsconfig.json` nearest to the importing file comes first, then the one in the root. In a worktree that uses the `node_modules` of another checkout, through a link or because it lies inside that checkout, a config package of the workspace counts as the worktree's own copy.
2. **A name of the package itself,** which is a `#name` from `imports` in the nearest `package.json`, or the package's own name with a path from its `exports`.
3. **Another package** of the workspace. A name that a pattern in its `exports` matches is allowed, also before the package is built.

Where a path from `imports`, `exports` or `main` names a file in the package's `outDir`, the import leads to the source in `rootDir`. A `main` that names only a folder, such as `dist`, leads to what that folder holds and also to the `index` file in `rootDir`. Both count for cycles and zones, and a message names the folder's file first. For this, the `tsconfig.json` nearest to the package counts.

Where an alias or an entry of `exports` names several files, the first source that exists counts. In `imports` and `exports`, the conditions `bun` and `source` come first, then `node`, `types`, `import` and `default` in the order of the entry, then all others. A declaration file or a file in a build output such as `dist` counts only without a source.

An import of a folder leads to the file that the folder's `package.json` names in `main` or `module`, to its `index` file or to the file in `types`. When several of these exist, a TypeScript source comes before a script, a script before a declaration file, and a file in a build output such as `dist` comes last. The checker doesn't follow an import with a computed path, such as `import(file)`.

The checker fails before it reads any code when `scanRoots` names a folder that is missing or can't be read, when `zones` names what is missing or outside the repository, also through a link, or when `forbidden` names something other than a zone, a package of the workspace or `other`, which is every file outside both. On a disk that ignores letter case, a zone holds a file whichever way the config and the import spell it. It warns on stderr, and under `warnings` with `--json`, but still passes in these cases:

- A `tsconfig.json`, or a config that it extends, can't be read. The aliases from there are then unknown, for example because the dependencies aren't installed yet. For a package that isn't checked itself, such as one in a submodule, the warning comes only when an import of a checked file leads there or its name leads nowhere.
- A `package.json` or a folder can't be read. Folders under `excludeDirs` don't count.
- No source file was found at all.

It gives no warning yet when only a config under `references` in a `tsconfig.json` sets an `outDir`, although it then doesn't know the source of a file in that folder.
