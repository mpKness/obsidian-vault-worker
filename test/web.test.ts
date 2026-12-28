// The web UI: sign-in, access checks, markdown rendering and each page.
import { env, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LinkResolver } from "../src/links";
import { readCard } from "../src/web/cards";
import { renderMarkdown } from "../src/web/render";
import { safeNext } from "../src/web/session";

const { VAULT, HISTORY, OAUTH_KV } = env as any as { VAULT: R2Bucket; HISTORY: R2Bucket; OAUTH_KV: KVNamespace };
const ORIGIN = "https://vault.test";
const ROOT = "Degrees of Horror";

const get = (path: string, headers: Record<string, string> = {}) =>
  (exports as any).default.fetch(new Request(ORIGIN + path, { headers, redirect: "manual" })) as Promise<Response>;

function stubGitHub(user: { login: string; id: number }) {
  const mock = vi.fn(async (input: RequestInfo | URL) =>
    Response.json(String(input).includes("access_token") ? { access_token: "gh" } : user),
  );
  vi.stubGlobal("fetch", mock);
  return mock;
}

const cookiesOf = (res: Response) => res.headers.getSetCookie().map((c) => c.split(";")[0]);

async function signIn(user = { login: "tester", id: 1 }, next = "/") {
  stubGitHub(user);
  const start = await get(`/login?next=${encodeURIComponent(next)}`);
  const state = new URL(start.headers.get("Location")!).searchParams.get("state")!;
  const done = await get(`/callback?code=ok&state=${state}`, { Cookie: cookiesOf(start)[0] });
  return { start, done, cookie: cookiesOf(done).find((c) => c.startsWith("__Host-vault_session=")) ?? "" };
}

afterEach(() => vi.unstubAllGlobals());

describe("sign-in", () => {
  it("shows only the sign-in page to visitors", async () => {
    await VAULT.put("Secret.md", "the butler did it");
    for (const path of ["/", "/characters", "/note/Secret.md", "/backlinks/Secret.md?fragment=1", "/search?q=butler"]) {
      const res = await get(path);
      expect(res.status, path).toBe(401);
      expect(await res.text()).not.toContain("the butler did it");
    }
  });

  it("signs in an allowed user and returns them to the page they asked for", async () => {
    const { start, done, cookie } = await signIn(undefined, "/note/Some%20Note.md");
    expect(new URL(start.headers.get("Location")!).searchParams.get("redirect_uri")).toBe(`${ORIGIN}/callback`);
    expect(done.status).toBe(302);
    expect(done.headers.get("Location")).toBe("/note/Some%20Note.md");
    for (const c of done.headers.getSetCookie()) expect(c).toMatch(/HttpOnly; Secure; SameSite=Lax/);
    expect((await get("/notes", { Cookie: cookie })).status).toBe(200);
  });

  it("stores only a hash of the session token", async () => {
    const { cookie } = await signIn();
    const { keys } = await OAUTH_KV.list({ prefix: "web_session:" });
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((k) => k.name.includes(cookie.split("=")[1]))).toBe(false);
  });

  it("refuses and logs a GitHub user who isn't on the allowlist", async () => {
    const { done, cookie } = await signIn({ login: "stranger", id: 999 });
    expect(done.status).toBe(403);
    expect(cookie).toBe("");
    const logged = await HISTORY.list({ prefix: "audit/", include: ["customMetadata"] });
    expect(logged.objects.map((o) => o.customMetadata?.e).join()).toContain("stranger");
  });

  it("refuses a callback whose state doesn't match this browser", async () => {
    const github = stubGitHub({ login: "tester", id: 1 });
    const start = await get("/login");
    expect((await get("/callback?code=ok&state=web.forged", { Cookie: cookiesOf(start)[0] })).status).toBe(400);
    expect((await get("/callback?code=ok&state=web.forged")).status).toBe(400);
    expect(github).not.toHaveBeenCalled();
  });

  it("re-checks the allowlist for sessions that already exist", async () => {
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode("old")))];
    const key = "web_session:" + hash.map((b) => b.toString(16).padStart(2, "0")).join("");
    await OAUTH_KV.put(key, JSON.stringify({ login: "removed", githubId: 999 }));
    expect((await get("/notes", { Cookie: "__Host-vault_session=old" })).status).toBe(401);
  });

  it("signs out only on a request from its own pages", async () => {
    const { cookie } = await signIn();
    const post = (Origin: string) =>
      (exports as any).default.fetch(new Request(`${ORIGIN}/logout`, { method: "POST", headers: { Cookie: cookie, Origin }, redirect: "manual" }));
    expect((await post("https://evil.test")).status).toBe(403);
    expect((await get("/notes", { Cookie: cookie })).status).toBe(200);
    expect((await post(ORIGIN)).status).toBe(303);
    expect((await get("/notes", { Cookie: cookie })).status).toBe(401);
  });

  it("never redirects to another site after sign-in", () => {
    expect(safeNext("/search?q=a")).toBe("/search?q=a");
    for (const bad of ["//evil.test", "/\\evil.test", "https://evil.test", "javascript:alert(1)", "", null]) expect(safeNext(bad)).toBe("/");
  });
});

