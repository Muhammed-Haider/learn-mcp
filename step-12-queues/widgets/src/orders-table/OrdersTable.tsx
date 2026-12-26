import { useEffect, useState } from "react";
import { countFormatter, pkrFormatter } from "../shared/format";
import { type ToolResult, resultText, useStockroomApp } from "../shared/useStockroomApp";

// The OrdersTable widget: shows list_orders' result as a table, and lets the
// user page through it with Next and Previous.
//
// Paging calls list_orders again through the host (app.callServerTool), so the
// call carries the user's own sign-in and the server works out the company
// from the token, exactly as for the model's call. The widget never holds a
// token or a company ID, and the server refuses a cursor that isn't this
// user's (src/tools/list-orders.ts).
//
// Payload: the widget shows only what the tool returned, one page of at most
// 50 orders, and keeps only the cursors it needs to go back, never every page.

// list_orders' structuredContent (its outputSchema in src/tools/list-orders.ts).
interface Order {
  order_id: string;
  order_no: string;
  order_date: string;
  customer: string;
  city: string;
  products: number;
  total: number;
}
interface OrdersPage {
  orders: Order[];
  matching_orders: number;
  matching_total: number;
  next_cursor: string | null;
}

// The host hands over whatever the tool returned. Check its shape before
// drawing it, so a changed or failed result shows a message, not a crash.
function asPage(result: ToolResult): OrdersPage | null {
  const page = result.structuredContent as Partial<OrdersPage> | undefined;
  return page && Array.isArray(page.orders) && typeof page.matching_orders === "number" ? (page as OrdersPage) : null;
}

export function OrdersTable() {
  const { app, isConnected, error, result, args } = useStockroomApp("StockroomOrdersTable");
  const [page, setPage] = useState<OrdersPage | null>(null);
  // The cursor that fetched each earlier page (undefined = the first page),
  // and the one that fetched the page on screen.
  const [previous, setPrevious] = useState<(string | undefined)[]>([]);
  const [current, setCurrent] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  // A new result from the model's call starts the table again.
  useEffect(() => {
    if (!result) return;
    setPrevious([]);
    setCurrent(typeof args.cursor === "string" ? args.cursor : undefined);
    show(result);
  }, [result]);

  function show(next: ToolResult) {
    const nextPage = asPage(next);
    if (next.isError || !nextPage) {
      setProblem(resultText(next) || "The orders couldn't be loaded.");
      return false;
    }
    setProblem(null);
    setPage(nextPage);
    return true;
  }

  // Calls list_orders again with the model's filters and another cursor.
  async function load(cursor: string | undefined): Promise<boolean> {
    if (!app) return false;
    setBusy(true);
    try {
      const { cursor: _old, ...filters } = args;
      const next = await app.callServerTool({ name: "list_orders", arguments: cursor ? { ...filters, cursor } : filters });
      return show(next);
    } catch {
      setProblem("The chat couldn't reach Stockroom. Try again in a moment.");
      return false;
    } finally {
      setBusy(false);
    }
  }

  async function goNext() {
    if (!page?.next_cursor) return;
    if (await load(page.next_cursor)) {
      setPrevious([...previous, current]);
      setCurrent(page.next_cursor);
    }
  }

  async function goBack() {
    const back = previous.at(-1);
    if (await load(back)) {
      setPrevious(previous.slice(0, -1));
      setCurrent(back);
    }
  }

  if (error) return <p className="sr-error">This table couldn't connect to the chat: {error.message}</p>;
  if (!page) {
    if (problem) return <p className="sr-error" role="alert">{problem}</p>;
    return <p className="sr-muted">{isConnected ? "Loading orders…" : "Connecting…"}</p>;
  }

  const locale = app?.getHostContext()?.locale;
  const pkr = pkrFormatter(locale);
  const count = countFormatter(locale);
  const pageNumber = previous.length + 1;

  return (
    <section className="orders" aria-busy={busy}>
      {problem && <p className="sr-error" role="alert">{problem}</p>}
      {page.orders.length === 0 ? (
        <p className="sr-muted">No orders match.</p>
      ) : (
        <div className="orders-scroll">
          <table>
            <caption>
              {count.format(page.matching_orders)} orders match, worth {pkr.format(page.matching_total)}. Page {pageNumber}.
            </caption>
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Date</th>
                <th scope="col">Customer</th>
                <th scope="col">City</th>
                <th scope="col" className="num">Products</th>
                <th scope="col" className="num">Total</th>
              </tr>
            </thead>
            <tbody>
              {page.orders.map((order) => (
                <tr key={order.order_id}>
                  <th scope="row">{order.order_no}</th>
                  <td>{order.order_date}</td>
                  <td>{order.customer}</td>
                  <td>{order.city}</td>
                  <td className="num">{count.format(order.products)}</td>
                  <td className="num">{pkr.format(order.total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {(previous.length > 0 || page.next_cursor) && (
        <nav className="orders-paging" aria-label="Pages of orders">
          <button type="button" onClick={goBack} disabled={busy || previous.length === 0}>
            Previous
          </button>
          <button type="button" onClick={goNext} disabled={busy || !page.next_cursor}>
            {busy ? "Loading…" : "Next"}
          </button>
        </nav>
      )}
    </section>
  );
}
