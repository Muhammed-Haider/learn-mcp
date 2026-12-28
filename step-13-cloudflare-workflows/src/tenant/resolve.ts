import type { AuthInfo } from "@modelcontextprotocol/server";
import { TENANT_CLAIM } from "../auth/config";
import { DatabaseUnavailableError, type Db, forTenant } from "../db/client";
import { connectionStringFor, readTenancy } from "../db/tenants";
import { type McpCall, logTenantRouted } from "../log";
import type { Role, TenantContext, Tier } from "./context";

// The one place a TenantContext is made. protectMcp calls resolveTenant once
// per /mcp request, after the token's signature, issuer, audience and expiry
// have been checked.

// Why a request was refused. Each becomes a 403 or 503 with a message the
// user can act on (see protect-mcp.ts).
export type TenantRefusal = "no-identity" | "not-a-member" | "no-database" | "database-down";

// What the server needs for one request: the context every tool gets, and the
// connection string to the company's database, which only server.ts uses.
// Tools never see it, so no tool can know or choose its tier.
export interface ResolvedTenant {
  ctx: TenantContext;
  connectionString: string;
}

export type TenantResult = ({ ok: true } & ResolvedTenant) | { ok: false; reason: TenantRefusal };

function toRole(stored: string): Role {
  // A member can hold several roles, comma-separated.
  const roles = stored.split(",").map((r) => r.trim());
  return roles.includes("admin") || roles.includes("owner") ? "admin" : "member";
}

// The user's CURRENT role in the company, read from Better Auth's member
// table in D1, or null if they are no longer a member. The token can't tell
// us this: it was issued up to an hour ago, and the person may have been
// removed or demoted since.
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

// Membership decides WHICH company's data the call may touch (no membership,
// no access at all); the role decides WHAT it may do there (tools check
// ctx.role); the tenants table decides WHERE that data lives. All three are
// read on every request.
export async function resolveTenant(env: Env, claims: { sub?: string; [claim: string]: unknown }, call: McpCall = {}): Promise<TenantResult> {
  const identity = identityFromClaims(claims);
  if (!identity) return { ok: false, reason: "no-identity" };
  const role = await lookupRole(env.AUTH_DB, identity.userId, identity.orgId);
  if (!role) return { ok: false, reason: "not-a-member" };

  const route = await routeCompany(env, identity.orgId);
  if (!route.ok) return route;

  const ctx: TenantContext = { ...identity, role, tier: route.tier, requestId: crypto.randomUUID() };
  // One line per request saying which database this company was routed to,
  // so `npx cf observability tail` (or the dashboard's Logs) shows the router at work.
  logTenantRouted(ctx, route.binding, call);
  return { ok: true, ctx, connectionString: route.connectionString };
}

export type CompanyRoute =
  | { ok: true; tier: Tier; binding: string; connectionString: string }
  | { ok: false; reason: "no-database" | "database-down" };

// Which database a company's data lives in. Shared by /mcp (above) and the
// queue consumers (src/imports/consumer.ts). It says nothing about whether
// anyone may use that data: the caller checks that with lookupRole. The
// consumer needs them apart, because an import whose user was removed must
// still be marked refused in the company's database.
export async function routeCompany(env: Env, orgId: string): Promise<CompanyRoute> {
  let tenancy;
  try {
    tenancy = await readTenancy(env.HYPERDRIVE.connectionString, orgId);
  } catch (error) {
    if (error instanceof DatabaseUnavailableError) return { ok: false, reason: "database-down" };
    throw error;
  }
  // Fails closed: a dedicated company whose binding isn't in cloudflare.config.ts
  // is refused, never sent to the shared database instead.
  const connectionString = connectionStringFor(env, tenancy.binding);
  if (!connectionString) return { ok: false, reason: "no-database" };
  return { ok: true, tier: tenancy.tier, binding: tenancy.binding, connectionString };
}

// The company's own database for background work (the queue consumers and the
// report Workflow), as a transaction runner under row-level security. Throws,
// so the work is retried, when that database can't be reached or isn't
// connected.
export async function companyDb(env: Env, orgId: string): Promise<Db> {
  const route = await routeCompany(env, orgId);
  if (!route.ok) throw new Error(`The company's database can't be used now (${route.reason})`);
  return forTenant(route.connectionString, orgId);
}

// The MCP SDK hands the server factory an AuthInfo for each request.
// protectMcp puts the ResolvedTenant in its `extra` field; this reads it back.
export function tenantFromAuthInfo(authInfo: AuthInfo | undefined): ResolvedTenant {
  const resolved = authInfo?.extra?.tenant as ResolvedTenant | undefined;
  // Only reachable if /mcp were served without protectMcp: fail closed.
  if (!resolved) throw new Error("No tenant context on this MCP request");
  return resolved;
}
