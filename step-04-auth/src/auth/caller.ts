import type { AuthInfo } from "@modelcontextprotocol/server";
import { TENANT_CLAIM } from "./config";

// Who is calling: the identity every tool handler works with. It is built
// only from the verified access token and the membership table, never from
// tool arguments, so a model (or a prompt injection) can't claim to be
// someone else or reach another company.
export interface Caller {
  userId: string; // the token's `sub`
  orgId: string; // the company chosen when the user connected (the `tenant` claim)
  role: Role; // looked up in the membership table on THIS request
}

// Better Auth's organization roles are "owner", "admin" and "member" (and a
// member can hold several, comma-separated). This server only needs two.
export type Role = "admin" | "member";

function toRole(stored: string): Role {
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// Reads the user's CURRENT role in the company from D1. Called on every MCP
// request, so removing someone or demoting them takes effect on their next
// call, even though their token is still valid for up to an hour.
// Returns null when they are no longer a member.
export async function lookupRole(db: D1Database, userId: string, orgId: string): Promise<Role | null> {
  const row = await db
    .prepare(`SELECT role FROM member WHERE userId = ? AND organizationId = ?`)
    .bind(userId, orgId)
    .first<{ role: string }>();
  return row ? toRole(row.role) : null;
}

// The user and company named in a verified token, or null if either is missing.
export function identityFromClaims(claims: { sub?: string; [claim: string]: unknown }): { userId: string; orgId: string } | null {
  const userId = claims.sub;
  const orgId = claims[TENANT_CLAIM];
  if (typeof userId !== "string" || userId === "" || typeof orgId !== "string" || orgId === "") return null;
  return { userId, orgId };
}

// The MCP SDK hands the factory an AuthInfo for each request. We carry the
// Caller in its `extra` field, and read it back with this.
export function callerFromAuthInfo(authInfo: AuthInfo | undefined): Caller {
  const caller = authInfo?.extra?.caller as Caller | undefined;
  // Only reachable if /mcp were served without requireMcpAuth: fail closed.
  if (!caller) throw new Error("No verified caller on this MCP request");
  return caller;
}
