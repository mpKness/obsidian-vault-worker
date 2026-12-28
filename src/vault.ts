// R2-backed vault operations.

import {
  addTasks,
  applyEdit,
  frontmatterObject,
  headings,
  type EditMode,
  type JsonValue,
  MarkdownError,
  outline,
  parse,
  parseFrontmatter,
  sectionText,
  serialize,
  setFrontmatterKey,
  setTask,
  strayFrontmatter,
  summarizeEdit,
} from "./markdown";
import { extractLinks, LINK_UNSAFE, LinkResolver, rewriteLinks, stripExt } from "./links";
import { aliasesOf, analyze, hasTag, matchNote, type NoteText, parseQuery, plainMentions, tagsOf } from "./search";

export interface VaultConfig {
  bucket: R2Bucket;
  history?: R2Bucket;
  /** Key prefix inside the bucket where the vault lives ("" = bucket root). */
  prefix: string;
  readAllow: string[];
  writeAllow: string[];
  stagingPrefix: string;
  maxFileBytes: number;
  /** Folder holding the campaign (Dashboard, TODO, Session Notes, …). */
  campaignRoot: string;
  templatesDir: string;
}

/** How many of the newest session notes get_campaign_state lists in brief mode. */
const BRIEF_RECENT_SESSIONS = 5;

export class VaultError extends Error {}

/** A write was refused because the note changed since the caller read it. */
export class ConflictError extends VaultError {
  constructor(
    message: string,
    public current: { path: string; etag: string | null; content: string | null },
  ) {
    super(message);
  }
}

const MD_EXT = /\.(md|markdown)$/i;
// Free-plan Workers can make 1,000 calls to Cloudflare services per request.
const MAX_SEARCH_READS = 900;
const SEARCH_CONCURRENCY = 25;
const CONTENT_TYPE = { contentType: "text/markdown; charset=utf-8" };
// Link updates after a move read every note and write the ones that change
// (two calls each: the note and its history copy), so keep both under the
// 1,000-call budget with room for the move itself.
const MAX_LINK_SCAN_READS = 750;
const MAX_LINK_REWRITES = 60;

export interface MoveOptions {
  /** Etag of the note being moved. */
  ifMatch?: string;
  /** Replace a note already at the destination (its content is saved to history first). */
  overwrite?: boolean;
  /** Etag of the note at the destination, when overwriting. */
  targetIfMatch?: string;
  /** Rewrite [[wikilinks]] that point at the old path. */
  updateLinks?: boolean;
}

/** Normalize a vault-relative path and reject anything that could escape the vault. */
export function cleanPath(raw: string): string {
  const p = (raw ?? "").trim().replace(/\\/g, "/");
  if (p.includes("\0")) throw new VaultError("invalid path");
  if (/^[A-Za-z]:\//.test(p)) throw new VaultError("absolute paths aren't allowed; use a vault-relative path");
  const parts = p.replace(/^\/+/, "").split("/").filter((s) => s !== "");
  if (parts.some((s) => s === "." || s === "..")) throw new VaultError("path may not contain . or .. segments");
  return parts.join("/");
}

function folderOf(p: string): string {
  return cleanPath(p).replace(/\/+$/, "");
}

function under(rel: string, prefixes: string[]): boolean {
  if (prefixes.length === 0) return true;
  if (prefixes.includes("*")) return true;
  return prefixes.some((p) => rel === p || rel.startsWith(p + "/"));
}

function requireMarkdown(rel: string) {
  if (!MD_EXT.test(rel)) throw new VaultError("only markdown (.md) files are allowed");
}

/** Accept etags with or without the surrounding quotes R2's httpEtag uses. */
function normEtag(e: string | undefined): string | undefined {
  if (e === undefined) return undefined;
  const t = e.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1");
  return t || undefined;
}

export function parseList(v: string | undefined): string[] {
  return (v ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s === "*" ? s : folderOf(s)));
}

/** "Session 12 - Title.md" → { number: 12, title: "Title" } */
export function parseSessionFilename(rel: string): { number: number; title: string } | null {
  const name = rel.split("/").pop()!.replace(MD_EXT, "");
  const m = name.match(/^Session\s+(\d+)(?:\s*-\s*(.*))?$/i);
  return m ? { number: Number(m[1]), title: (m[2] ?? "").trim() } : null;
}

