import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { Placeholder } from "../shared/Placeholder";
import "../shared/theme.css";

// Sales chart: the get_sales_summary result as an SVG chart.
// A placeholder until this widget's own UI is built later in this step.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <Placeholder name="StockroomSalesChart" title="Sales chart" />
  </StrictMode>,
);
