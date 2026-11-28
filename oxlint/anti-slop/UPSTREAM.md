# Upstream Provenance

- Source: `https://github.com/dmmulroy/anti-slop`
- Commit: `63dbb09f73438e550a6991dc6d778f979ffbf183` (2026-11-20)
- License: MIT (see `LICENSE`)
- Included subset (5 upstream rules + shared helper):
  - `rules/no-chained-type-assertions.ts`
  - `rules/require-safety-comment-for-type-assertion.ts`
  - `effect/rules/no-manual-tag-comparison.ts`
  - `effect/rules/no-manual-tagged-construction.ts`
  - `effect/rules/prefer-effect-match.ts`
  - `effect/shared/tagged-values.ts`
- Excluded upstream rules:
  - `effect/rules/no-manual-effect-error-tag.ts`: excluded to avoid duplicate diagnostics alongside `@effect/tsgo`'s type-aware `catch-all-tag-dispatch-to-catch-tag`, `catch-if-tag-to-catch-tag`, `catch-conditional-refail-to-catch-if`, and `catch-tag-to-catch-reason` rules.
  - `effect/rules/no-service-constructor-imports.ts`: excluded because its name-only `/^make[A-Z]/` heuristic false-positives on non-service factory functions (for example `makeServer`, `makeAsyncOptionsLoader`). Type-aware `@effect/tsgo` rules (`effecttsgo/leaking-requirements`, `effecttsgo/strict-effect-provide`) enforce Effect service boundaries without naming false positives.
