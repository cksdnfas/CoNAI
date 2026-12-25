import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'

test('claude sessions: forked turns, input once, resets and cleanup', { timeout: 60000 }, async (t) => {
  const temp = path.resolve(__dirname, '../../temp')
  fs.mkdirSync(temp, { recursive: true })
  const root = fs.mkdtempSync(path.join(temp, 'conai-claude-session-test-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  const dbModule = await import('../src/database/userSettingsDb')
  dbModule.initializeUserSettingsDb()
  const { claudeChatArgs, claudeSessionInput, claudeSessionFileExists } = await import('../src/services/codex-chat/claudeChatCompletion')
  const { buildClaudeSessionTurn, claudeSessionDir, deleteClaudeSessions } = await import('../src/services/codex-chat/claudeChatSessions')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
  const { ChatGroupStore } = await import('../src/services/codex-chat/chatGroupStore')
  const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
  t.after(async () => {
    dbModule.closeUserSettingsDb()
    ;(await import('../src/database/init')).closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), temp)
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  await t.test('version 3 moves direct and member sessions without changing Codex IDs or member cursors', async () => {
    const { runUserSettingsMigrations } = await import('../src/database/userSettingsMigrations')
    const db = dbModule.getUserSettingsDb()
    const thread = CodexChatStore.createThread(1, 'legacy', 'llm')
    const room = ChatGroupStore.create(1, 'legacy group', [1, 2], 1)
    const id = '11111111-1111-4111-8111-111111111111'
    for (const table of ['codex_chat_threads', 'chat_group_members']) {
      db.exec(`ALTER TABLE ${table} DROP COLUMN session_runtime;
        ALTER TABLE ${table} DROP COLUMN session_id;
        ALTER TABLE ${table} DROP COLUMN session_system_hash;`)
    }
    db.exec('DELETE FROM user_db_migrations WHERE version = 3')
    db.prepare('UPDATE codex_chat_threads SET codex_thread_id = ? WHERE id = ?').run(`claude:${id}:abcdef012345`, thread)
    db.prepare("UPDATE chat_group_members SET codex_thread_id = 'pi:session_1.2:123456abcdef', last_seen_message_id = 7 WHERE thread_id = ? AND profile_id = 1").run(room)
    db.prepare("UPDATE chat_group_members SET codex_thread_id = 'real-codex' WHERE thread_id = ? AND profile_id = 2").run(room)
    runUserSettingsMigrations(db)
    runUserSettingsMigrations(db)
    const direct = CodexChatStore.findThreadById(thread)!
    assert.deepEqual([direct.codex_thread_id, direct.session_runtime, direct.session_id, direct.session_system_hash], [null, 'claude', id, 'abcdef012345'])
    const [pi, codex] = ChatGroupStore.members(room)
    assert.deepEqual([pi.codex_thread_id, pi.session_runtime, pi.session_id, pi.session_system_hash, pi.last_seen_message_id], [null, 'pi', 'session_1.2', '123456abcdef', 7])
    assert.deepEqual([codex.codex_thread_id, codex.session_runtime, codex.session_id, codex.session_system_hash], ['real-codex', null, null, null])
  })

  await t.test('a session run keeps the conversation: a new one by id, a later turn forks the last', () => {
    const fresh = claudeChatArgs('haiku', 'system.txt', 'mcp.json', 4, null, { resumeId: null, newId: 'new-id' })
    assert.ok(!fresh.includes('--no-session-persistence'))
    assert.deepEqual(fresh.slice(-2), ['--session-id', 'new-id'])
    const next = claudeChatArgs('haiku', 'system.txt', 'mcp.json', 4, null, { resumeId: 'old-id', newId: 'unused' })
    assert.deepEqual(next.slice(-3), ['--resume', 'old-id', '--fork-session'])
    assert.ok(claudeChatArgs('haiku', 'system.txt', 'mcp.json', 4).includes('--no-session-persistence'))
  })

  await t.test('a session turn sends only the new message, images as image blocks', () => {
    const line = JSON.parse(claudeSessionInput([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'old' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: [{ type: 'text', text: 'new' }, { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,QUJD' } }] },
    ]))
    assert.deepEqual(line.message.content, [{ type: 'text', text: 'new' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } }])
  })

  await t.test('mutable session notes restore earlier values and explicitly withdraw cleared instructions', async () => {
    const { pendingAuthorNote, nextLoreSent } = await import('../src/services/codex-chat/chatSessionMemory')
    const { userPersonaOf } = await import('../src/services/codex-chat/chatUserProfiles')
    const profile = ChatProfileStore.draft({ name: 'Notes', engine: 'claude', model: 'haiku' })
    const user = userPersonaOf(null)
    let sent = new Set<string>(['remembered-lore-entry'])
    const deliver = (author_note: string | null) => {
      const pending = pendingAuthorNote({ author_note, author_note_depth: null }, profile, sent, user)
      sent = new Set(nextLoreSent(sent, pending.keys))
      return pending.text
    }
    assert.equal(deliver(null), '')
    assert.match(deliver('Use a quiet tone.'), /Use a quiet tone\./)
    const earlierKeys = [...sent]
    assert.equal(deliver('Use a quiet tone.'), '')
    assert.match(deliver('Use an urgent tone.'), /Use an urgent tone\./)
    sent = new Set([...earlierKeys, ...sent])
    assert.match(deliver('Use a quiet tone.'), /Use a quiet tone\./)
    assert.match(deliver(null), /author's note.*cleared[\s\S]*Do not follow/i)
    assert.equal(deliver(null), '')
    assert.match(deliver('Use a quiet tone.'), /Use a quiet tone\./)
    assert.ok(sent.has('remembered-lore-entry'), 'mutable references must not discard remembered lore')
    const learned = Array.from({ length: 600 }, (_, index) => `new-lore-entry-${index}`)
    sent = new Set(nextLoreSent(sent, learned))
    assert.match(deliver(null), /author's note.*cleared[\s\S]*Do not follow/i)
    assert.ok(sent.has(learned.at(-1)!), 'withdrawing a note preserves the newest remembered lore')
  })

  await t.test('the past goes once, given input is not repeated, and a compaction, prompt change or rewrite starts over', async () => {
    const requester = { accountId: 1, accountType: 'admin' as const }
    const profile = ChatProfileStore.create({ name: '루나', engine: 'claude', model: 'haiku', systemPrompt: '너는 루나야.', authorNote: '분위기는 차분하게.' })
    const threadId = CodexChatStore.createThread(1, '세션', 'llm', profile.id)
    const add = (role: 'user' | 'assistant', content: string) => CodexChatStore.addMessage({ thread_id: threadId, role, content, tool_calls: [], status: 'completed', error: null })
    add('user', '안녕')
    add('assistant', '안녕, 왔구나.')
    add('user', '오늘 뭐 했어?')
    const build = async () => {
      const profile = ChatProfileStore.find(CodexChatStore.findThreadById(threadId)!.profile_id!)!
      const { readReplyHistory } = await import('../src/services/codex-chat/chatJudge')
      const historySource = { threadId }
      const params = { requester, threadId, profile, withTools: false as const }
      const full = await buildClaudeSessionTurn({ ...params, history: CodexChatStore.listMessages(threadId) })
      const bounded = await buildClaudeSessionTurn({ ...params, history: readReplyHistory(profile, historySource), historySource })
      assert.deepEqual(bounded.messages, full.messages)
      assert.deepEqual(bounded.contextMeta, full.contextMeta)
      return bounded
    }
    const textOf = (messages: Awaited<ReturnType<typeof build>>['messages']) => String(messages[1].content)
    const fakeSession = (id: string) => {
      const dir = path.join(claudeSessionDir(threadId), 'home', 'projects', 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n')
    }

    const first = await build()
    assert.equal(first.session.resumeId, null)
    assert.match(String(first.messages[0].content), /너는 루나야/)
    assert.match(textOf(first.messages), /\[Earlier conversation\]/)
    assert.match(textOf(first.messages), /안녕, 왔구나/)
    assert.match(textOf(first.messages), /분위기는 차분하게/)
    assert.match(textOf(first.messages), /오늘 뭐 했어\?/)
    const one = '11111111-1111-4111-8111-111111111111'
    fakeSession(one)
    first.session.onDone(one, false)
    const stored = CodexChatStore.findThreadById(threadId)!
    assert.deepEqual([stored.codex_thread_id, stored.session_runtime, stored.session_id], [null, 'claude', one])
    assert.match(stored.session_system_hash!, /^[a-f0-9]{12}$/)

    const earlier = add('assistant', '그림 그렸어.')
    add('user', '보여줘')
    const second = await build()
    assert.equal(second.session.resumeId, one)
    assert.doesNotMatch(textOf(second.messages), /\[Earlier conversation\]/)
    assert.doesNotMatch(textOf(second.messages), /분위기는 차분하게/, 'the note was given already')
    assert.match(textOf(second.messages), /보여줘/)

    // Claude Code folded the memory during the turn: the note goes in again.
    const two = '22222222-2222-4222-8222-222222222222'
    fakeSession(two)
    second.session.onDone(two, true)
    CodexChatStore.markEngineSessionCompacted(threadId, 'claude', one, null)
    assert.equal(CodexChatStore.findThreadById(threadId)!.summary_until_message_id, earlier, 'a stale session cannot move the divider')
    const third = await build()
    assert.equal(third.session.resumeId, two)
    assert.match(textOf(third.messages), /분위기는 차분하게/)
    third.session.onDone(two, false)

    // A changed system prompt cannot reach a recorded session: a new one starts, told the past.
    ChatProfileStore.update(profile.id, { systemPrompt: '너는 이제 카이야.' })
    const changed = await build()
    assert.equal(changed.session.resumeId, null)
    assert.match(textOf(changed.messages), /\[Earlier conversation\]/)
    changed.session.onDone(two, false)
    assert.equal((await build()).session.resumeId, two)

    // Rewriting the history drops the session like a Codex thread; lost files do too.
    const last = CodexChatStore.listMessages(threadId).at(-1)!
    CodexChatStore.prepareRegeneration(threadId, last.id)
    const reset = CodexChatStore.findThreadById(threadId)!
    assert.deepEqual([reset.session_runtime, reset.session_id, reset.session_system_hash], [null, null, null])
    assert.equal((await build()).session.resumeId, null)
    changed.session.onDone(two, false)
    fs.rmSync(path.join(claudeSessionDir(threadId), 'home', 'projects'), { recursive: true, force: true })
    assert.equal(claudeSessionFileExists(path.join(claudeSessionDir(threadId), 'home'), two), false)
    assert.equal((await build()).session.resumeId, null)

    deleteClaudeSessions(threadId)
    assert.equal(fs.existsSync(claudeSessionDir(threadId)), false)
  })

  await t.test('a long fresh session restores its old quote and recap even when the only earlier user is outside the window', async (s) => {
    const { readReplyHistory } = await import('../src/services/codex-chat/chatJudge')
    const { quoteMessage } = await import('../src/services/codex-chat/chatReplies')
    const { pendingGenerationOutcomes } = await import('../src/services/codex-chat/codexChatMedia')
    const requester = { accountId: 1, accountType: 'admin' as const }
    const profile = ChatProfileStore.create({ name: 'bounded session', engine: 'claude', model: 'haiku', loreScanDepth: 4 })
    const threadId = CodexChatStore.createThread(1, 'long session', 'llm', profile.id)
    for (let i = 0; i < 240; i++) CodexChatStore.addMessage({ thread_id: threadId, role: i === 0 || i === 239 ? 'user' : 'assistant', content: `turn-${i}`, tool_calls: [], status: 'completed', error: null })
    const full = CodexChatStore.listMessages(threadId)
    const thread = CodexChatStore.findThreadById(threadId)!
    CodexChatStore.setMessageRouting(threadId, full.at(-1)!.id, { recipients: [profile.id], replyTo: quoteMessage(thread, full[0]) })
    const historySource = { threadId }
    const history = readReplyHistory(profile, historySource)
    const complete = CodexChatStore.listMessages(threadId)
    const params = { requester, threadId, profile, withTools: false as const }
    const expected = await buildClaudeSessionTurn({ ...params, history: complete })
    const bounded = await buildClaudeSessionTurn({ ...params, history, historySource })
    assert.deepEqual(bounded.messages, expected.messages)
    assert.deepEqual(bounded.contextMeta, expected.contextMeta)
    assert.match(String(bounded.messages[1].content), /\[Earlier conversation\]/)
    assert.match(String(bounded.messages[1].content), /turn-0\b/)
    assert.equal(history.length, 4)
    const before = full.at(-1)!.id
    const outcomes = CodexChatStore.listOutcomeMessages(historySource, 40, before)
    assert.equal(outcomes.length, 40)
    assert.deepEqual(outcomes, complete.slice(0, -1).filter(row => row.role === 'assistant').slice(-40).map(({ role, routing, tool_calls }) => ({ role, routing, tool_calls })))
    assert.deepEqual(pendingGenerationOutcomes(threadId, [], new Set(), { source: historySource, before }), pendingGenerationOutcomes(threadId, complete.slice(0, -1), new Set()))
    s.diagnostic(`session startup bodies: ${complete.length} -> ${history.length}; reset recap: 40 text rows; outcomes: ${outcomes.length} tool/routing rows`)
  })

  await t.test('a room member keeps its own session: what it missed goes in, member changes and rewrites start over', async () => {
    const { buildClaudeGroupSessionTurn, claudeMemberSessionDir } = await import('../src/services/codex-chat/claudeChatSessions')
    const requester = { accountId: 1, accountType: 'admin' as const }
    const luna = ChatProfileStore.create({ name: '루나', engine: 'claude', model: 'haiku', systemPrompt: '너는 루나야.', authorNote: '분위기는 차분하게.' })
    const kai = ChatProfileStore.create({ name: '카이', engine: 'claude', model: 'haiku', systemPrompt: '너는 카이야.' })
    const mina = ChatProfileStore.create({ name: '미나', engine: 'claude', model: 'haiku', systemPrompt: '너는 미나야.' })
    const roomId = ChatGroupStore.create(1, '방', [luna.id, kai.id], luna.id)
    const add = (role: 'user' | 'assistant', content: string, speaker: number | null = null) =>
      CodexChatStore.addMessage({ thread_id: roomId, role, content, tool_calls: [], status: 'completed', error: null, speaker_profile_id: speaker })
    const build = async (profileId: number) => {
      const members = ChatGroupStore.members(roomId).map((member) => ChatProfileStore.find(member.profile_id)!)
      const { readGroupReplyHistory } = await import('../src/services/codex-chat/groupChatContext')
      const params = { requester, thread: CodexChatStore.findThreadById(roomId)!, members, profile: members.find((member) => member.id === profileId)!, windowLimit: 20, withTools: false as const }
      const full = await buildClaudeGroupSessionTurn({ ...params, messages: CodexChatStore.listMessages(roomId) })
      const bounded = await buildClaudeGroupSessionTurn({ ...params, ...readGroupReplyHistory(params.thread, params.profile, { threadId: roomId }) })
      assert.deepEqual(bounded.messages, full.messages)
      assert.deepEqual(bounded.contextMeta, full.contextMeta)
      return bounded
    }
    const textOf = (turn: Awaited<ReturnType<typeof build>>) => String(turn.messages[1].content)
    const finish = (turn: Awaited<ReturnType<typeof build>>, profileId: number, id: string, compacted = false) => {
      const dir = path.join(claudeMemberSessionDir(roomId, profileId), 'home', 'projects', 'work')
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(path.join(dir, `${id}.jsonl`), '{}\n')
      turn.session.onDone(id, compacted)
    }
    add('user', '다들 안녕')

    const first = await build(luna.id)
    assert.equal(first.session.resumeId, null)
    assert.equal(first.session.dir, claudeMemberSessionDir(roomId, luna.id))
    assert.match(String(first.messages[0].content), /너는 루나야[\s\S]*## Group chat room/)
    assert.doesNotMatch(textOf(first), /## Group chat room/, 'the room header is in the fixed part')
    assert.match(textOf(first), /\[Conversation so far\][\s\S]*다들 안녕/)
    assert.match(textOf(first), /분위기는 차분하게/)
    const one = '11111111-1111-4111-8111-111111111111'
    finish(first, luna.id, one)
    const seen = ChatGroupStore.member(roomId, luna.id)!
    assert.deepEqual([seen.codex_thread_id, seen.session_runtime, seen.session_id], [null, 'claude', one])
    assert.match(seen.session_system_hash!, /^[a-f0-9]{12}$/)
    assert.equal(seen.last_seen_message_id, CodexChatStore.listMessages(roomId).at(-1)!.id)

    // Each member has its own session: 카이 starts its own, in its own folder.
    const kaiTurn = await build(kai.id)
    assert.equal(kaiTurn.session.resumeId, null)
    assert.notEqual(kaiTurn.session.dir, first.session.dir)

    add('assistant', '안녕, 다들.', luna.id)
    add('assistant', '루나 왔네.', kai.id)
    add('user', '루나는 오늘 뭐 했어?')
    const second = await build(luna.id)
    assert.equal(second.session.resumeId, one)
    assert.match(textOf(second), /\[Conversation since you last spoke\]/)
    assert.doesNotMatch(textOf(second), /안녕, 다들/, 'its own reply is in its session already')
    assert.match(textOf(second), /루나 왔네[\s\S]*오늘 뭐 했어/)
    assert.doesNotMatch(textOf(second), /분위기는 차분하게/, 'the note was given already')
    const two = '22222222-2222-4222-8222-222222222222'
    finish(second, luna.id, two)
    assert.equal((await build(luna.id)).session.resumeId, two)

    // Another variant of 루나's reply: 루나 (its speaker) forgets the room; 카이, which has not seen it yet, keeps going.
    finish(kaiTurn, kai.id, '33333333-3333-4333-8333-333333333333')
    const lunaReply = CodexChatStore.listMessages(roomId).find((message) => message.content === '안녕, 다들.')!
    assert.ok(ChatGroupStore.member(roomId, kai.id)!.last_seen_message_id! < lunaReply.id)
    assert.deepEqual(ChatGroupStore.resetMemoryOfMessage(roomId, lunaReply.id, luna.id).map((member) => member.profileId), [luna.id])
    assert.equal((await build(luna.id)).session.resumeId, null)
    assert.equal((await build(kai.id)).session.resumeId, '33333333-3333-4333-8333-333333333333')
    // 카이 then sees it; a variant of it would reset 카이 too.
    ChatGroupStore.setLastSeen(roomId, kai.id, CodexChatStore.listMessages(roomId).at(-1)!.id)
    assert.deepEqual(ChatGroupStore.resetMemoryOfMessage(roomId, lunaReply.id, luna.id).map((member) => member.profileId), [kai.id])
    const three = '44444444-4444-4444-8444-444444444444'
    finish(await build(luna.id), luna.id, three)
    assert.equal((await build(luna.id)).session.resumeId, three)

    // A new member changes the room header: the session starts over, given the room's recent past.
    ChatGroupStore.addMembers(roomId, [mina.id])
    const joined = await build(luna.id)
    assert.equal(joined.session.resumeId, null)
    assert.match(String(joined.messages[0].content), /미나/)
    assert.match(textOf(joined), /\[Conversation so far\]/)
    finish(joined, luna.id, three)
    assert.equal((await build(luna.id)).session.resumeId, three)

    // Clearing or rewriting the room forgets every member's session.
    ChatGroupStore.resetCodexMemory(roomId)
    const reset = ChatGroupStore.member(roomId, luna.id)!
    assert.deepEqual([reset.session_runtime, reset.session_id, reset.session_system_hash], [null, null, null])
    assert.equal((await build(luna.id)).session.resumeId, null)
    deleteClaudeSessions(roomId)
    assert.equal(fs.existsSync(claudeMemberSessionDir(roomId, luna.id)), false)
  })
})
