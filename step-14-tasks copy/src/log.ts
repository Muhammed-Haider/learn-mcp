import type { TenantContext, TenantEnvelope } from "./tenant/context";

// The one place log lines are shaped. Every line is JSON, starts with the
// company and carries the request id, so one request can be followed from
// "tenant_routed" (src/tenant/resolve.ts) to any failure. Never arguments,
// rows, SQL, tokens or connection strings (TENANCY.md, touchpoint 13).

// What goes in the log for an error: its kind, Postgres error code and
// message, never the whole error object. A Postgres error's `detail` can
// quote the row that failed ("Key (org_id, email)=(org-a, ali@example.com)
// already exists"), and logs are read by people and tools that must not see
// one company's customers (book lesson 19.10).
export function logSafe(error: unknown): { name: string; code?: string; message: string } {
  if (!(error instanceof Error)) return { name: "UnknownError", message: "a non-Error value was thrown" };
  const code = (error as { code?: unknown }).code;
  return { name: error.name, ...(typeof code === "string" && { code }), message: error.message };
}

// A tool call that failed for a reason the model can't fix (a database down).
export function logToolFailure(ctx: TenantContext, tool: string, error: unknown): void {
  console.error(JSON.stringify({ event: "tool_failed", org_id: ctx.orgId, request_id: ctx.requestId, tool, error: logSafe(error) }));
}

// A draft order cleared by its alarm (step 11). No request started this, so
// there is no company or request id to log: the object's id, a hash of its
// name, stands in for them. Never the customer or the products.
export function logDraftExpired(objectId: string, ageHours: number, wasSubmitting: boolean): void {
  console.log(JSON.stringify({ event: "draft_expired", object_id: objectId, age_hours: ageHours, was_submitting: wasSubmitting }));
}

// One line per queue message a consumer handled (step 12): ids and counts,
// never a row's values. The request id is the one of the tool call that
// started the import, so the import can be followed from there.
export function logImportMessage(
  event: string,
  messageId: string,
  details: { org_id?: string; request_id?: string; import_id?: string; [field: string]: unknown } = {},
  level: "log" | "error" = "log",
): void {
  console[level](JSON.stringify({ event, message_id: messageId, ...details }));
}

// One line per finished step of a report's Workflow (step 13): ids and how it
// ended, never an amount or a name. The request id is the one of the tool call
// that started the report.
export function logReportStep(tenant: TenantEnvelope, reportId: string, step: string, outcome: string): void {
  console.log(JSON.stringify({ event: "report_step_done", org_id: tenant.orgId, request_id: tenant.requestId, report_id: reportId, step, outcome }));
}

// Which MCP method a request called, from the spec's Mcp-Method and Mcp-Name
// headers: the method and the tool name or resource URI, never the arguments.
// It lets the logs show whether a client loaded a skill (skills/list,
// skills/get, resources/read on skill://) or only called tools.
export type McpCall = { method?: string; name?: string };

// Which database a request was routed to: the binding's name, never the
// connection string, which holds a password.
export function logTenantRouted(ctx: TenantContext, binding: string, call: McpCall = {}): void {
  console.log(
    JSON.stringify({
      event: "tenant_routed", org_id: ctx.orgId, request_id: ctx.requestId, user_id: ctx.userId, role: ctx.role, tier: ctx.tier, db_binding: binding,
      ...(call.method && { mcp_method: call.method.slice(0, 64) }),
      ...(call.name && { mcp_name: call.name.slice(0, 200) }),
    }),
  );
}
