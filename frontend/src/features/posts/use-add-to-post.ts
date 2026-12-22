import { FilePen } from 'lucide-react'
import { useLocation, type NavigateOptions } from 'react-router-dom'
import type { ActionMenuAction } from '@/components/ui/action-menu'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { attachMarkdown, type AttachItem } from './post-attach-shared'
import { usePostPermissions } from './use-post-permissions'

/** ⋯ entry that starts a new post holding the item; while a post is being edited, the item goes into that draft instead. */
export function useAddToPost(openPage: (to: string, options?: NavigateOptions) => void): (item: AttachItem) => ActionMenuAction | null {
  const { t } = useI18n()
  const { pathname, search } = useLocation()
  const { canWrite } = usePostPermissions()
  const canOpenPosts = hasAuthPermission(useAuthStatusQuery().data?.permissionKeys, 'page.posts.view')

  return (item) => canWrite && canOpenPosts ? {
    key: 'add-to-post',
    icon: FilePen,
    label: t({ ko: '게시물에 넣기', en: 'Add to a post' }),
    onSelect: () => {
      // PostEditor takes `attach` from the router state once.
      const state = { attach: [attachMarkdown(item, 'card')] }
      if (pathname === '/posts' && new URLSearchParams(search).get('edit')) openPage(pathname + search, { replace: true, state })
      else openPage('/posts?edit=new', { state })
    },
  } : null
}
