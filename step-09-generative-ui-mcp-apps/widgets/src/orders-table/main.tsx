import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OrdersTable } from "./OrdersTable";
import "../shared/theme.css";
import "./orders-table.css";

// Orders table: the list_orders result as a table, with paging.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrdersTable />
  </StrictMode>,
);
