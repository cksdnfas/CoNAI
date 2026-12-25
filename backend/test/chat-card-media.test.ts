import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'
import { findMediaLinks, findMediaUrls, rewriteMediaLinks, sniffMediaExtension } from '../src/services/codex-chat/chatMediaLinks'

const HASH = 'a'.repeat(48)

test('card media: active references and stored alternatives survive migration, edits and copies', async t => {
  process.env.RUNTIME_DATABASE_DIR = path.join(scratchDir, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(scratchDir, 'save')
  const settings = await import('../src/database/userSettingsDb')
  settings.initializeUserSettingsDb()
  t.after(async () => {
    settings.closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>(resolve => logger.close(resolve))
  })
  const { CodexChatStore: store } = await import('../src/services/codex-chat/codexChatStore')
  const { chatMediaUsage, rewriteStoredMessages } = await import('../src/services/codex-chat/chatCardAssets')
  const { branchChatThread } = await import('../src/services/codex-chat/chatBranch')
  const { collectUserDbMediaReferences } = await import('../src/services/maintenance/userMediaReferences')
  const other = 'b'.repeat(32)
  const first = `![](media:${HASH}.png)`
  const second = `![](media:${other}.webp)`
  const usage = (...hashes: string[]) => chatMediaUsage(hashes).messages
  const reply = { role: 'assistant' as const, tool_calls: [], status: 'completed' as const, error: null }

  await t.test('version 2 backfills only active content and keeps the original variant order across boots', () => {
    const db = settings.getUserSettingsDb()
    const thread = store.createThread(1, 'legacy')
    const variants = [first, second].map(content => ({ content, tool_calls: [], status: 'completed', error: null, created_at: '' }))
    const id = Number(db.prepare(`INSERT INTO codex_chat_messages (thread_id, role, content, alternatives, active_alternative)
      VALUES (?, 'assistant', ?, ?, 1)`).run(thread, second, JSON.stringify(variants)).lastInsertRowid)
    db.exec('DELETE FROM chat_message_media_refs; DELETE FROM user_db_migrations WHERE version = 2')
    settings.closeUserSettingsDb()
    settings.initializeUserSettingsDb()
    assert.equal(settings.getUserSettingsDb().prepare('SELECT alternatives FROM codex_chat_messages WHERE id = ?').pluck().get(id), null)
    assert.deepEqual(store.findMessage(thread, id)!.alternatives, variants)
    assert.equal(usage(HASH), 0)
    assert.equal(usage(other), 1)
    settings.closeUserSettingsDb()
    settings.initializeUserSettingsDb()
    store.selectAlternative(thread, id, 0)
    assert.equal(usage(HASH), 1)
    assert.equal(usage(other), 0)
    store.deleteMessages(thread, [id])
  })

  const db = settings.getUserSettingsDb()
  await t.test('count distinct active messages, preserve hidden media and delete both child tables without foreign keys', async () => {
    const thread = store.createThread(1, 'variants')
    const user = store.addMessage({ ...reply, thread_id: thread, role: 'user', content: first })
    assert.equal(usage(HASH), 1)
    store.setUserMessageTranslation(thread, user, second, null)
    assert.equal(usage(HASH), 0)
    assert.equal(usage(other), 1)
    store.editUserMessage(thread, user, 'question')
    assert.equal(usage(other), 0)
    const id = store.addMessage({ ...reply, thread_id: thread, content: first + first + second })
    const current = () => store.findMessage(thread, id)!
    assert.equal(usage(HASH, other, HASH), 1)
    assert.equal(usage(...Array.from({ length: 499 }, (_, i) => i.toString(16).padStart(32, '0')), HASH), 1)
    store.editAssistantMessage(thread, id, first)
    assert.equal(usage(other), 0)
    store.addAlternative(thread, id, { content: second, tool_calls: [], status: 'completed', error: null, created_at: '' })
    store.setContextMeta(id, { version: 2, windowFromMessageId: user })
    store.setMessageRouting(thread, id, { recipients: ['user'], replyTo: null, replyId: 'second' })
    assert.equal(usage(HASH), 0)
    assert.equal(usage(other), 1)
    const refs = await collectUserDbMediaReferences(db)
    assert.ok(refs.scannedTables.includes('chat_message_alternatives'))
    assert.ok(refs.hashes.has(HASH))
    store.addAlternative(thread, id, { content: 'third', tool_calls: [], status: 'completed', error: null, created_at: '' })
    assert.equal(usage(other), 0)
    const url = 'https://x.example/third.png'
    const legacy = `chat-asset:${'1'.repeat(64)}.png`
    store.editAssistantMessage(thread, id, `![](${legacy})`)
    assert.equal(rewriteStoredMessages(new Map([[legacy, url]]), text => text.replace(legacy, url)), 1)
    assert.equal(current().content, `![](${url})`)
    store.selectAlternative(thread, id, 0)
    assert.equal(usage(HASH), 1)
    assert.equal(rewriteStoredMessages(new Map([[url, `media:${other}.webp`]])), 1)
    assert.equal(usage(other), 0)
    assert.equal(store.appendReplyToolCalls(thread, id, 'second', [{
      id: 'call', tool: 'test', status: 'completed', arguments: null, summary: null, historyIds: [], compositeHashes: [],
    }]), true)
    assert.equal(current().tool_calls.length, 0)
    store.selectAlternative(thread, id, 1)
    assert.equal(current().tool_calls[0].id, 'call')
    assert.equal(store.appendToReply(thread, id, second, ' edited'), true)
    assert.deepEqual(current().alternatives.map(a => a.content), [first, second + ' edited', second])
    assert.equal(db.prepare('SELECT alternatives FROM codex_chat_messages WHERE id = ?').pluck().get(id), null)
    assert.deepEqual(store.listSummaryPage({ threadId: thread }, 0, 1).at(-1)!.alternatives, [])
    const branch = branchChatThread(store.findThreadById(thread)!, id)!
    const [question, copy] = store.listMessages(branch)
    assert.equal(usage(other), 2)
    assert.equal(JSON.parse(copy.alternatives[1].context_meta!).windowFromMessageId, question.id)
    store.selectAlternative(branch, copy.id, 0)
    assert.equal(usage(HASH), 1)
    assert.equal(usage(other), 1)
    db.pragma('foreign_keys = OFF')
    try {
      assert.equal(store.deleteMessages(thread, [id, copy.id]), 1)
      assert.equal(usage(other), 0)
      assert.equal(usage(HASH), 1)
      store.deleteMessages(branch, [copy.id])
      assert.equal(usage(HASH), 0)
      for (const table of ['chat_message_media_refs', 'chat_message_alternatives']) {
        assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0)
      }
    } finally { db.pragma('foreign_keys = ON') }
  })

  await t.test('greetings and imported messages use the same alternatives and active media index', async () => {
    const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
    const { addChatOpening } = await import('../src/services/codex-chat/chatGreeting')
    const { importChatThread } = await import('../src/services/codex-chat/chatImport')
    const profile = ChatProfileStore.create({ name: 'media', engine: 'codex', greeting: first, alternateGreetings: [second] })
    const thread = store.createThread(1, 'opening', 'codex', profile.id)
    addChatOpening(thread, profile, { name: 'user', persona: '' }, 1)
    const messages = store.listMessages(thread)
    assert.deepEqual(messages[0].alternatives.map(a => a.content), [first, second])
    const raw = Buffer.from(JSON.stringify({ format: 'conai-chat', version: 1, thread: store.findThreadById(thread), messages }))
    const { threadId } = importChatThread({ accountId: 1, accountType: 'guest' }, raw, {
      direct: profileId => ({ id: store.createThread(1, 'import', 'codex', profileId) }),
      group: () => assert.fail('expected a direct chat'),
    })
    assert.deepEqual(chatMediaUsage([other]), { profiles: [profile.name], messages: 2 })
    const imported = store.listMessages(threadId)[0]
    assert.equal(imported.active_alternative, 1)
    store.selectAlternative(threadId, imported.id, 0)
    assert.equal(usage(other), 1)
    assert.equal(usage(HASH), 1)
    assert.equal(rewriteStoredMessages(new Map([[first, second]]), text => text.replace(first, second)), 2)
    assert.equal(usage(HASH), 0)
    assert.equal(usage(other), 2)
  })
})

