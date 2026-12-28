// Sign-in for the web UI: GitHub login, the same allowlist as MCP clients, and
// a session cookie. Only a hash of the session token is stored (in OAUTH_KV).

import { isAllowedGitHubUser } from "../allowlist";
import { AuditLog, parseAuditLevel } from "../audit";
import type { Env } from "../env";
import { fetchGitHubUser, githubAuthorizeUrl } from "../github";

export interface WebUser {
  login: string;
  githubId: number;
}

const SESSION_COOKIE = "__Host-vault_session";
const LOGIN_COOKIE = "__Host-vault_login";
const SESSION_SECONDS = 30 * 24 * 60 * 60;
const LOGIN_SECONDS = 10 * 60;
/** Marks a login's `state` as ours: MCP consent logins come back to the same /callback. */
const STATE_PREFIX = "web.";

const setCookie = (name: string, value: string, maxAge: number) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;

function cookie(request: Request, name: string): string | undefined {
  for (const part of (request.headers.get("Cookie") ?? "").split(";")) {
    const eq = part.indexOf("=");
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

const hex = (bytes: Uint8Array) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
const randomToken = () => hex(crypto.getRandomValues(new Uint8Array(32)));

async function sessionKey(token: string): Promise<string> {
  return "web_session:" + hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
}

/** Only paths on this site, so a crafted login link can't send you elsewhere afterwards. */
export function safeNext(next: string | null): string {
  if (!next || !next.startsWith("/")) return "/";
  try {
    const url = new URL(next, "https://vault.invalid");
    return url.origin === "https://vault.invalid" ? url.pathname + url.search : "/";
  } catch {
    return "/";
  }
}

export const isWebCallback = (url: URL) => (url.searchParams.get("state") ?? "").startsWith(STATE_PREFIX);

export async function startLogin(request: Request, env: Env): Promise<Response> {
  const state = STATE_PREFIX + randomToken();
  const verifier = randomToken();
  const next = safeNext(new URL(request.url).searchParams.get("next"));
  return new Response(null, {
    status: 302,
    headers: {
      Location: await githubAuthorizeUrl(request, env, state, verifier),
      "Set-Cookie": setCookie(LOGIN_COOKIE, [state, verifier, encodeURIComponent(next)].join("|"), LOGIN_SECONDS),
      "Cache-Control": "no-store",
    },
  });
}

export type LoginResult = { ok: true; response: Response } | { ok: false; status: number; message: string };

export async function finishLogin(request: Request, env: Env): Promise<LoginResult> {
  const params = new URL(request.url).searchParams;
  const [state, verifier, next] = (cookie(request, LOGIN_COOKIE) ?? "").split("|");
  if (!state || !verifier || state !== params.get("state")) {
    return { ok: false, status: 400, message: "That sign-in link expired or was started in another browser. Try again." };
  }
  const code = params.get("code");
  if (!code) return { ok: false, status: 400, message: "GitHub sign-in was cancelled." };

  const user = await fetchGitHubUser(request, env, code, verifier);
  const audit = new AuditLog(env.HISTORY, parseAuditLevel(env.AUDIT_LOG));
  const entry = { at: new Date().toISOString(), login: user.login, github_id: user.id, tool: "(web sign-in)" };
  if (!isAllowedGitHubUser(user, env)) {
    await audit.record({ ...entry, kind: "denied", ok: false, error: "not on the allowlist" });
    return { ok: false, status: 403, message: `GitHub user ${user.login} isn't allowed to see this vault.` };
  }

  const token = randomToken();
  const session: WebUser = { login: user.login, githubId: user.id };
  await env.OAUTH_KV.put(await sessionKey(token), JSON.stringify(session), { expirationTtl: SESSION_SECONDS });
  await audit.record({ ...entry, kind: "read", ok: true });

  const headers = new Headers({ Location: safeNext(decodeURIComponent(next ?? "")), "Cache-Control": "no-store" });
  headers.append("Set-Cookie", setCookie(SESSION_COOKIE, token, SESSION_SECONDS));
  headers.append("Set-Cookie", setCookie(LOGIN_COOKIE, "", 0));
  return { ok: true, response: new Response(null, { status: 302, headers }) };
}

/** The signed-in user, checked against the allowlist on every request so removing someone takes effect at once. */
export async function currentUser(request: Request, env: Env): Promise<WebUser | null> {
  const token = cookie(request, SESSION_COOKIE);
  if (!token) return null;
  const user = await env.OAUTH_KV.get<WebUser>(await sessionKey(token), "json");
  return user && isAllowedGitHubUser({ login: user.login, id: user.githubId }, env) ? user : null;
}

export async function logout(request: Request, env: Env): Promise<Response> {
  const token = cookie(request, SESSION_COOKIE);
  if (token) await env.OAUTH_KV.delete(await sessionKey(token));
  return new Response(null, { status: 303, headers: { Location: "/", "Set-Cookie": setCookie(SESSION_COOKIE, "", 0) } });
}
