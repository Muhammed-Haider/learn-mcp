import { useEffect, useRef, useState } from "react";
import { countFormatter } from "../shared/format";
import { type ToolResult, resultText, useStockroomApp } from "../shared/useStockroomApp";
import { nextCheckIn, type ReportStatus } from "./polling";

// The TaskStatus widget: how far a sales report has got, and then the report.
//
// It keeps itself up to date by calling get_report_status again through the
// host (app.callServerTool), with the run ID from its own first result. Such a
// call carries the user's own sign-in and goes through every check on the
// server, like the model's call, so the widget has no rights of its own: when
// the user is removed from the company, it stops getting answers too.
//
// It only looks. Answering the form, approving and cancelling happen in the
// chat, where the user can see who asks for what.
//
// Product and customer names are data somebody typed. React writes them as
// text, never as HTML.

// get_report_status' structuredContent (its outputSchema).
interface Report {
  run_id: string;
  period: string;
  status: ReportStatus;
  current_step: string;
  published_at?: string;
  error?: string;
  progress?: { orders_read: number; orders_total: number };
  summary?: {
    revenue: number;
    orders: number;
    units: number;
    customers: number;
    best_month: { month: string; revenue: number };
    months: { month: string; orders: number; revenue: number }[];
    top_products: { name: string; revenue: number }[];
    top_customers: { name: string; revenue: number }[];
  };
}

const HEADLINE: Record<ReportStatus, string> = {
  running: "Being built",
  awaiting_input: "Waiting for an answer",
  awaiting_approval: "Draft",
  published: "Published",
  refused: "Refused",
  expired: "Expired",
  failed: "Failed",
  cancelled: "Cancelled",
};

function asReport(result: ToolResult): Report | null {
  const r = result.structuredContent as Partial<Report> | undefined;
  return !result.isError && r && typeof r.run_id === "string" && typeof r.period === "string" && r.status !== undefined && r.status in HEADLINE ? (r as Report) : null;
}

