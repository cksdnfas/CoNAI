import { useId } from 'react'
import { HierarchyPicker } from '@/components/common/hierarchy-picker'
import { EditorFooter } from '@/components/ui/editor-footer'
import { Input } from '@/components/ui/input'
import { Modal, ModalBody } from '@/components/ui/modal'
import { useI18n } from '@/i18n'

/** One name to type (new folder, rename): an input and a save button; Enter saves. */
export function NameDialog({ open, title, value, onChange, onSubmit, onClose, busy = false, label, submitLabel, maxLength, error = null }: {
  open: boolean
  title: string
  value: string
  onChange: (value: string) => void
  onSubmit: () => void
  onClose: () => void
  busy?: boolean
  /** Accessible name of the input (default 이름). */
  label?: string
  submitLabel?: string
  /** The server's length limit for this name, when it has one. */
  maxLength?: number
  /** Why the name was refused (a taken name), under the input. */
  error?: string | null
}) {
  const { t } = useI18n()
  const errorId = useId()
  return (
    <Modal open={open} title={title} onClose={() => { if (!busy) onClose() }} size="md">
      <form onSubmit={(event) => { event.preventDefault(); if (!busy && value.trim()) onSubmit() }}>
        <ModalBody>
          <Input variant="settings" autoFocus aria-label={label ?? t({ ko: '이름', en: 'Name' })} aria-invalid={error ? true : undefined} aria-describedby={error ? errorId : undefined} value={value} maxLength={maxLength} onChange={(event) => onChange(event.target.value)} />
          {error ? <p id={errorId} role="alert" className="text-xs text-destructive">{error}</p> : null}
        </ModalBody>
        <EditorFooter saveSubmit canSave={Boolean(value.trim())} saving={busy} saveLabel={submitLabel} />
      </form>
    </Modal>
  )
}

/** A folder offered as a destination: `value` is its id (workspace: path), `parent` its parent's value ('' is the top level). */
export type FolderOption = { value: string; label: string; parent: string }

const getFolderValue = (folder: FolderOption) => folder.value
const getFolderParent = (folder: FolderOption) => folder.parent || null
const getFolderLabel = (folder: FolderOption) => <span className="truncate">{folder.label}</span>

/**
 * Choose the folder to move the selection into, from a tree (with `title` and `saveLabel`: the folder to save into).
 * `rootLabel` is the top level (value ''). `folders` are the valid destinations only: leave out the moved folders and
 * everything inside them (their subtrees would be orphans).
 */
export function MoveDialog({ open, title, saveLabel, value, onChange, folders, rootLabel, onSubmit, onClose, busy = false }: {
  open: boolean
  title?: string
  saveLabel?: string
  value: string
  onChange: (value: string) => void
  folders: FolderOption[]
  rootLabel: string
  onSubmit: () => void
  onClose: () => void
  busy?: boolean
}) {
  const { t } = useI18n()
  return (
    <Modal open={open} title={title ?? t({ ko: '폴더로 이동', en: 'Move to folder' })} onClose={() => { if (!busy) onClose() }} size="md">
      <ModalBody>
        <div role="group" aria-label={t({ ko: '대상 폴더', en: 'Destination folder' })}>
          <HierarchyPicker
            items={folders}
            selectedId={value || null}
            onSelectRoot={() => onChange('')}
            onSelect={(folder) => onChange(folder.value)}
            getId={getFolderValue}
            getParentId={getFolderParent}
            getLabel={getFolderLabel}
            rootLabel={rootLabel}
          />
        </div>
      </ModalBody>
      <EditorFooter onSave={onSubmit} saving={busy} saveLabel={saveLabel ?? t({ ko: '이동', en: 'Move' })} />
    </Modal>
  )
}
