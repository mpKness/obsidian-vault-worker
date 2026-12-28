// Pulls the facts worth showing on an overview card out of a note: its
// frontmatter, the "**Key:** value" lines in the callout at the top, and the
// Savage Worlds stat table.

import { frontmatterObject, parse } from "../markdown";
import { stripExt } from "../links";

export interface Card {
  path: string;
  name: string;
  /** Lowercased key → value, from frontmatter, then the opening callout. Blanks and template prompts are left out. */
  facts: Map<string, string>;
  /** Attribute dice in sheet order, e.g. ["Agility", "d6"]. */
  attributes: [string, string][];
  derived: [string, string][];
  /** The note has no text at all. */
  empty: boolean;
}

const ATTRIBUTES = ["Agility", "Smarts", "Spirit", "Strength", "Vigor"];
const DERIVED = ["Pace", "Parry", "Toughness"];

/** Drop blanks and leftover template text such as "(Campus / Town / Other)" or "*(one sentence)*". */
function filled(v: unknown): string | null {
  if (v === null || v === undefined || typeof v === "object") return null;
  const s = String(v).trim();
  if (!s || /^[—–-]$/.test(s) || /^\*?\(.*\)\*?$/.test(s) || /\{\{|\?$/.test(s)) return null;
  return s;
}

export const noteName = (path: string) => stripExt(path).split("/").pop()!;

export function readCard(note: { path: string; content: string }): Card {
  const { frontmatter, body } = parse(note.content);
  const facts = new Map<string, string>();
  const add = (key: string, value: unknown) => {
    const v = filled(value);
    const k = key.trim().toLowerCase();
    if (v && !facts.has(k)) facts.set(k, v);
  };

  for (const [k, v] of Object.entries(frontmatterObject(frontmatter))) add(k.replace(/[_-]/g, " "), v);

  const firstSection = body.findIndex((l) => /^##\s/.test(l));
  for (const line of firstSection < 0 ? body : body.slice(0, firstSection)) {
    if (!line.startsWith(">")) continue;
    for (const m of line.matchAll(/\*\*([^*:]+):\*\*\s*(.*?)(?=\s*\|\s*\*\*|$)/g)) add(m[1], m[2]);
  }

  // Stat tables put two pairs on a row: | Agility | d6 | | Pace | 6 |
  const stats = new Map<string, string>();
  for (const line of body) {
    if (!line.trimStart().startsWith("|")) continue;
    const cells = line.split("|").map((c) => c.trim());
    cells.forEach((c, i) => {
      const value = cells[i + 1];
      const isStat = ATTRIBUTES.includes(c) ? /^d\d/.test(value ?? "") : DERIVED.includes(c) && /^\d/.test(value ?? "");
      if (isStat && !stats.has(c)) stats.set(c, value);
    });
  }
  const pick = (names: string[]) => names.filter((n) => stats.has(n)).map((n): [string, string] => [n, stats.get(n)!]);

  return {
    path: note.path,
    name: noteName(note.path),
    facts,
    attributes: pick(ATTRIBUTES),
    derived: pick(DERIVED),
    empty: body.every((l) => !l.trim()),
  };
}
