import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { OrderForm } from "./OrderForm";
import "../shared/theme.css";
import "./order-form.css";

// Order form: opened by start_order; records the order through create_order.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <OrderForm />
  </StrictMode>,
);
