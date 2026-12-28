import { useEffect, useState } from "react";
import { pkrFormatter } from "../shared/format";
import { type ToolResult, resultText, useStockroomApp } from "../shared/useStockroomApp";

// The OrderForm widget, opened by start_order. The user picks a customer and
// products, and the order is recorded when they press "Create order".
//
// HOW THE WIDGET CALLS A TOOL BACK THROUGH THE HOST
//   1. The form calls app.callServerTool({ name: "create_order", arguments }).
//   2. The widget can't reach the server itself (the iframe has no network
//      access and holds no token). The call goes by postMessage to the host,
//      Claude or ChatGPT.
//   3. The host sends an ordinary MCP tools/call to /mcp, signed in as the
//      user, exactly as when the model calls a tool.
//   4. The server works out the company from that token and runs
//      create_order with all its usual checks (Zod schema, customer and
//      products must be this company's, prices from the database).
//   5. The result comes back the same way, and the form shows it.
// So the widget can only do what the user could ask the model to do, and the
// server's checks, not this form's, decide what is allowed.

// start_order's structuredContent.
interface Choices {
  products: { name: string; list_price: number }[];
  customers: { name: string; email: string; city: string }[];
  products_truncated: boolean;
}
// create_order's structuredContent.
interface Created {
  order_no: string;
  order_date: string;
  customer: string;
  total: number;
  lines: { product: string; quantity: number }[];
}
interface Line {
  product: string;
  quantity: number;
}

function asChoices(result: ToolResult): Choices | null {
  const c = result.structuredContent as Partial<Choices> | undefined;
  return c && Array.isArray(c.products) && Array.isArray(c.customers) ? (c as Choices) : null;
}

const MAX_LINES = 20;

