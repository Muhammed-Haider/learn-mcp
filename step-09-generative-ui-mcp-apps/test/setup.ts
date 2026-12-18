import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeAll } from "vitest";
import { connectNewUser } from "./auth-helper";
import { useToken } from "./mcp-client";

// Runs before each test file: create Better Auth's tables in the local D1,
// then sign up a user and send their token with every /mcp request the
// file makes (tests that need no token or another user say so).
beforeAll(async () => {
  await applyD1Migrations(env.AUTH_DB, env.TEST_MIGRATIONS);
  useToken((await connectNewUser()).token);
});
