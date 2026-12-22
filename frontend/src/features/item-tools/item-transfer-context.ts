import { createContext, useContext } from 'react'
import type { StoredFileEntry } from '@conai/shared'

/** What the folder window saves to the file box: a library item, a finished sound of the audio workspace, or the account's own chat attachment. */
export type FileSaveSource = { compositeHash: string } | { audioCandidateId: string } | { chatAttachmentId: string }

/** Copies between the file box and the library. `onLeave` closes what covers the page when one of these opens another page. */
export interface ItemTransferApi {
  /** Save a stored picture or video to the library; one that is there already opens. */
  saveToLibrary: (file: StoredFileEntry, onLeave?: () => void) => void
  /** Save a selection to the library; one card follows it. */
  saveAllToLibrary: (files: StoredFileEntry[]) => void
  /** Open a page that works on library items (sprites, a plugin) with the file's library copy, made when there is none. */
  openLibraryCopy: (file: StoredFileEntry, to: (compositeHash: string) => string, onLeave?: () => void) => void
  /** Ask for a folder and save the item there. */
  saveToFiles: (source: FileSaveSource, onLeave?: () => void) => void
  /** Ask once for a folder and save a selection of library items there; one card follows it. `onStart`: the folder was chosen. */
  saveAllToFiles: (compositeHashes: string[], onStart: () => void) => void
  /** Edit a stored picture; the edit is saved beside it under a free name. */
  editStoredImage: (file: StoredFileEntry, onLeave?: () => void) => void
}

export const ItemTransferContext = createContext<ItemTransferApi | null>(null)

/** Null outside the app shell (public pages, the wallpaper): leave the entries out there. */
export function useItemTransfer() {
  return useContext(ItemTransferContext)
}
