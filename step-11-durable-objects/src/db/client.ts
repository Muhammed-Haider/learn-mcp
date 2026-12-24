import pg from "pg";
import { logSafe } from "../log.ts";

// The only file in the Worker that talks to Neon. Tools get a runner from
// forTenant() and a connected client for the length of one transaction; they
// never import pg, read the connection string or set the company themselves.
// The string comes from Hyperdrive (env.HYPERDRIVE.connectionString), which
// logs in as the connector role stockroom_app (db/migrations/0005).

// Thrown when Neon can't be reached at all (wrong URL, network, Neon down).
// Tools catch it and return a recoverable tool error (see tools/errors.ts).
export class DatabaseUnavailableError extends Error {
  constructor(cause: unknown) {
    super("Could not connect to the database", { cause });
    this.name = "DatabaseUnavailableError";
  }
}

// Opens one connection, runs `work`, and always closes it. A new client per
// call, never one kept in a module variable: a Worker must not carry I/O
// objects from one request into another, and keeping nothing in memory means
// any copy of the Worker can serve any request (book lesson 17.4).
export async function withDb<T>(connectionString: string, work: (db: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString });

  // pg emits "error" when an open connection drops (Neon restarts a compute,
  // the network blips). With no listener, Node-style emitters throw that as an
  // unhandled error and the whole request crashes. With one, it is logged and
  // the query that was running fails normally, so the tool can report it.
  // Once we close the connection ourselves, the socket reports "closed" as
  // an error too; that one is expected, so only log errors before then.
  let closing = false;
  client.on("error", (error) => {
    if (!closing) console.error(JSON.stringify({ event: "postgres_connection_error", error: logSafe(error) }));
  });

  try {
    await client.connect();
  } catch (error) {
    closing = true;
    await client.end().catch(() => {});
    throw new DatabaseUnavailableError(error);
  }

  try {
    return await work(client);
  } finally {
    // Closing can fail if the connection already dropped; the work's own
    // result (or error) matters more, so this one is only logged.
    closing = true;
    await client.end().catch((error) => console.error(JSON.stringify({ event: "postgres_close_failed", error: logSafe(error) })));
  }
}

// What tools receive: a function that runs one piece of work in one
// transaction for the caller's company. Read-only unless the tool asks for
// { write: true }. Tools get it from server.ts, so they never see the
// connection string or choose the company, and tests can hand them one that
// fails.
export interface RunOptions {
  write?: boolean;
}
export type Db = <T>(work: (db: pg.Client) => Promise<T>, options?: RunOptions) => Promise<T>;

// The ONLY place the company is set for row-level security
// (db/migrations/0006). The company is a bound parameter, never pasted into
// the SQL, and `true` (is_local) makes it last only until the transaction
// ends, so it must be called inside one. forTenant uses it for every tool
// call; the seed script uses it to act as one company at a time.
export async function setTenant(client: pg.Client, orgId: string): Promise<void> {
  if (orgId === "") throw new Error("setTenant needs a company");
  await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
}

// The one way the Worker reaches business data (book lesson 19.9). Each call:
// 1. opens a transaction, READ ONLY unless the tool writes, so even a buggy
//    query in a read tool can't change a row;
// 2. limits every statement to 5 seconds, so a runaway query is stopped;
// 3. sets app.tenant_id to the company from the verified token, as a bound
//    parameter. The third argument `true` makes it last only until this
//    transaction ends: Hyperdrive hands the same connection to the next
//    request, and without `true` that request would still carry this
//    company;
// 4. runs the tool's queries, then commits, or rolls back on any error.
// orgId comes from the TenantContext (the token), never from tool input.
export function forTenant(connectionString: string, orgId: string): Db {
  if (orgId === "") throw new Error("forTenant needs the caller's company");
  return (work, options = {}) =>
    withDb(connectionString, async (client) => {
      await client.query(options.write ? "BEGIN" : "BEGIN READ ONLY");
      try {
        await client.query("SET LOCAL statement_timeout = '5s'");
        await setTenant(client, orgId);
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
}
