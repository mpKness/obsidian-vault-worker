import OAuthProvider from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { isAllowedGitHubUser } from "./allowlist";
import { AuditLog, parseAuditLevel } from "./audit";
import type { Env } from "./env";
import { GitHubHandler } from "./github-handler";
import { buildServer } from "./mcp";
import { Vault, cleanPath, parseList } from "./vault";

function vaultFor(env: Env) {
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

// Authenticated MCP endpoint. OAuthProvider only lets requests through here
// once they carry a valid access token issued after GitHub login. We check the
// allowlist again on every request so that tightening it also cuts off tokens
// that were issued before the change.
export const McpApi: ExportedHandler<Env> = {
  fetch(request, env, ctx) {
    const props = ((ctx as any).props ?? {}) as { login?: string; githubId?: number };
    const audit = new AuditLog(env.HISTORY, parseAuditLevel(env.AUDIT_LOG), { login: props.login, githubId: props.githubId });
    if (!isAllowedGitHubUser({ login: props.login, id: props.githubId }, env)) {
      ctx.waitUntil(
        audit.record({ at: new Date().toISOString(), login: props.login, github_id: props.githubId, tool: "(mcp request)", kind: "denied", ok: false, error: "not on the allowlist" }),
      );
      return Response.json(
        { error: "forbidden", error_description: "This GitHub account isn't allowed to use this vault. Reconnect to sign in again." },
        { status: 403 },
      );
    }
    const { vault, opts } = vaultFor(env);
    const handler = createMcpHandler(() => buildServer(vault, opts, audit), {
      route: "/mcp",
      allowedHostnames: [new URL(env.PUBLIC_URL).hostname, "localhost", "127.0.0.1"],
    });
    return handler(request, env, ctx);
  },
};

// The provider needs this server's public URL, which lives in env, so build it
// on first request and reuse it.
let provider: OAuthProvider<Env> | undefined;

export default {
  fetch(request, env, ctx) {
    provider ??= new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: McpApi as any,
      defaultHandler: GitHubHandler as any,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/token",
      clientRegistrationEndpoint: "/register",
      clientIdMetadataDocumentEnabled: true,
      resourceMetadata: {
        resource: new URL("/mcp", env.PUBLIC_URL).href,
        authorization_servers: [new URL(env.PUBLIC_URL).origin],
        resource_name: "Obsidian vault",
      },
    });
    return provider.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
