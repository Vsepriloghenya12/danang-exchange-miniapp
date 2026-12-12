import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import OwnerPortal from "./admin/OwnerPortal";
import { startClientDiagnostics } from "./lib/diagnostics";

startClientDiagnostics();

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <OwnerPortal />
  </React.StrictMode>
);
