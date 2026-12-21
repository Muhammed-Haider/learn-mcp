import { countFormatter, pkrFormatter } from "../shared/format";
import { type ToolResult, resultText, useStockroomApp } from "../shared/useStockroomApp";

// The SalesChart widget: draws get_sales_summary's result. By month it is a
// trend line (oldest first, as the tool returns it); by product or customer
// it is horizontal bars (largest first). Plain SVG drawn here, no chart
// library, so the widget stays small and every line can be read.
//
// It needs no callback to the server: the tool's result already holds every
// number. Asking for another period or grouping is the model's job, which
// calls the tool again and the host shows a new chart.

// get_sales_summary's structuredContent (its outputSchema).
interface Summary {
  group_by: "month" | "product" | "customer";
  from: string | null;
  to: string | null;
  totals: { revenue: number; orders: number; customers: number; units: number; average_order_value: number };
  groups: Record<string, string | number | null>[];
  truncated: boolean;
}

interface Point {
  label: string;
  revenue: number;
}

function asSummary(result: ToolResult): Summary | null {
  const s = result.structuredContent as Partial<Summary> | undefined;
  return s && Array.isArray(s.groups) && s.totals && s.group_by ? (s as Summary) : null;
}

// Each group's label is in the column named after the grouping (month,
// product or customer, from src/sales/questions.ts), its value in revenue.
function toPoints(summary: Summary): Point[] {
  return summary.groups.map((g) => ({ label: String(g[summary.group_by] ?? "?"), revenue: Number(g.revenue ?? 0) }));
}

export function SalesChart() {
  const { app, isConnected, error, result } = useStockroomApp("StockroomSalesChart");

  if (error) return <p className="sr-error">This chart couldn't connect to the chat: {error.message}</p>;
  if (!result) return <p className="sr-muted">{isConnected ? "Loading the sales summary…" : "Connecting…"}</p>;
  const summary = asSummary(result);
  if (result.isError || !summary) {
    return <p className="sr-error" role="alert">{resultText(result) || "The sales summary couldn't be loaded."}</p>;
  }

  const locale = app?.getHostContext()?.locale;
  const pkr = pkrFormatter(locale);
  const count = countFormatter(locale);
  const points = toPoints(summary);
  const period = summary.from || summary.to ? `${summary.from ?? "start"} to ${summary.to ?? "today"}` : "All time";
  const title = `Revenue by ${summary.group_by}`;

  return (
    <section className="chart">
      <dl className="chart-totals">
        <div><dt>Revenue</dt><dd>{pkr.format(summary.totals.revenue)}</dd></div>
        <div><dt>Orders</dt><dd>{count.format(summary.totals.orders)}</dd></div>
        <div><dt>Customers</dt><dd>{count.format(summary.totals.customers)}</dd></div>
        <div><dt>Average order</dt><dd>{pkr.format(summary.totals.average_order_value)}</dd></div>
      </dl>
      <h1 className="chart-title">
        {title} <span className="sr-muted">· {period}</span>
      </h1>
      {points.length === 0 ? (
        <p className="sr-muted">No sales in this period.</p>
      ) : summary.group_by === "month" ? (
        <LineChart points={points} format={(n) => pkr.format(n)} title={title} />
      ) : (
        <BarChart points={points} format={(n) => pkr.format(n)} title={title} />
      )}
      {summary.truncated && <p className="sr-muted">Showing the first {points.length} groups.</p>}
      {/* The same numbers as a table, for screen readers: an SVG chart alone tells them nothing. */}
      {/* Wrapped in a div: a table ignores width and height, so it can't be hidden itself. */}
      <div className="visually-hidden">
        <table>
          <caption>{title}, {period}</caption>
          <thead><tr><th scope="col">{summary.group_by}</th><th scope="col">Revenue</th></tr></thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.label}><th scope="row">{p.label}</th><td>{pkr.format(p.revenue)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

// Charts are drawn in a fixed coordinate box (viewBox) and scaled to the
// widget's width by the browser, so no resize code is needed.
const WIDTH = 640;

function BarChart({ points, format, title }: { points: Point[]; format: (n: number) => string; title: string }) {
  const rowHeight = 26;
  const labelWidth = 170;
  const valueWidth = 110;
  const barSpace = WIDTH - labelWidth - valueWidth;
  const max = Math.max(...points.map((p) => p.revenue), 1);
  const height = points.length * rowHeight;
  return (
    <svg viewBox={`0 0 ${WIDTH} ${height}`} className="chart-svg" role="img" aria-label={title}>
      {points.map((p, i) => {
        const y = i * rowHeight;
        const w = Math.max((p.revenue / max) * barSpace, 2);
        return (
          <g key={p.label}>
            <text x={labelWidth - 8} y={y + rowHeight / 2} className="chart-label" textAnchor="end" dominantBaseline="middle">
              {p.label.length > 24 ? `${p.label.slice(0, 23)}…` : p.label}
            </text>
            <rect x={labelWidth} y={y + 5} width={w} height={rowHeight - 10} rx={3} className="chart-bar" />
            <text x={labelWidth + w + 6} y={y + rowHeight / 2} className="chart-value" dominantBaseline="middle">
              {format(p.revenue)}
            </text>
          </g>
        );
      })}
    </svg>
  );
}

function LineChart({ points, format, title }: { points: Point[]; format: (n: number) => string; title: string }) {
  const height = 220;
  // Room at the sides for the first and last month labels, centred on their points.
  const pad = { top: 16, right: 36, bottom: 34, left: 36 };
  const max = Math.max(...points.map((p) => p.revenue), 1);
  const step = points.length > 1 ? (WIDTH - pad.left - pad.right) / (points.length - 1) : 0;
  const x = (i: number) => pad.left + (points.length > 1 ? i * step : (WIDTH - pad.left - pad.right) / 2);
  const y = (v: number) => pad.top + (1 - v / max) * (height - pad.top - pad.bottom);
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.revenue).toFixed(1)}`).join(" ");
  // Label at most about 8 months along the bottom, so they don't overlap.
  const every = Math.ceil(points.length / 8);
  return (
    <svg viewBox={`0 0 ${WIDTH} ${height}`} className="chart-svg" role="img" aria-label={title}>
      <line x1={pad.left} x2={WIDTH - pad.right} y1={height - pad.bottom} y2={height - pad.bottom} className="chart-axis" />
      <path d={path} className="chart-line" fill="none" />
      {points.map((p, i) => (
        <g key={p.label}>
          <circle cx={x(i)} cy={y(p.revenue)} r={3.5} className="chart-dot">
            {/* A native tooltip: hovering a point shows its month and value. */}
            <title>{`${p.label}: ${format(p.revenue)}`}</title>
          </circle>
          {i % every === 0 && (
            <text x={x(i)} y={height - pad.bottom + 18} className="chart-label" textAnchor="middle">
              {p.label}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}
