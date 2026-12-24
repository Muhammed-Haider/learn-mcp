import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { withDb } from "../src/db/client";
import { TEST_MODEL } from "../src/search/models";
import { thresholdFor } from "../src/search/search";
import { testEmbed } from "../src/search/test-embedder";
import type { PolicyFile } from "../scripts/lib/policies";
import { runRetrievalEval, type QuestionSet } from "../scripts/lib/retrieval-eval";
import set from "../evals/retrieval.json";
import aCredit from "../data/policies/company-a/credit-terms.md?raw";
import aDiscounts from "../data/policies/company-a/discounts.md?raw";
import aReturns from "../data/policies/company-a/returns.md?raw";
import bCredit from "../data/policies/company-b/credit-terms.md?raw";
import bDiscounts from "../data/policies/company-b/discounts.md?raw";
import bReturns from "../data/policies/company-b/returns.md?raw";

// CI's half of the retrieval eval: the same twelve questions and the same
// search as npm run eval:retrieval, with the test embedder so it needs no
// network. It can't judge retrieval quality (the real model's run does), but
// it fails the build if a change to the splitter, the SQL, the threshold or
// the policies makes either number drop below the baseline.

const files = (discounts: string, returns: string, credit: string): PolicyFile[] => [
  { documentId: "discounts", text: discounts },
  { documentId: "returns", text: returns },
  { documentId: "credit-terms", text: credit },
];

describe("retrieval question set (test embedder)", () => {
  it("has twelve questions: five answerable and one off-topic per company", () => {
    const questions = (set as QuestionSet).questions;
    expect(questions).toHaveLength(12);
    for (const company of ["company-a", "company-b"]) {
      const mine = questions.filter((q) => q.company === company);
      expect(mine.filter((q) => q.expect === "abstain")).toHaveLength(1);
      expect(mine.filter((q) => q.expect !== "abstain")).toHaveLength(5);
    }
  });

  it("keeps found-in-the-top-3 and correct abstentions at or above the baseline", async () => {
    const report = await withDb(env.OWNER_DATABASE_URL, async (db) => {
      try {
        return await runRetrievalEval(
          db,
          set as QuestionSet,
          {
            "company-a": files(aDiscounts, aReturns, aCredit),
            "company-b": files(bDiscounts, bReturns, bCredit),
          },
          async (texts) => texts.map(testEmbed),
          TEST_MODEL,
          thresholdFor(TEST_MODEL),
        );
      } finally {
        await db.query("ROLLBACK");
      }
    });
    const baseline = (set as QuestionSet).baseline[TEST_MODEL]!;
    const failed = report.results.filter((r) => !r.passed).map((r) => `${r.company}: ${r.question}`);
    expect(failed, "questions that failed").toEqual([]);
    expect(report.found_in_top_3).toBeGreaterThanOrEqual(baseline.found_in_top_3);
    expect(report.correct_abstentions).toBeGreaterThanOrEqual(baseline.correct_abstentions);
  });
});
