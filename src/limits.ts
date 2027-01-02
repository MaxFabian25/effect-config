/**
 * Finds the limits that a change brings into the texts that agents follow, and
 * tells which of them stand there without a reason.
 */
import { createHash } from "node:crypto";
import * as path from "node:path";
import { matches } from "./checks.ts";
import { stripCodeFences } from "./docs.ts";
import {
  LINK_RE,
  SENTENCE_BREAK_RE,
  textBlocks,
} from "./repeated-sentences.ts";

/** A file before and after the change. A side on which it doesn't exist is empty. */
export interface ChangedFile {
  readonly file: string;
  readonly before: string;
  readonly after: string;
}

export interface LimitSettings {
  /** Markdown that agents follow, and TOML files whose values end up in such texts. */
  readonly texts: ReadonlyArray<string>;
  /** What `texts` also matches although it limits nobody, such as a log of incidents. */
  readonly ignore?: ReadonlyArray<string>;
  /** Keys of a TOML file whose values quote somebody else. */
  readonly quotes?: ReadonlyArray<string>;
  /** Tests that can hold a limit on these texts as a constant. */
  readonly tests?: ReadonlyArray<string>;
  /** Names of files. A test that holds one of them measures these texts. */
  readonly measured?: ReadonlyArray<string>;
  /** Whose choice is a reason, such as "the maintainer". */
  readonly deciders: ReadonlyArray<string>;
  /** A pattern for the name of an earlier answer. Together with a day it is a reason. */
  readonly answer?: RegExp;
  /** What the message adds about your own rule, such as the page that holds it. */
  readonly rule?: string;
}

export interface NewLimit {
  readonly file: string;
  readonly line: number;
  readonly sentence: string;
  /** The words that set the limit. */
  readonly limit: string;
  /** Two sentences with the same words have the same one. */
  readonly id: string;
}

/** One place that a reader takes in together: a paragraph, a list item, a table row or a constant with its comment. */
interface Passage {
  readonly line: number;
  /** What can hold a limit. */
  readonly text: string;
  /** What can hold its reason: the text, and the words that introduce its list. */
  readonly beside: string;
  /** A comment in a TOML file, which counts as a reason when it names the limit. */
  readonly note: string;
  readonly isConstant: boolean;
}

const SPELLED =
  "one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve";
const WORDS = SPELLED.split("|");
const PLAIN_NUMBER = String.raw`\d[\d.,_]*\d|\d|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|twenty|thirty|fifty|hundred`;
const NUMBER = `${PLAIN_NUMBER}|one|an?`;
const LENGTH =
  "words?|characters?|chars?|bytes?|[KM]i?B|lines?|sentences?|clauses?|paragraphs?|pages?|bullets?|slides?|headings?|columns?|rows?|items?|entries";
const LOOKS =
  "rounds?|pass(?:es)?|tries|attempts?|retries|times|looks?|reviews?|rechecks?|checks?|iterations?|search(?:es)?|quer(?:y|ies)|questions?";
const FOUND =
  "findings?|cases?|examples?|points?|options?|sources?|topics?|candidates?|suggestions?|ideas?|reasons?";
const MONEY = "dollars?|euros?|USD|EUR|DKK|kroner|kr";
/** What a rule can limit in the work of an agent: how long a text is, how often it looks, what it finds, and money. */
const AMOUNT = `${LENGTH}|${LOOKS}|${FOUND}|${MONEY}`;
/** What measures a text for a reader. Under a number of these is always a limit on writing. */
const WRITING =
  "words?|characters?|lines?|sentences?|paragraphs?|pages?|bullets?|slides?";
const TIME = "days?|weeks?|months?";
/** A number with what it counts, and up to three words between them. */
const COUNTED = String.raw`(?:[ -](?!(?:or|and|to|of|in|per|for|a|the|more)\b)[a-z][\w'’-]*){0,3}?[ -](?:${AMOUNT})\b`;
const COUNT = String.raw`(?:(?:${NUMBER})${COUNTED}|(?:[$€£] ?|(?:USD|EUR|DKK) )\d[\d.,]*)`;
/** The same without "a" and "one", which seldom limit after a word such as "within". */
const SEVERAL = String.raw`(?:(?:${PLAIN_NUMBER})${COUNTED}|(?:[$€£] ?|(?:USD|EUR|DKK) )\d[\d.,]*)`;
/** Verbs that tell the reader to do something, when they open a clause. */
const ORDER =
  "add|allow|answer|ask|be|check|cite|cut|do|end|fit|fix|give|hold|include|keep|leave|limit|list|look|make|name|open|pick|plan|propose|put|quote|raise|read|repeat|reply|report|retry|return|review|run|say|search|send|set|show|spend|start|stay|stop|take|try|use|write";
