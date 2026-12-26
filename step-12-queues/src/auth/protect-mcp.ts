import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { resolveTenant, type TenantRefusal } from "../tenant/resolve";
import { type Auth, mcpResourceUrl } from "./config";

// Wraps the MCP handler so every request needs a valid access token.
//
// requireMcpAuth (from @better-auth/mcp) checks the token's signature against
// our own signing keys, and its issuer, audience (must be our /mcp URL) and
// expiry. With no token, or a bad one, it answers 401 with
//   WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"
// which is how Claude and ChatGPT find out where to sign the user in.
//
// Then resolveTenant adds what only we know, read on this request: is the
// user still a member of the company in the token, with what role, and on
// which tier. The result, a TenantContext, is what every tool receives.
export function protectMcp(
  auth: Auth,
  env: Env,
  serveMcp: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = mcpResourceUrl(env);
  return requireMcpAuth(
    auth,
    async (request, claims) => {
      const result = await resolveTenant(env, claims, {
        method: request.headers.get("mcp-method") ?? undefined,
        name: request.headers.get("mcp-name") ?? undefined,
      });
      if (!result.ok) return refusal(result.reason);
      return serveMcp(request, {
        token: bearerToken(request),
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(resource),
        extra: { tenant: { ctx: result.ctx, connectionString: result.connectionString } },
      });
    },
    { resource },
  );
}

function bearerToken(request: Request): string {
  return (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
}

// The token is fine, but this request can't be served. 403: this user may
// not use this company's data. 503: the company's database can't be reached
// or isn't wired up, so nothing is served from anywhere else instead.
// A JSON-RPC error body, like every other /mcp reply.
function refusal(reason: TenantRefusal): Response {
  const [status, message] = {
    // A valid token for this server, but without a user or company. Our auth
    // server never issues one.
    "no-identity": [403, "This token doesn't name a user and a company. Reconnect the app."],
    // Removed from the company since the token was issued.
    "not-a-member": [403, "You're no longer a member of this company. Ask an admin, or reconnect with another company."],
    "no-database": [503, "This company's own database isn't connected to the server yet. Ask Stockroom support."],
    "database-down": [503, "The company database didn't respond. Try again in a minute."],
  }[reason] as [number, string];
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status });
}
