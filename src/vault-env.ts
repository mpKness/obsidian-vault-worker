// Builds the Vault from the Worker's settings. Shared by the MCP endpoint and
// the web UI so both see the same folders and limits.

import type { Env } from "./env";
import { Vault, cleanPath, parseList } from "./vault";

export function vaultFor(env: Env) {
  let prefix = env.VAULT_PREFIX ? cleanPath(env.VAULT_PREFIX) : "";
  if (prefix) prefix += "/";
  const writeAllow = parseList(env.WRITE_ALLOW_PREFIXES);
  const stagingPrefix = cleanPath(env.STAGING_PREFIX || "_Staging");
  const campaignRoot = cleanPath(env.CAMPAIGN_ROOT || "Degrees of Horror");
  const templatesDir = cleanPath(env.TEMPLATES_DIR || "Templates");
  const vault = new Vault({
    bucket: env.VAULT,
    history: env.HISTORY,
    prefix,
    readAllow: parseList(env.READ_ALLOW_PREFIXES),
    writeAllow,
    stagingPrefix,
    maxFileBytes: 2 * 1024 * 1024,
    campaignRoot,
    templatesDir,
  });
  return { vault, opts: { writeAllow, stagingPrefix, campaignRoot, templatesDir } };
}