/** Verbs that make a size a limit. After others, as in "read files under 600 lines", it says which ones. */
const KEEP = "cut|end|fit|hold|keep|limit|reduce|shorten|stay|stop|trim|write";
/** Where a clause can begin. */
const OPENS = String.raw`^|[.;:(] ?|\band |\bthen |\bso `;

const LIMITS: ReadonlyArray<RegExp> = [
  new RegExp(
    String.raw`\b(?:at most|(?:no|not|never) more than|no longer than|a maximum of|max(?:imum|\.)?) (?:(?:the|about|around) )?${COUNT}`,
    "giu",
  ),
  new RegExp(
    String.raw`\b(?:(?:in|to) (?:under|fewer than|less than)|within) (?:${NUMBER})(?: [a-z]+)? (?:${WRITING})\b`,
    "giu",
  ),
  new RegExp(
    String.raw`\b${COUNT} (?:at (?:the )?most|or (?:less|fewer)|maximum|max)(?![\w-])`,
    "giu",
  ),
  new RegExp(
    String.raw`(?<=${OPENS})(?:${ORDER})\b(?:(?!\b(?:if|when|that|which|files?)\b)[^.;:]){0,80}?\bup to ${SEVERAL}`,
    "giu",
  ),
  new RegExp(
    String.raw`(?<=${OPENS})(?:${KEEP})\b(?:(?!\b(?:if|when|that|which|files?)\b)[^.;:]){0,80}?\b(?:to|under|below|within|fewer than|less than) ${SEVERAL}`,
    "giu",
  ),
  new RegExp(
    String.raw`\bonly the (?:first|top|last|newest|best|worst) (?:${NUMBER}) (?:[a-z-]+ ){0,2}(?:${AMOUNT})\b`,
    "giu",
  ),
  new RegExp(
    String.raw`(?<=${OPENS})(?:${ORDER}) only (?:the )?(?:${NUMBER}) (?:[a-z-]+ ){0,2}(?:${AMOUNT})\b`,
    "giu",
  ),
  new RegExp(
    String.raw`\b(?:an?|set the) (?:limit|cap|budget|ceiling|maximum) (?:of|at) ${SEVERAL}`,
    "giu",
  ),
  new RegExp(String.raw`\b(?:stop|end|finish|give up) after ${SEVERAL}`, "giu"),
  new RegExp(
    String.raw`\bafter (?:${SEVERAL}|(?:a|the) (?:second|third) [^,.;:]{1,30}), (?:stop|end|finish|give up)\b`,
    "giu",
  ),
  new RegExp(
    String.raw`\b(?:\d+|${SPELLED})[ -](?:${TIME}) (?:of )?(?:(?!(?:from|to|in|for|before|after|and|or|the)\b)[\w-]+ ){0,3}(?:watch(?:ing)?|trial|canary|soak|telemetry|observation|probation)\b`,
    "giu",
  ),
  new RegExp(
    String.raw`\b(?:repair|fix|add|do|review|read|check|ask|run|report|change|say|write|search)(?:e?s)? nothing (?:more|further)\b`,
    "giu",
  ),
  new RegExp(
    String.raw`(?<!\b(?:have|has|had|is|are|was|were|be|there|if|with) )\b(?:no|without) (?:further|second|third) (?:rounds?|reviews?|looks?|checks?|questions?|tries|attempts?|search(?:es)?|runs?|passes)\b`,
    "giu",
  ),
];

/** Before the limit in its clause: what happened, or when something applies. */
const TELLS =
  /\b(?:had|was|were|held|found|took|got|made|ran|gave|sent|used|needed|lasted|reached)\b[^.;:()]{0,40}$|\b(?:if|when|whenever|unless|while|until|once|whether|where)\b[^.;:,()]*$/iu;
