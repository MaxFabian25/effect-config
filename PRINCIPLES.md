# Principles

They count for [effect-config](https://github.com/MaxFabian25/effect-config), [effect-ui-extra](https://github.com/MaxFabian25/effect-ui-extra), [effect-ui-agent](https://github.com/MaxFabian25/effect-ui-agent) and [effect-visual](https://github.com/MaxFabian25/effect-visual), which belong together. Where two ways are open, take the one that a line favours. Only the maintainer changes a line.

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
