import assert from 'node:assert/strict'
import { test } from 'node:test'
import { JSDOM } from 'jsdom'
import React, { act, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { ApiRequestError } from '../src/lib/api-request'
import { useSettingsDraftSlot } from '../src/features/settings/use-settings-draft-slot'
import { useSettingsRevision } from '../src/features/settings/use-settings-revision'

test('a dirty settings draft retains its starting revision through cache refreshes', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  let revision!: (savedRevision?: string) => string
  function Editor({ value, dirty }: { value: string; dirty: boolean }) {
    const currentRevision = useSettingsRevision(value, dirty)
    useEffect(() => { revision = currentRevision }, [currentRevision])
    return null
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  try {
    await act(() => root.render(<Editor value="initial" dirty={false} />))
    await act(() => root.render(<Editor value="initial" dirty />))
    await act(() => root.render(<Editor value="remote" dirty />))
    assert.equal(revision(), 'initial')
    assert.equal(revision('own-save'), 'own-save')
    await act(() => root.render(<Editor value="remote" dirty={false} />))
    assert.equal(revision(), 'remote')
  } finally {
    await act(() => root.unmount())
    Object.assign(globalThis, { window: previousWindow, document: previousDocument, IS_REACT_ACT_ENVIRONMENT: false })
    dom.window.close()
  }
})

test('a settings slot preserves a conflicting draft and adopts the new revision only after discard', async () => {
  const dom = new JSDOM('<div id="root"></div>')
  const previousWindow = globalThis.window
  const previousDocument = globalThis.document
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false, gcTime: Infinity } } })
  let saved = { value: 'initial' }
  let revision = 'v1'
  const writes: Array<{ value: string; revision: string }> = []
  const conflict = new ApiRequestError('changed', 409, 'revision_conflict', { value: 'remote' })
  let slot!: ReturnType<typeof useSettingsDraftSlot<{ value: string }>>
  function Editor() {
    const currentSlot = useSettingsDraftSlot({
      id: 'metadata', label: 'Metadata', tab: 'library', saved, revision,
      update: async (draft, expected) => {
        writes.push({ value: draft.value, revision: expected })
        if (expected !== 'v2') throw conflict
        return { draft, sync: () => { saved = draft; revision = 'v3' } }
      },
    })
    useEffect(() => { slot = currentSlot }, [currentSlot])
    return null
  }
  const root = createRoot(dom.window.document.getElementById('root')!)
  const render = () => root.render(<QueryClientProvider client={client}><Editor /></QueryClientProvider>)
  try {
    await act(render)
    await act(() => slot.setDraft({ value: 'my edit' }))
    saved = { value: 'remote' }
    revision = 'v2'
    await act(render)
    await act(async () => { await assert.rejects(slot.section.save(), (error) => error === conflict) })
    assert.deepEqual(writes, [{ value: 'my edit', revision: 'v1' }])
    assert.deepEqual(slot.draft, { value: 'my edit' })
    assert.equal(slot.section.isDirty, true)
    await act(() => slot.section.discard())
    assert.deepEqual(slot.draft, { value: 'remote' })
    assert.equal(slot.section.isDirty, false)
    await act(() => slot.setDraft({ value: 'new edit' }))
    await act(async () => { await slot.section.save() })
    await act(render)
    assert.deepEqual(writes[1], { value: 'new edit', revision: 'v2' })
    assert.equal(slot.section.isDirty, false)
  } finally {
    await act(() => root.unmount())
    client.clear()
    Object.assign(globalThis, { window: previousWindow, document: previousDocument, IS_REACT_ACT_ENVIRONMENT: false })
    dom.window.close()
  }
})

