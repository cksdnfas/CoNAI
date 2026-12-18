import './support/testTemp'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'

/**
 * File-store audio library: resumable folder uploads, unsupported-search marking, probe/index/cover/re-probe,
 * private chat attachment isolation, mounts and track search (file name, folder path, tags), and the
 * reference-voice import route's access boundary.
 */
test('file store audio: uploads, indexing, covers, mounts, tag search and the reference import route', { timeout: 120000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-file-audio-'))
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
  const audioDbModule = await import('../src/database/audioDb')
  audioDbModule.initializeAudioDb()
  const audio = await import('../src/services/fileStoreAudio')
  const search = await import('../src/services/fileStoreSearch')
  t.after(async () => {
    await audio.stopFileStoreAudioIndexing()
    await search.stopFileSearchMaintenance()
    auth.close()
    user.closeUserSettingsDb()
    audioDbModule.closeAudioDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-file-audio-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const { FileStoreService: files, fileOwnerKey, chatAttachmentOwner } = await import('../src/services/fileStoreService')
  const { storedFilePath } = await import('../src/services/fileStorePaths')
  const { getFileThumbnail } = await import('../src/services/fileStorePreview')
  const db = user.getUserSettingsDb()
  const adminId = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('admin', 'unused', 'admin')").run().lastInsertRowid)
  auth.prepare("INSERT INTO auth_account_group_memberships (account_id, group_id) SELECT ?, id FROM auth_permission_groups WHERE group_key = 'admin'").run(adminId)
  const me = fileOwnerKey(adminId)
  const status = (code: number) => (error: unknown) => (error as { status?: number }).status === code

  const staging = path.join(root, 'staging')
  fs.mkdirSync(staging, { recursive: true })
  let staged = 0
  const stage = (name: string, source?: string) => {
    const file = path.join(staging, String(++staged))
    if (source) fs.copyFileSync(source, file)
    else fs.writeFileSync(file, name)
    return { path: file, originalname: name, mimetype: 'audio/mpeg', size: fs.statSync(file).size } as never
  }

  // Tiny real audio: a WAV without tags or cover, an MP3 with tags and a cover, a tagged FLAC.
  const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
  const fixtures = path.join(root, 'fixtures')
  fs.mkdirSync(fixtures, { recursive: true })
  const make = (name: string, seconds: number, args: string[], tags: Record<string, string> = {}) => {
    const out = path.join(fixtures, name)
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`, ...args,
      ...Object.entries(tags).flatMap(([key, value]) => ['-metadata', `${key}=${value}`]), out], { windowsHide: true })
    return out
  }
  const coverJpg = path.join(fixtures, 'cover.jpg')
  execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=16x16', '-frames:v', '1', coverJpg], { windowsHide: true })
  const coverArgs = ['-i', coverJpg, '-map', '0:a', '-map', '1:v', '-c:a', 'libmp3lame', '-c:v', 'copy', '-disposition:v:0', 'attached_pic', '-id3v2_version', '3']
  const wav = make('plain.wav', 0.2, [])
  const mp3 = make('snow.mp3', 0.3, coverArgs, { title: 'Snow Song', artist: 'Aurora', album: 'ÉTÉ Winter', album_artist: 'Various', genre: 'Rock', track: '3/9', date: '2024-05-01' })
  const mp3Again = make('snow2.mp3', 0.3, coverArgs, { title: 'Snow Song Two', artist: 'Aurora' })
  const flac = make('rain.flac', 0.5, [], { title: 'Rain', artist: 'Zed', album: 'Weather', genre: 'Ambient' })

  await t.test('folder uploads: existing paths, skip-on-conflict, refusals and unsupported search marking', async () => {
    const target = files.createFolder(me, null, '이어올리기')
    const [x] = files.upload(me, target.id, [stage('x.mp3'), stage('노래.mp3')], false, undefined, ['a/x.mp3', 'a/노래.mp3'])
    const a = files.findChild(me, target.id, 'a')!
    files.createFolder(me, a.id, 'dir.mp3')
    assert.deepEqual(files.existingUploadPaths(me, target.id, ['a/x.mp3', 'A/X.MP3', 'a/노래.mp3'.normalize('NFD'), 'a/new.mp3', '../x.mp3', 'a/x.mp3/y.mp3', 'a', 'a/dir.mp3']),
      { existing: [0, 1, 2], invalid: [4, 5, 6, 7] })

    const added = files.upload(me, target.id, [stage('x.mp3'), stage('new.mp3')], false, undefined, ['a/x.mp3', 'a/new.mp3'], 'skip')
    assert.deepEqual(added.map((entry) => [entry.name, entry.parentId]), [['new.mp3', a.id]])
    assert.deepEqual(files.upload(me, target.id, [stage('x.mp3'), stage('new.mp3')], false, undefined, ['a/x.mp3', 'a/new.mp3'], 'skip'), [])
    assert.throws(() => files.upload(me, target.id, [stage('dir.mp3')], false, undefined, ['a/dir.mp3'], 'skip'), status(409))
    assert.throws(() => files.upload(me, a.id, [stage('x.mp3')], false, { id: x.id }, undefined, 'skip'), status(400))
    assert.throws(() => files.upload(chatAttachmentOwner(adminId), null, [stage('c.mp3')], false, undefined, undefined, 'skip'), status(400))
    assert.equal(files.list(me, a.id).total, 4)

    const [attachment] = files.upload(chatAttachmentOwner(adminId), null, [stage('private.mp3')])
    await search.refreshFileSearchIndex('shared')
    const state = (id: string) => (db.prepare("SELECT extraction_state FROM search_db.search_documents WHERE source = 'file' AND source_id = ?").get(id) as { extraction_state: string } | undefined)?.extraction_state
    assert.equal(state(x.id), 'unsupported')
    assert.equal(state(added[0].id), 'unsupported')
    assert.equal(state(attachment.id), undefined, 'a private chat attachment is left to its own reader')
  })

  const music = files.createFolder(me, null, '음악')
  const ost = files.createFolder(me, music.id, 'OST')
  const disc2 = files.createFolder(me, ost.id, 'Disc2')
  files.createFolder(me, music.id, 'Empty')
  const [plain] = files.upload(me, music.id, [stage('plain.wav', wav)])
  const [snow] = files.upload(me, ost.id, [stage('snow.mp3', mp3)])
  const [rain] = files.upload(me, disc2.id, [stage('rain.flac', flac)])
  const [secret] = files.upload(chatAttachmentOwner(adminId), null, [stage('secret.wav', wav)])
  const waitFor = async (check: () => boolean, label: string) => {
    for (const started = Date.now(); !check(); await new Promise((resolve) => setTimeout(resolve, 50))) {
      if (Date.now() - started > 20000) throw new Error(`timed out: ${label}`)
    }
  }

  await t.test('probe, background index, cover thumbnail and re-probe after a replacement', async () => {
    const probed = await audio.probeStoredAudioFile(mp3)
    assert.ok(probed.duration! > 0.2 && probed.duration! < 0.6, String(probed.duration))
    assert.equal(probed.codec, 'mp3')
    assert.deepEqual([probed.title, probed.artist, probed.album, probed.albumArtist, probed.genre, probed.trackNumber, probed.year, probed.hasCover],
      ['Snow Song', 'Aurora', 'ÉTÉ Winter', 'Various', 'Rock', 3, 2024, true])
    assert.equal((await audio.probeStoredAudioFile(wav)).hasCover, false)

    audio.startFileStoreAudioIndexing()
    await waitFor(() => [plain, snow, rain].every((entry) => audio.getStoredFileAudioMeta(entry.id)?.status === 'ready'), 'index')
    assert.equal(audio.getStoredFileAudioMeta(rain.id)?.codec, 'flac')

    const cover = await getFileThumbnail(me, snow, storedFilePath(me, snow.id))
    assert.ok(cover.endsWith('.webp') && fs.statSync(cover).size > 0)
    await assert.rejects(getFileThumbnail(me, plain, storedFilePath(me, plain.id)), status(404))

    files.upload(me, ost.id, [stage('snow.mp3', mp3Again)], false, { id: snow.id })
    assert.equal(audio.getStoredFileAudioMeta(snow.id), null, 'a replaced blob drops its old tags at once')
    await waitFor(() => audio.getStoredFileAudioMeta(snow.id)?.title === 'Snow Song Two', 'reprobe')
    files.upload(me, ost.id, [stage('snow.mp3', mp3)], false, { id: snow.id })
    await waitFor(() => audio.getStoredFileAudioMeta(snow.id)?.title === 'Snow Song', 'reprobe back')
  })

  await t.test('private chat attachments never reach indexing, mounts, listings or metadata', async () => {
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM stored_file_audio_meta WHERE file_id = ?').get(secret.id) as { n: number }).n, 0)
    assert.equal(audio.getStoredFileAudioMeta(secret.id), null)
    assert.throws(() => audio.addAudioMount(secret.id), status(404))
    db.prepare("INSERT INTO stored_file_audio_meta (file_id, status, has_cover, search_text, probed_at) VALUES (?, 'ready', 0, 'secret', datetime('now'))").run(secret.id)
    assert.equal(audio.getStoredFileAudioMeta(secret.id), null, 'even a stray row stays hidden')
    db.prepare('DELETE FROM stored_file_audio_meta WHERE file_id = ?').run(secret.id)
    const listed = audio.listAudioTracks({ folderId: music.id, limit: 200 })
    assert.ok(!listed.tracks.some((track) => track.id === secret.id))
  })

  await t.test('mounts, subfolder counts, sorting and search by name, path and tags', () => {
    const gone = files.createFolder(me, null, 'Gone')
    audio.addAudioMount(music.id)
    audio.addAudioMount(gone.id)
    assert.deepEqual(audio.addAudioMount(music.id).map((mount) => mount.folderId).sort(), [gone.id, music.id].sort())
    files.delete(me, [gone.id])
    const mounts = audio.listAudioMounts()
    assert.deepEqual(mounts.map((mount) => [mount.path, mount.audioCount, mount.pendingCount]), [['/음악', 3, 0]])

    const all = audio.listAudioTracks({ folderId: music.id })
    assert.deepEqual(all.subfolders.map((folder) => [folder.name, folder.audioCount]), [['OST', 2]])
    assert.equal(all.total, 3)
    assert.deepEqual(audio.listAudioTracks({ folderId: music.id, recursive: false }).tracks.map((track) => track.name), ['plain.wav'])
    assert.deepEqual(audio.listAudioTracks({ folderId: music.id, sort: 'duration' }).tracks.map((track) => track.name), ['plain.wav', 'snow.mp3', 'rain.flac'])
    assert.deepEqual(audio.listAudioTracks({ folderId: music.id, sort: 'artist', direction: 'desc' }).tracks.map((track) => track.name), ['rain.flac', 'snow.mp3', 'plain.wav'], 'untagged last')

    const names = (q: string, extra: Partial<Parameters<typeof audio.listAudioTracks>[0]> = {}) => {
      const listing = audio.listAudioTracks({ folderId: music.id, q, ...extra })
      assert.equal(listing.total, listing.tracks.length, q)
      return listing.tracks.map((track) => track.name)
    }
    assert.deepEqual(names('PLAIN'), ['plain.wav'], 'file name')
    assert.deepEqual(names('disc2'), ['rain.flac'], 'folder path')
    assert.deepEqual(names('ost'), ['rain.flac', 'snow.mp3'])
    assert.deepEqual(names('snow song'), ['snow.mp3'], 'title')
    assert.deepEqual(names('zed'), ['rain.flac'], 'artist')
    assert.deepEqual(names('weather'), ['rain.flac'], 'album')
    assert.deepEqual(names('various'), ['snow.mp3'], 'album artist')
    assert.deepEqual(names('ambient'), ['rain.flac'], 'genre')
    assert.deepEqual(names('été'), ['snow.mp3'], 'non-ASCII tags compare in lower case')
    assert.deepEqual(names('ost aurora'), ['snow.mp3'], 'folder + artist')
    assert.deepEqual(names('disc2 aurora'), [])
    assert.deepEqual(names('rock', { sort: 'size' }), ['snow.mp3'], 'entry orders join tags when searching')
    assert.deepEqual(names('rain', { ext: '.wav' }), [])
    const paged = audio.listAudioTracks({ folderId: music.id, q: 'ost', limit: 1, offset: 1 })
    assert.deepEqual([paged.tracks.map((track) => track.name), paged.total], [['snow.mp3'], null])
  })

  await t.test('whole store (no folder): root files and every shared folder, filters, private attachments, index plans and MCP list_files', async (tt) => {
    const [top] = files.upload(me, null, [stage('top.wav', wav)])
    const [trashed] = files.upload(me, null, [stage('trashed.wav', wav)])
    files.delete(me, [trashed.id])
    await waitFor(() => audio.listAllAudioTracks({}).pendingCount === 0, 'index the root file')

    const whole = audio.listAllAudioTracks({ limit: 200 })
    assert.deepEqual(whole.tracks.map((track) => [track.name, track.folderPath]), [
      ['new.mp3', '이어올리기/a'], ['plain.wav', '음악'], ['rain.flac', '음악/OST/Disc2'], ['snow.mp3', '음악/OST'],
      ['top.wav', ''], ['x.mp3', '이어올리기/a'], ['노래.mp3', '이어올리기/a'],
    ], 'root files and every live shared folder; trashed files and private attachments stay out')
    assert.equal(whole.tracks.find((track) => track.id === top.id)?.parentId, null)
    assert.ok(!whole.tracks.some((track) => track.id === secret.id || track.id === trashed.id))
    assert.deepEqual([whole.total, whole.pendingCount], [7, 0])
    assert.deepEqual(whole.subfolders.map((folder) => [folder.name, folder.audioCount]), [['음악', 3], ['이어올리기', 3]], 'top-level folders with audio')
    assert.equal('folder' in whole || 'breadcrumbs' in whole, false)

    const names = (extra: Parameters<typeof audio.listAllAudioTracks>[0]) => audio.listAllAudioTracks(extra).tracks.map((track) => track.name)
    assert.deepEqual(names({ recursive: false }), ['top.wav'], 'root files only')
    assert.deepEqual(names({ q: 'ost' }), ['rain.flac', 'snow.mp3'], 'folder path from the root')
    assert.deepEqual(names({ q: '음악 aurora' }), ['snow.mp3'], 'path + tag')
    assert.deepEqual(names({ q: 'zed' }), ['rain.flac'], 'tag')
    assert.deepEqual(names({ q: 'secret' }), [])
    assert.deepEqual(names({ ext: '.flac' }), ['rain.flac'])
    // Probed-metadata filters match ready rows only (the x/new/노래 .mp3 uploads are text and failed probing).
    assert.deepEqual(names({ codec: ' FLAC ' }), ['rain.flac'])
    assert.deepEqual(names({ minDuration: 0.45 }), ['rain.flac'])
    assert.deepEqual(names({ maxDuration: 0.25 }), ['plain.wav', 'top.wav'])
    assert.deepEqual(names({ minDuration: 0.25, maxDuration: 0.45, channels: 1 }), ['snow.mp3'])
    assert.deepEqual(names({ channels: 2 }), [])
    assert.deepEqual(names({ minSampleRate: 44100, codec: 'pcm_s16le' }), ['plain.wav', 'top.wav'])
    assert.deepEqual(names({ minSampleRate: 48001 }), [])
    assert.equal(audio.listAllAudioTracks({ codec: 'flac' }).total, 1, 'counts use the same filters')
    for (const bad of [{ minDuration: 1, maxDuration: 0.5 }, { minDuration: -1 }, { maxDuration: 0 }, { channels: 0 }, { channels: 1.5 }, { minSampleRate: 0 }, { codec: ' ' }, { codec: 'x'.repeat(33) }]) {
      assert.throws(() => audio.listAllAudioTracks(bad), status(400), JSON.stringify(bad))
    }
    const paged = audio.listAllAudioTracks({ q: 'ost', limit: 1, offset: 1 })
    assert.deepEqual([paged.tracks.map((track) => track.name), paged.total, paged.subfolders], [['snow.mp3'], null, []])

    // Every entry lookup seeks an index; the root (NULL parent) must not fall back to a scan.
    const prepared: string[] = []
    const prepare = db.prepare.bind(db)
    const spy = tt.mock.method(db, 'prepare', (sql: string) => { prepared.push(sql); return prepare(sql) })
    audio.listAllAudioTracks({})
    audio.listAllAudioTracks({ q: 'ost', ext: '.mp3' })
    spy.mock.restore()
    const plans = prepared.map((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all({ folderId: null, limit: 50, offset: 0, q0: 'ost', ext: '.mp3' }) as Array<{ detail: string }>).map((row) => row.detail))
    const details = plans.flat()
    assert.ok(details.some((detail) => /SEARCH f USING INDEX idx_stored_files_shared_folders \(parent_id=\?\)/.test(detail)), details.join('\n'))
    assert.ok(details.some((detail) => /SEARCH e USING INDEX idx_stored_files_shared_parent \(parent_id=\? AND deleted_at=\?\)/.test(detail)), details.join('\n'))
    assert.ok(!details.some((detail) => /^SCAN (e|f)\b/.test(detail)), details.join('\n'))

    const { createMcpServer } = await import('../src/mcp/server')
    const { ALL_MCP_HTTP_SCOPES } = await import('../src/mcp/context')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    const mcp = createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', requester: { accountId: adminId, accountType: 'admin' } })
    const client = new Client({ name: 'file-audio-test', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    tt.after(async () => { await client.close(); await mcp.close() })
    const call = async (args: Record<string, unknown>) => {
      const reply = await client.callTool({ name: 'list_files', arguments: { media: 'audio', ...args } }) as { isError?: boolean; content: Array<{ text: string }> }
      assert.equal(reply.isError, undefined, reply.content[0]?.text)
      return JSON.parse(reply.content[0].text) as {
        tracks: Array<{ id: string; name: string; folderPath: string; audio: Record<string, unknown> | null }>
        subfolders: unknown[]; subfolders_omitted?: number
        total: number | null; limit: number; hasMore: boolean; nextOffset: number | null
      }
    }
    for (const args of [{}, { parent_id: null }]) {
      const listed = await call({ ...args, query: 'snow' })
      assert.deepEqual([listed.tracks.map((track) => [track.name, track.folderPath]), listed.total], [[['snow.mp3', '음악/OST']], 1], JSON.stringify(args))
      assert.deepEqual([listed.limit, listed.hasMore, listed.nextOffset], [50, false, null])
      const track = listed.tracks[0]
      assert.equal(track.id, snow.id)
      const meta = audio.getStoredFileAudioMeta(snow.id)!
      assert.deepEqual(track.audio, {
        duration: meta.duration, title: 'Snow Song', artist: 'Aurora', album: 'ÉTÉ Winter', trackNumber: 3, channels: 1, sampleRate: meta.sampleRate, codec: 'mp3',
      })
    }
    assert.deepEqual((await call({ codec: 'flac', min_duration: 0.45, channels: 1, min_sample_rate: 8000 })).tracks.map((track) => track.name), ['rain.flac'])
    const rejected = async (args: Record<string, unknown>) => {
      const reply = await client.callTool({ name: 'list_files', arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
      return reply.isError === true ? reply.content[0]?.text : null
    }
    assert.match(await rejected({ media: 'audio', min_duration: 2, max_duration: 1 }) ?? '', /최소 길이/)
    assert.match(await rejected({ codec: 'flac' }) ?? '', /media: "audio"/)
    const info = await client.callTool({ name: 'get_file_info', arguments: { file_id: snow.id } }) as { content: Array<{ text: string }> }
    assert.equal(JSON.parse(info.content[0].text).audio_meta.codec, 'mp3')
    for (const offset of [0, 1, 2, 3]) {
      const page = await call({ parent_id: music.id, limit: 1, offset })
      assert.deepEqual([page.total, page.tracks.length, page.limit, page.hasMore, page.nextOffset],
        [offset ? null : 3, offset < 3 ? 1 : 0, 1, offset < 2, offset < 2 ? offset + 1 : null])
    }
    assert.deepEqual((await call({ parent_id: music.id, query: 'snow' })).tracks.map((track) => track.folderPath), ['OST'], 'a folder keeps paths below it')
    await audio.stopFileStoreAudioIndexing()
    const albums = files.createFolder(me, null, 'albums')
    const paths = Array.from({ length: 31 }, (_, index) => `album-${index}/track.wav`)
    files.upload(me, albums.id, paths.map(() => stage('track.wav', wav)), false, undefined, paths)
    const page = await call({ parent_id: albums.id })
    assert.deepEqual([page.subfolders.length, page.subfolders_omitted, page.tracks[0].audio], [30, 1, null])
    assert.equal(audio.listAudioTracks({ folderId: albums.id }).subfolders.length, 31)
  })

  await t.test('POST /api/graph-workflows/input-media/file: sign-in, read right, private files and input checks', async () => {
    const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
    const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
    const account = (name: string, keys: string[]) => {
      const group = AuthPermissionGroup.createCustomGroup({ name, permissionKeys: keys })
      const id = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES (?, 'unused', 'guest')").run(name).lastInsertRowid)
      AuthPermissionGroup.addAccountMembership(group.id, id)
      return id
    }
    const readerId = account('reader', ['content.read'])
    const attacherId = account('attacher', ['files.attach'])
    invalidateConfiguredAuthCache()

    const express = (await import('express')).default
    const { registerAppRoutes } = await import('../src/startup/registerAppRoutes')
    const app = express()
    const sessions = new Map<string, Record<string, unknown>>()
    app.use(express.json())
    app.use((req, _res, next) => {
      const id = Number(req.header('x-test-account')) || undefined
      const sid = `test-${id ?? 'anonymous'}`
      if (!sessions.has(sid)) sessions.set(sid, { authenticated: Boolean(id), accountId: id, accountType: id === adminId ? 'admin' : id ? 'guest' : undefined })
      Object.assign(req, { sessionID: sid, session: sessions.get(sid) })
      next()
    })
    const pass = (_req: unknown, _res: unknown, next: () => void) => next()
    registerAppRoutes(app, { uploadsDir: path.join(root, 'uploads'), tempDir: path.join(root, 'temp'), saveDir: path.join(root, 'save'), mcpLimiter: pass, readOnlyLimiter: pass, uploadLimiter: pass })
    const server = http.createServer(app)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    t.after(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }))
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
    const post = async (fileId: unknown, accountId?: number, query = '') => {
      const response = await fetch(`${origin}/api/graph-workflows/input-media/file${query}`, {
        method: 'POST', body: JSON.stringify({ file_id: fileId }),
        headers: { 'Content-Type': 'application/json', ...(accountId ? { 'x-test-account': String(accountId) } : {}) },
      })
      const text = await response.text()
      return { status: response.status, text, json: () => JSON.parse(text) }
    }

    for (const query of ['', '?publicWorkflow=1']) {
      assert.equal((await post(plain.id, undefined, query)).status, 401, query)
      assert.equal((await post(plain.id, attacherId, query)).status, 403, query)
    }
    const [own] = files.upload(chatAttachmentOwner(readerId), null, [stage('mine.wav', wav)])
    assert.equal((await post(own.id, readerId)).status, 404, 'a private attachment, even the caller\'s own')
    const memo = files.writeText(me, null, 'memo.txt', 'not audio')
    for (const bad of [memo.id, music.id, 'not-an-id']) assert.equal((await post(bad, readerId)).status, 400, String(bad))

    const created = await post(plain.id, readerId)
    assert.equal(created.status, 201, created.text)
    const service = await import('../src/services/audio/audioService')
    const candidate = service.getAudioCandidate(created.json().data.audio_candidate_id)
    assert.equal(service.getAudioProjectInfo(service.getAudioGroupInfo(candidate.group_id).project_id).name, '워크플로 입력')
  })
})
