// npm run check:skills
// Calls the deployed server's Skills over MCP methods as one signed-in user,
// for clients that don't support skills yet: skills/list, then skills/get and
// resources/read for every file each skill lists, and checks every file's
// sha256 digest and size against the manifest.
//
// It needs that user's access token in MCP_TOKEN (copy it from the MCP
// Inspector after signing in). Set it in your own terminal only, never in a
// file or a chat:
//   $env:MCP_TOKEN = Read-Host "Access token"
// Optionally point it at another server with MCP_URL (default: step 10's).
import { createHash } from "node:crypto";

const url = process.env.MCP_URL ?? "https://learn-mcp-step-10.iamhaider072.workers.dev/mcp";
const token = process.env.MCP_TOKEN;
if (!token) {
  console.error('Set MCP_TOKEN first, in your own terminal: $env:MCP_TOKEN = Read-Host "Access token"');
  process.exit(1);
}

const PROTOCOL_VERSION = "2026-07-28";
let nextId = 1;

type Manifest = { uri: string; digest: string; size: number };
type Skill = { uri: string; frontmatter: { name: string; description: string }; resources: Manifest[] };

// One JSON-RPC request, with the spec's headers. The reply may be plain JSON
// or a single server-sent event, depending on the server.
async function rpc(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": PROTOCOL_VERSION,
      "mcp-method": method,
      ...(typeof params.uri === "string" && { "mcp-name": params.uri }),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: nextId++,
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
  if (response.status === 401) throw new Error("401: the token is missing, wrong or expired. Copy a fresh one.");
  const text = await response.text();
  const json = text.startsWith("{") ? text : (text.match(/^data: (.*)$/m)?.[1] ?? "");
  const reply = JSON.parse(json) as { result?: Record<string, unknown>; error?: { code: number; message: string } };
  if (reply.error) throw new Error(`${method} failed: ${reply.error.code} ${reply.error.message}`);
  return reply.result ?? {};
}

const list = await rpc("skills/list", {});
const skills = (list.skills ?? []) as Skill[];
console.log(`skills/list: ${skills.length} skill(s), cacheScope ${String(list.cacheScope)}, ttlMs ${String(list.ttlMs)}`);

let problems = 0;
for (const skill of skills) {
  console.log(`\n${skill.frontmatter.name}  (${skill.uri})`);
  const got = await rpc("skills/get", { uri: skill.uri });
  console.log(`  skills/get: cacheScope ${String(got.cacheScope)}`);
  for (const file of skill.resources) {
    const read = await rpc("resources/read", { uri: file.uri });
    const body = ((read.contents ?? []) as { text?: string }[])[0]?.text ?? "";
    const bytes = Buffer.from(body, "utf8");
    const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
    const ok = digest === file.digest && bytes.length === file.size;
    if (!ok) problems++;
    console.log(`  ${ok ? "ok  " : "BAD "} ${file.uri}  ${bytes.length} bytes  ${file.digest.slice(0, 19)}…`);
  }
}

// The company playbook is the one file that differs per company: print it so
// two users can compare what each one sees.
const playbook = skills.find((s) => s.frontmatter.name === "company-playbook");
if (playbook) {
  const read = await rpc("resources/read", { uri: playbook.resources[0].uri });
  const text = ((read.contents ?? []) as { text?: string }[])[0]?.text ?? "";
  console.log(`\nThis company's playbook data:\n${text.slice(text.indexOf("```json"))}`);
} else {
  console.log("\nNo company-playbook skill: this company has no playbook yet.");
}

console.log(problems === 0 ? "\nEvery file matches its digest." : `\n${problems} file(s) don't match their digest.`);
process.exit(problems === 0 ? 0 : 1);
