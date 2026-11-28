# Upstream Provenance

- Source: `https://github.com/dmmulroy/anti-slop`
- Commit: `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-11-20)
- License: MIT (see `LICENSE`)
- Included subset (6 rules):
  - `rules/no-chained-type-assertions.ts`
  - `rules/require-safety-comment-for-type-assertion.ts`
  - `effect/rules/no-manual-effect-error-tag.ts`
  - `effect/rules/no-manual-tag-comparison.ts`
  - `effect/rules/no-manual-tagged-construction.ts`
  - `effect/rules/prefer-effect-match.ts`
  - `effect/shared/tagged-values.ts`
- Excluded rule:
  - `effect/rules/no-service-constructor-imports.ts`: excluded because its name-only `/^make[A-Z]/` heuristic false-positives on non-service factory functions (for example `makeServer`, `makeAsyncOptionsLoader`). Type-aware `@effect/tsgo` rules (`effecttsgo/leaking-requirements`, `effecttsgo/strict-effect-provide`) enforce Effect service boundaries without naming false positives.
