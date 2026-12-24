import type { AuthInfo } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { TenantContext } from "../src/tenant/context";
import { createAuth } from "../src/auth/config";
import { protectMcp } from "../src/auth/protect-mcp";
import { connectNewUser, refreshAccessToken } from "./auth-helper";
import { mcpHttpRequest, mcpRequest } from "./mcp-client";

describe("discovery", () => {
  it("publishes protected-resource metadata that points at our auth server", async () => {
    const response = await exports.default.fetch("https://example.com/.well-known/oauth-protected-resource/mcp");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      resource: "https://example.com/mcp",
      authorization_servers: ["https://example.com/api/auth"],
    });
  });

  it("advertises CIMD and public clients, which Claude needs before it picks CIMD", async () => {
    const response = await exports.default.fetch("https://example.com/.well-known/oauth-authorization-server/api/auth");
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.token_endpoint_auth_methods_supported).toContain("none");
    // DCR stays available as the fallback the spec still allows.
    expect(metadata.registration_endpoint).toBe("https://example.com/api/auth/oauth2/register");
  });
});

describe("/mcp needs a valid token", () => {
  it("answers 401 with the discovery link when there is no token", async () => {
    const response = await exports.default.fetch(mcpHttpRequest("tools/list", {}, 1, ""));
    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain(
      'resource_metadata="https://example.com/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it("answers 401 to a made-up token", async () => {
    const response = await exports.default.fetch(mcpHttpRequest("tools/list", {}, 1, "not-a-real-token"));
    expect(response.status).toBe(401);
  });

  it("serves a request that carries a valid token", async () => {
    const { status } = await mcpRequest("tools/list", {});
    expect(status).toBe(200);
  });
});

// Runs protectMcp with a stand-in MCP handler that records what it was given,
// so we can check the caller that tool handlers will see.
async function callerFor(token: string): Promise<{ status: number; caller?: TenantContext }> {
  let seen: AuthInfo | undefined;
  const handle = protectMcp(createAuth(env), env, async (_request, authInfo) => {
    seen = authInfo;
    return new Response("ok");
  });
  const response = await handle(mcpHttpRequest("tools/list", {}, 1, token));
  return { status: response.status, caller: (seen?.extra?.tenant as { ctx: TenantContext } | undefined)?.ctx };
}

describe("the caller tools see", () => {
  it("is the token's user and company, with the role from the membership table", async () => {
    const user = await connectNewUser();
    const { status, caller } = await callerFor(user.token);
    expect(status).toBe(200);
    expect(caller?.userId).toBe(user.userId);
    // The user created their personal company on sign-up, so they are its admin.
    expect(caller?.role).toBe("admin");
    const membership = await env.AUTH_DB.prepare("SELECT organizationId FROM member WHERE userId = ?")
      .bind(user.userId)
      .first<{ organizationId: string }>();
    expect(caller?.orgId).toBe(membership?.organizationId);
  });

  it("picks up a demotion on the very next request, with the same token", async () => {
    const user = await connectNewUser();
    await env.AUTH_DB.prepare("UPDATE member SET role = 'member' WHERE userId = ?").bind(user.userId).run();
    const { caller } = await callerFor(user.token);
    expect(caller?.role).toBe("member");
  });

  it("answers 403 once the user is removed from the company, even with a valid token", async () => {
    const user = await connectNewUser();
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(user.userId).run();
    const response = await exports.default.fetch(mcpHttpRequest("tools/list", {}, 1, user.token));
    expect(response.status).toBe(403);
  });
});

describe("refreshing a token", () => {
  it("gives a member a new token for the same company", async () => {
    const user = await connectNewUser();
    const response = await refreshAccessToken(user);
    expect(response.status).toBe(200);
    const { access_token } = (await response.json()) as { access_token: string };
    const { status, caller } = await callerFor(access_token);
    expect(status).toBe(200);
    expect(caller?.userId).toBe(user.userId);
  });

  it("refuses someone who was removed from the company since they connected", async () => {
    const user = await connectNewUser();
    await env.AUTH_DB.prepare("DELETE FROM member WHERE userId = ?").bind(user.userId).run();
    const response = await refreshAccessToken(user);
    expect(response.ok).toBe(false);
    const body = (await response.json()) as { access_token?: string };
    expect(body.access_token).toBeUndefined();
  });
});
