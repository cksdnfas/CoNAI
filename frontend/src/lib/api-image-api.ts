import type { ImageApiProvider } from '@conai/shared'
import { requestJson } from './api-image-generation-request'

export type ImageApiModelOption = { id: string; label: string; listed?: boolean }
export type ImageApiStatus = Record<ImageApiProvider, { configured: boolean }>

export async function getImageApiStatus() {
  return requestJson<{ success: boolean; data: ImageApiStatus }>('/api/image-api/status')
}

export async function getImageApiModels(provider: ImageApiProvider) {
  return requestJson<{ success: boolean; data: ImageApiModelOption[] }>(`/api/image-api/${provider}/models`)
}

/** Admin only: the server checks the key against the provider before storing it. */
export async function saveImageApiKey(provider: ImageApiProvider, apiKey: string) {
  return requestJson<{ success: boolean; data: { configured: boolean; models: ImageApiModelOption[] } }>(`/api/image-api/${provider}/key`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ apiKey }),
  })
}

export async function deleteImageApiKey(provider: ImageApiProvider) {
  return requestJson<{ success: boolean }>(`/api/image-api/${provider}/key`, { method: 'DELETE' })
}
