import { hashKey, useQuery, type QueryClient } from '@tanstack/react-query'
import type { AuthStatusRecord } from '@/lib/api-auth'
import { getAuthStatus } from '@/lib/api-auth'
import { RUNTIME_LANGUAGE_SETTINGS_QUERY_KEY } from '@/lib/api-settings'
import { GLOBAL_APPEARANCE_QUERY_KEY } from '@/lib/use-global-appearance-settings'

export const AUTH_STATUS_QUERY_KEY = ['auth-status'] as const

/** Instance-wide settings from public endpoints, watched by providers above the router. Never add account data here. */
const SHARED_SETTINGS_QUERY_KEYS = [GLOBAL_APPEARANCE_QUERY_KEY, RUNTIME_LANGUAGE_SETTINGS_QUERY_KEY]

/** Read one server-embedded auth snapshot for the initial app render. */
function readBootstrapAuthStatus(): AuthStatusRecord | undefined {
  if (typeof window === 'undefined') {
    return undefined
  }

  const bootstrapAuthStatus = (window as Window & { __CONAI_AUTH_STATUS__?: AuthStatusRecord }).__CONAI_AUTH_STATUS__
  return bootstrapAuthStatus ?? undefined
}

/**
 * Switch the cached account at sign-in or sign-out. Other accounts' data, mutations and reads in flight are dropped.
 * The auth status and shared settings queries stay: providers above the router never remount, so removing them would leave
 * those providers watching dead queries. Shared settings are read again, which also replaces a first read cancelled here.
 */
export async function replaceAuthSession(queryClient: QueryClient, status: AuthStatusRecord) {
  await queryClient.cancelQueries()
  const keptHashes = new Set([AUTH_STATUS_QUERY_KEY, ...SHARED_SETTINGS_QUERY_KEYS].map((queryKey) => hashKey(queryKey)))
  queryClient.removeQueries({ predicate: ({ queryHash }) => !keptHashes.has(queryHash) })
  queryClient.getMutationCache().clear()
  queryClient.setQueryData(AUTH_STATUS_QUERY_KEY, status)
  for (const queryKey of SHARED_SETTINGS_QUERY_KEYS) void queryClient.invalidateQueries({ queryKey, exact: true })
}

/** Load shared auth status for route guards and account-management UI. */
export function useAuthStatusQuery() {
  const bootstrapAuthStatus = readBootstrapAuthStatus()

  return useQuery({
    queryKey: AUTH_STATUS_QUERY_KEY,
    queryFn: getAuthStatus,
    staleTime: 30_000,
    initialData: bootstrapAuthStatus,
    initialDataUpdatedAt: bootstrapAuthStatus ? Date.now() : undefined,
  })
}
