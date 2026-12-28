# obsidian-vault-worker

A remote MCP server for the Obsidian vault, running on Cloudflare Workers with
the vault stored in R2. It replaces the Pi-hosted Go API + local stdio MCP
client: Claude connects to it as a custom connector from any device, including
the phone app, and there's no server to keep running.

```
Obsidian (laptop) ──┐
                    ├── Remotely Save plugin ──► R2 bucket "obsidian-vault" ◄── this Worker ◄── Claude
Obsidian (Android) ─┘
```

## Tools

| Tool | What it does |
|------|--------------|
| `list_notes(folder?)` | List notes, optionally under a folder |
| `get_note(path, section?)` | Read one note → `{path, etag, content}`, or just one heading's section |
| `get_note_outline(path)` | Frontmatter and headings (with line numbers and section sizes), no body |
| `batch_get_notes(paths[≤50])` | Read up to 50 notes → `[{path, etag, content}]` |
| `search_notes(q?, tag?, folder?, limit?)` | Ranked search over contents, file names and aliases. Words (all must match), `"phrases"`, `-exclusions`, and a tag filter. Hits carry line-numbered snippets with their heading |
| `get_backlinks(path, include_unlinked?, folder?)` | Notes linking to a note (`[[wikilinks]]`, embeds, markdown links) with line, heading and context; optionally plain-text mentions of its name or aliases |
| `create_note(path, content, overwrite?, if_match?)` | Write a whole note. Create-only unless `overwrite` |
| `draft_note(path, content, overwrite?, if_match?)` | Same, but into `_Staging/` for review |
| `update_note(path, mode, content, target?, if_match?)` | Edit part of a note: `replace_section`, `append_section`, `prepend`, `append` |
| `set_frontmatter_key(path, key, value, if_match?)` | Set one frontmatter key (`null` deletes) |
| `create_session_from_template(session_number, title?, date?)` | New session note from `Templates/Session.md.md` |
| `get_campaign_state(brief?)` | Dashboard, TODO, newest session, PCs/plots/NPCs, and warnings in one call; `brief: true` drops note bodies (newest session's headings, 5 newest sessions, name/status per wildcard and plot) |
| `complete_todo(item, done?, path?, section?, if_match?)` | Check (or uncheck) one `- [ ]` item, matched by its text; defaults to the campaign `TODO.md` |
| `add_todo(items[], path?, section?, if_match?)` | Add unchecked items after the last item in a section |
| `list_versions(path, limit?)` | Saved earlier versions of a note, newest first |
| `get_version(path, version)` | Read a saved version (`latest` works) |
| `restore_version(path, version, if_match?)` | Put a saved version back; the replaced content is saved first |
| `move_note(from, to, update_links?, overwrite?, if_match?, target_if_match?)` | Move a note and rewrite `[[links]]` to it |
| `rename_note(path, new_name, …)` | Same as `move_note`, keeping the folder |
| `promote_draft(path, to?, …)` | Move an approved draft out of `_Staging/` (to its drafted path by default) |
| `delete_note(path, if_match?)` | Delete a note after saving it to history |
| `get_audit_log(limit?, since?, until?, tool?, path?, user?, writes_only?, errors_only?, cursor?)` | Who called which tool, when, with what, and whether it worked; newest first |

### Editing rules

- **Sections.** A section is a heading plus everything up to the next heading of the
  same or higher level, so a `#` section includes its `##` subsections. A trailing
  `---` divider at the end of a section is kept when the section is replaced. `---`
  anywhere but line 1 is ordinary content, and `#` lines inside code fences are
  never headings. A missing or duplicated heading is an error that lists every
  heading in the note; nothing is ever silently skipped.
- **Etags.** Reads return each note's R2 etag. Pass it back as `if_match` on a
  write: if the note changed in between (for example, a phone edit synced to R2),
  the write is refused and the error returns the current etag and content to
  merge into. Every write is also conditional on the version it read, enforced by
  R2, so two writers can't silently overwrite each other.
- **History.** Every overwrite or edit made through these tools saves the previous
  version to the `obsidian-vault-history` bucket as `<path>@<timestamp>`.
  `list_versions`, `get_version` and `restore_version` read and restore them.
  Edits made in Obsidian aren't versioned here.
- **Moves and deletes.** `move_note`, `rename_note` and `promote_draft` refuse to
  replace an existing note unless `overwrite: true` (optionally with
  `target_if_match`), and refuse a destination that differs from an existing note
  only in letter case, since phones and laptops would treat them as one file. The
  replaced note and a copy of the moved note (under its old path) go to history, so
  `restore_version` undoes either. `delete_note` saves the note to history before
  deleting it. Without a `HISTORY` bucket, delete and overwrite-by-move are disabled.
- **Link updates.** By default `move_note` and `rename_note` rewrite `[[wikilinks]]`
  and `![[embeds]]` that pointed at the old path, resolving them the way Obsidian
  does (relative path, full path, then file name preferring the same folder and the
  shortest path). Headings, block refs, aliases and `.md` suffixes are kept, links in
  code are left alone, and a bare `[[Name]]` stays bare when the new name is unique.
  Each changed note is saved to history first. Markdown `[text](path.md)` links
  aren't touched. A move checks up to 750 notes and rewrites up to 60; anything past
  that is listed in the result.
- **TODOs.** `complete_todo` matches an item's text exactly, then ignoring case,
  then as a substring, trying items that would actually change first. If the best
  match is still more than one item, nothing is written and the error lists them.
  Checkbox characters other than a space (`[x]`, `[-]`, `[/]`) count as done.

### Audit log

Every tool call is recorded in the `obsidian-vault-history` bucket under
`audit/`, one small object per call, so it never syncs into Obsidian. An entry
looks like:

```json
{"at": "2026-12-18T06:30:01.123Z", "login": "mpKness", "github_id": 15220410,
 "tool": "delete_note", "kind": "write", "ok": true, "ms": 41,
 "args": {"path": "Degrees of Horror/Plots/Old.md"},
 "result": {"path": "Degrees of Horror/Plots/Old.md", "deleted": true,
            "saved_as": "Degrees of Horror/Plots/Old.md@2026-12-18T06:30:01.100Z"}}
```

- Note bodies are never logged, only their size (`content_bytes`); history already
  keeps old versions. A write's `result` keeps what changed, the links a move
  rewrote, and where history saved the old copy (`saved_as`), which
  `get_version`/`restore_version` take.
- Failed calls keep the error. Requests from a signed-in account that's no longer on
  the allowlist are logged as `kind: "denied"`.
- `get_audit_log` reads it newest first, filtered by time, tool, note path or
  folder, user, writes only or errors only. It only uses list calls (1,000 entries
  per call), scanning up to 5,000 entries per request; `next_cursor` continues.
- `AUDIT_LOG` in `wrangler.jsonc` sets what's logged: `all` (default), `writes`
  (skip read-only tools) or `off`.
- Entries are kept forever. To expire them, add an R2 lifecycle rule on the
  history bucket for the `audit/` prefix, e.g.
  `npx wrangler r2 bucket lifecycle add obsidian-vault-history audit-90d audit/ --expire-days 90`.

## Web UI

`https://vault-mcp.michaelkness.com/` shows the vault in a browser. Sign in with
the same GitHub account that Claude connections use. It's read-only.

| Page | What it shows |
|------|---------------|
| `/` | `Dashboard.md`, the newest session, open to-dos, and the warnings from `get_campaign_state` |
| `/characters` | Cards for `Player Wildcards`, `NPC Wildcards` and `Extras` (grouped by subfolder) |
| `/plots`, `/sessions` | Plot threads by status; sessions newest first |
| `/world` | Everything else in the campaign folder: locations, clubs, handouts, … |
| `/notes`, `/note/<path>` | Every note in the vault, and one note with its contents list and the notes that link to it |
| `/search?q=…&tag=…` | The same search as `search_notes` |

- Pages are built from the vault on every request, so they're as fresh as the last sync.
  Cards read a note's frontmatter, the `**Key:** value` lines in its opening callout, and its stat table.
- Wikilinks, callouts, checkboxes and tags render as in Obsidian. A link to a note that
  doesn't exist is dotted and searches for the name instead. HTML in notes shows as text,
  and images show as links.
- Sign-ins (and refused ones) go in the audit log as `(web sign-in)`; page views don't.

## Security

- The web UI keeps you signed in for 30 days with an `HttpOnly` cookie. Only a hash of it
  is stored (in `OAUTH_KV` under `web_session:`), and the allowlist is checked on every page.

- `/mcp` needs an OAuth access token. Claude gets one by sending you through a
  consent page and a GitHub login. Only the GitHub user ids in `ALLOWED_GITHUB_IDS`
  get in (or, if that's empty, the logins in `ALLOWED_GITHUB_USERS`; if both are
  empty nobody does). Ids are preferred because a login can be renamed and then
  claimed by someone else.
- `/mcp` checks the allowlist again on every request, so removing someone from it
  also cuts off tokens they already hold.
- Paths are normalized, `..` is rejected, and only `.md`/`.markdown` files can be read or written.
- Tokens are stored hashed in KV (handled by `@cloudflare/workers-oauth-provider`).

## Setup

Everything runs from this folder in WSL. You need a Cloudflare account and `michaelkness.com` on Cloudflare.

### 1. Install and log in

```bash
npm install
npx wrangler login
```

### 2. Create the storage

```bash
npx wrangler r2 bucket create obsidian-vault
npx wrangler r2 bucket create obsidian-vault-history
npx wrangler kv namespace create OAUTH_KV
```

Put the KV `id` it prints into `wrangler.jsonc` in place of `REPLACE_WITH_KV_NAMESPACE_ID`.

### 3. Create a GitHub OAuth app

GitHub → Settings → Developer settings → OAuth Apps → New OAuth App:

- **Homepage URL:** `https://vault-mcp.michaelkness.com`
- **Authorization callback URL:** `https://vault-mcp.michaelkness.com/callback`

Generate a client secret, then:

```bash
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```

### 4. Deploy

```bash
npx wrangler deploy
```

`https://vault-mcp.michaelkness.com/` should now show a page with a *Sign in with GitHub* button.
(To use the `workers.dev` URL instead, delete `routes` from `wrangler.jsonc` and set `PUBLIC_URL` to that URL.)

### 5. Sync the vault with Remotely Save

**Back up the vault folder first** (zip it).

1. Cloudflare dashboard → R2 → *Manage API tokens* → create a token with
   **Object Read & Write**, limited to the `obsidian-vault` bucket. Note the
   Access Key ID, Secret Access Key, and the S3 endpoint
   (`https://<account-id>.r2.cloudflarestorage.com`).
2. On the **laptop**, install the *Remotely Save* community plugin and choose S3-compatible storage:
   - Endpoint: the S3 endpoint above
   - Region: `auto`
   - Access Key ID / Secret Access Key: from the token
   - Bucket: `obsidian-vault`
   - **Leave encryption off**: the Worker has to be able to read the notes.
3. Run a sync, then look at the bucket in the dashboard. If the notes landed under
   a folder (e.g. `ETU/Characters/...`) instead of at the top level, set
   `VAULT_PREFIX` in `wrangler.jsonc` to that folder and redeploy.
4. On the **phone**, open Obsidian, create or open the vault, and set up Remotely Save
   with the same settings. Sync to pull everything down.
5. Turn on automatic sync (on startup and every few minutes) on both devices.

Moves and deletes made through the tools show up in R2 as a removed key (plus a
new one for a move). Remotely Save treats a file that was synced before and is now
gone from the bucket as deleted, so it removes the local copy on the next sync.
Try one on a throwaway note first to confirm your sync settings do that.

If the phone's sync fails with a network/CORS error, add this CORS policy to the
bucket (R2 → obsidian-vault → Settings → CORS):

```json
[{ "AllowedOrigins": ["app://obsidian.md", "capacitor://localhost", "http://localhost"],
   "AllowedMethods": ["GET", "PUT", "POST", "DELETE", "HEAD"],
   "AllowedHeaders": ["*"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600 }]
```

### 6. Connect Claude

In Claude's settings, add a custom connector with the URL
`https://vault-mcp.michaelkness.com/mcp`. Claude opens the consent page →
*Continue with GitHub* → you're connected. It then works from every Claude
app signed into your account, phone included.

## Configuration (`wrangler.jsonc` → `vars`)

| Var | Default | Notes |
|-----|---------|-------|
| `PUBLIC_URL` | — | Origin the Worker is served on. Must match exactly. |
| `ALLOWED_GITHUB_IDS` | — | Comma-separated numeric GitHub user ids (see `https://api.github.com/users/<login>`). When set, only ids are checked |
| `ALLOWED_GITHUB_USERS` | — | Comma-separated GitHub usernames, used only when `ALLOWED_GITHUB_IDS` is empty |
| `VAULT_PREFIX` | `""` | Folder inside the bucket where the vault lives |
| `READ_ALLOW_PREFIXES` | all | Comma-separated folders Claude may read |
| `WRITE_ALLOW_PREFIXES` | `*` | Folders `create_note` may write to. `*` = anywhere, empty = drafts only |
| `STAGING_PREFIX` | `_Staging` | Where `draft_note` writes |
| `CAMPAIGN_ROOT` | `Degrees of Horror` | Campaign folder for the session and campaign-state tools |
| `TEMPLATES_DIR` | `Templates` | Where `create_session_from_template` looks for `Session.md.md` |

## Limits

On the free Workers plan a request can make 1,000 calls to R2, so `search_notes`
and `get_backlinks` read at most 900 notes per call and says so if the vault is bigger (pass
`folder` to narrow it). If the vault outgrows that, the $5/month plan lifts it.

## Tests

```bash
npm test
```

Tests run inside the Workers runtime against local R2 buckets
(`@cloudflare/vitest-plugin`). `test/markdown.test.ts` covers the section and
frontmatter parser, `test/links.test.ts` the wikilink resolver used by moves, `test/search.test.ts`
query parsing, ranking, tags and link extraction, and
`test/tools.test.ts` makes real MCP calls to every tool. `test/web.test.ts` covers the web UI:
sign-in, access checks, rendering and each page.

## Local testing by hand

```bash
# Tools only, no auth, against a local R2 bucket:
cd test && npx wrangler dev -c wrangler.test.jsonc --port 8799
# Full Worker with GitHub stubbed (needs a .dev.vars with dummy GITHUB_CLIENT_ID/SECRET):
cd test && npx wrangler dev -c wrangler.auth.jsonc --port 8798
```

The files in `test/` are local harnesses. Never deploy them.
