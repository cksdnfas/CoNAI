import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { piCompactionSettings, piContextWindow, piIdleResume } from '../src/services/codex-chat/piChatCompletion'
import { staleToolResultEdits } from '../src/services/codex-chat/piToolResultEdits'

test('piCompactionSettings folds at the set percent of the window, 128k when unknown', () => {
  assert.deepEqual(piCompactionSettings(200_000, null, 0, 80), { enabled: true, reserveTokens: 40_000, keepRecentTokens: 20_000 })
  assert.deepEqual(piCompactionSettings(1_000_000, null, 0, 80), { enabled: true, reserveTokens: 200_000, keepRecentTokens: 20_000 })
  // Unknown window: registered as 1M, folded at 80% of 128k.
  assert.equal(piContextWindow(0), 1_000_000)
  assert.deepEqual(piCompactionSettings(0, null, 0, 80), { enabled: true, reserveTokens: 1_000_000 - 102_400, keepRecentTokens: 20_000 })
  assert.deepEqual(piCompactionSettings(0), piCompactionSettings(0, null, 0, 80), 'the default percent is 80')
  assert.deepEqual(piCompactionSettings(32_768, null, 0, 20), { enabled: true, reserveTokens: 32_768 - 6553, keepRecentTokens: 1638 })
  // A configured output larger than the room above the threshold wins, and the request margin comes on top.
  assert.deepEqual(piCompactionSettings(4096, 3000, 0, 80), { enabled: true, reserveTokens: 3000, keepRecentTokens: 274 })
  assert.deepEqual(piCompactionSettings(200_000, 50_000, 4096, 80), { enabled: true, reserveTokens: 54_096, keepRecentTokens: 20_000 })
  // An output limit as large as the window reserves nothing; the percent is clamped to 20-90.
  assert.deepEqual(piCompactionSettings(4096, 4096, 0, 80), piCompactionSettings(4096, null, 0, 80))
  assert.deepEqual(piCompactionSettings(100_000, null, 0, 99), piCompactionSettings(100_000, null, 0, 90))
  assert.deepEqual(piCompactionSettings(100_000, null, 0, 5), piCompactionSettings(100_000, null, 0, 20))
})

test('piIdleResume: only after the pause, folding only a long memory not already folded', () => {
  const dir = fs.mkdtempSync(path.join(scratchDir, 'pi-idle-'))
  fs.mkdirSync(path.join(dir, 'sessions'))
  const last = Date.parse('2026-12-05T10:00:00.000Z')
  const at = (minutes: number) => new Date(last + minutes * 60_000).toISOString()
  const session = (id: string, tail: object[]) => {
    const lines = [
      { type: 'session', id, timestamp: at(-30) },
      { type: 'message', id: 'u1', timestamp: at(-20), message: { role: 'user', content: 'hi' } },
      { type: 'message', id: 'a1', timestamp: at(-19), message: { role: 'assistant', content: [], usage: { input: 90_000, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 90_010 } } },
      ...tail,
    ]
    fs.writeFileSync(path.join(dir, 'sessions', `${id}.jsonl`), `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`)
    return id
  }
  const answer = (usage: object) => ({ type: 'message', id: 'a2', timestamp: at(0), message: { role: 'assistant', content: [], usage } })
  const fold = { type: 'compaction', id: 'c1', timestamp: at(-10), summary: 's', firstKeptEntryId: 'u1', tokensBefore: 90_000 }
  const short = session('short', [fold, answer({ input: 30_000, output: 1000, cacheRead: 8000, cacheWrite: 0, totalTokens: 39_000 })])
  const long = session('long', [fold, answer({ input: 1000, output: 1000, cacheRead: 39_000, cacheWrite: 0 })])
  const folded = session('folded', [{ ...fold, timestamp: at(0) }])
  const unmetered = session('unmetered', [fold, answer({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 })])
  const now = (minutes: number) => last + minutes * 60_000

  assert.equal(piIdleResume(dir, long, 50, now(49)), null, 'not idle yet')
  assert.deepEqual(piIdleResume(dir, short, 50, now(51)), { compact: false }, '39k since the fold is not worth folding')
  assert.deepEqual(piIdleResume(dir, long, 50, now(51)), { compact: true }, '41k (no totalTokens: the parts add up)')
  assert.deepEqual(piIdleResume(dir, folded, 50, now(51)), { compact: false }, 'the session ends folded')
  assert.deepEqual(piIdleResume(dir, unmetered, 50, now(51)), { compact: false }, 'no usage reported')
  assert.equal(piIdleResume(dir, long, 0, now(500)), null, '0 turns it off')
  assert.equal(piIdleResume(dir, 'missing', 50, now(51)), null, 'an unreadable session is not idle')
  fs.writeFileSync(path.join(dir, 'sessions', 'broken.jsonl'), '{"type":"session"\n')
  assert.equal(piIdleResume(dir, 'broken', 50, now(51)), null)
})

