import { env } from "cloudflare:workers";
import { type TenantContext, tenantObjectName } from "../tenant/context";
import type { UserState } from "./user-state";

// The signed-in user's own UserState object, named org:<orgId>:user:<userId>.
//
// The name IS the access control: whoever can choose it can open that object.
// So this takes only the tenant context, built from the verified token and the
// membership table, and has no parameter for a user or company id. If a tool
// passed one in from its arguments, a model (or a prompt injection in text it
// read) could ask for someone else's draft, and the object would hand it over.
//
// The company is in the name too, because one person can belong to two
// companies: their draft for one must not appear in the other.
export function userStateFor(ctx: TenantContext): DurableObjectStub<UserState> {
  // cf types a binding to a Worker named by a string as a plain namespace, so
  // say here which class it holds.
  const namespace = env.USER_STATE as unknown as DurableObjectNamespace<UserState>;
  return namespace.getByName(tenantObjectName(ctx));
}
