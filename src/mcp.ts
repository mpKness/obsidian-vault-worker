import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { AuditLog } from "./audit";
import { ConflictError, Vault, VaultError } from "./vault";

type ToolResult = { content: { type: "text"; text: string }[]; isError?: boolean };

const json = (data: unknown) => (typeof data === "string" ? data : JSON.stringify(data, null, 2));

async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    return { content: [{ type: "text", text: json(await fn()) }] };
  } catch (e) {
    if (e instanceof ConflictError) {
      return {
        content: [
          {
            type: "text",
            text: json({ error: "conflict", message: e.message, current_etag: e.current.etag, current_content: e.current.content }),
          },
        ],
        isError: true,
      };
    }
    const msg = e instanceof VaultError || e instanceof Error ? e.message : String(e);
    return { content: [{ type: "text", text: `Error: ${msg}` }], isError: true };
  }
}

const IF_MATCH = z
  .string()
  .optional()
  .describe(
    "The etag from your most recent get_note/batch_get_notes/write result for this note. If the note has changed since (e.g. Michael edited it and synced), the write is refused and the error returns the current etag and content: merge your change into that and retry with the new etag. Strongly recommended.",
  );

const SECTION_RULES =
  "Section rules: `target` is the heading text exactly as written, without the #'s (e.g. 'The Goal'); add the #'s ('## Session Log') only to pick a level when the same text exists at several levels. " +
  "A section runs from its heading to the next heading of the SAME OR HIGHER level (fewer #'s), so nested subheadings belong to it: replacing a '#' heading's section replaces all of its '##' subsections too. " +
  "A trailing '---' divider and blank lines at the very end of a section are kept, so dividers between sections survive. " +
  "'---' inside your content is fine. Lines inside ``` code fences are never treated as headings. " +
  "If the heading is missing or appears more than once, nothing is written and the error lists every heading in the note.";

export interface ServerOptions {
  writeAllow: string[];
  stagingPrefix: string;
  campaignRoot: string;
  templatesDir: string;
}

