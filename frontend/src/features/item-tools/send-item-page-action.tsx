import { useQueryClient } from '@tanstack/react-query'
import { chatItemTargetPath, chatPagePermission } from '@conai/shared'
import { hasAuthPermission } from '@/features/auth/auth-permissions'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { SEND_ITEM_PRIORITY, useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { CodexChatMenuActionsContext, CodexChatReferenceContext } from '@/features/codex-chat/codex-chat-context'
import { pageAction, pageChoice, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { usePluginMediaPages } from '@/features/plugins/use-plugin-pages'
import { useI18n } from '@/i18n'
import { getStoredFile } from '@/lib/api-files'
import { getImage, getImageDetailQueryKey, IMAGE_DETAIL_STALE_TIME_MS } from '@/lib/api-images'
import { useItemMenu } from './use-item-menu'

/** The ⋯ entry each target runs; a plugin page's entry is keyed `plugin:<id>:<page>`. */
const ENTRY_KEYS: Record<string, string> = { generation: 'use-in-generation', post: 'add-to-post', sprite: 'sprite' }

function SendItemRegistration() {
  const { t } = useI18n()
  const permissionKeys = useAuthStatusQuery().data?.permissionKeys
  const { canEditImages } = useImagePermissions()
  const queryClient = useQueryClient()
  const itemMenu = useItemMenu()
  const pluginPages = [...usePluginMediaPages('image'), ...usePluginMediaPages('video')]
  const targets = [...new Set(['generation', 'post', ...(canEditImages ? ['sprite'] : []), ...pluginPages.map((page) => `plugin:${page.pluginId}/${page.pageId}`)])]
    .filter((to) => hasAuthPermission(permissionKeys, chatPagePermission(chatItemTargetPath(to) ?? '') ?? ''))

  useChatPageRegistration(targets.length ? {
    kind: 'page', title: '', resourceId: 'send-item', priority: SEND_ITEM_PRIORITY, fields: [], apply: () => {},
    actions: [pageAction('page.send_item', t({ ko: '항목 보내기', en: 'Send item' }), t({
      ko: '화면의 항목을 to 화면의 입력이나 새 글 초안에 넣고 그 화면을 열어. 생성은 안 해. id는 library면 미디어 해시(data.selected.hash 등), files면 파일 id(data.previewing.id 등). files를 sprite·plugin에 보내면 라이브러리 사본을 만들고 나서 열려.',
      en: 'Put an item of this screen into the form or new post of page `to` and open it; never generates. id: media hash for library (e.g. data.selected.hash), file id for files (e.g. data.previewing.id). files to sprite/plugin first makes a library copy, then opens.',
    }), pageObject({ source: pageChoice(['library', 'files']), id: pageText(48), to: pageChoice(targets) }, ['source', 'id', 'to']))],
    applyAction: async (_id, args, assertCurrent) => {
      assertCurrent()
      const id = String(args.id)
      const to = String(args.to)
      // A private chat attachment answers 404 here, even to its owner.
      const item = args.source === 'files'
        ? { kind: 'file' as const, entry: await getStoredFile(id) }
        : { kind: 'image' as const, image: await queryClient.fetchQuery({ queryKey: getImageDetailQueryKey(id), queryFn: () => getImage(id), staleTime: IMAGE_DETAIL_STALE_TIME_MS }) }
      assertCurrent()
      const key = ENTRY_KEYS[to] ?? to.replace('/', ':')
      const entry = itemMenu(item).find((candidate) => candidate && candidate !== '-' && candidate.key === key)
      if (!entry || entry === '-') throw new Error('이 항목은 그 화면으로 보낼 수 없어.')
      entry.onSelect()
    },
  } : null)
  return null
}

/** The assistant's `page.send_item`: an item in view goes to another page through the entry its ⋯ list has. */
export function SendItemPageAction() {
  // Without the chat's state, opening the page leaves a phone's chat panel open: its reply is still running.
  return (
    <CodexChatReferenceContext.Provider value={null}>
      <CodexChatMenuActionsContext.Provider value={null}><SendItemRegistration /></CodexChatMenuActionsContext.Provider>
    </CodexChatReferenceContext.Provider>
  )
}
