import { useState } from 'react'
import { AppWindow, ArrowUpRight, PencilLine, Save } from 'lucide-react'
import type { ChatPageOperation } from '@conai/shared'
import { CompactPager } from '@/components/common/list-pager'
import { Button } from '@/components/ui/button'
import { useSnackbar } from '@/components/ui/snackbar-context'
import { useI18n } from '@/i18n'
import { cn } from '@/lib/utils'
import type { CodexChatToolCall } from '@/lib/api-codex-chat'
import { PAGE_ACCESS_CATALOG } from '@/features/auth/page-access-catalog'
import { SETTINGS_TAB_LABELS, type SettingsTab } from '@/features/settings/settings-tabs'
import { useChatPage } from './chat-page-context'

const PAGE_OPERATION_PAGE_SIZE = 6

/** `/settings?section=chat` → "설정 › 채팅"; other tabs keep their raw value after the page name. */
function useDestinationLabel() {
  const { t } = useI18n()
  return (to: string) => {
    const [path, query = ''] = to.split('?')
    const page = PAGE_ACCESS_CATALOG.find((item) => item.path === path)
    const name = page ? t(page.labelKey) : path
    const view = new URLSearchParams(query)
    const workspace = ({
      '/chat/profiles': t({ ko: '프로필', en: 'Profiles' }), '/chat/resources': t({ ko: '자원', en: 'Resources' }), '/chat/routines': t({ ko: '루틴', en: 'Routines' }), '/chat/mine': t({ ko: '내 설정', en: 'My settings' }),
    } as Record<string, string>)[path]
    if (workspace) return t({ ko: '채팅 › {screen}', en: 'Chat › {screen}' }, { screen: workspace })
    const section = view.get('section') as SettingsTab | null
    const tab = section && SETTINGS_TAB_LABELS[section] ? t(SETTINGS_TAB_LABELS[section]) : view.get('tab')
    return tab ? `${name} › ${tab}` : name
  }
}

type OperationChipItem = {
  key: string
  operation: ChatPageOperation & { id: string; tool: string }
  label: string
  navigate: boolean
  undone: boolean
  canUndo: boolean
  count: number
}

/**
 * The page operations a reply ran (navigate, open, fill), grouped for repeated non-undoable actions and paged when
 * many distinct chips accumulate. A draft the reader's own tab still holds gets an undo button.
 */
export function ChatPageOperationChips({ calls }: { calls: CodexChatToolCall[] }) {
  const page = useChatPage()
  const { t } = useI18n()
  const { showSnackbar } = useSnackbar()
  const destination = useDestinationLabel()
  const [pageIndex, setPageIndex] = useState(0)
  const operations = calls.flatMap((call) => call.status === 'completed' && call.pageOperation ? [{ id: call.id, tool: call.tool, ...call.pageOperation }] : [])
  if (!operations.length) return null
  const undo = (operation: ChatPageOperation) => {
    try { page?.undoActivity(operation.commandId) }
    catch (error) { showSnackbar({ message: error instanceof Error ? error.message : t({ ko: '되돌리지 못했어.', en: 'Could not undo.' }), tone: 'error' }) }
  }
  const items: OperationChipItem[] = []
  const groupedIndex = new Map<string, number>()
  for (const operation of operations) {
    const entry = page?.activity.find((item) => item.id === operation.commandId)
    const navigate = operation.tool === 'page_act' && operation.label.startsWith('/')
    const label = navigate ? destination(operation.label) : operation.label
    const undone = entry?.state === 'undone'
    const canUndo = operation.tier === 'draft' && Boolean(entry?.undo) && entry?.state === 'done'
    if (canUndo) {
      items.push({ key: operation.id, operation, label, navigate, undone, canUndo, count: 1 })
      continue
    }
    const groupKey = `${operation.tool}\0${operation.tier}\0${label}\0${undone ? '1' : '0'}`
    const existing = groupedIndex.get(groupKey)
    if (existing !== undefined) {
      items[existing] = { ...items[existing], count: items[existing].count + 1 }
    } else {
      groupedIndex.set(groupKey, items.length)
      items.push({ key: operation.id, operation, label, navigate, undone, canUndo, count: 1 })
    }
  }
  const pages = Math.max(1, Math.ceil(items.length / PAGE_OPERATION_PAGE_SIZE))
  const current = Math.min(pageIndex, pages - 1)
  const start = current * PAGE_OPERATION_PAGE_SIZE
  const visible = items.slice(start, start + PAGE_OPERATION_PAGE_SIZE)
  return (
    <div>
      <div className="flex flex-wrap gap-1.5">
        {visible.map((item) => {
          // A save auto-approve ran without a card shows as one: it cannot be undone from here.
          const Icon = item.operation.tier === 'draft' ? PencilLine : item.operation.tier === 'commit' ? Save : item.navigate ? ArrowUpRight : AppWindow
          return (
            <span
              key={item.key}
              className={cn('inline-flex h-6 max-w-full items-center gap-1.5 rounded-full bg-muted px-2.5 text-xs text-muted-foreground', (item.operation.tier === 'draft' || item.operation.tier === 'commit') && 'text-foreground', item.undone && 'line-through opacity-60')}
            >
              <Icon className="size-3 shrink-0" />
              <span className="min-w-0 truncate">{item.label}</span>
              {item.count > 1 ? <span className="shrink-0 tabular-nums text-muted-foreground">×{item.count}</span> : null}
              {item.canUndo ? <Button variant="ghost" size="xs" onClick={() => undo(item.operation)}>{t({ ko: '되돌리기', en: 'Revert' })}</Button> : null}
            </span>
          )
        })}
      </div>
      <CompactPager
        className="mt-1"
        page={current}
        pages={pages}
        onPageChange={setPageIndex}
        summary={t({ ko: '페이지 작업 {count}개', en: '{count} page operations' }, { count: items.length })}
      />
    </div>
  )
}
