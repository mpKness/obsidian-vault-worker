// Audit log: who called which tool, with what, when, and how it went.
//
// Entries live in the HISTORY bucket under "audit/", one object per call, so
// they never sync into Obsidian. Keys start with an inverted millisecond
// timestamp, so R2's ascending listing returns the newest entry first. A
// compact copy of each entry rides in the object's custom metadata, so reading
// the log is list calls only (up to 1,000 entries per call), never one read per
// entry. History keys are "<note path>@<timestamp>" and audit keys never contain
// "@", so the two can't collide.

export const AUDIT_PREFIX = "audit/";
const MAX_TS = 9_999_999_999_999;
// R2 caps custom metadata at 2 KB per object.
const META_BUDGET = 1900;
const MAX_STRING = 300;
const MAX_LIST = 60;
const MAX_SCAN_DEFAULT = 5000;
const MAX_SCAN_LIMIT = 20_000;

export type AuditLevel = "all" | "writes" | "off";

export interface Actor {
  login?: string;
  githubId?: number;
}

export interface AuditEntry {
  /** ISO time the call finished. */
  at: string;
  login?: string;
  github_id?: number;
  tool: string;
  /** "read" for read-only tools, "write" for anything that can change the vault, "denied" for refused sign-ins. */
  kind: "read" | "write" | "denied";
  ok: boolean;
  ms?: number;
  args?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: string;
}

export function parseAuditLevel(raw: string | undefined): AuditLevel {
  const v = (raw ?? "").trim().toLowerCase();
  if (v === "off" || v === "none" || v === "false" || v === "0") return "off";
  if (v === "writes" || v === "write") return "writes";
  return "all";
}

function clip(s: string, max = MAX_STRING): string {
  return s.length > max ? s.slice(0, max) + `… (${s.length} chars)` : s;
}

/**
 * Tool arguments as they'll be logged: note bodies are replaced by their size
 * (the history bucket already keeps old versions, and the log shouldn't become
 * a second copy of the vault), long strings are clipped, long lists shortened.
 */
export function summarizeArgs(args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!args || typeof args !== "object") return undefined;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (v === undefined) continue;
    if (k === "content" && typeof v === "string") {
      out.content_bytes = new TextEncoder().encode(v).length;
    } else if (typeof v === "string") {
      out[k] = clip(v);
    } else if (Array.isArray(v)) {
      const items = v.slice(0, MAX_LIST).map((x) => (typeof x === "string" ? clip(x, 120) : x));
      out[k] = v.length > MAX_LIST ? [...items, `… ${v.length - MAX_LIST} more`] : items;
    } else if (v !== null && typeof v === "object") {
      out[k] = clip(JSON.stringify(v));
    } else {
      out[k] = v;
    }
  }
  return out;
}

const RESULT_KEYS = ["path", "from", "to", "created", "changed", "deleted", "replaced_existing", "saved_as", "source_saved_as", "restored_from", "etag"];

/** The parts of a write's result worth keeping: what changed, and where history saved the old copy. */
export function summarizeResult(text: string | undefined): Record<string, unknown> | undefined {
  if (!text) return undefined;
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const out: Record<string, unknown> = {};
  for (const k of RESULT_KEYS) if (data[k] !== undefined && data[k] !== null) out[k] = data[k];
  const updated = data.links?.updated;
  if (Array.isArray(updated) && updated.length) {
    out.links_updated = updated.slice(0, MAX_LIST).map((u: any) => u?.path ?? u);
    if (updated.length > MAX_LIST) out.links_updated_total = updated.length;
  }
  return Object.keys(out).length ? out : undefined;
}

function errorText(text: string | undefined): string {
  if (!text) return "error";
  try {
    const data = JSON.parse(text);
    if (data && typeof data.message === "string") return clip(`${data.error ?? "error"}: ${data.message}`);
  } catch {}
  return clip(text.replace(/^Error: /, ""));
}

/** Fit an entry into R2's custom-metadata budget, dropping detail if needed. */
export function compact(entry: AuditEntry): string {
  let s = JSON.stringify(entry);
  if (s.length <= META_BUDGET) return s;
  const { result, ...noResult } = entry;
  const slim: AuditEntry = { ...noResult, result: result ? { ...result, links_updated: undefined } : undefined };
  s = JSON.stringify(slim);
  if (s.length <= META_BUDGET) return s;
  const shortArgs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(entry.args ?? {})) shortArgs[k] = typeof v === "string" ? clip(v, 80) : Array.isArray(v) ? `${v.length} items` : v;
  s = JSON.stringify({ ...slim, args: shortArgs, error: entry.error ? clip(entry.error, 200) : undefined });
  if (s.length <= META_BUDGET) return s;
  const { args, result: _r, ...bare } = slim;
  return JSON.stringify({ ...bare, error: entry.error ? clip(entry.error, 200) : undefined, truncated: true });
}

function keyFor(ms: number): string {
  const inv = String(MAX_TS - ms).padStart(13, "0");
  return `${AUDIT_PREFIX}${inv}-${crypto.randomUUID().slice(0, 8)}`;
}

/** A startAfter key that skips every entry at or after `ms`. */
function startAfterFor(ms: number): string {
  // Entries at time t start with inv(t) = MAX_TS - t, so later times sort first.
  // "~" sorts after "-", so this lands just past every key for times >= ms.
  return `${AUDIT_PREFIX}${String(MAX_TS - ms).padStart(13, "0")}~`;
}

