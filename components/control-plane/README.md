# Control Plane

Owns workspaces, projects, assets, templates, jobs, usage references,
authorization, and audit records. It calls internal contracts and never calls
Agnes directly.

Primary owner: `backend-architect`.

## Local skeleton

`src/index.js` exposes a provider-neutral `ControlPlane` boundary backed by an
in-memory store for local tests. Every resource is workspace scoped and every
read checks the caller's membership; task state transitions additionally
require an owner/admin membership. Tasks require an idempotency key,
positive timeout, bounded retries, and a normalized status reference. Task
state changes are recorded in the audit log; usage entries are references only
and do not implement billing.

`migrations/001_control_plane.sql` is safe to run repeatedly (`IF NOT EXISTS`
and a workspace/idempotency uniqueness constraint). A PostgreSQL adapter can
implement the same method contracts without adding provider calls. The
control plane has no Agnes SDK, API URL, or credential dependency.

Run the dependency-free regression suite with:

```sh
npm test
```