describe("renderMarkdown", () => {
  const notes = ["People/Ada Vale.md", "Places/Old Mill.md"];
  const render = (text: string) => renderMarkdown(text, "People/Ada Vale.md", new LinkResolver(notes)).text;

  it("links wikilinks, with aliases, headings and table pipes", () => {
    expect(render("[[Old Mill]]")).toContain('<a href="/note/Places/Old%20Mill.md">Old Mill</a>');
    expect(render("[[Places/Old Mill.md#The Cellar|cellar]]")).toContain('<a href="/note/Places/Old%20Mill.md#h-the-cellar">cellar</a>');
    expect(render("| A |\n|---|\n| [[Old Mill\\|mill]] |")).toContain('<a href="/note/Places/Old%20Mill.md">mill</a>');
    expect(render("see [[Old Mill\\|mill]]")).toContain(">mill</a>");
  });

  it("marks links to notes that don't exist and drops empty ones", () => {
    expect(render("[[Nobody]]")).toContain('class="missing" href="/search?q=%22Nobody%22"');
    expect(render("before [[]] after")).toBe("<p>before  after</p>\n");
  });

  it("leaves links inside code alone", () => {
    expect(render("`[[Old Mill]]`")).toContain("<code>[[Old Mill]]</code>");
  });

  it("renders callouts, titled, untitled, empty and folded", () => {
    expect(render("> [!warning] GM Eyes\n> A **secret**")).toMatch(
      /<div class="callout callout-warning">\s*<p class="callout-title">GM Eyes<\/p>\s*<p>A <strong>secret<\/strong><\/p>\s*<\/div>/,
    );
    expect(render("> [!info]\n> x")).toContain('<p class="callout-title">Info</p>');
    expect(render("> [!warning] GM Only")).toMatch(/<div class="callout callout-warning">\s*<p class="callout-title">GM Only<\/p>\s*<\/div>/);
    expect(render("> [!tip]- More\n> x")).toMatch(/<details class="callout callout-tip">\s*<summary class="callout-title">More<\/summary>[\s\S]*<\/details>/);
    expect(render("> plain quote")).toContain("<blockquote>");
  });

  it("renders checkboxes and tags", () => {
    const out = render("- [ ] open\n- [x] shut\n- [ ] \n\n#npc/villain and #1");
    expect(out.match(/type="checkbox"/g)).toHaveLength(3);
    expect(out.match(/ checked/g)).toHaveLength(1);
    expect(out).toContain('href="/search?tag=npc%2Fvillain">#npc/villain</a> and #1');
  });

  it("treats --- under text as a divider and keeps line breaks", () => {
    expect(render("one\ntwo\n---")).toMatch(/<p>one<br>\s*two<\/p>\s*<hr>/);
  });

  it("does not let a note inject HTML or scripts", () => {
    expect(render('<script>alert(1)</script><img src=x onerror="x">')).not.toMatch(/<(script|img)/);
    expect(render("[x](javascript:alert(1))")).not.toContain("<a");
    expect(render('[[Nobody|<img src=x>"\'>]]')).not.toContain("<img");
    expect(render('> [!x] <b onclick="x">hi</b>')).not.toContain("<b ");
    expect(render("![pic](https://tracker.test/p.png)")).not.toContain("<img");
  });
});

describe("readCard", () => {
  it("reads callout facts, frontmatter and the stat table, skipping template text", () => {
    const card = readCard({
      path: "x/Ada Vale.md",
      content:
        "---\nplayer: Jo\nlast_seen: ''\n---\n# Ada\n\n> [!info] At a Glance\n> **Rank:** Novice | **XP:** 1\n> **Major:** \n> **Concept:** *(one sentence)*\n\n## Sheet\n\n| Attribute | Die | | Derived | Value |\n|---|---|-|---|---|\n| Agility | d6 | | Pace | 6 |\n| Smarts | d? | | Parry | |\n",
    });
    expect(Object.fromEntries(card.facts)).toEqual({ rank: "Novice", xp: "1", player: "Jo" });
    expect(card.attributes).toEqual([["Agility", "d6"]]);
    expect(card.derived).toEqual([["Pace", "6"]]);
  });
});

