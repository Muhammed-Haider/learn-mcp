// Splits a policy document into passages, one numbered rule per passage
// (book lesson 19.13: a rule is what an answer cites). No imports, so the
// add_policy_document tool and `npm run embed` split documents the same way.
//
// The expected shape, as in data/policies/*/*.md:
//   # Discount policy                       <- line 1: the title
//   Owner: Sales manager. ...               <- optional lines of context
//
//   1. Sales staff may give up to ...       <- each numbered line is a rule
//   2. ...
// A passage's line is its line in the document, counting the title and
// blank lines, so a person who opens the file finds the rule on that line.

export interface Passage {
  line: number;
  content: string;
}

export interface SplitDocument {
  title: string;
  passages: Passage[];
}

export const MAX_RULES = 100;
export const MAX_RULE_LENGTH = 2000;

export class DocumentFormatError extends Error {
  override name = "DocumentFormatError";
}

export function splitIntoPassages(text: string): SplitDocument {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const titleLine = lines.find((l) => l.trim() !== "");
  const title = titleLine?.trim().match(/^#\s+(.+)$/)?.[1]?.trim();
  if (!title) throw new DocumentFormatError('The document must start with a title line, such as "# Discount policy".');

  const passages: Passage[] = [];
  lines.forEach((l, i) => {
    const rule = l.match(/^\s*\d+[.)]\s+(.+?)\s*$/)?.[1];
    if (rule) passages.push({ line: i + 1, content: rule });
  });
  if (passages.length === 0) {
    throw new DocumentFormatError('The document has no numbered rules. Write each rule on its own line, as "1. ...".');
  }
  if (passages.length > MAX_RULES) {
    throw new DocumentFormatError(`The document has ${passages.length} rules; the limit is ${MAX_RULES}. Split it into smaller documents.`);
  }
  const long = passages.find((p) => p.content.length > MAX_RULE_LENGTH);
  if (long) {
    throw new DocumentFormatError(`The rule on line ${long.line} is longer than ${MAX_RULE_LENGTH} characters. Split it into shorter rules.`);
  }
  return { title, passages };
}
