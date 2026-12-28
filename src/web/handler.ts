// Routes for the web UI: a read-only view of the vault for signed-in users.

import type { Env } from "../env";
import { vaultFor } from "../vault-env";
import { VaultError } from "../vault";
import { CSS, CSS_URL, JS, JS_URL } from "./assets";
import { html, type Html } from "./html";
import {
  allNotesPage,
  backlinksPage,
  charactersPage,
  dashboardPage,
  notePage,
  type Page,
  type PageContext,
  plotsPage,
  searchPage,
  sessionsPage,
  worldPage,
} from "./pages";
import { currentUser, finishLogin, isWebCallback, logout, safeNext, startLogin, type WebUser } from "./session";

export { isWebCallback };

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "same-origin",
  "Cache-Control": "private, no-store",
};

const NAV = [
  ["/", "Dashboard"],
  ["/characters", "Characters"],
  ["/plots", "Plots"],
  ["/sessions", "Sessions"],
  ["/world", "World"],
  ["/notes", "All notes"],
];

function respond(title: string, body: Html, status = 200): Response {
  const doc = html`<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title>
<link rel="stylesheet" href="${CSS_URL}"><script src="${JS_URL}" defer></script></head>
<body>${body}</body></html>`;
  return new Response(doc.text, { status, headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
}

function layout(page: Page, ctx: PageContext, user: WebUser, search: { q: string; tag: string }, status = 200): Response {
  return respond(
    `${page.title} · ${ctx.campaignRoot}`,
    html`<a class="skip" href="#main">Skip to content</a>
<header><a class="brand" href="/">${ctx.campaignRoot}</a>
<form action="/search" role="search"><input type="search" name="q" value="${search.q}" placeholder="Search notes" aria-label="Search notes">${search.tag && html`<input type="hidden" name="tag" value="${search.tag}">`}</form>
<nav aria-label="Main">${NAV.map(([href, label]) =>
      page.nav === href ? html`<a href="${href}" aria-current="page">${label}</a>` : html`<a href="${href}">${label}</a>`,
    )}</nav></header>
<main id="main">${page.body}</main>
<footer><form method="post" action="/logout">Signed in as ${user.login} <button>Sign out</button></form></footer>`,
    status,
  );
}

function signInPage(next: string, status: number, message?: string): Response {
  return respond(
    "Sign in",
    html`<main class="signin"><h1>Vault</h1>${message && html`<p role="alert">${message}</p>`}
<p><a class="button" href="/login?${new URLSearchParams({ next }).toString()}">Sign in with GitHub</a></p>
<p class="muted">To connect Claude instead, add <code>/mcp</code> on this host as a custom connector.</p></main>`,
    status,
  );
}

function asset(body: string, type: string): Response {
  return new Response(body, {
    headers: { "Content-Type": type, "Cache-Control": "public, max-age=31536000, immutable", "X-Content-Type-Options": "nosniff" },
  });
}

/** "/note/Some%20Folder/Note.md" → "Some Folder/Note.md" */
function pathAfter(url: URL, prefix: string): string | null {
  if (!url.pathname.startsWith(prefix)) return null;
  try {
    return decodeURIComponent(url.pathname.slice(prefix.length));
  } catch {
    return null;
  }
}

async function route(url: URL, ctx: PageContext): Promise<Page | null> {
  switch (url.pathname) {
    case "/":
      return dashboardPage(ctx);
    case "/characters":
      return charactersPage(ctx);
    case "/plots":
      return plotsPage(ctx);
    case "/sessions":
      return sessionsPage(ctx);
    case "/world":
      return worldPage(ctx);
    case "/notes":
      return allNotesPage(ctx);
    case "/search":
      return searchPage(ctx, url.searchParams.get("q") ?? "", url.searchParams.get("tag") ?? "");
  }
  const note = pathAfter(url, "/note/");
  return note ? notePage(ctx, note) : null;
}

export async function handleWeb(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/logout" && request.method === "POST") {
    if (request.headers.get("Origin") !== url.origin) return new Response("Forbidden", { status: 403 });
    return logout(request, env);
  }
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  if (url.pathname === "/ui/app.css") return asset(CSS, "text/css; charset=utf-8");
  if (url.pathname === "/ui/app.js") return asset(JS, "text/javascript; charset=utf-8");
  if (url.pathname === "/login") return startLogin(request, env);
  if (url.pathname === "/callback") {
    const result = await finishLogin(request, env);
    return result.ok ? result.response : signInPage("/", result.status, result.message);
  }

  const user = await currentUser(request, env);
  if (!user) return signInPage(safeNext(url.pathname + url.search), 401);

  const { vault, opts } = vaultFor(env);
  const ctx: PageContext = { vault, campaignRoot: opts.campaignRoot };
  const search = { q: url.searchParams.get("q") ?? "", tag: url.searchParams.get("tag") ?? "" };
  try {
    const linksTo = pathAfter(url, "/backlinks/");
    if (linksTo) {
      const page = await backlinksPage(ctx, linksTo);
      if (!url.searchParams.has("fragment")) return layout(page, ctx, user, search);
      return new Response(page.body.text, { headers: { ...SECURITY_HEADERS, "Content-Type": "text/html; charset=utf-8" } });
    }
    const page = await route(url, ctx);
    if (page) return layout(page, ctx, user, search);
  } catch (e) {
    if (!(e instanceof VaultError)) throw e;
    const page = { title: "Can't open that", body: html`<h1>Can't open that</h1><p>${e.message}</p><p><a href="/notes">See all notes</a></p>` };
    return layout(page, ctx, user, search, 404);
  }
  const missing = { title: "Page not found", body: html`<h1>Page not found</h1><p><a href="/">Back to the dashboard</a></p>` };
  return layout(missing, ctx, user, search, 404);
}
