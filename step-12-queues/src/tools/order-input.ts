import { z } from "zod";
import { isoDate, todayUtc } from "./dates";

// The parts of an order that create_order and the draft tools both take, so
// they accept exactly the same values. Bulk imports check their rows with the
// same rules (src/imports/check-rows.ts).

export const orderItem = z.object({
  product: z
    .string()
    .trim()
    .min(1, "Each line needs a product name.")
    .max(200, "A product name can be at most 200 characters.")
    .describe("The product's exact name, as in the catalogue."),
  quantity: z
    .number()
    .int("The quantity must be a whole number.")
    .min(1, "The quantity must be at least 1.")
    .max(10_000, "The quantity can be at most 10,000.")
    .describe("How many, from 1 to 10,000."),
});

export const orderCustomer = z
  .string()
  .trim()
  .min(1, "Give the customer's exact name or email.")
  .max(200, "The customer can be at most 200 characters.")
  .describe("The customer's exact name or email.");

export const orderItems = z
  .array(orderItem)
  .min(1, "An order needs at least one product.")
  .max(20, "An order can have at most 20 products.")
  .refine(
    (items) => new Set(items.map((i) => i.product.toLowerCase())).size === items.length,
    "Each product may appear once: add the quantities of repeated products together.",
  );

export const orderDate = isoDate("order")
  .refine((d) => d <= todayUtc(), "The order date can't be in the future.")
  .optional()
  .describe("The order date as YYYY-MM-DD, today or earlier. Leave out for today.");

export const recordedOrder = {
  order_id: z.string(),
  order_no: z.string(),
  order_date: z.string(),
  customer: z.string(),
  lines: z.array(z.object({ product: z.string(), quantity: z.number(), unit_price: z.number(), amount: z.number() })),
  total: z.number(),
};
