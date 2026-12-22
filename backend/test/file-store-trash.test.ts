import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

/**
 * File-store recursive folder deletion, file-store trash lifecycle, reference-protection atomicity,
 * retention expiry, HTTP permission boundaries and MCP trash/restore tools.
 */
test('file store recursive delete, trash restore/purge, retention, permissions and MCP tools', { timeout: 90000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-file-store-trash-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }

  const authMod = await import('../src/database/authDb')
  authMod.initializeAuthDb()
  const authDb = authMod.getAuthDb()
  const mainMod = await import('../src/database/init')
  await mainMod.initializeDatabase()
  const userMod = await import('../src/database/userSettingsDb')
  userMod.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()

  t.after(async () => {
    authDb.close()
    userMod.closeUserSettingsDb()
    mainMod.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-file-store-trash-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const db = userMod.getUserSettingsDb()
  const { FileStoreService, FileStoreError } = await import('../src/services/fileStoreService')
  const { FileStoreRevisions } = await import('../src/services/fileStoreRevisions')
  const { addAudioMount, listAudioMounts } = await import('../src/services/fileStoreAudio')
  const { releaseOwnedFolder, REFMOD_FILE_KIND } = await import('../src/services/comfyui/refmodEntryFiles')
  const { settingsService } = await import('../src/services/settingsService')
  const { createMcpServer } = await import('../src/mcp/server')
  const { ALL_MCP_HTTP_SCOPES } = await import('../src/mcp/context')
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
  const express = (await import('express')).default
  const filesRouter = (await import('../src/routes/files.routes')).default
  const systemFoldersRouter = (await import('../src/routes/system-folders.routes')).default
  const owner = 'bootstrap'

  await t.test('recursive permanent delete deduplicates nested selections and keeps emptyFoldersOnly safe', () => {
    const top = FileStoreService.createFolder(owner, null, 'perm-top')
    const sub = FileStoreService.createFolder(owner, top.id, 'sub')
    const f1 = FileStoreService.writeText(owner, top.id, 'a.txt', 'a')
    const f2 = FileStoreService.writeText(owner, sub.id, 'b.txt', 'b')
    const blob1 = FileStoreService.resolveFile(owner, f1.id).filePath
    const blob2 = FileStoreService.resolveFile(owner, f2.id).filePath
    addAudioMount(top.id)

    const batches: string[][] = []
    const unsub = FileStoreService.onChange((change) => {
      if (change.action === 'delete') batches.push(change.entries.map((entry) => entry.id))
    })
    const removed = FileStoreService.delete(owner, [top.id, sub.id, f2.id])
    unsub()
    assert.deepEqual(removed, { deleted: 4, trashed: false, trashedIds: [] })
    assert.equal(batches.length, 1)
    assert.equal(batches[0].length, 4)
    assert.equal(new Set(batches[0]).size, 4)
    while (FileStoreService.purgeDeleted() > 0) { /* drain bottom-up */ }
    assert.equal(fs.existsSync(blob1), false)
    assert.equal(fs.existsSync(blob2), false)
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM stored_audio_mounts WHERE folder_id = ?').get(top.id) as { n: number }).n, 0)

    // releaseOwnedFolder uses emptyFoldersOnly so deleting one owned folder never removes sibling folders.
    const refRoot = FileStoreService.ensureFolder(owner, null, REFMOD_FILE_KIND.rootFolder)
    const groupDir = FileStoreService.createFolder(owner, refRoot.id, 'group')
    const emptyEntry = FileStoreService.createFolder(owner, groupDir.id, 'empty-entry')
    const liveEntry = FileStoreService.createFolder(owner, groupDir.id, 'live-entry')
    const siblingFile = FileStoreService.writeText(owner, liveEntry.id, 'keep.txt', 'stay')
    releaseOwnedFolder(REFMOD_FILE_KIND, owner, emptyEntry.id)
    assert.throws(() => FileStoreService.get(owner, emptyEntry.id), /찾을 수 없어/)
    assert.equal(FileStoreService.get(owner, groupDir.id).id, groupDir.id)
    assert.equal(FileStoreService.get(owner, siblingFile.id).id, siblingFile.id)
    FileStoreService.delete(owner, [refRoot.id])
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
  })

  await t.test('trash preserves folder tree, revisions and mounts, handles conflicts and deleted parents', async () => {
    const top = FileStoreService.createFolder(owner, null, '프로젝트')
    const sub = FileStoreService.createFolder(owner, top.id, '문서')
    const note = FileStoreService.writeText(owner, sub.id, 'memo.md', 'v1', { source: { via: 'editor' } })
    FileStoreService.updateText(owner, note.id, 'v2', { source: { via: 'editor' } })
    const noteBlob = FileStoreService.resolveFile(owner, note.id).filePath
    addAudioMount(top.id)

    const trashed = FileStoreService.delete(owner, [top.id, sub.id, note.id], { trash: true })
    assert.deepEqual(trashed, { deleted: 3, trashed: true, trashedIds: [top.id] })
    assert.throws(() => FileStoreService.get(owner, top.id), /찾을 수 없어/)
    assert.equal(listAudioMounts().length, 0)
    assert.equal(FileStoreService.purgeDeleted(), 0, 'purgeDeleted skips trashed entries')
    assert.equal(fs.existsSync(noteBlob), true)
    assert.equal(FileStoreRevisions.list(owner, note.id).length, 1)

    const listed = FileStoreService.listTrash(owner)
    assert.equal(listed.total, 1)
    assert.equal(listed.entries[0].id, top.id)
    assert.equal(listed.entries[0].itemCount, 2)
    assert.equal(listed.entries[0].size, 2)
    assert.equal(listed.entries[0].originalPath, '/')

    const collision = FileStoreService.createFolder(owner, null, '프로젝트')
    assert.equal(FileStoreService.restoreTrash(owner, [top.id], 'fail').failed[0].code, 'conflict')
    const restored = FileStoreService.restoreTrash(owner, [top.id], 'rename')
    assert.equal(restored.done.length, 1)
    assert.equal(restored.done[0].name, '프로젝트 (복원 1)')
    assert.equal((await FileStoreService.readText(owner, note.id)).text, 'v2')
    assert.equal(FileStoreRevisions.list(owner, note.id).length, 1)
    assert.equal(listAudioMounts().length, 1)
    FileStoreService.delete(owner, [top.id, collision.id])
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }

    // Purging the former parent while a child is trashed never hits FK RESTRICT; restoring falls back to root.
    const parent = FileStoreService.createFolder(owner, null, '부모')
    const child = FileStoreService.writeText(owner, parent.id, 'child.txt', 'hello')
    FileStoreService.delete(owner, [child.id], { trash: true })
    assert.equal(FileStoreService.listTrash(owner).entries[0].originalPath, '/부모')
    FileStoreService.delete(owner, [parent.id])
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM stored_file_entries WHERE id = ?').get(parent.id) as { n: number }).n, 0)
    const fallback = FileStoreService.restoreTrash(owner, [child.id], 'fail')
    assert.equal(fallback.done[0].parentId, null)
    assert.equal(fallback.done[0].restoredToRoot, true)
    FileStoreService.delete(owner, [child.id])
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
  })

  await t.test('a binary overwrite under delete protection keeps the previous bytes restorable from the trash', () => {
    assert.equal(settingsService.loadSettings().general.deleteProtection.enabled, true)
    const folder = FileStoreService.createFolder(owner, null, '덮어쓰기')
    let staged = 0
    const stage = (bytes: Buffer) => {
      const file = path.join(root, `overwrite-${++staged}.part`)
      fs.writeFileSync(file, bytes)
      return { path: file, originalname: 'clip.png', mimetype: 'image/png', size: bytes.length } as never
    }
    const before = Buffer.from([0, 255, 1, 2])
    const after = Buffer.from([9, 9, 9])
    const [live] = FileStoreService.upload(owner, folder.id, [stage(before)])
    const [replaced] = FileStoreService.upload(owner, folder.id, [stage(after)], false, { id: live.id })
    assert.equal(replaced.id, live.id, 'the live file keeps its ID')
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(owner, live.id).filePath), after)

    const listed = FileStoreService.listTrash(owner)
    assert.equal(listed.total, 1)
    const kept = listed.entries[0]
    assert.deepEqual([kept.name, kept.kind, kept.size, kept.originalParentId, kept.originalPath], ['clip.png', 'file', before.length, folder.id, '/덮어쓰기'])
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveTrashedFile(owner, kept.id).filePath), before)
    assert.equal(FileStoreService.restoreTrash(owner, [kept.id]).failed[0].code, 'conflict')
    const restored = FileStoreService.restoreTrash(owner, [kept.id], 'rename')
    assert.deepEqual(restored.done.map((done) => [done.name, done.parentId]), [['clip (복원 1).png', folder.id]])
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(owner, kept.id).filePath), before)
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(owner, live.id).filePath), after)
    FileStoreService.delete(owner, [folder.id])
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
  })

  await t.test('protected references block trashing atomically; expiry, permanent delete and empty purge blobs', () => {
    const guarded = FileStoreService.createFolder(owner, null, '보호폴더')
    const plain = FileStoreService.writeText(owner, guarded.id, 'plain.txt', 'ok')
    const attached = FileStoreService.writeText(owner, guarded.id, 'chat.txt', 'ref')
    const threadId = Number(db.prepare("INSERT INTO codex_chat_threads (title, engine) VALUES ('t', 'llm')").run().lastInsertRowid)
    const msgId = Number(db.prepare("INSERT INTO codex_chat_messages (thread_id, role, content) VALUES (?, 'user', 'hi')").run(threadId).lastInsertRowid)
    db.prepare('INSERT INTO chat_file_attachments (message_id, file_id) VALUES (?, ?)').run(msgId, attached.id)
    assert.throws(
      () => FileStoreService.delete(owner, [guarded.id], { trash: true }),
      (err: unknown) => err instanceof FileStoreError && err.status === 409 && /채팅에서 참조 중인 파일/.test(err.message),
    )
    assert.equal(FileStoreService.get(owner, plain.id).id, plain.id)
    assert.equal(FileStoreService.listTrash(owner).total, 0)

    const a = FileStoreService.writeText(owner, null, 'old.txt', '111')
    const b = FileStoreService.writeText(owner, null, 'mid.txt', '222')
    const c = FileStoreService.writeText(owner, null, 'new.txt', '333')
    const blobs = [a, b, c].map((entry) => FileStoreService.resolveFile(owner, entry.id).filePath)
    FileStoreService.delete(owner, [a.id, b.id, c.id], { trash: true })
    db.prepare('UPDATE stored_file_entries SET deleted_at = ? WHERE id = ?').run('2026-10-01 00:00:00', a.id)
    db.prepare('UPDATE stored_file_entries SET deleted_at = ? WHERE id IN (?, ?)').run('2026-12-08 00:00:00', b.id, c.id)

    const expired = FileStoreService.purgeExpiredTrash(30, new Date('2026-12-09T00:00:00.000Z'))
    assert.deepEqual(expired, { trashedRoots: 1, deletedEntries: 1, deletedBytes: 3 })
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
    assert.equal(fs.existsSync(blobs[0]), false)
    assert.equal(fs.existsSync(blobs[1]), true)

    assert.equal(FileStoreService.deleteTrashPermanently(owner, [b.id]).deleted, 1)
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
    assert.equal(fs.existsSync(blobs[1]), false)

    assert.deepEqual(FileStoreService.emptyTrash(owner), { deletedRoots: 1, deletedEntries: 1 })
    while (FileStoreService.purgeDeleted() > 0) { /* drain */ }
    assert.equal(fs.existsSync(blobs[2]), false)
    assert.equal(FileStoreService.listTrash(owner).total, 0)
  })

  await t.test('HTTP permissions separate file-store trash (content.delete) from system RecycleBin (admin) and MCP tools round-trip', async () => {
    const addAccount = (username: string, perms: string[], type: 'guest' | 'admin' = 'guest') => {
      const id = Number(authDb.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(username, type).lastInsertRowid)
      if (perms.length) AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: `${username}-group`, permissionKeys: perms }).id, id)
      return id
    }
    const editOnlyId = addAccount('edit-only', ['content.read', 'content.edit'])
    const deleterId = addAccount('deleter', ['content.read', 'content.delete'])
    const adminId = addAccount('admin', ['content.read', 'content.delete'], 'admin')
    invalidateConfiguredAuthCache()

    const app = express()
    app.use(express.json())
    app.use((req, _res, next) => {
      const accountId = Number(req.header('x-test-uid'))
      const accountType = req.header('x-test-role') as 'guest' | 'admin'
      ;(req as unknown as { session: Record<string, unknown> }).session = { authenticated: true, accountId, accountType, username: accountType }
      next()
    })
    app.use('/api/files', filesRouter)
    app.use('/api/system-folders', systemFoldersRouter)
    const server = await new Promise<import('http').Server>((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())) })
    const port = (server.address() as { port: number }).port
    const call = async (urlPath: string, uid: number, role: 'guest' | 'admin', method = 'GET', body?: unknown) => {
      const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
        method,
        headers: { 'x-test-uid': String(uid), 'x-test-role': role, ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {}),
      })
      return { status: res.status, text: await res.text() }
    }

    assert.equal((await call('/api/files/trash', editOnlyId, 'guest')).status, 403)
    assert.equal((await call('/api/files/trash', deleterId, 'guest')).status, 200)
    assert.equal((await call('/api/system-folders/recycle-bin', deleterId, 'guest')).status, 403)
    assert.equal((await call('/api/system-folders', adminId, 'admin')).status, 200)

    const file = FileStoreService.writeText(owner, null, 'http.txt', 'trash-body')
    const deleted = await call('/api/files/delete', deleterId, 'guest', 'POST', { ids: [file.id] })
    assert.equal(deleted.status, 200)
    assert.equal(JSON.parse(deleted.text).data.trashed, true)
    assert.equal((await call(`/api/files/${file.id}/view`, deleterId, 'guest')).status, 404)
    assert.equal((await call(`/api/files/trash/${file.id}/view`, deleterId, 'guest')).text, 'trash-body')
    assert.equal((await call(`/api/files/trash/${file.id}/download`, deleterId, 'guest')).text, 'trash-body')
    const restored = await call('/api/files/trash/restore', deleterId, 'guest', 'POST', { ids: [file.id] })
    assert.equal(restored.status, 200)
    assert.equal(JSON.parse(restored.text).data.done.length, 1)
    assert.equal((await call(`/api/files/${file.id}/view`, deleterId, 'guest')).status, 200)

    // MCP delete_files -> list_deleted_files -> restore_deleted_files (respects deleteProtection.enabled)
    assert.equal(settingsService.loadSettings().general.deleteProtection.enabled, true)
    const mcpFolder = FileStoreService.createFolder(owner, null, 'mcp-trash')
    const mcpDoc = FileStoreService.writeText(owner, mcpFolder.id, 'doc.txt', 'mcp')
    const connect = async (accountId: number, accountType: 'guest' | 'admin') => {
      const mcp = createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', requester: { accountId, accountType }, keyId: `k:${accountId}` })
      const client = new Client({ name: 'trash-mcp-test', version: '1' })
      const [ct, st] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcp.connect(st), client.connect(ct)])
      t.after(async () => { await client.close(); await mcp.close() })
      return client
    }
    const editClient = await connect(editOnlyId, 'guest')
    const deleteClient = await connect(deleterId, 'guest')
    const editTools = (await editClient.listTools()).tools.map((tool) => tool.name)
    assert.equal(editTools.includes('list_deleted_files'), false)
    assert.equal(editTools.includes('restore_deleted_files'), false)

    const callTool = async (client: Awaited<ReturnType<typeof connect>>, name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
      assert.notEqual(reply.isError, true, `${name}: ${reply.content[0]?.text}`)
      return JSON.parse(reply.content[0].text)
    }
    // Both person and assistant deletes refuse an item linked to a chat; once unlinked it goes.
    const linkedThread = Number(db.prepare("INSERT INTO codex_chat_threads (title, engine, account_id, linked_files) VALUES ('밤 산책', 'llm', ?, ?)")
      .run(deleterId, JSON.stringify([{ id: mcpFolder.id, write: true }])).lastInsertRowid)
    const refusedHttp = await call('/api/files/delete', deleterId, 'guest', 'POST', { ids: [mcpFolder.id] })
    assert.equal(refusedHttp.status, 409)
    assert.equal(JSON.parse(refusedHttp.text).error, '채팅 "밤 산책"에서 쓰는 항목은 삭제할 수 없어: mcp-trash')
    const refusedMcp = await deleteClient.callTool({ name: 'delete_files', arguments: { file_ids: [mcpFolder.id] } }) as { isError?: boolean; content: Array<{ text: string }> }
    assert.equal(refusedMcp.isError, true)
    assert.match(refusedMcp.content[0].text, /채팅 "밤 산책"/)
    db.prepare('UPDATE codex_chat_threads SET linked_files = NULL WHERE id = ?').run(linkedThread)
    const mcpDel = await callTool(deleteClient, 'delete_files', { file_ids: [mcpFolder.id] })
    assert.deepEqual(mcpDel, { deleted: 2, trashed: true, trashed_ids: [mcpFolder.id] })
    const mcpList = await callTool(deleteClient, 'list_deleted_files', {})
    assert.equal(mcpList.total, 1)
    assert.equal(mcpList.entries[0].id, mcpFolder.id)
    const mcpRestore = await callTool(deleteClient, 'restore_deleted_files', { file_ids: [mcpFolder.id] })
    assert.equal(mcpRestore.done.length, 1)
    assert.equal(FileStoreService.get(owner, mcpDoc.id).name, 'doc.txt')
  })

  await t.test('a person\'s delete names the chats, profiles and lorebooks that use an item, never another account\'s chat', async () => {
    const { fileOwnerKey } = await import('../src/services/fileStoreService')
    const { OwnedLorebookStore } = await import('../src/services/codex-chat/chatLorebookFiles')
    const account = (name: string) => Number(authDb.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', 'guest')").run(name).lastInsertRowid)
    const [mine, theirs] = [account('link-mine'), account('link-theirs')]
    const me = fileOwnerKey(mine)
    const links = (...ids: string[]) => JSON.stringify(ids.map((id) => ({ id, write: true })))
    const thread = (title: string, accountId: number | null, linked: string | null) => Number(db.prepare("INSERT INTO codex_chat_threads (title, engine, account_id, linked_files) VALUES (?, 'llm', ?, ?)").run(title, accountId, linked).lastInsertRowid)
    const remove = (...ids: string[]) => FileStoreService.delete(me, ids, { trash: true, refuseLinked: true })
    const refused = (message: string, ...ids: string[]) => {
      const total = FileStoreService.listTrash(me).total
      assert.throws(() => remove(...ids), (error: unknown) => {
        assert.ok(error instanceof FileStoreError)
        assert.deepEqual([error.status, error.message], [409, message])
        return true
      })
      assert.equal(FileStoreService.listTrash(me).total, total)
    }

    const project = FileStoreService.createFolder(me, null, '작업')
    const material = FileStoreService.createFolder(me, project.id, '자료')
    const inside = FileStoreService.writeText(me, material.id, '안쪽.md', 'x')
    const sheet = FileStoreService.writeText(me, project.id, '설정.md', 'x')
    const own = thread('내 채팅', mine, links(material.id))
    refused('채팅 "내 채팅"에서 쓰는 항목은 삭제할 수 없어: 자료', material.id)
    refused('채팅 "내 채팅"에서 쓰는 항목은 삭제할 수 없어: 자료', project.id)
    assert.equal(remove(inside.id).deleted, 1, 'a file that only lies in a linked folder goes')

    const other = thread('비밀 제목', theirs, links(sheet.id))
    refused('다른 계정의 채팅에서 쓰는 항목은 삭제할 수 없어: 설정.md', sheet.id)
    db.prepare('UPDATE codex_chat_threads SET linked_files = NULL WHERE id IN (?, ?)').run(own, other)

    // Minutes in a folder the chat's profile links: both are named. The leftover choice alone blocks nothing.
    const profileId = Number(db.prepare('INSERT INTO llm_chat_profiles (name, linked_files) VALUES (?, ?)').run('루나', links(material.id)).lastInsertRowid)
    db.prepare('UPDATE codex_chat_threads SET minutes_folder_id = ? WHERE id = ?').run(material.id, own)
    refused('채팅 "내 채팅", 프로필 "루나"에서 쓰는 항목은 삭제할 수 없어: 자료', material.id)
    db.prepare('UPDATE llm_chat_profiles SET linked_files = ? WHERE id = ?').run('[]', profileId)

    // Chats nobody can open any more (no account, a deleted account) cannot be unlinked, so they hold nothing back.
    thread('로그인 전', null, links(material.id))
    thread('지운 계정', 987654, links(material.id))
    assert.equal(remove(material.id).deleted, 1)

    const message = Number(db.prepare("INSERT INTO codex_chat_messages (thread_id, role, content) VALUES (?, 'user', 'hi')").run(own).lastInsertRowid)
    db.prepare('INSERT INTO chat_file_attachments (message_id, file_id) VALUES (?, ?)').run(message, sheet.id)
    refused('채팅 "내 채팅"에서 쓰는 항목은 삭제할 수 없어: 설정.md', project.id)
    for (const title of ['둘', '셋', '넷']) thread(title, mine, links(sheet.id))
    refused('채팅 "내 채팅", 채팅 "둘", 채팅 "셋" 외 1곳에서 쓰는 항목은 삭제할 수 없어: 설정.md', sheet.id)

    const book = OwnedLorebookStore.create(me, { name: '세계관', entries: [{ keys: ['항구'], content: '항구가 있다.' }] })
    OwnedLorebookStore.linkProfile(profileId, book.id, me)
    const shelf = FileStoreService.get(me, book.folderId!).parentId!
    refused('로어북 "세계관"에서 쓰는 항목은 삭제할 수 없어: 세계관', book.folderId!)
    refused('로어북 "세계관"에서 쓰는 항목은 삭제할 수 없어: 세계관', shelf)
    assert.deepEqual(OwnedLorebookStore.find(book.id, me)?.entries.length, 1)
    assert.equal(OwnedLorebookStore.delete(book.id, me), true, 'the lorebook screen still deletes its book')
    assert.equal(remove(shelf).trashed, true)
  })
})
