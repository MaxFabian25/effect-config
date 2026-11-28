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

`oxlint/base.json` loads the curated 6-rule `anti-slop` JS plugin directly from `effect-config` (no vendored files needed in consumer repositories) and adds high-signal `@effect/tsgo` and TypeScript rules (`any-unknown-in-error-context`, `unsafe-effect-type-assertion`, `effect-try-without-catch`, `process-env-in-effect`, `global-console-in-effect`, `global-date-in-effect`, `global-timers-in-effect`, `promise-all-in-effect`, `promise-race-in-effect`, `new-promise`, `extends-native-error`, `typescript/no-explicit-any`).

Run typechecking and linting in wrapper mode:

```bash
effect-tsgo tsc --noEmit
effect-tsgo oxlint --type-aware
```

## `effect-doctor` CLI

Inspect one or more repositories for Effect 4, TypeScript 7, Bun, and Oxlint drift:

```bash
bunx effect-doctor .
bunx effect-doctor --strict ../app-a ../app-b
bunx effect-doctor --json ../app-a
```

### Checks

1. Exact pins and version parity across `effect` and co-released `@effect/*` packages.
2. Exact pins, `oxlint` / `@oxlint/plugins` parity, and `@effect/tsgo` / `oxlint-tsgolint` lockstep compatibility.
3. `@effect/ui`, `@effect/ui-kit`, and `@effect/ui-devtools` single-SHA parity (plus cross-repo drift when multiple directories are passed).
4. `bunfig.toml` presence, `[run] bun = true`, and `[install] minimumReleaseAge = 86400` on Bun projects.
5. Resolved `tsconfig.json` (`extends` followed) for `strict`, `exactOptionalPropertyTypes`, and the `@effect/language-service` plugin.
6. `.oxlintrc.json` absence of per-file grandfathering `overrides` and global disables of `effecttsgo/experimental-api-usage` or `effecttsgo/unstable-api-usage`.
7. `package.json` `typecheck`, `lint`, and `check` scripts.
8. `.gitignore` coverage of `.env` / `.env.*` (and `.alchemy/`) when Alchemy or `.env.example` is present.
9. `AGENTS.md` pointer to `node_modules/effect/AGENTS.md`.
