/**
 * The ComfyUI workflow whose form was open last, kept in this browser so the ComfyUI engine tab reopens it after a reload.
 * A workflow that no longer exists is dropped by the generation page when its list says so.
 */

const STORAGE_KEY = 'conai:image-generation:last-comfy-workflow:v1'
let memoryFallback: string | null = null

export function readLastComfyWorkflowId(): string | null {
  try {
    return window.localStorage.getItem(STORAGE_KEY)
  } catch {
    return memoryFallback
  }
}

export function writeLastComfyWorkflowId(workflowId: number | null) {
  const value = workflowId === null ? null : String(workflowId)
  try {
    if (value) window.localStorage.setItem(STORAGE_KEY, value)
    else window.localStorage.removeItem(STORAGE_KEY)
  } catch {
    memoryFallback = value
  }
}