export function buildServer(vault: Vault, opts: ServerOptions, audit?: AuditLog): McpServer {
  const { writeAllow, stagingPrefix, campaignRoot, templatesDir } = opts;
  const server = new McpServer(
    { name: "obsidian-vault", version: "2.5.0" },
    {
      instructions:
        "Tools for Michael's Obsidian vault of tabletop RPG notes (Savage Worlds campaign under '" +
        campaignRoot +
        "/'). Paths are vault-relative (e.g. '" +
        campaignRoot +
        "/NPC Wildcards/Nina.md'). Start campaign work with get_campaign_state. " +
        "Edit workflow: read with get_note (it returns an etag), then edit with update_note or set_frontmatter_key passing if_match=<etag>. " +
        "Prefer update_note over rewriting whole notes. On a conflict error, merge into the returned current content and retry with the new etag. " +
        "For long notes, call get_note_outline first and read just the section you need with get_note's section. " +
        "search_notes ranks results and accepts \"phrases\", -exclusions and a tag filter; get_backlinks shows which notes link to a note. " +
        "Use complete_todo/add_todo for checkbox lists. move_note/rename_note update [[links]] to the note; promote_draft moves an approved draft out of staging. " +
        "Every overwrite, move and delete is saved to history: list_versions, get_version and restore_version undo mistakes. " +
        "get_audit_log shows who called which tool and when. " +
        `create_note writes directly (allowed under: ${writeAllow.length ? writeAllow.join(", ") : "nowhere"}); draft_note writes to ${stagingPrefix}/ for review.`,
    },
  );

  // Record every tool call in the audit log. Wrapping registerTool here keeps
  // each tool's typed arguments below and means a new tool can't forget to log.
  if (audit?.enabled) {
    const register = server.registerTool.bind(server);
    server.registerTool = ((name: string, config: any, cb: any) =>
      register(name, config, async (args: any, extra: any) => {
        const started = Date.now();
        let res: ToolResult;
        try {
          res = await cb(args, extra);
        } catch (e) {
          await audit.recordCall(name, !!config?.annotations?.readOnlyHint, args, started, { isError: true, text: e instanceof Error ? e.message : String(e) });
          throw e;
        }
        await audit.recordCall(name, !!config?.annotations?.readOnlyHint, args, started, { isError: res?.isError, text: res?.content?.[0]?.text });
        return res;
      })) as typeof server.registerTool;
  }

  server.registerTool(
    "list_notes",
    {
      description: "List markdown notes in the vault, optionally only those under a folder.",
      inputSchema: z.object({
        folder: z.string().optional().describe("Vault-relative folder, e.g. 'Degrees of Horror/Plots'. Omit to list everything."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ folder }) =>
      run(async () => {
        const notes = await vault.list(folder ?? "");
        return { count: notes.length, notes };
      }),
  );

  server.registerTool(
    "get_note",
    {
      description:
        "Read one note. Returns {path, etag, content}. Pass the etag as if_match when you edit the note. " +
        "With `section`, returns only that heading's section (heading line and nested subsections included) as {path, etag, section, level, content}; " +
        "the etag is still the whole note's, so it works as if_match for update_note. Use get_note_outline to see the headings first.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path, e.g. 'Degrees of Horror/Dashboard.md'."),
        section: z.string().optional().describe("Heading text to read just that section, e.g. 'Session Log' (add #'s to pick a level)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, section }) => run(() => (section ? vault.getSection(path, section) : vault.get(path))),
  );

  server.registerTool(
    "get_note_outline",
    {
      description:
        "A note's shape without its body: {path, etag, bytes, lines, frontmatter, headings: [{level, text, line, section_lines}]}. " +
        "Cheap way to find the section to read (get_note with section) or edit (update_note) in a long note.",
      inputSchema: z.object({ path: z.string().describe("Vault-relative path.") }),
      annotations: { readOnlyHint: true },
    },
    async ({ path }) => run(() => vault.outline(path)),
  );

  server.registerTool(
    "batch_get_notes",
    {
      description: "Read up to 50 notes at once. Returns [{path, etag, content}] (or {path, error} for notes that couldn't be read).",
      inputSchema: z.object({ paths: z.array(z.string()).min(1).max(50) }),
      annotations: { readOnlyHint: true },
    },
    async ({ paths }) => run(() => vault.batchGet(paths)),
  );

  server.registerTool(
    "search_notes",
    {
      description:
        "Ranked, case-insensitive search over note contents, file names and aliases. " +
        "q takes words (every word must appear somewhere in the note or its path, in any order), \"quoted phrases\" (matched exactly) and -words or -\"phrases\" to exclude. " +
        "Results are ranked: file-name matches first, then aliases and headings, then how often the words appear. " +
        "Each hit has {path, score, matched_in, snippets: [{line, heading, text}], tags}; pass a snippet's heading to get_note's section to read just that part. " +
        "Use tag to keep only notes with a tag (frontmatter tags or inline #tags; 'npc' also matches 'npc/villain'); q may be empty with a tag.",
      inputSchema: z.object({
        q: z.string().optional().describe("Words, \"quoted phrases\" and -exclusions, e.g. 'mill \"red door\" -draft'. Optional when tag is given."),
        tag: z.string().optional().describe("Only notes with this tag, with or without '#', e.g. 'npc'."),
        limit: z.number().int().min(1).max(200).optional().describe("Max hits (default 50)."),
        folder: z.string().optional().describe("Only search under this folder."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ q, tag, limit, folder }) => run(() => vault.search(q ?? "", limit ?? 50, folder ?? "", tag)),
  );

  server.registerTool(
    "get_backlinks",
    {
      description:
        "Notes that link to a note: [[wikilinks]] (any form Obsidian resolves: bare name, path, relative, with #heading or |alias), ![[embeds]] and markdown links. " +
        "Returns {path, exists, linking_notes, total_links, backlinks: [{path, count, links: [{line, heading, link, context}]}]}. " +
        "Works for a note that doesn't exist yet (shows links waiting for it). " +
        "With include_unlinked, also returns unlinked_mentions: notes that name the note (file name or an alias) as plain text without linking it.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path of the note, e.g. 'Degrees of Horror/NPC Wildcards/Nina.md'."),
        include_unlinked: z.boolean().optional().describe("Also list plain-text mentions that aren't links (default false)."),
        folder: z.string().optional().describe("Only look for links in notes under this folder."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, include_unlinked, folder }) => run(() => vault.backlinks(path, { unlinked: include_unlinked ?? false, folder })),
  );

  server.registerTool(
    "create_note",
    {
      description:
        "Write a whole note. Without overwrite it only creates: if the note exists, nothing is written and you get an error (never a silent no-op). " +
        "To replace an existing note, pass overwrite: true and if_match with the etag from get_note. For edits to part of a note, use update_note instead. " +
        "Returns {path, created, etag}.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path ending in .md."),
        content: z.string().describe("Full markdown content."),
        overwrite: z.boolean().optional().describe("Replace an existing note. Default false."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, content, overwrite, if_match }) => run(() => vault.write(path, content, { overwrite, ifMatch: if_match })),
  );

  server.registerTool(
    "draft_note",
    {
      description: `Write a whole note into ${stagingPrefix}/ for Michael to review before moving it into the vault. Same create/overwrite/if_match rules as create_note.`,
      inputSchema: z.object({
        path: z.string().describe(`Intended vault path, e.g. 'NPCs/New NPC.md' (saved as ${stagingPrefix}/NPCs/New NPC.md).`),
        content: z.string().describe("Full markdown content."),
        overwrite: z.boolean().optional().describe("Replace an existing draft. Default false."),
        if_match: IF_MATCH,
      }),
    },
    async ({ path, content, overwrite, if_match }) => run(() => vault.draft(path, content, { overwrite, ifMatch: if_match })),
  );

  server.registerTool(
    "update_note",
    {
      description:
        "Edit part of an existing note without resending the whole file. Modes: " +
        "'replace_section' replaces everything under the `target` heading (the heading line itself is kept); " +
        "'append_section' adds `content` at the end of the `target` section, after its nested subsections and before the next same-or-higher heading; " +
        "'prepend' adds `content` at the top of the body, just after the frontmatter; 'append' adds it at the end of the note. " +
        "'prepend'/'append' need no target and work on empty notes. " +
        SECTION_RULES +
        " Returns {path, etag, changed, diff}. Frontmatter is never touched; use set_frontmatter_key for that.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path of an existing note."),
        mode: z.enum(["replace_section", "append_section", "prepend", "append"]),
        content: z.string().describe("Markdown to insert. Don't include the target heading line itself."),
        target: z.string().optional().describe("Heading text for the *_section modes, e.g. 'Session Log'."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, mode, content, target, if_match }) => run(() => vault.update(path, mode, content, target, if_match)),
  );

  server.registerTool(
    "set_frontmatter_key",
    {
      description:
        "Set or delete one frontmatter (YAML properties) key, keeping every other key, its order and formatting. " +
        "`value` is JSON: a string or number for a single value (e.g. aliases: 'Jackson Green'), an array for a real YAML list (e.g. ['[[Willie Greenhorn]]', 'Willie']), true/false, or null to delete the key. " +
        "Wikilinks are quoted correctly automatically. Don't pass a list as a string like \"['a']\": that's rejected. " +
        "If the note has no frontmatter, it's created. If the body contains frontmatter-looking text (a second '---' block or key: value lines at the top), nothing is written and the error describes it. " +
        "Returns {path, etag, changed, frontmatter}.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path of an existing note."),
        key: z.string().min(1),
        value: z.any().describe("JSON value; null deletes the key."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, key, value, if_match }) => run(() => vault.setFrontmatter(path, key, value ?? null, if_match)),
  );

  server.registerTool(
    "create_session_from_template",
    {
      description:
        `Create a new session note from ${templatesDir}/Session.md.md, saved as '${campaignRoot}/Session Notes/Session {n} - {title}.md' (or 'Session {n}.md' with no title). ` +
        "Fills {{NUMBER}} and {{TITLE}}, the session/title/real_date frontmatter, and the Real Date line. " +
        "Fails without writing if a note for that session number already exists in either session folder. Returns {path, etag, template}.",
      inputSchema: z.object({
        session_number: z.number().int().min(0),
        title: z.string().optional(),
        date: z.string().optional().describe("Real-world session date, written as given (e.g. 'Dec 6, 2026')."),
      }),
      annotations: { destructiveHint: false },
    },
    async ({ session_number, title, date }) => run(() => vault.createSessionFromTemplate(session_number, title, date)),
  );

  server.registerTool(
    "get_campaign_state",
    {
      description:
        "One-call snapshot of the campaign: Dashboard and TODO (full content, plus open TODO items), the newest session note in full, " +
        "every session note (number/title/status, from both session folders), the Player Wildcards, Plots and NPC Wildcards with their frontmatter, " +
        "and warnings (duplicate session notes, Dashboard out of date, unfilled {{placeholders}}, doubled YAML). Read-only. " +
        "Pass brief: true for a compact version with no note bodies: Dashboard frontmatter, open TODO items, the newest session's headings (read a section with get_note), " +
        "the 5 newest sessions plus a total count, name/status (and player for PCs) for each wildcard and plot, and the same warnings.",
      inputSchema: z.object({
        brief: z.boolean().optional().describe("true returns the compact summary without note contents. Default false."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ brief }) => run(() => vault.campaignState({ brief })),
  );

  server.registerTool(
    "complete_todo",
    {
      description:
        `Check off (or, with done: false, uncheck) one '- [ ]' item. Defaults to ${campaignRoot}/TODO.md. ` +
        "`item` matches the item's text exactly, then ignoring case, then as a substring, so a distinctive fragment is enough. " +
        "Unchecked items are matched first (checked ones when unchecking). If the best match is more than one item, nothing is written and the error lists the matches. " +
        "Pass `section` to look only under one heading. Returns {path, etag, changed, item, done, line}.",
      inputSchema: z.object({
        item: z.string().min(1).describe("The item's text, or a distinctive part of it."),
        done: z.boolean().optional().describe("true (default) checks it; false unchecks it."),
        path: z.string().optional().describe(`Note with the checklist. Default '${campaignRoot}/TODO.md'.`),
        section: z.string().optional().describe("Only look under this heading."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: false, idempotentHint: true },
    },
    async ({ item, done, path, section, if_match }) => run(() => vault.setTodo({ item, done, path, section, ifMatch: if_match })),
  );

  server.registerTool(
    "add_todo",
    {
      description:
        `Add one or more unchecked '- [ ]' items. Defaults to ${campaignRoot}/TODO.md. ` +
        "They go right after the last checkbox item in `section` (or the whole note), matching its indent and bullet; " +
        "if there are no checkbox items there yet, they go at the end of the section (or note). " +
        SECTION_RULES +
        " Returns {path, etag, changed, diff}.",
      inputSchema: z.object({
        items: z.array(z.string().min(1)).min(1).max(50).describe("Item texts, one line each, without the '- [ ]'."),
        path: z.string().optional().describe(`Note with the checklist. Default '${campaignRoot}/TODO.md'.`),
        section: z.string().optional().describe("Heading to add under, e.g. 'Prep'."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: false },
    },
    async ({ items, path, section, if_match }) => run(() => vault.addTodo({ items, path, section, ifMatch: if_match })),
  );

  server.registerTool(
    "list_versions",
    {
      description:
        "List the saved earlier versions of a note, newest first. A version is saved every time a tool overwrites or edits the note " +
        "(not for edits made in Obsidian). Returns {path, total, versions: [{version, saved_at, bytes}]}; `version` is the timestamp it was replaced at.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path. Works for notes that have since been deleted too."),
        limit: z.number().int().min(1).max(100).optional().describe("Max versions to return (default 20)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, limit }) => run(() => vault.listVersions(path, limit ?? 20)),
  );

  server.registerTool(
    "get_version",
    {
      description: "Read one saved version of a note. `version` comes from list_versions, or 'latest' for the most recent. Returns {path, version, content}.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path."),
        version: z.string().describe("A version from list_versions, or 'latest'."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path, version }) => run(() => vault.getVersion(path, version)),
  );

  server.registerTool(
    "restore_version",
    {
      description:
        "Replace a note with one of its saved versions (or recreate it if it was deleted). The current content is saved to history first, " +
        "so a restore can itself be undone. Check the version with get_version before restoring. Returns {path, etag, changed, restored_from}.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path."),
        version: z.string().describe("A version from list_versions, or 'latest'."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, version, if_match }) => run(() => vault.restoreVersion(path, version, if_match)),
  );

  const UPDATE_LINKS =
    "Rewrite [[wikilinks]] and ![[embeds]] in other notes that point at the old path, the way Obsidian does when you rename in the app. " +
    "Headings, block refs and aliases are kept; a bare [[Name]] stays a bare name when the new name is unique, otherwise it becomes the full path. " +
    "Each changed note is saved to history first. Markdown-style [text](path.md) links aren't updated.";
  const MOVE_RETURNS =
    "Returns {from, to, etag, replaced_existing, source_saved_as, links: {notes_scanned, updated: [{path, links}], failed?, ...}}. " +
    "A copy of the note is saved to history under its old path, so restore_version on the old path can undo the move.";
  const MOVE_ARGS = {
    if_match: IF_MATCH,
    overwrite: z
      .boolean()
      .optional()
      .describe("Replace a note already at the destination. Its current content is saved to history first. Default false: an existing destination is an error."),
    target_if_match: z.string().optional().describe("With overwrite: the etag of the note at the destination, so you only replace the version you read."),
  };

  server.registerTool(
    "move_note",
    {
      description:
        "Move a note to a new path (another folder, a new name, or both). Fails without changing anything if the destination exists (unless overwrite), " +
        "if a note there differs only in letter case, or if the note changed since you read it. " +
        MOVE_RETURNS,
      inputSchema: z.object({
        from: z.string().describe("Current vault-relative path."),
        to: z.string().describe("New vault-relative path ending in .md."),
        update_links: z.boolean().optional().describe(UPDATE_LINKS + " Default true."),
        ...MOVE_ARGS,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ from, to, update_links, if_match, overwrite, target_if_match }) =>
      run(() => vault.move(from, to, { updateLinks: update_links ?? true, ifMatch: if_match, overwrite, targetIfMatch: target_if_match })),
  );

  server.registerTool(
    "rename_note",
    {
      description: "Rename a note in place (same folder). Same rules as move_note. " + MOVE_RETURNS,
      inputSchema: z.object({
        path: z.string().describe("Current vault-relative path."),
        new_name: z.string().describe("New file name, e.g. 'Nina Blackwood' or 'Nina Blackwood.md'. No folders."),
        update_links: z.boolean().optional().describe(UPDATE_LINKS + " Default true."),
        ...MOVE_ARGS,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, new_name, update_links, if_match, overwrite, target_if_match }) =>
      run(() => vault.rename(path, new_name, { updateLinks: update_links ?? true, ifMatch: if_match, overwrite, targetIfMatch: target_if_match })),
  );

  server.registerTool(
    "promote_draft",
    {
      description:
        `Move a reviewed draft out of ${stagingPrefix}/ into the vault. By default it goes to the path it was drafted for ` +
        `(${stagingPrefix}/NPCs/Nina.md → NPCs/Nina.md); pass \`to\` to put it somewhere else. Same overwrite/if_match rules as move_note. ` +
        "Only promote a draft Michael has approved. " +
        MOVE_RETURNS,
      inputSchema: z.object({
        path: z.string().describe(`The draft, with or without the ${stagingPrefix}/ prefix, e.g. 'NPCs/Nina.md'.`),
        to: z.string().optional().describe("Destination vault path. Default: the draft's path without the staging prefix."),
        update_links: z
          .boolean()
          .optional()
          .describe(UPDATE_LINKS + ` Default false (links to a draft's ${stagingPrefix}/ path are rare, and a bare [[Name]] already resolves once it's promoted).`),
        ...MOVE_ARGS,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, to, update_links, if_match, overwrite, target_if_match }) =>
      run(() => vault.promoteDraft(path, to, { updateLinks: update_links ?? false, ifMatch: if_match, overwrite, targetIfMatch: target_if_match })),
  );

  server.registerTool(
    "delete_note",
    {
      description:
        "Delete a note. Its content is saved to history first, so restore_version(path, 'latest') brings it back. " +
        "Links to it in other notes are left as they are. Only delete when Michael asked for it. Returns {path, deleted, saved_as}.",
      inputSchema: z.object({
        path: z.string().describe("Vault-relative path."),
        if_match: IF_MATCH,
      }),
      annotations: { destructiveHint: true },
    },
    async ({ path, if_match }) => run(() => vault.delete(path, if_match)),
  );

  server.registerTool(
    "get_audit_log",
    {
      description:
        "The audit log: who called which tool, when, with which arguments, and whether it worked. Newest first. " +
        "Each entry is {at, login, github_id, tool, kind ('read' | 'write' | 'denied'), ok, ms, args, result?, error?}. " +
        "Note bodies aren't logged, only their size (args.content_bytes); a write's result keeps what changed and where history saved the old copy (saved_as, source_saved_as), " +
        "which you can pass to get_version/restore_version. 'denied' entries are sign-ins the allowlist refused. " +
        "Use path to see everything that touched a note or folder, writes_only to skip reads. Returns {level, count, scanned, entries, next_cursor?}.",
      inputSchema: z.object({
        limit: z.number().int().min(1).max(500).optional().describe("Max entries (default 50)."),
        since: z.string().optional().describe("Only entries at or after this ISO date/time, e.g. '2026-12-18' or '2026-12-18T06:00:00Z'."),
        until: z.string().optional().describe("Only entries before this ISO date/time."),
        tool: z.string().optional().describe("Only calls to this tool, e.g. 'delete_note'."),
        path: z.string().optional().describe("Only calls whose arguments or result name this note path, or anything under this folder."),
        user: z.string().optional().describe("Only calls by this GitHub login or numeric id."),
        writes_only: z.boolean().optional().describe("Skip read-only calls (default false)."),
        errors_only: z.boolean().optional().describe("Only failed calls and refused sign-ins (default false)."),
        cursor: z.string().optional().describe("next_cursor from the previous page."),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      run(async () => {
        if (!audit) throw new VaultError("the audit log isn't available (no HISTORY bucket is bound to this Worker)");
        return audit.read(args);
      }),
  );

  return server;
}
