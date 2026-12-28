# Sample sales policies

Short sales policies for two companies, loaded with `npm run embed` (see `scripts/embed.ts`). Each file is one document: a `# Title` on line 1, an owner line, then one numbered rule per line. Each rule becomes one passage, cited by its file and line.

- `company-a/`: a distributor on the shared tier. Sales staff may give up to **15%** off without approval.
- `company-b/`: a larger retailer on the dedicated tier, with stricter rules. Sales staff may give up to **10%** off without approval.

Both companies have the same three documents (`discounts`, `returns`, `credit-terms`), so the same question gets each company's own rule.
