/** Shared by legacy links, the library and the global player. */
export function audioLibraryPath(folderId?: string | null) {
  const params = new URLSearchParams({ view: 'library' })
  if (folderId) params.set('folder', folderId)
  return `/audio?${params}`
}

export function audioTakePath(groupId: string, candidateId: string) {
  return `/audio?${new URLSearchParams({ group: groupId, take: candidateId })}`
}
