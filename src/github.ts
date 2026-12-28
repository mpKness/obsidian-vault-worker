// GitHub login, used by the MCP consent flow and by the web UI's sign-in.

import type { Env } from "./env";

type Credentials = Pick<Env, "GITHUB_CLIENT_ID" | "GITHUB_CLIENT_SECRET">;

export interface GitHubUser {
  login: string;
  id: number;
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Both flows come back to /callback, the one URL registered on the GitHub OAuth app. */
const callbackUrl = (request: Request) => new URL("/callback", request.url).href;

export async function githubAuthorizeUrl(request: Request, env: Credentials, state: string, verifier: string): Promise<string> {
  const gh = new URL("https://github.com/login/oauth/authorize");
  gh.searchParams.set("client_id", env.GITHUB_CLIENT_ID);
  gh.searchParams.set("redirect_uri", callbackUrl(request));
  gh.searchParams.set("state", state);
  gh.searchParams.set("allow_signup", "false");
  gh.searchParams.set("code_challenge", await s256(verifier));
  gh.searchParams.set("code_challenge_method", "S256");
  // No scopes: we only need the public profile to learn who signed in.
  return gh.href;
}

/** Trade the code GitHub sent to /callback for the signed-in user's public profile. */
export async function fetchGitHubUser(request: Request, env: Credentials, code: string, verifier: string): Promise<GitHubUser> {
  const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: callbackUrl(request),
    }),
  });
  const token = (await tokenRes.json()) as { access_token?: string; error_description?: string };
  if (!token.access_token) throw new Error(`GitHub token exchange failed: ${token.error_description ?? tokenRes.status}`);

  const userRes = await fetch("https://api.github.com/user", {
    headers: { Authorization: `Bearer ${token.access_token}`, "User-Agent": "obsidian-vault-worker", Accept: "application/vnd.github+json" },
  });
  if (!userRes.ok) throw new Error(`GitHub user lookup failed: ${userRes.status}`);
  return (await userRes.json()) as GitHubUser;
}
