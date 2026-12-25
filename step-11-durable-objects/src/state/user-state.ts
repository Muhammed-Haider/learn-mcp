import { DurableObject } from "cloudflare:workers";
import { logDraftExpired } from "../log";

// One order line in the draft. Names only, no price: prices always come from
// Neon when the draft is shown or submitted, so a draft can't hold an old one.
export type DraftItem = { product: string; quantity: number };

export type Draft = {
  // New for every draft. The order in Neon remembers it (migration 0012), so
  // submitting the same draft twice can't make two orders.
  id: string;
  customer: { name: string; email: string } | null;
  items: DraftItem[];
  // True from the moment a submit starts until its outcome is known.
  submitting: boolean;
  // When it was last changed or submitted (ms since 1970). Viewing doesn't count.
  updatedAt: number;
};

export type DraftChange = { customer?: { name: string; email: string }; items: DraftItem[] };

export const MAX_DRAFT_ITEMS = 20; // create_order's limit too

export const MAX_WRITES_PER_MINUTE = 20;
const MINUTE = 60_000;

export const DRAFT_LIFETIME = 24 * 60 * MINUTE;

const DRAFT = "draft";
const WRITES = "writes";

// One user's short-lived state in one company. Cloudflare runs exactly one
// object per name, so every request for the same user, from any chat or app,
// reaches this one. src/state/for-user.ts is the only place that picks it.
//
// Everything is written to storage (SQLite behind ctx.storage), never kept
// only in a class field: an idle object leaves memory after a few seconds, and
// its fields go with it.
//
// No method here has an `await`, so each one reads and writes in one go and no
// other call can slip in between. That is also why the object never calls Neon
// itself: the tools do that, and only tell the object the outcome.
//
// It doesn't check who is calling, because it can't tell. That is the job of
// the verified token and the name built from it.
export class UserState extends DurableObject<Env> {
  getDraft(): Draft | null {
    return this.ctx.storage.kv.get<Draft>(DRAFT) ?? null;
  }

  // Sets the customer and quantities, starting a draft if there is none.
  // Setting a product again REPLACES its quantity instead of adding to it, so
  // a client that repeats a call can't double an order.
  updateDraft(change: DraftChange): { status: "saved"; draft: Draft } | { status: "submitting" | "full" } {
    const draft = this.getDraft() ?? { id: crypto.randomUUID(), customer: null, items: [], submitting: false, updatedAt: 0 };
    if (draft.submitting) return { status: "submitting" };

    for (const { product, quantity } of change.items) {
      // Product names ignore case, as create_order's lookup does.
      const same = draft.items.find((i) => i.product.toLowerCase() === product.toLowerCase());
      if (same) same.quantity = quantity;
      else draft.items.push({ product, quantity });
    }
    // Nothing is stored yet, so a change that doesn't fit leaves no trace.
    if (draft.items.length > MAX_DRAFT_ITEMS) return { status: "full" };
    if (change.customer) draft.customer = change.customer;
    this.saveTouched(draft);
    return { status: "saved", draft };
  }

  clearDraft(): "cleared" | "empty" | "submitting" {
    const draft = this.getDraft();
    if (!draft) return "empty";
    if (draft.submitting) return "submitting";
    this.removeDraft();
    return "cleared";
  }

  // --- Expiry -----------------------------------------------------------------
  // An object has ONE alarm, and here it belongs to the draft: it is set for 24
  // hours after the last touch, moved on by every touch, and removed with the
  // draft. Moving it each time costs one more row written, but keeps the rule
  // simple: a draft always has an alarm, and no draft means no alarm.
  //
  // The alarm is stored with the object, so it goes off even if the object has
  // left memory and nobody calls: Cloudflare starts the object again for it.
  //
  // Cloudflare may run it more than once, and retries it if it throws, so it
  // looks at the draft as it is now instead of trusting that it is due.
  alarm(): void {
    const now = Date.now();
    // Old write times only take up space; takeWriteSlot ignores them anyway.
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((time) => time > now - MINUTE);
    if (recent.length === 0) this.ctx.storage.kv.delete(WRITES);

    const draft = this.getDraft();
    if (!draft) return;
    const due = draft.updatedAt + DRAFT_LIFETIME;
    if (now < due) {
      void this.ctx.storage.setAlarm(due);
      return;
    }
    // This includes a draft still frozen by a submit whose outcome was never
    // found out. No submit runs for a day, and if its order was saved, it is
    // safe in Neon.
    this.removeDraft();
    logDraftExpired(this.ctx.id.toString(), Math.floor((now - draft.updatedAt) / (60 * MINUTE)), draft.submitting);
  }

  // The draft and its alarm are written together or not at all: Cloudflare
  // joins writes that have no `await` between them, and holds the reply back
  // until they are stored. That is why setAlarm isn't awaited here.
  private saveTouched(draft: Draft): void {
    draft.updatedAt = Date.now();
    this.ctx.storage.kv.put(DRAFT, draft);
    void this.ctx.storage.setAlarm(draft.updatedAt + DRAFT_LIFETIME);
  }

  private removeDraft(): void {
    this.ctx.storage.kv.delete(DRAFT);
    void this.ctx.storage.deleteAlarm();
  }

  // --- The write limit ------------------------------------------------------
  // Keeps the times of the last minute's write calls, so the limit holds for
  // ANY 60 seconds. (A counter reset on the minute would let 40 through around
  // the reset.) With no `await` between counting and recording, two calls at
  // the same moment can't both take the last place.
  //
  // A refused call isn't recorded, so trying again too early doesn't make the
  // wait longer.
  takeWriteSlot(): { allowed: true } | { allowed: false; retryAfterSeconds: number } {
    const now = Date.now();
    const recent = (this.ctx.storage.kv.get<number[]>(WRITES) ?? []).filter((time) => time > now - MINUTE);
    if (recent.length >= MAX_WRITES_PER_MINUTE) {
      // A place opens when the oldest call is a minute old.
      return { allowed: false, retryAfterSeconds: Math.max(1, Math.ceil((recent[0]! + MINUTE - now) / 1000)) };
    }
    this.ctx.storage.kv.put(WRITES, [...recent, now]);
    return { allowed: true };
  }

  // --- Submitting, in three moves -------------------------------------------
  // 1. beginSubmit freezes the draft, so what is saved is what was submitted.
  // 2. The tool saves the order in Neon.
  // 3. finishSubmit clears the draft, or releaseSubmit unfreezes it when it is
  //    certain that nothing was saved. If the outcome is unknown (the
  //    connection dropped), neither is called: the draft stays frozen until
  //    another submit finds out, which is safe because of the draft's id.

  // Beginning again is allowed: that is how a retry works. It counts as a
  // touch, so the draft can't expire in the middle of being submitted.
  beginSubmit(): { status: "ready"; draft: Draft } | { status: "empty" | "no_customer" | "no_items" } {
    const draft = this.getDraft();
    if (!draft) return { status: "empty" };
    if (draft.items.length === 0) return { status: "no_items" };
    if (!draft.customer) return { status: "no_customer" };
    draft.submitting = true;
    this.saveTouched(draft);
    return { status: "ready", draft };
  }

  // Both take the draft's id, so a slow, late call can't touch a newer draft.
  finishSubmit(draftId: string): void {
    if (this.getDraft()?.id === draftId) this.removeDraft();
  }

  releaseSubmit(draftId: string): void {
    const draft = this.getDraft();
    if (draft?.id === draftId) this.ctx.storage.kv.put(DRAFT, { ...draft, submitting: false });
  }
}
