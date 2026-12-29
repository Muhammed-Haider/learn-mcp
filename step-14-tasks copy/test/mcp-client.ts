import { exports } from "cloudflare:workers";

// A tiny MCP client for tests. It sends one JSON-RPC request to /mcp the way a
// 2026-07-28 client does: no session and no handshake, with the protocol
// version and client capabilities carried on the request itself.
const PROTOCOL_VERSION = "2026-07-28";

// The parts of a JSON-RPC reply these tests read. A reply has either a result
// or an error. Tool results are typed loosely on purpose: each test checks the
// fields it cares about.
export interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  tools?: { name: string; annotations?: Record<string, boolean>; inputSchema?: { properties?: Record<string, unknown> } }[];
  resources?: { uri: string; name: string; title?: string; mimeType?: string }[];
  resourceTemplates?: { uriTemplate: string; name: string }[];
  contents?: { uri: string; mimeType?: string; text?: string }[];
  ttlMs?: number;
  cacheScope?: string;
}

export interface McpReply {
  jsonrpc: "2.0";
  id: number;
  result?: ToolResult;
  error?: { code: number; message: string };
}

// The access token sent with every request (set by test/setup.ts).
let bearer: string | undefined;
export function useToken(token: string | undefined): void {
  bearer = token;
}
export function currentToken(): string | undefined {
  return bearer;
}

export async function mcpRequest(
  method: string,
  params: Record<string, unknown>,
  id = 1,
): Promise<{ status: number; body: McpReply }> {
  const response = await mcpFetch(method, params, id);
  return { status: response.status, body: (await response.json()) as McpReply };
}

// Sends the request to the Worker and returns the raw HTTP response.
export function mcpFetch(method: string, params: Record<string, unknown>, id = 1): Promise<Response> {
  return exports.default.fetch(mcpHttpRequest(method, params, id));
}

// Client capabilities of a client that knows the Tasks extension (step 14).
export const WITH_TASKS = { extensions: { "io.modelcontextprotocol/tasks": {} } };

// Builds the HTTP request, so a test can also send it to a handler of its own.
export function mcpHttpRequest(
  method: string,
  params: Record<string, unknown>,
  id = 1,
  token: string | undefined = bearer,
  clientCapabilities: Record<string, unknown> = {},
): Request {
  return new Request("https://example.com/mcp", {
    method: "POST",
    headers: {
      ...(token && { authorization: `Bearer ${token}` }),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // Spec headers: the server cross-checks them against the body.
      ...(typeof params.name === "string" && { "mcp-name": params.name }),
      ...(typeof params.uri === "string" && { "mcp-name": params.uri }),
      ...(typeof params.taskId === "string" && { "mcp-name": params.taskId }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
        },
      },
    }),
  });
}

export function callTool(name: string, args: Record<string, unknown>, id = 1) {
  return mcpRequest("tools/call", { name, arguments: args }, id);
}

// Returns the reply's result, or fails the test with the server's error.
export function resultOf(reply: McpReply): ToolResult {
  if (!reply.result) {
    throw new Error(`Expected a result, got error ${JSON.stringify(reply.error)}`);
  }
  return reply.result;
}