export function TaskStatus() {
  const { app, isConnected, error, result } = useStockroomApp("StockroomTaskStatus");
  const [report, setReport] = useState<Report | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [failures, setFailures] = useState(0);
  // Goes up after every answer, also one that says the same, so the effect
  // below plans the next call.
  const [checks, setChecks] = useState(0);
  const [visible, setVisible] = useState(() => !document.hidden);
  const [stopped, setStopped] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  const watchedSince = useRef(Date.now());
  const canCall = Boolean(app?.getHostCapabilities()?.serverTools);

  // The model's own call: start afresh with what it returned.
  useEffect(() => {
    if (!result) return;
    const first = asReport(result);
    watchedSince.current = Date.now();
    setReport(first);
    setProblem(first ? null : resultText(result) || "The report's status couldn't be loaded.");
    setFailures(0);
    setChecks((n) => n + 1);
  }, [result]);

  useEffect(() => {
    const onChange = () => setVisible(!document.hidden);
    document.addEventListener("visibilitychange", onChange);
    return () => document.removeEventListener("visibilitychange", onChange);
  }, []);

  // The host is about to remove the widget.
  useEffect(() => {
    if (!app) return;
    app.onteardown = () => {
      setStopped(true);
      return {};
    };
  }, [app]);

  // One call at a time. A failed one keeps the last good state on screen.
  async function check(runId: string) {
    if (!app || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    try {
      const next = await app.callServerTool({ name: "get_report_status", arguments: { run_id: runId } });
      const fresh = asReport(next);
      if (!fresh) throw new Error(resultText(next) || "The status couldn't be read.");
      setReport(fresh);
      setProblem(null);
      setFailures(0);
    } catch {
      setProblem("Couldn't get the latest status, so this may be out of date.");
      setFailures((n) => n + 1);
    } finally {
      inFlight.current = false;
      setBusy(false);
      setChecks((n) => n + 1);
    }
  }

  const status = report?.status;
  const runId = report?.run_id;
  useEffect(() => {
    if (!status || !runId || !canCall || !visible || stopped) return;
    const wait = nextCheckIn({ status, failures, watchedMs: Date.now() - watchedSince.current });
    if (wait === null) return;
    const timer = setTimeout(() => void check(runId), wait);
    return () => clearTimeout(timer);
  }, [checks, status, runId, canCall, visible, stopped]);

  if (error) return <p className="sr-error">This report couldn't connect to the chat: {error.message}</p>;
  if (!report) {
    if (problem) return <p className="sr-error" role="alert">{problem}</p>;
    return <p className="sr-muted">{isConnected ? "Loading the report's status…" : "Connecting…"}</p>;
  }

  const count = countFormatter(app?.getHostContext()?.locale);
  const refresh = () => {
    watchedSince.current = Date.now();
    setFailures(0);
    void check(report.run_id);
  };
  const ended = report.status === "published" || report.error !== undefined;

  return (
    <section className="status">
      <header className="status-head">
        <h1>Sales report: {report.period}</h1>
        <span className={`status-badge status-${report.status}`}>{HEADLINE[report.status]}</span>
      </header>
      {/* Read out when the state changes, not on every order count. */}
      <p className="status-line" role="status">{sentence(report, (n) => count.format(n))}</p>
      {report.status === "running" && <Progress report={report} format={(n) => count.format(n)} />}
      {report.summary && <Finished summary={report.summary} format={(n) => count.format(n)} />}
      {problem && <p className="sr-error">{problem}</p>}
      {!ended && (canCall ? (
        <button type="button" className="sr-button" onClick={refresh} aria-disabled={busy}>{busy ? "Checking…" : "Refresh"}</button>
      ) : (
        <p className="sr-muted">This app can't update the status here. Ask in the chat for the latest.</p>
      ))}
    </section>
  );
}

function sentence(r: Report, format: (n: number) => string): string {
  switch (r.status) {
    case "running":
      return "The report is being built in the background. You can keep chatting.";
    case "awaiting_input":
      return `This covers more than a year${r.progress ? ` (${format(r.progress.orders_total)} orders)` : ""}. The person who started it must answer the question in the chat first.`;
    case "awaiting_approval":
      return "This is a draft. It isn't published until an admin approves it.";
    case "published":
      return `An admin approved this report${r.published_at ? ` on ${r.published_at.slice(0, 10)}` : ""}. Everyone in the company can see it.`;
    default:
      return r.error ?? "The report ended without a reason.";
  }
}

// A real number or none: until the orders are counted, the bar has no value.
function Progress({ report, format }: { report: Report; format: (n: number) => string }) {
  const p = report.progress;
  const known = p !== undefined && p.orders_total > 0;
  const words = known ? `${format(p.orders_read)} of ${format(p.orders_total)} orders read` : "Counting the orders";
  return (
    <div className="status-progress">
      <div
        className="status-track"
        role="progressbar"
        aria-label="Orders read"
        aria-valuemin={0}
        aria-valuetext={words}
        {...(known && { "aria-valuemax": p.orders_total, "aria-valuenow": p.orders_read })}
      >
        {known && <div className="status-fill" style={{ width: `${(p.orders_read / p.orders_total) * 100}%` }} />}
      </div>
      <p>{words}</p>
      <p className="sr-muted">Now: {report.current_step}</p>
    </div>
  );
}

function Finished({ summary: s, format }: { summary: NonNullable<Report["summary"]>; format: (n: number) => string }) {
  // No currency sign: the tool doesn't say which currency the company uses.
  const top = (title: string, rows: { name: string; revenue: number }[]) => <Bars title={title} rows={rows.map((r) => ({ label: r.name, value: r.revenue }))} format={format} />;
  return (
    <>
      <dl className="status-totals">
        <div><dt>Revenue</dt><dd>{format(s.revenue)}</dd></div>
        <div><dt>Orders</dt><dd>{format(s.orders)}</dd></div>
        <div><dt>Units</dt><dd>{format(s.units)}</dd></div>
        <div><dt>Customers</dt><dd>{format(s.customers)}</dd></div>
      </dl>
      <p>Best month: {s.best_month.month}, {format(s.best_month.revenue)}. <span className="sr-muted">Amounts are in the company's own currency.</span></p>
      <Bars title="Revenue by month" rows={s.months.map((m) => ({ label: m.month, value: m.revenue }))} format={format} scroll />
      <div className="status-tops">
        {top("Top products", s.top_products)}
        {top("Top customers", s.top_customers)}
      </div>
    </>
  );
}

// A table with a bar behind the numbers: the same rows for eyes and for screen
// readers, and it fits a phone.
function Bars({ title, rows, format, scroll = false }: { title: string; rows: { label: string; value: number }[]; format: (n: number) => string; scroll?: boolean }) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return (
    // Up to 60 months: they scroll in their own box, by keyboard too.
    <div className={scroll && rows.length > 12 ? "status-scroll" : undefined} {...(scroll && rows.length > 12 && { tabIndex: 0, role: "region", "aria-label": title })}>
      <table className="status-bars">
        <caption>{title}</caption>
        <thead className="visually-hidden"><tr><th scope="col">Name</th><th scope="col">Revenue</th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <th scope="row">{r.label}</th>
              <td><span className="status-bar" style={{ width: `${(r.value / max) * 100}%` }} /></td>
              <td className="status-value">{format(r.value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
