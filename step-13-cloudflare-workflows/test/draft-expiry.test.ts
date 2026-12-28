import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { userStateFor } from "../src/state/for-user";
import { type Draft, DRAFT_LIFETIME } from "../src/state/user-state";
import type { TenantContext } from "../src/tenant/context";

// The alarm that clears a draft nobody has touched for 24 hours. No test waits:
// they make the stored draft older, then run the object's alarm at once with
// Cloudflare's test helper (which returns false when no alarm is set).

const HOUR = 60 * 60 * 1000;
const CHANGE = { customer: { name: "Ayesha Traders", email: "orders@ayeshatraders.pk" }, items: [{ product: "Basmati Rice 5kg", quantity: 3 }] };

// Each test uses its own company, so none sees another's draft.
const inCompany = (orgId: string, userId = "u1"): TenantContext => ({ orgId, userId, role: "member", tier: "shared", requestId: "r1" });
const alarmOf = (ctx: TenantContext) => runInDurableObject(userStateFor(ctx), (_object, state) => state.storage.getAlarm());
const makeOlder = (ctx: TenantContext, ms: number) =>
  runInDurableObject(userStateFor(ctx), (_object, state) => {
    const draft = state.storage.kv.get<Draft>("draft")!;
    state.storage.kv.put("draft", { ...draft, updatedAt: draft.updatedAt - ms });
  });

describe("a draft left untouched", () => {
  it("is cleared after 24 hours, even when the object has left memory", async () => {
    const ctx = inCompany("acme");
    await userStateFor(ctx).updateDraft(CHANGE);
    await makeOlder(ctx, DRAFT_LIFETIME);
    // What happens after some seconds with no requests: memory goes, storage
    // and the alarm stay.
    await evictDurableObject(userStateFor(ctx));

    const log = vi.spyOn(console, "log");
    expect(await runDurableObjectAlarm(userStateFor(ctx))).toBe(true);
    const lines = log.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("draft_expired"));
    log.mockRestore();

    expect(await userStateFor(ctx).getDraft()).toBeNull();
    expect(await alarmOf(ctx)).toBeNull();
    // One line with the age, and nobody's names.
    expect(lines.map((line) => JSON.parse(line))).toEqual([
      { event: "draft_expired", object_id: userStateFor(ctx).id.toString(), age_hours: 24, was_submitting: false },
    ]);
  });

  it("is kept, with the alarm set again, when it was touched less than 24 hours ago", async () => {
    const ctx = inCompany("globex");
    await userStateFor(ctx).updateDraft(CHANGE);
    await makeOlder(ctx, 23 * HOUR);
    const { updatedAt } = (await userStateFor(ctx).getDraft())!;

    expect(await runDurableObjectAlarm(userStateFor(ctx))).toBe(true); // too early
    expect((await userStateFor(ctx).getDraft())?.items).toEqual(CHANGE.items);
    expect(await alarmOf(ctx)).toBe(updatedAt + DRAFT_LIFETIME);
  });

  it("is cleared even if a submit left it frozen, and a late finish can't touch the next draft", async () => {
    const ctx = inCompany("initech");
    const state = () => userStateFor(ctx);
    await state().updateDraft(CHANGE);
    await state().beginSubmit();
    const old = (await state().getDraft())!.id;
    await makeOlder(ctx, DRAFT_LIFETIME);
    await runDurableObjectAlarm(state());
    expect(await state().getDraft()).toBeNull();

    await state().finishSubmit(old);
    await state().updateDraft(CHANGE);
    await state().finishSubmit(old);
    const next = (await state().getDraft())!;
    expect(next).toMatchObject({ items: CHANGE.items, submitting: false });
    expect(next.id).not.toBe(old);
    expect(await alarmOf(ctx)).toBe(next.updatedAt + DRAFT_LIFETIME);
  });
});

describe("the alarm", () => {
  it("moves on when the draft is changed or submitted, but not when it is viewed", async () => {
    const ctx = inCompany("umbrella");
    const state = () => userStateFor(ctx);
    await state().updateDraft(CHANGE);
    for (const touch of [() => state().updateDraft(CHANGE), () => state().beginSubmit()]) {
      await makeOlder(ctx, 5 * HOUR);
      const before = (await state().getDraft())!.updatedAt;
      expect((await state().getDraft())!.updatedAt).toBe(before); // viewing changed nothing
      await touch();
      const after = (await state().getDraft())!.updatedAt;
      expect(after).toBeGreaterThanOrEqual(before + 5 * HOUR);
      expect(await alarmOf(ctx)).toBe(after + DRAFT_LIFETIME);
    }
  });

  it("is removed when the draft is cleared or its submit finishes", async () => {
    const ctx = inCompany("hooli");
    const state = () => userStateFor(ctx);
    await state().updateDraft(CHANGE);
    await state().clearDraft();
    expect(await alarmOf(ctx)).toBeNull();

    await state().updateDraft(CHANGE);
    await state().beginSubmit();
    await state().finishSubmit((await state().getDraft())!.id);
    expect(await alarmOf(ctx)).toBeNull();
  });

  it("does no harm when it runs twice, and removes only old write times", async () => {
    const ctx = inCompany("stark");
    await userStateFor(ctx).updateDraft(CHANGE);
    await makeOlder(ctx, DRAFT_LIFETIME);
    const twice = (writes: number[]) =>
      runInDurableObject(userStateFor(ctx), (object, state) => {
        state.storage.kv.put("writes", writes);
        object.alarm();
        object.alarm();
        return state.storage.kv.get<number[]>("writes");
      });

    const justNow = [Date.now()];
    expect(await twice(justNow)).toEqual(justNow); // still counts towards the limit
    expect(await userStateFor(ctx).getDraft()).toBeNull();
    expect(await twice([Date.now() - 2 * 60 * 1000])).toBeUndefined();
  });

  it("isn't set by the write limit alone", async () => {
    const ctx = inCompany("wayne");
    await userStateFor(ctx).takeWriteSlot();
    expect(await alarmOf(ctx)).toBeNull();
  });

  it("clears only its own user's draft, in its own company", async () => {
    const mine = inCompany("cyberdyne");
    const others = [inCompany("cyberdyne", "u2"), inCompany("tyrell")];
    for (const ctx of [mine, ...others]) {
      await userStateFor(ctx).updateDraft(CHANGE);
      await makeOlder(ctx, DRAFT_LIFETIME); // all are due, but only one alarm runs
    }
    await runDurableObjectAlarm(userStateFor(mine));
    expect(await userStateFor(mine).getDraft()).toBeNull();
    for (const ctx of others) expect((await userStateFor(ctx).getDraft())?.items).toEqual(CHANGE.items);
  });
});
