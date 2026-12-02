import { describe, expect, it } from "vitest";
import { mcpRequest, resultOf } from "./mcp-client";

interface PromptsResult {
  prompts?: { name: string; arguments?: { name: string; required?: boolean }[] }[];
  messages?: { role: string; content: { type: string; text: string } }[];
}

async function getPrompt(args?: Record<string, string>) {
  return (await mcpRequest("prompts/get", { name: "summarize_notes", ...(args && { arguments: args }) })).body;
}

describe("summarize_notes prompt", () => {
  it("is listed with one optional tag argument", async () => {
    const result = resultOf((await mcpRequest("prompts/list", {})).body) as PromptsResult;
    const prompt = result.prompts?.find((p) => p.name === "summarize_notes");
    expect(prompt?.arguments).toEqual([expect.objectContaining({ name: "tag", required: false })]);
  });

  it("without a tag, asks the model to page through list_notes and read every note", async () => {
    const result = resultOf(await getPrompt()) as PromptsResult;
    expect(result.messages).toHaveLength(1);
    const text = result.messages?.[0]?.content.text ?? "";
    expect(result.messages?.[0]?.role).toBe("user");
    expect(text).toContain("Call list_notes.");
    expect(text).toContain("nextCursor");
    expect(text).toContain("note://");
    expect(text).toContain("get_note");
  });

  // Claude sends tag: "" when the person leaves the box blank.
  it("treats an empty tag as all notes", async () => {
    const result = resultOf(await getPrompt({ tag: "" })) as PromptsResult;
    expect(result.messages?.[0]?.content.text).toContain("Call list_notes.");
  });

  it("with a tag, filters list_notes by that kind", async () => {
    const result = resultOf(await getPrompt({ tag: "follow_up" })) as PromptsResult;
    expect(result.messages?.[0]?.content.text).toContain("list_notes with kind 'follow_up'");
  });

  it("refuses an unknown tag with the valid kinds", async () => {
    const reply = await getPrompt({ tag: "urgent" });
    expect(reply.result).toBeUndefined();
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("call, meeting, follow_up, general");
  });

  it("suggests matching kinds through completion", async () => {
    const reply = await mcpRequest("completion/complete", {
      ref: { type: "ref/prompt", name: "summarize_notes" },
      argument: { name: "tag", value: "f" },
    });
    const result = resultOf(reply.body) as { completion?: { values: string[] } };
    expect(result.completion?.values).toEqual(["follow_up"]);
  });
});
