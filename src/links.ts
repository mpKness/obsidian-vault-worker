// Obsidian [[wikilink]] resolution and rewriting, used when a note moves.

const MD_EXT = /\.(md|markdown)$/i;

export const stripExt = (p: string) => p.replace(MD_EXT, "");
const baseName = (p: string) => stripExt(p).split("/").pop()!;
const folderOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");

/** Characters that break a [[wikilink]] when they appear in a file name. */
export const LINK_UNSAFE = /[[\]|#^]/;

/** Resolve "../x" and "./x" against a folder. Returns null if it climbs above the vault. */
function joinRelative(folder: string, linkpath: string): string | null {
  const parts = folder ? folder.split("/") : [];
  for (const seg of linkpath.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(seg);
  }
  return parts.join("/");
}

/**
 * Resolves link paths to notes roughly the way Obsidian does: a path relative
 * to the linking note's folder, then a full vault path, then any note whose
 * path ends with the link path (so a bare name matches by file name). Ties
 * prefer the linking note's folder, then the shortest path. Matching ignores
 * case, as Obsidian does.
 */
export class LinkResolver {
  private byPath = new Map<string, string>();
  private byBase = new Map<string, string[]>();

  constructor(notes: string[]) {
    for (const n of notes) {
      this.byPath.set(stripExt(n).toLowerCase(), n);
      const b = baseName(n).toLowerCase();
      this.byBase.set(b, [...(this.byBase.get(b) ?? []), n]);
    }
  }

  /** How many notes have this file name (without extension). */
  countBase(name: string): number {
    return this.byBase.get(name.toLowerCase())?.length ?? 0;
  }

  resolve(linkpath: string, source: string): string | null {
    let lp = linkpath.trim().replace(/\\/g, "/");
    if (!lp) return null;
    const relative = lp.startsWith("./") || lp.startsWith("../");
    lp = lp.replace(/^\/+/, "");
    const key = stripExt(lp).toLowerCase();

    const fromFolder = joinRelative(folderOf(source), stripExt(lp));
    if (fromFolder !== null && this.byPath.has(fromFolder.toLowerCase())) return this.byPath.get(fromFolder.toLowerCase())!;
    if (relative) return null;
    if (this.byPath.has(key)) return this.byPath.get(key)!;

    const base = key.split("/").pop()!;
    const matches = (this.byBase.get(base) ?? []).filter((n) => {
      const k = stripExt(n).toLowerCase();
      return k === key || k.endsWith("/" + key);
    });
    if (!matches.length) return null;
    const srcFolder = folderOf(source);
    matches.sort(
      (a, b) =>
        Number(folderOf(b) === srcFolder) - Number(folderOf(a) === srcFolder) || a.length - b.length || a.localeCompare(b),
    );
    return matches[0];
  }
}

// An inline code span (left alone) or a wikilink/embed.
const TOKEN = /(`+)[^`]*?\1|(!?)\[\[([^[\]\n]+?)\]\]/g;
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;

/**
 * Rewrite every wikilink in `content` (written in note `source`) that points at
 * `from` so it points at `to`. A bare-name link stays a bare name when the new
 * name is unique in the vault (`resolverAfter` is the vault after the move);
 * otherwise the full vault path is used. Headings (#…), block refs (#^…),
 * aliases (|…) and a ".md" suffix are kept. Links inside code are untouched.
 */
export function rewriteLinks(
  content: string,
  source: string,
  from: string,
  to: string,
  resolverBefore: LinkResolver,
  resolverAfter: LinkResolver,
): { content: string; count: number } {
  let count = 0;
  let fence: string | null = null;
  const newBaseUnique = resolverAfter.countBase(baseName(to)) === 1;

  const lines = content.split("\n").map((line) => {
    const f = line.match(FENCE);
    if (fence) {
      if (f && f[1][0] === fence[0] && f[1].length >= fence.length && line.trim() === f[1]) fence = null;
      return line;
    }
    if (f) {
      fence = f[1];
      return line;
    }
    if (!line.includes("[[")) return line;
    return line.replace(TOKEN, (whole, tick, bang, inner: string) => {
      if (tick) return whole;
      // In a table the alias pipe is written "\|"; keep whichever form was used.
      const pipe = inner.search(/\\?\|/);
      const target = pipe >= 0 ? inner.slice(0, pipe) : inner;
      const rest = pipe >= 0 ? inner.slice(pipe) : "";
      const hash = target.indexOf("#");
      const linkpath = hash >= 0 ? target.slice(0, hash) : target;
      const sub = hash >= 0 ? target.slice(hash) : "";
      if (!linkpath.trim() || resolverBefore.resolve(linkpath, source) !== from) return whole;

      const trimmed = linkpath.trim();
      const bare = !trimmed.includes("/");
      let next = bare && newBaseUnique ? baseName(to) : stripExt(to);
      if (MD_EXT.test(trimmed)) next += trimmed.match(MD_EXT)![0];
      if (next === trimmed) return whole;
      count++;
      return `${bang}[[${next}${sub}${rest}]]`;
    });
  });
  return { content: lines.join("\n"), count };
}

export interface FoundLink {
  /** 1-based line in the file. */
  line: number;
  /** The link as written, e.g. "[[Nina#Stats|her]]" or "[her](Nina.md)". */
  raw: string;
  /** Target path or name, without #heading or alias. */
  linkpath: string;
  /** "#Heading" or "#^block", or "". */
  sub: string;
  embed: boolean;
  kind: "wikilink" | "markdown";
}

// An inline code span (skipped), a wikilink/embed, or a markdown link/embed.
const ANY_LINK = /(`+)[^`]*?\1|(!?)\[\[([^[\]\n]+?)\]\]|(!?)\[[^\]\n]*\]\(\s*(<[^>\n]*>|[^)\s]+)(?:\s+(?:"[^"\n]*"|'[^'\n]*'))?\s*\)/g;

/**
 * Every [[wikilink]], ![[embed]] and markdown link to a local file in
 * `content`, skipping code. Links in frontmatter (Obsidian properties like
 * `related: "[[Nina]]"`) are included. URLs (anything with a scheme) are not.
 */
export function extractLinks(content: string): FoundLink[] {
  const out: FoundLink[] = [];
  let fence: string | null = null;
  content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .forEach((text, i) => {
      const f = text.match(FENCE);
      if (fence) {
        if (f && f[1][0] === fence[0] && f[1].length >= fence.length && text.trim() === f[1]) fence = null;
        return;
      }
      if (f) {
        fence = f[1];
        return;
      }
      if (!text.includes("[")) return;
      for (const m of text.matchAll(ANY_LINK)) {
        if (m[1]) continue;
        if (m[3] !== undefined) {
          const pipe = m[3].search(/\\?\|/);
          const target = pipe >= 0 ? m[3].slice(0, pipe) : m[3];
          const hash = target.indexOf("#");
          const linkpath = (hash >= 0 ? target.slice(0, hash) : target).trim();
          out.push({ line: i + 1, raw: m[0], linkpath, sub: hash >= 0 ? target.slice(hash).trim() : "", embed: m[2] === "!", kind: "wikilink" });
        } else {
          let url = m[5].replace(/^<|>$/g, "");
          if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) continue;
          const hash = url.indexOf("#");
          const sub = hash >= 0 ? url.slice(hash) : "";
          url = hash >= 0 ? url.slice(0, hash) : url;
          try {
            url = decodeURIComponent(url);
          } catch {}
          out.push({ line: i + 1, raw: m[0], linkpath: url.trim(), sub, embed: m[4] === "!", kind: "markdown" });
        }
      }
    });
  return out;
}
