import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Placeholder } from "../shared/Placeholder";
import "../shared/theme.css";

// Orders table: the list_orders result as a table, with paging.
// A placeholder until this widget's own UI is built later in this step.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Placeholder name="StockroomOrdersTable" title="Orders table" />
  </StrictMode>,
);
