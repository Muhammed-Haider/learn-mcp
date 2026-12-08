import { requireMcpAuth } from "@better-auth/mcp";
import type { AuthInfo } from "@modelcontextprotocol/server";
import { type Caller, identityFromClaims, lookupRole } from "./caller";
import { type Auth, mcpResourceUrl } from "./config";

// Wraps the MCP handler so every request needs a valid access token.
//
// requireMcpAuth (from @better-auth/mcp) checks the token's signature against
// our own signing keys, and its issuer, audience (must be our /mcp URL) and
// expiry. With no token, or a bad one, it answers 401 with
//   WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"
// which is how Claude and ChatGPT find out where to sign the user in.
//
// Then we add the part only we know: the user's role in the company named in
// the token, read from the membership table on this request.
export function protectMcp(
  auth: Auth,
  env: Env,
  serveMcp: (request: Request, authInfo: AuthInfo) => Promise<Response>,
): (request: Request) => Promise<Response> {
  const resource = mcpResourceUrl(env);
  return requireMcpAuth(
    auth,
    async (request, claims) => {
      const identity = identityFromClaims(claims);
      if (!identity) {
        // A valid token for this server, but without a user or company. Our
        // auth server never issues one, so refuse it.
        return forbidden("This token doesn't name a user and a company. Reconnect the app.");
      }
      const role = await lookupRole(env.AUTH_DB, identity.userId, identity.orgId);
      if (!role) {
        // Removed from the company since the token was issued.
        return forbidden("You're no longer a member of this company. Ask an admin, or reconnect with another company.");
      }
      const caller: Caller = { ...identity, role };
      return serveMcp(request, {
        token: bearerToken(request),
        clientId: typeof claims.azp === "string" ? claims.azp : "",
        scopes: typeof claims.scope === "string" ? claims.scope.split(" ") : [],
        ...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
        resource: new URL(resource),
        extra: { caller },
      });
    },
    { resource },
  );
}

function bearerToken(request: Request): string {
  return (request.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
}

// 403: the token is fine, but this user may not use this company's data.
// A JSON-RPC error body, like every other /mcp reply.
function forbidden(message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32003, message }, id: null }, { status: 403 });
}
