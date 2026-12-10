import { deleteTestBranch } from "./neon-test-branch.ts";

// Vitest calls the returned function once, after every test file has run,
// so the throwaway Neon branch made in vitest.config.ts is always removed.
export default function setup() {
  return () => deleteTestBranch();
}
