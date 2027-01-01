import { Result } from "effect";

const HEADER = `name: Effect verify pairs

# Made by scripts/build.ts from effect-verify.yml and scripts/effect-verify-pairs.yml.
#
# It does the same as effect-verify.yml, and tests two approved pull requests at
# once. The job \`pair\` runs for a pull request with auto-merge on and takes one
# more that waits. It may write statuses and references, and end or restart runs,
# so the caller grants \`actions: write\` and \`statuses: write\` too. Only when that
# job hasn't passed does \`effect-verify\` test the pull request alone.
`;

const REQUIRED_CHECK = `      required-check:
        description: "The check that the branch's rule asks for. A pull request that passed with another one gets it from there"
        type: string
        default: "test"
`;

const MERGE = `          git checkout --quiet --detach "$base"
`;
const HEAD = `git -c user.name=tests -c user.email=tests@localhost merge --quiet --no-ff -m "Merge $HEAD_SHA into $base" "$HEAD_SHA"
          echo "::notice::Tests $HEAD_SHA merged into $base"
`;
/** Joins both commits first, so that the main branch stays the first parent and the second one holds everything new. */
const MERGE_BOTH = `          if [ -n "$PARTNER" ]; then
            git checkout --quiet --detach "$HEAD_SHA"
            git -c user.name=tests -c user.email=tests@localhost merge --quiet --no-ff -m "Join $HEAD_SHA and $PARTNER" "$PARTNER"
            echo "EFFECT_TESTS_PAIR=$HEAD_SHA $PARTNER" >> "$GITHUB_ENV"
            HEAD_SHA="$(git rev-parse HEAD)"
          fi
${MERGE}`;

/** Makes effect-verify-pairs.yml. Each text that it changes has to stand in the source exactly once. */
export const makePairs = (
  source: string,
  extra: string,
): Result.Result<string, string> =>
  Result.gen(function* () {
    const replace = (text: string, from: string, to: string) => {
      const [before, after, ...others] = text.split(from);
      return before === undefined || after === undefined || others.length > 0
        ? Result.fail(`not exactly once: ${from}`)
        : Result.succeed(before + to + after);
    };
    const between = (text: string, from: string, to: string) => {
      const start = text.indexOf(from);
      const end = text.indexOf(to, start);
      return start === -1 || end === -1
        ? Result.fail(`missing: ${from.trim()} or ${to.trim()}`)
        : Result.succeed(text.slice(start, end));
    };
    const indent = (text: string) =>
      text.replaceAll(/^(?=.)/gmu, "    ").trimEnd();
    const first = indent(
      (yield* between(extra, "\nfirst:\n", "\nlast:\n")).slice(
        "\nfirst:\n".length,
      ),
    );
    const last = indent(
      extra.slice(extra.indexOf("\nlast:\n") + "\nlast:\n".length),
    );

    const alone = yield* between(source, "  effect-verify:\n", "  main:\n");
    const condition = yield* between(alone, "    if: ", "    permissions:\n");
    let pair = alone;
    for (const [from, to] of [
      [
        "  effect-verify:\n    name: Effect verify\n",
        "  pair:\n    name: Effect verify once approved\n",
      ],
      [
        condition,
        `    if: \${{ github.event_name == 'pull_request' && github.event.pull_request.auto_merge && github.event.pull_request.head.repo.full_name == github.repository }}
    # A failure is no answer yet, because \`effect-verify\` follows.
    continue-on-error: true
    outputs:
      passed: \${{ steps.end.outputs.passed }}
      failed: \${{ steps.end.outputs.failed }}
`,
      ],
      [
        "      actions: read # for what earlier runs have passed\n",
        "      actions: write # for what earlier runs have passed, and to end or restart the partner's run\n",
      ],
      [
        "      contents: read\n",
        "      contents: write # for the reference that lets only one run take a partner\n",
      ],
      [
        "      pull-requests: read # for pull-request-command\n",
        "      pull-requests: read # for pull-request-command\n      statuses: write # to give the partner its check\n",
      ],
      ["    defaults: &defaults\n", "    defaults:\n"],
      ["    steps: &steps\n", "    steps:\n"],
      [": &with-a-second-try |", ": &with-a-second-try-for-two |"],
      [
        "          HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n",
        "          HEAD_SHA: ${{ github.event.pull_request.head.sha }}\n          PARTNER: ${{ steps.pair.outputs.partner }}\n",
      ],
      [MERGE + "          " + HEAD, MERGE_BOTH + "          " + HEAD],
      ...(
        [
          "          FIRST_CMD: ${{ inputs.pull-request-first-command }}\n",
          "          LAST_CMD: ${{ inputs.pull-request-command }}\n",
        ] as const
      ).map(
        (command) =>
          [
            `${command}          PULL_REQUESTS: \${{ github.event.pull_request.number }}\n`,
            `${command}          PULL_REQUESTS: \${{ github.event.pull_request.number }} \${{ steps.pair.outputs.number }}\n`,
          ] as const,
      ),
    ] as const) {
      pair = yield* replace(pair, from, to);
    }
    pair = pair.replaceAll(
      /\*with-a-second-try$/gmu,
      "*with-a-second-try-for-two",
    );
    const merge =
      "      # GitHub merges a pull request when its branch changes, and not when main\n";
    pair = yield* replace(pair, merge, `${first}\n\n${merge}`);
    pair = `${pair.trimEnd()}\n\n${last}\n\n`;

    let after = yield* replace(
      alone,
      condition,
      `    needs: pair
    if: \${{ !cancelled() && needs.pair.outputs.passed != 'true' && (${condition.trim().replace(/^if: \$\{\{ | \}\}$/gu, "")}) }}
    env:
      FAILED: \${{ needs.pair.outputs.failed }}
`,
    );
    after = yield* replace(
      after,
      "    steps: &steps\n",
      `    steps: &steps
      - name: Fail when the tests of this pull request alone have failed
        if: \${{ env.FAILED == 'true' }}
        working-directory: .
        run: |
          echo "::error::The job before this one tested the pull request alone, and its log names the failure."
          exit 1

`,
    );
    after = yield* replace(
      after,
      "        if: ${{ !cancelled() && github.event_name == 'pull_request' && inputs.pull-request-command != '' }}\n",
      "        if: ${{ !cancelled() && env.FAILED != 'true' && github.event_name == 'pull_request' && inputs.pull-request-command != '' }}\n",
    );
    let text = yield* replace(source, alone, pair + after);
    text = HEADER + text.slice(text.indexOf("\non:\n"));
    const pullOfCommit =
      "      pull-requests: read # for the one that a commit comes from\n";
    text = yield* replace(
      text,
      pullOfCommit,
      `${pullOfCommit}      statuses: read # for the run that a pull request passed in together with another one\n`,
    );
    const affected =
      "      MAIN_AFFECTED_ONLY: ${{ inputs.main-affected-only }}\n";
    text = yield* replace(text, affected, `${affected}      PAIRS: "true"\n`);
    text = yield* replace(
      text,
      "It finds a token that can only read in $GITHUB_TOKEN",
      "It finds a token in $GITHUB_TOKEN, which can write to the repository while the pull request is approved",
    );
    return yield* replace(
      text,
      "    outputs:\n      tested:\n        description",
      `${REQUIRED_CHECK}    outputs:\n      tested:\n        description`,
    );
  });