test('guarded hash navigation restores the right history entry for open and closed dialogs', { timeout: 10_000 }, async (t) => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/access', pretendToBeVisual: true })
  const { window } = dom
  t.after(() => window.close())
  const { document, location, history } = window
  const globals = {
    window, document, HTMLElement: window.HTMLElement, HTMLInputElement: window.HTMLInputElement, Element: window.Element,
    Node: window.Node, NodeFilter: window.NodeFilter, MutationObserver: window.MutationObserver, CustomEvent: window.CustomEvent,
    getComputedStyle: window.getComputedStyle.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  const { createHashRouter, RouterProvider, Outlet } = await import('react-router-dom')
  const { I18nProvider } = await import('../src/i18n')
  const { ConfirmProvider } = await import('../src/components/ui/confirm-dialog')
  const { Modal } = await import('../src/components/ui/modal')
  const { TooltipProvider } = await import('../src/components/ui/tooltip')
  const { UnsavedSettingsGuardProvider, useEditorPageGuard } = await import('../src/features/settings/use-unsaved-settings-guard')
  const { trackHashHistory, useOverlayHistory } = await import('../src/components/ui/use-overlay-back-close')
  function Shell() {
    useOverlayHistory()
    return <UnsavedSettingsGuardProvider><Outlet /></UnsavedSettingsGuardProvider>
  }
  function Editor() {
    const [name, setName] = React.useState<string | null>(null)
    if (name === null) return <button id="edit" onClick={() => setName('')}>루틴 추가</button>
    return <Modal open title="루틴 추가" size="lg" dirty={!!name} onClose={() => setName(null)}>
      <input id="draft" value={name} onInput={event => setName(event.currentTarget.value)} />
    </Modal>
  }
  function Post() {
    const [title, setTitle] = React.useState('')
    const [open, setOpen] = React.useState(false)
    useEditorPageGuard(!!title, '글을 저장하지 않았습니다.', true)
    return <>
      <input id="draft" value={title} onInput={event => setTitle(event.currentTarget.value)} />
      <button id="edit" onClick={() => setOpen(true)}>게시물 넣기</button>
      {open && <Modal open title="게시물 넣기" size="lg" onClose={() => setOpen(false)} />}
    </>
  }
  const router = createHashRouter([{ path: '/', element: <Shell />, children: [
    { path: 'posts', element: <Post /> },
    { path: 'chat/routines', element: <Editor /> }, { path: 'access', element: <p>Access</p> },
  ] }])
  const unsubscribe = trackHashHistory(router)
  const client = new QueryClient()
  client.setQueryData(['runtime-language-settings'], { general: { language: 'ko' } })
  const root = createRoot(document.getElementById('root')!)
  const nextPop = () => new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), { once: true }))
  const move = (navigate: () => void, blocked = false) => act(async () => {
    const origin = router.state.location.pathname
    const pop = nextPop()
    navigate()
    await pop
    if (blocked) {
      if (history.state?.__conaiOverlayBackClose) await nextPop() // Forward crosses the closed dialog first.
      assert.equal(router.state.location.pathname, origin)
      await nextPop() // React Router returns to the draft before the user answers.
    }
  })
  const typeDraft = async (text: string) => {
    const draft = document.querySelector<HTMLInputElement>('#draft')!
    draft.value = text
    await act(async () => { draft.dispatchEvent(new window.Event('input', { bubbles: true })) })
    return draft
  }
  const backPastDialog = async () => {
    await move(() => history.back())
    if (history.state?.__conaiOverlayBackClose) await act(nextPop)
  }
  const dialogs = () => document.querySelectorAll('[data-slot="confirm-dialog"]')
  const answer = (label: string) => {
    assert.equal(dialogs().length, 1)
    const button = [...dialogs()[0].querySelectorAll('button')].find(node => node.textContent === label)
    assert.ok(button)
    button.click()
  }
  try {
    await act(async () => root.render(<QueryClientProvider client={client}><I18nProvider><TooltipProvider><ConfirmProvider>
      <RouterProvider router={router} />
    </ConfirmProvider></TooltipProvider></I18nProvider></QueryClientProvider>))
    await act(() => router.navigate('/chat/routines'))
    const destination = '#/access?from=routines'
    const changeHash = () => { location.hash = destination }
    await move(changeHash)
    assert.equal(router.state.location.pathname, '/access')
    assert.equal(dialogs().length, 0)
    await move(() => history.back())
    const edit = () => act(async () => document.getElementById('edit')!.click())
    await edit()
    await move(() => history.back())
    assert.equal(location.hash, '#/chat/routines', 'Back only closed the overlay')
    await edit()
    const draft = await typeDraft('typed title')
    await move(changeHash, true)
    await act(async () => answer('머무르기'))
    assert.equal(dialogs().length, 0)
    assert.equal(location.hash, '#/chat/routines')
    assert.equal(document.getElementById('draft'), draft)

    // The dialog and its page share idx 1. React Router's rollback from /access lands on the page.
    const opening = history.state.__conaiOverlayBackClose
    assert.ok(opening)
    await move(() => history.go(-2), true)
    await move(() => answer('머무르기'))
    assert.equal(history.state.__conaiOverlayBackClose, opening)
    await move(() => history.back())
    await act(async () => answer('계속 편집'))
    assert.equal(document.querySelector<HTMLInputElement>('#draft')?.value, 'typed title')
    await move(() => history.go(-2), true)
    await move(() => answer('나가기'))
    assert.equal(location.hash, '#/access')
    await move(() => history.forward())
    await edit()
    await typeDraft('another routine')
    await move(changeHash, true)
    await move(() => answer('나가기'))
    assert.equal(dialogs().length, 0)
    assert.equal(location.hash, destination)
    assert.equal(router.state.location.pathname + router.state.location.search, destination.slice(1))
    await backPastDialog()
    assert.equal(location.hash, '#/chat/routines')
    assert.ok(document.getElementById('edit'))
    await move(() => history.forward())
    if (location.hash !== destination) await act(nextPop)
    assert.equal(location.hash, destination)

    // Forward passes a discarded picker. Stay must return past it without automatically retrying Forward.
    await act(() => router.navigate('/posts?edit=new'))
    await typeDraft('first post')
    await edit()
    await move(changeHash, true)
    await move(() => answer('나가기'))
    await backPastDialog()
    await typeDraft('second post')
    let pops = 0
    window.addEventListener('popstate', () => { pops++ })
    await move(() => history.forward(), true)
    await move(() => answer('머무르기'))
    assert.equal(pops, 4)
    assert.equal(dialogs().length, 0)
    assert.equal(location.hash, '#/posts?edit=new')
    assert.equal(history.state.__conaiOverlayBackClose, undefined)
    assert.equal(document.querySelector<HTMLInputElement>('#draft')?.value, 'second post')
    await move(() => history.forward(), true)
    await move(() => answer('나가기'))
    assert.equal(pops, 8)
    assert.equal(location.hash, destination)
    assert.equal(dialogs().length, 0)
    await backPastDialog()
    assert.equal(location.hash, '#/posts?edit=new')
  } finally {
    await act(async () => root.unmount())
    unsubscribe()
    router.dispose()
    client.clear()
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor)
      else Reflect.deleteProperty(globalThis, key)
    }
  }
})
