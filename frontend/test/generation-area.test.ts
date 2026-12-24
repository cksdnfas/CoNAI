import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BUILT_IN_PAGES, HEADER_PAGE_PATHS, isNavLinkCurrent, unpinnedAreaPagePaths } from '../src/components/layout/app-navigation'
import { GENERATION_AREA_LINKS, listGenerationAreaLinks, resolveGenerationScreen } from '../src/features/image-generation/generation-area'

const screenOf = (address: string) => {
  const [pathname, search = ''] = address.split('?')
  return resolveGenerationScreen(pathname, new URLSearchParams(search))
}

test('every engine and the module graph are 생성; only reservations are a screen of their own', () => {
  assert.equal(screenOf('/generation'), 'generate')
  for (const tab of ['nai', 'codex', 'api', 'comfyui', 'workflows', 'workflow', 'bogus', 'chat']) assert.equal(screenOf(`/generation?tab=${tab}`), 'generate')
  assert.equal(screenOf('/generation?tab=comfyui&workflow=7'), 'generate')
  assert.equal(screenOf('/generation?tab=workflows&graph=3&edit=1'), 'generate')
  assert.equal(screenOf('/generation?tab=reservations'), 'reservations')
})

test('the other area pages are their own screens; anything else is outside the area', () => {
  assert.equal(screenOf('/characters'), 'characters')
  for (const query of ['view=appearance', 'view=catalog', 'view=bogus', 'folder=3&q=ann', 'setting=12']) assert.equal(screenOf(`/characters?${query}`), 'characters')
  for (const query of ['view=styles', 'view=refmods', 'view=styles&style=3', 'view=refmods&entry=7']) assert.equal(screenOf(`/characters?${query}`), 'styles')
  assert.equal(screenOf('/prompts'), 'prompts')
  assert.equal(screenOf('/wildcards'), 'wildcards')
  assert.equal(screenOf('/chat'), null)
  assert.equal(screenOf('/generationx'), null)
  assert.equal(screenOf('/'), null)
})

test('the row lists only what the account may open, in order', () => {
  const screens = (keys: string[]) => listGenerationAreaLinks(keys).map((link) => link.screen)
  assert.deepEqual(screens(['page.generation.view', 'page.characters.view', 'page.prompts.view', 'page.wildcards.view']), ['generate', 'reservations', 'characters', 'styles', 'prompts', 'wildcards'])
  assert.deepEqual(screens(['page.generation.view']), ['generate', 'reservations'])
  assert.deepEqual(screens(['page.prompts.view', 'page.wildcards.view']), ['prompts', 'wildcards'])
  assert.deepEqual(screens(['page.characters.view']), ['characters', 'styles'])
  assert.deepEqual(screens([]), [])
  assert.deepEqual(GENERATION_AREA_LINKS.map((link) => link.to), ['/generation', '/generation?tab=reservations', '/characters', '/characters?view=styles', '/prompts', '/wildcards'])
  for (const link of GENERATION_AREA_LINKS) assert.equal(screenOf(link.to), link.screen, link.to)
})

test('characters, prompts and wildcards left the library menu but stay pinnable; generation stays in 만들기', () => {
  const groupOf = (path: string) => BUILT_IN_PAGES.find((page) => page.path === path)?.group
  assert.equal(groupOf('/generation'), 'create')
  for (const path of ['/characters', '/prompts', '/wildcards']) assert.equal(groupOf(path), 'area')
  assert.equal(groupOf('/groups'), 'library')
  assert.equal(HEADER_PAGE_PATHS.characters, '/characters')
  assert.equal(HEADER_PAGE_PATHS.prompts, '/prompts')
  assert.equal(Object.values(HEADER_PAGE_PATHS).includes('/wildcards'), false)
})

test('the 생성 link also lights on area pages that are not pinned', () => {
  const link = (pinned: string[]) => ({ to: '/generation', alsoActiveOn: unpinnedAreaPagePaths(new Set(pinned)) })
  assert.deepEqual(link([]).alsoActiveOn, ['/characters', '/prompts', '/wildcards'])
  assert.deepEqual(link(['characters', 'prompts']).alsoActiveOn, ['/wildcards'])
  assert.equal(isNavLinkCurrent(link([]), '/prompts'), true)
  assert.equal(isNavLinkCurrent(link(['prompts']), '/prompts'), false)
  assert.equal(isNavLinkCurrent(link(['characters', 'prompts']), '/wildcards'), true)
  assert.equal(isNavLinkCurrent(link([]), '/generation'), true)
  assert.equal(isNavLinkCurrent(link([]), '/groups'), false)
})
