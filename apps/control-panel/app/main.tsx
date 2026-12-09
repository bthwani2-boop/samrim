import "@bthwani/design-system/theme.css";
import "../src/components/operator-ui.css";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import OperatorAppRouter from "./router";

const container = document.getElementById("root");
if (!container) throw new Error("Operator root container missing");

createRoot(container).render(
  <StrictMode>
    <BrowserRouter>
      <OperatorAppRouter />
    </BrowserRouter>
  </StrictMode>,
);
