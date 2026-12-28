import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { embed } from "../src/search/embed";
import { checkVectors, DIMENSIONS, EmbeddingError, TEST_MODEL } from "../src/search/models";
import { DocumentFormatError, splitIntoPassages } from "../src/search/passages";
import { testEmbed } from "../src/search/test-embedder";

// Step 08: the pieces search by meaning is built from, checked without a
// database or a network. Retrieval quality is measured separately, with the
// real model (npm run eval:retrieval).

const cosine = (a: number[], b: number[]) => a.reduce((sum, x, i) => sum + x * b[i]!, 0);

describe("the test embedder", () => {
  it("is what the tests use, and gives 1,024 numbers per text", async () => {
    const { model, vectors } = await embed(env, ["Can I give a new customer 15% off?", "Returns policy"]);
    expect(model).toBe(TEST_MODEL);
    expect(vectors).toHaveLength(2);
    for (const v of vectors) expect(v).toHaveLength(DIMENSIONS);
  });

  it("is deterministic: the same text always gives the same vector", () => {
    expect(testEmbed("A refund for an opened item")).toEqual(testEmbed("A refund for an opened item"));
  });

  it("puts texts that share meaning-words closer than unrelated ones", () => {
    const question = testEmbed("Can I get my money back for opened earbuds?");
    const returnsRule = testEmbed("Earbuds and headphones can't be returned once opened, for hygiene reasons.");
    const creditRule = testEmbed("Approved trade customers pay within 30 days of the invoice date.");
    expect(cosine(question, returnsRule)).toBeGreaterThan(cosine(question, creditRule));
  });

  it("still gives a direction to a text with no meaning-words", () => {
    const v = testEmbed("the and of");
    expect(Math.hypot(...v)).toBeCloseTo(1);
  });
});

describe("the dimension check", () => {
  it("fails loudly on a vector that isn't 1,024 numbers", () => {
    expect(() => checkVectors([new Array(1023).fill(0)], 1, "some-model")).toThrow(EmbeddingError);
    expect(() => checkVectors([new Array(1023).fill(0)], 1, "some-model")).toThrow(/1023 numbers/);
  });

  it("fails when the model returns fewer vectors than texts", () => {
    expect(() => checkVectors([new Array(DIMENSIONS).fill(0)], 2, "some-model")).toThrow(/1 vectors for 2 texts/);
  });

  it("fails on a non-number", () => {
    const v = new Array(DIMENSIONS).fill(0);
    v[5] = Number.NaN;
    expect(() => checkVectors([v], 1, "some-model")).toThrow(/non-number/);
  });
});

describe("splitting a document into passages", () => {
  const doc = [
    "# Discount policy",
    "Owner: Sales manager.",
    "",
    "1. Sales staff may give up to 15% off without approval.",
    "2. Above 15% needs the sales manager's approval.",
  ].join("\n");

  it("makes one passage per numbered rule, with its line in the document", () => {
    expect(splitIntoPassages(doc)).toEqual({
      title: "Discount policy",
      passages: [
        { line: 4, content: "Sales staff may give up to 15% off without approval." },
        { line: 5, content: "Above 15% needs the sales manager's approval." },
      ],
    });
  });

  it("counts lines the same with Windows line endings", () => {
    expect(splitIntoPassages(doc.replace(/\n/g, "\r\n")).passages[0]?.line).toBe(4);
  });

  it("refuses a document with no title or no rules", () => {
    expect(() => splitIntoPassages("1. A rule with no title")).toThrow(DocumentFormatError);
    expect(() => splitIntoPassages("# A title\nJust prose, no rules.")).toThrow(/no numbered rules/);
  });
});
