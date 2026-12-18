// Who may sign in. GitHub logins can be renamed and then claimed by someone
// else, but the numeric user id never changes, so ALLOWED_GITHUB_IDS wins when
// it's set. Without it we fall back to ALLOWED_GITHUB_USERS. If neither is
// set, nobody gets in.

import type { Env } from "./env";

export interface GitHubIdentity {
  login?: string;
  id?: number | string;
}

const list = (s: string | undefined) =>
  (s ?? "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

export function isAllowedGitHubUser(
  user: GitHubIdentity,
  env: Pick<Env, "ALLOWED_GITHUB_IDS" | "ALLOWED_GITHUB_USERS">,
): boolean {
  const ids = list(env.ALLOWED_GITHUB_IDS);
  if (ids.length > 0) {
    if (user.id === undefined || user.id === null) return false;
    const id = String(user.id).trim();
    return /^\d+$/.test(id) && ids.includes(id);
  }
  const logins = list(env.ALLOWED_GITHUB_USERS).map((x) => x.toLowerCase());
  return !!user.login && logins.includes(user.login.toLowerCase());
}
