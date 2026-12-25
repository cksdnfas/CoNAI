import type { ReactNode } from 'react'
import { FolderOpen, Headphones, History, ListMusic } from 'lucide-react'
import { useSearchParams } from 'react-router-dom'
import { AreaTabLayout } from '@/components/common/area-tab-layout'
import type { TextTabItem } from '@/components/common/text-tabs'
import { useI18n } from '@/i18n'
import type { AudioWorkSummary } from '@/lib/api-audio-workspace'

export type AudioView = 'review' | 'work' | 'history' | 'library'

/** The screen a link opens: the review board, unless it names another screen or a task (`group`). */
export function audioView(params: URLSearchParams): AudioView {
  const view = params.get('view')
  if (view === 'review' || view === 'history' || view === 'library') return view
  return view || params.get('group') ? 'work' : 'review'
}

export function AudioTabs({ children, summary }: { children: ReactNode; summary?: AudioWorkSummary }) {
  const { t } = useI18n()
  const [params, setParams] = useSearchParams()
  const items: TextTabItem<AudioView>[] = [
    { value: 'review', label: t({ ko: '검수', en: 'Review' }), icon: Headphones },
    { value: 'work', label: t({ ko: '작업', en: 'Tasks' }), icon: ListMusic },
    { value: 'history', label: t({ ko: '생성 기록', en: 'History' }), icon: History, count: summary?.active_orders || null, mark: summary?.failed_orders ? <span className="text-destructive" title={t({ ko: '실패한 생성', en: 'Failed orders' })}>! {summary.failed_orders}</span> : undefined },
    { value: 'library', label: t({ ko: '연결 폴더', en: 'Folders' }), icon: FolderOpen },
  ]
  return (
    <AreaTabLayout items={items} value={audioView(params)} ariaLabel={t({ ko: '오디오', en: 'Audio' })} onChange={(view) => {
      const next = new URLSearchParams({ view })
      const id = params.get('group')
      if (view !== 'library' && id) next.set('group', id)
      setParams(next)
    }}>
      {children}
    </AreaTabLayout>
  )
}
