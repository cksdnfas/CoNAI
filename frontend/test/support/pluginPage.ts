import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { JSDOM } from 'jsdom'

export type PageHandler = (args: Record<string, unknown>, context?: { signal: AbortSignal }) => unknown

/** Runs a plugin's page in JSDOM: its own HTML, modules and SDK, with `connect` standing in for the host at the other end of the connection. */
export async function openPluginPage(plugin: string, connect: (handlers: Record<string, PageHandler>) => unknown): Promise<JSDOM> {
  const packaged = (name: string) => fileURLToPath(new URL(`../../../plugins/${plugin}/${name}`, import.meta.url))
  const dom = new JSDOM(await readFile(packaged('index.html'), 'utf8'), { runScripts: 'outside-only', url: 'http://localhost/' })
  const { window } = dom
  // What a browser has and JSDOM lacks.
  class Observer { observe() {} unobserve() {} disconnect() {} }
  Object.assign(window, {
    TextEncoder, TextDecoder, structuredClone, ResizeObserver: Observer, IntersectionObserver: Observer,
    CSS: { escape: (text: string) => text.replace(/["\\]/g, '\\$&') },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    requestAnimationFrame: (draw: () => void) => { draw(); return 0 }, cancelAnimationFrame() {},
    connectPluginForTest: connect,
  })
  const toggle = (element: HTMLElement, newState: string) => { for (const type of ['beforetoggle', 'toggle']) element.dispatchEvent(Object.assign(new window.Event(type), { newState })) }
  Object.assign(window.HTMLElement.prototype, {
    scrollIntoView() {}, setPointerCapture() {}, releasePointerCapture() {},
    showPopover(this: HTMLElement) { toggle(this, 'open') }, hidePopover(this: HTMLElement) { toggle(this, 'closed') },
  })
  Object.assign(window.HTMLMediaElement.prototype, { load() {}, pause() {}, play: async () => {} })
  Object.assign(window.HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) { this.open = true },
    close(this: HTMLDialogElement) { this.open = false; this.dispatchEvent(new window.Event('close')) },
  })
  const { outputFiles } = await build({
    entryPoints: [packaged('main.js')], bundle: true, write: false, format: 'esm',
    plugins: [{
      name: 'sdk', setup(bundler) {
        bundler.onResolve({ filter: /^\.\/conai-plugin\.js$/ }, () => ({ path: 'sdk', namespace: 'sdk' }))
        bundler.onLoad({ filter: /.*/, namespace: 'sdk' }, async () => ({
          contents: (await readFile(fileURLToPath(new URL('../../../plugins/sdk/conai-plugin.js', import.meta.url)), 'utf8'))
            .replace('export function connectPlugin(', 'export const connectPlugin = handlers => window.connectPluginForTest(handlers)\nfunction connectHost('),
        }))
      },
    }],
  })
  await window.eval(`(async () => {${outputFiles[0].text}\n})()`)
  return dom
}
