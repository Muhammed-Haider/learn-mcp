import { z } from "zod";

// A calendar date as YYYY-MM-DD, shared by every tool that takes one.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isRealDate(d: string): boolean {
  // Round-trips the date, because Date.parse("2026-02-31") quietly rolls
  // over to March 3 instead of failing.
  const parsed = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === d;
}

export const isoDate = (which: string) =>
  z
    .string()
    .regex(ISO_DATE, `The ${which} date must look like 2026-03-31.`)
    .refine(isRealDate, `The ${which} date isn't a real calendar date.`);

// Today in UTC, the same calendar the database's order dates use.
export const todayUtc = () => new Date().toISOString().slice(0, 10);