test('card media: web images and videos are found in order of appearance, once each', () => {
  const urls = findMediaUrls([
    'intro <video autoplay loop><source src="https://cdn.example/clip.mp4" type="video/mp4"></video> then ![smile](https://x.example/a.png)',
    '<img src="https://x.example/b.webp" alt="b"> and again ![](https://x.example/a.png "title")',
  ])
  assert.deepEqual(urls, ['https://cdn.example/clip.mp4', 'https://x.example/a.png', 'https://x.example/b.webp'])
})

test('card media: saved links become markdown images of their library copies; a <video> element is replaced whole', () => {
  const saved = new Map([
    ['https://x.example/a.png', `media:${HASH}.png`],
    ['https://cdn.example/clip.mp4', `media:${HASH}.mp4`],
    ['https://x.example/b.webp', `media:${HASH}.webp`],
  ])
  const text = [
    '![long [alt] text](https://x.example/a.png)',
    '<video src="https://cdn.example/clip.mp4" title="dance" muted></video>',
    '<img alt="b [x]" src="https://x.example/b.webp">',
    '![kept](https://x.example/missing.png)',
  ].join('\n')
  assert.equal(rewriteMediaLinks(text, saved), [
    `![long [alt] text](media:${HASH}.png)`,
    `![dance](media:${HASH}.mp4)`,
    `![b  x](media:${HASH}.webp)`,
    '![kept](https://x.example/missing.png)',
  ].join('\n'))
})

test('card media: library links are listed by id with their extension', () => {
  const other = 'b'.repeat(32)
  assert.deepEqual(findMediaLinks([`![](media:${HASH}.gif) ![](media:${other}.mp4) ![](media:${HASH}.gif)`]), [
    { compositeHash: HASH, extension: 'gif' },
    { compositeHash: other, extension: 'mp4' },
  ])
})

test('card media: files are identified by content, not by their link', async () => {
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#f00' } }).png().toBuffer()
  assert.equal(await sniffMediaExtension(png), 'png')
  const gif = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#0f0' } }).gif().toBuffer()
  assert.equal(await sniffMediaExtension(gif), 'gif')
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(16)])
  assert.equal(await sniffMediaExtension(mp4), 'mp4')
  const mov = Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  '), Buffer.alloc(16)])
  assert.equal(await sniffMediaExtension(mov), 'mov')
  const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84]), Buffer.from('webm'), Buffer.alloc(16)])
  assert.equal(await sniffMediaExtension(webm), 'webm')
  await assert.rejects(sniffMediaExtension(Buffer.from('<html>not found</html>')), /not an image/)
})
