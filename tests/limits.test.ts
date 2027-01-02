import { describe, expect, test, vi } from "vite-plus/test";
import { Sandbox } from "./sandbox.ts";

// Each test starts Git and the command several times, which a busy computer slows down.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const SETTINGS = {
  texts: ["guides/**/*.md", "setup/*.toml"],
  ignore: ["**/history.md"],
  quotes: ["find"],
  pairs: ["swaps"],
  tests: ["tests/*"],
  measured: ["guides/"],
  deciders: ["the maintainer"],
  answer: String.raw`\[[0-9a-f]{8}\]`,
  rule: "Our rule about limits stands in guides/rules.md.",
};
const START: Readonly<Record<string, string>> = {
  ".effect-limits.json": JSON.stringify(SETTINGS),
  "guides/rules.md": "# Rules\n\nWrite for the reader.\n",
  "guides/history.md": "# History\n",
  "setup/a.toml": "name = 'a'\n",
  "tests/size.py": "# Reads guides/rules.md\n",
};

/** What the command says about a branch that changes these files. */
function check(
  files: Readonly<Record<string, string>>,
  start: Readonly<Record<string, string>> = {},
) {
  using sandbox = new Sandbox({ ...START, ...start });
  const base = sandbox.commit();
  sandbox.write(files);
  sandbox.commit();
  return sandbox.cli(["limits", "--base", base]);
}
/** A page of its own, so that no other case can lend it a reason. */
const pageOf = (name: string) => `guides/${name.replaceAll(/\W/gu, "-")}.md`;
const rule = (text: string) =>
  check({ "guides/rules.md": `# Rules\n\n${text}\n` });

