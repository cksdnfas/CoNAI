/** Build one canonical workflow-exposed-input id from node and port keys. */
export function buildWorkflowExposedInputId(nodeId: string, portKey: string) {
  return `${nodeId}:${portKey}`
}

/** A fixed key a maker gives a run input instead of `node:port`; no ':', as the server checks (graphRunInputKeys). */
export const WORKFLOW_INPUT_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
