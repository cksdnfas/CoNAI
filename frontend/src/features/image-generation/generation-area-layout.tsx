import { Outlet, useLocation, useNavigate } from 'react-router-dom'
import { AreaTabLayout } from '@/components/common/area-tab-layout'
import { useAuthStatusQuery } from '@/features/auth/use-auth-status-query'
import { useI18n } from '@/i18n'
import { GENERATION_AREA_MIN_SCREENS, listGenerationAreaLinks, resolveGenerationScreen, type GenerationScreen } from './generation-area'

/**
 * The generation area's row (생성 · 워크플로 · 예약 작업 · 캐릭터 · 프롬프트 · 와일드카드) above whichever screen is open.
 * Each screen keeps its own route and permission check; the row lists the ones this account may open and hides itself
 * when fewer than two are left. /generation is the page that scrolls its own toolbar away, so the row scrolls with it;
 * on the other pages it sticks under the header like the chat's row.
 */
export function GenerationAreaLayout() {
  const { t } = useI18n()
  const navigate = useNavigate()
  const { pathname, search } = useLocation()
  const permissionKeys = useAuthStatusQuery().data?.permissionKeys
  const links = listGenerationAreaLinks(permissionKeys)
  const active = resolveGenerationScreen(pathname, new URLSearchParams(search))
  if (links.length < GENERATION_AREA_MIN_SCREENS || active === null) return <Outlet />

  return (
    <AreaTabLayout<GenerationScreen>
      value={active}
      onChange={(screen) => navigate(links.find((link) => link.screen === screen)?.to ?? '/generation')}
      items={links.map((link) => ({ value: link.screen, label: t(link.label), icon: link.icon }))}
      ariaLabel={t({ ko: '생성 화면', en: 'Generation screens' })}
      mode={pathname === '/generation' ? 'flow' : 'sticky'}
    >
      <Outlet />
    </AreaTabLayout>
  )
}
