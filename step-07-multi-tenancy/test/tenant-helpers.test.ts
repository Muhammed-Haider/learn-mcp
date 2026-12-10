import { describe, expect, it } from "vitest";
import { envelopeOf, type TenantContext, tenantKey, tenantObjectName } from "../src/tenant/context";

// Unit tests for the tenant-scoped names every later step builds on: KV keys
// (settings, caches), Durable Object names (step 11) and the envelope that
// rides with queue messages, Workflow runs, tasks and events (steps 12 to 15).

const acme: TenantContext = { orgId: "acme", userId: "u1", role: "member", tier: "shared", requestId: "r1" };
const globex: TenantContext = { ...acme, orgId: "globex" };

describe("tenantKey", () => {
  it("starts every key with the company from the context", () => {
    expect(tenantKey(acme, "settings")).toBe("org:acme:settings");
    expect(tenantKey(acme, "cache", "top-products")).toBe("org:acme:cache:top-products");
  });

  it("gives two companies different keys for the same parts", () => {
    expect(tenantKey(acme, "settings")).not.toBe(tenantKey(globex, "settings"));
  });

  it("refuses a part that could pose as another company's or user's name", () => {
    // Without this, parts could rebuild "org:acme:user:u2", a name that
    // belongs to someone else.
    expect(() => tenantKey(acme, "user:u2")).toThrow();
    expect(() => tenantKey(acme, "")).toThrow();
    expect(() => tenantKey(acme)).toThrow();
    expect(() => tenantKey({ ...acme, orgId: "acme:x" }, "settings")).toThrow();
  });
});

describe("tenantObjectName", () => {
  it("names one object per person in a company, from the verified ids", () => {
    expect(tenantObjectName(acme)).toBe("org:acme:user:u1");
    expect(tenantObjectName(globex)).toBe("org:globex:user:u1");
  });

  it("names one object per company for company-wide state", () => {
    expect(tenantObjectName(acme, "company")).toBe("org:acme");
  });

  it("refuses ids with a separator in them", () => {
    expect(() => tenantObjectName({ ...acme, userId: "u1:x" })).toThrow();
  });
});

describe("TenantEnvelope", () => {
  it("carries company, user and request, and no role (it is re-read when the work runs)", () => {
    const envelope = envelopeOf({ ...acme, role: "admin" });
    expect(envelope).toEqual({ orgId: "acme", userId: "u1", requestId: "r1" });
    expect(envelope).not.toHaveProperty("role");
  });
});
