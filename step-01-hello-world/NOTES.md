Live MCP URL: https://learn-mcp-step-01.iamhaider072.workers.dev/mcp

# Step 01 notes: Hello World MCP server

A minimal, stateless remote MCP server on Cloudflare Workers with two tools:
`greet` (required `name`) and `get_time` (optional IANA `timezone`, UTC by default).

## How it works

- `src/index.ts` creates Cloudflare's `createMcpHandler` once, at module level, and serves it at `/mcp`. Every other path returns 404.
- `src/server.ts` is the factory the handler calls on **every request**. It builds a fresh `McpServer` and registers the tools, so nothing about one request is kept for the next.
- `src/tools/` holds one file per tool: a Zod input schema, a text reply plus `structuredContent`, and read-only annotations.

## Run it locally

```powershell
npm install
npm run dev
```

The server runs at `http://localhost:8787/mcp`. To inspect it, run `npm run inspector` in a second terminal, set **Transport** to **Streamable HTTP** and **URL** to `http://localhost:8787/mcp`, then click **Connect** and **List Tools**.

Command-line alternative:

```powershell
npx @modelcontextprotocol/inspector@2.17.0 --cli http://localhost:8787/mcp --transport http --method tools/call --tool-name greet --tool-arg name=Muhammad
```

If the Inspector times out locally, an old `wrangler dev` may still hold port 8787. End any leftover `workerd.exe` in Task Manager and start again.

## Test it

```powershell
npm run typecheck
npm test
```

`typecheck` regenerates the Worker types (`wrangler types`) and runs TypeScript 7 with no output files. `test` runs Vitest inside the Workers runtime, using a small test client in `test/mcp-client.ts`:

- `test/stateless.test.ts` sends 20 overlapping `greet` calls, from both 2026-07-28 clients and older clients, and checks that each reply carries its own name. That proves the server keeps no state between requests.
- `test/tools.test.ts` checks the tool list and annotations, the greeting, the rejection of a missing, empty, too-long or hidden-character name, UTC as the default zone, a named zone, and the error for an unknown zone.

## Deploy it

```powershell
npx wrangler login
npm run deploy
```

The account needs a workers.dev subdomain, which you register once in the Cloudflare dashboard. The MCP URL is `https://learn-mcp-step-01.<subdomain>.workers.dev/mcp`.

## Connect it

- **claude.ai / Claude Desktop:** Settings → Connectors → Add custom connector, paste the URL, no auth.
- **ChatGPT:** Settings → Apps → Advanced → developer mode, then Create with the URL and **No authentication**. In chat, pick it with `@`.

Screenshots of the model calling `greet` are in `claude.png` and `chatgpt.png`.

## Things I learned

- The 2026-07-28 spec has no sessions and no `initialize` handshake. Each request carries its protocol version and client capabilities in `_meta`.
- Sharing one `McpServer` at module level makes overlapping requests from older clients fail with HTTP 500, because a server holds one transport at a time. Build it inside the factory.
- Versions differ from the docs: `@modelcontextprotocol/server` is 2.4.0 (required by `agents` 0.34.1), and the Workers test pool is now `@cloudflare/vitest-plugin`.