export function OrderForm() {
  const { app, isConnected, error, result, args } = useStockroomApp("StockroomOrderForm");
  const [customer, setCustomer] = useState("");
  const [lines, setLines] = useState<Line[]>([{ product: "", quantity: 1 }]);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [created, setCreated] = useState<Created | null>(null);

  const choices = result ? asChoices(result) : null;

  // Fill in what the user already told the model (start_order's arguments).
  // Only products from this company's list are filled in; anything else is
  // left for the user to pick, so nothing unexpected is submitted.
  useEffect(() => {
    if (!choices) return;
    if (typeof args.customer === "string") setCustomer(args.customer);
    const wanted = Array.isArray(args.items) ? (args.items as { product?: unknown; quantity?: unknown }[]) : [];
    const known = new Map(choices.products.map((p) => [p.name.toLowerCase(), p.name]));
    const filled = wanted
      .map((w) => ({ product: known.get(String(w.product ?? "").toLowerCase()) ?? "", quantity: Number(w.quantity) || 1 }))
      .filter((l) => l.product);
    if (filled.length > 0) setLines(filled.slice(0, MAX_LINES));
  }, [result]);

  if (error) return <p className="sr-error">This form couldn't connect to the chat: {error.message}</p>;
  if (!result) return <p className="sr-muted">{isConnected ? "Opening the order form…" : "Connecting…"}</p>;
  if (result.isError || !choices) {
    return <p className="sr-error" role="alert">{resultText(result) || "The order form couldn't be opened."}</p>;
  }
  if (choices.products.length === 0) return <p className="sr-muted">This company has no products yet.</p>;

  const pkr = pkrFormatter(app?.getHostContext()?.locale);
  const price = new Map(choices.products.map((p) => [p.name, p.list_price]));
  const estimate = lines.reduce((sum, l) => sum + (price.get(l.product) ?? 0) * l.quantity, 0);

  if (created) {
    return (
      <section className="order-form" aria-live="polite">
        <p>
          <strong>Order {created.order_no} created</strong> for {created.customer} on {created.order_date}, total{" "}
          {pkr.format(created.total)}.
        </p>
      </section>
    );
  }

  function setLine(index: number, change: Partial<Line>) {
    setLines(lines.map((l, i) => (i === index ? { ...l, ...change } : l)));
  }

  // Quick checks for fast feedback only. create_order checks everything again
  // on the server, which is what actually protects the data.
  function checkForm(): string | null {
    if (!customer.trim()) return "Choose a customer.";
    if (lines.some((l) => !l.product)) return "Choose a product on every line, or remove the empty line.";
    if (new Set(lines.map((l) => l.product)).size !== lines.length) return "Each product may appear once: add the quantities together.";
    if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 1 || l.quantity > 10_000)) {
      return "Each quantity must be a whole number from 1 to 10,000.";
    }
    return null;
  }

  async function submit() {
    const invalid = checkForm();
    if (invalid) return setProblem(invalid);
    if (!app || busy) return;
    setBusy(true);
    setProblem(null);
    try {
      // The call back to the server, through the host (see the top of this file).
      const reply = await app.callServerTool({
        name: "create_order",
        arguments: { customer: customer.trim(), items: lines },
      });
      const order = reply.structuredContent as Created | undefined;
      if (reply.isError || !order?.order_no) {
        // create_order's own message, for example an unknown customer.
        setProblem(resultText(reply) || "The order wasn't created.");
        return;
      }
      setCreated(order);
      // Tell the model quietly, without posting a chat message, so if the user
      // asks "what did I just order?" it knows. Not every host supports this;
      // if one refuses, the order still exists, so don't report a failure.
      app
        .updateModelContext({
          content: [{ type: "text", text: `The user created order ${order.order_no} for ${order.customer} in the order form, total ${order.total} PKR.` }],
        })
        .catch(() => {});
    } catch {
      setProblem("The chat couldn't reach Stockroom, so no order was created. Try again in a moment.");
    } finally {
      setBusy(false);
    }
  }

  return (
    // Not a <form>: a sandboxed iframe without "allow-forms" blocks form
    // submission outright, and hosts don't all grant it. A plain button that
    // calls submit() works in every host.
    <div className="order-form" role="form" aria-label="New order">
      <label className="order-field">
        <span>Customer</span>
        <input
          className="sr-input"
          list="order-customers"
          value={customer}
          onChange={(e) => setCustomer(e.target.value)}
          placeholder="Name or email"
          maxLength={200}
          required
        />
        <datalist id="order-customers">
          {choices.customers.map((c) => (
            <option key={c.email} value={c.email}>{`${c.name}, ${c.city}`}</option>
          ))}
        </datalist>
      </label>

      <fieldset className="order-lines">
        <legend>Products</legend>
        {lines.map((line, i) => (
          <div className="order-line" key={i}>
            <select
              className="sr-input"
              aria-label={`Product ${i + 1}`}
              value={line.product}
              onChange={(e) => setLine(i, { product: e.target.value })}
            >
              <option value="">Choose a product…</option>
              {choices.products.map((p) => (
                <option key={p.name} value={p.name}>{`${p.name} (${pkr.format(p.list_price)})`}</option>
              ))}
            </select>
            <input
              className="sr-input order-qty"
              type="number"
              min={1}
              max={10_000}
              aria-label={`Quantity ${i + 1}`}
              value={line.quantity}
              onChange={(e) => setLine(i, { quantity: Math.trunc(Number(e.target.value)) })}
            />
            <button
              type="button"
              className="sr-button"
              aria-label={`Remove product ${i + 1}`}
              onClick={() => setLines(lines.filter((_, j) => j !== i))}
              disabled={lines.length === 1}
            >
              ✕
            </button>
          </div>
        ))}
        <button
          type="button"
          className="sr-button"
          onClick={() => setLines([...lines, { product: "", quantity: 1 }])}
          disabled={lines.length >= MAX_LINES}
        >
          Add a product
        </button>
        {choices.products_truncated && <p className="sr-muted">Showing the first 50 products.</p>}
      </fieldset>

      {problem && <p className="sr-error" role="alert">{problem}</p>}

      <div className="order-actions">
        <span className="sr-muted">About {pkr.format(estimate)} at list prices</span>
        <button type="button" className="sr-button sr-button-primary" onClick={submit} disabled={busy}>
          {busy ? "Creating…" : "Create order"}
        </button>
      </div>
    </div>
  );
}