describe("readCard status", () => {
  it("prefers frontmatter over the callout", () => {
    const card = readCard({ path: "p.md", content: "---\nstatus: dormant\n---\n> [!info] Glance\n> **Status:** Active\n" });
    expect(card.facts.get("status")).toBe("dormant");
  });
});

describe("pages", () => {
  let cookie: string;
  const page = async (path: string) => {
    const res = await get(path, { Cookie: cookie });
    return { status: res.status, headers: res.headers, text: await res.text() };
  };

  beforeEach(async () => {
    ({ cookie } = await signIn());
    await VAULT.put(`${ROOT}/Dashboard.md`, "---\ncurrent_session: 1\n---\n# Campaign Dashboard\n\nParty: [[Ada Vale]]\n");
    await VAULT.put(`${ROOT}/TODO.md`, "## Prep\n- [ ] Draw the mill map\n- [x] Done thing\n");
    await VAULT.put(`${ROOT}/Player Wildcards/Ada Vale.md`, "---\nplayer: Jo\n---\n# Ada Vale\n\n## Sheet\n| Agility | d6 |\n\n## Notes\nfirst\n\n## Notes\nsecond\n");
    await VAULT.put(`${ROOT}/Extras/Townies/Old Tom.md`, "");
    await VAULT.put(`${ROOT}/Plots/The Mill.md`, "---\nstatus: dormant\n---\nAbout [[Ada Vale]]\n");
    await VAULT.put(`${ROOT}/Locations/Old Mill.md`, "A mill.\n");
    await VAULT.put(`${ROOT}/Session Notes/Session 2.md`, "---\nsession: 2\ntitle: Down the Well\nstatus: prep\n---\n# Two\n");
    await VAULT.put("Session Notes/Session 1 - Arrival.md", "# One\n");
  });

  it("dashboard shows the dashboard note, newest session, open to-dos and warnings", async () => {
    const { status, text } = await page("/");
    expect(status).toBe(200);
    expect(text).toContain("<h1>Campaign Dashboard</h1>");
    expect(text).toContain("Down the Well");
    expect(text).toContain("Draw the mill map");
    expect(text).not.toContain("Done thing");
    expect(text).toContain("Dashboard current_session is 1");
  });

  it("characters groups player characters and extras by folder", async () => {
    const { text } = await page("/characters");
    expect(text).toContain("Player characters");
    expect(text).toContain("Townies");
    expect(text).toContain("This note is empty.");
    expect(text).not.toContain("The Mill");
  });

  it("plots, world and sessions list their notes", async () => {
    expect((await page("/plots")).text).toMatch(/Dormant[\s\S]*The Mill/);
    const world = (await page("/world")).text;
    expect(world).toContain("Old Mill");
    expect(world).not.toContain("Ada Vale");
    expect((await page("/sessions")).text).toMatch(/Down the Well[\s\S]*Arrival/);
  });

  it("a note shows its properties, contents and body, with a strict CSP", async () => {
    const { text, headers } = await page(`/note/${encodeURIComponent(ROOT)}/Player%20Wildcards/Ada%20Vale.md`);
    expect(text).toContain("<dd>Jo</dd>");
    expect(text).toContain('href="#h-notes-1"');
    expect(text).toContain('<h2 id="h-notes-1">');
    expect(headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect(headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("backlinks lists the notes that link here", async () => {
    const { text } = await page(`/backlinks/${encodeURIComponent(ROOT)}/Player%20Wildcards/Ada%20Vale.md?fragment=1`);
    expect(text).toContain("The Mill");
    expect(text).toContain("Dashboard");
    expect(text).not.toContain("<html");
  });

  it("search highlights matches and escapes the query", async () => {
    expect((await page("/search?q=second")).text).toContain("<mark>second</mark>");
    expect((await page("/search?q=party")).text).toContain("<mark>Party</mark>: Ada Vale");
    expect((await page(`/search?q=${encodeURIComponent('"><script>x')}`)).text).not.toContain("<script>x");
    expect((await page("/search")).status).toBe(200);
  });

  it("gives a 404 page for missing notes, bad paths and unknown pages", async () => {
    for (const path of ["/note/Nope.md", "/note/..%2Fsecret.md", "/note/%E0%A4%A", "/note/image.png", "/nope"]) {
      expect((await page(path)).status, path).toBe(404);
    }
  });
});
