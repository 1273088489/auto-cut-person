# Web App

React and TypeScript merchant workspace for a template-led promotional-video
workflow. It covers project creation, asset intake, storyboard review,
candidate selection, render status, preview checks, and export history.

The browser talks only to the `ControlPlaneApi` boundary in
`src/api/types.ts`. `src/api/mockControlPlane.ts` is the local deterministic
implementation used for this task. It makes no network or model calls and
contains no provider-specific fields or credentials. Replace that adapter only
after the control-plane project HTTP contract is published.

## Local commands

```sh
npm install
npm run dev
npm run lint
npm test
npm run build
```

The default mock opens a populated merchant project. Tests also exercise the
loading, empty, error, and unauthorized workspace states.

Primary owner: `frontend-developer`; UX and accessibility ownership is defined
in `../../docs/agent-work-matrix.md`.
