import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Placeholder } from "../shared/Placeholder";
import "../shared/theme.css";

// Order form: a form that records an order through create_order.
// A placeholder until this widget's own UI is built later in this step.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Placeholder name="StockroomOrderForm" title="Order form" />
  </StrictMode>,
);
