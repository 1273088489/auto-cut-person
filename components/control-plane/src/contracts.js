/**
 * The only task states understood by the control plane. Provider-specific
 * states are normalized by the worker before crossing this boundary.
 */
export const TASK_STATES = Object.freeze([
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled"
]);

export const TERMINAL_TASK_STATES = new Set(["succeeded", "failed", "cancelled"]);

export const TASK_STATE_TRANSITIONS = Object.freeze({
  queued: new Set(["running", "cancelled"]),
  running: new Set(["succeeded", "failed", "cancelled"]),
  succeeded: new Set(),
  failed: new Set(["queued", "cancelled"]),
  cancelled: new Set()
});

/**
 * Internal contract envelope. This is deliberately provider-neutral: the
 * worker/gateway owns any external provider IDs and credentials.
 */
export function createTaskReference(task) {
  return Object.freeze({
    taskId: task.id,
    workspaceId: task.workspaceId,
    state: task.statusReference.state,
    updatedAt: task.statusReference.updatedAt
  });
}
