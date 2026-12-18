// Local-only harness: the MCP endpoint without OAuth, for testing tools against
// a local R2 bucket. Never deploy this.
//
// OAuthProvider normally puts the signed-in user's props on ctx; here we fake
// an allowed user (the test config allows id 1). Send `x-test-github-id` to act
// as someone else.
import type { Env } from "../src/env";
import { McpApi } from "../src/index";

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const id = Number(request.headers.get("x-test-github-id") ?? "1");
    const withProps = Object.create(ctx, { props: { value: { login: "tester", githubId: id } } });
    return McpApi.fetch!(request as any, env, withProps);
  },
} satisfies ExportedHandler<Env>;
