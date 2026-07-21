# Web App

React and TypeScript merchant workspace for a template-led promotional-video
workflow. It covers project creation, asset intake, storyboard review,
candidate selection, render status, preview checks, and export history.

The browser talks only to the `ControlPlaneApi` boundary in
`src/api/types.ts`. The production entry point uses the configurable
`src/api/httpControlPlane.ts` adapter. It sends only the published Control
Plane v1 requests, performs signed object uploads with the returned intent, and
opens signed export URLs without handling provider or object-store credentials.
`src/api/mockControlPlane.ts` remains a deterministic test double; it is not
instantiated by `src/main.tsx`.

The host must inject runtime configuration before loading the app:

```html
<script>
  window.__AUTO_CUT_CONFIG__ = {
    controlPlaneBaseUrl: "https://control-plane.invalid",
    workspaceId: "workspace-synthetic"
  };
  window.__AUTO_CUT_SESSION__ = {
    getAccessToken: () => sessionManager.currentAccessToken()
  };
</script>
```

`controlPlaneBaseUrl` and `workspaceId` may also be supplied as
`VITE_CONTROL_PLANE_BASE_URL` and `VITE_CONTROL_PLANE_WORKSPACE_ID` during a
local build. Bearer values must come from the host session callback and must
not be placed in Vite environment variables or source files. Synthetic
`.invalid` URLs are suitable for tests only.

## Local commands

```sh
npm install
npm run dev
npm run lint
npm test
npm run build
npm run test:e2e
```

Without runtime configuration, the app shows a configuration error instead of
opening a mock workspace. Unit tests use the deterministic mock for loading,
empty, error, unauthorized, offline, and workflow states. Playwright injects a
synthetic runtime and routes published Control Plane DTOs plus synthetic media
fixtures through the production HTTP adapter.

The published Project contract persists `name`, `description`, and its
structured brief. The Web app restores the industry, creative purpose,
audience, and primary message from that brief after refresh. Description
suggestions stay in their generation task effect until the user explicitly
applies one through the fenced project update endpoint.

Primary owner: `frontend-developer`; UX and accessibility ownership is defined
in `../../docs/agent-work-matrix.md`.
