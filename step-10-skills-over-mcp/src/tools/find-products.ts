import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Db } from "../db/client";
import { logToolFailure } from "../log";
import type { Embedded } from "../search/embed";
import { nearestProducts, otherModels, type ScoredProduct, thresholdFor } from "../search/search";
import type { TenantContext } from "../tenant/context";
import { databaseError, toolError } from "./errors";

// Finds the company's products by what they do, from their descriptions
// ("something to charge a phone away from a socket"), when the user doesn't
// know the product's name. Exact names and codes are better found by words;
// see step 08's hybrid-search check before adding that here.

const product = z.object({
  name: z.string(),
  category: z.string(),
  list_price: z.number(),
  description: z.string(),
  similarity: z.number(),
});

export function registerFindProducts(
  server: McpServer,
  db: Db,
  ctx: TenantContext,
  embed: (texts: string[]) => Promise<Embedded>,
): void {
  server.registerTool(
    "find_products",
    {
      title: "Find products by description",
      description:
        "Find the user's own company's products by what they are for, in plain words (for example 'something to keep a laptop " +
        "cool' or 'a cable for a TV'), using each product's description. Returns the closest products with name, category, " +
        "list price (in the company's own currency, from get_company_settings) and description, closest first. Mention the products you use by name. If nothing is close enough " +
        "the result says abstained: tell the user the catalogue has nothing like that, without inventing a product. " +
        "For an exact product name, list_orders and get_sales_summary already know the names.",
      inputSchema: z.object({
        description: z
          .string()
          .trim()
          .min(3, "Describe the product in at least 3 characters.")
          .max(300, "Keep the description under 300 characters.")
          .describe("What the user is looking for, in their own words."),
        limit: z
          .number()
          .int("The limit must be a whole number from 1 to 10.")
          .min(1, "The limit must be at least 1.")
          .max(10, "The limit can be at most 10.")
          .default(5)
          .describe("Most products to return, from 1 to 10. Defaults to 5."),
      }),
      outputSchema: z.object({
        description: z.string(),
        abstained: z.boolean(),
        products: z.array(product),
        threshold: z.number(),
        message: z.string(),
      }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ description, limit }) => {
      let embedded: Embedded;
      try {
        embedded = await embed([description]);
      } catch (error) {
        logToolFailure(ctx, "find_products", error);
        return toolError("The product search couldn't read the description right now. Try again in a few seconds.");
      }
      const { model } = embedded;
      const threshold = thresholdFor(model, "product");

      let nearest: ScoredProduct[];
      let models: string[] = [];
      try {
        [nearest, models] = await db(async (client) => {
          const found = await nearestProducts(client, ctx.orgId, embedded.vectors[0]!, model, limit);
          return [found, found.length === 0 ? await otherModels(client, ctx.orgId, "products") : []] as const;
        });
      } catch (error) {
        return databaseError(ctx, "find_products", error, "Try the same search again in a few seconds.");
      }
      if (nearest.length === 0 && models.length > 0) {
        return toolError(
          `This company's product descriptions were embedded with ${models.join(", ")}, but searches use ${model}. ` +
            "Tell the user the product search needs re-indexing: an admin runs npm run embed for this company.",
        );
      }

      const products = nearest.filter((p) => p.similarity >= threshold);
      if (products.length === 0) {
        const message = "No product in this company's catalogue is close enough to that description. Say so; don't invent a product.";
        return {
          content: [{ type: "text", text: message }],
          structuredContent: { description, abstained: true, products: [], threshold, message },
        };
      }
      const message = "The closest products, closest first. Mention the ones you use by name.";
      const text =
        `${message}\n` +
        products.map((p) => `- ${p.name} (${p.category}, ${p.list_price} PKR) [similarity ${p.similarity}]: ${p.description}`).join("\n");
      return {
        content: [{ type: "text", text }],
        structuredContent: { description, abstained: false, products, threshold, message },
      };
    },
  );
}
