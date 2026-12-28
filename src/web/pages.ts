// The pages of the web UI. Everything is read-only.

import { LinkResolver } from "../links";
import { frontmatterObject, headings, parse } from "../markdown";
import { analyze, parseQuery, tagsOf } from "../search";
import { parseSessionFilename, type Vault } from "../vault";
import { type Card, noteName, readCard } from "./cards";
import { esc, html, Html, raw } from "./html";
import { headingId, noteUrl, plainText, renderInline, renderMarkdown, tagLink } from "./render";

export interface PageContext {
  vault: Vault;
  campaignRoot: string;
}

export interface Page {
  title: string;
  /** Which navigation link to mark as current. */
  nav?: string;
  body: Html;
}

const inFolder = (path: string, folder: string) => path.startsWith(folder + "/");
const link = (path: string, label = noteName(path)) => html`<a href="${noteUrl(path)}">${label}</a>`;

// ---------------------------------------------------------------------------
// Dashboard

export async function dashboardPage(ctx: PageContext): Promise<Page> {
  const [state, notes] = await Promise.all([ctx.vault.campaignState(), ctx.vault.list()]);
  const resolver = new LinkResolver(notes);
  const { dashboard, todo, latest_session: latest } = state;
  const { title, body } = dashboard ? titled({ path: dashboard.path, content: dashboard.content ?? "" }) : { title: ctx.campaignRoot, body: "" };

  const bySection = new Map<string, string[]>();
  for (const t of todo?.open_items ?? []) bySection.set(t.section ?? "", [...(bySection.get(t.section ?? "") ?? []), t.item]);

  return {
    title,
    nav: "/",
    body: html`<div class="split">
<article class="note"><h1>${title}</h1>
${dashboard ? renderMarkdown(body, dashboard.path, resolver) : html`<p>There's no <code>${ctx.campaignRoot}/Dashboard.md</code> in the vault yet.</p>`}
</article>
<aside>
${latest &&
html`<section class="panel next"><h2>Newest session</h2>
<p class="big"><a href="${noteUrl(latest.path)}">${latest.title}</a></p>
<p class="muted">Session ${latest.number} ${pill(latest.status)}</p></section>`}
${todo &&
html`<section class="panel"><h2><a href="${noteUrl(todo.path)}">To do</a> <span class="count">${todo.open_items.length}</span></h2>
${todo.open_items.length === 0 && html`<p class="muted">Nothing open.</p>`}
${[...bySection].map(
  ([section, items]) => html`<details><summary>${section || "General"} <span class="count">${items.length}</span></summary>
<ul>${items.map((t) => html`<li>${renderInline(t, todo.path, resolver)}</li>`)}</ul></details>`,
)}</section>`}
${state.warnings.length > 0 &&
html`<section class="panel"><h2>Needs tidying</h2><ul>${state.warnings.map((w) => html`<li>${w}</li>`)}</ul></section>`}
</aside></div>`,
  };
}

// ---------------------------------------------------------------------------
// Overview pages

interface Group {
  title: string;
  cards: Card[];
}

const pill = (status: string | null | undefined) =>
  status && html`<span class="pill" data-status="${status.toLowerCase()}">${status}</span>`;

/** Frontmatter key or callout label as shown on a page. */
const factLabel = (key: string) => (key.toLowerCase() === "xp" ? "XP" : key.replace(/[_-]/g, " "));

const stripEmphasis = (s: string) => s.replace(/^\*(.*)\*$/, "$1");

function cardView(card: Card, resolver: LinkResolver, factKeys: string[]): Html {
  const inline = (s: string) => renderInline(stripEmphasis(s), card.path, resolver);
  const shown = factKeys.filter((k) => card.facts.has(k)).slice(0, 4);
  const lead = card.facts.get("concept");
  return html`<li class="card">
<h3>${link(card.path)} ${pill(frontStatus(card))}</h3>
${lead && html`<p>${inline(lead)}</p>`}
${shown.length > 0 && html`<dl>${shown.map((k) => html`<div><dt>${factLabel(k)}</dt><dd>${inline(card.facts.get(k)!)}</dd></div>`)}</dl>`}
${card.attributes.length > 0 &&
html`<ul class="dice" aria-label="Attributes">${card.attributes.map(([n, d]) => html`<li><span>${n.slice(0, 3)}</span> <b>${d}</b></li>`)}</ul>`}
${card.derived.length > 0 && html`<p class="muted">${card.derived.map(([n, v]) => `${n} ${v}`).join(", ")}</p>`}
${card.empty && html`<p class="muted">This note is empty.</p>`}
</li>`;
}

/** A status short enough for a pill; the callouts sometimes hold a whole sentence. */
function frontStatus(card: Card): string | null {
  const s = card.facts.get("status")?.split(/\s+[—–-]\s+/)[0];
  return s && s.length <= 20 ? s : null;
}

function overview(title: string, nav: string, groups: Group[], resolver: LinkResolver, factKeys: string[]): Page {
  const filled = groups.filter((g) => g.cards.length);
  return {
    title,
    nav,
    body: html`<h1>${title}</h1>
${filled.length > 1 && html`<nav class="jump" aria-label="On this page">${filled.map((g) => html`<a href="#${headingId(g.title)}">${g.title} <span class="count">${g.cards.length}</span></a>`)}</nav>`}
${filled.length === 0 && html`<p class="muted">No notes here yet.</p>`}
${filled.map(
  (g) => html`<section><h2 id="${headingId(g.title)}">${g.title}</h2><ul class="cards">${g.cards.map((c) => cardView(c, resolver, factKeys))}</ul></section>`,
)}`,
  };
}

/** One group per subfolder of `folder`, named after it; notes directly in the folder go under `ownTitle`. */
function groupBySubfolder(cards: Card[], folder: string, ownTitle: string): Group[] {
  const groups = new Map<string, Card[]>();
  for (const c of cards) {
    const sub = c.path.slice(folder.length + 1).split("/").slice(0, -1).join(" / ");
    const key = sub || ownTitle;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  return [...groups].map(([title, cards]) => ({ title, cards }));
}

async function cardsFor(ctx: PageContext, keep: (path: string) => boolean) {
  const notes = await ctx.vault.list();
  const cards = (await ctx.vault.readMany(notes.filter(keep))).map(readCard);
  return { cards, resolver: new LinkResolver(notes) };
}

export async function charactersPage(ctx: PageContext): Promise<Page> {
  const [pcs, npcs, extras] = ["Player Wildcards", "NPC Wildcards", "Extras"].map((f) => `${ctx.campaignRoot}/${f}`);
  const { cards, resolver } = await cardsFor(ctx, (p) => [pcs, npcs, extras].some((f) => inFolder(p, f)));
  const groups = [
    { title: "Player characters", cards: cards.filter((c) => inFolder(c.path, pcs)) },
    { title: "Wildcard NPCs", cards: cards.filter((c) => inFolder(c.path, npcs)) },
    ...groupBySubfolder(cards.filter((c) => inFolder(c.path, extras)), extras, "Extras"),
  ];
  return overview("Characters", "/characters", groups, resolver, ["player", "major", "rank", "xp", "role", "location", "last seen"]);
}

export async function plotsPage(ctx: PageContext): Promise<Page> {
  const folder = `${ctx.campaignRoot}/Plots`;
  const { cards, resolver } = await cardsFor(ctx, (p) => inFolder(p, folder));
  const groups = new Map<string, Card[]>();
  for (const c of cards) {
    const status = frontStatus(c)?.toLowerCase() ?? "no status";
    groups.set(status, [...(groups.get(status) ?? []), c]);
  }
  const sorted = [...groups].sort(([a], [b]) => Number(b === "active") - Number(a === "active") || a.localeCompare(b));
  return overview(
    "Plots",
    "/plots",
    sorted.map(([status, cards]) => ({ title: status[0].toUpperCase() + status.slice(1), cards })),
    resolver,
    ["type", "introduced", "resolved", "primary npc", "location", "recommended"],
  );
}

/** Everything in the campaign that isn't a character, plot, session or the dashboard: places, clubs, handouts, … */
export async function worldPage(ctx: PageContext): Promise<Page> {
  const root = ctx.campaignRoot;
  const elsewhere = ["Player Wildcards", "NPC Wildcards", "Extras", "Plots", "Session Notes"].map((f) => `${root}/${f}`);
  const { cards, resolver } = await cardsFor(
    ctx,
    (p) => inFolder(p, root) && p !== `${root}/Dashboard.md` && p !== `${root}/TODO.md` && !elsewhere.some((f) => inFolder(p, f)),
  );
  const groups = new Map<string, Card[]>();
  for (const c of cards) {
    const parts = c.path.slice(root.length + 1).split("/");
    const title = parts.length > 1 ? parts[0] : "Other notes";
    groups.set(title, [...(groups.get(title) ?? []), c]);
  }
  const sorted = [...groups].sort(([a], [b]) => Number(a === "Other notes") - Number(b === "Other notes"));
  return overview("World", "/world", sorted.map(([title, cards]) => ({ title, cards })), resolver, [
    "type",
    "district/area",
    "meets",
    "leader",
    "recipient",
    "thread",
    "session",
  ]);
}

export async function sessionsPage(ctx: PageContext): Promise<Page> {
  const folders = ctx.vault.sessionFolders();
  const { cards, resolver } = await cardsFor(ctx, (p) => folders.some((f) => inFolder(p, f)));
  const number = (c: Card) => Number(c.facts.get("session") ?? parseSessionFilename(c.path)?.number ?? NaN);
  const rows = cards
    .map((c) => ({ card: c, number: number(c), title: c.facts.get("title") || parseSessionFilename(c.path)?.title || c.name }))
    .sort((a, b) => (Number.isNaN(a.number) ? 1 : 0) - (Number.isNaN(b.number) ? 1 : 0) || b.number - a.number);
  return {
    title: "Sessions",
    nav: "/sessions",
    body: html`<h1>Sessions</h1>
${rows.length === 0 && html`<p class="muted">No session notes yet.</p>`}
<ul class="sessions">${rows.map(({ card, number, title }) => {
      const when = [card.facts.get("real date"), card.facts.get("in game date") ?? card.facts.get("in-game date")].filter((x) => x !== undefined);
      return html`<li><span class="num">${Number.isNaN(number) ? "" : number}</span><div>
<h2>${link(card.path, title)} ${pill(frontStatus(card))}</h2>
${when.length > 0 && html`<p class="muted">${when.map((w, i) => html`${i > 0 && html`<br>`}${renderInline(w, card.path, resolver)}`)}</p>`}
</div></li>`;
    })}</ul>`,
  };
}

export async function allNotesPage(ctx: PageContext): Promise<Page> {
  const byFolder = new Map<string, string[]>();
  for (const p of await ctx.vault.list()) {
    const folder = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), p]);
  }
  return {
    title: "All notes",
    nav: "/notes",
    body: html`<h1>All notes</h1><div class="folders">${[...byFolder].map(
      ([folder, paths]) => html`<section><h2>${folder || "Top of the vault"}</h2><ul>${paths.map((p) => html`<li>${link(p)}</li>`)}</ul></section>`,
    )}</div>`,
  };
}

// ---------------------------------------------------------------------------
// One note

/**
 * A note's page title and the body to show under it. An opening "# Heading"
 * becomes the title, unless it's an unfilled template placeholder.
 */
function titled(note: { path: string; content: string }): { title: string; body: string } {
  const { body } = parse(note.content);
  const first = body.findIndex((l) => l.trim());
  const h1 = headings(body).find((h) => h.index === first && h.level === 1);
  if (!h1 || !h1.text || h1.text.includes("{{")) return { title: noteName(note.path), body: body.join("\n") };
  return { title: plainText(h1.text), body: body.slice(first + 1).join("\n") };
}

function properties(note: { path: string; content: string }, resolver: LinkResolver): Html {
  const shown = Object.entries(frontmatterObject(parse(note.content).frontmatter)).flatMap(([key, value]) => {
    if (["tags", "tag"].includes(key) || value === null || value === undefined || value === "") return [];
    const items = Array.isArray(value) ? value : [value];
    if (!items.length) return [];
    const text = items.map((v) => (v !== null && typeof v === "object" ? JSON.stringify(v) : String(v)));
    return [html`<div><dt>${factLabel(key)}</dt><dd>${text.map((t, i) => [i > 0 && ", ", renderInline(t, note.path, resolver)])}</dd></div>`];
  });
  const tags = tagsOf(analyze(note.content));
  return html`${shown.length > 0 && html`<dl class="props">${shown}</dl>`}${tags.length > 0 && html`<p class="tags">${tags.map(tagLink)}</p>`}`;
}

export async function notePage(ctx: PageContext, path: string): Promise<Page> {
  const [note, notes] = await Promise.all([ctx.vault.get(path), ctx.vault.list()]);
  const resolver = new LinkResolver(notes);
  const { title, body } = titled(note);
  const lines = body.split("\n");
  // Count ids over every heading, as the renderer does, so repeated headings link to the right one.
  const seen = new Map<string, number>();
  const contents = headings(lines).flatMap((h) => {
    const id = headingId(h.text);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return h.text && h.level <= 3 ? [html`<li class="l${h.level}"><a href="#${n ? `${id}-${n}` : id}">${plainText(h.text)}</a></li>`] : [];
  });
  const folder = note.path.split("/").slice(0, -1).join(" / ");
  const empty = !body.trim();

  return {
    title,
    body: html`<div class="split">
<article class="note">
<p class="crumb">${folder}</p>
<h1>${title}</h1>
${properties(note, resolver)}
${empty ? html`<p class="muted">This note is empty.</p>` : renderMarkdown(body, note.path, resolver)}
</article>
<aside>
${contents.length > 2 && html`<details class="panel contents"><summary>Contents</summary><ul>${contents}</ul></details>`}
<section class="panel" id="backlinks" data-src="/backlinks/${raw(esc(noteUrl(note.path).slice("/note/".length)))}">
<h2>Linked from</h2><p><a href="/backlinks/${raw(esc(noteUrl(note.path).slice("/note/".length)))}">Show notes that link here</a></p></section>
</aside></div>`,
  };
}

/** The "Linked from" list. Loaded after the note, since it has to read the whole vault. */
export async function backlinksPage(ctx: PageContext, path: string): Promise<Page> {
  const { backlinks, path: target } = await ctx.vault.backlinks(path);
  return {
    title: `Links to ${noteName(target)}`,
    body: html`<h2>Linked from</h2>${
      backlinks.length
        ? html`<ul>${backlinks.map((b) => html`<li>${link(b.path)}</li>`)}</ul>`
        : html`<p class="muted">No other note links here.</p>`
    }`,
  };
}

// ---------------------------------------------------------------------------
// Search

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function highlight(text: string, terms: string[]): Html {
  if (!terms.length) return html`${text}`;
  const parts = text.split(new RegExp(`(${terms.map(escapeRe).join("|")})`, "gi"));
  return html`${parts.map((p, i) => (i % 2 ? html`<mark>${p}</mark>` : p))}`;
}

/** A matching line as readable text: no list markers, table pipes or link brackets. */
const snippetText = (line: string) =>
  plainText(line.replace(/^\s*(?:>\s*)*(?:[-*+]\s+(?:\[.\]\s+)?|#+\s+)?/, ""))
    .replace(/^\||\|$/g, "")
    .replace(/\s*\|\s*/g, " · ")
    .trim();

export async function searchPage(ctx: PageContext, q: string, tag: string): Promise<Page> {
  const terms = parseQuery(q).terms;
  const heading = tag ? `#${tag.replace(/^#/, "")}` : "Search";
  if (!terms.length && !tag) {
    return {
      title: "Search",
      body: html`<h1>Search</h1><p class="muted">Type a name or a few words in the search box. Use "quotes" for an exact phrase and -word to leave notes out.</p>`,
    };
  }
  const res = await ctx.vault.search(q, 50, "", tag || undefined);
  return {
    title: q ? `Search: ${q}` : heading,
    body: html`<h1>${q || heading}</h1>
<p class="muted">${res.total_matches} ${res.total_matches === 1 ? "note" : "notes"}${q && tag && ` tagged ${heading}`}${res.total_matches > res.count && `, showing the first ${res.count}`}</p>
<ul class="results">${res.hits.map(
      (h) => html`<li><h2>${link(h.path)}</h2><p class="crumb">${h.path.split("/").slice(0, -1).join(" / ")}</p>
${h.snippets.map((s) => {
  const inBody = s.heading && s.heading !== "(frontmatter)";
  return html`<p>${inBody && html`<a class="where" href="${noteUrl(h.path)}#${headingId(s.heading!)}">${plainText(s.heading!)}</a> `}${highlight(snippetText(s.text), terms)}</p>`;
})}</li>`,
    )}</ul>`,
  };
}
