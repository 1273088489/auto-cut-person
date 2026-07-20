import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";
import { createHttpControlPlane } from "./api/httpControlPlane";
import "./styles.css";

const runtime = window.__AUTO_CUT_CONFIG__;
const baseUrl = runtime?.controlPlaneBaseUrl ?? import.meta.env.VITE_CONTROL_PLANE_BASE_URL;
const workspaceId = runtime?.workspaceId ?? import.meta.env.VITE_CONTROL_PLANE_WORKSPACE_ID;
const projectId = runtime?.projectId ?? import.meta.env.VITE_CONTROL_PLANE_PROJECT_ID;
const session = window.__AUTO_CUT_SESSION__;
const root = createRoot(document.getElementById("root")!);
const runtimeUnavailable = (
  <main className="standalone">
    <section className="page-message" aria-labelledby="runtime-config-title">
      <h1 id="runtime-config-title">运行配置不可用</h1>
      <p>请重新打开工作区或重新登录。</p>
    </section>
  </main>
);

if (!baseUrl || !workspaceId || !session) {
  root.render(runtimeUnavailable);
} else {
  try {
    const api = createHttpControlPlane({
      baseUrl,
      workspaceId,
      projectId,
      getAccessToken: () => session.getAccessToken()
    });
    root.render(<StrictMode><App api={api} /></StrictMode>);
  } catch {
    root.render(runtimeUnavailable);
  }
}
