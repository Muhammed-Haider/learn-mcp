import { beforeAll, describe, expect, it } from "vitest";
import skillMd from "../src/skills/v1/monthly-sales-review/SKILL.md?raw";
import { connectNewUser } from "./auth-helper";
import { type McpReply, mcpRequest, useToken } from "./mcp-client";

// Skills over MCP (step 10) as a client sees it: the extension declared, the
// shared monthly-sales-review skill listed and fetched, and every file read
// back with exactly the digest and size the manifest promised. A client that
// finds a mismatch must refuse the skill, so these are the checks it makes.
// Cross-company checks are in test/tenancy/cross-tenant.test.ts.

const EXTENSION = "io.modelcontextprotocol/skills";
const SKILL_URI = "skill://stockroom/v1/monthly-sales-review/SKILL.md";

interface SkillEntry {
  uri: string;
  frontmatter: { name: string; description: string; metadata?: Record<string, unknown> };
  resources: { uri: string; digest: string; size: number }[] | "dynamic";
}
// The skills methods aren't in mcp-client's ToolResult type: read them loosely.
type Loose = Record<string, unknown>;
const loose = (reply: McpReply) => (reply.result ?? {}) as unknown as Loose;

async function sha256(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return `sha256:${[...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

beforeAll(async () => {
  const member = await connectNewUser("Skills Reader");
  useToken(member.token);
});

describe("skills extension", () => {
  it("declares the skills extension beside resources in the server's capabilities", async () => {
    const { body } = await mcpRequest("server/discover", {});
    const capabilities = loose(body).capabilities as Loose | undefined;
    expect(capabilities?.resources).toBeDefined();
    expect((capabilities?.extensions as Loose | undefined)?.[EXTENSION]).toBeDefined();
  });

  it("lists the shared monthly-sales-review skill, privately cached", async () => {
    const { status, body } = await mcpRequest("skills/list", {});
    expect(status).toBe(200);
    const result = loose(body);
    expect(result.cacheScope).toBe("private");
    expect(result.ttlMs).toBe(0);
    const skills = result.skills as SkillEntry[];
    expect(skills.map((s) => s.uri)).toEqual([SKILL_URI]);
    expect(skills[0]!.frontmatter.name).toBe("monthly-sales-review");
  });

  it("gets the skill by URI, the same entry as the list", async () => {
    const [list, get] = await Promise.all([mcpRequest("skills/list", {}), mcpRequest("skills/get", { uri: SKILL_URI })]);
    const result = loose(get.body);
    expect(result.cacheScope).toBe("private");
    expect(result.skill).toEqual((loose(list.body).skills as SkillEntry[])[0]);
  });

  it("refuses an unknown skill URI with invalid params", async () => {
    for (const uri of [
      "skill://stockroom/v1/no-such-skill/SKILL.md",
      "skill://stockroom/v2/monthly-sales-review/SKILL.md",
      "skill://stockroom/company/company-playbook/SKILL.md",
    ]) {
      const { body } = await mcpRequest("skills/get", { uri });
      expect(body.result, uri).toBeUndefined();
      expect(body.error?.code, uri).toBe(-32602);
    }
  });

  it("serves every file in the manifest with exactly its digest and size", async () => {
    const { body } = await mcpRequest("skills/get", { uri: SKILL_URI });
    const entry = loose(body).skill as SkillEntry;
    expect(Array.isArray(entry.resources)).toBe(true);
    const resources = entry.resources as Exclude<SkillEntry["resources"], "dynamic">;
    expect(resources.map((r) => r.uri).sort()).toEqual([
      "skill://stockroom/v1/monthly-sales-review/SKILL.md",
      "skill://stockroom/v1/monthly-sales-review/references/report-template.md",
      "skill://stockroom/v1/monthly-sales-review/references/widgets.md",
    ]);
    for (const resource of resources) {
      const read = await mcpRequest("resources/read", { uri: resource.uri });
      const result = read.body.result!;
      expect(result.cacheScope, resource.uri).toBe("private");
      const [content] = result.contents ?? [];
      expect(content, resource.uri).toMatchObject({ uri: resource.uri, mimeType: "text/markdown" });
      const text = content!.text ?? "";
      expect(new TextEncoder().encode(text).byteLength, resource.uri).toBe(resource.size);
      expect(await sha256(text), resource.uri).toBe(resource.digest);
    }
  });

  it("publishes frontmatter that matches SKILL.md itself", async () => {
    const { body } = await mcpRequest("skills/get", { uri: SKILL_URI });
    const { frontmatter } = loose(body).skill as SkillEntry;
    const header = skillMd.split("---")[1] ?? "";
    expect(header).toContain(`name: ${frontmatter.name}`);
    expect(header).toContain(`description: ${frontmatter.description}`);
    expect(frontmatter.metadata).toEqual({ version: "1" });
  });

  it("refuses a file that isn't in the manifest", async () => {
    for (const uri of [
      "skill://stockroom/v1/monthly-sales-review/references/secret.md",
      "skill://stockroom/v1/monthly-sales-review/../../../wrangler.jsonc",
    ]) {
      const { body } = await mcpRequest("resources/read", { uri });
      expect(body.result?.contents ?? [], uri).toEqual([]);
      expect(body.error?.code, uri).toBe(-32602);
    }
  });

  it("keeps resources/list to the widgets: skills are found through skills/list", async () => {
    const { body } = await mcpRequest("resources/list", {});
    const uris = (body.result?.resources ?? []).map((r) => r.uri);
    expect(uris.every((uri) => uri.startsWith("ui://"))).toBe(true);
  });
});
