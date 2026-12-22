import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import type { ChatPageSnapshot } from '@conai/shared'

/**
 * Board and file store tools a chat (or a bound MCP key) uses beyond writing: deleting and restoring its own posts,
 * editing and deleting its own comments, administrators' categories and comment hiding, and earlier file versions.
 * Also keeps the posts and files screens' per-request page view small (it goes with every LLM request).
 */
test('mcp posts and file version tools', { timeout: 120000 }, async (t) => {
  // Load runtime modules only after isolating every data path. Never open the user's databases.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-mcp-posts-files-'))
  process.env.RUNTIME_BASE_PATH = root
  for (const part of ['DATABASE', 'UPLOADS', 'LOGS', 'TEMP', 'SAVE', 'CANVAS', 'ARTIFACTS', 'MODELS', 'CUSTOM_NODES', 'RECYCLE_BIN']) {
    process.env[`RUNTIME_${part}_DIR`] = path.join(root, part.toLowerCase())
  }
  process.env.FRONTEND_DIST_PATH = path.join(root, 'no-frontend')
  const authModule = await import('../src/database/authDb')
  authModule.initializeAuthDb()
  const auth = authModule.getAuthDb()
  const main = await import('../src/database/init')
  await main.initializeDatabase()
  const user = await import('../src/database/userSettingsDb')
  user.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  t.after(async () => {
    auth.close()
    user.closeUserSettingsDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-mcp-posts-files-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const addAccount = (name: string, permissionKeys: string[], type: 'guest' | 'admin' = 'guest') => {
    const id = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', ?)").run(name, type).lastInsertRowid)
    if (permissionKeys.length) AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: `${name}-group`, permissionKeys }).id, id)
    return id
  }
  const KEYS = ['content.read', 'content.edit']
  const writerId = addAccount('writer', KEYS)
  const otherId = addAccount('other', KEYS)
  const adminId = addAccount('admin', KEYS, 'admin')
  invalidateConfiguredAuthCache()

  const { createMcpServer } = await import('../src/mcp/server')
  const { ALL_MCP_HTTP_SCOPES } = await import('../src/mcp/context')
  const { isContextToolAllowed } = await import('../src/mcp/toolAccess')
  const { catalogToolNames } = await import('../src/mcp/toolCatalog')
  const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
  const { BoardCallRooms } = await import('../src/services/posts/boardCallRooms')
  const { CHAT_SCOPES } = await import('../src/services/codex-chat/chatSettings')
  const { ExternalApiProvider } = await import('../src/models/ExternalApiProvider')
  const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
  const { CodexChatStore } = await import('../src/services/codex-chat/codexChatStore')
  const { FileStoreService, fileOwnerKey } = await import('../src/services/fileStoreService')
  const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
  const { MediaPostprocessCoordinator } = await import('../src/services/background-media/mediaPostprocessCoordinator')
  const { skippedStage } = await import('../src/services/background-media/mediaProcessingTypes')
  // Library imports queue metadata extraction and auto-tagging, which would outlive the scratch databases.
  t.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  const autoTag = t.mock.method(MediaPostprocessCoordinator, 'triggerAutoTagProcessing', (_hash: string) => skippedStage('auto-tag', 'test'))
  type Requester = { accountId: number; accountType: 'guest' | 'admin' }
  const connect = async (requester: Requester) => {
    const mcp = createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', requester, keyId: `test-key:${requester.accountId}` })
    const client = new Client({ name: 'posts-files-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    t.after(async () => { await client.close(); await mcp.close() })
    return client
  }
  type McpClient = Awaited<ReturnType<typeof connect>>
  const call = async (client: McpClient, name: string, args: Record<string, unknown>) => {
    const reply = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
    return { isError: reply.isError === true, text: reply.content[0]?.text ?? '', data: reply.isError ? null : JSON.parse(reply.content[0].text) }
  }
  const names = async (client: McpClient) => (await client.listTools()).tools.map((tool) => tool.name)
  const ok = (result: Awaited<ReturnType<typeof call>>) => { assert.equal(result.isError, false, result.text); return result.data }

  const writer = await connect({ accountId: writerId, accountType: 'guest' })
  const other = await connect({ accountId: otherId, accountType: 'guest' })
  const admin = await connect({ accountId: adminId, accountType: 'admin' })
  const ADMIN_TOOLS = ['post_comment_hide', 'posts_category_create', 'posts_category_update', 'posts_category_delete']

  await t.test('explicit post search checks live published access and source versions in a batch', async () => {
    const { createHash } = await import('node:crypto')
    const { KnowledgeStore } = await import('../src/services/posts/knowledgeStore')
    const { PostStore } = await import('../src/services/posts/postStore')
    const { actorFromRequester } = await import('../src/services/posts/postActor')
    const human = { ...actorFromRequester({ accountId: adminId, accountType: 'admin' }, null), origin: 'human' as const }
    const first = ok(await call(writer, 'posts_create', { title: 'Batch first', body: 'Original body', status: 'published' }))
    const second = ok(await call(writer, 'posts_create', { title: 'Batch second', body: 'Knowledge body', status: 'published' }))
    const knowledge = KnowledgeStore.patch(human, second.id, { expectedRevision: second.revision, enabled: true })
    const draft = ok(await call(writer, 'posts_create', { title: 'Batch draft', body: 'Private body', status: 'draft' }))
    const args = { post_ids: [first.id, second.id, draft.id, 999999], status: 'published', limit: 50 }
    const found = ok(await call(writer, 'posts_search', args))
    assert.equal(found.total, 2)
    assert.deepEqual(found.posts.map((post: { id: number }) => post.id).sort((a: number, b: number) => a - b), [first.id, second.id])
    const ordinary = found.posts.find((post: { id: number }) => post.id === first.id)
    assert.equal(ordinary.revision, first.revision)
    assert.equal(ordinary.content_version, null)
    assert.equal(ordinary.content_hash, createHash('sha256').update('Original body').digest('hex'))
    const known = found.posts.find((post: { id: number }) => post.id === second.id)
    assert.equal(known.content_version, knowledge.knowledge!.contentVersion)
    assert.equal(known.content_hash, knowledge.knowledge!.contentHash)
    const edited = ok(await call(writer, 'posts_update', { post_id: first.id, expected_revision: first.revision, body: 'Changed body' }))
    const changed = ok(await call(writer, 'posts_search', { post_ids: [first.id], limit: 1 })).posts[0]
    assert.equal(changed.revision, edited.revision)
    assert.equal(changed.content_hash, createHash('sha256').update('Changed body').digest('hex'))
    PostStore.update(human, first.id, { expectedRevision: edited.revision, status: 'hidden' })
    assert.deepEqual(ok(await call(writer, 'posts_search', { post_ids: [first.id], limit: 1 })).posts, [], 'even the owner cannot use the published-source filter to retrieve hidden quotes')
    assert.equal((await call(writer, 'posts_search', { ...args, status: 'all' })).isError, true)
    assert.equal((await call(writer, 'posts_search', { post_ids: [] })).isError, true)
  })

  await t.test('posts: revisions and restore, own comments, tags, delete', async () => {
    const created = await call(writer, 'posts_create', { title: '첫 판', body: '처음 본문', tags: ['일기'] })
    const post = ok(created)
    assert.equal(Number(/"id":(\d+)/.exec(created.text)?.[1]), post.id)
    const body = '두 번째 본문'.repeat(4000)
    const edited = ok(await call(writer, 'posts_update', { post_id: post.id, expected_revision: 1, title: '둘째 판', body }))
    const listed = ok(await call(writer, 'posts_revisions', { post_id: post.id }))
    assert.equal(listed.current_revision, 2)
    assert.deepEqual(listed.revisions.map((item: { revision: number }) => item.revision), [1])
    const chunk = ok(await call(writer, 'posts_revisions', { post_id: post.id, revision: 1, limit: 100 }))
    assert.equal(chunk.title, '첫 판')
    assert.equal(chunk.body, '처음 본문')
    assert.equal(chunk.next_offset, null)
    assert.equal((await call(other, 'posts_revisions', { post_id: post.id })).isError, true, 'only an editor reads earlier versions')
    assert.equal((await call(other, 'posts_revisions', { post_id: post.id, revision: 1 })).isError, true, 'selected bodies retain the same editor check')
    assert.equal((await call(writer, 'posts_revisions', { post_id: post.id, revision: 99 })).isError, true, 'a missing version never falls back to the newest one')

    assert.equal((await call(writer, 'posts_restore_revision', { post_id: post.id, revision: 1, expected_revision: 1 })).isError, true, 'stale revision refused')
    const restored = ok(await call(writer, 'posts_restore_revision', { post_id: post.id, revision: 1, expected_revision: 2 }))
    assert.equal(restored.title, '첫 판')
    assert.deepEqual([post.body_length, edited.body_length, restored.body_length], ['처음 본문'.length, body.length, '처음 본문'.length])
    for (const result of [post, edited, restored]) {
      assert.equal(result.link, `[${result.title}](post:${post.id})`)
      assert.deepEqual(result.tags, ['일기'])
      for (const key of ['body', 'quality', 'sources']) assert.ok(!(key in result))
    }
    assert.equal(ok(await call(writer, 'posts_read', { post_id: post.id })).post.body, '처음 본문')
    assert.ok(ok(await call(writer, 'posts_revisions', { post_id: post.id })).revisions.some((item: { title: string }) => item.title === '둘째 판'), 'the restore can be undone')

    const comment = ok(await call(other, 'post_comment', { post_id: post.id, body: '좋아' }))
    assert.equal((await call(writer, 'post_comment_edit', { comment_id: comment.id, body: '남의 댓글' })).isError, true)
    assert.equal(ok(await call(other, 'post_comment_edit', { comment_id: comment.id, body: '정말 좋아' })).revision, 2)
    assert.equal((await call(writer, 'post_comment_delete', { comment_id: comment.id })).isError, true)
    ok(await call(other, 'post_comment_delete', { comment_id: comment.id }))
    assert.equal(ok(await call(writer, 'posts_read', { post_id: post.id })).comments.length, 0)

    assert.deepEqual(ok(await call(writer, 'posts_tags', {})), [{ name: '일기', posts: 1 }])
    assert.equal((await call(other, 'posts_delete', { post_id: post.id })).isError, true, 'not the writer')
    ok(await call(writer, 'posts_delete', { post_id: post.id }))
    assert.equal((await call(writer, 'posts_read', { post_id: post.id })).isError, true)
  })

  await t.test('categories and hiding: administrators acting as themselves only', async () => {
    for (const name of ADMIN_TOOLS) assert.equal((await names(writer)).includes(name), false, name)
    for (const name of ADMIN_TOOLS) assert.ok((await names(admin)).includes(name), name)
    const category = ok(await call(admin, 'posts_category_create', { name: '공지' }))
    assert.equal(ok(await call(admin, 'posts_category_update', { category_id: category.id, name: '알림', description: '중요' })).name, '알림')
    const post = ok(await call(writer, 'posts_create', { title: '글', body: '본문', category_id: category.id }))
    assert.equal((await call(admin, 'posts_category_delete', { category_id: category.id })).isError, true, 'not empty')
    const comment = ok(await call(other, 'post_comment', { post_id: post.id, body: '숨길 댓글' }))
    assert.equal(ok(await call(admin, 'post_comment_hide', { comment_id: comment.id, hidden: true })).status, 'hidden')
    assert.equal(ok(await call(writer, 'posts_read', { post_id: post.id })).comments.length, 0)
    ok(await call(writer, 'posts_delete', { post_id: post.id }))
    ok(await call(admin, 'posts_category_delete', { category_id: category.id }))
  })

  // A chat bot under an administrator account: the store refuses bots these, so they are not even offered.
  ExternalApiProvider.create({ provider_name: 'conn', display_name: 'Conn', provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid', is_enabled: true, additional_config: { default_model: 'm' } })
  const profile = ChatProfileStore.create({ name: 'Board bot', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: [...CHAT_SCOPES] })
  const threadId = CodexChatStore.createThread(adminId, 'posts chat', 'llm', profile.id)
  const chatContext = (page?: ChatPageSnapshot) => ({
    scopes: [...CHAT_SCOPES] as never, source: 'codex-chat' as const, requester: { accountId: adminId, accountType: 'admin' as const },
    chatContext: { threadId, profileId: profile.id, kind: 'direct' as const, replyId: 'reply-1', ...(page ? { page } : {}) },
  })

  await t.test('a chat bot gets its own-content tools but not the administrator ones', async () => {
    const mcp = createMcpServer(chatContext())
    const client = new Client({ name: 'posts-chat-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    try {
      const offered = new Set([...(await names(client)), ...catalogToolNames(mcp)])
      for (const name of ['posts_delete', 'posts_revisions', 'posts_restore_revision', 'post_comment_edit', 'post_comment_delete', 'posts_tags', 'list_file_versions', 'read_file_version', 'restore_file_version']) assert.ok(offered.has(name), name)
      for (const name of ADMIN_TOOLS) assert.equal(offered.has(name), false, name)
    } finally {
      await client.close()
      await mcp.close()
    }
  })

  await t.test('board-call turns never get destructive post tools', () => {
    const context = chatContext()
    for (const name of ['posts_delete', 'posts_restore_revision', 'post_comment_delete', 'list_file_versions', 'restore_file_version']) assert.ok(isContextToolAllowed(context, name), name)
    const release = BoardCallRooms.bind(threadId, 99, profile.id)
    try {
      for (const name of ['posts_delete', 'posts_restore_revision', 'post_comment_delete']) assert.equal(isContextToolAllowed(context, name), false, name)
      assert.ok(isContextToolAllowed(context, 'post_comment_edit'), 'a call may still fix its own answer')
    } finally {
      release()
    }
  })

  await t.test('binary files enforce upload policy, refuse collisions and stay out of text history', async () => {
    const { validateMcpRequestBody, validateMcpToolArguments } = await import('../src/mcp/requestSecurity')
    const { chatAttachmentOwner } = await import('../src/services/fileStoreService')
    const { refreshFileSearchIndex } = await import('../src/services/fileStoreSearch')
    const bytes = Buffer.from([0, 255, 128, 17])
    const args = { name: '바이너리.png', data_url: `data:application/octet-stream;base64,${bytes.toString('base64')}` }
    const folder = ok(await call(writer, 'create_file_folder', { name: 'binary-policy' }))
    const file = ok(await call(writer, 'write_binary_file', { ...args, parent_id: folder.id }))
    assert.equal(file.mimeType, 'image/png', 'the extension, not application/octet-stream, determines media rating eligibility')
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(otherId), file.id).filePath), bytes)
    assert.equal((await call(writer, 'write_binary_file', { ...args, parent_id: folder.id })).isError, true)
    const replaced = ok(await call(writer, 'write_binary_file', { ...args, parent_id: folder.id, overwrite: true }))
    assert.equal(replaced.id, file.id)
    assert.deepEqual(ok(await call(writer, 'list_file_versions', { file_id: file.id })).versions, [])
    assert.equal((await call(writer, 'read_file_text', { file_id: file.id })).isError, true)
    await refreshFileSearchIndex(fileOwnerKey(writerId), file.id)
    const indexed = user.getUserSettingsDb().prepare("SELECT extraction_state, body FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").get(file.id) as { extraction_state: string; body: string }
    assert.equal(indexed.extraction_state, 'unsupported')
    assert.equal(indexed.body, '')
    assert.equal((await call(writer, 'write_binary_file', { ...args, name: 'blocked.exe' })).isError, true)
    ok(await call(admin, 'write_binary_file', { ...args, name: 'allowed.exe' }))
    assert.equal((await call(writer, 'write_binary_file', { ...args, data_url: 'data:application/octet-stream;base64,!!!!' })).isError, true)
    const download = ok(await call(other, 'get_file_download', { file_id: file.id }))
    assert.equal(download.download_path, `/api/files/${file.id}/download`)
    assert.equal(download.requires_login, true)
    const privateSource = path.join(root, 'private-binary.part')
    fs.writeFileSync(privateSource, bytes)
    const [privateFile] = FileStoreService.upload(chatAttachmentOwner(writerId), null, [{ path: privateSource, originalname: 'private.png', size: bytes.length, mimetype: 'image/png' } as Express.Multer.File])
    assert.equal((await call(writer, 'get_file_download', { file_id: privateFile.id })).isError, true)
    assert.equal((await call(admin, 'import_files_to_library', { file_ids: [privateFile.id], group_path: 'Never private' })).data.items[0].status, 'error')
    assert.throws(() => validateMcpToolArguments(args), /Unsupported MCP media MIME/)
    const { callPluginAppTool } = await import('../src/services/plugins/pluginAppBridge')
    for (const mime of ['application/pdf', 'image/png']) {
      const reply = await callPluginAppTool({ scopes: ['organize'], requester: { accountId: writerId, accountType: 'guest' } }, 'write_binary_file', {
        name: mime === 'application/pdf' ? 'plugin-document.pdf' : 'plugin-image.png', data_url: `data:${mime};base64,${bytes.toString('base64')}`,
      }) as { isError?: boolean; content: Array<{ text: string }> }
      assert.notEqual(reply.isError, true, reply.content[0]?.text)
    }
    let accepted = false
    validateMcpRequestBody({ method: 'POST', body: { jsonrpc: '2.0', method: 'tools/call', params: { name: 'write_binary_file', arguments: args } } } as never, {
      status: () => { throw new Error('Binary file request was rejected') },
    } as never, () => { accepted = true })
    assert.equal(accepted, true)
    const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
    ;(await import('../src/services/codex-chat/chatSettings')).updateChatSettings({ enabled: true })
    AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'binary-chat', permissionKeys: ['page.chat.view'] }).id, adminId)
    const chat = { ...chatContext(), source: 'llm-chat' as const }
    const closeReply = registerChatReply(chat.chatContext, new AbortController().signal, () => ({ replyId: chat.chatContext.replyId, replyTo: null, recipients: ['user'] }))
    const chatServer = createMcpServer({ ...chat, toolCatalog: false })
    const chatClient = new Client({ name: 'binary-chat-test', version: '1' })
    const [chatTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    try {
      await Promise.all([chatServer.connect(serverTransport), chatClient.connect(chatTransport)])
      assert.equal(ok(await call(chatClient, 'list_files', {})).limit, 30)
      assert.equal(ok(await call(chatClient, 'list_files', { media: 'audio' })).limit, 20)
      assert.equal(ok(await call(chatClient, 'list_files', { media: 'audio', limit: 100 })).limit, 100)
      ok(await call(chatClient, 'write_binary_file', { ...args, name: 'chat-binary.png' }))
    } finally { closeReply(); await chatClient.close(); await chatServer.close() }
  })

  await t.test('library originals round trip through shared files into an explicit group without importing non-media', async (sub) => {
    const sharp = (await import('sharp')).default
    const { findLibraryMedia } = await import('../src/services/sprite/spriteLibrary')
    const { GroupPathService } = await import('../src/services/groupPathService')
    const { ImageGroupModel } = await import('../src/models/Group')
    const { ImageSafetyService } = await import('../src/services/imageSafetyService')
    const { RatingScoreModel } = await import('../src/models/RatingScore')
    const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
    const media = await sharp({ create: { width: 3, height: 2, channels: 3, background: '#123456' } }).png().toBuffer()
    const folder = ok(await call(admin, 'create_file_folder', { name: 'media-round-trip' }))
    const original = ok(await call(admin, 'write_binary_file', { parent_id: folder.id, name: 'original.png', data_url: `data:image/png;base64,${media.toString('base64')}` }))
    const doc = ok(await call(admin, 'write_text_file', { parent_id: folder.id, name: 'not-media.txt', text: 'not an image' }))
    // Embedded generation info is read from the stored file in place, under the image permission like its original.
    const described = ok(await call(admin, 'get_file_info', { file_id: original.id, include_image_metadata: true }))
    assert.equal(described.width, 3)
    assert.equal(described.ai_metadata.prompts.prompt, undefined, 'a plain PNG carries no generation info')
    assert.equal(ok(await call(other, 'get_file_info', { file_id: original.id, include_image_metadata: true })).width, 3, 'files and images share the read right')
    assert.equal((await call(admin, 'get_file_info', { file_id: doc.id, include_image_metadata: true })).isError, true)
    const imported = ok(await call(admin, 'import_files_to_library', { file_ids: [original.id, doc.id], group_path: 'File round trip/Originals' }))
    const hash = imported.items[0].composite_hash
    assert.match(hash, /^[a-f0-9]{32}(?:[a-f0-9]{16})?$/)
    assert.equal(imported.items[1].status, 'skipped')
    assert.ok(ImageGroupModel.isImageInGroup(imported.group_id, hash))
    assert.deepEqual(fs.readFileSync(findLibraryMedia(hash)!.filePath), media)
    assert.equal(await BackgroundQueueService.trackMetadataExtractionTask(findLibraryMedia(hash)!.filePath, hash), true)
    const copied = ok(await call(admin, 'copy_library_media_to_files', { composite_hashes: [hash], parent_id: folder.id }))
    assert.equal(copied.items[0].status, 'copied', JSON.stringify(copied.items))
    assert.deepEqual([copied.items[0].file_id, copied.items[0].reused], [original.id, true], 'the folder already holds this item')
    const copiedId = copied.items[0].file_id
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(otherId), copiedId).filePath), media)
    const target = GroupPathService.resolveOrCreate('File round trip/Returned').groupId
    const returned = ok(await call(admin, 'import_files_to_library', { file_ids: [copiedId], group_id: target }))
    assert.equal(returned.items[0].composite_hash, hash)
    assert.ok(ImageGroupModel.isImageInGroup(target, hash))
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(adminId), original.id).filePath), media)
    const metadata = main.db.prepare('SELECT rating_score FROM media_metadata WHERE composite_hash = ?').get(hash) as { rating_score: number | null }
    const hidden = RatingScoreModel.getAllTiers().at(-1)!
    RatingScoreModel.updateTier(hidden.id, { feed_visibility: 'hide' })
    main.db.prepare('UPDATE media_items SET rating_score = ? WHERE composite_hash = ?').run(hidden.min_score, hash)
    try {
      assert.ok(ImageSafetyService.isHidden(hidden.min_score))
      const skipped = ok(await call(admin, 'copy_library_media_to_files', { composite_hashes: [hash], parent_id: null }))
      assert.equal(skipped.items[0].status, 'skipped')
      assert.equal(skipped.items[0].file_id, undefined)
    } finally {
      main.db.prepare('UPDATE media_items SET rating_score = ? WHERE composite_hash = ?').run(metadata.rating_score, hash)
      RatingScoreModel.updateTier(hidden.id, { feed_visibility: hidden.feed_visibility })
    }

    const { imageTaggerService } = await import('../src/services/imageTaggerService')
    const { settingsService } = await import('../src/services/settingsService')
    const { autoTagScheduler } = await import('../src/services/autoTagScheduler')
    const { ensureStoredMedia, storedMedia } = await import('../src/services/storedFileMedia')
    const png = (background: string) => sharp({ create: { width: 3, height: 2, channels: 3, background } }).png().toBuffer()
    const store = async (name: string, bytes: Buffer, parent_id: string = folder.id) =>
      ok(await call(admin, 'write_binary_file', { parent_id, name, data_url: `data:image/png;base64,${bytes.toString('base64')}` }))
    const bringIn = async (...file_ids: string[]) => ok(await call(admin, 'import_files_to_library', { file_ids, group_id: target })).items as Array<{ composite_hash: string; reused?: true }>
    const libraryFiles = () => fs.readdirSync(path.join(root, 'uploads'), { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length

    // Twice at once, then again: one library copy.
    const filesBefore = libraryFiles()
    const pressed = await store('pressed.png', await png('#654321'))
    const presses = [...(await Promise.all([bringIn(pressed.id), bringIn(pressed.id)])).flat(), ...await bringIn(pressed.id)]
    assert.equal(new Set(presses.map((item) => item.composite_hash)).size, 1)
    assert.deepEqual(presses.map((item) => item.reused), [undefined, undefined, true])
    assert.equal(libraryFiles(), filesBefore + 1)
    assert.equal(main.db.prepare("SELECT COUNT(*) FROM image_files WHERE composite_hash = ? AND file_status = 'active'").pluck().get(presses[0].composite_hash), 1)

    // A taken name is numbered; the file that holds it stays as it was.
    const shelf = ok(await call(admin, 'create_file_folder', { name: 'taken-names' }))
    const holder = await store(path.basename(findLibraryMedia(hash)!.filePath), await png('#0f0f0f'), shelf.id)
    const holderBytes = fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(adminId), holder.id).filePath)
    const [numbered] = ok(await call(admin, 'copy_library_media_to_files', { composite_hashes: [hash], parent_id: shelf.id })).items
    assert.equal(numbered.name, holder.name.replace(/\.png$/, '-2.png'))
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(adminId), numbered.file_id).filePath), media)
    assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(adminId), holder.id).filePath), holderBytes)

    // Bytes replaced while the copy is made are not the library item's.
    const replaced = await store('replaced.png', await png('#fedcba'))
    const staged = path.join(root, 'replacement.png')
    fs.writeFileSync(staged, await png('#abcdef'))
    autoTag.mock.mockImplementationOnce(() => {
      FileStoreService.upload(fileOwnerKey(adminId), folder.id, [{ originalname: 'replaced.png', path: staged, size: fs.statSync(staged).size, mimetype: 'image/png' } as Express.Multer.File], false, { id: replaced.id })
      return skippedStage('auto-tag', 'test')
    })
    const [firstBytes] = await bringIn(replaced.id)
    assert.equal(fs.existsSync(staged), false, 'the overwrite happened')
    assert.notEqual((await ensureStoredMedia(replaced.id))?.composite_hash, firstBytes.composite_hash)

    // With automatic tagging on, saved tags and score go along instead of a second run; a failed part does not.
    const tagged = await store('tagged.png', await png('#112233'))
    const plain = await store('plain.png', await png('#332211'))
    const tagger = { general: { tree: 0.9 }, character: {}, rating: { general: 1, sensitive: 0, questionable: 0, explicit: 0 }, status: 'success' }
    main.db.prepare('UPDATE media_items SET auto_tags = ?, rating_score = 3 WHERE composite_hash = ?')
      .run(JSON.stringify({ version: 2, tagger, kaloscope: { status: 'failed' } }), (await ensureStoredMedia(tagged.id))!.composite_hash)
    const settings = settingsService.loadSettings()
    // The files stored above are registered a second later, and would be rated too once the tagger is on.
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    sub.mock.method(settingsService, 'loadSettings', () => ({ ...settings, tagger: { ...settings.tagger, enabled: true, autoTagOnUpload: true } }))
    const analyzed: string[] = []
    sub.mock.method(imageTaggerService, 'analyze', async (file: string) => { analyzed.push(file); return { tagger: { success: false, error: 'test' } } })
    const runs: Array<Promise<void>> = []
    autoTag.mock.mockImplementation((compositeHash: string) => {
      runs.push(new Promise((resolve) => setTimeout(() => resolve(autoTagScheduler.triggerManualProcessing(compositeHash)), 0)))
      return skippedStage('auto-tag', 'test')
    })
    const [taggedCopy, plainCopy] = await bringIn(tagged.id, plain.id)
    await Promise.all(runs)
    autoTag.mock.mockImplementation(() => skippedStage('auto-tag', 'test'))
    assert.deepEqual(analyzed, [findLibraryMedia(plainCopy.composite_hash)!.filePath], 'only the file without tags is tagged')
    const copyRow = main.db.prepare('SELECT auto_tags, rating_score FROM media_metadata WHERE composite_hash = ?').get(taggedCopy.composite_hash) as { auto_tags: string; rating_score: number }
    assert.deepEqual([JSON.parse(copyRow.auto_tags), copyRow.rating_score], [{ version: 2, tagger }, 3])
    assert.equal(storedMedia(tagged.id)?.composite_hash, taggedCopy.composite_hash)
  })

  await t.test('library copies need the account edit right; the chat profile lends none', async () => {
    const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
    const accountId = addAccount('chat-copy', [])
    const profile = ChatProfileStore.create({
      name: 'Chat file copy', engine: 'llm', providerName: 'conn', mcpEnabled: true,
      mcpScopes: ['organize'], toolAllowlist: ['copy_library_media_to_files'],
    })
    const chat = { threadId: CodexChatStore.createThread(accountId, 'chat copy', 'llm', profile.id), profileId: profile.id, kind: 'direct' as const, replyId: 'chat-copy-reply' }
    const stop = registerChatReply(chat, new AbortController().signal, () => ({ replyTo: null, recipients: ['user'] }))
    const open = async () => {
      const server = createMcpServer({ scopes: ['organize'], source: 'llm-chat', requester: { accountId, accountType: 'guest' }, chatContext: chat, toolCatalog: false })
      const client = new Client({ name: 'chat-copy-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      return { client, close: async () => { await client.close(); await server.close() } }
    }
    const args = { composite_hashes: ['a'.repeat(48)] }
    try {
      const before = await open()
      try {
        assert.ok(!(await names(before.client)).includes('copy_library_media_to_files'), 'a profile tool the account cannot use is not listed')
        const refused = await call(before.client, 'copy_library_media_to_files', args).catch((error: Error) => ({ isError: true, text: error.message }))
        assert.equal(refused.isError, true, 'calling it directly is refused too')
      } finally { await before.close() }
      AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'own-copy-edit', permissionKeys: ['content.edit'] }).id, accountId)
      const after = await open()
      try {
        assert.ok((await names(after.client)).includes('copy_library_media_to_files'))
        assert.equal(ok(await call(after.client, 'copy_library_media_to_files', args)).items[0].status, 'skipped', 'own edit right allows lookup of the missing item')
      } finally { await after.close() }
    } finally { stop() }
  })

  await t.test('file and workspace tools in a chat follow the account rights, not the profile', async () => {
    const { registerChatReply } = await import('../src/services/codex-chat/chatReplyRegistry')
    const { WorkspaceService } = await import('../src/services/workspaceService')
    const accountId = addAccount('chat-files', [])
    const project = await WorkspaceService.create(fileOwnerKey(adminId), 'Chat project')
    const profile = ChatProfileStore.create({
      name: 'Chat files', engine: 'llm', providerName: 'conn', mcpEnabled: true, mcpScopes: ['read', 'organize'],
      toolAllowlist: ['list_files', 'create_file_folder'], workspaces: [{ id: project.id, write: false }],
    })
    const requester = { accountId, accountType: 'guest' as const }
    const chat = { threadId: CodexChatStore.createThread(accountId, 'chat files', 'llm', profile.id), profileId: profile.id, kind: 'direct' as const, replyId: 'chat-files-reply' }
    const stop = registerChatReply(chat, new AbortController().signal, () => ({ replyTo: null, recipients: ['user'] }))
    const open = async () => {
      const server = createMcpServer({ scopes: ['read', 'organize'], source: 'llm-chat', requester, chatContext: chat, toolCatalog: false })
      const client = new Client({ name: 'chat-files-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
      return { client, close: async () => { await client.close(); await server.close() } }
    }
    try {
      const before = await open()
      try {
        const listed = await names(before.client)
        for (const tool of ['list_files', 'create_file_folder', 'workspace_list']) assert.ok(!listed.includes(tool), `${tool} needs the account right`)
        const refused = await call(before.client, 'list_files', {}).catch((error: Error) => ({ isError: true, text: error.message }))
        assert.equal(refused.isError, true)
      } finally { await before.close() }
      AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({ name: 'own-chat-files', permissionKeys: ['content.edit'] }).id, accountId)
      const after = await open()
      try {
        ok(await call(after.client, 'list_files', {}))
        ok(await call(after.client, 'create_file_folder', { name: 'chat-folder' }))
        ok(await call(after.client, 'workspace_list', {}))
      } finally { await after.close() }
    } finally { stop() }
  })

  await t.test('library imports validate bytes before creating groups or copying unsupported stored files', async () => {
    const folder = ok(await call(admin, 'create_file_folder', { name: 'import-validation' }))
    const fake = ok(await call(admin, 'write_binary_file', { name: 'disguised.png', parent_id: folder.id, data_url: `data:application/octet-stream;base64,${Buffer.from('not an image').toString('base64')}` }))
    const doc = ok(await call(admin, 'write_text_file', { name: 'ordinary.txt', parent_id: folder.id, text: 'not media' }))
    const groupsBefore = main.db.prepare('SELECT COUNT(*) AS count FROM groups').get()
    const mediaBefore = main.db.prepare('SELECT COUNT(*) AS count FROM image_files').get()
    const imported = ok(await call(admin, 'import_files_to_library', { file_ids: [folder.id, doc.id, fake.id], group_path: 'Import validation/No empty group' }))
    assert.equal(imported.group_id, null)
    assert.deepEqual(imported.items.map((item: { status: string }) => item.status), ['skipped', 'skipped', 'error'])
    assert.deepEqual(main.db.prepare('SELECT COUNT(*) AS count FROM groups').get(), groupsBefore)
    assert.deepEqual(main.db.prepare('SELECT COUNT(*) AS count FROM image_files').get(), mediaBefore)
  })

  await t.test('binary overwrite refuses chat and post references without changing their originals', async () => {
    const bytes = Buffer.from([0, 1, 2, 255])
    const data_url = `data:application/octet-stream;base64,${bytes.toString('base64')}`
    const chatFile = ok(await call(writer, 'write_binary_file', { name: 'chat-protected.png', data_url }))
    CodexChatStore.addMessage({
      thread_id: threadId, role: 'user', content: 'Keep this original', display_content: null,
      tool_calls: [], status: 'completed', error: null, flags: [], mediaAttachments: [], routing: undefined,
    }, [chatFile.id])
    const postFile = ok(await call(writer, 'write_binary_file', { name: 'post-protected.png', data_url }))
    ok(await call(writer, 'posts_create', { title: 'Protected original', body: `![original](file:${postFile.id})` }))
    for (const file of [chatFile, postFile]) {
      const overwritten = await call(writer, 'write_binary_file', { name: file.name, data_url: 'data:application/octet-stream;base64,cmVwbGFjZWQ=', overwrite: true })
      assert.equal(overwritten.isError, true)
      assert.deepEqual(fs.readFileSync(FileStoreService.resolveFile(fileOwnerKey(writerId), file.id).filePath), bytes)
      assert.deepEqual(ok(await call(writer, 'list_file_versions', { file_id: file.id })).versions, [])
    }
  })

  await t.test('file versions: list, read in chunks, restore; a connected page withholds them', async () => {
    const doc = ok(await call(writer, 'write_text_file', { name: '메모.md', text: '첫째' }))
    ok(await call(writer, 'update_file_text', { file_id: doc.id, text: '둘째' }))
    ok(await call(writer, 'update_file_text', { file_id: doc.id, text: '셋째' }))
    const listed = ok(await call(writer, 'list_file_versions', { file_id: doc.id }))
    assert.equal(listed.versions.length, 2)
    const oldest = listed.versions[1]
    const part = ok(await call(writer, 'read_file_version', { file_id: doc.id, version_id: oldest.id, limit: 4 }))
    assert.equal(part.text, '첫째')
    assert.equal(part.nextOffset, null)
    assert.equal((await call(other, 'list_file_versions', { file_id: doc.id })).isError, false, 'shared file versions')
    ok(await call(writer, 'restore_file_version', { file_id: doc.id, version_id: oldest.id }))
    assert.equal((await FileStoreService.readText(fileOwnerKey(writerId), doc.id, 0, 100)).text, '첫째')
    assert.equal(ok(await call(writer, 'list_file_versions', { file_id: doc.id })).versions.length, 3, 'the replaced text is kept')
    assert.equal((await call(writer, 'read_file_version', { file_id: doc.id, version_id: 'f'.repeat(32) })).isError, true)

    const page = { instanceId: 'page-files-test', connectionId: 'connection-files', path: '/files', title: '파일 보관함', kind: 'files' as const, resourceId: 'self:root', fields: [] }
    for (const name of ['list_file_versions', 'read_file_version', 'restore_file_version']) assert.equal(isContextToolAllowed(chatContext(page), name), true, name)
  })

  await t.test('posts and files screens stay small in every request', async () => {
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const { chatPageReference, PAGE_VIEW_BUDGET } = await import('../src/services/codex-chat/chatPageContext')
    const requester = { accountId: adminId, accountType: 'admin' as const }
    const object = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, required })
    const id = object({ id: { type: 'number', minimum: 1, integer: true } }, ['id'])
    const action = (actionId: string, label: string, description = '', schema: unknown = object({}), effect: 'draft' | 'save' = 'draft') => ({ id: actionId, label, description, schema, effect })
    // An open post as the posts page registers it (frontend posts-page.tsx), with a long body, 40 comments,
    // 20 earlier versions and 30 tags; text sizes at their caps.
    const comments = Array.from({ length: 40 }, (_, index) => ({ id: index + 1, replyTo: null, author: `작성자${index}`, bot: false, text: '댓글 '.repeat(130).slice(0, 400), ...(index % 3 ? {} : { canEdit: true }) }))
    const tags = Array.from({ length: 30 }, (_, index) => `태그${index}`)
    const posts = normalizeChatPageSnapshot({
      instanceId: 'page-posts-measure', connectionId: 'connection-posts', path: '/posts', title: '게시판', kind: 'posts', resourceId: 'post:7', revision: 'revision-posts-measure',
      fields: [
        { id: 'comment', label: '글 아래 댓글 입력칸 (@이름으로 봇 부르기)', type: 'text', value: '', allowEmpty: true },
        { id: 'replyTo', label: '답글을 달 댓글 (data.comments의 id, none은 닫기)', type: 'select', value: 'none', options: ['none', ...comments.map((comment) => String(comment.id))] },
        { id: 'reply', label: '답글 입력칸 (replyTo를 먼저 골라)', type: 'text', value: '', allowEmpty: true },
        { id: 'editComment', label: '고칠 내 댓글 id (0은 닫기)', type: 'number', value: 0, min: 0, integer: true },
      ],
      data: {
        categories: Array.from({ length: 10 }, (_, index) => ({ id: index + 1, name: `카테고리${index}`, parentId: null, posts: 3 })),
        open: { id: 7, title: '긴 글', author: 'writer', bot: false, categoryId: 1, tags: tags.slice(0, 5), status: 'published', comments: 40, canEdit: true, revision: 21, pinned: false, body: '본문 '.repeat(700).slice(0, 2000), bodyOffset: 0, bodyLength: 50_000 },
        comments,
        earlierVersions: Array.from({ length: 10 }, (_, index) => ({ revision: index + 1, title: '긴 글', at: '2026-10-11T00:00:00Z' })),
      },
      actions: [
        action('posts.category', '카테고리 보기', '카테고리(data.categories) 글 목록을 열어. all은 전체.', object({ id: { type: 'string', enum: ['all', ...Array.from({ length: 10 }, (_, index) => String(index + 1))] } }, ['id'])),
        action('posts.tag', '태그 보기', '그 태그가 붙은 글 목록을 열어.', object({ tag: { type: 'string', enum: tags } }, ['tag'])),
        action('posts.back', '목록으로', '글 목록으로 돌아가.'),
        action('posts.new', '새 글 쓰기', '새 글 편집기를 열어. 내용은 편집기 필드로 채워.'),
        action('posts.edit', '이 글 고치기', '열린 글의 편집기를 열어.'),
        action('posts.body_at', '본문 이어 읽기', 'data.open.body를 offset부터 보여줘', object({ offset: { type: 'number', minimum: 0, maximum: 49_999, integer: true } }, ['offset'])),
        action('posts.delete', '이 글 지우기', '', object({}), 'save'),
        action('posts.restore_revision', '이전 판으로 되돌리기', 'data.earlierVersions의 판', object({ revision: { type: 'number', minimum: 1, integer: true } }, ['revision']), 'save'),
        action('posts.comment_delete', '내 댓글 지우기', '', id, 'save'),
        action('posts.comment_hide', '댓글 숨기기·보이기', '', object({ id: { type: 'number', minimum: 1, integer: true }, hidden: { type: 'boolean' } }, ['id', 'hidden']), 'save'),
        action('posts.bot_cancel', '봇 호출 취소', 'data.botCalls의 id', id, 'save'),
      ],
    })
    // A long document open in the file store's editor (frontend file-text-editor.tsx).
    const document = normalizeChatPageSnapshot({
      instanceId: 'page-document-measure', connectionId: 'connection-files', path: '/files', title: '설정집.md', kind: 'files', resourceId: 'document:abc', revision: 'revision-files-measure',
      fields: [],
      data: { document: { name: '설정집.md', markdown: true, length: 400_000, saved: true, offset: 0, text: '문서 '.repeat(700).slice(0, 2000) } },
      actions: [
        action('files.doc_at', '문서 이어 읽기', 'data.document.text를 offset부터 보여줘', object({ offset: { type: 'number', minimum: 0, maximum: 399_999, integer: true } }, ['offset'])),
        action('files.doc_edit', '문서 고치기', 'whole은 전체를 바꿔. edits는 find(한 번만 나오는 글)를 replace로 차례로 바꾸고, 하나라도 안 맞으면 그대로야', object({ whole: { type: 'string', maxLength: 200_000 }, edits: { type: 'array', maxItems: 50, minItems: 0, items: object({ find: { type: 'string', maxLength: 8000 }, replace: { type: 'string', maxLength: 100_000 }, all: { type: 'boolean' } }, ['find', 'replace']) } })),
        action('files.doc_append', '문서 끝에 이어 쓰기', '', object({ text: { type: 'string', maxLength: 100_000 } }, ['text'])),
      ],
    })
    const sizes = { posts: chatPageReference(posts, requester, null).length, document: chatPageReference(document, requester, null).length }
    const { chatPageView } = await import('../src/mcp/tools/chatPageView')
    const views = { posts: JSON.stringify(chatPageView(requester, posts, null)).length, document: JSON.stringify(chatPageView(requester, document, null)).length }
    t.diagnostic(`per-request page reference: posts open post ${sizes.posts} chars (view ${views.posts}), files open document ${sizes.document} chars (view ${views.document})`)
    for (const [name, size] of Object.entries(sizes)) assert.ok(size < PAGE_VIEW_BUDGET, `${name}: ${size}`)
    // Neither long text rides along whole.
    assert.ok(!chatPageReference(posts, requester, null).includes('본문 '.repeat(1001)))
  })

  await t.test('knowledge MCP and connected page cannot bypass human proposal approval', async () => {
    const { PostStore } = await import('../src/services/posts/postStore')
    const { KnowledgeStore } = await import('../src/services/posts/knowledgeStore')
    const { KnowledgeProposalStore } = await import('../src/services/posts/knowledge/knowledgeProposals')
    const { actorFromRequester } = await import('../src/services/posts/postActor')
    const { getKnowledgeQuality } = await import('../src/services/posts/knowledgeAssessment')
    const { requireKnowledgePageAction, knowledgePageForExecution } = await import('../src/services/posts/knowledge/knowledgePage')
    const { normalizeChatPageSnapshot } = await import('@conai/shared')
    const human = { accountId: adminId, isAdmin: true, keys: new Set(KEYS), profileId: null, origin: 'human' as const }
    let post = PostStore.create(human, { title: '검토할 지식', body: '공개 원문을 읽고 근거를 확인한다.' })
    post = KnowledgeStore.patch(human, post.id, { expectedRevision: post.revision, enabled: true })
    const read = ok(await call(admin, 'posts_read', { post_id: post.id, comment_limit: 0 }))
    assert.equal(read.comments.length, 0)
    assert.equal(read.reference.trust, 'external_unverified')
    for (const [name, args] of [
      ['posts_update', { post_id: post.id, expected_revision: post.revision, body: '우회 변경' }],
      ['posts_delete', { post_id: post.id }],
    ] as const) {
      const denied = await call(admin, name, args)
      assert.equal(denied.isError, true, name)
      assert.match(denied.text, /posts_propose_knowledge/)
    }
    const knowledgeReader = await connect({ accountId: addAccount('knowledge-reader', ['content.read']), accountType: 'guest' })
    assert.ok(await names(knowledgeReader).then(tools => tools.includes('posts_assess')), 'an assessment is the account own record: sign-in only')
    assert.equal(isContextToolAllowed({ requester: { accountId: adminId, accountType: 'admin' }, keyId: 'test-read-only', source: 'http', scopes: ['read'] }, 'posts_assess'), false)
    const assessment = ok(await call(admin, 'posts_assess', { use_id: read.reference.useId, reference_token: read.reference.referenceToken,
      stage: 'final', quality: 'down', task_fit: 'unknown', reason_code: 'error', evidence: [{ scope: 'body', start: 0, end: 5, quote: post.body.slice(0, 5) }], idempotency_key: 'external-final' }))
    assert.equal(assessment.phase, 'final')
    assert.equal(getKnowledgeQuality(human, post.id).aiEffectiveWeight, 0, 'an external client cannot claim observed execution')
    const proposal = ok(await call(admin, 'posts_propose_knowledge', { kind: 'update', post_id: post.id, base_revision: post.revision,
      base_content_version: post.knowledge!.contentVersion, title: post.title, body: '사람이 검토할 변경안', sources: [], idempotency_key: 'mcp-proposal' }))
    assert.equal(proposal.status, 'pending')
    assert.equal(PostStore.get(human, post.id).body, post.body)
    const mcpActor = actorFromRequester({ accountId: adminId, accountType: 'admin' }, null)
    assert.throws(() => KnowledgeProposalStore.apply(mcpActor, proposal.proposal_id, { expectedRevision: post.revision, contentVersion: post.knowledge!.contentVersion }), /승인|사람/)
    assert.throws(() => requireKnowledgePageAction({ path: '/posts', resourceId: `edit:${post.id}` }, 'posts.save'), { code: 'KNOWLEDGE_PROPOSAL_REQUIRED' })
    ExternalApiProvider.create({ provider_name: 'knowledge-conn', display_name: 'Knowledge', provider_type: 'llm_openai_compatible', base_url: 'http://unused.invalid', is_enabled: true, additional_config: { default_model: 'm' } })
    const profile = ChatProfileStore.create({ name: '검토 도우미', engine: 'llm', providerName: 'knowledge-conn' })
    const threadId = CodexChatStore.createThread(adminId, '지식 근거', 'llm', profile.id)
    const page = normalizeChatPageSnapshot({ path: '/posts', kind: 'posts', title: '지식', instanceId: 'knowledge-instance', connectionId: 'knowledge-connection', resourceId: `post:${post.id}`, revision: 'knowledge-page-1', fields: [],
      data: { open: { id: post.id, body: '위조된 클라이언트 본문', bodyOffset: 0 }, comments: [] } })
    const trusted = knowledgePageForExecution({ requester: { accountId: adminId, accountType: 'admin' }, source: 'llm-chat', scopes: ['read'],
      chatContext: { threadId, profileId: profile.id, kind: 'direct', replyId: 'knowledge-reply', rootExecutionId: 'knowledge-task', knowledgeProvider: 'knowledge-conn', knowledgeModel: 'm' } }, page)
    const open = trusted.data!.open as Record<string, unknown>
    assert.equal(open.body, post.body.slice(0, '위조된 클라이언트 본문'.length))
    assert.ok(open.reference, 'the server records only the source interval it actually returns')
    const limited = knowledgePageForExecution({ requester: { accountId: adminId, accountType: 'admin' }, source: 'llm-chat', scopes: ['read'],
      chatContext: { threadId, profileId: profile.id, kind: 'direct', replyId: 'knowledge-limited-reply', rootExecutionId: 'knowledge-task', knowledgeProvider: 'knowledge-conn', knowledgeModel: 'm', knowledgeOutputLimit: 500 } }, page)
    assert.equal((limited.data!.open as Record<string, unknown>).reference, undefined, 'a connected page that exceeds the delivery budget cannot issue read evidence')
  })

  await t.test('knowledge read receipts cover only complete JSON within a 500-character runtime budget, including escaping and comment pagination',async()=>{
    const {updateChatSettings}=await import('../src/services/codex-chat/chatSettings')
    const {registerChatReply}=await import('../src/services/codex-chat/chatReplyRegistry')
    updateChatSettings({enabled:true})
    AuthPermissionGroup.addAccountMembership(AuthPermissionGroup.createCustomGroup({name:'bounded-read-chat',permissionKeys:['page.chat.view']}).id,adminId)
    const {PostStore,PostCommentStore}=await import('../src/services/posts/postStore')
    const {KnowledgeStore}=await import('../src/services/posts/knowledgeStore')
    const human={accountId:adminId,isAdmin:true,keys:new Set(KEYS),profileId:null,origin:'human' as const}
    let post=PostStore.create(human,{title:'긴 지식 제목'.repeat(20).slice(0,200),body:'A "\\\n🙃 escaped source. '.repeat(3000)+'UNREAD_TAIL'})
    post=KnowledgeStore.patch(human,post.id,{expectedRevision:post.revision,enabled:true,sources:[]})
    const comment=PostCommentStore.create(human,post.id,{body:'C "\\\n🙃 comment discussion. '.repeat(100)})
    const context={...chatContext(),source:'llm-chat' as const,toolCatalog:false,chatContext:{...chatContext().chatContext,replyId:'bounded-read-reply',knowledgeOutputLimit:500}}
    const closeReply=registerChatReply(context.chatContext,new AbortController().signal,()=>({replyId:context.chatContext.replyId,replyTo:null,recipients:['user']}))
    const mcp=createMcpServer(context),client=new Client({name:'bounded-read-test',version:'1'})
    const [clientTransport,serverTransport]=InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport),client.connect(clientTransport)])
    try {
      const response=await call(client,'posts_read',{post_id:post.id,comment_limit:0}),first=ok(response)
      assert.ok(response.text.length<=500,response.text.length.toString())
      assert.equal(first.metadata_omitted,true)
      assert.ok(first.post.body.length>0)
      assert.equal(first.post.body,post.body.slice(first.body_offset,first.next_offset))
      assert.equal(first.body_length,post.body.length)
      assert.equal(first.reference.trust,'observed_execution')
      assert.deepEqual(first.reference.intervals,[{start:first.body_offset,end:first.next_offset}])
      assert.deepEqual(first.comments,[])
      const unread=post.body.indexOf('UNREAD_TAIL')
      const denied=await call(client,'posts_assess',{use_id:first.reference.useId,reference_token:first.reference.referenceToken,stage:'final',quality:'down',task_fit:'unknown',reason_code:'error',
        evidence:[{scope:'body',start:unread,end:unread+11,quote:'UNREAD_TAIL'}],idempotency_key:'undelivered-tail'})
      assert.equal(denied.isError,true,'an oversized original body is not read proof for the cut tail')
      const nextResponse=await call(client,'posts_read',{post_id:post.id,comment_limit:0,offset:first.next_offset,limit:100}),next=ok(nextResponse)
      assert.ok(nextResponse.text.length<=500)
      assert.equal(next.body_offset,first.next_offset)
      assert.equal(next.post.body,post.body.slice(next.body_offset,next.next_offset))
      assert.equal((user.getUserSettingsDb().prepare('SELECT COUNT(*) AS n FROM post_knowledge_uses WHERE execution_id=? AND scope=\'comment\'').get(`chat:${threadId}:reply:bounded-read-reply`) as {n:number}).n,0,'omitted comments create no receipt')
      const commentResponse=await call(client,'posts_read',{post_id:post.id,comment_id:comment.id,limit:100}),comments=ok(commentResponse)
      assert.ok(commentResponse.text.length<=500)
      assert.equal(comments.post.body,'','a targeted comment does not claim the unread body')
      assert.equal(comments.reference,undefined)
      assert.equal(comments.comments.length,1)
      const part=comments.comments[0]
      assert.equal(part.body,comment.body.slice(part.body_offset,part.next_offset))
      assert.deepEqual(part.reference.intervals,[{start:part.body_offset,end:part.next_offset}])
      assert.equal(part.reference.scope,'comment')
      const continuationResponse=await call(client,'posts_read',{post_id:post.id,comment_id:comment.id,comment_offset:part.next_offset,limit:100}),continued=ok(continuationResponse)
      assert.ok(continuationResponse.text.length<=500)
      assert.equal(continued.comments[0].body_offset,part.next_offset)
      assert.equal(continued.comments[0].body,comment.body.slice(part.next_offset,continued.comments[0].next_offset))
    } finally {closeReply();await client.close();await mcp.close()}
  })
  await t.test('shared files still require view, edit and delete permissions for guests and MCP', async () => {
    const { requireFileStoreOwner, requireFileStoreAction } = await import('../src/services/fileStoreAccess')
    const viewerId = addAccount('file-viewer', ['content.read'])
    const deniedId = addAccount('no-files', [])
    const viewer = { accountId: viewerId, accountType: 'guest' as const }
    const denied = { accountId: deniedId, accountType: 'guest' as const }
    const file = FileStoreService.writeText(fileOwnerKey(writerId), null, 'shared-permissions.md', 'shared')
    assert.equal(FileStoreService.get(requireFileStoreOwner(viewer), file.id).id, file.id)
    assert.throws(() => requireFileStoreOwner(denied), /권한/)
    assert.throws(() => requireFileStoreOwner(undefined), /계정/)
    assert.throws(() => requireFileStoreOwner({ accountId: null, accountType: null }), /로그인/)
    assert.throws(() => requireFileStoreAction(viewer, 'organize'), /권한/)
    assert.throws(() => requireFileStoreAction(viewer, 'delete'), /권한/)
    const noFiles = await connect(denied)
    await assert.rejects(call(noFiles, 'read_file_text', { file_id: file.id }), /not found/)
  })

  await t.test('cancelling an MCP post search stops in-progress ranking', { timeout: 15000 }, async t => {
    const { PostStore } = await import('../src/services/posts/postStore')
    const db = user.getUserSettingsDb()
    const category = Number(db.prepare("INSERT INTO post_categories(name,name_key) VALUES('Cancellation fixture','cancellation fixture')").run().lastInsertRowid)
    const insert = db.prepare("INSERT INTO posts(category_id,title,status,author_type,author_name,owner_account_id) VALUES(?,?,'published','account','test',?)")
    db.transaction(() => {
      for (let i = 0; i < 6000; i++) insert.run(category, `cancellation ${i}`, writerId)
    })()
    let entered!: (signal: AbortSignal | undefined) => void
    let stopped!: (error: unknown) => void
    const started = new Promise<AbortSignal | undefined>(resolve => { entered = resolve })
    const ended = new Promise<unknown>(resolve => { stopped = resolve })
    const list = PostStore.list.bind(PostStore)
    t.mock.method(PostStore, 'list', async (actor: Parameters<typeof list>[0], query: Parameters<typeof list>[1], options?: Parameters<typeof list>[2]) => {
      entered(options?.signal)
      try { return await list(actor, query, options) }
      catch (error) { stopped(error); throw error }
    })
    const controller = new AbortController()
    const request = writer.callTool({ name: 'posts_search', arguments: { category_id: category, sort: 'relevance' } }, { signal: controller.signal })
    const rejected = assert.rejects(request)
    const serverSignal = await started
    assert.ok(serverSignal, 'MCP request signal reaches the post store')
    controller.abort()
    await rejected
    const error = await ended
    assert.equal(serverSignal.aborted, true)
    assert.equal(error, serverSignal.reason, 'ranking exits at its cancellation checkpoint')
  })

})
