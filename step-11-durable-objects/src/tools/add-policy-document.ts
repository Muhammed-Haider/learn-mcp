import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import { replaceDocument } from "../search/documents";
import type { Embedded } from "../search/embed";
import { DocumentFormatError, MAX_RULES, splitIntoPassages, type SplitDocument } from "../search/passages";
import type { TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";
import type { LimitWrite } from "./write-limit";

// Lets a company admin add or replace one of the company's policy documents
// in the chat: split into one passage per numbered rule, embedded through
// the Worker's AI binding, and swapped in for the previous version in ONE
// transaction, so a search never sees half a document. The company comes
// from the token; the document id only names a document within it, so an
// admin of A naming B's document id just writes A's own document.

const MAX_LENGTH = 20_000;

export function registerAddPolicyDocument(
  server: McpServer,
  db: Db,
  ctx: TenantContext,
  embed: (texts: string[]) => Promise<Embedded>,
  limitWrite: LimitWrite,
): void {
  server.registerTool(
    "add_policy_document",
    {
      title: "Add or replace a policy document",
      description:
        "Add a sales policy document to the user's own company, or replace the existing one with the same document_id, " +
        "so search_sales_policy can find and cite its rules. Only company admins may use it. " +
        "The text must start with a title line ('# Discount policy') and have one rule per line, numbered '1.', '2.', ...; " +
        `each numbered rule becomes one searchable passage (at most ${MAX_RULES} rules, ${MAX_LENGTH} characters). ` +
        "Replacing removes every rule of the previous version, so confirm with the user before replacing a document they didn't mean to change.",
      inputSchema: z.object({
        document_id: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,62}$/, "Use a short id of lower-case letters, digits and hyphens, such as 'discounts'.")
          .describe("A short id for the document, such as 'discounts'. The same id replaces that document."),
        text: z
          .string()
          .min(1, "The document is empty.")
          .max(MAX_LENGTH, `The document is longer than ${MAX_LENGTH} characters. Split it into smaller documents.`)
          .describe("The whole document: a '# Title' line, then numbered rules, one per line."),
      }),
      outputSchema: z.object({
        document_id: z.string(),
        title: z.string(),
        passages: z.number().int(),
        replaced: z.boolean(),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async ({ document_id, text }) => {
      const refused = await limitWrite("add_policy_document");
      if (refused) return refused;
      // The role was read from the membership table on this request.
      if (ctx.role !== "admin") {
        return toolError(
          "Forbidden (403): add_policy_document is only for company admins, and this user is a member. " +
            "Don't retry; tell the user to ask one of their company's admins.",
        );
      }

      let doc: SplitDocument;
      try {
        doc = splitIntoPassages(text);
      } catch (error) {
        if (error instanceof DocumentFormatError) return toolError(`${error.message} Fix the document and call again.`);
        throw error;
      }

      // Embed before opening the transaction, so a slow model call never
      // holds the database, and a failed one changes nothing.
      let embedded: Embedded;
      try {
        embedded = await embed(doc.passages.map((p) => p.content));
      } catch (error) {
        logToolFailure(ctx, "add_policy_document", error);
        return toolError("The embeddings model didn't answer, so nothing was changed. Try again in a few seconds.");
      }

      let replaced: boolean;
      try {
        replaced = await db(
          (client) => replaceDocument(client, ctx.orgId, document_id, doc, embedded.vectors, embedded.model),
          { write: true },
        );
      } catch (error) {
        return databaseError(ctx, "add_policy_document", error, "Nothing was changed. Try again in a few seconds.");
      }

      const summary =
        `${replaced ? "Replaced" : "Added"} "${doc.title}" (${document_id}) with ${doc.passages.length} rules. ` +
        "search_sales_policy can now find and cite them.";
      return {
        content: [{ type: "text", text: summary }],
        structuredContent: { document_id, title: doc.title, passages: doc.passages.length, replaced },
      };
    },
  );
}
