# effect-config

Shared TypeScript 7, Oxlint, VS Code, and Effect 4 presets plus the `effect-config` CLI.

- Read `node_modules/effect/AGENTS.md` before writing or modifying Effect 4 code in `src/` or `tests/`.
- Verify changes with `bun run verify`, `bun run format:check` and `bun run doctor -- --strict --docs .`.
- Name only public repositories. Use portable paths and token placeholders.
- To release, merge the new version in `package.json` and wait until `tested` holds that commit. Then run `gh workflow run release.yml --ref tested`. The version is public only after the maintainer approves it under **Staged Packages** on npm. npm accepts the upload only while the package's settings there name `release.yml` of this repository as a trusted publisher. Leave `npm publish` off in that setting, because the approval depends on it.

## Design principles

[PRINCIPLES.md](https://github.com/MaxFabian25/effect-config/blob/main/PRINCIPLES.md) says what this project builds and what it gives up for that. Read it before you choose between two ways or propose new work.
