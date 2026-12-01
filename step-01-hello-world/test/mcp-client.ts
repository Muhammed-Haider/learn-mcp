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
  tools?: { name: string; annotations?: Record<string, boolean> }[];
}

export interface McpReply {
  jsonrpc: "2.0";
  id: number;
  result?: ToolResult;
  error?: { code: number; message: string };
}

export async function mcpRequest(
  method: string,
  params: Record<string, unknown>,
  id = 1,
): Promise<{ status: number; body: McpReply }> {
  const response = await exports.default.fetch("https://example.com/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      // Spec headers: the server cross-checks them against the body.
      ...(typeof params.name === "string" && { "mcp-name": params.name }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": PROTOCOL_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
  return { status: response.status, body: (await response.json()) as McpReply };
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
