import type { QueryClient } from '@tanstack/react-query'
import { GROUPS_HIERARCHY_ALL_QUERY_KEY } from '@/lib/api-groups'
import type { GroupWithHierarchy } from '@/types/group'

/**
 * Show items newly saved to the library, or moved between these manual groups, in the lists they affect. `keepOpen` is
 * for work that can end long after its press: a list on screen then keeps its place. An open group reads its loaded
 * pages again; the open gallery, often far longer, is left as it is.
 */
export async function refreshLibraryLists(queryClient: QueryClient, groupIds: number[], { keepOpen = false } = {}) {
  const restarted = keepOpen ? { type: 'inactive' as const } : {}
  const hierarchy = queryClient.getQueryData<GroupWithHierarchy[]>(GROUPS_HIERARCHY_ALL_QUERY_KEY) ?? []
  const parents = new Map(hierarchy.map((group) => [group.id, group.parent_id]))
  const affectedGroups = new Set(groupIds)
  // Group lists include descendants, so an assigned item also affects its ancestors.
  for (const id of groupIds) {
    let parent = parents.get(id)
    while (parent && !affectedGroups.has(parent)) {
      affectedGroups.add(parent)
      parent = parents.get(parent)
    }
  }
  await Promise.all([
    // Saving creates a new image, not an update to an existing one. Restart affected lists
    // at their initial page rather than refetching every previously loaded cursor.
    queryClient.resetQueries({ queryKey: ['home-images'], ...restarted }),
    queryClient.invalidateQueries({ queryKey: ['home-images-total'] }),
    queryClient.invalidateQueries({ queryKey: GROUPS_HIERARCHY_ALL_QUERY_KEY }),
    ...[...affectedGroups].flatMap((id) => [
      queryClient.resetQueries({ queryKey: ['group-images', 'custom', id], ...restarted }),
      ...(keepOpen ? [queryClient.invalidateQueries({ queryKey: ['group-images', 'custom', id], type: 'active' })] : []),
      queryClient.invalidateQueries({ queryKey: ['group-detail', 'custom', id] }),
      queryClient.invalidateQueries({ queryKey: ['group-file-counts', 'custom', id] }),
      queryClient.invalidateQueries({ queryKey: ['group-cover-images', 'custom', id] }),
    ]),
  ])
}
