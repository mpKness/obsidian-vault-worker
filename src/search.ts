// Full-text search and note analysis (tags, aliases, headings) shared by
// search_notes and get_backlinks. Pure functions: no R2 here.

import { fenceMask, frontmatterObject, headings, parse } from "./markdown";
import { stripExt } from "./links";

/** A note split into lines with what each line belongs to. Line numbers are 1-based file lines. */
export interface NoteText {
  lines: string[];
  /** Number of leading lines that are frontmatter (fences included). */
  frontmatterLines: number;
  frontmatter: Record<string, unknown>;
  /** Per line: inside a code fence. */
  fenced: boolean[];
  /** Per line: text of the nearest heading at or above it (null before the first heading or in frontmatter). */
  heading: (string | null)[];
  /** Per line: the line is itself a heading. */
  isHeading: boolean[];
}

export function analyze(content: string): NoteText {
  const doc = parse(content);
  const offset = doc.frontmatter === null ? 0 : doc.frontmatter.split("\n").length + 2 - (doc.frontmatter === "" ? 1 : 0);
  const lines = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const fenced = new Array<boolean>(lines.length).fill(false);
  fenceMask(doc.body).forEach((f, i) => (fenced[i + offset] = f));
  const heading = new Array<string | null>(lines.length).fill(null);
  const isHeading = new Array<boolean>(lines.length).fill(false);
  const hs = headings(doc.body);
  let h = 0;
  let current: string | null = null;
  for (let i = offset; i < lines.length; i++) {
    while (h < hs.length && hs[h].index + offset === i) {
      current = hs[h].text;
      isHeading[i] = true;
      h++;
    }
    heading[i] = current;
  }
  return { lines, frontmatterLines: offset, frontmatter: frontmatterObject(doc.frontmatter), fenced, heading, isHeading };
}

/** Frontmatter list values: YAML lists, or a comma/space separated string. */
function listValue(v: unknown, splitSpaces: boolean): string[] {
  if (Array.isArray(v)) return v.filter((x) => x !== null && x !== undefined).map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === "string") return v.split(splitSpaces ? /[,\s]+/ : /,/).map((s) => s.trim()).filter(Boolean);
  return [];
}

export function aliasesOf(n: NoteText): string[] {
  const fm = n.frontmatter;
  return [...new Set([...listValue(fm.aliases, false), ...listValue(fm.alias, false)])];
}

