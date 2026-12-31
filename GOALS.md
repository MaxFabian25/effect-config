# Goals and design principles

These hold for four projects that belong together:

- **[effect-config](https://github.com/MaxFabian25/effect-config)** gives projects in TypeScript and Effect one shared and strict set of checks.
- **[effect-ui-extra](https://github.com/MaxFabian25/effect-ui-extra)** adds parts, themes and accessibility checks to Effect UI.
- **[effect-ui-agent](https://github.com/MaxFabian25/effect-ui-agent)** lets an AI helper use an Effect UI app safely.
- **[effect-visual](https://github.com/MaxFabian25/effect-visual)** explains code and changes in pictures.

When two ways are both allowed, take the one that a line here favours. Only the maintainer changes a line.

## Goals

**Each of the four becomes the leading open source project for its function.**

**What we count:** other people's projects that install one of the four. `gh search code '"effect-config"' --filename package.json -L 100 --json repository` finds them for one name. Leave out the maintainer's own repositories and other packages with the same name. Downloads from npm don't count, because our own test runs are in them.

First we repair a check that says "passed" about something wrong, and an agent that gets past its limits. After that, the higher goal goes first:

1. **A stranger uses one of the four.** Proof: their public project installs it.
2. **Somebody who reads no code understands a change from its page.** Proof: they say what changed and why before they see the code.
3. **A new version reaches our own projects without repairs.** Proof: their tests pass and nobody changed anything by hand.
4. **The checks take less time.** Proof: the clock of the test runs before and after, for the same work.

## Design principles

1. **We build only what Effect lacks. We offer it to Effect first, and delete ours when a good one exists elsewhere.** We give up owning the best parts.
2. **Web pages use Effect UI alone. Good ideas from React are rebuilt, and React itself stays out.** We give up ready-made React parts.
3. **Every new Effect UI app starts with the accessibility checks and the controls for an AI helper. Its author picks each thing that the helper may see or do.** We give up lighter small apps.
4. **A page explains itself without a click. The changed lines come only on request.** We give up exploring by hand.
5. **What the browser can do needs no script of ours.** We give up the effect in older browsers.
6. **The strict rules are the same in every project, and old files get no exception.** We give up an easy start.
7. **A new rule needs a mistake that really happened.** We give up catching some mistakes the first time.
8. **What Bun can do replaces a separate tool, even one chosen yesterday.** We give up that tool's extras.
9. **An app isn't tied to one hosting company.** We give up that company's shortcuts.
