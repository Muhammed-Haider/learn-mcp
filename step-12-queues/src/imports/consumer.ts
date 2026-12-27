import { forTenant } from "../db/client";
import { logImportMessage, logSafe } from "../log";
import type { TenantEnvelope } from "../tenant/context";
import { lookupRole, routeCompany } from "../tenant/resolve";
import { checkRows, REASONS } from "./check-rows";
import { lockImport, markRefused, rowsStillToDo, saveFailedRows, saveOrders } from "./imports";
import { type OrderImportMessage, orderImportMessage } from "./message";

// The consumers of the two order-import queues (step 12).
//
// WHAT IS RETRIED. The rule is one question: could the same message succeed
// later?
//   Yes, or we can't tell -> retry. Neon or D1 is down, a connection drops, a
//     query or a lock wait times out, two transactions deadlock, a dedicated
//     company's database isn't connected yet, or an error we didn't expect.
//     All of these are thrown. If it keeps failing, the message ends in the
//     dead-letter queue, not lost.
//   No -> acknowledge. A bad row (recorded with its reason), a user who may no
//     longer import (the import is refused), a message with the wrong shape,
//     an import that isn't this user's. Trying again would give the same
//     answer and only use up the retries.
//
// WHY A RETRY IS SAFE. A queue delivers a message at least once, so sometimes
// twice. One transaction per message saves its orders and failed rows
// together or not at all, and the import id and row number say which rows
// are already done.

// By the end of the name, because the start holds the step number.
const IMPORTS_QUEUE = "-order-imports";
const DEAD_LETTER_QUEUE = "-order-imports-dlq";

export async function consumeImports(batch: MessageBatch<unknown>, env: Env): Promise<void> {
  if (batch.queue.endsWith(DEAD_LETTER_QUEUE)) return eachMessage(batch, env, giveUpOnRows, deadLetterDelay);
  if (batch.queue.endsWith(IMPORTS_QUEUE)) return eachMessage(batch, env, importRows, importDelay);
  // A queue was added to cloudflare.config.ts but not here. Keep its messages.
  console.error(JSON.stringify({ event: "unknown_queue", queue: batch.queue, messages: batch.messages.length }));
  batch.retryAll();
}

// Seconds before the next try, growing so a struggling database gets room to
// recover. attempts is 1 on the first try.
const importDelay = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 120);
const deadLetterDelay = (attempts: number) => Math.min(60 * 2 ** (attempts - 1), 3600);

type Outcome = { outcome: string; [count: string]: string | number };

// Each message is acknowledged or retried on its own. If one error escaped
// from here, Cloudflare would deliver the whole batch again.
async function eachMessage(
  batch: MessageBatch<unknown>,
  env: Env,
  handle: (env: Env, message: OrderImportMessage) => Promise<Outcome>,
  delay: (attempts: number) => number,
): Promise<void> {
  for (const message of batch.messages) {
    const parsed = orderImportMessage.safeParse(message.body);
    if (!parsed.success) {
      // Where the shape is wrong, never what was there.
      const wrong = parsed.error.issues.slice(0, 5).map((issue) => issue.path.join("."));
      logImportMessage("import_message_malformed", message.id, { queue: batch.queue, wrong }, "error");
      message.ack();
      continue;
    }
    const { tenant, importId, rows } = parsed.data;
    const ids = { queue: batch.queue, org_id: tenant.orgId, request_id: tenant.requestId, import_id: importId, rows: rows.length, attempts: message.attempts };
    try {
      const outcome = await handle(env, parsed.data);
      logImportMessage("import_message_done", message.id, { ...ids, ...outcome });
      // Only now, after the commit. If the Worker stops between the two, the
      // message comes again and finds its rows done.
      message.ack();
    } catch (error) {
      logImportMessage("import_message_retry", message.id, { ...ids, error: logSafe(error) }, "error");
      message.retry({ delaySeconds: delay(message.attempts) });
    }
  }
}

// The company's own database, through the step 7 router, as a transaction
// runner under row-level security. Throws, so the message is retried, when
// that database can't be reached or isn't connected.
async function companyDb(env: Env, tenant: TenantEnvelope) {
  const route = await routeCompany(env, tenant.orgId);
  if (!route.ok) throw new Error(`The company's database can't be used now (${route.reason})`);
  return forTenant(route.connectionString, tenant.orgId);
}

// The order-imports queue: turns one message's rows into orders.
async function importRows(env: Env, { tenant, importId, rows }: OrderImportMessage): Promise<Outcome> {
  const { orgId, userId } = tenant;
  const db = await companyDb(env, tenant);
  return db(
    async (client): Promise<Outcome> => {
      const status = await lockImport(client, orgId, importId, userId);
      // Nothing by that id for this company and user.
      if (status === null) return { outcome: "no_such_import" };
      if (status === "refused" || status === "replaced") return { outcome: `import_${status}` };

      // The message says who started the import, not what they may do now. So
      // the role is read again, after any wait for the lock and right before
      // the writes: this import may have been queued long ago.
      const role = await lookupRole(env.AUTH_DB, userId, orgId);
      if (role !== "admin") {
        // Orders saved before this stay; the rest of the import stops here.
        await markRefused(
          client,
          orgId,
          importId,
          role === null
            ? "The person who started this import is no longer a member of the company, so the rest of it was stopped."
            : "The person who started this import is no longer a company admin, so the rest of it was stopped.",
        );
        return { outcome: "refused" };
      }

      const todo = await rowsStillToDo(client, orgId, importId, rows);
      const { good, failed } = await checkRows(client, orgId, todo);
      await saveOrders(client, orgId, importId, good);
      await saveFailedRows(client, orgId, importId, failed);
      return { outcome: "saved", saved: good.length, failed: failed.length, already_done: rows.length - todo.length };
    },
    { write: true },
  );
}

// The dead-letter queue: every try to save this message failed, so record its
// rows as failed. The import then finishes instead of waiting for them.
//
// No role check on purpose: this adds no business data, only the note that
// these rows were not saved, which is true whoever is a member now.
async function giveUpOnRows(env: Env, { tenant, importId, rows }: OrderImportMessage): Promise<Outcome> {
  const { orgId, userId } = tenant;
  const db = await companyDb(env, tenant);
  return db(
    async (client): Promise<Outcome> => {
      const status = await lockImport(client, orgId, importId, userId);
      if (status === null) return { outcome: "no_such_import" };
      if (status === "refused" || status === "replaced") return { outcome: `import_${status}` };
      // A try may have saved the rows and failed only afterwards, for example
      // when the connection dropped during the commit. Those rows are fine.
      const todo = await rowsStillToDo(client, orgId, importId, rows);
      await saveFailedRows(client, orgId, importId, todo.map(({ row }) => ({ row, reason: REASONS.notSaved })));
      return { outcome: "gave_up", failed: todo.length, already_done: rows.length - todo.length };
    },
    { write: true },
  );
}