describe("a limit without its reason is refused", () => {
  const refused: ReadonlyArray<readonly [string, string, string]> = [
    ["words", "Write a summary of at most 40 words.", "at most 40 words"],
    ["length", "Keep each page under 300 lines.", "under 300 lines"],
    ["length of a reply", "Answer in under 200 words.", "in under 200 words"],
    [
      "rounds",
      "- **At most three rounds.** Then the work goes back.",
      "At most three rounds",
    ],
    ["looks", "Judge the page by two looks at most.", "two looks at most"],
    ["findings", "Report up to five findings.", "up to five findings"],
    ["cases", "Test only the first three cases.", "only the first three cases"],
    ["money", "Spend at most $20 on a run.", "at most $20"],
    ["a wait", "Start with a 30-day trial of the new wording.", "30-day trial"],
    [
      "a day on which somebody looked",
      "Write at most 40 characters (checked on 4 May 2026).",
      "at most 40 characters",
    ],
    [
      "a decider who chose nothing",
      "Send the maintainer at most two questions.",
      "at most two questions",
    ],
    [
      "a taste",
      "Write at most 45 words, because it is better.",
      "at most 45 words",
    ],
    ["a day alone", "Write at most 41 words. 2026-05-04", "at most 41 words"],
    [
      "a day that only belongs to the text",
      "Write at most 42 words. Put 4 May 2026 as the date.",
      "at most 42 words",
    ],
    [
      "an order about harm",
      "Write at most 43 words. Name whatever part was lost.",
      "at most 43 words",
    ],
    [
      "a link to something else",
      "Write at most 44 words about [the product](rules.md).",
      "at most 44 words",
    ],
    ["one try", "Try once.", "Try once"],
    ["one try for a command", "Run the whole suite only once.", "only once"],
    [
      "the first one",
      "Report only the first finding.",
      "Report only the first finding",
    ],
    [
      "the best ones",
      "Report the top 5 findings.",
      "Report the top 5 findings",
    ],
    ["one page", "Keep the report to one page.", "to one page"],
    ["a size", "Headlines stay under 12 words.", "stay under 12 words"],
    ["a watch", "Watch for 14 days.", "Watch for 14 days"],
    [
      "no number",
      "After the second refusal the author fixes nothing more.",
      "fixes nothing more",
    ],
    [
      "a table",
      "| Part | Size |\n| --- | --- |\n| Title | at most 9 words |",
      "at most 9 words",
    ],
  ];

  test("whatever it limits", () => {
    const { exitCode, output } = check(
      Object.fromEntries(
        refused.map(([name, text]) => [pageOf(name), `${text}\n`]),
      ),
    );
    for (const [name, , limit] of refused) {
      const page = RegExp.escape(pageOf(name));
      expect(output).toMatch(
        new RegExp(
          String.raw`^${page}:\d+ .*"[^"]*${RegExp.escape(limit)}"$`,
          "mu",
        ),
      );
    }
    expect(output).toContain("guides/a-table.md:3 ");
    expect(output).toContain(`${String(refused.length)} new limit(s)`);
    expect(exitCode).toBe(1);
  });

  test("in a text that a setup file puts into a skill, and not in what it quotes there", () => {
    const entry = (found: string, put: string) =>
      check({
        "setup/a.toml": `find = '''${found}'''\nreplace = '''${put}'''\n`,
      });
    const limit = "Write at most six bullets.";
    expect(entry("Write bullets.", limit).exitCode).toBe(1);
    expect(entry(limit, "Write bullets.").exitCode).toBe(0);
    expect(entry(limit, `${limit} Then stop.`).exitCode).toBe(0);
    expect(check({ "setup/a.toml": `put = '${limit}'\n` }).exitCode).toBe(1);
    expect(
      check({ "setup/a.toml": String.raw`put = "Write at\nmost six bullets."` })
        .exitCode,
    ).toBe(1);
  });

  test("in the second half of a pair in a setup file", () => {
    const limit = "Write at most six bullets.";
    const pair = (found: string, put: string) =>
      check({
        "setup/a.toml": `swaps = [\n  ['Old', 'New'],\n  ['${found}', '${put}'],\n]\n`,
      });
    const { exitCode, output } = pair("Write bullets.", limit);
    expect(output).toContain("setup/a.toml:3 ");
    expect(exitCode).toBe(1);
    expect(pair(limit, "Write bullets.").exitCode).toBe(0);
  });

  test("in a constant of a test that measures the texts", () => {
    const constant = "RULES_LIMIT = 9_000\n";
    const { exitCode, output } = check({
      "tests/size.py": `# Reads guides/rules.md\n${constant}`,
    });
    expect(output).toContain("tests/size.py:2");
    expect(exitCode).toBe(1);
    expect(check({ "tests/other.py": constant }).exitCode).toBe(0);
    // The same limit in a second test is no new one, and another number is.
    const copy = (limit: string) =>
      check(
        { "tests/copy.ts": `// guides/\nconst RULES_LIMIT = ${limit};\n` },
        { "tests/size.py": `# guides/\n${constant}` },
      ).exitCode;
    expect(copy("9_000")).toBe(0);
    expect(copy("9_001")).toBe(1);
    const raise = (limit: string) =>
      check(
        { "tests/size.py": `# guides/\nRULES_LIMIT = ${limit}\n` },
        { "tests/size.py": `# guides/\n${constant}` },
      ).exitCode;
    expect(raise("9_500")).toBe(0);
    expect(raise("8_500")).toBe(1);
    expect(
      check({
        "tests/size.py": `RULES = 'guides/'\n# The maintainer set it on 4 May 2026.\n${constant}`,
      }).exitCode,
    ).toBe(0);
  });

  test("when a change makes it stricter or takes only its reason away", () => {
    const from = (before: string, after: string) =>
      check({ "guides/rules.md": after }, { "guides/rules.md": before })
        .exitCode;
    const old = "Write at most 40 words about each part.";
    expect(from(old, "Write at most 30 words about each part.")).toBe(1);
    expect(from(old, "Write at most 50 words about each part.")).toBe(0);
    expect(from(`${old} The maintainer chose it on 4 May 2026.`, old)).toBe(1);
    // The title's limit excuses the title alone.
    const page = (words: string) =>
      `Write a title of at most 40 words.\n\nWrite an abstract of at most ${words} words.`;
    expect(from(page("60"), page("40"))).toBe(1);
  });

  test("when it is stricter than the old one with the nearest number", () => {
    const { output } = check(
      {
        "guides/rules.md":
          "In a draft, write at most 19 words.\n\nIn a memo, write at most 10 words.\n",
      },
      {
        "guides/rules.md":
          "In a note, write at most 10 words.\n\nIn a page, write at most 20 words.\n",
      },
    );
    expect(output).toContain("1 new limit(s)");
    expect(output).toContain("In a draft, write at most 19 words.");
  });

  test("when a copy of it goes into a second page", () => {
    const limit = "Write at most 40 words about each part.\n";
    const { exitCode, output } = check(
      { "guides/rules.md": `${limit}\nMore.\n`, "guides/other.md": limit },
      { "guides/rules.md": limit },
    );
    expect(output).toContain("guides/other.md:1 ");
    expect(output).toContain("1 new limit(s)");
    expect(exitCode).toBe(1);
  });

  test("when the page that it links to loses the reason", () => {
    const start = {
      "guides/short.md": "Write at most 40 words ([why](history.md)).\n",
      "guides/history.md":
        "On 4 May 2026 a part of more than 40 words hid the question.\n",
    };
    const { exitCode, output } = check(
      { "guides/history.md": "No details.\n" },
      start,
    );
    expect(output).toContain("guides/short.md:1 ");
    expect(exitCode).toBe(1);
    expect(
      check(
        { "guides/history.md": `Moved down.\n\n${start["guides/history.md"]}` },
        start,
      ).exitCode,
    ).toBe(0);
  });
});

