// End-to-end tests: real MCP JSON-RPC calls into the Worker (without OAuth,
// via test/dev-entry.ts) against local R2 buckets.
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import SESSION_TEMPLATE from "./fixtures/Session.md.md?raw";
import { Vault } from "../src/vault";
import { AuditLog } from "../src/audit";

const VAULT = (env as any).VAULT as R2Bucket;
const HISTORY = (env as any).HISTORY as R2Bucket;
const ROOT = "Degrees of Horror";

let rpcId = 0;
async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await (exports as any).default.fetch("http://localhost:8799/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Host: "localhost",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } }),
  });
  const raw = await res.text();
  const line = raw.split("\n").find((l) => l.startsWith("data: ")) ?? raw;
  const msg = JSON.parse(line.replace(/^data: /, ""));
  if (msg.error) throw new Error(JSON.stringify(msg.error));
  const text: string = msg.result.content[0].text;
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  return { isError: !!msg.result.isError, data, text };
}

const put = (path: string, content: string) => VAULT.put(path, content);
const read = async (path: string) => (await VAULT.get(path))?.text();
/** Saved versions only (the history bucket also holds the audit log under audit/). */
const listVersions = async () => {
  const listed = await HISTORY.list();
  return { objects: listed.objects.filter((o) => !o.key.startsWith("audit/")) };
};

async function clearBuckets() {
  for (const b of [VAULT, HISTORY]) {
    const listed = await b.list();
    if (listed.objects.length) await b.delete(listed.objects.map((o) => o.key));
  }
}

beforeEach(clearBuckets);

