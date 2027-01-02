/** Finds sentences that stand word for word in more than one Markdown file. */

/**
 * Shorter sentences are mostly stock phrases, such as "Read the incident log
 * before you change one of these rules".
 */
export const MIN_REPEATED_SENTENCE_WORDS = 14;

const FRONTMATTER_RE = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/u;
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/gu;
const HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/u;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/u;
export const SENTENCE_BREAK_RE =
  /(?<=[.!?]["”’)*_`]*)\s+(?=["“‘(*_`[]*[\p{Lu}\p{N}]|[`[])/gu;
export const LINK_RE =
  /!?\[((?:[^[\]]|\[[^\]]*\])*)\](?:\([^)]*\)|\[[^\]]*\])/gu;
const POINTER_RE = /\]\((?![a-z][a-z0-9+.-]*:|#)[^)\s]*\.md(?:#[^)\s]*)?\)/iu;
/**
 * The date that opens an entry, with a time or a label, such as in
 * "2026-11-14 09:30 CET:" and "2026-11-14, finding:". It never covers a link.
 */
const ENTRY_DATE_RE =
  /^\s*[*_`]*\d{4}-\d{2}-\d{2}[*_`]*(?:(?:,| \d)[^[]{0,30}?)?:[*_`]*\s+/u;
const SOURCE_NOTE_RE = /^(?:\d{4}-\d{2}-\d{2}[^[]{0,30}?[:,] )?sources?:/u;

export interface MarkdownText {
  readonly file: string;
  /** The Markdown with its code blocks blanked, so that line numbers hold. */
  readonly text: string;
}

export interface RepeatedSentencePair {
  readonly first: { readonly file: string; readonly line: number };
  readonly second: { readonly file: string; readonly line: number };
  /** The first sentence that the two files share, with its marks as in `first`. */
  readonly sentence: string;
  readonly count: number;
}

interface TextLine {
  readonly line: number;
  readonly text: string;
}

function blankLines(match: string): string {
  return match.replace(/[^\n]/gu, "");
}

/**
 * Paragraphs, list items and table cells. A heading names a thing rather than
 * states a fact, and a block quote belongs to its source.
 */
export function textBlocks(
  markdown: string,
): ReadonlyArray<ReadonlyArray<TextLine>> {
  const lines = markdown
    .replace(FRONTMATTER_RE, blankLines)
    .replace(HTML_COMMENT_RE, blankLines)
    .split(/\r?\n/u);
  const blocks: Array<Array<TextLine>> = [];
  // The block that the next plain line continues.
  let open: Array<TextLine> | "quote" | undefined;

  for (const [index, raw] of lines.entries()) {
    const line = index + 1;
    const text = raw.trim();
    if (text.length === 0 || HEADING_RE.test(raw)) {
      open = undefined;
    } else if (text.startsWith(">")) {
      open = "quote";
    } else if (text.startsWith("|")) {
      open = undefined;
      for (const cell of text.split(/(?<!\\)\|/u)) {
        blocks.push([{ line, text: cell.trim() }]);
      }
    } else if (LIST_ITEM_RE.test(raw)) {
      open = [{ line, text: raw.replace(LIST_ITEM_RE, "").trim() }];
      blocks.push(open);
    } else if (open === undefined) {
      open = [{ line, text }];
      blocks.push(open);
    } else if (open !== "quote") {
      open.push({ line, text });
    }
  }
  return blocks;
}

/** The words that a reader sees, so that marks and link targets make no difference. */
function visibleWords(sentence: string): string {
  return sentence
    .replace(LINK_RE, "$1")
    .replace(/[*_`]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/[.!?:;]+$/u, "");
}

/** Long sentences by their compared form, each with its first place in the text. */
function longSentences(
  markdown: string,
): ReadonlyMap<string, { readonly line: number; readonly sentence: string }> {
  const found = new Map<string, { line: number; sentence: string }>();
  for (const block of textBlocks(markdown)) {
    let start = 0;
    const joined = block.map((part) => part.text).join(" ");
    const ends = [...joined.matchAll(SENTENCE_BREAK_RE)].map((m) => m.index);
    for (const end of [...ends, joined.length]) {
      const entry = joined.slice(start, end);
      const raw = entry.replace(ENTRY_DATE_RE, "").trim();
      const at = end - raw.length;
      start = end;
      const key = visibleWords(raw).toLowerCase();
      const words = key.split(" ").filter((word) => /[\p{L}\p{N}]/u.test(word));
      if (words.length < MIN_REPEATED_SENTENCE_WORDS || found.has(key)) {
        continue;
      }
      // A link to the fact's home, or the source of a dated entry, may repeat.
      if (POINTER_RE.test(raw)) continue;
      if (SOURCE_NOTE_RE.test(visibleWords(entry).toLowerCase())) continue;

      let line = block[0]?.line ?? 1;
      let offset = 0;
      for (const part of block) {
        if (offset > at) break;
        line = part.line;
        offset += part.text.length + 1;
      }
      found.set(key, { line, sentence: raw.replace(/[.!?:;]+$/u, "") });
    }
  }
  return found;
}

/**
 * Pairs the first file that holds a sentence with each other file that holds
 * it. Two files make one pair, however many sentences they share.
 */
export function findRepeatedSentences(
  texts: ReadonlyArray<MarkdownText>,
): ReadonlyArray<RepeatedSentencePair> {
  const homes = new Map<
    string,
    { readonly file: string; readonly line: number; readonly sentence: string }
  >();
  const pairs = new Map<string, RepeatedSentencePair>();
  for (const { file, text } of texts) {
    for (const [key, { line, sentence }] of longSentences(text)) {
      const home = homes.get(key);
      if (home === undefined) {
        homes.set(key, { file, line, sentence });
        continue;
      }
      const pairKey = `${home.file}\0${file}`;
      const known = pairs.get(pairKey);
      pairs.set(
        pairKey,
        known === undefined
          ? {
              first: { file: home.file, line: home.line },
              second: { file, line },
              sentence: home.sentence,
              count: 1,
            }
          : { ...known, count: known.count + 1 },
      );
    }
  }
  return [...pairs.values()];
}