describe("these pass", () => {
  const limit = "Write at most 40 words";
  const passing: ReadonlyArray<readonly [string, string]> = [
    [
      "a choice with its day",
      `${limit}. The maintainer chose this on 4 May 2026.`,
    ],
    [
      "a choice in the decider's words",
      `${limit}, by the maintainer's "nobody reads more than that".`,
    ],
    ["an earlier answer by day and name", `${limit} (4 May 2026, [0a1b2c3d]).`],
    [
      "a harm that happened",
      `${limit}. On 4 May 2026 a long one hid the question.`,
    ],
    [
      "a harm without a day",
      `${limit}, because three readers missed the question in longer ones.`,
    ],
    [
      "a harm in a sentence of its own",
      `${limit}. The last report was truncated.`,
    ],
    [
      "a harm that can't be undone",
      "Try once, because more tries can lock the account.",
    ],
    [
      "a harm that comes each time",
      "Read only three pages for each task, because the site shows a bot check after more.",
    ],
    [
      "what a source asks for",
      "The style guidance (`STYLE-1`) asks for the main message in ten words or fewer.",
    ],
    ["a ratio", "Keep the largest size no more than 2.5 times the smallest."],
    ["a short answer", `${limit}. The maintainer said: "Use 40."`],
    ["what somebody measured", "We measured at most 10 cases."],
    ["a step that happens once", "Run the build once, then open the page."],
    ["a link to an issue", `${limit} ([#12](https://example.com/issues/12)).`],
    [
      "a reason that introduces the list",
      `On 4 May 2026 long parts hid the question, so:\n\n- ${limit}.`,
    ],
    [
      "a date, a version and a result",
      "Version 2.1 of 4 May 2026 took 30 seconds for 400 files.",
    ],
    ["what a program does", "`list` prints at most 40 lines."],
    ["what happened", "The longest report of May took at most 40 lines."],
    ["what a check allows", "It fits on a screen with at most 40 lines."],
    [
      "when something applies",
      "Read a file whole when it has at most 300 lines.",
    ],
    ["a code block", "```text\nWrite at most 40 words\n```"],
  ];

  test("whatever gives the reason, and what limits nothing", () => {
    const { exitCode, output } = check(
      Object.fromEntries(
        passing.map(([name, text]) => [pageOf(name), `${text}\n`]),
      ),
    );
    expect(output).toMatch(/^PASS /u);
    expect(exitCode).toBe(0);
  });

  test("a link to a page that gives the reason for this limit", () => {
    const reason = (text: string) =>
      check({
        "guides/rules.md": `${limit} ([why](history.md#short-parts)).\n`,
        "guides/history.md": `# History\n\n## Short parts\n\n${text}`,
      }).exitCode;
    expect(
      reason("On 4 May 2026 a part of more than 40 words hid the question."),
    ).toBe(0);
    expect(reason("On 4 May 2026 the server was down.")).toBe(1);
    expect(
      reason("None.\n\n## Others\n\nOn 4 May 2026 40 words hid the question."),
    ).toBe(1);
  });

  test("a sentence that moved, was wrapped anew or stands in an ignored page", () => {
    const start = { "guides/rules.md": `${limit} about each part.\n` };
    const moved = {
      "guides/rules.md": "Empty.\n",
      "guides/new.md": "- **Write at most 40\n  words** about each part.\n",
    };
    expect(check(moved, start).exitCode).toBe(0);

    using sandbox = new Sandbox({ ...START, ...start });
    const base = sandbox.commit();
    sandbox.git("mv", "guides/rules.md", "guides/new.md");
    sandbox.commit();
    expect(sandbox.cli(["limits", "--base", base]).exitCode).toBe(0);

    expect(check({ "guides/history.md": `${limit}.\n` }).exitCode).toBe(0);
  });

  test("a limit that the page had already, said in other words, once", () => {
    const added = "Keep a summary clear and warm, normally within 40 words.\n";
    const start = { "guides/rules.md": `${limit} about each part.\n` };
    expect(check({ "guides/rules.md": added }, start).exitCode).toBe(0);
    const { exitCode, output } = check(
      { "guides/rules.md": `${start["guides/rules.md"]}\n${added}` },
      start,
    );
    expect(output).toContain("FAIL effect-limits: 1 new limit(s)");
    expect(output).toContain(added.trim());
    expect(exitCode).toBe(1);
  });

  test("a sentence that repeats a limit of its page about the same thing", () => {
    const title = "Write a title of at most 40 words.\n";
    const add = (text: string) =>
      check(
        { "guides/rules.md": `${title}\n${text}\n` },
        { "guides/rules.md": title },
      ).exitCode;
    expect(
      add("You can stop when you write a title of at most 40 words."),
    ).toBe(0);
    expect(add("Write an abstract of at most 40 words.")).toBe(1);
  });

  test("limits that swap places, and a looser one in words", () => {
    const from = (before: string, after: string) =>
      check({ "guides/rules.md": after }, { "guides/rules.md": before })
        .exitCode;
    const [title, text] = ["at most 10 words", "at most 20 words"];
    expect(
      from(
        `Write ${title}.\n\nWrite ${text}.`,
        `Write ${text}.\n\nWrite ${title}.`,
      ),
    ).toBe(0);
    expect(
      from("Ask at most two questions.", "Ask at most three questions."),
    ).toBe(0);
    expect(
      from("Ask at most three questions.", "Ask at most two questions."),
    ).toBe(1);
  });

  test("a looser limit that keeps half of the old one's words", () => {
    const { exitCode } = check(
      { "guides/rules.md": "Headings get at most 12 words.\n" },
      { "guides/rules.md": "Titles have at most 9 words.\n" },
    );
    expect(exitCode).toBe(0);
  });

  test("a repository without settings", () => {
    using sandbox = new Sandbox({ "a.md": "A\n" });
    const base = sandbox.commit();
    expect(sandbox.cli(["limits", "--base", base]).exitCode).toBe(0);
  });
});

