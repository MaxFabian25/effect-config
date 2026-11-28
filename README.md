# effect-config

Shared TypeScript 7, Oxlint, and Effect 4 configuration presets plus the `effect-doctor` repository health CLI.

## Install

Install pinned to a commit SHA:

```bash
bun add -D "github:MaxFabian25/effect-config#<sha>"
```

Pair with exact-pinned toolchain packages in `devDependencies`:

- `@effect/tsgo`
- `oxlint`
- `oxlint-tsgolint`
- `@oxlint/plugins` (matching `oxlint`)
- `typescript`

## TypeScript presets

Extend one of the bundled presets from `tsconfig.json`:

- `effect-config/tsconfig/base.json`: Strict TypeScript 7 (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, `verbatimModuleSyntax`, `isolatedModules`, `erasableSyntaxOnly`, `moduleDetection: "force"`, `noFallthroughCasesInSwitch`, `noImplicitOverride`, `noErrorTruncation`) plus the `@effect/language-service` plugin (`allowedUnstableApis: ["effect/http", "effect/sql", "@effect/sql-pg"]`).
- `effect-config/tsconfig/ui.json`: Extends `base.json`, adds DOM libs (`ESNext`, `DOM`, `DOM.Iterable`), and declares both `allowedExperimentalApis` (`@effect/ui`, `@effect/ui-kit`, `@effect/ui-devtools`) and `allowedUnstableApis`.
- `effect-config/tsconfig/lib.json`: Extends `base.json` and enables `declaration`, `declarationMap`, and `sourceMap`.

Example `tsconfig.json`:

```json
{
  "$schema": "./node_modules/@effect/tsgo/schema.json",
  "extends": "effect-config/tsconfig/ui.json",
  "compilerOptions": {
    "types": ["bun", "vite/client"]
  },
  "include": ["src", "tests"]
}
```

## Oxlint presets

Oxlint resolves `extends` entries relative to each config file (not via Node package resolution) and resolves `jsPlugins` relative to the config file declaring them. Point `.oxlintrc.json` at both `@effect/tsgo`'s `recommended.json` and `effect-config/oxlint/base.json` (or `react.json`):

```json
{
  "$schema": "./node_modules/@effect/tsgo/oxlint-schema.json",
  "extends": [
    "./node_modules/@effect/tsgo/oxlint-presets/recommended.json",
    "./node_modules/effect-config/oxlint/base.json"
  ]
}
```

`oxlint/base.json` loads the curated 10-rule `anti-slop` JS plugin directly from `effect-config` (no vendored files needed in consumer repositories) and adds high-signal `@effect/tsgo` and TypeScript rules (`any-unknown-in-error-context`, `unsafe-effect-type-assertion`, `effect-try-without-catch`, `process-env-in-effect`, `global-console-in-effect`, `global-date-in-effect`, `global-timers-in-effect`, `promise-all-in-effect`, `promise-race-in-effect`, `new-promise`, `extends-native-error`, `typescript/no-explicit-any`).

The four boundary-enforcement `anti-slop` rules prevent recurring agent mistakes mechanically:

- `anti-slop/require-try-promise-abort-signal`: requires `Effect.tryPromise` callbacks to accept and forward the `AbortSignal` (unless inside `Effect.uninterruptible`).
- `anti-slop/require-excess-property-error`: requires `Schema.decode*` calls to pass `{ onExcessProperty: "error" }`.
- `anti-slop/no-cloud-sdk-in-src`: blocks cloud-vendor and infrastructure SDK imports inside `src/` so application code stays cloud-free.
- `anti-slop/require-disable-comment-reason`: requires `-- <reason>` on every `oxlint-disable` or `eslint-disable` directive.

Run typechecking and linting in wrapper mode:

```bash
effect-tsgo tsc --noEmit
effect-tsgo oxlint --type-aware
```

## Reusable CI workflow

Call `.github/workflows/effect-verify.yml` from consumer repositories to run `effect-tsgo tsc --noEmit`, `effect-tsgo oxlint --type-aware`, Prettier, `effect-doctor --strict`, `actionlint`, tests, and optional planted-fault checks (`verify:faults`) in one required job:

```yaml
jobs:
  verify:
    uses: MaxFabian25/effect-config/.github/workflows/effect-verify.yml@main
    with:
      run-faults: true
```

## `effect-doctor` CLI

Inspect one or more repositories for Effect 4, TypeScript 7, Bun, Oxlint, CI, and GitHub ruleset drift:

```bash
bunx effect-doctor .
bunx effect-doctor --strict ../app-a ../app-b
bunx effect-doctor --github ../app-a
bunx effect-doctor --json ../app-a
```

### Checks

1. Exact pins and version parity across `effect` and co-released `@effect/*` packages.
2. Exact pins, `oxlint` / `@oxlint/plugins` parity, and `@effect/tsgo` / `oxlint-tsgolint` lockstep compatibility.
3. `@effect/ui`, `@effect/ui-kit`, and `@effect/ui-devtools` single-SHA parity (plus cross-repo drift when multiple directories are passed).
4. `bunfig.toml` presence, `[run] bun = true`, and `[install] minimumReleaseAge = 86400` on Bun projects.
5. Resolved `tsconfig.json` (`extends` followed) for `strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`, and the `@effect/language-service` plugin.
6. `.oxlintrc.json` absence of per-file grandfathering `overrides`, vendored `tools/oxlint/anti-slop/` copies, and global disables of `effecttsgo/experimental-api-usage` or `effecttsgo/unstable-api-usage`.
7. `package.json` `typecheck`, `lint`, and `check` scripts.
8. `.gitignore` coverage of `.env` / `.env.*` (and `.alchemy/`) when Alchemy or `.env.example` is present.
9. `AGENTS.md` pointer to `node_modules/effect/AGENTS.md`.
10. Absence of untyped `.js` / `.mjs` test files under `tests/` or `test/`.
11. CI workflow coverage of `effect-tsgo tsc`, `effect-tsgo oxlint`, Prettier, `actionlint`, and planted-fault checks (`verify:faults`).
12. Optional `--github` audit of default-branch rulesets, pull-request requirements, and required TypeScript/Effect status checks.
