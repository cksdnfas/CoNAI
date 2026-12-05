import assert from 'node:assert/strict'
import { test } from 'node:test'

test('a vibe image added in the node is encoded once and its encoding is saved; a failed encode keeps the row', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  Object.defineProperty(dom.window, 'matchMedia', { value: () => ({ matches: true, addEventListener: () => {}, removeEventListener: () => {} }) })
  const calls: Array<{ url: string; body: Record<string, unknown> }> = []
  let encodeOutcome: 'ok' | 'fail' = 'ok'
  const fakeFetch = async (input: unknown, init?: { body?: string }) => {
    const url = String(input)
    if (url.includes('/api/nai/generate/encode-vibe')) {
      calls.push({ url, body: JSON.parse(init?.body ?? '{}') })
      return encodeOutcome === 'ok'
        ? new Response(JSON.stringify({ encoded: 'ENCODED' }), { status: 200, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify({ error: 'encode failed' }), { status: 500, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ items: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node, NodeFilter: dom.window.NodeFilter,
    MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, FileReader: dom.window.FileReader, File: dom.window.File,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true, fetch: fakeFetch,
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act, createElement: h, useState } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { MemoryRouter } = await import('react-router-dom')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { SnackbarProvider } = await import('../src/components/ui/snackbar-provider')
  const { FeaturePermissionsContext, resolveFeaturePermissions } = await import('../src/features/auth/use-feature-permissions')
  const { NaiReusableAssetInput } = await import('../src/features/module-graph/components/nai-reusable-assets-input')
  const { DEFAULT_IMAGE_SAVE_SETTINGS } = await import('../src/lib/image-save-output')
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, gcTime: Infinity } } })
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  // Attachment conversion needs canvas, which jsdom lacks; the node test only needs the raw data URL.
  client.setQueryData(['image-viewer-settings'], { imageSave: { ...DEFAULT_IMAGE_SAVE_SETTINGS, applyToGenerationAttachments: false } })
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

  const saved: unknown[] = []
  const Host = () => {
    const [value, setValue] = useState<unknown>(undefined)
    return h(NaiReusableAssetInput, { kind: 'vibes', value, onChange: (next: unknown) => { saved.push(next); setValue(next) } })
  }
  await act(async () => root.render(h(QueryClientProvider, { client }, h(MemoryRouter, null, h(I18nProvider, null, h(TooltipProvider, null, h(SnackbarProvider, null,
    h(FeaturePermissionsContext.Provider, { value: resolveFeaturePermissions(['files.attach'], true) },
      h(Host))))))))) 

  const addImage = async () => {
    const add = document.querySelector('button[aria-label="Vibe 추가"], button[aria-label="Add vibe"]') ?? [...document.querySelectorAll('button')].find((button) => /vibe|바이브/i.test(button.getAttribute('aria-label') ?? ''))
    assert.ok(add, 'add button')
    await act(async () => { add.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })) })
    const input = document.querySelector('input[type="file"]') as HTMLInputElement | null
    assert.ok(input, 'file input')
    Object.defineProperty(input, 'files', { configurable: true, value: [new dom.window.File(['x'], 'a.png', { type: 'image/png' })] })
    await act(async () => { input.dispatchEvent(new dom.window.Event('change', { bubbles: true })) })
    for (let i = 0; i < 20; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  }

  encodeOutcome = 'fail'
  await addImage()
  assert.equal(calls.length, 1, 'one encode per added image')
  assert.equal(calls[0].body.model, 'nai-diffusion-4-5-curated', 'default model when the node has none')
  assert.match(document.body.textContent ?? '', /Vibe 1/, 'a failed encode keeps the row')
  assert.equal(document.querySelector('section span.tabular-nums')?.textContent, '1')
  assert.equal(saved.some((value) => value !== undefined), false, 'nothing is saved without an encoding')

  encodeOutcome = 'ok'
  await addImage()
  assert.equal(calls.length, 2)
  const last = saved[saved.length - 1] as Array<{ encoded: string }>
  assert.ok(Array.isArray(last) && last.length === 2 && last.every((entry) => entry.encoded === 'ENCODED'), 'the saved value carries the encoding (the retried row too)')
})