function msOfKey(key: string): number {
  return MAX_TS - Number(key.slice(AUDIT_PREFIX.length, AUDIT_PREFIX.length + 13));
}

export interface ReadOptions {
  limit?: number;
  /** ISO time or date: only entries at or after it. */
  since?: string;
  /** ISO time or date: only entries before it. */
  until?: string;
  tool?: string;
  /** Only entries whose arguments or result mention this note path (exact, or as a folder prefix). */
  path?: string;
  user?: string;
  writes_only?: boolean;
  errors_only?: boolean;
  /** next_cursor from a previous page. */
  cursor?: string;
  max_scan?: number;
}

function parseTime(raw: string | undefined, label: string): number | undefined {
  if (!raw) return undefined;
  const t = Date.parse(raw.trim());
  if (Number.isNaN(t)) throw new Error(`${label} isn't a date or time: '${raw}'. Use ISO format, e.g. 2026-12-18 or 2026-12-18T06:00:00Z.`);
  return t;
}

function mentionsPath(e: AuditEntry, want: string): boolean {
  const norm = (s: string) => s.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "").toLowerCase();
  const w = norm(want);
  if (!w) return true;
  const hit = (v: unknown): boolean => {
    if (typeof v === "string") {
      const n = norm(v);
      return n === w || n.startsWith(w + "/") || n.startsWith(w + "@");
    }
    if (Array.isArray(v)) return v.some(hit);
    return false;
  };
  return [...Object.values(e.args ?? {}), ...Object.values(e.result ?? {})].some(hit);
}

export class AuditLog {
  constructor(
    private bucket: R2Bucket | undefined,
    private level: AuditLevel,
    private actor: Actor = {},
  ) {}

  get enabled(): boolean {
    return !!this.bucket && this.level !== "off";
  }

  /** Record one entry. Never throws: a failed audit write must not fail the tool call. */
  async record(entry: AuditEntry): Promise<void> {
    if (!this.bucket || this.level === "off") return;
    if (this.level === "writes" && entry.kind === "read") return;
    try {
      const ms = Date.parse(entry.at) || Date.now();
      await this.bucket.put(keyFor(ms), JSON.stringify(entry), {
        httpMetadata: { contentType: "application/json" },
        customMetadata: { e: compact(entry) },
      });
    } catch (e) {
      console.error("audit write failed", e);
    }
  }

  /** Record a finished tool call. */
  async recordCall(tool: string, readOnly: boolean, args: Record<string, unknown> | undefined, started: number, res: { text?: string; isError?: boolean }) {
    const entry: AuditEntry = {
      at: new Date().toISOString(),
      login: this.actor.login,
      github_id: this.actor.githubId,
      tool,
      kind: readOnly ? "read" : "write",
      ok: !res.isError,
      ms: Date.now() - started,
      args: summarizeArgs(args),
    };
    if (res.isError) entry.error = errorText(res.text);
    else if (!readOnly) entry.result = summarizeResult(res.text);
    await this.record(entry);
  }

  /** Read entries newest first, filtered. Uses list calls only. */
  async read(opts: ReadOptions = {}) {
    if (!this.bucket) throw new Error("the audit log isn't available (no HISTORY bucket is bound to this Worker)");
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? 50) || 50), 500);
    const maxScan = Math.min(Math.max(1000, Math.floor(opts.max_scan ?? MAX_SCAN_DEFAULT) || MAX_SCAN_DEFAULT), MAX_SCAN_LIMIT);
    const since = parseTime(opts.since, "since");
    const until = parseTime(opts.until, "until");
    const tool = opts.tool?.trim();
    const user = opts.user?.trim().toLowerCase();

    // until is exclusive: start after every key for times >= until.
    let startAfter: string | undefined = opts.cursor || (until !== undefined ? startAfterFor(until) : undefined);
    const entries: AuditEntry[] = [];
    let scanned = 0;
    let lastKey: string | undefined;
    let exhausted = false;
    let reachedSince = false;

    outer: while (entries.length < limit && scanned < maxScan) {
      const page = await this.bucket.list({ prefix: AUDIT_PREFIX, startAfter, limit: 1000, include: ["customMetadata"] });
      for (const o of page.objects) {
        if (since !== undefined && msOfKey(o.key) < since) {
          reachedSince = true;
          break outer;
        }
        scanned++;
        lastKey = o.key;
        let e: AuditEntry;
        try {
          e = JSON.parse(o.customMetadata?.e ?? "");
        } catch {
          continue;
        }
        if (tool && e.tool !== tool) continue;
        if (user && (e.login ?? "").toLowerCase() !== user && String(e.github_id ?? "") !== user) continue;
        if (opts.writes_only && e.kind === "read") continue;
        if (opts.errors_only && e.ok) continue;
        if (opts.path && !mentionsPath(e, opts.path)) continue;
        entries.push(e);
        if (entries.length >= limit || scanned >= maxScan) break outer;
      }
      if (!page.truncated) {
        exhausted = true;
        break;
      }
      startAfter = page.objects.length ? page.objects[page.objects.length - 1].key : startAfter;
      if (!page.objects.length) {
        exhausted = true;
        break;
      }
    }

    const more = !exhausted && !reachedSince;
    return {
      level: this.level,
      count: entries.length,
      scanned,
      entries,
      next_cursor: more && lastKey ? lastKey : undefined,
      note: more && entries.length < limit ? `Stopped after scanning ${scanned} entries. Pass next_cursor to keep going, or narrow with since/until.` : undefined,
    };
  }
}