/** Before the limit in its clause: somebody or something does it. */
const DOES =
  /\b(?:(?:has|have|is|are|can)\b(?: [\w'’-]+){0,4}|(?!(?:plus|this|always|thus|perhaps|besides|sometimes|its)\b)[a-z]{2,}[^s\W]s) ?$/iu;
/** Who a rule speaks to, and what they write. For any other subject, such as a program, the sentence describes it. */
const LIMITED =
  /\b(?:agent|author|brief|builder|gist|helper|answer|headline|reply|report|reviewer|summary|title|worker|you)s?\b(?!-)[^.;:,()]*$/iu;
/** The sentence is about a program: it starts with "It" or a name in code, or names a call, which "§" stands for, before the limit. */
const ABOUT_A_PROGRAM =
  /^(?:It|This (?:command|tool|script|program|check|file)|`[^`]+`) |§(?!.*[.;]\s)/u;
/** A name with brackets, as in `read(file)`, belongs to a program. */
const CALL = /`[^`]*\([^`]*`/gu;

const MONTH =
  "January|February|March|April|May|June|July|August|September|October|November|December|Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sept?|Oct|Nov|Dec";
const DAY = new RegExp(
  String.raw`\b\d{4}-\d{2}-\d{2}\b|\b\d{1,2}\.? (?:${MONTH})\b|\b(?:${MONTH}) \d{1,2}\b`,
  "u",
);
/** A day on which somebody looked is no harm. */
const LOOKED =
  /\b(?:as of|checked|verified|updated|current|seen|read|valid|measured|documented|documentation|released?|version)\b[^.;]{0,30}$/iu;
const HAPPENED =
  /\b(?:was|were|had|did|didn['’]t|went|took|lost|broke|ran|cost|came|made|got|left|kept|sent|cut|hit|hid|gave|found|read|wrote|stood|saw|said|told|knew|grew|fell|held|paid|led|met|spent|built|bought|thought|brought|caught|began|forgot|chose|rose|threw|shut|[a-z]{2,}ed)\b/iu;
const CAUSE = /\b(?:because|since|otherwise)\b([^.;]*)/giu;
const QUOTED = /["“][^"“”]{8,}["”]/u;
const ISSUE = /(?<![\w&])(?:[\w.-]+\/[\w.-]+)?#\d+\b|\/(?:issues|pull)\/\d+\b/u;
const PAGE_LINK = /\]\((?![a-z][a-z0-9+.-]*:)([^)\s#]*)(?:#([^)\s]*))?\)/giu;

/** A constant that counts time or an age says nothing about the size of a text. */
const IS_TIME = /(?:^|_)(?:AGE|DAYS|HOURS|MINUTES|MS|SECONDS|TIMEOUT)(?:_|$)/u;
const CONSTANT =
  /^\s*(?:export\s+)?(?:const\s+|let\s+)?((?:[A-Z][A-Z0-9]*_)*(?:LIMIT|BUDGET|MAX|MAXIMUM|CAP|MOST)(?:_[A-Z0-9]+)*)\s*(?::\s*\w+\s*)?=\s*([\d_]+)\b/u;

/** The words that a reader sees, in small letters. */
const visible = (text: string): string =>
  text
    .replace(LINK_RE, "$1")
    .replace(/[*_`]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

/** The words of a sentence without quotation marks, so that a commit's message can quote them. */
export const normalWords = (text: string): string =>
  visible(text).replace(/["“”]/gu, "").replace(/\s+/gu, " ").trim();

const sentenceId = (sentence: string): string =>
  createHash("sha256").update(visible(sentence)).digest("hex").slice(0, 8);

function markdownPassages(text: string, firstLine: number): Array<Passage> {
  const blocks = textBlocks(stripCodeFences(text));
  const rows = new Map<number, string>();
  const lines = text.split(/\r?\n/u);
  const passages: Array<Passage> = [];
  let lead = "";
  const parents: Array<{ indent: number; text: string }> = [];
  for (const block of blocks) {
    const line = block[0]?.line ?? 1;
    const own = block.map((part) => part.text).join(" ");
    const raw = lines[line - 1] ?? "";
    if (raw.trimStart().startsWith("|")) {
      rows.set(line, `${rows.get(line) ?? ""} ${own}`);
      passages.push({
        line: firstLine + line - 1,
        text: own,
        beside: raw,
        note: "",
        isConstant: false,
      });
      continue;
    }
    const indent = /^(\s*)(?:[-*+]|\d+[.)])\s/u.exec(raw)?.[1]?.length;
    if (indent === undefined) {
      parents.length = 0;
      lead = own.endsWith(":") ? own : "";
    } else {
      while ((parents.at(-1)?.indent ?? -1) >= indent) parents.pop();
    }
    passages.push({
      line: firstLine + line - 1,
      text: own,
      beside:
        indent === undefined
          ? own
          : [own, lead, ...parents.map((parent) => parent.text)].join("\n"),
      note: "",
      isConstant: false,
    });
    if (indent !== undefined) parents.push({ indent, text: own });
  }
  return passages;
}

const TOML_PART =
  /^[ \t]*(?:#[ \t]?(.*)|([\w-]+)[ \t]*=[ \t]*(?:'''([\s\S]*?)'''|"""([\s\S]*?)"""|"((?:[^"\\\n]|\\.)*)"|'([^'\n]*)'))/gmu;

/** The values that a TOML file puts into a text, and those that quote the text as it was. */
function tomlPassages(
  text: string,
  quotes: ReadonlyArray<string>,
): { readonly own: Array<Passage>; readonly quoted: Array<Passage> } {
  const own: Array<Passage> = [];
  const quoted: Array<Passage> = [];
  let note = "";
  let isNoteOpen = false;
  for (const match of text.matchAll(TOML_PART)) {
    const [, comment, key = ""] = match;
    if (comment !== undefined) {
      note = isNoteOpen ? `${note} ${comment}` : comment;
      isNoteOpen = true;
      continue;
    }
    isNoteOpen = false;
    const value = match[3] ?? match[4] ?? match[5] ?? match[6] ?? "";
    const line = text.slice(0, match.index).split("\n").length;
    const found = markdownPassages(value, line);
    if (quotes.includes(key)) quoted.push(...found);
    else own.push(...found.map((passage) => ({ ...passage, note })));
  }
  return { own, quoted };
}

/** The constants of a test that measures the texts, each with the comment above it or behind it. */
function constantPassages(text: string): Array<Passage> {
  const passages: Array<Passage> = [];
  let comment = "";
  for (const [index, line] of text.split(/\r?\n/u).entries()) {
    const said = /^\s*(?:#|\/\/|\/\*+|\*+\/?)\s?(.*?)(?:\*\/)?\s*$/u.exec(line);
    if (said) {
      comment += `${said[1] ?? ""} `;
      continue;
    }
    const name = CONSTANT.exec(line)?.[1];
    if (name !== undefined && !IS_TIME.test(name)) {
      passages.push({
        line: index + 1,
        text: line.trim(),
        beside: `${comment}${line}`,
        note: "",
        isConstant: true,
      });
    }
    comment = "";
  }
  return passages;
}

function sentencesOf(passage: Passage): ReadonlyArray<string> {
  return passage.isConstant
    ? [passage.text]
    : passage.text
        .split(SENTENCE_BREAK_RE)
        .map((sentence) => sentence.trim())
        .filter((sentence) => sentence !== "");
}

/** The words of a sentence that set a limit. */
function limitsIn(passage: Passage, sentence: string): ReadonlyArray<string> {
  if (passage.isConstant) return [sentence.replace(/[;\s]+$/u, "")];
  const text = sentence
    .replace(LINK_RE, "$1")
    .replace(/[*_]/gu, "")
    .replace(/\s+/gu, " ");
  const told = text.replace(CALL, (code) => "§".repeat(code.length));
  const found = LIMITS.flatMap((pattern) =>
    [...text.matchAll(pattern)].filter((match) => {
      const earlier = told.slice(0, match.index);
      return !(
        TELLS.test(earlier) ||
        ABOUT_A_PROGRAM.test(earlier) ||
        (DOES.test(earlier) && !LIMITED.test(earlier))
      );
    }),
  );
  return [
    ...new Set(found.sort((a, b) => a.index - b.index).map(([hit]) => hit)),
  ];
}

const SPELLED_NUMBER = new RegExp(String.raw`\b(?:${SPELLED})\b`, "iu");
const ANY_NUMBER = new RegExp(String.raw`\b(?:${NUMBER})\b`, "gu");
const ANY_THING = new RegExp(String.raw`\b(?:${AMOUNT}|${TIME})\b`, "giu");

const numberIn = (limit: string): number => {
  const word = /\d[\d.,_]*\d|\d/u.exec(limit)?.[0];
  if (word !== undefined) return Number(word.replace(/[,_]/gu, ""));
  const spelled = SPELLED_NUMBER.exec(limit)?.[0];
  return spelled === undefined
    ? Number.NaN
    : WORDS.indexOf(spelled.toLowerCase()) + 1;
};

/** What a limit counts, such as "word" in "at most 40 words". */
const thingsIn = (limit: string): ReadonlyArray<string> =>
  [...visible(limit).matchAll(ANY_THING)].map(([word]) =>
    word.replace(/s$/u, ""),
  );

/** Whether a text speaks of this limit: it has the number and the thing that it counts, or the same words. */
function names(text: string, limit: string): boolean {
  const said = visible(text);
  const own = visible(limit);
  if (said.includes(own)) return true;
  const count = numberIn(own);
  if (Number.isNaN(count)) return false;
  return (
    (said.match(ANY_NUMBER) ?? []).some((word) => numberIn(word) === count) &&
    thingsIn(own).some((word) => said.includes(word))
  );
}

/** Whether these words give a choice of somebody who decides here, or a harm that has happened. */
function givesReason(text: string, settings: LimitSettings): boolean {
  const day = DAY.exec(text);
  if (
    day !== null &&
    settings.answer !== undefined &&
    settings.answer.test(text)
  ) {
    return true;
  }
  const decides = settings.deciders.some((decider) =>
    text.toLowerCase().includes(decider.toLowerCase()),
  );
  if (decides && (day !== null || QUOTED.test(text))) return true;
  const told = text.split(SENTENCE_BREAK_RE);
  return told.some((sentence) => {
    const on = DAY.exec(sentence);
    if (on !== null && !LOOKED.test(sentence.slice(0, on.index))) return true;
    return [...sentence.matchAll(CAUSE)].some(([, cause = ""]) =>
      HAPPENED.test(cause),
    );
  });
}

/** The part of a page below the heading that a link names, or the whole page. */
function linkedPart(page: string, anchor: string | undefined): string {
  if (anchor === undefined || anchor === "") return page;
  const slug = (heading: string) =>
    visible(heading)
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/gu, "-");
  const lines = stripCodeFences(page).split(/\r?\n/u);
  const level = (line: string) => /^(#{1,6})\s/u.exec(line)?.[1]?.length;
  const from = lines.findIndex(
    (line) =>
      level(line) !== undefined &&
      slug(line.replace(/^#+\s+/u, "")) === anchor.toLowerCase(),
  );
  if (from === -1) return "";
  const depth = level(lines[from] ?? "") ?? 1;
  const to = lines.findIndex(
    (line, at) => at > from && (level(line) ?? 7) <= depth,
  );
  return lines.slice(from, to === -1 ? undefined : to).join("\n");
}

/** The pages of the repository at one commit, by their path. */
export type Pages = ReadonlyMap<string, string>;

/** The pages that a text links to, each with the heading that the link names. */
const linksOf = (file: string, text: string) =>
  [...text.matchAll(PAGE_LINK)]
    .map(([, target = "", anchor]) => ({
      anchor,
      page:
        target === ""
          ? file
          : path.posix.normalize(
              path.posix.join(path.posix.dirname(file), target),
            ),
    }))
    .filter(({ page }) => page.endsWith(".md") && !page.startsWith("../"));

/** Every page to which one of these texts links, because a reason can stand there. */
export const linkedPages = (texts: Pages): ReadonlyArray<string> => [
  ...new Set(
    [...texts].flatMap(([file, text]) =>
      linksOf(file, text).map(({ page }) => page),
    ),
  ),
];

function hasReason(
  file: string,
  passage: Passage,
  limit: string,
  settings: LimitSettings,
  pages: Pages,
): boolean {
  if (givesReason(passage.beside, settings) || ISSUE.test(passage.beside)) {
    return true;
  }
  if (names(passage.note, limit) && givesReason(passage.note, settings)) {
    return true;
  }
  return linksOf(file, passage.beside).some(({ anchor, page }) =>
    markdownPassages(linkedPart(pages.get(page) ?? "", anchor), 1).some(
      (part) => names(part.text, limit) && givesReason(part.beside, settings),
    ),
  );
}

interface OldLimit {
  readonly file: string;
  readonly limit: string;
  readonly words: ReadonlySet<string>;
  readonly hadReason: boolean;
}

const wordsOf = (text: string): ReadonlySet<string> =>
  new Set(visible(text).match(/\p{L}{3,}/gu));

/**
 * Whether the limit stood in the text before and was at least as strict: in a
 * sentence like this one, or as the same number of the same thing on this page.
 */
function stoodBefore(
  file: string,
  sentence: string,
  limit: string,
  old: ReadonlyArray<OldLimit>,
  isConstant: boolean,
): boolean {
  const words = wordsOf(sentence);
  const shape = (text: string) => visible(text).replace(ANY_NUMBER, "#");
  const count = numberIn(limit);
  const things = thingsIn(limit);
  return old.some((earlier) => {
    if (earlier.hadReason) return false;
    const before = numberIn(earlier.limit);
    if (isConstant) {
      const was = CONSTANT.exec(earlier.limit)?.[1];
      const is = CONSTANT.exec(limit)?.[1];
      if (was === undefined || is === undefined) return false;
      const isRenamed = was.endsWith(`_${is}`) || is.endsWith(`_${was}`);
      return was === is ? count >= before : isRenamed && count === before;
    }
    if (
      earlier.file === file &&
      count === before &&
      thingsIn(earlier.limit).some((thing) => things.includes(thing))
    ) {
      return true;
    }
    if (shape(earlier.limit) !== shape(limit) || count < before) return false;
    const shared = [...words].filter((word) => earlier.words.has(word)).length;
    return shared * 2 >= Math.min(words.size, earlier.words.size);
  });
}

/** The limits that a change brings in without a reason beside them. */
export function findNewLimits(
  files: ReadonlyArray<ChangedFile>,
  settings: LimitSettings,
  pages: Pages,
  oldPages: Pages,
): ReadonlyArray<NewLimit> {
  const isIgnored = matches(settings.ignore ?? []);
  const isText = matches(settings.texts);
  const isTest = matches(settings.tests ?? []);
  const measured = settings.measured ?? [];
  const quotes = settings.quotes ?? [];
  const passagesOf = (file: string, text: string) => {
    if (isText(file) && !isIgnored(file)) {
      return path.extname(file) === ".toml"
        ? tomlPassages(text, quotes)
        : { own: markdownPassages(text, 1), quoted: [] };
    }
    const isMeasure =
      isTest(file) && measured.some((name) => text.includes(name));
    return { own: isMeasure ? constantPassages(text) : [], quoted: [] };
  };

  const isOwnMeasure = (file: string, text: string) =>
    /\.(?:py|[cm]?[jt]s)$/u.test(file) &&
    measured.some((name) => text.includes(name));
  const was = files.map(({ file, before }) => {
    const { own, quoted } = passagesOf(file, before);
    // A sentence can come from a page that isn't checked, and a constant from a test in another place or language.
    const moved = file.endsWith(".md")
      ? markdownPassages(before, 1)
      : isOwnMeasure(file, before)
        ? constantPassages(before)
        : [];
    return { file, passages: [...(own.length > 0 ? own : moved), ...quoted] };
  });
  const key = ({ beside, note, text }: Passage) =>
    [text, beside, note].join("\n");
  const unchanged = new Set(was.flatMap(({ passages }) => passages.map(key)));

  const added = files.flatMap(({ file, after }) => {
    const { own, quoted } = passagesOf(file, after);
    was.push({ file, passages: quoted });
    return own
      .filter((passage) => !unchanged.has(key(passage)))
      .flatMap((passage) =>
        sentencesOf(passage).flatMap((sentence) => {
          const limits = limitsIn(passage, sentence).filter(
            (limit) => !hasReason(file, passage, limit, settings, pages),
          );
          return limits.length === 0
            ? []
            : [{ file, passage, sentence, limits }];
        }),
      );
  });
  if (added.length === 0) return [];

  const old = was.flatMap(({ file, passages }) =>
    passages.flatMap((passage) =>
      sentencesOf(passage).flatMap((sentence) =>
        limitsIn(passage, sentence).map((limit): OldLimit => ({
          file,
          limit,
          words: wordsOf(sentence),
          hadReason: hasReason(file, passage, limit, settings, oldPages),
        })),
      ),
    ),
  );
  return added.flatMap(({ file, passage, sentence, limits }) => {
    const limit = limits.find(
      (one) => !stoodBefore(file, sentence, one, old, passage.isConstant),
    );
    return limit === undefined
      ? []
      : [
          {
            file,
            line: passage.line,
            sentence,
            limit,
            id: sentenceId(sentence),
          },
        ];
  });
}
