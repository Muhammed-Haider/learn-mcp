import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource, isAllowedCimdUrl } from "../src/auth/cimd-fetch";
import { createAuth, isAllowedRedirectUri } from "../src/auth/config";
import worker from "../src/index";

const DOC_URL = "https://chatgpt.com/oauth/client.json";

// Replaces the Worker's fetch with one that answers `response` and records
// what our fetcher asked for. The real network is never touched.
function stubFetch(response: Response) {
  const calls: { url: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    return response;
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("CIMD fetcher", () => {
  it.each([301, 302, 303, 307, 308])("refuses a %i redirect instead of following it", async (status) => {
    const calls = stubFetch(new Response(null, { status, headers: { location: "https://attacker.example/doc.json" } }));
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow(`Refusing to follow a ${status} redirect`);
    // We asked fetch not to follow it, so the attacker's host was never contacted.
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init?.redirect).toBe("manual");
  });

  it("lets 304 Not Modified through, so a cached document can be revalidated", async () => {
    const calls = stubFetch(new Response(null, { status: 304, headers: { etag: '"v1"' } }));
    const response = await fetchClientMetadataResource(DOC_URL, { headers: { "if-none-match": '"v1"' } });
    expect(response.status).toBe(304);
    // Better Auth's If-None-Match header reaches the client's server.
    expect(new Headers(calls[0]?.init?.headers).get("if-none-match")).toBe('"v1"');
  });

  it("returns a normal 200 document", async () => {
    stubFetch(Response.json({ client_id: DOC_URL, client_name: "ChatGPT", redirect_uris: ["https://chatgpt.com/cb"] }));
    const response = await fetchClientMetadataResource(DOC_URL);
    expect(response.status).toBe(200);
    expect(((await response.json()) as { client_name: string }).client_name).toBe("ChatGPT");
  });

  it("refuses a document over 64 KB, even when the server doesn't say its size", async () => {
    stubFetch(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(70 * 1024));
        controller.close();
      },
    })));
    await expect(fetchClientMetadataResource(DOC_URL)).rejects.toThrow("too large");
  });

  it("refuses plain http and anything but GET or HEAD", async () => {
    stubFetch(new Response("{}"));
    await expect(fetchClientMetadataResource("http://chatgpt.com/oauth/client.json")).rejects.toThrow("http:");
    await expect(fetchClientMetadataResource(DOC_URL, { method: "POST" })).rejects.toThrow("POST");
  });

  it("only fetches documents from the AI apps we support", () => {
    expect(isAllowedCimdUrl("https://chatgpt.com/oauth/client.json")).toBe(true);
    expect(isAllowedCimdUrl("https://claude.ai/oauth/claude-code-client-metadata")).toBe(true);
    expect(isAllowedCimdUrl("https://attacker.example/client.json")).toBe(false);
    expect(isAllowedCimdUrl("https://chatgpt.com.attacker.example/client.json")).toBe(false);
  });
});

describe("redirect URIs", () => {
  it("accepts the AI apps' callbacks and loopback, and nothing else", () => {
    expect(isAllowedRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(isAllowedRedirectUri("https://chatgpt.com/connector_platform_oauth_redirect")).toBe(true);
    expect(isAllowedRedirectUri("http://localhost:6274/oauth/callback")).toBe(true);
    expect(isAllowedRedirectUri("https://attacker.example/callback")).toBe(false);
    expect(isAllowedRedirectUri("http://claude.ai/api/mcp/auth_callback")).toBe(false);
    expect(isAllowedRedirectUri("https://user:pass@claude.ai/cb")).toBe(false);
  });

  it("never sends a user to sign in for a client that would send the code to a stranger", async () => {
    // Open DCR lets anyone register this client...
    const registered = await exports.default.fetch("https://example.com/api/auth/oauth2/register", {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "10.9.9.9" },
      body: JSON.stringify({
        client_name: "Totally Claude",
        redirect_uris: ["https://attacker.example/callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    const { client_id } = (await registered.json()) as { client_id: string };
    // ...but authorize refuses its redirect URI, so no sign-in page appears.
    const query = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://attacker.example/callback",
      code_challenge: "x".repeat(43),
      code_challenge_method: "S256",
      scope: "openid",
    });
    const response = await exports.default.fetch(`https://example.com/api/auth/oauth2/authorize?${query}`, {
      redirect: "manual",
    });
    const location = response.headers.get("location") ?? "";
    expect(location).not.toContain("/sign-in");
    expect(location).not.toContain("attacker.example");
  });
});

describe("secrets", () => {
  it("refuses to start Better Auth without a long enough secret", () => {
    const db = {} as D1Database;
    expect(() => createAuth({ AUTH_DB: db, BETTER_AUTH_URL: "https://example.com", BETTER_AUTH_SECRET: "" })).toThrow(
      "BETTER_AUTH_SECRET",
    );
    expect(() => createAuth({ AUTH_DB: db, BETTER_AUTH_URL: "https://example.com", BETTER_AUTH_SECRET: "short" })).toThrow(
      "BETTER_AUTH_SECRET",
    );
  });
});

// Calls the Worker's fetch handler directly. (Sending an OPTIONS request
// with an Origin header through the test runner's own entry point hangs,
// so these requests skip it; under wrangler dev they behave the same.)
function callWorker(request: Request): Promise<Response> {
  // The cast: a test-made Request lacks the Cloudflare edge fields (cf) a real one has.
  return worker.fetch(request as Parameters<typeof worker.fetch>[0], env, createExecutionContext());
}

describe("CORS", () => {
  const origin = "http://localhost:6274";

  it("lets browser-based clients reach the public OAuth endpoints", async () => {
    const preflight = await callWorker(
      new Request("https://example.com/api/auth/oauth2/token", {
        method: "OPTIONS",
        headers: { origin },
      }),
    );
    expect(preflight.headers.get("access-control-allow-origin")).toBe("*");
    const discovery = await callWorker(
      new Request("https://example.com/.well-known/oauth-protected-resource/mcp", { headers: { origin } }),
    );
    expect(discovery.headers.get("access-control-allow-origin")).toBe("*");
    // Never with credentials: these endpoints don't use cookies.
    expect(discovery.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("gives cookie-based routes like sign-in no CORS headers", async () => {
    const response = await callWorker(
      new Request("https://example.com/api/auth/sign-in/email", {
        method: "OPTIONS",
        headers: { origin: "https://attacker.example" },
      }),
    );
    expect(response.headers.get("access-control-allow-origin")).toBeNull();
  });
});
