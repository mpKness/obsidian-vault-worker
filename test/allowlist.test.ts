import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { isAllowedGitHubUser } from "../src/allowlist";

const MICHAEL = { login: "mpKness", id: 15220410 };

describe("isAllowedGitHubUser", () => {
  it("allows a listed numeric id", () => {
    expect(isAllowedGitHubUser(MICHAEL, { ALLOWED_GITHUB_IDS: "15220410" })).toBe(true);
    expect(isAllowedGitHubUser(MICHAEL, { ALLOWED_GITHUB_IDS: " 1, 15220410 ,2" })).toBe(true);
    expect(isAllowedGitHubUser({ id: "15220410" }, { ALLOWED_GITHUB_IDS: "15220410" })).toBe(true);
  });

  it("rejects other ids even when the login matches", () => {
    // Someone who takes over the login after a rename still has a different id.
    const impostor = { login: "mpKness", id: 999 };
    expect(isAllowedGitHubUser(impostor, { ALLOWED_GITHUB_IDS: "15220410", ALLOWED_GITHUB_USERS: "mpKness" })).toBe(false);
  });

  it("ignores logins once ids are configured", () => {
    const renamed = { login: "new-name", id: 15220410 };
    expect(isAllowedGitHubUser(renamed, { ALLOWED_GITHUB_IDS: "15220410", ALLOWED_GITHUB_USERS: "mpKness" })).toBe(true);
  });

  it("rejects missing or non-numeric ids", () => {
    expect(isAllowedGitHubUser({ login: "mpKness" }, { ALLOWED_GITHUB_IDS: "15220410" })).toBe(false);
    expect(isAllowedGitHubUser({ id: "15220410x" }, { ALLOWED_GITHUB_IDS: "15220410x" })).toBe(false);
    expect(isAllowedGitHubUser({ id: 152204 }, { ALLOWED_GITHUB_IDS: "15220410" })).toBe(false);
  });

  it("falls back to case-insensitive logins when no ids are set", () => {
    expect(isAllowedGitHubUser(MICHAEL, { ALLOWED_GITHUB_USERS: "mpkness" })).toBe(true);
    expect(isAllowedGitHubUser({ login: "someone", id: 1 }, { ALLOWED_GITHUB_USERS: "mpKness" })).toBe(false);
    expect(isAllowedGitHubUser({ id: 15220410 }, { ALLOWED_GITHUB_IDS: " , ", ALLOWED_GITHUB_USERS: "mpKness" })).toBe(false);
  });

  it("lets nobody in when nothing is configured", () => {
    expect(isAllowedGitHubUser(MICHAEL, {})).toBe(false);
    expect(isAllowedGitHubUser(MICHAEL, { ALLOWED_GITHUB_IDS: "", ALLOWED_GITHUB_USERS: "" })).toBe(false);
  });
});

describe("MCP endpoint", () => {
  const init = (id: string) => ({
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      Host: "localhost",
      "x-test-github-id": id,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });

  it("refuses a token whose user is no longer allowed", async () => {
    const res = await (exports as any).default.fetch("http://localhost:8799/mcp", init("999"));
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ error: "forbidden" });
  });

  it("serves an allowed user", async () => {
    const res = await (exports as any).default.fetch("http://localhost:8799/mcp", init("1"));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("get_note");
  });
});
