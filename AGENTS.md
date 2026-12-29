# effect-config

Shared TypeScript 7, Oxlint, VS Code, and Effect 4 presets plus the `effect-config` CLI.

- Read `node_modules/effect/AGENTS.md` before writing or modifying Effect 4 code in `src/` or `tests/`.
- Verify changes with `bun run verify`, `bun run format:check`, `bun run doctor -- --strict --docs .`, and `bun run verify:faults`.
- Name only public repositories. Use portable paths and token placeholders.
- To release, merge the new version in `package.json` and wait until `tested` holds that commit. Then run `gh workflow run release.yml --ref tested`. The version is public only after the maintainer approves it under **Staged Packages** on npm. npm accepts the upload only while the package's settings there name `release.yml` of this repository as a trusted publisher. Leave `npm publish` off in that setting, because the approval depends on it.

## Goal

[GOALS.md](https://github.com/MaxFabian25/effect-config/blob/main/GOALS.md) says what success is for this project. Read it before you choose between two ways or propose new work here.
