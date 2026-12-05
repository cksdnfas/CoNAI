import assert from 'node:assert/strict'
import { test } from 'node:test'

// The ◀ before a card's select or number box stays put while its value changes: the box keeps one width.
test('widget select and number boxes keep one width while the value changes', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'matchMedia', {
    value: (media: string) => ({ matches: false, media, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false }),
  })
  const globals = { window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, IS_REACT_ACT_ENVIRONMENT: true }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })

  const { act, createElement: h } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { NodeWidgetContext, NodeNumberControl, NodeSelectControl } = await import('../src/features/module-graph/components/module-graph-node-controls')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  const root = createRoot(document.getElementById('root')!)
  t.after(async () => {
    await act(async () => root.unmount())
    client.clear()
    dom.window.close()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  })
  const render = (child: ReturnType<typeof h>) => act(async () => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, h(NodeWidgetContext.Provider, { value: true }, child))))))

  const widths: string[] = []
  for (const value of [5, 42, 100]) {
    await render(h(NodeNumberControl, { value, onChange: () => {}, min: 0, max: 100, ariaLabel: '수' }))
    widths.push(document.querySelector<HTMLInputElement>('input[aria-label="수"]')!.style.width)
  }
  assert.deepEqual(new Set(widths).size, 1, widths.join(', '))

  await render(h(NodeSelectControl, { value: 'a', options: [{ value: 'a', label: '짧음' }, { value: 'b', label: '훨씬 긴 선택지' }], onChange: () => {}, ariaLabel: '방식' }))
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="방식"]')!
  // A content-sized select shrinks to the chosen label; a plain one is as wide as its longest option.
  assert.ok(!select.className.includes('field-sizing:content'), select.className)
  assert.ok(select.className.includes('text-align-last:right'), select.className)
})