function sanitizeTitleForFilename(title: string): string {
  // Characters Obsidian or common filesystems don't allow in file names.
  return title.replace(/[\\/:*?"<>|#^[\]]/g, "").replace(/\s+/g, " ").trim();
}

export class Vault {
  constructor(private cfg: VaultConfig) {}

  private key(rel: string): string {
    return this.cfg.prefix + rel;
  }

  private rel(key: string): string {
    return key.slice(this.cfg.prefix.length);
  }

  private checkRead(rel: string) {
    if (!under(rel, this.cfg.readAllow)) throw new VaultError("path not allowed");
  }

  private checkWrite(rel: string) {
    if (this.cfg.writeAllow.length === 0) throw new VaultError("direct writes are not enabled; use draft_note");
    if (!under(rel, this.cfg.writeAllow)) {
      throw new VaultError(`direct writes are only allowed under: ${this.cfg.writeAllow.join(", ")}. Use draft_note instead.`);
    }
  }

  private checkSize(content: string) {
    if (new TextEncoder().encode(content).length > this.cfg.maxFileBytes) throw new VaultError("content too large");
  }

  // -------------------------------------------------------------------------
  // Reads

  async list(folder = ""): Promise<string[]> {
    const f = folderOf(folder);
    if (f) this.checkRead(f);
    const listPrefix = this.key(f ? f + "/" : "");
    const notes: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.cfg.bucket.list({ prefix: listPrefix, cursor, limit: 1000 });
      for (const obj of page.objects) {
        const rel = this.rel(obj.key);
        if (MD_EXT.test(rel) && under(rel, this.cfg.readAllow)) notes.push(rel);
      }
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    return notes.sort();
  }

  async get(path: string): Promise<{ path: string; etag: string; content: string }> {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkRead(rel);
    const obj = await this.cfg.bucket.get(this.key(rel));
    if (!obj) throw new VaultError(`not found: ${rel}`);
    if (obj.size > this.cfg.maxFileBytes) throw new VaultError("file too large");
    return { path: rel, etag: obj.etag, content: await obj.text() };
  }

  /** Read many notes, for pages that summarize whole folders. Skips notes that vanished or are too large. */
  async readMany(paths: string[]): Promise<{ path: string; content: string }[]> {
    const allowed = paths.filter((p) => MD_EXT.test(p) && under(p, this.cfg.readAllow));
    return (await this.scan(allowed, (path, content) => ({ path, content }))).results;
  }

  private async tryGet(rel: string) {
    try {
      return await this.get(rel);
    } catch (e) {
      if (e instanceof VaultError && e.message.startsWith("not found")) return null;
      throw e;
    }
  }

  async batchGet(paths: string[]) {
    if (!Array.isArray(paths) || paths.length === 0) throw new VaultError("missing paths");
    if (paths.length > 50) throw new VaultError("too many paths (max 50)");
    return Promise.all(
      paths.map(async (p) => {
        try {
          return await this.get(p);
        } catch (e) {
          return { path: p, error: e instanceof Error ? e.message : String(e) };
        }
      }),
    );
  }

  /** One section of a note (heading line included). */
  async getSection(path: string, section: string) {
    const n = await this.get(path);
    try {
      const { heading, text } = sectionText(parse(n.content).body, section);
      return { path: n.path, etag: n.etag, section: heading.text, level: heading.level, content: text };
    } catch (e) {
      if (e instanceof MarkdownError) throw new VaultError(`${n.path}: ${e.message}`);
      throw e;
    }
  }

  /** A note's frontmatter and headings, without its body. */
  async outline(path: string) {
    const n = await this.get(path);
    const doc = parse(n.content);
    let frontmatter: Record<string, unknown> = {};
    try {
      frontmatter = frontmatterObject(doc.frontmatter);
    } catch {
      frontmatter = {};
    }
    return {
      path: n.path,
      etag: n.etag,
      bytes: new TextEncoder().encode(n.content).length,
      lines: n.content === "" ? 0 : n.content.replace(/\r?\n$/, "").split(/\r?\n/).length,
      frontmatter,
      headings: outline(doc),
    };
  }

  /** Read `paths` (up to MAX_SEARCH_READS) a batch at a time, calling `fn` on each note's text. */
  private async scan<T>(paths: string[], fn: (rel: string, text: string) => T | null): Promise<{ results: T[]; scanned: number }> {
    const candidates = paths.slice(0, MAX_SEARCH_READS);
    const results: T[] = [];
    for (let i = 0; i < candidates.length; i += SEARCH_CONCURRENCY) {
      const batch = candidates.slice(i, i + SEARCH_CONCURRENCY);
      const found = await Promise.all(
        batch.map(async (rel) => {
          const obj = await this.cfg.bucket.get(this.key(rel));
          if (!obj || obj.size > this.cfg.maxFileBytes) return null;
          return fn(rel, await obj.text());
        }),
      );
      for (const r of found) if (r !== null) results.push(r);
    }
    return { results, scanned: candidates.length };
  }

  private scanWarning(total: number, scanned: number) {
    return total > scanned ? { warning: `vault has ${total} notes; only the first ${scanned} were read. Narrow with folder.` } : {};
  }

  /**
   * Ranked full-text search. `q` takes words (all must appear, in any order),
   * "quoted phrases" and -excluded words. `tag` keeps only notes with that tag
   * (frontmatter or inline, nested tags included); `q` may be empty when a tag
   * is given.
   */
  async search(q: string, limit = 50, folder = "", tag?: string) {
    const query = parseQuery(q ?? "");
    const wantTag = tag?.trim().replace(/^#/, "") || undefined;
    if (!query.terms.length && !wantTag) {
      throw new VaultError(query.exclude.length ? "q needs at least one word to look for, not only -excluded ones (or pass tag)" : "missing q");
    }
    limit = Math.min(Math.max(1, Math.floor(limit) || 50), 200);

    const all = await this.list(folder);
    const { results, scanned } = await this.scan(all, (rel, text) => {
      // Cheap pre-check before parsing the note.
      const lower = text.toLowerCase();
      const relLower = rel.toLowerCase();
      if (query.terms.some((t) => !lower.includes(t) && !relLower.includes(t))) return null;
      if (wantTag && !lower.includes(wantTag.toLowerCase())) return null;
      const n = analyze(text);
      const tags = tagsOf(n);
      if (wantTag && !hasTag(tags, wantTag)) return null;
      const m = matchNote(rel, text, n, query);
      if (!m) return null;
      return { path: rel, ...m, ...(tags.length ? { tags } : {}) };
    });
    results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

    return {
      q: q ?? "",
      ...(wantTag ? { tag: wantTag } : {}),
      total_matches: results.length,
      count: Math.min(results.length, limit),
      hits: results.slice(0, limit),
      ...this.scanWarning(all.length, scanned),
    };
  }

  /**
   * Notes that link to `path` ([[wikilinks]], ![[embeds]] and markdown links,
   * resolved the way Obsidian does), with the line and heading of each link.
   * Works for a note that doesn't exist yet too (links waiting for it).
   * With `unlinked`, also lists notes that mention its name or an alias as
   * plain text without linking.
   */
  async backlinks(path: string, opts: { unlinked?: boolean; folder?: string } = {}) {
    const target = cleanPath(path);
    requireMarkdown(target);
    this.checkRead(target);
    const [notes, note] = await Promise.all([this.list(""), this.tryGet(target)]);
    const resolver = new LinkResolver(note || notes.includes(target) ? notes : [...notes, target]);
    const name = stripExt(target).split("/").pop()!;
    const aliases = note ? aliasesOf(analyze(note.content)) : [];
    const names = [name, ...aliases];
    const needles = names.map((s) => s.toLowerCase());
    const encoded = encodeURIComponent(name).toLowerCase();

    const folder = opts.folder ? folderOf(opts.folder) : "";
    const pool = notes.filter((n) => n !== target && (!folder || n === folder || n.startsWith(folder + "/")));
    const MAX_PER_NOTE = 10;
    const { results, scanned } = await this.scan(pool, (rel, text) => {
      const lower = text.toLowerCase();
      if (!lower.includes(name.toLowerCase()) && !lower.includes(encoded) && !(opts.unlinked && needles.some((s) => lower.includes(s)))) {
        return null;
      }
      let n: NoteText | null = null;
      const lazy = () => (n ??= analyze(text));
      const links = extractLinks(text)
        .filter((l) => l.linkpath && resolver.resolve(l.linkpath, rel) === target)
        .map((l) => {
          const a = lazy();
          return {
            line: l.line,
            heading: l.line <= a.frontmatterLines ? "(frontmatter)" : a.heading[l.line - 1],
            link: l.raw,
            ...(l.embed ? { embed: true } : {}),
            context: a.lines[l.line - 1].replace(/\s+/g, " ").trim().slice(0, 300),
          };
        });
      const mentions = opts.unlinked && !links.length ? plainMentions(lazy(), names) : [];
      if (!links.length && !mentions.length) return null;
      return { path: rel, links, mentions };
    });

    const linked = results.filter((r) => r.links.length).sort((a, b) => a.path.localeCompare(b.path));
    const backlinks = linked.map((r) => ({
      path: r.path,
      count: r.links.length,
      links: r.links.slice(0, MAX_PER_NOTE),
    }));
    const unlinked = results
      .filter((r) => r.mentions.length)
      .sort((a, b) => a.path.localeCompare(b.path))
      .map((r) => ({ path: r.path, count: r.mentions.length, mentions: r.mentions.slice(0, 5) }));

    return {
      path: target,
      exists: !!note,
      ...(aliases.length ? { aliases } : {}),
      notes_scanned: scanned,
      linking_notes: backlinks.length,
      total_links: linked.reduce((s, r) => s + r.links.length, 0),
      backlinks,
      ...(opts.unlinked ? { unlinked_mentions: unlinked } : {}),
      ...this.scanWarning(pool.length, scanned),
    };
  }

  // -------------------------------------------------------------------------
  // Writes

  /** Whole-note write into the vault. */
  async write(path: string, content: string, opts: { overwrite?: boolean; ifMatch?: string } = {}) {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkWrite(rel);
    return this.putWhole(rel, content, opts);
  }

  /** Whole-note write into the staging folder. */
  async draft(path: string, content: string, opts: { overwrite?: boolean; ifMatch?: string } = {}) {
    const rel = cleanPath(`${this.cfg.stagingPrefix}/${cleanPath(path)}`);
    requireMarkdown(rel);
    return this.putWhole(rel, content, opts);
  }

  private async putWhole(rel: string, content: string, opts: { overwrite?: boolean; ifMatch?: string }) {
    if (typeof content !== "string") throw new VaultError("missing content");
    this.checkSize(content);
    const ifMatch = normEtag(opts.ifMatch);
    if (ifMatch && !opts.overwrite) throw new VaultError("if_match only applies when replacing a note; pass overwrite: true with it");

    if (!opts.overwrite) {
      // Create-only, enforced by R2 so a note can't appear between check and write.
      const put = await this.cfg.bucket.put(this.key(rel), content, {
        httpMetadata: CONTENT_TYPE,
        onlyIf: { etagDoesNotMatch: "*" },
      });
      if (!put) {
        const cur = await this.tryGet(rel);
        throw new ConflictError(
          `${rel} already exists. Nothing was written. To replace it, read it with get_note, then call again with overwrite: true and if_match set to its etag.`,
          { path: rel, etag: cur?.etag ?? null, content: null },
        );
      }
      return { path: rel, created: true, etag: put.etag };
    }

    const existing = await this.tryGet(rel);
    if (ifMatch && (!existing || existing.etag !== ifMatch)) {
      throw new ConflictError(
        existing
          ? `${rel} changed since you read it (etag ${existing.etag}, you sent ${ifMatch}). Nothing was written. Merge your change into the current content below and retry with the new etag.`
          : `${rel} no longer exists. Nothing was written.`,
        { path: rel, etag: existing?.etag ?? null, content: existing?.content ?? null },
      );
    }
    return this.commit(rel, content, existing);
  }

  /**
   * Write `content` over `existing` (or create it if `existing` is null),
   * failing if the note changed in between. Saves the previous version to the
   * history bucket.
   */
  private async commit(rel: string, content: string, existing: { etag: string; content: string } | null) {
    const put = await this.cfg.bucket.put(this.key(rel), content, {
      httpMetadata: CONTENT_TYPE,
      onlyIf: existing ? { etagMatches: existing.etag } : { etagDoesNotMatch: "*" },
    });
    if (!put) {
      const cur = await this.tryGet(rel);
      throw new ConflictError(
        `${rel} changed while this write was in progress. Nothing was written. Merge into the current content below and retry with the new etag.`,
        { path: rel, etag: cur?.etag ?? null, content: cur?.content ?? null },
      );
    }
    const backedUp = existing ? await this.saveVersion(rel, existing.content) : undefined;
    return { path: rel, created: !existing, etag: put.etag, ...(backedUp ? { previous_version_saved_as: backedUp } : {}) };
  }

  /** Read a note for an in-place edit, enforcing if_match. */
  private async readForEdit(path: string, ifMatch?: string) {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkWrite(rel);
    const cur = await this.tryGet(rel);
    if (!cur) throw new VaultError(`not found: ${rel}. Use create_note to make a new note.`);
    const want = normEtag(ifMatch);
    if (want && want !== cur.etag) {
      throw new ConflictError(
        `${rel} changed since you read it (etag ${cur.etag}, you sent ${want}). Nothing was written. Re-apply your edit to the current content below and retry with the new etag.`,
        cur,
      );
    }
    return cur;
  }

  /** Apply `edit` to a note's body and write the result (skipping the write when nothing changed). */
  private async editBody<T extends object>(
    path: string,
    ifMatch: string | undefined,
    edit: (body: string[]) => { body: string[]; extra: T },
  ) {
    const cur = await this.readForEdit(path, ifMatch);
    const doc = parse(cur.content);
    let result;
    try {
      result = edit(doc.body);
    } catch (e) {
      if (e instanceof MarkdownError) throw new VaultError(`${cur.path}: ${e.message}`);
      throw e;
    }
    const next = serialize({ ...doc, body: result.body });
    this.checkSize(next);
    if (next === cur.content) return { path: cur.path, etag: cur.etag, changed: false, ...result.extra };
    const written = await this.commit(cur.path, next, cur);
    return { ...written, changed: true, ...result.extra };
  }

  async update(path: string, mode: EditMode, content: string, target?: string, ifMatch?: string) {
    if (typeof content !== "string") throw new VaultError("missing content");
    let diff = "(no change)";
    const out = await this.editBody(path, ifMatch, (body) => {
      const r = applyEdit(body, mode, content, target);
      diff = summarizeEdit(r);
      return { body: r.body, extra: {} };
    });
    return { ...out, diff: out.changed ? diff : "(no change)" };
  }

  // -------------------------------------------------------------------------
  // TODO checkboxes

  private todoPath(path?: string) {
    return path?.trim() ? path : `${this.cfg.campaignRoot}/TODO.md`;
  }

  async setTodo(opts: { path?: string; item: string; done?: boolean; section?: string; ifMatch?: string }) {
    const done = opts.done ?? true;
    return this.editBody(this.todoPath(opts.path), opts.ifMatch, (body) => {
      const r = setTask(body, opts.item, done, opts.section);
      return {
        body: r.body,
        extra: { item: r.task.text, done: r.task.done, line: r.task.index + 1, ...(r.changed ? {} : { note: `already ${done ? "checked" : "unchecked"}` }) },
      };
    });
  }

  async addTodo(opts: { path?: string; items: string[]; section?: string; ifMatch?: string }) {
    if (!Array.isArray(opts.items)) throw new VaultError("missing items");
    let diff = "";
    const out = await this.editBody(this.todoPath(opts.path), opts.ifMatch, (body) => {
      const r = addTasks(body, opts.items, opts.section);
      diff = summarizeEdit(r);
      return { body: r.body, extra: {} };
    });
    return { ...out, diff };
  }

  // -------------------------------------------------------------------------
  // History

  /** Save `content` to history as the previous version of `rel`. Returns the history key, or undefined with no history bucket. */
  private async saveVersion(rel: string, content: string): Promise<string | undefined> {
    if (!this.cfg.history) return undefined;
    const key = `${rel}@${new Date().toISOString()}`;
    await this.cfg.history.put(key, content, { httpMetadata: CONTENT_TYPE });
    return key;
  }

  private historyBucket(): R2Bucket {
    if (!this.cfg.history) throw new VaultError("version history isn't enabled (no HISTORY bucket is bound to this Worker)");
    return this.cfg.history;
  }

  /** Saved versions of a note, newest first. */
  async listVersions(path: string, limit = 20) {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkRead(rel);
    const bucket = this.historyBucket();
    limit = Math.min(Math.max(1, Math.floor(limit) || 20), 100);
    const found: { version: string; size: number }[] = [];
    let cursor: string | undefined;
    do {
      const page = await bucket.list({ prefix: `${rel}@`, cursor, limit: 1000 });
      for (const o of page.objects) found.push({ version: o.key.slice(rel.length + 1), size: o.size });
      cursor = page.truncated ? page.cursor : undefined;
    } while (cursor);
    // Versions are ISO timestamps, so they sort as text.
    found.sort((a, b) => b.version.localeCompare(a.version));
    return {
      path: rel,
      total: found.length,
      versions: found.slice(0, limit).map((v) => ({ version: v.version, saved_at: v.version, bytes: v.size })),
    };
  }

  private async readVersion(rel: string, version: string) {
    const bucket = this.historyBucket();
    let v = (version ?? "").trim();
    if (v.startsWith(`${rel}@`)) v = v.slice(rel.length + 1);
    if (!v) throw new VaultError("missing version");
    if (v === "latest") {
      const listed = await this.listVersions(rel, 1);
      if (!listed.versions.length) throw new VaultError(`no saved versions of ${rel}`);
      v = listed.versions[0].version;
    }
    const obj = await bucket.get(`${rel}@${v}`);
    if (!obj) throw new VaultError(`no version ${v} of ${rel}. Use list_versions to see what's saved.`);
    return { version: v, content: await obj.text() };
  }

  async getVersion(path: string, version: string) {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkRead(rel);
    const v = await this.readVersion(rel, version);
    return { path: rel, version: v.version, content: v.content };
  }

  /** Put a saved version back as the current note. The note being replaced is saved to history first, so a restore can be undone. */
  async restoreVersion(path: string, version: string, ifMatch?: string) {
    const rel = cleanPath(path);
    requireMarkdown(rel);
    this.checkRead(rel);
    this.checkWrite(rel);
    const v = await this.readVersion(rel, version);
    this.checkSize(v.content);
    const existing = await this.tryGet(rel);
    const want = normEtag(ifMatch);
    if (want && (!existing || existing.etag !== want)) {
      throw new ConflictError(
        existing
          ? `${rel} changed since you read it (etag ${existing.etag}, you sent ${want}). Nothing was restored.`
          : `${rel} no longer exists, so if_match can't match. Call again without if_match to recreate it from this version.`,
        { path: rel, etag: existing?.etag ?? null, content: existing?.content ?? null },
      );
    }
    if (existing && existing.content === v.content) {
      return { path: rel, etag: existing.etag, changed: false, restored_from: v.version, note: "the note already matches that version" };
    }
    const written = await this.commit(rel, v.content, existing);
    return { ...written, changed: true, restored_from: v.version };
  }

  // -------------------------------------------------------------------------
  // Move, rename, delete, promote

  async move(from: string, to: string, opts: MoveOptions = {}) {
    const src = cleanPath(from);
    requireMarkdown(src);
    this.checkRead(src);
    this.checkWrite(src);
    const dst = cleanPath(to);
    requireMarkdown(dst);
    this.checkWrite(dst);
    return this.relocate(src, dst, { updateLinks: true, ...opts });
  }

  async rename(path: string, newName: string, opts: MoveOptions = {}) {
    const name = (newName ?? "").trim();
    if (!name) throw new VaultError("missing new_name");
    if (/[\\/]/.test(name)) throw new VaultError("new_name is a file name only, without folders. Use move_note to change folders.");
    const src = cleanPath(path);
    const folder = src.includes("/") ? src.slice(0, src.lastIndexOf("/") + 1) : "";
    return this.move(src, folder + (MD_EXT.test(name) ? name : `${name}.md`), opts);
  }

  /** Move a draft out of the staging folder into the vault. */
  async promoteDraft(path: string, to: string | undefined, opts: MoveOptions = {}) {
    const staging = this.cfg.stagingPrefix;
    const inStaging = (p: string) => p === staging || p.startsWith(staging + "/");
    const given = cleanPath(path);
    const src = inStaging(given) ? given : cleanPath(`${staging}/${given}`);
    requireMarkdown(src);
    this.checkRead(src);
    const dst = cleanPath(to?.trim() ? to : src.slice(staging.length + 1));
    if (!dst || inStaging(dst)) throw new VaultError(`the destination must be outside ${staging}/`);
    requireMarkdown(dst);
    this.checkWrite(dst);
    return this.relocate(src, dst, { updateLinks: false, ...opts });
  }

  /** Delete a note. Its content is saved to history first, so restore_version can bring it back. */
  async delete(path: string, ifMatch?: string) {
    const cur = await this.readForEdit(path, ifMatch);
    if (!this.cfg.history) throw new VaultError("deleting is disabled because version history isn't enabled (no HISTORY bucket), so a delete couldn't be undone");
    const savedAs = (await this.saveVersion(cur.path, cur.content))!;
    const head = await this.cfg.bucket.head(this.key(cur.path));
    if (!head) return { path: cur.path, deleted: false, note: "the note was already gone", saved_as: savedAs };
    if (head.etag !== cur.etag) {
      const now = await this.tryGet(cur.path);
      throw new ConflictError(`${cur.path} changed while it was being deleted. Nothing was deleted.`, {
        path: cur.path,
        etag: now?.etag ?? null,
        content: now?.content ?? null,
      });
    }
    await this.cfg.bucket.delete(this.key(cur.path));
    return { path: cur.path, deleted: true, saved_as: savedAs, undo: `restore_version with path '${cur.path}' and version 'latest'` };
  }

  private async relocate(src: string, dst: string, opts: MoveOptions) {
    if (src === dst) throw new VaultError("the note is already at that path");
    const fileName = dst.split("/").pop()!;
    if (LINK_UNSAFE.test(fileName)) throw new VaultError("file names can't contain [ ] | # or ^ (they break [[links]] in Obsidian)");

    const cur = await this.tryGet(src);
    if (!cur) throw new VaultError(`not found: ${src}`);
    const want = normEtag(opts.ifMatch);
    if (want && want !== cur.etag) {
      throw new ConflictError(
        `${src} changed since you read it (etag ${cur.etag}, you sent ${want}). Nothing was moved.`,
        { path: src, etag: cur.etag, content: cur.content },
      );
    }

    // The vault as it is before the move: every note for link updates,
    // otherwise just the destination folder (for the letter-case check).
    const dstFolder = dst.includes("/") ? dst.slice(0, dst.lastIndexOf("/")) : "";
    const notes = opts.updateLinks ? await this.list("") : await this.list(dstFolder);
    // Phones and laptops usually have case-insensitive file systems, where these would collide.
    const clash = notes.find((n) => n !== dst && n !== src && n.toLowerCase() === dst.toLowerCase());
    if (clash) throw new VaultError(`${clash} already exists and differs from ${dst} only in letter case. Nothing was moved.`);

    const existing = await this.tryGet(dst);
    const targetWant = normEtag(opts.targetIfMatch);
    if (existing) {
      if (!opts.overwrite) {
        throw new ConflictError(
          `${dst} already exists. Nothing was moved. To replace it, pass overwrite: true (and target_if_match with its etag); its current content is saved to history first.`,
          { path: dst, etag: existing.etag, content: null },
        );
      }
      if (!this.cfg.history) throw new VaultError(`${dst} already exists, and replacing it is disabled because version history isn't enabled (no HISTORY bucket)`);
      if (targetWant && targetWant !== existing.etag) {
        throw new ConflictError(
          `${dst} changed since you read it (etag ${existing.etag}, you sent ${targetWant}). Nothing was moved.`,
          { path: dst, etag: existing.etag, content: existing.content },
        );
      }
    } else if (targetWant) {
      throw new ConflictError(`${dst} doesn't exist, so target_if_match can't match. Nothing was moved.`, { path: dst, etag: null, content: null });
    }

    let before: LinkResolver | undefined;
    let after: LinkResolver | undefined;
    let content = cur.content;
    let selfLinks = 0;
    if (opts.updateLinks) {
      const afterNotes = notes.filter((n) => n !== src && n !== dst).concat(dst);
      before = new LinkResolver(notes.includes(src) ? notes : notes.concat(src));
      after = new LinkResolver(afterNotes);
      const r = rewriteLinks(content, src, src, dst, before, after);
      content = r.content;
      selfLinks = r.count;
    }
    this.checkSize(content);

    // Write the destination (saving any note it replaces), keep a copy of the
    // source under its old path, then remove the source if it hasn't changed.
    const written = await this.commit(dst, content, existing);
    const sourceSavedAs = await this.saveVersion(src, cur.content);
    const head = await this.cfg.bucket.head(this.key(src));
    const warnings: string[] = [];
    if (head && head.etag !== cur.etag) {
      warnings.push(`${src} changed during the move, so it was left in place; ${dst} has the version you read. Compare the two.`);
    } else if (head) {
      await this.cfg.bucket.delete(this.key(src));
    }

    const result: Record<string, unknown> = {
      from: src,
      to: dst,
      etag: written.etag,
      replaced_existing: !!existing,
      ...(written.previous_version_saved_as ? { replaced_version_saved_as: written.previous_version_saved_as } : {}),
      ...(sourceSavedAs ? { source_saved_as: sourceSavedAs } : {}),
    };
    if (opts.updateLinks) {
      const links = await this.updateBacklinks(notes, src, dst, before!, after!);
      if (selfLinks) links.updated.unshift({ path: dst, links: selfLinks });
      result.links = links;
    } else {
      result.links = "not updated (update_links was off)";
    }
    if (warnings.length) result.warnings = warnings;
    return result;
  }

  /** Rewrite links to `src` in every other note so they point at `dst`. */
  private async updateBacklinks(notes: string[], src: string, dst: string, before: LinkResolver, after: LinkResolver) {
    const updated: { path: string; links: number }[] = [];
    const failed: { path: string; error: string }[] = [];
    const notWritable: string[] = [];
    const overLimit: string[] = [];
    const needle = stripExt(src).split("/").pop()!.toLowerCase();

    const all = notes.filter((n) => n !== src && n !== dst);
    const candidates = all.slice(0, MAX_LINK_SCAN_READS);
    for (let i = 0; i < candidates.length; i += SEARCH_CONCURRENCY) {
      const batch = candidates.slice(i, i + SEARCH_CONCURRENCY);
      const found = await Promise.all(
        batch.map(async (rel) => {
          const obj = await this.cfg.bucket.get(this.key(rel));
          if (!obj || obj.size > this.cfg.maxFileBytes) return null;
          const text = await obj.text();
          if (!text.includes("[[") || !text.toLowerCase().includes(needle)) return null;
          const r = rewriteLinks(text, rel, src, dst, before, after);
          return r.count ? { rel, etag: obj.etag, text, next: r.content, count: r.count } : null;
        }),
      );
      for (const f of found) {
        if (!f) continue;
        if (!under(f.rel, this.cfg.writeAllow) || this.cfg.writeAllow.length === 0) notWritable.push(f.rel);
        else if (updated.length >= MAX_LINK_REWRITES) overLimit.push(f.rel);
        else {
          try {
            this.checkSize(f.next);
            await this.commit(f.rel, f.next, { etag: f.etag, content: f.text });
            updated.push({ path: f.rel, links: f.count });
          } catch (e) {
            failed.push({ path: f.rel, error: e instanceof Error ? e.message : String(e) });
          }
        }
      }
    }

    return {
      notes_scanned: candidates.length,
      updated,
      ...(failed.length ? { failed } : {}),
      ...(notWritable.length ? { not_updated_outside_write_folders: notWritable } : {}),
      ...(overLimit.length ? { not_updated_over_limit: overLimit } : {}),
      ...(all.length > candidates.length
        ? { warning: `vault has ${all.length} notes; only the first ${candidates.length} were checked for links` }
        : {}),
    };
  }

  async setFrontmatter(path: string, key: string, value: JsonValue, ifMatch?: string) {
    const cur = await this.readForEdit(path, ifMatch);
    // Catch an opening --- with no closing fence before parse() treats it as body text.
    const firstLine = cur.content.replace(/^﻿/, "").split(/\r?\n/, 1)[0];
    const doc = parse(cur.content);
    if (firstLine.trimEnd() === "---" && doc.frontmatter === null) {
      throw new VaultError(`${cur.path}: the note opens with '---' but the frontmatter is never closed. Fix it in Obsidian first.`);
    }
    const stray = strayFrontmatter(doc.body);
    if (stray) {
      throw new VaultError(
        `${cur.path}: ${stray}. Writing frontmatter now would leave two YAML blocks. Clean it up in Obsidian (source mode), then retry.`,
      );
    }
    let raw: string;
    try {
      raw = setFrontmatterKey(doc.frontmatter, key, value);
    } catch (e) {
      if (e instanceof MarkdownError) throw new VaultError(`${cur.path}: ${e.message}`);
      throw e;
    }
    const body = doc.frontmatter === null && doc.body.length && doc.body[0].trim() !== "" ? ["", ...doc.body] : doc.body;
    const next = serialize({ ...doc, frontmatter: raw === "" ? null : raw, body });
    if (next === cur.content) return { path: cur.path, etag: cur.etag, changed: false, frontmatter: frontmatterObject(doc.frontmatter) };
    const written = await this.commit(cur.path, next, cur);
    return { ...written, changed: true, frontmatter: frontmatterObject(raw) };
  }

  // -------------------------------------------------------------------------
  // Campaign tools

  /** Folders that hold session notes. */
  sessionFolders(): string[] {
    const root = this.cfg.campaignRoot;
    return [`${root}/Session Notes`, "Session Notes"];
  }

  async createSessionFromTemplate(sessionNumber: number, title?: string, date?: string) {
    if (!Number.isInteger(sessionNumber) || sessionNumber < 0) throw new VaultError("session_number must be a whole number");
    const tplDir = this.cfg.templatesDir;
    const candidates = [`${tplDir}/Session.md.md`, `${tplDir}/Session.md`];
    let tpl = null;
    for (const c of candidates) if ((tpl = await this.tryGet(c))) break;
    if (!tpl) throw new VaultError(`session template not found (looked for ${candidates.join(" and ")})`);

    const cleanTitle = title ? sanitizeTitleForFilename(title) : "";
    const fileName = `Session ${sessionNumber}${cleanTitle ? ` - ${cleanTitle}` : ""}.md`;
    const rel = cleanPath(`${this.cfg.campaignRoot}/Session Notes/${fileName}`);
    this.checkWrite(rel);

    const clashes: string[] = [];
    for (const folder of this.sessionFolders()) {
      for (const p of await this.list(folder)) {
        if (p.slice(folder.length + 1).includes("/")) continue;
        if (parseSessionFilename(p)?.number === sessionNumber) clashes.push(p);
      }
    }
    if (clashes.length) {
      throw new VaultError(`A note for session ${sessionNumber} already exists: ${clashes.join(", ")}. Nothing was written.`);
    }

    // Fill the body.
    let text = tpl.content.replace(/\{\{NUMBER\}\}/g, String(sessionNumber));
    text = title
      ? text.replace(/\{\{TITLE\}\}/g, title.trim())
      : text.replace(/[ \t]*[—–-][ \t]*\{\{TITLE\}\}/g, "").replace(/\{\{TITLE\}\}/g, "");
    const doc = parse(text);
    if (date) {
      doc.body = doc.body.map((l) => l.replace(/^(\s*>?\s*\*\*Real Date:\*\*)[ \t]*$/, `$1 ${date}`));
    }

    // Fill the frontmatter: always the session number; title and date where the template has keys for them.
    let raw = doc.frontmatter;
    const keys = Object.keys(frontmatterObject(raw));
    raw = setFrontmatterKey(raw, "session", sessionNumber);
    if (title || keys.includes("title")) raw = setFrontmatterKey(raw, "title", title?.trim() ?? "");
    if (date) {
      const dateKeys = ["real_date", "date"].filter((k) => keys.includes(k));
      for (const k of dateKeys.length ? dateKeys : ["real_date"]) raw = setFrontmatterKey(raw, k, date);
    }
    const content = serialize({ ...doc, frontmatter: raw });
    this.checkSize(content);

    const written = await this.commit(rel, content, null);
    return { ...written, template: tpl.path, title: title?.trim() || null };
  }

  async campaignState(opts: { brief?: boolean } = {}) {
    const root = this.cfg.campaignRoot;
    const warnings: string[] = [];

    const readNote = async (rel: string) => {
      const n = await this.tryGet(rel);
      if (!n) return null;
      const doc = parse(n.content);
      let frontmatter: Record<string, unknown> = {};
      if (doc.frontmatter !== null) {
        try {
          frontmatter = (parseFrontmatter(doc.frontmatter).toJS() ?? {}) as Record<string, unknown>;
        } catch (e) {
          warnings.push(`${rel}: ${(e as Error).message}`);
        }
      }
      const h1 = headings(doc.body).find((h) => h.level === 1);
      if (/\{\{[^}]+\}\}/.test(n.content)) warnings.push(`${rel}: has unfilled template placeholders ({{…}})`);
      if (strayFrontmatter(doc.body)) warnings.push(`${rel}: has frontmatter-looking text in the body (possible doubled YAML block)`);
      return { ...n, frontmatter, title: h1?.text ?? null, body: doc.body, headings: headings(doc.body) };
    };

    const [dashboard, todo] = await Promise.all([readNote(`${root}/Dashboard.md`), readNote(`${root}/TODO.md`)]);
    if (!dashboard) warnings.push(`${root}/Dashboard.md not found`);
    if (!todo) warnings.push(`${root}/TODO.md not found`);

    // Open TODO items, grouped by the heading they sit under.
    const openItems: { section: string | null; item: string }[] = [];
    if (todo) {
      let section: string | null = null;
      for (const line of todo.body) {
        const h = line.match(/^ {0,3}#{1,6}[ \t]+(.*?)[ \t]*$/);
        if (h) section = h[1];
        const m = line.match(/^\s*[-*+] \[ \] (.+)$/);
        if (m) openItems.push({ section, item: m[1].trim() });
      }
    }

    // Sessions from both folders.
    const sessionPaths: string[] = [];
    for (const folder of this.sessionFolders()) {
      for (const p of await this.list(folder)) if (!p.slice(folder.length + 1).includes("/")) sessionPaths.push(p);
    }
    const sessionNotes = (await Promise.all(sessionPaths.map(readNote))).filter((n) => n !== null);
    const sessions = sessionNotes
      .map((n) => {
        const fromName = parseSessionFilename(n.path);
        const fmNum = Number(n.frontmatter.session);
        const number = Number.isFinite(fmNum) && n.frontmatter.session !== undefined && n.frontmatter.session !== "" ? fmNum : fromName?.number ?? null;
        return {
          path: n.path,
          number,
          title: (n.frontmatter.title as string) || fromName?.title || n.title,
          status: (n.frontmatter.status as string) ?? null,
          etag: n.etag,
          content: n.content,
          headings: n.headings,
        };
      })
      .sort((a, b) => (a.number ?? -1) - (b.number ?? -1) || a.path.localeCompare(b.path));

    const byNumber = new Map<number, string[]>();
    for (const s of sessions) if (s.number !== null) byNumber.set(s.number, [...(byNumber.get(s.number) ?? []), s.path]);
    for (const [num, paths] of byNumber) if (paths.length > 1) warnings.push(`Duplicate notes for session ${num}: ${paths.join(", ")}`);

    // Latest = highest number; on a tie prefer the campaign folder, then the longer note.
    const numbered = sessions.filter((s) => s.number !== null);
    const top = numbered.length ? Math.max(...numbered.map((s) => s.number!)) : null;
    const latest =
      top === null
        ? null
        : numbered
            .filter((s) => s.number === top)
            .sort(
              (a, b) =>
                Number(b.path.startsWith(root + "/")) - Number(a.path.startsWith(root + "/")) || b.content.length - a.content.length,
            )[0];

    const current = Number(dashboard?.frontmatter.current_session);
    if (latest && Number.isFinite(current) && current !== latest.number) {
      warnings.push(`Dashboard current_session is ${current}; the newest session note is ${latest.number} (${latest.path})`);
    }

    const folderSummary = async (folder: string) => {
      const paths = (await this.list(`${root}/${folder}`)).filter((p) => !p.slice(root.length + folder.length + 2).includes("/"));
      const notes = await Promise.all(paths.map(readNote));
      return notes.filter((n) => n !== null).map((n) => ({ path: n.path, title: n.title, frontmatter: n.frontmatter }));
    };
    const [player_wildcards, plots, npc_wildcards] = await Promise.all([
      folderSummary("Player Wildcards"),
      folderSummary("Plots"),
      folderSummary("NPC Wildcards"),
    ]);

    if (opts.brief) {
      const bytes = (text: string) => new TextEncoder().encode(text).length;
      const card = (n: { path: string; title: string | null; frontmatter: Record<string, unknown> }) => {
        const status = n.frontmatter.status;
        return { path: n.path, title: n.title, ...(status !== undefined && status !== null && status !== "" ? { status } : {}) };
      };
      return {
        brief: true,
        dashboard: dashboard && { path: dashboard.path, etag: dashboard.etag, bytes: bytes(dashboard.content), frontmatter: dashboard.frontmatter },
        todo: todo && { path: todo.path, etag: todo.etag, open_count: openItems.length, open_items: openItems },
        latest_session: latest && {
          path: latest.path,
          number: latest.number,
          title: latest.title,
          status: latest.status,
          etag: latest.etag,
          bytes: bytes(latest.content),
          headings: latest.headings.map((h) => ({ level: h.level, text: h.text })),
        },
        session_count: sessions.length,
        recent_sessions: sessions.slice(-BRIEF_RECENT_SESSIONS).map(({ content: _c, etag: _e, headings: _h, ...s }) => s),
        player_wildcards: player_wildcards.map((n) => {
          const player = n.frontmatter.player;
          return { ...card(n), ...(player !== undefined && player !== null && player !== "" ? { player } : {}) };
        }),
        plots: plots.map(card),
        npc_wildcards: npc_wildcards.map(card),
        warnings: [...new Set(warnings)],
      };
    }

    return {
      dashboard: dashboard && { path: dashboard.path, etag: dashboard.etag, frontmatter: dashboard.frontmatter, content: dashboard.content },
      todo: todo && { path: todo.path, etag: todo.etag, open_items: openItems, content: todo.content },
      latest_session: latest && { path: latest.path, number: latest.number, title: latest.title, status: latest.status, etag: latest.etag, content: latest.content },
      sessions: sessions.map(({ content: _c, etag: _e, headings: _h, ...s }) => s),
      player_wildcards,
      plots,
      npc_wildcards,
      warnings: [...new Set(warnings)],
    };
  }
}