describe("the message", () => {
  test("names the sentence, says first that the limit can go, and quotes the repository's rule", () => {
    const { output } = rule("Write for everybody. Write at most 40 words.");
    const parts = [
      "guides/rules.md:3",
      "  Write at most 40 words.",
      "The limit can also just go.",
      "the maintainer chose this on",
      "The day and the name of the earlier answer are enough.",
      "A harm that has happened",
      'Not a limit: "write at most 40 words." [',
      SETTINGS.rule,
    ].map((part) => output.indexOf(part));
    expect(parts).not.toContain(-1);
    expect(parts).toEqual([...parts].sort((a, b) => a - b));
    expect(output).not.toContain("Write for everybody");
  });

  test("GitHub gets one line that stays with the run", () => {
    using sandbox = new Sandbox(START);
    sandbox.commit();
    const env = sandbox.pullRequest({
      "guides/rules.md":
        "Write at most 40 words.\n\nAsk at most two questions.\n",
    });
    const { exitCode, output } = sandbox.cli(["limits"], env);
    expect(exitCode).toBe(1);
    expect(output.match(/^::error .*$/gmu)).toHaveLength(1);
    expect(output).toMatch(/::error .*40 words\.%0A.*two questions\./u);
  });
});

test("the command compares with the point where the branch began", () => {
  const limit = "Write at most 40 words.\n";
  using sandbox = new Sandbox({ ...START, "guides/rules.md": limit });
  const start = sandbox.commit();
  sandbox.write({ "guides/rules.md": "Write for the reader.\n" });
  const main = sandbox.commit();
  sandbox.git("checkout", "-q", start);
  sandbox.write({ "guides/other.md": "Write for everybody.\n" });
  sandbox.commit();
  expect(sandbox.cli(["limits", "--base", main]).exitCode).toBe(0);
});

