import type { ImageApiProvider } from '@conai/shared'
import { ExternalApiProvider } from '../../models/ExternalApiProvider'

/** One encrypted key per provider, stored like the NovelAI token (external_api_providers row, AES-GCM). */
const KEY_ROWS: Record<ImageApiProvider, { name: string; displayName: string; baseUrl: string }> = {
  openai: { name: 'openai_image', displayName: 'OpenAI Images', baseUrl: 'https://api.openai.com/v1' },
  gemini: { name: 'gemini_image', displayName: 'Gemini Images', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
}

export function imageApiBaseUrl(provider: ImageApiProvider) {
  return KEY_ROWS[provider].baseUrl
}

export function getImageApiKey(provider: ImageApiProvider): string | null {
  return ExternalApiProvider.getDecryptedKey(KEY_ROWS[provider].name)
}

export function hasImageApiKey(provider: ImageApiProvider) {
  return Boolean(getImageApiKey(provider))
}

export function saveImageApiKey(provider: ImageApiProvider, apiKey: string) {
  const row = KEY_ROWS[provider]
  const data = { display_name: row.displayName, provider_type: 'general' as const, api_key: apiKey, base_url: row.baseUrl, is_enabled: true }
  if (ExternalApiProvider.exists(row.name)) ExternalApiProvider.update(row.name, data)
  else ExternalApiProvider.create({ provider_name: row.name, ...data })
}

export function deleteImageApiKey(provider: ImageApiProvider) {
  const row = KEY_ROWS[provider]
  if (ExternalApiProvider.exists(row.name)) ExternalApiProvider.delete(row.name)
}
