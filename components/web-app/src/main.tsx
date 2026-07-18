import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createMockControlPlane } from "./api/mockControlPlane";
import "./styles.css";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App api={createMockControlPlane()} />
  </StrictMode>
);
