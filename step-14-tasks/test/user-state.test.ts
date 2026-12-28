import { describe, expect, it } from "vitest";
import { userStateFor } from "../src/state/for-user";
import type { DraftChange } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant/context";

// Real UserState objects in the Workers runtime, reached only through the
// helper the tools use. Each test uses its own company, so none sees another's
// draft. What the tools do with the object is in draft-tools.test.ts.

const inAcme: TenantContext = { orgId: "acme", userId: "u1", role: "member", tier: "shared", requestId: "r1" };
const RICE: DraftChange = { items: [{ product: "Basmati Rice 5kg", quantity: 3 }] };
const OIL: DraftChange = { items: [{ product: "Olive Oil 1L", quantity: 7 }] };
const AYESHA = { name: "Ayesha Traders", email: "orders@ayeshatraders.pk" };

describe("UserState isolation", () => {
  it("never shares an object between two companies, even for the same user id", async () => {
    const a = userStateFor(inAcme);
    const b = userStateFor({ ...inAcme, orgId: "globex" });
    expect(a.id.toString()).not.toBe(b.id.toString());

    await a.updateDraft(RICE);
    expect(await b.getDraft()).toBeNull();

    // And the other way round: B's write doesn't change A's draft.
    await b.updateDraft(OIL);
    expect((await a.getDraft())?.items).toEqual(RICE.items);
    expect((await b.getDraft())?.items).toEqual(OIL.items);
  });

  it("never shares an object between two users of one company", async () => {
    await userStateFor({ ...inAcme, orgId: "initech" }).updateDraft(RICE);
    expect(await userStateFor({ ...inAcme, orgId: "initech", userId: "u2" }).getDraft()).toBeNull();
  });

  it("gives the same user in the same company the same object on every request", async () => {
    // Another request, and even another role, but the same person and company.
    await userStateFor({ ...inAcme, orgId: "umbrella" }).updateDraft(RICE);
    const later = userStateFor({ ...inAcme, orgId: "umbrella", role: "admin", requestId: "r2" });
    expect((await later.getDraft())?.items).toEqual(RICE.items);
  });
});

describe("UserState draft", () => {
  it("replaces a product's quantity when it is set again, so a repeated call can't double it", async () => {
    const state = userStateFor({ ...inAcme, orgId: "hooli" });
    await state.updateDraft(RICE);
    await state.updateDraft({ items: [{ product: "basmati rice 5KG", quantity: 3 }] });
    expect((await state.getDraft())?.items).toEqual(RICE.items);
  });

  it("refuses a 21st product and leaves the draft as it was", async () => {
    const state = userStateFor({ ...inAcme, orgId: "stark" });
    const twenty = Array.from({ length: 20 }, (_, i) => ({ product: `Product ${i}`, quantity: 1 }));
    expect((await state.updateDraft({ items: twenty })).status).toBe("saved");
    expect((await state.updateDraft(RICE)).status).toBe("full");
    expect((await state.getDraft())?.items).toHaveLength(20);
  });

  it("freezes the draft while it is being submitted, and unfreezes it when nothing was saved", async () => {
    const state = userStateFor({ ...inAcme, orgId: "wayne" });
    await state.updateDraft({ ...RICE, customer: AYESHA });
    const { id } = (await state.getDraft())!;
    expect((await state.beginSubmit()).status).toBe("ready");

    expect((await state.updateDraft(OIL)).status).toBe("submitting");
    expect(await state.clearDraft()).toBe("submitting");
    expect((await state.beginSubmit()).status).toBe("ready"); // a retry may begin again

    await state.releaseSubmit(id);
    expect((await state.updateDraft(OIL)).status).toBe("saved");
    expect(await state.clearDraft()).toBe("cleared");
  });

  it("gives every draft a new id, and a late finish for an old draft leaves the new one alone", async () => {
    const state = userStateFor({ ...inAcme, orgId: "cyberdyne" });
    await state.updateDraft({ ...RICE, customer: AYESHA });
    const old = (await state.getDraft())!.id;
    await state.beginSubmit();
    await state.finishSubmit(old);
    expect(await state.getDraft()).toBeNull();

    await state.updateDraft(OIL);
    expect((await state.getDraft())!.id).not.toBe(old);
    await state.finishSubmit(old);
    expect((await state.getDraft())?.items).toEqual(OIL.items);
  });
});
