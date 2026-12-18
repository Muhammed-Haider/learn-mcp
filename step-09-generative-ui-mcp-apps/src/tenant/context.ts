// The tenant context: who is calling, for which company, with what rights.
// Built once per request by resolveTenant() (./resolve.ts) from the verified
// access token and the membership table, and handed to every tool. Nothing
// here ever comes from tool arguments, so a model (or a prompt injection in
// a note it read) can't move a call into another company.

// Better Auth's organization roles are "owner", "admin" and "member". This
// server needs two: admins may manage the company, members may only use it.
export type Role = "admin" | "member";

// How the company's business data is kept apart (see TENANCY.md): "shared"
// rows sit in the shared tables under row-level security, "dedicated" rows
// sit in the company's own Neon database.
export type Tier = "shared" | "dedicated";

export interface TenantContext {
  // Which company's data this call may touch: the token's `tenant` claim,
  // checked against the membership table on this request.
  readonly orgId: string;
  // The token's `sub`.
  readonly userId: string;
  // What the call may do there: read from the membership table on THIS
  // request, so a demotion counts on the very next call.
  readonly role: Role;
  // Which database the company's data lives in. Tools never read this; only
  // the database router does, so no tool can choose a database.
  readonly tier: Tier;
  // One id per request, for logs and for background work started by it.
  readonly requestId: string;
}

// What travels with every queue message, Workflow run, task and event (steps
// 12 to 15). The handler re-checks membership and role with it before it
// touches data, because the person may have been removed since. The role is
// left out on purpose: a role captured now would be stale by then.
export interface TenantEnvelope {
  readonly orgId: string;
  readonly userId: string;
  readonly requestId: string;
}

export function envelopeOf(ctx: TenantContext): TenantEnvelope {
  return { orgId: ctx.orgId, userId: ctx.userId, requestId: ctx.requestId };
}

// ":" separates the parts of a name, so a part that holds one could pose as
// two parts and collide with another name (a key part "user:u2" would look
// like the Durable Object name of user u2). Ids and parts may not hold one.
function checkPart(value: string, what: string): string {
  if (value === "" || value.includes(":")) {
    throw new Error(`${what} must be non-empty and contain no ":", got ${JSON.stringify(value)}`);
  }
  return value;
}

// A Workers KV key for this company: org:<orgId>:<part>:<part>...
// The company is always first and always from the context, so two companies
// can never share a key, whatever the parts say.
//   tenantKey(ctx, "settings")  ->  "org:acme:settings"
export function tenantKey(ctx: TenantContext, ...parts: string[]): string {
  if (parts.length === 0) throw new Error("tenantKey needs at least one part after the company");
  return ["org", checkPart(ctx.orgId, "orgId"), ...parts.map((p) => checkPart(p, "Key part"))].join(":");
}

// A Durable Object name (step 11), from the verified ids only, never from
// tool input. "user" (the default) gives one object per person in the
// company, for drafts and per-user limits; "company" gives one object for
// the whole company, for company-wide quotas.
//   tenantObjectName(ctx)             ->  "org:acme:user:u1"
//   tenantObjectName(ctx, "company")  ->  "org:acme"
export function tenantObjectName(ctx: TenantContext, scope: "user" | "company" = "user"): string {
  const company = `org:${checkPart(ctx.orgId, "orgId")}`;
  return scope === "company" ? company : `${company}:user:${checkPart(ctx.userId, "userId")}`;
}
