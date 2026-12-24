import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SalesChart } from "./SalesChart";
import "../shared/theme.css";
import "./sales-chart.css";

// Sales chart: the get_sales_summary result as an SVG chart.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SalesChart />
  </StrictMode>,
);
