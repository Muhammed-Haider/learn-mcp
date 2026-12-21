import { DIMENSIONS } from "./models.ts";

// A deterministic stand-in for bge-m3, so tests and CI need no network and
// no Cloudflare login (book field guide F4: "test-lexicon-v1", not a model).
//
// How it works: lower-case the text, drop filler words, map a few business
// synonyms to one word ("refund" and "money back" both become "return"),
// trim simple endings, then add 1 to one of 1,024 slots per remaining word,
// picked by a hash of the word. Texts that share words point the same way,
// so cosine similarity rises with shared meaning-words, which is enough to
// test the wiring: the right company, citations, the threshold, abstaining.
// It knows nothing about meaning beyond its word list, so retrieval QUALITY
// is measured with the real model (npm run eval:retrieval).

const STOPWORDS = new Set(
  ("a an and are as at be by can could do does for from get gets give has have how i if in into is it its " +
    "may me might must my no not of on or our per should so than that the their them then there these they " +
    "this to up us was we what when where which who will with within without would you your").split(" "),
);

// Phrases first (matched on the whole text), then single words.
const PHRASES: [RegExp, string][] = [
  [/\bmoney back\b/g, "return"],
  [/\bsend (it |them )?back\b/g, "return"],
  [/\bpay later\b/g, "credit"],
  [/\bon account\b/g, "credit"],
  [/\bfirst order\b/g, "new customer"],
  [/\bfirst[- ]time\b/g, "new customer"],
  [/\bprice cut\b/g, "discount"],
  [/%|\bpercent\b/g, " percent "],
];

const SYNONYMS: Record<string, string> = {
  refund: "return",
  refunded: "return",
  returning: "return",
  exchange: "replace",
  replacement: "replace",
  off: "discount",
  reduction: "discount",
  markdown: "discount",
  payment: "pay",
  payments: "pay",
  paid: "pay",
  overdue: "late",
  unpaid: "late",
  owe: "balance",
  owing: "balance",
  boss: "manager",
  supervisor: "manager",
  opened: "open",
  unopened: "unopen",
  broken: "faulty",
  defective: "faulty",
  damaged: "faulty",
  earphones: "earbud",
  headset: "headphone",
  bill: "invoice",
};

function stem(word: string): string {
  if (word.length > 5 && word.endsWith("ing")) return word.slice(0, -3);
  if (word.length > 4 && word.endsWith("ed")) return word.slice(0, -2);
  if (word.length > 3 && word.endsWith("s") && !word.endsWith("ss")) return word.slice(0, -1);
  return word;
}

export function testTokens(text: string): string[] {
  let t = text.toLowerCase();
  for (const [pattern, replacement] of PHRASES) t = t.replace(pattern, ` ${replacement} `);
  const tokens: string[] = [];
  for (const raw of t.match(/[a-z0-9]+/g) ?? []) {
    if (STOPWORDS.has(raw)) continue;
    const word = SYNONYMS[raw] ?? raw;
    for (const part of word.split(" ")) tokens.push(stem(SYNONYMS[part] ?? part));
  }
  return tokens;
}

// FNV-1a: a small, fixed hash, so the same word lands in the same slot on
// every machine and every run.
function slot(word: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < word.length; i++) {
    hash ^= word.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash % DIMENSIONS;
}

export function testEmbed(text: string): number[] {
  const vector = new Array<number>(DIMENSIONS).fill(0);
  const tokens = testTokens(text);
  // A text with no meaning-words still needs a direction: an all-zero
  // vector has no cosine distance to anything (pgvector returns NaN).
  if (tokens.length === 0) vector[0] = 1;
  for (const token of tokens) vector[slot(token)] += 1;
  const length = Math.hypot(...vector);
  return vector.map((n) => n / length);
}