// Obsidian tags: letters, digits, _, -, /; at least one character that isn't a digit.
const INLINE_TAG = /(^|[\s(,;])#([\p{L}\p{N}_\-/]+)/gu;
const CODE_SPAN = /(`+)[^`]*?\1/g;

/** Frontmatter tags plus inline #tags outside code, lowercased, without '#'. */
export function tagsOf(n: NoteText): string[] {
  const fm = n.frontmatter;
  const tags = new Set<string>();
  for (const t of [...listValue(fm.tags, true), ...listValue(fm.tag, true)]) tags.add(t.replace(/^#/, "").toLowerCase());
  for (let i = n.frontmatterLines; i < n.lines.length; i++) {
    if (n.fenced[i]) continue;
    const line = n.lines[i].replace(CODE_SPAN, " ");
    for (const m of line.matchAll(INLINE_TAG)) {
      const t = m[2].replace(/\/+$/, "");
      if (t && /[^\d/]/.test(t)) tags.add(t.toLowerCase());
    }
  }
  return [...tags].filter(Boolean).sort();
}

/** Tag "npc" matches "npc" and nested "npc/villain". */
export function hasTag(tags: string[], want: string): boolean {
  const w = want.trim().replace(/^#/, "").replace(/\/+$/, "").toLowerCase();
  return tags.some((t) => t === w || t.startsWith(w + "/"));
}

// ---------------------------------------------------------------------------
// Queries

export interface Query {
  /** Every one of these must appear (in the content or the path). Lowercased. */
  terms: string[];
  /** None of these may appear. Lowercased. */
  exclude: string[];
}

/** Words and "quoted phrases"; a leading - excludes. Case-insensitive. */
export function parseQuery(q: string): Query {
  const terms: string[] = [];
  const exclude: string[] = [];
  for (const m of (q ?? "").matchAll(/(-?)"([^"]*)"?|(\S+)/g)) {
    let neg = false;
    let t: string;
    if (m[3] !== undefined) {
      t = m[3];
      if (t.length > 1 && t.startsWith("-")) {
        neg = true;
        t = t.slice(1);
      }
    } else {
      neg = m[1] === "-";
      t = m[2];
    }
    t = t.trim().toLowerCase();
    if (!t) continue;
    const list = neg ? exclude : terms;
    if (!list.includes(t)) list.push(t);
  }
  return { terms, exclude };
}

export interface Snippet {
  line: number;
  heading: string | null;
  text: string;
}

export interface Match {
  score: number;
  matched_in: string[];
  snippets: Snippet[];
}

const SNIPPET_CHARS = 220;
const MAX_SNIPPETS = 3;

function countOf(hay: string, needle: string): number {
  let n = 0;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + needle.length)) n++;
  return n;
}

function clip(line: string, at: number, len: number): string {
  const t = line.replace(/\s+/g, " ");
  if (t.length <= SNIPPET_CHARS) return t.trim();
  const start = Math.max(0, Math.min(at - 80, t.length - SNIPPET_CHARS));
  const end = Math.max(start + SNIPPET_CHARS, at + len);
  return (start > 0 ? "…" : "") + t.slice(start, end).trim() + (end < t.length ? "…" : "");
}

/**
 * Score a note against a query, or return null if it doesn't match. Every
 * term must appear in the content or the path; no excluded term may. Matches
 * in the file name count most, then aliases and headings, then how often a
 * term appears in the text.
 */
export function matchNote(path: string, content: string, n: NoteText, q: Query): Match | null {
  const hay = content.toLowerCase();
  const pathLower = stripExt(path).toLowerCase();
  const name = pathLower.split("/").pop()!;
  if (q.exclude.some((t) => hay.includes(t) || pathLower.includes(t))) return null;

  const aliases = aliasesOf(n).map((a) => a.toLowerCase());
  const headingTexts = n.lines.filter((_, i) => n.isHeading[i]).map((l) => l.toLowerCase());
  const where = new Set<string>();
  let score = 0;
  for (const t of q.terms) {
    const inPath = pathLower.includes(t);
    const count = countOf(hay, t);
    if (!inPath && count === 0) return null;
    if (name === t) score += 30;
    else if (name.includes(t)) score += 15;
    else if (inPath) score += 5;
    if (name.includes(t)) where.add("name");
    else if (inPath) where.add("path");
    if (aliases.some((a) => a.includes(t))) {
      score += 10;
      where.add("alias");
    }
    if (headingTexts.some((h) => h.includes(t))) {
      score += 4;
      where.add("heading");
    }
    if (count) where.add("content");
    score += Math.min(count, 10);
  }
  if (q.terms.length > 1 && hay.includes(q.terms.join(" "))) score += 10;

  // Snippets: the lines that hold the most distinct terms, shown in file order.
  const ranked: { i: number; hits: number; at: number; len: number }[] = [];
  n.lines.forEach((line, i) => {
    const lower = line.toLowerCase();
    let hits = 0;
    let at = -1;
    let len = 0;
    for (const t of q.terms) {
      const k = lower.indexOf(t);
      if (k >= 0) {
        hits++;
        if (at < 0 || k < at) [at, len] = [k, t.length];
      }
    }
    if (hits) ranked.push({ i, hits, at, len });
  });
  ranked.sort((a, b) => b.hits - a.hits || a.i - b.i);
  const snippets = ranked
    .slice(0, MAX_SNIPPETS)
    .sort((a, b) => a.i - b.i)
    .map((r) => ({
      line: r.i + 1,
      heading: r.i < n.frontmatterLines ? "(frontmatter)" : n.heading[r.i],
      text: clip(n.lines[r.i], r.at, r.len),
    }));
  if (snippets.some((s) => s.heading === "(frontmatter)")) where.add("frontmatter");

  return { score, matched_in: [...where], snippets };
}

// ---------------------------------------------------------------------------
// Unlinked mentions

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const LINKISH = /(`+)[^`]*?\1|!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)/g;

/**
 * Lines that mention any of `names` as plain text (whole words, any case),
 * outside frontmatter, code and links.
 */
export function plainMentions(n: NoteText, names: string[]): { line: number; heading: string | null; text: string }[] {
  const usable = [...new Set(names.map((s) => s.trim()).filter((s) => s.length >= 3))].sort((a, b) => b.length - a.length);
  if (!usable.length) return [];
  const re = new RegExp(`(?<![\\p{L}\\p{N}_])(?:${usable.map(escapeRe).join("|")})(?![\\p{L}\\p{N}_])`, "iu");
  const out: { line: number; heading: string | null; text: string }[] = [];
  for (let i = n.frontmatterLines; i < n.lines.length; i++) {
    if (n.fenced[i]) continue;
    const masked = n.lines[i].replace(LINKISH, (m) => " ".repeat(m.length));
    const m = masked.match(re);
    if (m && m.index !== undefined) out.push({ line: i + 1, heading: n.heading[i], text: clip(n.lines[i], m.index, m[0].length) });
  }
  return out;
}