describe("a wrong refusal", () => {
  const text = { "guides/rules.md": "Write at most 40 words.\n" };

  test("is let through by a commit's message with a reason, and both are on record", () => {
    using sandbox = new Sandbox(START);
    const base = sandbox.commit();
    sandbox.write(text);
    sandbox.commit();
    const run = () => sandbox.cli(["limits", "--base", base]);
    const say = (message: string) =>
      sandbox.git(
        "commit",
        "-q",
        "--allow-empty",
        "-m",
        "a note",
        "-m",
        message,
      );
    const printed = /Not a limit: .*/u.exec(run().output)?.[0] ?? "";

    for (const line of [
      printed,
      printed.replace(/ <.*>/u, ""),
      'Not a limit: "write at most 40 words." it is a measured result',
      'Not a limit: "write at most 40 words." [00000000] it is a measured result',
    ]) {
      say(line);
      expect(run().exitCode, line).toBe(1);
    }
    expect(sandbox.cli(["limits", "--refusals"]).output).toMatch(
      /^1 sentence\(s\) refused in this clone, 0 of them wrongly/u,
    );

    say(printed.replace(/<.*>/u, "it is a measured result"));
    const { exitCode, output } = run();
    expect(exitCode).toBe(0);
    expect(output).toContain("lets 1 other sentence(s) through");
    const shown = sandbox.cli(["limits", "--refusals"]).output;
    expect(shown).toMatch(
      /^1 sentence\(s\) refused in this clone, 1 of them wrongly/u,
    );
    expect(shown).toContain("Write at most 40 words.");
    expect(shown).toContain("it is a measured result");
  });

  test("covers one sentence, also after it moved, and no other that begins like it", () => {
    const start = "For every draft in the weekly letter, write at most";
    const [first, second] = [`${start} 30 words.`, `${start} 90 lines.`];
    using sandbox = new Sandbox(START);
    const base = sandbox.commit();
    sandbox.write({ "guides/rules.md": `${first}\n\n${second}\n` });
    sandbox.commit();
    const run = () => sandbox.cli(["limits", "--base", base]);
    const line = /Not a limit: .*/u.exec(run().output)?.[0] ?? "";
    sandbox.write({
      "guides/rules.md": "A\n",
      "guides/other.md": `${first}\n\n${second}\n`,
    });
    sandbox.commit();
    const why = line.replace(/<.*>/u, "an example");
    sandbox.git("commit", "-q", "--allow-empty", "-m", why);
    const { exitCode, output } = run();
    expect(exitCode).toBe(1);
    expect(output).toContain("1 new limit(s)");
    expect(output).toContain(second);
    expect(output).not.toContain(first);
    // Both sentences on both pages, of which the line covers the first.
    expect(sandbox.cli(["limits", "--refusals"]).output).toMatch(
      /^3 sentence\(s\) refused in this clone, 1 of them wrongly/u,
    );
  });

  test("of a commit that --head names follows the settings in that commit", () => {
    using sandbox = new Sandbox(START);
    const base = sandbox.commit();
    sandbox.write(text);
    const head = sandbox.commit();
    sandbox.write({ ".effect-limits.json": "{}" });
    const check = ["limits", "--base", base, "--head", head];
    expect(sandbox.cli(check).exitCode).toBe(1);
    sandbox.git("rm", "-qf", ".effect-limits.json");
    sandbox.commit();
    expect(sandbox.cli(check).exitCode).toBe(1);
    expect(sandbox.cli(["limits", "--base", base]).exitCode).toBe(0);
  });

  test("of a commit that --head names finds a limit whose page lost the reason there", () => {
    using sandbox = new Sandbox({
      ...START,
      "guides/short.md": "Write at most 40 words ([why](history.md)).\n",
      "guides/history.md":
        "On 4 May 2026 a part of more than 40 words hid the question.\n",
    });
    const base = sandbox.commit();
    sandbox.write({ "guides/history.md": "No details.\n" });
    const head = sandbox.commit();
    const { exitCode, output } = sandbox.cli([
      ...["limits", "--base", base],
      ...["--head", head],
    ]);
    expect(output).toContain("guides/short.md:1 ");
    expect(exitCode).toBe(1);
  });

  test("says nothing about a commit that --head names when only the folder has the limit", () => {
    using sandbox = new Sandbox(START);
    const base = sandbox.commit();
    sandbox.write(text);
    const args = ["limits", "--base", base];
    expect(sandbox.cli(args).exitCode).toBe(1);
    expect(sandbox.cli([...args, "--head", "HEAD"]).exitCode).toBe(0);
    sandbox.commit();
    sandbox.write(START);
    expect(sandbox.cli([...args, "--head", "HEAD"]).exitCode).toBe(1);
  });
});

test.each([
  [
    "a pattern that matches no file",
    { ...SETTINGS, texts: ["gone/**"] },
    "gone/**",
  ],
  ["an unknown setting", { ...SETTINGS, text: [] }, "text"],
  ["a broken pattern for answers", { ...SETTINGS, answer: "(" }, "answer"],
])("settings with %s stop the command", (_, settings, word) => {
  const { exitCode, output } = check({
    ".effect-limits.json": JSON.stringify(settings),
  });
  expect(exitCode).toBe(2);
  expect(output).toContain(word);
});
