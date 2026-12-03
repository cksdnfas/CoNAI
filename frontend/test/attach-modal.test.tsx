import assert from 'node:assert/strict'
import { test } from 'node:test'

test('the attach window shows only the tabs the account may use', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) })
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act, createElement: h } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { MemoryRouter } = await import('react-router-dom')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { FeaturePermissionsContext, resolveFeaturePermissions } = await import('../src/features/auth/use-feature-permissions')
  const { AttachModal } = await import('../src/features/attach/attach-modal')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  let root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    await new Promise((resolve) => setTimeout(resolve, 30)) // Focus goes back after the window closes.
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })

  const show = async (permissionKeys: string[], props: Partial<Parameters<typeof AttachModal>[0]> = {}) => {
    await act(async () => root.unmount())
    root = createRoot(document.getElementById('root')!)
    await act(async () => root.render(h(QueryClientProvider, { client }, h(MemoryRouter, null, h(I18nProvider, null, h(TooltipProvider, null,
      h(FeaturePermissionsContext.Provider, { value: resolveFeaturePermissions(permissionKeys, true) },
        h(AttachModal, { upload: { onPick: () => {} }, library: { maxCount: 1, onPick: () => {} }, files: { onPick: () => {} }, onClose: () => {}, ...props }))))))))
  }
  const tabs = () => [...document.querySelectorAll('[role="tab"]')].map((tab) => tab.textContent)
  const dropZone = () => document.querySelector('[aria-label="첨부할 파일 고르기"]')

  await show(['files.attach'], { initialTab: 'library' })
  assert.deepEqual(tabs(), [], 'a single tab shows no tab bar')
  assert.ok(dropZone(), 'the library tab it was asked to open is not there, so it opens on the upload')

  await show(['files.attach', 'library.browse', 'content.read'])
  assert.deepEqual(tabs(), ['첨부', '라이브러리', '보관함'])
  assert.ok(dropZone())

  await show(['files.attach', 'library.browse'])
  assert.deepEqual(tabs(), [], 'the library also needs the read right')

  const saved = { value: 'saved', label: '저장됨', content: 'saved list', leading: true }
  await show(['library.browse', 'content.read'], { extraTabs: [saved] })
  assert.deepEqual(tabs(), ['저장됨', '라이브러리', '보관함'])
  assert.equal(dropZone(), null)

  await show([])
  assert.match(document.body.textContent ?? '', /첨부할 권한이 없어/)
})
