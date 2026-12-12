import type { AgentCliName } from '@conai/shared'

const VALIDATION_TIMEOUT_MS = 15_000
const MAX_API_KEY_LENGTH = 512
const VALID_API_KEY_PATTERN = /^[^\s\r\n\u0000-\u001f\u007f]+$/

const VALIDATION_ENDPOINTS: Record<AgentCliName, { label: string; url: string; headers: (apiKey: string) => Record<string, string> }> = {
  claude: {
    label: 'Anthropic',
    url: 'https://api.anthropic.com/v1/models?limit=1',
    headers: (apiKey) => ({
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
      Accept: 'application/json',
    }),
  },
  codex: {
    label: 'OpenAI',
    url: 'https://api.openai.com/v1/models',
    headers: (apiKey) => ({
      Authorization: `Bearer ${apiKey}`,
      Accept: 'application/json',
    }),
  },
}

/** Normalize and verify API key syntax at the HTTP boundary; never echoes the key in errors. */
export function parseAgentCliApiKey(value: unknown): string {
  if (typeof value !== 'string') throw new Error('API 키를 입력해줘.')
  const trimmed = value.trim()
  if (!trimmed) throw new Error('API 키를 입력해줘.')
  if (trimmed.length > MAX_API_KEY_LENGTH || !VALID_API_KEY_PATTERN.test(trimmed)) {
    throw new Error('API 키 형식이 올바르지 않아. 공백이나 줄바꿈을 빼고 다시 입력해줘.')
  }
  return trimmed
}

/**
 * Verify an agent CLI API key against the provider's free model-list endpoint before saving.
 * Immediately cancels the response body so nothing is buffered or billed.
 */
export async function validateAgentCliApiKey(agent: AgentCliName, rawKey: unknown): Promise<string> {
  const apiKey = parseAgentCliApiKey(rawKey)
  const target = VALIDATION_ENDPOINTS[agent]
  let response: Response
  try {
    response = await fetch(target.url, {
      method: 'GET',
      headers: target.headers(apiKey),
      signal: AbortSignal.timeout(VALIDATION_TIMEOUT_MS),
    })
  } catch {
    throw new Error(`${target.label} API 키를 확인하지 못했어. 네트워크 연결을 확인해줘.`)
  }
  const status = response.status
  await response.body?.cancel().catch(() => undefined)
  if (response.ok) return apiKey
  if (status === 401 || status === 403) {
    throw new Error(`${target.label} API 키가 유효하지 않거나 권한이 없어.`)
  }
  if (status === 429) {
    throw new Error(`${target.label} API 요청 한도를 초과했어. 잠시 후 다시 시도해줘.`)
  }
  throw new Error(`${target.label} API 키를 확인하지 못했어. (HTTP ${status})`)
}
