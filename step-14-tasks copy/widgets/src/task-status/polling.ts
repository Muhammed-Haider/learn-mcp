// When does the TaskStatus widget ask for the report's status again? Kept
// apart from the widget and free of clocks and timers, so it can be tested.

export type ReportStatus = "running" | "awaiting_input" | "awaiting_approval" | "published" | "refused" | "expired" | "failed" | "cancelled";

const SECOND = 1000;
export const RUNNING_EVERY = 5 * SECOND;
// People take longer than machines.
export const WAITING_EVERY = 20 * SECOND;
export const SLOWEST = 60 * SECOND;
export const MOST_FAILURES = 6;
// A chat can stay open for days. After this the Refresh button takes over.
export const GIVE_UP_AFTER = 15 * 60 * SECOND;

// Milliseconds until the next call, or null to stop. `failures` counts the
// calls in a row that failed, `watchedMs` the time since the widget began to
// watch or the user last pressed Refresh.
export function nextCheckIn({ status, failures, watchedMs }: { status: ReportStatus; failures: number; watchedMs: number }): number | null {
  // A saved draft waits for an admin, maybe for days. Everything else that
  // isn't running or waiting for an answer has ended.
  if (status !== "running" && status !== "awaiting_input") return null;
  if (watchedMs >= GIVE_UP_AFTER || failures >= MOST_FAILURES) return null;
  const every = status === "running" ? RUNNING_EVERY : WAITING_EVERY;
  return Math.min(every * 2 ** failures, SLOWEST);
}
