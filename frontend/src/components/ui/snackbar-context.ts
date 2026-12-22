import { createContext, useContext, type ReactNode } from 'react'

export type SnackbarTone = 'info' | 'error'

export interface SnackbarAction {
  label: string
  onClick: () => void
}

export interface ShowSnackbarOptions {
  message: string
  action?: SnackbarAction
  /** Shown after `action`, same behavior. */
  secondaryAction?: SnackbarAction
  /** Optional rich content; plain snackbars keep their existing rendering. */
  content?: ReactNode
  /** Replace a visible card with this key, even when its message changes. */
  key?: string
  tone?: SnackbarTone
  /** Defaults to 2.8s for info, 10s with an action; errors stay at least 8s. `null`: until it is closed or replaced (`key`). */
  durationMs?: number | null
}

export interface SnackbarContextValue {
  showSnackbar: (options: ShowSnackbarOptions) => void
  /** Closes the card with this key, or every card without one. */
  closeSnackbar: (key?: string) => void
}

export const SnackbarContext = createContext<SnackbarContextValue | null>(null)

export function useSnackbar() {
  const context = useContext(SnackbarContext)
  if (!context) {
    throw new Error('useSnackbar must be used within a SnackbarProvider')
  }
  return context
}