describe("tool registration", () => {
  it("lists all tools", async () => {
    const res = await (exports as any).default.fetch("http://localhost:8799/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18", Host: "localhost" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const names = [...(await res.text()).matchAll(/"name":"([a-z_]+)"/g)].map((m) => m[1]);
    expect(names).toEqual(
      expect.arrayContaining([
        "list_notes",
        "get_note",
        "batch_get_notes",
        "search_notes",
        "get_backlinks",
        "create_note",
        "draft_note",
        "update_note",
        "set_frontmatter_key",
        "create_session_from_template",
        "get_campaign_state",
        "get_note_outline",
        "complete_todo",
        "add_todo",
        "list_versions",
        "get_version",
        "restore_version",
        "move_note",
        "rename_note",
        "promote_draft",
        "delete_note",
        "get_audit_log",
      ]),
    );
  });
});

describe("etags and if_match", () => {
  it("get_note and batch_get_notes return etags", async () => {
    await put("a.md", "# A\n");
    const one = await call("get_note", { path: "a.md" });
    expect(one.data).toMatchObject({ path: "a.md", content: "# A\n" });
    expect(one.data.etag).toMatch(/^[0-9a-f]{32}$/);
    const many = await call("batch_get_notes", { paths: ["a.md", "missing.md"] });
    expect(many.data[0].etag).toBe(one.data.etag);
    expect(many.data[1].error).toMatch(/not found/);
  });

  it("update_note rejects a stale etag and returns the current content", async () => {
    await put("n.md", "## Log\n\nfirst\n");
    const { data: before } = await call("get_note", { path: "n.md" });
    await put("n.md", "## Log\n\nedited on the phone\n");
    const res = await call("update_note", { path: "n.md", mode: "append_section", target: "Log", content: "from Claude", if_match: before.etag });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("conflict");
    expect(res.data.current_content).toBe("## Log\n\nedited on the phone\n");
    expect(await read("n.md")).toBe("## Log\n\nedited on the phone\n");

    const retry = await call("update_note", {
      path: "n.md",
      mode: "append_section",
      target: "Log",
      content: "from Claude",
      if_match: res.data.current_etag,
    });
    expect(retry.isError).toBe(false);
    expect(await read("n.md")).toBe("## Log\n\nedited on the phone\n\nfrom Claude\n");
    expect(retry.data.etag).not.toBe(res.data.current_etag);
    expect(retry.data.diff).toContain("+from Claude");
  });

  it("accepts quoted etags", async () => {
    await put("n.md", "x\n");
    const { data } = await call("get_note", { path: "n.md" });
    const res = await call("update_note", { path: "n.md", mode: "append", content: "y", if_match: `"${data.etag}"` });
    expect(res.isError).toBe(false);
  });

  it("saves the previous version to the history bucket", async () => {
    await put("n.md", "old\n");
    await call("update_note", { path: "n.md", mode: "append", content: "new" });
    const hist = await listVersions();
    expect(hist.objects).toHaveLength(1);
    expect(hist.objects[0].key).toMatch(/^n\.md@/);
    expect(await (await HISTORY.get(hist.objects[0].key))!.text()).toBe("old\n");
  });
});

describe("create_note", () => {
  // Regression: create_note failed silently on existing files.
  it("errors (and writes nothing) when the note exists", async () => {
    await put("n.md", "keep me\n");
    const res = await call("create_note", { path: "n.md", content: "replacement" });
    expect(res.isError).toBe(true);
    expect(res.data.message).toMatch(/already exists. Nothing was written/);
    expect(res.data.current_etag).toMatch(/^[0-9a-f]{32}$/);
    expect(await read("n.md")).toBe("keep me\n");
  });

  it("overwrites only with a matching if_match", async () => {
    await put("n.md", "v1\n");
    const { data } = await call("get_note", { path: "n.md" });
    const stale = await call("create_note", { path: "n.md", content: "v3", overwrite: true, if_match: "0".repeat(32) });
    expect(stale.isError).toBe(true);
    expect(stale.data.current_content).toBe("v1\n");
    const ok = await call("create_note", { path: "n.md", content: "v2\n", overwrite: true, if_match: data.etag });
    expect(ok.data).toMatchObject({ created: false });
    expect(await read("n.md")).toBe("v2\n");
  });

  it("requires overwrite when if_match is given", async () => {
    const res = await call("create_note", { path: "new.md", content: "x", if_match: "abc" });
    expect(res.text).toMatch(/pass overwrite: true/);
  });

  it("creates new notes and returns the etag", async () => {
    const res = await call("create_note", { path: `${ROOT}/Extras/New.md`, content: "# New\n" });
    expect(res.data).toMatchObject({ path: `${ROOT}/Extras/New.md`, created: true });
    expect(res.data.etag).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe("update_note", () => {
  // Regression: '---' in replacement content truncated the write (end to end).
  it("writes content containing --- and tables in full", async () => {
    await put("s.md", SESSION_TEMPLATE);
    const content = "| Element | What Happened |\n|---|---|\n| Head | Burned |\n\n---\n\nAfter the divider.";
    const res = await call("update_note", { path: "s.md", mode: "replace_section", target: "What Actually Happened", content });
    expect(res.isError).toBe(false);
    const out = (await read("s.md"))!;
    expect(out).toContain(content);
    expect(out).toContain("## GM Reflection");
    expect(out.length).toBeGreaterThan(SESSION_TEMPLATE.length - 100);
  });

  // Regression: replace_section on a '#' heading wiped everything below it (end to end).
  it("replace_section on a # heading keeps later sections", async () => {
    await put("s.md", SESSION_TEMPLATE);
    await call("update_note", { path: "s.md", mode: "replace_section", target: "PART ONE — PREP", content: "Prep." });
    const out = (await read("s.md"))!;
    expect(out).toContain("# PART TWO — CHRONICLE");
    expect(out).toContain("## GM Reflection");
  });

  // Regression: missing heading / empty file were silent no-ops.
  it("reports a missing heading with the heading list and leaves the note alone", async () => {
    await put("s.md", SESSION_TEMPLATE);
    const res = await call("update_note", { path: "s.md", mode: "replace_section", target: "Session Log", content: "x" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found[\s\S]*## The Goal/);
    expect(await read("s.md")).toBe(SESSION_TEMPLATE);
  });

  it("works on empty files with append, errors with section modes", async () => {
    await put("e.md", "");
    expect((await call("update_note", { path: "e.md", mode: "append_section", target: "X", content: "y" })).text).toMatch(/no headings/);
    await call("update_note", { path: "e.md", mode: "append", content: "## Log\n\nfirst" });
    expect(await read("e.md")).toBe("## Log\n\nfirst\n");
  });

  it("rejects paths outside the vault and non-markdown files", async () => {
    for (const path of ["../secret.md", "a/../../b.md", "C:/Users/x.md", "notes.txt"]) {
      const res = await call("update_note", { path, mode: "append", content: "x" });
      expect(res.isError, path).toBe(true);
    }
  });

  it("errors when the note doesn't exist", async () => {
    const res = await call("update_note", { path: "nope.md", mode: "append", content: "x" });
    expect(res.text).toMatch(/not found.*create_note/);
  });
});

describe("set_frontmatter_key", () => {
  const jackson = "---\ntags:\n  - npc\nstatus: active\nfirst_appeared: '[[Session 1 - Sweat Lodge]]'\naliases: Jackson Green\n---\n\n# 🎭 Jackson Green\n";

  it("sets a key and keeps the rest of the note byte-for-byte", async () => {
    await put("j.md", jackson);
    const { data } = await call("get_note", { path: "j.md" });
    const res = await call("set_frontmatter_key", { path: "j.md", key: "last_seen", value: "[[Session 4]]", if_match: data.etag });
    expect(res.data.frontmatter.last_seen).toBe("[[Session 4]]");
    expect(await read("j.md")).toBe(jackson.replace("aliases: Jackson Green\n", 'aliases: Jackson Green\nlast_seen: "[[Session 4]]"\n'));
  });

  it("writes arrays as lists and deletes with null", async () => {
    await put("j.md", jackson);
    await call("set_frontmatter_key", { path: "j.md", key: "aliases", value: ["Jackson Green", "[[Jackson]]"] });
    expect(await read("j.md")).toContain('aliases:\n  - Jackson Green\n  - "[[Jackson]]"\n---');
    await call("set_frontmatter_key", { path: "j.md", key: "aliases", value: null });
    expect(await read("j.md")).not.toContain("aliases");
  });

  it("creates frontmatter on a note without any", async () => {
    await put("p.md", "# Plain\n\nBody\n");
    await call("set_frontmatter_key", { path: "p.md", key: "status", value: "active" });
    expect(await read("p.md")).toBe("---\nstatus: active\n---\n\n# Plain\n\nBody\n");
  });

  // Regression: doubled YAML blocks.
  it("refuses to write when the body has a second YAML block", async () => {
    const nina = "---\ntags:\nstatus: active\n---\n---\ntags:\n  - npc\nstatus: active\n---\n\n# Nina\n";
    await put("nina.md", nina);
    const res = await call("set_frontmatter_key", { path: "nina.md", key: "status", value: "resolved" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/two YAML blocks/);
    expect(await read("nina.md")).toBe(nina);
  });

  it("refuses when key: value lines sit at the top of a note with no frontmatter", async () => {
    const text = "tags: npc\nstatus: active\n\n# Nina\n";
    await put("nina.md", text);
    const res = await call("set_frontmatter_key", { path: "nina.md", key: "status", value: "resolved" });
    expect(res.isError).toBe(true);
    expect(await read("nina.md")).toBe(text);
  });

  it("refuses an unterminated frontmatter block", async () => {
    await put("u.md", "---\ntags: x\n\n# T\n");
    const res = await call("set_frontmatter_key", { path: "u.md", key: "a", value: 1 });
    expect(res.text).toMatch(/never closed/);
  });
});

describe("create_session_from_template", () => {
  beforeEach(async () => {
    await put("Templates/Session.md.md", SESSION_TEMPLATE);
  });

  it("creates a filled-in session note", async () => {
    const res = await call("create_session_from_template", { session_number: 5, title: "Into the Roost", date: "Dec 6, 2026" });
    expect(res.isError).toBe(false);
    expect(res.data.path).toBe(`${ROOT}/Session Notes/Session 5 - Into the Roost.md`);
    const out = (await read(res.data.path))!;
    expect(out).toContain("session: 5\ntitle: Into the Roost\nreal_date: Dec 6, 2026\n");
    expect(out).toContain("# 📋 Session 5 — Into the Roost\n");
    expect(out).toContain("> **Real Date:** Dec 6, 2026\n");
    expect(out).not.toContain("{{");
    expect(out).toContain("# PART TWO — CHRONICLE");
  });

  it("omits the title cleanly when none is given", async () => {
    const res = await call("create_session_from_template", { session_number: 6 });
    expect(res.data.path).toBe(`${ROOT}/Session Notes/Session 6.md`);
    const out = (await read(res.data.path))!;
    expect(out).toContain("# 📋 Session 6\n");
    expect(out).toContain('title: ""');
  });

  it("strips characters Obsidian can't use in file names", async () => {
    const res = await call("create_session_from_template", { session_number: 7, title: 'What/Was "That"?' });
    expect(res.data.path).toBe(`${ROOT}/Session Notes/Session 7 - WhatWas That.md`);
  });

  it("refuses when that session number exists in either folder", async () => {
    await put("Session Notes/Session 5 - Old.md", "x");
    const res = await call("create_session_from_template", { session_number: 5, title: "New" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/already exists: Session Notes\/Session 5 - Old.md/);
    expect(await VAULT.head(`${ROOT}/Session Notes/Session 5 - New.md`)).toBeNull();
  });

  it("falls back to Session.md and to a 'date' key", async () => {
    await VAULT.delete("Templates/Session.md.md");
    await put("Templates/Session.md", "---\nsession: 0\ndate: \"\"\n---\n\n# Session {{NUMBER}} — {{TITLE}}\n");
    const res = await call("create_session_from_template", { session_number: 8, date: "Jan 1" });
    expect(await read(res.data.path)).toBe("---\nsession: 8\ndate: Jan 1\n---\n\n# Session 8\n");
  });

  it("errors when no template exists", async () => {
    await VAULT.delete("Templates/Session.md.md");
    expect((await call("create_session_from_template", { session_number: 9 })).text).toMatch(/template not found/);
  });
});

describe("get_campaign_state", () => {
  it("summarises the campaign and flags problems", async () => {
    await put(`${ROOT}/Dashboard.md`, "---\ncurrent_session: 3\n---\n\n# Dashboard\n");
    await put(
      `${ROOT}/TODO.md`,
      "# TODO\n\n## Vault Housekeeping\n\n- [ ] Fix Nina.md\n- [x] Done thing\n\n## Session Prep\n\n- [ ] Pick a crossroads\n",
    );
    await put("Session Notes/Session 1 - Sweat Lodge.md", "---\nsession: 1\nstatus: done\n---\n\n# Session 1\n");
    await put("Session Notes/Session 4 -.md", "---\nsession: 4\n---\n\n# 📋 Session 4 — \n");
    await put(`${ROOT}/Session Notes/Session 4.md`, "---\nsession: 4\ntitle: The Head Rolls at Midnight\nstatus: prep\n---\n\n# Session 4\n\nLots of prep here.\n");
    await put(`${ROOT}/Player Wildcards/Willie Greenhorn.md`, "---\nplayer: Sara\nrank: Novice\n---\n\n# 🎓 {{CHARACTER NAME}}\n");
    await put(`${ROOT}/Plots/Cool Voodoo.md`, "---\nstatus: active\n---\n\n# 🧵 Cool Voodoo\n");
    await put(`${ROOT}/NPC Wildcards/Nina.md`, "---\nstatus: active\n---\n\n# 🎭 Nina\n");

    const { data } = await call("get_campaign_state");
    expect(data.dashboard.frontmatter.current_session).toBe(3);
    expect(data.todo.open_items).toEqual([
      { section: "Vault Housekeeping", item: "Fix Nina.md" },
      { section: "Session Prep", item: "Pick a crossroads" },
    ]);
    expect(data.latest_session).toMatchObject({ path: `${ROOT}/Session Notes/Session 4.md`, number: 4, title: "The Head Rolls at Midnight" });
    expect(data.latest_session.content).toContain("Lots of prep here.");
    expect(data.sessions.map((s: any) => s.number)).toEqual([1, 4, 4]);
    expect(data.player_wildcards[0]).toMatchObject({ title: "🎓 {{CHARACTER NAME}}", frontmatter: { player: "Sara" } });
    expect(data.plots[0].frontmatter.status).toBe("active");
    expect(data.npc_wildcards[0].title).toBe("🎭 Nina");
    const w = data.warnings.join("\n");
    expect(w).toMatch(/Duplicate notes for session 4/);
    expect(w).toMatch(/Dashboard current_session is 3; the newest session note is 4/);
    expect(w).toMatch(/Willie Greenhorn.md: has unfilled template placeholders/);
  });

  it("brief mode leaves out note bodies but keeps the essentials", async () => {
    await put(`${ROOT}/Dashboard.md`, "---\ncurrent_session: 7\n---\n\n# Dashboard\n\nA long dashboard body.\n");
    await put(`${ROOT}/TODO.md`, "# TODO\n\n## Prep\n\n- [ ] Stat the ghoul\n- [x] Old\n");
    for (let n = 1; n <= 7; n++) {
      await put(`${ROOT}/Session Notes/Session ${n}.md`, `---\nsession: ${n}\nstatus: done\n---\n\n# Session ${n}\n\n## Recap\n\nSecret recap ${n}.\n\n## Log\n\n- stuff\n`);
    }
    await put(`${ROOT}/Player Wildcards/Willie.md`, "---\nplayer: Sara\nrank: Novice\n---\n\n# Willie\n");
    await put(`${ROOT}/Plots/Voodoo.md`, "---\nstatus: active\nhooks: lots\n---\n\n# Voodoo\n");
    await put(`${ROOT}/NPC Wildcards/Nina.md`, "# Nina\n\n{{unfilled}}\n");

    const { data, text } = await call("get_campaign_state", { brief: true });
    expect(data.brief).toBe(true);
    expect(text).not.toContain("Secret recap");
    expect(text).not.toContain("A long dashboard body");
    expect(data.dashboard).toMatchObject({ path: `${ROOT}/Dashboard.md`, frontmatter: { current_session: 7 } });
    expect(data.dashboard.content).toBeUndefined();
    expect(data.todo).toMatchObject({ open_count: 1, open_items: [{ section: "Prep", item: "Stat the ghoul" }] });
    expect(data.todo.content).toBeUndefined();
    expect(data.latest_session).toMatchObject({ number: 7, status: "done" });
    expect(data.latest_session.etag).toMatch(/^[0-9a-f]{32}$/);
    expect(data.latest_session.headings).toEqual([
      { level: 1, text: "Session 7" },
      { level: 2, text: "Recap" },
      { level: 2, text: "Log" },
    ]);
    expect(data.session_count).toBe(7);
    expect(data.recent_sessions.map((s: any) => s.number)).toEqual([3, 4, 5, 6, 7]);
    expect(data.player_wildcards).toEqual([{ path: `${ROOT}/Player Wildcards/Willie.md`, title: "Willie", player: "Sara" }]);
    expect(data.plots).toEqual([{ path: `${ROOT}/Plots/Voodoo.md`, title: "Voodoo", status: "active" }]);
    expect(data.npc_wildcards).toEqual([{ path: `${ROOT}/NPC Wildcards/Nina.md`, title: "Nina" }]);
    expect(data.warnings.join("\n")).toMatch(/Nina.md: has unfilled template placeholders/);

    const full = await call("get_campaign_state", { brief: false });
    expect(full.data.latest_session.content).toContain("Secret recap 7");
    expect(full.data.sessions).toHaveLength(7);
    expect(full.data.sessions[0].headings).toBeUndefined();
  });

  it("copes with an empty vault", async () => {
    const { data, isError } = await call("get_campaign_state");
    expect(isError).toBe(false);
    expect(data.latest_session).toBeNull();
    const brief = await call("get_campaign_state", { brief: true });
    expect(brief.isError).toBe(false);
    expect(brief.data).toMatchObject({ dashboard: null, todo: null, latest_session: null, session_count: 0, recent_sessions: [] });
    expect(data.warnings).toEqual(expect.arrayContaining([`${ROOT}/Dashboard.md not found`]));
  });
});

describe("get_note section / get_note_outline", () => {
  const note = "---\nstatus: draft\n---\n# S1\n\n## Recap\n\nold news\n\n## Log\n\n- one\n- two\n";

  it("reads one section with the whole note's etag", async () => {
    await put("s.md", note);
    const full = await call("get_note", { path: "s.md" });
    const sec = await call("get_note", { path: "s.md", section: "Log" });
    expect(sec.data).toMatchObject({ path: "s.md", section: "Log", level: 2, content: "## Log\n\n- one\n- two\n" });
    expect(sec.data.etag).toBe(full.data.etag);
    const edit = await call("update_note", { path: "s.md", mode: "append_section", target: "Log", content: "- three", if_match: sec.data.etag });
    expect(edit.isError).toBe(false);
  });

  it("errors on a missing section", async () => {
    await put("s.md", note);
    const res = await call("get_note", { path: "s.md", section: "Nope" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/s\.md: Heading "Nope" not found/);
  });

  it("returns frontmatter and headings without the body", async () => {
    await put("s.md", note);
    const res = await call("get_note_outline", { path: "s.md" });
    expect(res.data).toMatchObject({ path: "s.md", lines: 13, frontmatter: { status: "draft" } });
    expect(res.data.headings).toEqual([
      { level: 1, text: "S1", line: 4, section_lines: 10 },
      { level: 2, text: "Recap", line: 6, section_lines: 4 },
      { level: 2, text: "Log", line: 10, section_lines: 4 },
    ]);
    expect(res.text).not.toContain("old news");
  });
});

describe("complete_todo / add_todo", () => {
  const todo = "# TODO\n\n## Prep\n\n- [ ] Print the map\n- [ ] Write Nina's lines\n\n## Later\n\n- [ ] Print the map\n";

  it("checks an item in the campaign TODO by default", async () => {
    await put(`${ROOT}/TODO.md`, todo);
    const res = await call("complete_todo", { item: "nina" });
    expect(res.data).toMatchObject({ path: `${ROOT}/TODO.md`, changed: true, item: "Write Nina's lines", done: true, line: 6 });
    expect(await read(`${ROOT}/TODO.md`)).toContain("- [x] Write Nina's lines");
    expect((await listVersions()).objects).toHaveLength(1);
  });

  it("refuses an ambiguous item without writing", async () => {
    await put(`${ROOT}/TODO.md`, todo);
    const res = await call("complete_todo", { item: "print" });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/matches 2 items/);
    expect(await read(`${ROOT}/TODO.md`)).toBe(todo);
  });

  it("uses section, unchecks, and reports no-ops", async () => {
    await put("t.md", todo);
    await call("complete_todo", { path: "t.md", item: "Print the map", section: "Later" });
    expect(await read("t.md")).toBe(todo.replace(/- \[ \] Print the map\n$/, "- [x] Print the map\n"));
    const again = await call("complete_todo", { path: "t.md", item: "Print the map", section: "Later" });
    expect(again.data).toMatchObject({ changed: false, note: "already checked" });
    const undo = await call("complete_todo", { path: "t.md", item: "Print the map", section: "Later", done: false });
    expect(undo.data.changed).toBe(true);
    expect(await read("t.md")).toBe(todo);
  });

  it("honours if_match", async () => {
    await put("t.md", todo);
    const res = await call("complete_todo", { path: "t.md", item: "nina", if_match: "0".repeat(32) });
    expect(res.isError).toBe(true);
    expect(res.data.error).toBe("conflict");
  });

  it("adds items after the section's last item", async () => {
    await put(`${ROOT}/TODO.md`, todo);
    const res = await call("add_todo", { items: ["Charge tablet", "Snacks"], section: "Prep" });
    expect(res.data.changed).toBe(true);
    expect(res.data.diff).toContain("+- [ ] Snacks");
    expect(await read(`${ROOT}/TODO.md`)).toBe(
      "# TODO\n\n## Prep\n\n- [ ] Print the map\n- [ ] Write Nina's lines\n- [ ] Charge tablet\n- [ ] Snacks\n\n## Later\n\n- [ ] Print the map\n",
    );
  });

  it("errors when the TODO note doesn't exist", async () => {
    const res = await call("add_todo", { items: ["x"] });
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/not found/);
  });
});

describe("list_versions / get_version / restore_version", () => {
  async function makeHistory() {
    await put("h.md", "v1\n");
    await call("update_note", { path: "h.md", mode: "append", content: "v2" });
    await new Promise((r) => setTimeout(r, 5));
    await call("update_note", { path: "h.md", mode: "append", content: "v3" });
  }

  it("lists versions newest first", async () => {
    await makeHistory();
    const res = await call("list_versions", { path: "h.md" });
    expect(res.data.total).toBe(2);
    expect(res.data.versions).toHaveLength(2);
    expect(res.data.versions[0].version > res.data.versions[1].version).toBe(true);
    expect(res.data.versions[0].saved_at).toMatch(/^\d{4}-\d\d-\d\dT/);
    const one = await call("list_versions", { path: "h.md", limit: 1 });
    expect(one.data).toMatchObject({ total: 2 });
    expect(one.data.versions).toHaveLength(1);
  });

  it("doesn't mix up notes whose names share a prefix", async () => {
    await makeHistory();
    await put("h.md.md", "x\n");
    await call("update_note", { path: "h.md.md", mode: "append", content: "y" });
    expect((await call("list_versions", { path: "h.md" })).data.total).toBe(2);
    expect((await call("list_versions", { path: "h.md.md" })).data.total).toBe(1);
  });

  it("reads a version by id or 'latest'", async () => {
    await makeHistory();
    const { data } = await call("list_versions", { path: "h.md" });
    const oldest = await call("get_version", { path: "h.md", version: data.versions[1].version });
    expect(oldest.data.content).toBe("v1\n");
    const latest = await call("get_version", { path: "h.md", version: "latest" });
    expect(latest.data).toMatchObject({ version: data.versions[0].version, content: "v1\n\nv2\n" });
    const missing = await call("get_version", { path: "h.md", version: "2001-01-01T00:00:00.000Z" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/list_versions/);
  });

  it("restores a version and saves the replaced content", async () => {
    await makeHistory();
    const { data } = await call("list_versions", { path: "h.md" });
    const cur = await call("get_note", { path: "h.md" });
    const res = await call("restore_version", { path: "h.md", version: data.versions[1].version, if_match: cur.data.etag });
    expect(res.data).toMatchObject({ changed: true, restored_from: data.versions[1].version });
    expect(await read("h.md")).toBe("v1\n");
    const after = await call("get_version", { path: "h.md", version: "latest" });
    expect(after.data.content).toBe("v1\n\nv2\n\nv3\n");
    const noop = await call("restore_version", { path: "h.md", version: data.versions[1].version });
    expect(noop.data.changed).toBe(false);
  });

  it("refuses a stale if_match and recreates deleted notes", async () => {
    await makeHistory();
    const stale = await call("restore_version", { path: "h.md", version: "latest", if_match: "0".repeat(32) });
    expect(stale.data.error).toBe("conflict");
    expect(await read("h.md")).toBe("v1\n\nv2\n\nv3\n");
    await VAULT.delete("h.md");
    const back = await call("restore_version", { path: "h.md", version: "latest" });
    expect(back.data).toMatchObject({ created: true, changed: true });
    expect(await read("h.md")).toBe("v1\n\nv2\n");
  });

  it("rejects unsafe paths", async () => {
    const res = await call("list_versions", { path: "../x.md" });
    expect(res.isError).toBe(true);
  });
});

describe("move_note / rename_note", () => {
  const NINA = `${ROOT}/NPC Wildcards/Nina.md`;

  it("moves a note, rewrites links to it, and keeps a copy under the old path", async () => {
    await put(NINA, "# Nina\n\nSee [[Nina#Stats]].\n");
    await put(`${ROOT}/Session Notes/Session 3.md`, "Met [[Nina]] and [[NPC Wildcards/Nina|her]].\n\n```\n[[Nina]]\n```\n");
    await put(`${ROOT}/Plots/Mill.md`, "No links here.\n");
    const { data: before } = await call("get_note", { path: NINA });

    const res = await call("move_note", { from: NINA, to: `${ROOT}/NPC Wildcards/Nina Blackwood.md`, if_match: before.etag });
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({ from: NINA, to: `${ROOT}/NPC Wildcards/Nina Blackwood.md`, replaced_existing: false });
    expect(await read(NINA)).toBeUndefined();
    expect(await read(`${ROOT}/NPC Wildcards/Nina Blackwood.md`)).toBe("# Nina\n\nSee [[Nina Blackwood#Stats]].\n");
    expect(await read(`${ROOT}/Session Notes/Session 3.md`)).toBe(
      `Met [[Nina Blackwood]] and [[${ROOT}/NPC Wildcards/Nina Blackwood|her]].\n\n\`\`\`\n[[Nina]]\n\`\`\`\n`,
    );
    expect(res.data.links.updated).toEqual([
      { path: `${ROOT}/NPC Wildcards/Nina Blackwood.md`, links: 1 },
      { path: `${ROOT}/Session Notes/Session 3.md`, links: 2 },
    ]);

    // Undo: the old path has the original content in history, and so does the edited session note.
    const old = await call("get_version", { path: NINA, version: "latest" });
    expect(old.data.content).toBe("# Nina\n\nSee [[Nina#Stats]].\n");
    expect((await call("list_versions", { path: `${ROOT}/Session Notes/Session 3.md` })).data.total).toBe(1);
  });

  it("can skip link updates", async () => {
    await put("a.md", "x\n");
    await put("b.md", "[[a]]\n");
    const res = await call("move_note", { from: "a.md", to: "c.md", update_links: false });
    expect(res.data.links).toMatch(/not updated/);
    expect(await read("b.md")).toBe("[[a]]\n");
  });

  it("refuses to replace an existing note unless overwrite, and saves what it replaces", async () => {
    await put("a.md", "new\n");
    await put("b.md", "old\n");
    const res = await call("move_note", { from: "a.md", to: "b.md" });
    expect(res.data.error).toBe("conflict");
    expect(res.data.message).toMatch(/already exists. Nothing was moved/);
    expect(await read("a.md")).toBe("new\n");

    const stale = await call("move_note", { from: "a.md", to: "b.md", overwrite: true, target_if_match: "0".repeat(32) });
    expect(stale.data.error).toBe("conflict");
    expect(await read("b.md")).toBe("old\n");

    const ok = await call("move_note", { from: "a.md", to: "b.md", overwrite: true, target_if_match: res.data.current_etag });
    expect(ok.data).toMatchObject({ replaced_existing: true });
    expect(ok.data.replaced_version_saved_as).toMatch(/^b\.md@/);
    expect(await read("b.md")).toBe("new\n");
    expect(await read("a.md")).toBeUndefined();
    expect((await call("get_version", { path: "b.md", version: "latest" })).data.content).toBe("old\n");
  });

  it("refuses a stale if_match, a letter-case clash and link-breaking names", async () => {
    await put("a.md", "x\n");
    await put("Folder/Nina.md", "y\n");
    expect((await call("move_note", { from: "a.md", to: "b.md", if_match: "0".repeat(32) })).data.error).toBe("conflict");
    expect((await call("move_note", { from: "a.md", to: "Folder/nina.md" })).text).toMatch(/only in letter case/);
    expect((await call("move_note", { from: "a.md", to: "a#1.md" })).text).toMatch(/can't contain/);
    expect((await call("move_note", { from: "a.md", to: "a.md" })).text).toMatch(/already at that path/);
    expect((await call("move_note", { from: "missing.md", to: "b.md" })).text).toMatch(/not found/);
    expect(await read("a.md")).toBe("x\n");
  });

  it("rename_note keeps the folder", async () => {
    await put(`${ROOT}/Plots/Mill.md`, "x\n");
    const res = await call("rename_note", { path: `${ROOT}/Plots/Mill.md`, new_name: "The Old Mill" });
    expect(res.data.to).toBe(`${ROOT}/Plots/The Old Mill.md`);
    expect(await read(`${ROOT}/Plots/The Old Mill.md`)).toBe("x\n");
    expect((await call("rename_note", { path: `${ROOT}/Plots/The Old Mill.md`, new_name: "Elsewhere/Mill" })).text).toMatch(/move_note/);
  });
});

describe("promote_draft", () => {
  it("moves a draft to the path it was drafted for", async () => {
    await call("draft_note", { path: "NPCs/New.md", content: "# New\n" });
    const res = await call("promote_draft", { path: "NPCs/New.md" });
    expect(res.data).toMatchObject({ from: "_Staging/NPCs/New.md", to: "NPCs/New.md" });
    expect(await read("NPCs/New.md")).toBe("# New\n");
    expect(await read("_Staging/NPCs/New.md")).toBeUndefined();
  });

  it("accepts the staging prefix and a custom destination, and refuses staging as the destination", async () => {
    await put("_Staging/x.md", "x\n");
    expect((await call("promote_draft", { path: "_Staging/x.md", to: "_Staging/y.md" })).text).toMatch(/outside _Staging/);
    const res = await call("promote_draft", { path: "_Staging/x.md", to: `${ROOT}/Plots/X.md` });
    expect(res.data.to).toBe(`${ROOT}/Plots/X.md`);
  });

  it("works when direct writes are limited to some folders, and only updates links it may write", async () => {
    const vault = new Vault({
      bucket: VAULT,
      history: HISTORY,
      prefix: "",
      readAllow: [],
      writeAllow: [`${ROOT}/NPC Wildcards`],
      stagingPrefix: "_Staging",
      maxFileBytes: 1 << 20,
      campaignRoot: ROOT,
      templatesDir: "Templates",
    });
    await put("_Staging/Nina.md", "x\n");
    await put(`${ROOT}/NPC Wildcards/Bob.md`, "[[_Staging/Nina]]\n");
    await put("Locked.md", "[[_Staging/Nina]]\n");
    const res: any = await vault.promoteDraft("Nina.md", `${ROOT}/NPC Wildcards/Nina.md`, { updateLinks: true });
    expect(res.links.updated).toEqual([{ path: `${ROOT}/NPC Wildcards/Bob.md`, links: 1 }]);
    expect(res.links.not_updated_outside_write_folders).toEqual(["Locked.md"]);
    expect(await read(`${ROOT}/NPC Wildcards/Bob.md`)).toBe(`[[${ROOT}/NPC Wildcards/Nina]]\n`);
    await expect(vault.promoteDraft("Nina.md", "Elsewhere/Nina.md")).rejects.toThrow(/only allowed under/);
  });
});

describe("delete_note", () => {
  it("deletes after saving to history, and restore_version brings it back", async () => {
    await put("d.md", "bye\n");
    const { data } = await call("get_note", { path: "d.md" });
    const res = await call("delete_note", { path: "d.md", if_match: data.etag });
    expect(res.data).toMatchObject({ path: "d.md", deleted: true });
    expect(res.data.saved_as).toMatch(/^d\.md@/);
    expect(await read("d.md")).toBeUndefined();
    await call("restore_version", { path: "d.md", version: "latest" });
    expect(await read("d.md")).toBe("bye\n");
  });

  it("refuses a stale if_match and missing notes", async () => {
    await put("d.md", "x\n");
    expect((await call("delete_note", { path: "d.md", if_match: "0".repeat(32) })).data.error).toBe("conflict");
    expect(await read("d.md")).toBe("x\n");
    expect((await call("delete_note", { path: "nope.md" })).text).toMatch(/not found/);
  });

  it("refuses to delete without a history bucket", async () => {
    const vault = new Vault({
      bucket: VAULT,
      prefix: "",
      readAllow: [],
      writeAllow: ["*"],
      stagingPrefix: "_Staging",
      maxFileBytes: 1 << 20,
      campaignRoot: ROOT,
      templatesDir: "Templates",
    });
    await put("d.md", "x\n");
    await expect(vault.delete("d.md")).rejects.toThrow(/history isn't enabled/);
    expect(await read("d.md")).toBe("x\n");
  });
});

describe("search_notes", () => {
  beforeEach(async () => {
    await put(`${ROOT}/NPC Wildcards/Nina.md`, "---\ntags: [npc/villain]\naliases: [The Widow]\n---\n# Nina\n\nRuns the mill.\n");
    await put(`${ROOT}/Session Notes/Session 3.md`, "# Session 3\n\n## Recap\nNina showed us the red door at the mill.\n");
    await put(`${ROOT}/Plots/Mill.md`, "# The Mill\n\nA red barn door. #location\n");
  });

  it("ranks, requires all words and returns snippets with headings", async () => {
    const { data } = await call("search_notes", { q: "nina mill" });
    expect(data.hits.map((h: any) => h.path)).toEqual([`${ROOT}/NPC Wildcards/Nina.md`, `${ROOT}/Session Notes/Session 3.md`]);
    expect(data.hits[1].snippets).toEqual([{ line: 4, heading: "Recap", text: "Nina showed us the red door at the mill." }]);
    expect(data.hits[0].tags).toEqual(["npc/villain"]);
  });

  it("supports phrases, exclusions, aliases and tags", async () => {
    expect((await call("search_notes", { q: '"red door"' })).data.hits.map((h: any) => h.path)).toEqual([`${ROOT}/Session Notes/Session 3.md`]);
    expect((await call("search_notes", { q: "mill -nina" })).data.hits.map((h: any) => h.path)).toEqual([`${ROOT}/Plots/Mill.md`]);
    expect((await call("search_notes", { q: "widow" })).data.hits[0]).toMatchObject({ path: `${ROOT}/NPC Wildcards/Nina.md`, matched_in: ["alias", "content", "frontmatter"] });
    expect((await call("search_notes", { tag: "#npc" })).data.hits.map((h: any) => h.path)).toEqual([`${ROOT}/NPC Wildcards/Nina.md`]);
    expect((await call("search_notes", { q: "red", tag: "location" })).data.total_matches).toBe(1);
  });

  it("errors on an empty query and respects folder and limit", async () => {
    expect((await call("search_notes", { q: "-nina" })).isError).toBe(true);
    expect((await call("search_notes", {})).isError).toBe(true);
    expect((await call("search_notes", { q: "mill", folder: `${ROOT}/Plots` })).data.total_matches).toBe(1);
    const limited = (await call("search_notes", { q: "mill", limit: 1 })).data;
    expect(limited).toMatchObject({ total_matches: 3, count: 1 });
  });
});

describe("get_backlinks", () => {
  const NINA = `${ROOT}/NPC Wildcards/Nina.md`;
  beforeEach(async () => {
    await put(NINA, "---\naliases: [The Widow]\n---\n# Nina\nSee [[#Stats]] and [[Nina]].\n");
    await put(`${ROOT}/Session Notes/Session 3.md`, "# Session 3\n## Recap\nMet [[Nina|her]] and ![[NPC Wildcards/Nina#Stats]].\n```\n[[Nina]]\n```\n");
    await put(`${ROOT}/Plots/Mill.md`, "---\nnpc: \"[[Nina]]\"\n---\nSee [her](../NPC%20Wildcards/Nina.md).\n");
    await put(`${ROOT}/Plots/Widow.md`, "The Widow was seen near the mill. Nina too.\n");
    await put(`Archive/Very Old Campaigns/Unused/Nina.md`, "A different Nina.\n");
    await put(`Archive/Very Old Campaigns/Unused/Notes.md`, "[[Nina]] here means the other one.\n");
  });

  it("lists linking notes with line, heading and context, resolving like Obsidian", async () => {
    const { data } = await call("get_backlinks", { path: NINA });
    expect(data).toMatchObject({ path: NINA, exists: true, linking_notes: 2, total_links: 4 });
    expect(data.backlinks).toEqual([
      {
        path: `${ROOT}/Plots/Mill.md`,
        count: 2,
        links: [
          { line: 2, heading: "(frontmatter)", link: "[[Nina]]", context: 'npc: "[[Nina]]"' },
          { line: 4, heading: null, link: "[her](../NPC%20Wildcards/Nina.md)", context: "See [her](../NPC%20Wildcards/Nina.md)." },
        ],
      },
      {
        path: `${ROOT}/Session Notes/Session 3.md`,
        count: 2,
        links: [
          { line: 3, heading: "Recap", link: "[[Nina|her]]", context: "Met [[Nina|her]] and ![[NPC Wildcards/Nina#Stats]]." },
          { line: 3, heading: "Recap", link: "![[NPC Wildcards/Nina#Stats]]", embed: true, context: "Met [[Nina|her]] and ![[NPC Wildcards/Nina#Stats]]." },
        ],
      },
    ]);
    expect(data.unlinked_mentions).toBeUndefined();
  });

  it("finds unlinked mentions of the name and aliases", async () => {
    const { data } = await call("get_backlinks", { path: NINA, include_unlinked: true });
    expect(data.aliases).toEqual(["The Widow"]);
    expect(data.unlinked_mentions.map((m: any) => m.path)).toEqual([`Archive/Very Old Campaigns/Unused/Nina.md`, `${ROOT}/Plots/Widow.md`]);
  });

  it("works for a note that doesn't exist yet, and with folder", async () => {
    await put(`${ROOT}/Plots/Hooks.md`, "Find [[The Lighthouse]].\n");
    const { data } = await call("get_backlinks", { path: `${ROOT}/Places/The Lighthouse.md` });
    expect(data).toMatchObject({ exists: false, linking_notes: 1 });
    expect((await call("get_backlinks", { path: NINA, folder: `${ROOT}/Plots` })).data.linking_notes).toBe(1);
    expect((await call("get_backlinks", { path: "../x.md" })).isError).toBe(true);
  });
});

describe("audit log", () => {
  it("records who called which tool, without note bodies", async () => {
    await call("create_note", { path: "a.md", content: "secret plans\n" });
    await call("get_note", { path: "a.md" });
    const { data } = await call("get_audit_log", {});
    expect(data.level).toBe("all");
    expect(data.entries.map((e: any) => e.tool)).toEqual(["get_note", "create_note"]);
    const [read, write] = data.entries;
    expect(write).toMatchObject({
      login: "tester",
      github_id: 1,
      tool: "create_note",
      kind: "write",
      ok: true,
      args: { path: "a.md", content_bytes: 13 },
      result: { path: "a.md", created: true },
    });
    expect(JSON.stringify(write)).not.toContain("secret plans");
    expect(read).toMatchObject({ tool: "get_note", kind: "read", ok: true, args: { path: "a.md" } });
    expect(read.result).toBeUndefined();
    expect(Date.parse(write.at)).toBeLessThanOrEqual(Date.parse(read.at));
  });

  it("records failures with the error", async () => {
    await put("a.md", "x\n");
    await call("create_note", { path: "a.md", content: "y" });
    const { data } = await call("get_audit_log", { errors_only: true });
    expect(data.entries).toHaveLength(1);
    expect(data.entries[0]).toMatchObject({ tool: "create_note", ok: false });
    expect(data.entries[0].error).toMatch(/already exists/);
  });

  it("keeps where history saved the old copy, so a delete can be undone from the log", async () => {
    await put("Folder/n.md", "keep\n");
    await call("delete_note", { path: "Folder/n.md" });
    const { data } = await call("get_audit_log", { tool: "delete_note" });
    expect(data.entries[0].result).toMatchObject({ path: "Folder/n.md", deleted: true });
    expect(data.entries[0].result.saved_as).toMatch(/^Folder\/n\.md@/);
  });

  it("records link updates from a move", async () => {
    await put("Old.md", "x\n");
    await put("Other.md", "See [[Old]].\n");
    await call("move_note", { from: "Old.md", to: "Sub/New.md" });
    const { data } = await call("get_audit_log", { writes_only: true });
    expect(data.entries[0]).toMatchObject({ tool: "move_note", result: { from: "Old.md", to: "Sub/New.md", links_updated: ["Other.md"] } });
  });

  it("filters by path, folder, tool, user and writes_only", async () => {
    await call("create_note", { path: "A/one.md", content: "1" });
    await call("create_note", { path: "B/two.md", content: "2" });
    await call("get_note", { path: "A/one.md" });
    await call("batch_get_notes", { paths: ["B/two.md", "A/one.md"] });

    const byPath = await call("get_audit_log", { path: "A/one.md" });
    expect(byPath.data.entries.map((e: any) => e.tool)).toEqual(["batch_get_notes", "get_note", "create_note"]);
    const byFolder = await call("get_audit_log", { path: "B", writes_only: true });
    expect(byFolder.data.entries.map((e: any) => e.args.path)).toEqual(["B/two.md"]);
    const byTool = await call("get_audit_log", { tool: "get_note" });
    expect(byTool.data.count).toBe(1);
    expect((await call("get_audit_log", { user: "tester" })).data.count).toBeGreaterThanOrEqual(4);
    expect((await call("get_audit_log", { user: "1" })).data.count).toBeGreaterThanOrEqual(4);
    expect((await call("get_audit_log", { user: "someone-else" })).data.count).toBe(0);
  });

  it("pages with limit and cursor, and filters by time", async () => {
    for (const n of [1, 2, 3, 4, 5]) await call("create_note", { path: `n${n}.md`, content: "x" });
    const first = await call("get_audit_log", { tool: "create_note", limit: 2 });
    expect(first.data.entries.map((e: any) => e.args.path)).toEqual(["n5.md", "n4.md"]);
    expect(first.data.next_cursor).toBeTruthy();
    const second = await call("get_audit_log", { tool: "create_note", limit: 2, cursor: first.data.next_cursor });
    expect(second.data.entries.map((e: any) => e.args.path)).toEqual(["n3.md", "n2.md"]);

    const future = new Date(Date.now() + 60_000).toISOString();
    expect((await call("get_audit_log", { since: future })).data.count).toBe(0);
    expect((await call("get_audit_log", { tool: "create_note", until: future })).data.count).toBe(5);
    expect((await call("get_audit_log", { tool: "create_note", until: "2000-01-01" })).data.count).toBe(0);
    expect((await call("get_audit_log", { since: "not a date" })).text).toMatch(/isn't a date/);
  });

  it("records refused sign-ins", async () => {
    await (exports as any).default.fetch("http://localhost:8799/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Host: "localhost", "x-test-github-id": "999" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    // The denied entry is written in the background.
    for (let i = 0; i < 20 && !(await HISTORY.list({ prefix: "audit/" })).objects.length; i++) await new Promise((r) => setTimeout(r, 10));
    const { data } = await call("get_audit_log", { errors_only: true });
    expect(data.entries[0]).toMatchObject({ kind: "denied", github_id: 999, ok: false });
  });

  it("skips reads at level 'writes' and logs nothing when off", async () => {
    const writes = new AuditLog(HISTORY, "writes", { login: "x" });
    await writes.recordCall("get_note", true, { path: "a.md" }, Date.now(), { text: "{}" });
    await writes.recordCall("create_note", false, { path: "a.md", content: "x" }, Date.now(), { text: '{"path":"a.md","created":true}' });
    const off = new AuditLog(HISTORY, "off");
    await off.recordCall("create_note", false, { path: "b.md" }, Date.now(), { text: "{}" });
    const { entries } = await writes.read();
    expect(entries.map((e) => `${e.tool} ${e.args?.path}`)).toEqual(["create_note a.md"]);
  });
});
