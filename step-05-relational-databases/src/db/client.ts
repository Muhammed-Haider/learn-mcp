import pg from "pg";

// The only file in the Worker that talks to Neon. Tools call withDb() and get
// a connected client for the length of one piece of work; they never import
// pg or read the connection string themselves. In step 6 the string comes
// from Hyperdrive instead of a secret, and only this file changes.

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
    if (!closing) console.error("Postgres connection error", error);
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
    await client.end().catch((error) => console.error("Postgres close failed", error));
  }
}

// What tools receive: a function that runs one piece of work on a fresh
// connection. Tools get it from server.ts, so they never see the connection
// string, and tests can hand them one that fails.
export type Db = <T>(work: (db: pg.Client) => Promise<T>) => Promise<T>;

export function dbFor(connectionString: string): Db {
  return (work) => withDb(connectionString, work);
}

// The runner the step 05 tools get. All of them only read, so each call runs
// inside a READ ONLY transaction with a 5-second limit. Defence in depth: even
// if a query had a bug, Postgres itself refuses any write, and a runaway
// query is stopped instead of tying up the database.
export function readOnlyDb(connectionString: string): Db {
  return (work) =>
    withDb(connectionString, async (client) => {
      await client.query("BEGIN READ ONLY");
      try {
        await client.query("SET LOCAL statement_timeout = '5s'");
        const result = await work(client);
        await client.query("COMMIT");
        return result;
      } catch (error) {
        await client.query("ROLLBACK").catch(() => {});
        throw error;
      }
    });
}