test('staleToolResultEdits cuts long older results together, only past a batch size', () => {
  type Entry = { sourceEntry: { id: string; type: string }; messages: unknown[] }
  const user = (id: string): Entry => ({ sourceEntry: { id, type: 'message' }, messages: [{ role: 'user', content: 'go' }] })
  const tool = (id: string, toolName: string, content: unknown[]): Entry => ({ sourceEntry: { id, type: 'message' }, messages: [{ role: 'toolResult', toolName, content }] })
  const text = (chars: number) => ({ type: 'text', text: 'x'.repeat(chars) })
  const image = { type: 'image', data: 'AAAA', mimeType: 'image/png' }

  // The latest two user messages (u3, u4) protect what follows u3.
  const batch = [user('u1'), tool('t1', 'search_images', [text(13_000)]), user('u2'), tool('t2', 'run_tool', [text(12_000)]), user('u3'), tool('t3', 'search_images', [text(30_000)]), user('u4')]
  const edits = staleToolResultEdits(batch, false)
  assert.deepEqual(edits.map((edit) => edit.targetId), ['t1', 't2'])
  const [cut] = edits[0].content as Array<{ type: string; text: string }>
  assert.equal(edits[0].content.length, 1)
  assert.ok(cut.text.startsWith('x'.repeat(300) + '\n...(omitted 12700 of 13000 chars from earlier search_images result'))

  // Under 24k nothing moves, unless the chat comes back from a pause with at least 4k.
  const small = [user('u1'), tool('t1', 'search_images', [text(5000)]), user('u2'), user('u3')]
  assert.deepEqual(staleToolResultEdits(small, false), [])
  assert.deepEqual(staleToolResultEdits(small, true).map((edit) => edit.targetId), ['t1'])
  const tiny = [user('u1'), tool('t1', 'search_images', [text(1500)]), tool('t2', 'search_images', [text(1600)]), user('u2'), user('u3')]
  assert.deepEqual(staleToolResultEdits(tiny, true), [], 'results of 1500 chars or less are not counted; 1600 is under 4k')

  // Screens are supersededPageViewEdits' to handle; images stay in place.
  const mixed = [user('u1'), tool('p1', 'get_current_page', [text(30_000)]), tool('t1', 'view_image', [text(3000), image, text(2000)]), user('u2'), user('u3')]
  const [only, ...rest] = staleToolResultEdits(mixed, true)
  assert.equal(rest.length, 0)
  assert.equal(only.targetId, 't1')
  assert.deepEqual((only.content as Array<{ type: string }>).map((part) => part.type), ['text', 'image'])
  assert.deepEqual((only.content as unknown[])[1], image)
  assert.deepEqual(staleToolResultEdits([user('u1'), tool('t1', 'search_images', [text(30_000)])], true), [], 'fewer than two user messages: nothing is old enough')
})
