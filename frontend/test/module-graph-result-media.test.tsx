import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { GraphExecutionOutput } from '../src/lib/api-module-graph'

const hash = 'a'.repeat(64)
const outputs: GraphExecutionOutput[] = [
  { node_id: 'seen', source_node_id: 'clip', source_port_key: 'video', type: 'video', composite_hash: hash, mime_type: 'video/mp4' },
  { node_id: 'heard', source_node_id: 'sound', source_port_key: 'audio', type: 'audio', audio_candidate_id: 'tone-id', mime_type: 'audio/flac', audio: { name: 'tone.flac', file_hash: 'f'.repeat(64), duration: 12, group_id: 'g' } },
]

test('a video result plays and a sound result gets the history audio row, on the node card and in the run log', async (t) => {
  const { JSDOM } = await import('jsdom')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
  const observer = class { observe() {} unobserve() {} disconnect() {} }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, HTMLElement: dom.window.HTMLElement, Element: dom.window.Element,
    Node: dom.window.Node, MutationObserver: dom.window.MutationObserver, Event: dom.window.Event, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    ResizeObserver: observer, IntersectionObserver: observer, IS_REACT_ACT_ENVIRONMENT: true,
    fetch: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
  }
  const previous = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { act, createElement: h } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query')
  const { I18nProvider } = await import('../src/i18n')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { NodeResultPreview, RunOutputList } = await import('../src/features/module-graph/components/module-graph-node-card-layouts/node-result-preview')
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
  const render = (child: ReturnType<typeof h>) => act(async () => root.render(h(QueryClientProvider, { client }, h(I18nProvider, null, h(TooltipProvider, null, child)))))
  const playButtons = () => [...document.querySelectorAll('button')].filter((button) => button.getAttribute('aria-label') === '재생')

  await render(h(RunOutputList, { executionId: 9, outputs, labels: { seen: '최종 결과', heard: '최종 결과 2' } }))
  const logVideo = document.querySelector('video')
  assert.ok(logVideo, 'the log shows the video as a video')
  assert.ok(logVideo.hasAttribute('controls'), 'with controls')
  assert.match(logVideo.getAttribute('src') ?? '', new RegExp(`/api/graph-workflows/executions/9/media/${hash}/file$`), 'from the file, through the run')
  assert.match(logVideo.getAttribute('poster') ?? '', new RegExp(`/api/graph-workflows/executions/9/media/${hash}$`))
  assert.equal(document.querySelector('img'), null)
  assert.equal(playButtons().length, 1, 'the sound row has its play button')
  assert.ok(document.body.textContent?.includes('tone.flac'), 'and names the sound as the history row does')
  assert.ok(document.querySelector('[role="slider"]'), 'with a seekable waveform')

  await render(h(NodeResultPreview, { outputs, title: '최종 결과' }))
  const cardVideo = document.querySelector('video')
  assert.equal(cardVideo?.hasAttribute('controls'), false, 'the card shows the first frame under its own play bar')
  assert.match(cardVideo?.getAttribute('src') ?? '', new RegExp(`/api/images/${hash}/file$`))
  assert.match(cardVideo?.getAttribute('poster') ?? '', new RegExp(`/api/images/${hash}/thumbnail$`))
  assert.equal(playButtons().length, 2, 'one play button for the video, one for the sound')
  assert.ok(document.querySelector('[role="slider"]'), 'the sound shows its waveform')
})
