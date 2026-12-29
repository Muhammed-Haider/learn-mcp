import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { TaskStatus } from "./TaskStatus";
import "../shared/theme.css";
import "./task-status.css";

// Report status: get_report_status as live progress, then the report.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <TaskStatus />
  </StrictMode>,
);
