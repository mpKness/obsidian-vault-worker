// Obsidian-flavoured markdown to HTML: wikilinks, callouts, checkboxes and
// tags on top of markdown-it. Raw HTML in notes is shown as text, never
// passed through.

import MarkdownIt, { type Env as MdEnv, type StateCore, type StateInline, type Token } from "markdown-it";
import { LinkResolver, stripExt } from "../links";
import { esc, type Html, raw } from "./html";

export const noteUrl = (path: string) => "/note/" + path.split("/").map(encodeURIComponent).join("/");
export const searchUrl = (q: string, tag = "") => {
  const p = new URLSearchParams();
  if (q) p.set("q", q);
  if (tag) p.set("tag", tag);
  return `/search?${p}`;
};

/** The id a heading gets on its page. Prefixed so note text can't collide with the page's own ids. */
export const headingId = (text: string) =>
  "h-" +
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");

/** Heading or link text without its markdown, for the contents list. */
export const plainText = (md: string) =>
  md
    .replace(/!?\[\[([^\]]*)\]\]/g, (_, inner: string) => wikilinkParts(inner).label)
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[*`]|(?<!\w)_|_(?!\w)/g, "")
    .trim();

interface RenderEnv {
  /** Path of the note being rendered, which relative links start from. */
  source: string;
  resolver: LinkResolver;
  ids: Map<string, number>;
}

/** "Folder/Note#Heading|Label" → its parts. In tables Obsidian writes the pipe as "\|". */
function wikilinkParts(inner: string) {
  const pipe = inner.search(/\\?\|/);
  const target = (pipe >= 0 ? inner.slice(0, pipe) : inner).trim();
  const alias = pipe >= 0 ? inner.slice(pipe).replace(/^\\?\|/, "").trim() : "";
  const hash = target.indexOf("#");
  const linkpath = (hash >= 0 ? target.slice(0, hash) : target).trim();
  const heading = hash >= 0 ? target.slice(hash + 1).split("#").pop()!.trim() : "";
  const name = stripExt(linkpath).split("/").pop()!;
  return { linkpath, heading, name, label: alias || [name, heading.replace(/^\^/, "")].filter(Boolean).join(" › ") };
}

function wikilink(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  const start = src[pos] === "!" ? pos + 1 : pos;
  if (!src.startsWith("[[", start)) return false;
  const end = src.indexOf("]]", start + 2);
  if (end < 0) return false;
  const inner = src.slice(start + 2, end);
  if (/[[\]\n]/.test(inner)) return false;
  if (!silent) state.push("wikilink", "", 0).content = inner;
  state.pos = end + 2;
  return true;
}

const TAG = /^#([\p{L}\p{N}_\-/]+)/u;

function hashtag(state: StateInline, silent: boolean): boolean {
  const { src, pos } = state;
  if (src[pos] !== "#" || (pos > 0 && !/[\s(,;]/.test(src[pos - 1]))) return false;
  const m = src.slice(pos).match(TAG);
  if (!m || !/[^\d/]/.test(m[1])) return false;
  if (!silent) state.push("hashtag", "", 0).content = m[1];
  state.pos += m[0].length;
  return true;
}

const CALLOUT = /^\[!([\w-]+)\]([+-]?)[ \t]*(.*)(?:\n|$)/;

/** Turn `> [!type] Title` blockquotes into callout boxes; `[!type]-` and `+` ones fold. */
function callouts(state: StateCore) {
  const { tokens } = state;
  for (let i = 0; i + 2 < tokens.length; i++) {
    const inline = tokens[i + 2];
    if (tokens[i].type !== "blockquote_open" || tokens[i + 1].type !== "paragraph_open" || inline.type !== "inline") continue;
    const m = inline.content.match(CALLOUT);
    if (!m) continue;
    const [whole, kind, fold, title] = m;
    const type = kind.toLowerCase();
    const open = tokens[i];
    const close = tokens.slice(i).find((t) => t.type === "blockquote_close" && t.level === open.level)!;
    open.tag = close.tag = fold ? "details" : "div";
    open.attrSet("class", `callout callout-${type}`);
    if (fold === "+") open.attrSet("open", "");

    const titleTag = fold ? "summary" : "p";
    const titleOpen = new state.Token("paragraph_open", titleTag, 1);
    titleOpen.block = true;
    titleOpen.attrSet("class", "callout-title");
    const titleText = new state.Token("inline", "", 0);
    titleText.content = title.trim() || type[0].toUpperCase() + type.slice(1);
    titleText.children = [];
    const titleClose = new state.Token("paragraph_close", titleTag, -1);
    titleClose.block = true;

    inline.content = inline.content.slice(whole.length);
    // Without text after the title line, the title replaces the whole paragraph.
    tokens.splice(i + 1, inline.content ? 0 : 3, titleOpen, titleText, titleClose);
  }
}

const CHECKBOX = /^\[(.)\](?:\s+|$)/;

function checkboxes(state: StateCore) {
  const { tokens } = state;
  for (let i = 2; i < tokens.length; i++) {
    if (tokens[i].type !== "inline" || tokens[i - 1].type !== "paragraph_open" || tokens[i - 2].type !== "list_item_open") continue;
    const m = tokens[i].content.match(CHECKBOX);
    if (!m) continue;
    tokens[i].content = tokens[i].content.slice(m[0].length);
    tokens[i - 2].attrSet("class", "task");
    tokens[i - 2].meta = { done: m[1] !== " " };
  }
}

const md = new MarkdownIt({ html: false, linkify: true, breaks: true });
// "text" followed by "---" is a divider here, as it is for the editing tools
// (see markdown.ts), not a heading.
md.disable("lheading");
// Only link real URLs: otherwise a file name like "TODO.md" turns into a web address.
md.linkify.set({ fuzzyLink: false, fuzzyEmail: false });
md.inline.ruler.before("link", "wikilink", wikilink);
md.inline.ruler.push("hashtag", hashtag);
md.core.ruler.after("block", "callouts", callouts);
md.core.ruler.after("callouts", "checkboxes", checkboxes);

const rules = md.renderer.rules;
const context = (env: MdEnv | undefined) => env as unknown as RenderEnv;
const attr = (t: Token, name: string) => String(t.attrGet(name) ?? "");

rules.wikilink = (tokens, i, _opts, env) => {
  const { resolver, source } = context(env);
  const { linkpath, heading, name, label } = wikilinkParts(tokens[i].content);
  // Templates leave empty [[]] behind.
  if (!label) return "";
  const hash = heading && !heading.startsWith("^") ? "#" + headingId(heading) : "";
  if (!linkpath) return `<a href="${esc(hash)}">${esc(label)}</a>`;
  const path = resolver.resolve(linkpath, source);
  if (path) return `<a href="${esc(noteUrl(path) + hash)}">${esc(label)}</a>`;
  return `<a class="missing" href="${esc(searchUrl(`"${name}"`))}" title="No note with this name yet. Search for it instead.">${esc(label)}</a>`;
};

rules.hashtag = (tokens, i) => tagLink(tokens[i].content).text;

rules.heading_open = (tokens, i, _opts, env) => {
  const { ids } = context(env);
  const id = headingId(tokens[i + 1].content);
  const n = ids.get(id) ?? 0;
  ids.set(id, n + 1);
  return `<${tokens[i].tag} id="${esc(n ? `${id}-${n}` : id)}">`;
};

rules.list_item_open = (tokens, i, opts, _env, self) => {
  const li = self.renderToken(tokens, i, opts);
  const task = tokens[i].meta as { done: boolean } | null;
  if (!task) return li;
  return `${li}<input type="checkbox" disabled${task.done ? " checked" : ""} aria-label="${task.done ? "Done" : "Not done"}">`;
};

rules.table_open = () => `<div class="table"><table>`;
rules.table_close = () => `</table></div>`;

// Pages load nothing from other sites, so an image becomes a link to it.
rules.image = (tokens, i) => {
  const src = attr(tokens[i], "src");
  return `<a href="${esc(src)}" rel="noopener noreferrer" target="_blank">${esc(tokens[i].content || "image")}</a>`;
};

rules.link_open = (tokens, i, opts, env, self) => {
  const t: Token = tokens[i];
  const href = attr(t, "href");
  const { resolver, source } = context(env);
  if (/^[a-z][a-z\d+.-]*:|^\/\//i.test(href)) {
    t.attrSet("rel", "noopener noreferrer");
    t.attrSet("target", "_blank");
  } else {
    // [text](Other%20Note.md#Heading)
    const [file, hash = ""] = href.split("#");
    let path: string | null = null;
    try {
      path = file ? resolver.resolve(decodeURIComponent(file), source) : null;
      if (path || !file) t.attrSet("href", (path ? noteUrl(path) : "") + (hash ? "#" + headingId(decodeURIComponent(hash)) : ""));
    } catch {
      // Not valid percent-encoding: leave the link as written.
    }
  }
  return self.renderToken(tokens, i, opts);
};

export const tagLink = (tag: string): Html => raw(`<a class="tag" href="${esc(searchUrl("", tag))}">#${esc(tag)}</a>`);

export function renderMarkdown(text: string, source: string, resolver: LinkResolver): Html {
  return raw(md.render(text, { source, resolver, ids: new Map() } satisfies RenderEnv));
}

export function renderInline(text: string, source: string, resolver: LinkResolver): Html {
  return raw(md.renderInline(text, { source, resolver, ids: new Map() } satisfies RenderEnv));
}
