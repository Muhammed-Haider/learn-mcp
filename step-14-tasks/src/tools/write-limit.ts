import { logToolFailure } from "../log";
import { MAX_WRITES_PER_MINUTE, type UserState } from "../state/user-state";
import type { TenantContext } from "../tenant/context";
import { toolError } from "./errors";

// The per-user limit on tools that change something. Every write tool calls it
// on its FIRST line, before any database work and before the role check, so
// calls that would be refused anyway can't be repeated for free:
//
//   const refused = await limitWrite("create_order");
//   if (refused) return refused;
//
// A new write tool needs the same two lines: test/rate-limit.test.ts fails for
// any tool that isn't read-only and doesn't have them.
export type LimitWrite = (tool: string) => Promise<ReturnType<typeof toolError> | null>;

// `state` opens the signed-in user's own object, so each person has their own
// count in each company.
export function writeLimiter(state: () => DurableObjectStub<UserState>, ctx: TenantContext): LimitWrite {
  return async (tool) => {
    try {
      const slot = await state().takeWriteSlot();
      if (slot.allowed) return null;
      return toolError(
        `Write limit reached: at most ${MAX_WRITES_PER_MINUTE} changes a minute for each user. This call changed nothing. ` +
          `Wait ${slot.retryAfterSeconds} seconds, then make the same call again. Tools that only read still work.`,
      );
    } catch (error) {
      // Without the count, refuse: a limit that lets everything through when
      // it breaks isn't a limit.
      logToolFailure(ctx, tool, error);
      return toolError(`The write limit couldn't be checked, so ${tool} changed nothing. Try the same call again in a few seconds.`);
    }
  };
}
