import './support/testTemp'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import Database from 'better-sqlite3'

/**
 * Audio workspace, phase 1: audio.db, the content-hash store, its lifecycle (soft delete, retention purge to the
 * RecycleBin, restore re-attach, orphan sweep, verification, backup), the /api/audio permissions and the MCP tools.
 */
test('audio workspace: store, lifecycle, routes and MCP tools', { timeout: 180000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-audio-store-'))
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
  const audioDb = audioDbModule.initializeAudioDb()
  t.after(async () => {
    auth.close()
    user.closeUserSettingsDb()
    audioDbModule.closeAudioDb()
    main.closeDatabase()
    await new Promise<void>(async (resolve) => (await import('../src/utils/logger')).logger.close(resolve))
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.ok(path.basename(root).startsWith('conai-audio-store-'))
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  const { ensureAudioSchema } = await import('../src/database/audioSchema')
  const service = await import('../src/services/audio/audioService')
  const store = await import('../src/services/audio/audioStore')
  const maintenance = await import('../src/services/audio/audioMaintenance')
  const { validateAudioLabel, audioExportFileName, AudioLabelError } = await import('../src/services/audio/audioNaming')
  const { RECYCLE_BIN_PATH, readRecycleBinOrigins } = await import('../src/utils/recycleBin')

  // Small real audio files made with the bundled ffmpeg.
  const ffmpeg = createRequire(__filename)('ffmpeg-static') as string
  const fixtures = path.join(root, 'fixtures')
  fs.mkdirSync(fixtures, { recursive: true })
  const tone = (name: string, frequency: number) => {
    const target = path.join(fixtures, name)
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${frequency}:duration=0.4`, '-ac', '1', '-ar', '22050', target])
    return target
  }
  const toneA = tone('a.wav', 440)
  const toneB = tone('b.wav', 660)
  const toneC = tone('c.flac', 880)
  const notAudio = path.join(fixtures, 'fake.wav')
  fs.writeFileSync(notAudio, 'this is not audio at all')
  const staged = (source: string) => {
    const copy = path.join(fixtures, `staged-${Math.random().toString(36).slice(2)}${path.extname(source)}`)
    fs.copyFileSync(source, copy)
    return copy
  }
  const storeFiles = () => {
    const found: string[] = []
    const walk = (dir: string) => { if (!fs.existsSync(dir)) return; for (const entry of fs.readdirSync(dir, { withFileTypes: true })) { const full = path.join(dir, entry.name); if (entry.isDirectory()) walk(full); else found.push(full) } }
    walk(store.AUDIO_STORE_DIR)
    return found
  }
  const binNames = () => fs.existsSync(RECYCLE_BIN_PATH) ? fs.readdirSync(RECYCLE_BIN_PATH).filter((name) => fs.statSync(path.join(RECYCLE_BIN_PATH, name)).isFile()) : []

  await t.test('schema is idempotent and lives in its own audio.db', () => {
    ensureAudioSchema(audioDb)
    ensureAudioSchema(audioDb)
    const tables = (audioDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((row) => row.name)
    for (const table of ['audio_projects', 'audio_groups', 'audio_files', 'audio_candidates', 'audio_group_comments', 'audio_settings', 'audio_purged_files']) {
      assert.ok(tables.includes(table), table)
    }
    assert.equal(path.basename(audioDb.name), 'audio.db')
    assert.equal(audioDb.pragma('foreign_keys', { simple: true }), 1)
  })

  await t.test('label rules match the original naming.py vectors', () => {
    const vectors = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'audio-naming-vectors.json'), 'utf8')) as {
      filenames: Array<{ label: string; index: number; count: number; format: string; filename: string }>
      labels: Array<{ label: string; valid: string | null; error: string | null }>
    }
    for (const vector of vectors.filenames) {
      assert.equal(audioExportFileName(vector.label, vector.index, vector.count, vector.format), vector.filename, JSON.stringify(vector))
    }
    for (const vector of vectors.labels) {
      if (vector.error === null) {
        assert.equal(validateAudioLabel(vector.label), vector.valid, vector.label)
      } else {
        assert.throws(() => validateAudioLabel(vector.label), (error: unknown) => error instanceof AudioLabelError && error.message === vector.error, vector.label)
      }
    }
  })

  const project = service.createAudioProject({ name: '게임 A', description: '던전' }, null)
  const other = service.createAudioProject({ name: '게임 B' }, null)

  await t.test('a project has exactly one inbox that cannot be deleted or labelled', async () => {
    assert.ok(project.inbox_group_id)
    const groups = service.listAudioGroups(project.id).items
    assert.deepEqual(groups.map((group) => [group.name, group.is_inbox, group.label]), [[service.AUDIO_INBOX_GROUP_NAME, true, null]])
    await assert.rejects(service.deleteAudioGroup(project.inbox_group_id!), /지울 수 없어/)
    assert.throws(() => service.updateAudioGroup(project.inbox_group_id!, { label: 'x_[00]' }), /파일명을 붙일 수 없어/)
    assert.throws(() => audioDb.prepare("INSERT INTO audio_groups (id, project_id, name, label, is_inbox, created_at, updated_at) VALUES ('x', ?, 'second', NULL, 1, 'a', 'a')").run(project.id), /UNIQUE/)
    assert.throws(() => service.createAudioProject({ name: '게임 a' }, null), /이미 있어/)
  })

  const snow = service.createAudioGroup(project.id, { name: '발자국 · 눈', label: 'footstep_snow_[00]', description: 'soft footstep on snow' })
  const stone = service.createAudioGroup(project.id, { name: '발자국 · 돌', label: 'footstep_stone_[00]' })
  const otherGroup = service.createAudioGroup(other.id, { name: 'UI', label: 'ui_click_[00]', description: 'ÜBER Wind' })
  assert.deepEqual(service.searchAudioGroups({ search: '발자국' }).items.map(group => group.id), service.listAudioGroups(project.id, { search: '발자국' }).items.map(group => group.id))
  assert.ok(service.searchAudioGroups({ search: 'UI' }).items.some(group => group.id === otherGroup.id), 'workspace search includes another project')
  assert.ok(service.searchAudioGroups({ search: 'über' }).items.some(group => group.id === otherGroup.id), 'Unicode case folding stays compatible with the original search')

  await t.test('directory pages are bounded, ordered and validate continuation inputs', () => {
    const expectedProjects = (audioDb.prepare('SELECT id FROM audio_projects ORDER BY created_at, id').all() as Array<{ id: string }>).map((row) => row.id)
    const firstPage = service.listAudioProjects({ limit: 1 })
    assert.deepEqual(firstPage.items.map((row) => row.id), expectedProjects.slice(0, 1))
    assert.equal(firstPage.has_more, true)
    assert.equal(firstPage.next_cursor, '1')
    assert.deepEqual(service.listAudioProjects({ limit: 1, cursor: firstPage.next_cursor }).items.map((row) => row.id), expectedProjects.slice(1, 2))
    const expectedGroups = (audioDb.prepare('SELECT id FROM audio_groups WHERE project_id = ? ORDER BY is_inbox DESC, created_at, id').all(project.id) as Array<{ id: string }>).map((row) => row.id)
    const groups = service.listAudioGroups(project.id, { limit: 1 })
    assert.deepEqual(groups.items.map((row) => row.id), expectedGroups.slice(0, 1))
    assert.equal(groups.has_more, true)
    assert.deepEqual(service.listAudioGroups(project.id, { limit: 2, cursor: groups.next_cursor }).items.map((row) => row.id), expectedGroups.slice(1))
    const end = service.listAudioGroups(project.id, { offset: expectedGroups.length })
    assert.deepEqual(end.items, [])
    assert.equal(end.next_cursor, null)
    assert.equal(end.has_more, false)
    for (const options of [{ limit: 0 }, { limit: 201 }, { offset: -1 }, { cursor: 'bad' }, { cursor: '1.5' }]) {
      assert.throws(() => service.listAudioProjects(options), service.AudioServiceError)
      assert.throws(() => service.searchAudioGroups(options), service.AudioServiceError)
    }
    assert.throws(() => service.listAudioCandidates('missing'), /찾을 수 없어/)
    audioDb.transaction(() => {
      const insert = audioDb.prepare('INSERT INTO audio_projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
      for (let index = 0; index < 205; index += 1) insert.run(`page-${index}`, `page-${index}`, '2020-01-01', '2020-01-01')
      const bounded = service.listAudioProjects()
      assert.equal(bounded.items.length, 200)
      assert.equal(bounded.has_more, true)
      assert.equal(bounded.next_cursor, '200')
      audioDb.prepare("DELETE FROM audio_projects WHERE id LIKE 'page-%'").run()
      const insertGroup = audioDb.prepare('INSERT INTO audio_groups (id, project_id, name, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      for (let index = 0; index < 205; index += 1) insertGroup.run(`page-${index}`, project.id, `page-${index}`, `page-${index}_[00]`, '2020-01-01', '2020-01-01')
      assert.equal(service.listAudioGroups(project.id).items.length, 200)
      assert.equal(service.searchAudioGroups({ search: 'page-' }).items.length, 200)
      const all = service.searchAudioGroups({ search: 'page-', cursor: '200' })
      assert.equal(all.items.length, 5)
      assert.equal(all.has_more, false)
      audioDb.prepare("DELETE FROM audio_groups WHERE id LIKE 'page-%'").run()
    })()
  })

  await t.test('group labels are validated and unique per project, case-insensitively', () => {
    assert.throws(() => service.createAudioGroup(project.id, { name: 'bad', label: 'bad.wav' }), AudioLabelError)
    assert.throws(() => service.createAudioGroup(project.id, { name: 'dup', label: 'FOOTSTEP_SNOW_[00]' }), /이미 있어/)
    assert.ok(service.createAudioGroup(other.id, { name: 'same label elsewhere', label: 'footstep_snow_[00]' }))
  })

  let first!: Awaited<ReturnType<typeof service.importAudioUpload>>
  let second!: Awaited<ReturnType<typeof service.importAudioUpload>>
  await t.test('ingest stores each content once and rejects files without audio', async () => {
    first = await service.importAudioUpload({ groupId: snow.id }, staged(toneA), 'step one.wav', null)
    second = await service.importAudioUpload({ groupId: snow.id }, staged(toneA), 'step one again.wav', null)
    assert.equal(first.file_hash, second.file_hash)
    assert.notEqual(first.id, second.id)
    assert.equal(storeFiles().length, 1)
    assert.equal(first.origin, 'uploaded')
    assert.equal(first.name, 'step one')
    assert.equal(first.file.channels, 1)
    assert.equal(first.file.sample_rate, 22050)
    assert.ok(first.file.duration! > 0.3 && first.file.duration! < 0.5)
    assert.equal(storeFiles()[0], store.audioBlobPath(first.file_hash, 'wav'))

    const fake = staged(notAudio)
    await assert.rejects(service.importAudioUpload({ groupId: snow.id }, fake, 'fake.wav', null), store.AudioStoreError)
    assert.equal(fs.existsSync(fake), false, 'a rejected staged file is removed')
    const text = staged(notAudio)
    await assert.rejects(service.importAudioUpload({ groupId: snow.id }, text, 'notes.txt', null), /지원하지 않는/)
    assert.equal(storeFiles().length, 1)

    const collisionHash = await store.sha256File(toneB)
    const occupied = store.audioBlobPath(collisionHash, 'wav')
    fs.mkdirSync(path.dirname(occupied), { recursive: true })
    fs.copyFileSync(toneA, occupied)
    try {
      await assert.rejects(service.importAudioUpload({ groupId: snow.id }, staged(toneB), 'occupied.wav', null),
        (error: unknown) => error instanceof store.AudioStoreError && error.status === 409)
      assert.equal(store.getAudioFile(collisionHash), null)
      assert.deepEqual(fs.readFileSync(occupied), fs.readFileSync(toneA))
    } finally { fs.unlinkSync(occupied) }

    const inboxed = await service.importAudioUpload({ projectId: project.id }, staged(toneC), 'flac take.flac', null)
    assert.equal(inboxed.group_id, project.inbox_group_id)
    assert.equal(inboxed.file.ext, 'flac')
    assert.equal(store.isAudioStorePath(storeFiles()[0]), true)
  })

  await t.test('candidates move only inside their project', () => {
    assert.throws(() => service.moveAudioCandidates([first.id], otherGroup.id), /다른 프로젝트/)
    assert.deepEqual(service.moveAudioCandidates([first.id], stone.id), { moved: 1, group_id: stone.id })
    assert.equal(service.getAudioCandidate(first.id).group_id, stone.id)
    service.moveAudioCandidates([first.id], snow.id)
  })

  await t.test('soft delete hides a candidate until it is restored', () => {
    assert.deepEqual(service.deleteAudioCandidates([second.id]), { deleted: 1 })
    assert.deepEqual(service.listAudioCandidates(snow.id).items.map((item) => item.id), [first.id])
    assert.deepEqual(service.listAudioCandidates(snow.id, { deleted: 'only' }).items.map((item) => item.id), [second.id])
    assert.deepEqual(service.restoreAudioCandidates([second.id]), { restored: 1 })
    assert.equal(service.listAudioCandidates(snow.id).total, 2)
  })

  await t.test('permanent release cannot remove a reused sound while its new upload finishes', async (t) => {
    const { settingsService } = await import('../src/services/settingsService')
    const protection = settingsService.loadSettings().general.deleteProtection
    settingsService.updateGeneralSettings({ deleteProtection: { ...protection, enabled: false } })
    t.after(() => { settingsService.updateGeneralSettings({ deleteProtection: protection }) })
    const oldGroup = service.createAudioGroup(project.id, { name: 'release race', label: 'release_[00]' })
    const newGroup = service.createAudioGroup(project.id, { name: 'reused sound', label: 'reused_[00]' })
    const source = tone('release.wav', 1234)
    const old = await service.importAudioUpload({ groupId: oldGroup.id }, staged(source), 'old.wav', null)
    const incoming = staged(source)
    let cleaning!: () => void, finish!: () => void
    const started = new Promise<void>(resolve => { cleaning = resolve })
    const gate = new Promise<void>(resolve => { finish = resolve })
    const rm = fs.promises.rm
    t.mock.method(fs.promises, 'rm', async (...[file, options]: Parameters<typeof rm>) => {
      if (file === incoming) { cleaning(); await gate }
      return rm(file, options)
    })
    const importing = service.importAudioUpload({ groupId: newGroup.id }, incoming, 'reused.wav', null)
    let released: number
    try {
      await started
      released = (await service.deleteAudioGroup(oldGroup.id)).released
    } finally { finish() }
    const reused = await importing
    assert.equal(released, 0)
    assert.equal(reused.file_hash, old.file_hash)
    assert.deepEqual(fs.readFileSync(store.audioBlobPath(reused.file_hash, 'wav')), fs.readFileSync(source))
    await service.deleteAudioGroup(newGroup.id)
  })

  await t.test('comments use the original optimistic revision lock', () => {
    const comment = service.createAudioGroupComment(snow.id, { text: '좀 더 묵직하게' }, null)
    assert.equal(comment.revision, 1)
    assert.throws(() => service.setAudioGroupCommentStatus(snow.id, comment.id, { status: 'completed', expected_revision: 2 }), /변경됐습니다/)
    const done = service.setAudioGroupCommentStatus(snow.id, comment.id, { status: 'completed', expected_revision: 1, completion_note: '4개 추가' })
    assert.equal(done.status, 'completed')
    assert.equal(done.revision, 2)
    assert.equal(done.completion_note, '4개 추가')
    const edited = service.updateAudioGroupComment(snow.id, comment.id, { text: '조금 더 짧게' })
    assert.equal(edited.status, 'pending')
    assert.equal(edited.revision, 3)
    assert.equal(service.listAudioGroups(project.id, { filter: 'pending_comments' }).items.map((group) => group.id).join(), snow.id)
    assert.throws(() => service.updateAudioGroupComment(stone.id, comment.id, { text: 'x' }), /이 그룹의 코멘트가 아니야/)
  })

  await t.test('page counts do not multiply candidates by comments and exclude deleted reviews', () => {
    audioDb.transaction(() => {
      const group = service.createAudioGroup(other.id, { name: 'count fixture', label: 'count_fixture_[00]' })
      const insert = audioDb.prepare(`INSERT INTO audio_candidates (id, group_id, file_hash, origin, name, review, created_at, updated_at, deleted_at)
        VALUES (?, ?, ?, 'uploaded', 'count', ?, '2020-01-01', '2020-01-01', ?)`)
      for (const [id, review, deleted] of [['pending', 'pending', null], ['selected', 'selected', null], ['rejected', 'rejected', null], ['deleted', 'selected', '2020-01-02']]) {
        insert.run(`count-${id}`, group.id, first.file_hash, review, deleted)
      }
      service.createAudioGroupComment(group.id, { text: 'pending' }, null)
      for (let index = 0; index < 2; index += 1) {
        const comment = service.createAudioGroupComment(group.id, { text: 'completed' }, null)
        service.setAudioGroupCommentStatus(group.id, comment.id, { status: 'completed', expected_revision: comment.revision })
      }
      const row = service.listAudioGroups(other.id, { search: 'count fixture', limit: 1 }).items[0]
      assert.deepEqual(
        [row.candidate_count, row.selected_count, row.pending_review_count, row.comment_count, row.pending_comment_count, row.completed_comment_count],
        [3, 1, 1, 3, 1, 2],
      )
      for (const filter of ['unselected', 'has_comments', 'pending_comments', 'completed_comments']) {
        assert.equal(service.searchAudioGroups({ search: 'count fixture', filter, limit: 1 }).items.length, filter === 'unselected' ? 0 : 1)
      }
      const listed = service.listAudioProjects().items.find((entry) => entry.id === other.id)!
      const actual = audioDb.prepare(`SELECT count(*) AS n FROM audio_candidates c JOIN audio_groups g ON g.id = c.group_id
        WHERE g.project_id = ? AND c.deleted_at IS NULL`).get(other.id) as { n: number }
      assert.equal(listed.candidate_count, actual.n)
      assert.equal(listed.group_count, service.getAudioProject(other.id).group_count)
      audioDb.prepare('DELETE FROM audio_groups WHERE id = ?').run(group.id)
    })()
  })

  await t.test('retention purge keeps shared blobs, recycles unused ones, and a RecycleBin restore brings them back', async () => {
    // Two candidates share toneA: purging one keeps the file.
    service.deleteAudioCandidates([second.id])
    const future = new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
    assert.equal((await maintenance.purgeAudioTombstones({ retentionDays: 0, now: future })).purgedCandidates, 0, 'retention off purges nothing')
    let purge = await maintenance.purgeAudioTombstones({ retentionDays: 1, now: future })
    assert.equal(purge.purgedCandidates, 1)
    assert.equal(purge.released, 0)
    assert.ok(fs.existsSync(store.audioBlobPath(first.file_hash, 'wav')))

    // A candidate alone on its blob: purge moves the file to the RecycleBin with an `audio` origin.
    const lone = await service.importAudioUpload({ groupId: stone.id }, staged(toneB), 'lone.wav', null)
    service.setAudioCandidateReview(lone.id, { review: 'selected', notes: 'keep' }, { kind: 'user', accountId: null })
    service.deleteAudioCandidates([lone.id])
    const before = new Set(binNames())
    purge = await maintenance.purgeAudioTombstones({ retentionDays: 1, now: future })
    assert.equal(purge.purgedCandidates, 1)
    assert.equal(purge.recycled, 1)
    assert.equal(store.getAudioFile(lone.file_hash), null)
    assert.equal(fs.existsSync(store.audioBlobPath(lone.file_hash, 'wav')), false)
    const binName = binNames().find((name) => !before.has(name))!
    assert.ok(binName)
    assert.equal(readRecycleBinOrigins([binName]).get(binName)?.source, 'audio')

    const { SystemFolderService } = await import('../src/services/systemFolderService')
    const canonical = store.audioBlobPath(lone.file_hash, 'wav')
    fs.copyFileSync(toneA, canonical)
    const collision = await SystemFolderService.restore([binName], 'rename')
    assert.equal(collision.failed.length, 0)
    assert.ok(collision.done[0].warning, 'file-only recovery is not a successful re-attachment')
    const recovered = collision.done[0].restoredTo!
    assert.deepEqual(fs.readFileSync(recovered), fs.readFileSync(toneB), 'different bytes at the canonical name cannot discard the restored sound')
    assert.deepEqual(fs.readFileSync(canonical), fs.readFileSync(toneA))
    assert.equal(store.getAudioFile(lone.file_hash), null)

    const { deleteFile } = await import('../src/utils/recycleBin')
    const retry = await deleteFile(recovered, true, 'audio')
    fs.copyFileSync(toneB, canonical)
    const restored = await SystemFolderService.restore([path.basename(retry!)], 'fail')
    assert.equal(restored.failed.length, 0, JSON.stringify(restored.failed))
    assert.equal(restored.done[0].warning, undefined)
    assert.equal(restored.done[0].restoredTo, canonical, 'identical bytes are reattached at the existing name')
    assert.equal(fs.existsSync(recovered), false)
    const alternateSpelling = `${canonical.slice(0, -3)}WAV`
    fs.renameSync(canonical, alternateSpelling)
    assert.equal((await maintenance.reattachAudioFile(alternateSpelling)).path, canonical)
    fs.utimesSync(canonical, new Date(0), new Date(0))
    await maintenance.sweepAudioOrphans({ dryRun: false })
    assert.deepEqual(fs.readFileSync(canonical), fs.readFileSync(toneB), 'on a case-insensitive volume these spellings are the same file')
    const back = service.getAudioCandidate(lone.id)
    assert.equal(back.deleted_at, null)
    assert.equal(back.review, 'selected')
    assert.equal(back.notes, 'keep')
    assert.ok(back.adopted_at && back.confirmed_at && back.reviewed_by === 'user', 'the adoption stays confirmed')
    assert.equal(back.group_id, stone.id)
    assert.ok(store.getAudioFile(lone.file_hash))
    assert.equal((audioDb.prepare('SELECT count(*) AS n FROM audio_purged_files').get() as { n: number }).n, 0)
  })

  await t.test('deleting a group releases its unused blobs; a restore lands in the project inbox', async () => {
    const temp = service.createAudioGroup(project.id, { name: 'temp', label: 'temp_[00]' })
    const only = await service.importAudioUpload({ groupId: temp.id }, staged(toneB), 'temp take.wav', null)
    // toneB is also used by `lone` in another group: deleting this group must keep the file.
    assert.equal((await service.deleteAudioGroup(temp.id)).released, 0)
    assert.ok(store.getAudioFile(only.file_hash))
    service.deleteAudioCandidates([service.listAudioCandidates(stone.id).items.find((item) => item.file_hash === only.file_hash)!.id])
    const temp2 = service.createAudioGroup(project.id, { name: 'temp2', label: 'temp2_[00]' })
    const solo = await service.importAudioUpload({ groupId: temp2.id }, staged(tone('d.wav', 990)), 'solo.wav', null)
    const before = new Set(binNames())
    assert.equal((await service.deleteAudioGroup(temp2.id)).released, 1)
    const binName = binNames().find((name) => !before.has(name))!
    const { SystemFolderService } = await import('../src/services/systemFolderService')
    await SystemFolderService.restore([binName], 'fail')
    const back = service.getAudioCandidate(solo.id)
    assert.equal(back.group_id, project.inbox_group_id, 'the group is gone, so the project inbox takes it')
  })

  await t.test('orphan sweep: stray files go to the RecycleBin, unreferenced blobs are released', async () => {
    const stray = path.join(store.AUDIO_STORE_DIR, 'ab', 'cd', 'stray.wav')
    fs.mkdirSync(path.dirname(stray), { recursive: true })
    fs.copyFileSync(toneA, stray)
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(stray, old, old)
    const unused = await service.importAudioUpload({ groupId: snow.id }, staged(tone('e.wav', 1200)), 'unused.wav', null)
    audioDb.prepare('DELETE FROM audio_candidates WHERE id = ?').run(unused.id)
    // A blob registered moments ago may still be waiting for its candidate row: the grace period keeps it.
    assert.equal((await maintenance.sweepAudioOrphans({ dryRun: true })).unreferencedBlobs, 0)
    audioDb.prepare('UPDATE audio_files SET created_at = ? WHERE hash = ?').run(old.toISOString(), unused.file_hash)

    const dry = await maintenance.sweepAudioOrphans({ dryRun: true })
    assert.equal(dry.orphanFiles, 1)
    assert.equal(dry.unreferencedBlobs, 1)
    assert.ok(fs.existsSync(stray))
    const { runMediaOrphanCleanup } = await import('../src/services/maintenance/mediaOrphanCleanupService')
    const preview = await runMediaOrphanCleanup({ dryRun: true, sweepThumbnails: false, sweepTemp: false })
    assert.equal(preview.audio.orphanFiles, 1, 'the library cleanup preview reports audio separately')
    assert.equal(preview.audio.unreferencedBlobs, 1)

    const real = await maintenance.sweepAudioOrphans({ dryRun: false })
    assert.equal(real.orphanFiles, 1)
    assert.equal(real.releasedBlobs, 1)
    assert.equal(fs.existsSync(stray), false)
    assert.equal(store.getAudioFile(unused.file_hash), null)
    assert.equal((await maintenance.sweepAudioOrphans({ dryRun: true })).orphanFiles, 0)
  })

  await t.test('verification reports missing and changed blobs without touching rows', async () => {
    const victim = await service.importAudioUpload({ groupId: snow.id }, staged(tone('f.wav', 1500)), 'victim.wav', null)
    fs.rmSync(store.audioBlobPath(victim.file_hash, 'wav'))
    const report = await maintenance.verifyAudioFiles()
    assert.equal(report.missing, 1)
    assert.deepEqual(report.issues.map((issue) => issue.hash), [victim.file_hash])
    assert.ok(store.getAudioFile(victim.file_hash), 'rows stay')
    const { FileVerificationService } = await import('../src/services/fileVerificationService')
    const result = await FileVerificationService.verifyAllFiles({ verificationType: 'test' })
    assert.equal(result.audio?.missing, 1)
    service.deleteAudioCandidates([victim.id])
  })

  await t.test('database backup and stats include audio.db', async () => {
    const { resolveDefaultBackupSources } = await import('../src/services/maintenance/databaseBackupService')
    const { readDatabaseStats } = await import('../src/services/maintenance/databaseStatsService')
    assert.ok((await resolveDefaultBackupSources()).some((source) => source.fileName === 'audio.db'))
    assert.ok((await readDatabaseStats()).databases.some((entry) => entry.fileName === 'audio.db' && entry.pageCount > 0))
  })

  await t.test('order reads join the live queue without writing, also nested and inside a transaction', async () => {
    const orders = await import('../src/services/audio/audioOrders')
    const { readWithAudioQueue } = await import('../src/services/audio/audioOrderStatus')
    const { GenerationQueueModel } = await import('../src/models/GenerationQueue')
    const userDb = user.getUserSettingsDb()
    const queueCount = () => (userDb.prepare('SELECT count(*) AS n FROM generation_queue_jobs').get() as { n: number }).n
    const readsProject = service.createAudioProject({ name: '읽기 전용' }, null)
    const group = service.createAudioGroup(readsProject.id, { name: '읽기', label: 'reads' })
    const jobId = GenerationQueueModel.create({ service_type: 'comfyui', request_payload: { prompt_data: {} }, request_summary: 'read test' })
    const at = new Date().toISOString()
    audioDb.prepare(`INSERT INTO audio_orders (id, request_scope, request_key, request_hash, group_id, workflow_id, text, seconds, count, base_seed, created_at)
      VALUES ('reads-order', 'test', 'reads-key-0001', 'h', ?, 1, 'wind', 1, 2, 1, ?)`).run(group.id, at)
    audioDb.prepare(`INSERT INTO audio_order_jobs (order_id, idx, seed, attempt, job_id, status_cache, updated_at)
      VALUES ('reads-order', 0, 1, 1, ?, 'queued', ?), ('reads-order', 1, 2, 1, NULL, 'pending', ?)`).run(jobId, at, at)
    const rows = () => audioDb.prepare("SELECT * FROM audio_order_jobs WHERE order_id = 'reads-order' ORDER BY idx").all()
    const before = { rows: rows(), queued: queueCount() }

    for (const status of ['queued', 'running', 'completed']) {
      userDb.prepare('UPDATE generation_queue_jobs SET status = ? WHERE id = ?').run(status, jobId)
      assert.deepEqual(orders.getAudioOrder('reads-order').jobs.map((job) => job.status), [status, 'pending'])
      assert.deepEqual(orders.listAudioOrders({ groupId: group.id }).items[0].jobs.map((job) => job.status), [status, 'pending'])
      assert.equal(orders.listAudioHistory(readsProject.id).counts.active, 1)
      assert.deepEqual({ rows: rows(), queued: queueCount() }, before, 'a read neither queues a pending row nor rewrites the order')
    }

    const liveStatus = () => readWithAudioQueue(() => audioDbModule.getAudioDb().prepare('SELECT status FROM audio_queue.generation_queue_jobs WHERE id = ?').pluck().get(jobId))
    assert.equal(readWithAudioQueue(() => liveStatus()), 'completed')
    audioDb.transaction(() => {
      assert.equal(liveStatus(), 'completed')
      assert.equal(readWithAudioQueue(() => liveStatus()), 'completed')
      assert.equal(service.listAudioWork(readsProject.id).summary.active_orders, 1)
    })()
    assert.equal(liveStatus(), 'completed')

    // The writer never has user.db attached, so another user.db writer cannot hold up an audio write.
    assert.equal(audioDbModule.getAudioDb(), audioDb)
    assert.ok(!(audioDb.pragma('database_list') as Array<{ name: string }>).some((entry) => entry.name === 'audio_queue'))
    assert.throws(() => readWithAudioQueue(() => audioDbModule.getAudioDb().prepare('DELETE FROM audio_orders').run()), /readonly/)
    assert.equal(audioDbModule.getAudioDb(), audioDb, 'a failed read hands the writer back')
    const locker = new Database(userDb.name)
    audioDb.pragma('busy_timeout = 0')
    try {
      locker.exec('BEGIN IMMEDIATE')
      audioDb.transaction(() => {
        audioDb.prepare("UPDATE audio_orders SET text = 'rain' WHERE id = 'reads-order'").run()
        assert.equal(orders.listAudioHistory(readsProject.id).items[0].text, 'wind', 'a read inside a write sees committed data')
      }).immediate()
      assert.equal(orders.listAudioHistory(readsProject.id).items[0].text, 'rain')
    } finally {
      locker.close()
      audioDb.pragma('busy_timeout = 60000')
    }

    audioDb.prepare('DELETE FROM audio_projects WHERE id = ?').run(readsProject.id)
    userDb.prepare('DELETE FROM generation_queue_jobs WHERE id = ?').run(jobId)
  })

  await t.test('a queue job that runs before its order row was linked is still bound to the order', async () => {
    const orders = await import('../src/services/audio/audioOrders')
    const { enqueueGenerationJobs } = await import('../src/services/generation-queue/queueEnqueue')
    const bindProject = service.createAudioProject({ name: '연결 복구' }, null)
    const group = service.createAudioGroup(bindProject.id, { name: '연결', label: 'bind' })
    const at = new Date().toISOString()
    audioDb.prepare(`INSERT INTO audio_orders (id, request_scope, request_key, request_hash, group_id, workflow_id, text, seconds, count, base_seed, created_at)
      VALUES ('bind-order', 'test', 'bind-key-0001', 'h', ?, 1, 'wind', 1, 1, 1, ?)`).run(group.id, at)
    audioDb.prepare("INSERT INTO audio_order_jobs (order_id, idx, seed, attempt, status_cache, updated_at) VALUES ('bind-order', 0, 1, 2, 'pending', ?)").run(at)
    const enqueue = (attempt: number, scope: string) => enqueueGenerationJobs({
      service_type: 'comfyui', request_summary: 'bind test',
      request_payload: { prompt_data: {}, __conaiAudioOrder: { order_id: 'bind-order', idx: 0, attempt } },
    }, { idempotency: { scope, key: `audio:bind-order:0:${attempt}`, requestHash: 'h' } }).jobIds[0]
    const jobIds = { forged: enqueue(2, 'someone-else'), stale: enqueue(1, orders.AUDIO_ORDER_QUEUE_SCOPE), real: enqueue(2, orders.AUDIO_ORDER_QUEUE_SCOPE) }

    assert.equal(orders.findAudioOrderJobByQueueJob(jobIds.forged), null, 'a payload marker alone does not claim an order')
    assert.equal(orders.findAudioOrderJobByQueueJob(jobIds.stale), null, 'an earlier attempt does not take the row')
    const bound = orders.findAudioOrderJobByQueueJob(jobIds.real)
    assert.deepEqual([bound?.order.id, bound?.row.job_id, bound?.row.status_cache], ['bind-order', jobIds.real, 'queued'])
    assert.deepEqual(orders.getAudioOrder('bind-order').job_ids, [jobIds.real])

    audioDb.prepare('DELETE FROM audio_projects WHERE id = ?').run(bindProject.id)
    for (const id of Object.values(jobIds)) user.getUserSettingsDb().prepare('DELETE FROM generation_queue_jobs WHERE id = ?').run(id)
  })

  // ---------------------------------------------------------------- HTTP routes and permissions
  const { invalidateConfiguredAuthCache } = await import('../src/services/auth/sessionAccess')
  const { AuthPermissionGroup } = await import('../src/models/AuthPermissionGroup')
  const adminId = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('admin-audio', 'unused', 'admin')").run().lastInsertRowid)
  auth.prepare("INSERT INTO auth_account_group_memberships (account_id, group_id) SELECT ?, id FROM auth_permission_groups WHERE group_key = 'admin'").run(adminId)
  const listenerGroup = AuthPermissionGroup.createCustomGroup({ name: 'audio-listener', permissionKeys: ['content.read'] })
  const listenerId = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('listener', 'unused', 'guest')").run().lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(listenerGroup.id, listenerId)
  const imageGroup = AuthPermissionGroup.createCustomGroup({ name: 'no-rights', permissionKeys: [] })
  const imageOnlyId = Number(auth.prepare("INSERT INTO auth_accounts (username, password_hash, account_type) VALUES ('imageonly', 'unused', 'guest')").run().lastInsertRowid)
  AuthPermissionGroup.addAccountMembership(imageGroup.id, imageOnlyId)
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
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const call = async (url: string, accountId?: number, init: RequestInit = {}) => {
    const response = await fetch(origin + url, { ...init, headers: { ...(accountId ? { 'x-test-account': String(accountId) } : {}), ...(init.body && !(init.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...(init.headers ?? {}) } })
    const buffer = Buffer.from(await response.arrayBuffer())
    return { status: response.status, headers: response.headers, buffer, json: () => JSON.parse(buffer.toString('utf8')) }
  }

  await t.test('/api/audio: the read right reads, edit writes, everyone else is refused', async () => {
    assert.equal((await call('/api/audio/projects')).status, 401)
    assert.equal((await call('/api/audio/projects', imageOnlyId)).status, 403)
    const projectPage = await call('/api/audio/projects?limit=1', listenerId)
    assert.equal(projectPage.status, 200)
    assert.equal(projectPage.json().data.items.length, 1)
    assert.equal(projectPage.json().data.has_more, true)
    const groupPage = (await call(`/api/audio/projects/${project.id}/groups?limit=1`, listenerId)).json().data
    assert.equal(groupPage.items.length, 1)
    assert.equal(groupPage.next_cursor, '1')
    assert.equal((await call('/api/audio/groups?search=%C3%BCber&limit=1', listenerId)).json().data.items[0].id, otherGroup.id)
    assert.equal((await call('/api/audio/projects?limit=201', listenerId)).status, 400)
    assert.equal((await call(`/api/audio/groups/${snow.id}/candidates`, listenerId)).json().data.total >= 1, true)
    assert.equal((await call('/api/audio/projects', listenerId, { method: 'POST', body: JSON.stringify({ name: 'nope' }) })).status, 403)
    assert.equal((await call(`/api/audio/candidates/${first.id}/review`, listenerId, { method: 'PATCH', body: JSON.stringify({ review: 'selected' }) })).status, 403)
    const reviewed = await call(`/api/audio/candidates/${first.id}/review`, adminId, { method: 'PATCH', body: JSON.stringify({ review: 'rejected', notes: '너무 가벼움' }) })
    assert.equal(reviewed.status, 200)
    assert.equal(reviewed.json().data.review, 'rejected')
    assert.equal((await call('/api/audio/projects', adminId, { method: 'POST', body: JSON.stringify({ name: '' }) })).status, 400)
  })

  await t.test('review board: AI adoption waits for a person, one adopted take, undo, comments across tasks', async () => {
    const { McpServer } = await import('@modelcontextprotocol/server')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    const { registerAudioTools } = await import('../src/mcp/tools/audioTools')
    const mcp = new McpServer({ name: 'audio-review', version: '1' })
    registerAudioTools(mcp, { scopes: ['read', 'organize'], source: 'http', requester: { accountId: adminId, accountType: 'admin' } })
    const client = new Client({ name: 'audio-review', version: '1' })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
    const ai = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
      return reply.isError ? null : JSON.parse(reply.content[0].text)
    }
    const send = async (method: string, url: string, body: unknown, status = 200) => {
      const reply = await call(`/api/audio${url}`, adminId, { method, body: JSON.stringify(body) })
      assert.equal(reply.status, status, reply.buffer.toString())
      return reply.json().data
    }
    const board = async (query = '') => (await call(`/api/audio/review-board?project_id=${sounds.id}${query}`, listenerId)).json().data
    const sounds = service.createAudioProject({ name: 'review board' }, null)
    const tasks = ['one', 'two', 'three'].map((name) => service.createAudioGroup(sounds.id, { name, label: `${name}_[00]` }))
    const insert = audioDb.prepare(`INSERT INTO audio_candidates (id, group_id, file_hash, origin, name, created_at, updated_at) VALUES (?, ?, ?, 'uploaded', ?, ?, ?)`)
    tasks.forEach((task, index) => {
      for (const take of ['a', 'b']) insert.run(`${task.name}-${take}`, task.id, first.file_hash, take, `2026-01-0${index + 1}T00:00:0${take === 'a' ? 0 : 1}.000Z`, '2026-01-01T00:00:00.000Z')
    })
    const revision = (id: string) => service.getAudioCandidate(id).revision
    const state = (id: string) => { const { review, adopted_at, confirmed_at, confirmed_by_account_id, reviewed_by, review_reason } = service.getAudioCandidate(id); return { review, adopted_at, confirmed_at, confirmed_by_account_id, reviewed_by, review_reason } }
    try {
      const pending = revision('one-a')
      const adopted = await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: pending, review: 'selected', reason: '어택이 선명함' })
      assert.deepEqual([adopted.confirmed, adopted.reviewed_by, adopted.review_reason, Boolean(adopted.adopted_at)], [false, 'ai', '어택이 선명함', true])
      assert.equal(await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: pending, review: 'rejected' }), null, 'a stale revision is refused')

      const confirmed = await send('POST', '/review-board/confirm', { confirmed: true, items: [
        { candidate_id: 'one-a', revision: adopted.revision }, { candidate_id: 'one-b', revision: revision('one-b') }, { candidate_id: 'two-a', revision: 'old' }, { candidate_id: 'gone', revision: 'x' },
      ] })
      assert.deepEqual(confirmed.updated.map((item: { candidate_id: string }) => item.candidate_id), ['one-a'])
      assert.deepEqual(confirmed.skipped.map((item: { reason: string }) => item.reason), ['not_selected', 'changed', 'missing'])
      assert.equal(state('one-a').confirmed_by_account_id, adminId)
      assert.equal(await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: adopted.revision, review: 'rejected' }), null, 'confirming changes the revision')

      // Saving a memo or adopting again as an AI keeps the confirmation; an AI change drops it.
      const kept = state('one-a')
      await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: revision('one-a'), notes: 'memo' })
      await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: revision('one-a'), review: 'selected' })
      assert.deepEqual(state('one-a'), kept)
      await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: revision('one-a'), review: 'pending' })
      assert.deepEqual([state('one-a').confirmed_at, state('one-a').adopted_at], [null, null])
      await ai('set_audio_candidate_review', { candidate_id: 'one-a', expected_revision: revision('one-a'), review: 'selected', reason: '다시' })

      const before = [state('one-a'), state('one-b')]
      await send('POST', `/groups/${tasks[0].id}/adopt`, { candidate_id: 'one-b', revision: pending }, 409)
      const swap = await send('POST', `/groups/${tasks[0].id}/adopt`, { candidate_id: 'one-b', revision: revision('one-b') })
      assert.deepEqual([state('one-a').review, state('one-b').review, Boolean(state('one-b').confirmed_at)], ['rejected', 'selected', true])
      assert.equal(swap.changed.length, 2)
      await send('POST', '/candidates/review-undo', { items: [swap.changed[0], { ...swap.changed[1], revision: 'old' }] }, 409)
      assert.equal(state('one-a').review, 'rejected', 'a refused undo changes nothing')
      await send('POST', '/candidates/review-undo', { items: swap.changed })
      assert.deepEqual([state('one-a'), state('one-b')], before)
      await send('POST', '/candidates/review-undo', { items: [{ candidate_id: 'one-a', revision: revision('one-a') }] }, 409)

      // A page-assistant action counts as an AI; any other source is refused.
      await send('PATCH', '/candidates/two-a/review', { review: 'selected', source: 'robot' }, 400)
      await send('PATCH', '/candidates/two-a/review', { review: 'selected', source: 'assistant' })
      assert.deepEqual([state('two-a').reviewed_by, state('two-a').confirmed_at], ['ai', null])
      await send('PATCH', '/candidates/three-b/review', { review: 'selected' })
      assert.ok(state('three-b').confirmed_at, 'a person adopting also confirms')

      const page = await board('&limit=1')
      assert.deepEqual([page.items[0].group_id, page.items[0].take.id, page.items[0].take_count, page.counts], [tasks[1].id, 'two-a', 2, { unconfirmed: 2, all: 3, pending_comments: 0 }])
      await send('POST', '/review-board/confirm', { confirmed: true, items: page.items[0].selected.map((take: { id: string; revision: string }) => ({ candidate_id: take.id, revision: take.revision })) })
      const next = await board(`&limit=1&cursor=${page.next_cursor}`)
      assert.deepEqual([next.items.map((item: { group_id: string }) => item.group_id), next.next_cursor], [[tasks[0].id], null], 'confirming a row does not skip the next')
      const day = async (from: string, to: string) => (await board(`&state=all&from=${from}&to=${to}`)).items.map((item: { group_name: string }) => item.group_name)
      assert.deepEqual(await day('2026-01-02T00:00:00.000Z', '2026-01-03T00:00:01.000Z'), ['two'], 'from is included, to is not')
      const all = await board('&state=all')
      assert.deepEqual(all.items.map((item: { group_name: string }) => item.group_name), ['three', 'two', 'one'])
      audioDb.prepare("UPDATE audio_candidates SET adopted_at = NULL WHERE id = 'three-b'").run()
      const byAdoption = await board('&state=all&date_basis=adopted&limit=2')
      const undated = await board(`&state=all&date_basis=adopted&limit=2&cursor=${byAdoption.next_cursor}`)
      assert.deepEqual([undated.items.map((item: { date: string | null }) => item.date), undated.items[0].group_name], [[null], 'three'], 'unknown adoption dates come last')
      assert.equal((await board('&state=all&date_basis=adopted&from=2020-01-01T00:00:00.000Z')).items.length, 2)

      await send('POST', `/groups/${tasks[0].id}/comments`, { text: 'wrong take', candidate_id: 'two-a' }, 404)
      const about = await send('POST', `/groups/${tasks[0].id}/comments`, { text: '꼬리를 짧게', candidate_id: 'one-b', position_seconds: 0.2 }, 201)
      await send('POST', `/groups/${tasks[1].id}/comments`, { text: '더 낮게' }, 201)
      const open = await ai('list_audio_group_comments', { project_id: sounds.id, status: 'pending', limit: 1 })
      assert.deepEqual([open.total, open.items[0].id, open.items[0].group_name, open.items[0].position_seconds, open.items[0].author_kind], [2, about.id, 'one', 0.2, 'user'])
      const rest = await ai('list_audio_group_comments', { project_id: sounds.id, status: 'pending', limit: 1, cursor: open.next_cursor })
      assert.deepEqual([rest.items.map((item: { text: string }) => item.text), rest.next_cursor], [['더 낮게'], null])
      const done = await ai('set_audio_group_comment_status', { group_id: tasks[0].id, comment_id: about.id, status: 'completed', expected_revision: about.revision, completion_note: '0.3초로 줄임' })
      assert.deepEqual([done.completed_by, done.completion_note], ['ai', '0.3초로 줄임'])
      const listed = (await call(`/api/audio/comments?project_id=${sounds.id}`, listenerId)).json().data
      assert.deepEqual([listed.counts, listed.items.map((item: { status: string }) => item.status), listed.items[1].candidate.id], [{ pending: 1, completed: 1 }, ['pending', 'completed'], 'one-b'])
      const reopened = await send('PATCH', `/groups/${tasks[0].id}/comments/${about.id}/status`, { status: 'pending', expected_revision: done.revision })
      assert.deepEqual([reopened.completion_note, reopened.completed_at, reopened.completed_by], ['', null, null])
      await ai('move_audio_candidates', { candidate_ids: ['one-b'], group_id: tasks[2].id })
      assert.deepEqual(service.listAudioGroupComments(tasks[2].id).map((comment) => comment.id), [about.id], 'a comment follows its take')
      const projects = (await call('/api/audio/review-board/projects', listenerId)).json().data
      assert.deepEqual(projects.find((item: { id: string }) => item.id === sounds.id), { id: sounds.id, name: 'review board', unconfirmed: 1, pending_comments: 2 })

      // An audio.db from before confirmation existed: its adoptions count as confirmed, with no known adoption time.
      const Database = (await import('better-sqlite3')).default
      const old = new Database(':memory:')
      ensureAudioSchema(old)
      for (const column of ['adopted_at', 'confirmed_at', 'confirmed_by_account_id', 'reviewed_by', 'review_reason', 'review_prev_json']) old.exec(`ALTER TABLE audio_candidates DROP COLUMN ${column}`)
      old.pragma('foreign_keys = OFF')
      const row = old.prepare("INSERT INTO audio_candidates (id, group_id, file_hash, origin, name, review, created_at, updated_at) VALUES (?, 'g', 'h', 'uploaded', 'x', ?, 'c', 'u')")
      row.run('old-selected', 'selected'); row.run('old-pending', 'pending')
      ensureAudioSchema(old)
      ensureAudioSchema(old)
      assert.deepEqual(old.prepare('SELECT id, adopted_at, confirmed_at, reviewed_by FROM audio_candidates ORDER BY id').all(), [
        { id: 'old-pending', adopted_at: null, confirmed_at: null, reviewed_by: null }, { id: 'old-selected', adopted_at: null, confirmed_at: 'u', reviewed_by: null },
      ])
      old.close()
    } finally {
      await client.close(); await mcp.close()
      audioDb.prepare('DELETE FROM audio_projects WHERE id = ?').run(sounds.id)
    }
  })

  await t.test('native audio directories preserve complete legacy arrays and opt into bounded pages', async () => {
    const fixture = service.createAudioProject({ name: 'HTTP directory compatibility' }, null)
    const projectIds = [fixture.id]
    try {
      audioDb.transaction(() => {
        const insertProject = audioDb.prepare('INSERT INTO audio_projects (id, name, created_at, updated_at) VALUES (?, ?, ?, ?)')
        const insertGroup = audioDb.prepare('INSERT INTO audio_groups (id, project_id, name, label, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        for (let index = 0; index < 205; index += 1) {
          const id = `http-page-project-${index}`
          projectIds.push(id)
          insertProject.run(id, id, '2020-01-01', '2020-01-01')
          insertGroup.run(`http-page-group-${index}`, fixture.id, `http-page-fixture-${index}`, `http-page-fixture-${index}_[00]`, '2020-01-01', '2020-01-01')
        }
      })()
      const ids = (sql: string, ...params: string[]) => (audioDb.prepare(sql).all(...params) as Array<{ id: string }>).map((row) => row.id)
      const cases = [
        { url: '/api/audio/projects', expected: ids('SELECT id FROM audio_projects ORDER BY created_at, id') },
        { url: `/api/audio/projects/${fixture.id}/groups`, expected: ids('SELECT id FROM audio_groups WHERE project_id = ? ORDER BY is_inbox DESC, created_at, id', fixture.id) },
        { url: '/api/audio/groups?search=http-page-fixture', expected: ids("SELECT id FROM audio_groups WHERE name LIKE 'http-page-fixture-%' ORDER BY is_inbox DESC, created_at, id") },
      ]
      for (const { url, expected } of cases) {
        const legacy = await call(url, listenerId)
        assert.equal(legacy.status, 200)
        assert.ok(Array.isArray(legacy.json().data), url)
        assert.ok(expected.length > 200)
        assert.deepEqual(legacy.json().data.map((row: { id: string }) => row.id), expected, url)
        for (const [query, limit, offset] of [['limit=1', 1, 0], ['offset=200', 200, 200], ['cursor=200', 200, 200]] as const) {
          const response = await call(`${url}${url.includes('?') ? '&' : '?'}${query}`, listenerId)
          assert.equal(response.status, 200)
          const page = response.json().data
          assert.equal(Array.isArray(page), false)
          assert.deepEqual(page.items.map((row: { id: string }) => row.id), expected.slice(offset, offset + limit))
          assert.equal(page.limit, limit)
          assert.equal(page.offset, offset)
          assert.equal(page.has_more, expected.length > offset + limit)
          assert.equal(page.next_cursor, page.has_more ? String(offset + limit) : null)
        }
        assert.equal((await call(`${url}${url.includes('?') ? '&' : '?'}cursor=`, listenerId)).status, 400)
      }
    } finally {
      audioDb.prepare('DELETE FROM audio_projects WHERE id IN (SELECT value FROM json_each(?))').run(JSON.stringify(projectIds))
    }
  })

  await t.test('upload, ranged playback and no static access to the store', async () => {
    const form = new FormData()
    form.append('files', new Blob([fs.readFileSync(toneC)], { type: 'audio/flac' }), '업로드 테이크.flac')
    form.append('files', new Blob([Buffer.from('nope')], { type: 'audio/wav' }), 'broken.wav')
    const uploaded = await call(`/api/audio/upload?groupId=${stone.id}`, adminId, { method: 'POST', body: form })
    assert.equal(uploaded.status, 201)
    const data = uploaded.json().data as { created: Array<{ id: string; name: string; file_hash: string }>; failed: Array<{ name: string }> }
    assert.equal(data.created.length, 1)
    assert.equal(data.created[0].name, '업로드 테이크')
    assert.deepEqual(data.failed.map((item) => item.name), ['broken.wav'])

    const whole = await call(`/api/audio/candidates/${data.created[0].id}/file`, listenerId)
    assert.equal(whole.status, 200)
    assert.equal(whole.headers.get('content-type'), 'audio/flac')
    assert.deepEqual(whole.buffer, fs.readFileSync(toneC))
    const ranged = await call(`/api/audio/candidates/${data.created[0].id}/file`, listenerId, { headers: { Range: 'bytes=0-9' } })
    assert.equal(ranged.status, 206)
    assert.equal(ranged.buffer.length, 10)
    assert.equal((await call(`/api/audio/candidates/${data.created[0].id}/file`, imageOnlyId)).status, 403)

    // Control: the same account can read an ordinary uploads file, so the 404s below come from the audio guard.
    fs.writeFileSync(path.join(root, 'uploads', 'control.txt'), 'ok')
    assert.equal((await call('/uploads/control.txt', adminId)).status, 200)
    const relative = path.relative(path.join(root, 'uploads'), store.audioBlobPath(data.created[0].file_hash, 'flac')).split(path.sep).join('/')
    for (const url of [`/uploads/${relative}`, `/uploads//${relative}`, `/uploads/${relative.replace('audio/', 'AUDIO/')}`, `/uploads/x/..%2F${relative}`]) {
      assert.equal((await call(url, adminId)).status, 404, url)
    }
  })

  await t.test('importing from the shared file store keeps the file and checks rights', async () => {
    const { FileStoreService, fileOwnerKey } = await import('../src/services/fileStoreService')
    const { ensureFileStoreDirectories, fileStoreIncoming } = await import('../src/services/fileStorePaths')
    ensureFileStoreDirectories()
    const incoming = path.join(fileStoreIncoming, 'upload-audio-test.part')
    fs.copyFileSync(toneB, incoming)
    const [entry] = FileStoreService.upload(fileOwnerKey(adminId), null, [{ path: incoming, originalname: 'from store.wav', size: fs.statSync(incoming).size } as never], true) as Array<{ id: string }>
    const imported = await call('/api/audio/import-file', adminId, { method: 'POST', body: JSON.stringify({ fileId: entry.id, projectId: project.id }) })
    assert.equal(imported.status, 201, imported.buffer.toString())
    assert.equal(imported.json().data.origin, 'imported')
    assert.equal(imported.json().data.group_id, project.inbox_group_id)
    assert.ok(FileStoreService.resolveFile(fileOwnerKey(adminId), entry.id), 'the stored file stays')
    // The listener cannot edit audio; even with edit rights another account's file id resolves to nothing.
    assert.equal((await call('/api/audio/import-file', listenerId, { method: 'POST', body: JSON.stringify({ fileId: entry.id, projectId: project.id }) })).status, 403)
  })

  await t.test('file-store imports hard-link the stored bytes, reuse the group\'s active take and accept .oga', async () => {
    const { FileStoreService, fileOwnerKey } = await import('../src/services/fileStoreService')
    const { ensureFileStoreDirectories, fileStoreIncoming, storedFilePath } = await import('../src/services/fileStorePaths')
    const { exportAudioCandidateFile, DEFAULT_AUDIO_EXPORT_OPTIONS } = await import('../src/services/audio/audioExport')
    ensureFileStoreDirectories()
    const owner = fileOwnerKey(adminId)
    const put = (source: string, name: string) => {
      const incoming = path.join(fileStoreIncoming, `link-${Math.random().toString(36).slice(2)}.part`)
      fs.copyFileSync(source, incoming)
      return (FileStoreService.upload(owner, null, [{ path: incoming, originalname: name, size: fs.statSync(incoming).size } as never], true) as Array<{ id: string }>)[0]
    }
    const inode = (file: string) => fs.statSync(file, { bigint: true }).ino
    const linked = service.createAudioGroup(other.id, { name: 'linked', label: 'linked_[00]' })
    const linkWav = tone('link.wav', 1700)
    const source = put(linkWav, 'link.wav')
    const original = storedFilePath(owner, source.id)
    const first = await service.importAudioFromFileStore({ groupId: linked.id }, owner, source.id, adminId)
    const blob = store.audioBlobPath(first.file_hash, 'wav')
    assert.equal(inode(blob), inode(original), 'same volume: a hard link, no second copy')
    assert.ok(fs.statSync(original).nlink >= 2)
    assert.deepEqual(first.provenance, { source: 'file-store', mode: 'link', file_id: source.id, original_name: 'link.wav' })

    // The same file again, and the same bytes under another file id: the group's active take comes back.
    const again = await service.importAudioFromFileStore({ groupId: linked.id }, owner, source.id, adminId)
    const twin = await service.importAudioFromFileStore({ groupId: linked.id }, owner, put(linkWav, 'twin.wav').id, adminId)
    assert.deepEqual([again.id, twin.id], [first.id, first.id])
    assert.equal(service.listAudioCandidates(linked.id).items.length, 1)
    const elsewhere = service.createAudioGroup(other.id, { name: 'elsewhere', label: 'elsewhere_[00]' })
    assert.notEqual((await service.importAudioFromFileStore({ groupId: elsewhere.id }, owner, source.id, adminId)).id, first.id, 'reuse is per group')
    service.deleteAudioCandidates([first.id])
    const fresh = await service.importAudioFromFileStore({ groupId: linked.id }, owner, source.id, adminId)
    assert.notEqual(fresh.id, first.id, 'a deleted take is not reused')

    // Releasing the audio blob removes only its link: the file-store original keeps its bytes.
    await service.deleteAudioGroup(elsewhere.id)
    assert.equal((await service.deleteAudioGroup(linked.id)).released, 1)
    assert.equal(fs.existsSync(blob), false)
    assert.ok(FileStoreService.resolveFile(owner, source.id))
    assert.equal(await store.sha256File(original), first.file_hash)

    const oga = path.join(fixtures, 'voice.oga')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=0.4', '-ac', '1', '-c:a', 'flac', '-f', 'ogg', oga])
    const voices = service.createAudioGroup(other.id, { name: 'voices', label: 'voices_[00]' })
    const voice = await service.importAudioFromFileStore({ groupId: voices.id }, owner, put(oga, 'voice.oga').id, adminId)
    assert.equal(store.getAudioFile(voice.file_hash)?.ext, 'oga')
    const exportDir = path.join(root, 'temp', 'oga-export')
    fs.mkdirSync(exportDir, { recursive: true })
    const exported = await exportAudioCandidateFile(voice.id, { ...DEFAULT_AUDIO_EXPORT_OPTIONS, format: 'wav', normalize: false, trim_silence: false }, exportDir, 'voice.wav')
    assert.notEqual(exported.branch, 'stored', 'an .oga take is converted, not passed through')
    assert.ok((await store.probeAudioFile(exported.path)).format.includes('wav'))
  })

  // ---------------------------------------------------------------- MCP tools
  await t.test('MCP: review and comments need edit, deletion needs delete, reading covers orders', async () => {
    const { createMcpServer } = await import('../src/mcp/server')
    const { ALL_MCP_HTTP_SCOPES } = await import('../src/mcp/context')
    const { Client } = await import('@modelcontextprotocol/client')
    const { InMemoryTransport } = await import('@modelcontextprotocol/client')
    const connectServer = async (mcp: ReturnType<typeof createMcpServer>) => {
      const client = new Client({ name: 'audio-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
      t.after(async () => { await client.close(); await mcp.close() })
      return client
    }
    const connect = (requester: { accountId: number; accountType: 'admin' | 'guest' }) =>
      connectServer(createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', requester }))
    const audioTools = async (client: Awaited<ReturnType<typeof connect>>) => (await client.listTools()).tools.map((tool) => tool.name).filter((name) => name.includes('audio')).sort()

    const listener = await connect({ accountId: listenerId, accountType: 'guest' })
    assert.deepEqual(await audioTools(listener), ['analyze_audio', 'cancel_audio_order', 'export_audio_selected', 'get_audio_candidate', 'get_audio_download', 'get_audio_order', 'list_audio_candidates', 'list_audio_folders', 'list_audio_group_comments', 'list_audio_groups', 'list_audio_projects', 'list_audio_workflows', 'order_audio', 'retry_audio_order_job', 'wait_audio_order'], 'reading covers ordering and exports')
    assert.deepEqual(await audioTools(await connect({ accountId: imageOnlyId, accountType: 'guest' })), [])
    const admin = await connect({ accountId: adminId, accountType: 'admin' })
    const adminTools = await audioTools(admin)
    assert.ok(adminTools.includes('import_audio') && adminTools.includes('set_audio_group_comment_status'))
    assert.ok(['set_audio_candidate_review', 'delete_audio_candidate', 'create_audio_group_comment', 'update_audio_group_comment', 'delete_audio_group_comment'].every((name) => adminTools.includes(name)))
    assert.deepEqual(adminTools.filter((name) => name.startsWith('delete_audio_')), ['delete_audio_candidate', 'delete_audio_folder', 'delete_audio_group', 'delete_audio_group_comment', 'delete_audio_project'], 'single-candidate and comment deletes check revisions')

    const listed = await listener.callTool({ name: 'list_audio_candidates', arguments: { group_id: snow.id } }) as { content: Array<{ text: string }> }
    assert.ok(JSON.parse(listed.content[0].text).candidates.every((candidate: Record<string, unknown>) => 'candidate_id' in candidate && !('composite_hash' in candidate)))
    // Without audio.edit the tool is not registered; calling it is a protocol error (-32602), not a tool result.
    await assert.rejects(listener.callTool({ name: 'create_audio_project', arguments: { name: 'x' } }), { code: -32602 })

    const dataUrl = `data:audio/wav;base64,${fs.readFileSync(tone('g.wav', 330)).toString('base64')}`
    const imported = await admin.callTool({ name: 'import_audio', arguments: { project_id: project.id, data_url: dataUrl, file_name: 'bot take.wav' } }) as { isError?: boolean; content: Array<{ text: string }> }
    assert.notEqual(imported.isError, true, imported.content[0]?.text)
    const summary = JSON.parse(imported.content[0].text)
    assert.equal(summary.group_id, project.inbox_group_id)
    assert.equal(summary.origin, 'imported')
    assert.equal(summary.review, 'pending')
    const invoke = async (name: string, args: Record<string, unknown>, client = admin) => {
      const response = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> }
      return { error: response.isError === true, text: response.content[0]?.text, data: response.isError ? null : JSON.parse(response.content[0].text) }
    }
    const projectPage = await invoke('list_audio_projects', { limit: 1 })
    assert.equal(projectPage.error, false, projectPage.text)
    assert.equal(projectPage.data.items.length, 1)
    assert.equal(projectPage.data.has_more, true)
    const nextProjects = await invoke('list_audio_projects', { limit: 1, cursor: projectPage.data.next_cursor })
    assert.notEqual(nextProjects.data.items[0].id, projectPage.data.items[0].id)
    const groupPage = await invoke('list_audio_groups', { project_id: project.id, limit: 1 })
    assert.equal(groupPage.error, false, groupPage.text)
    assert.equal(groupPage.data.items.length, 1)
    assert.equal(groupPage.data.next_cursor, '1')
    const searched = await invoke('list_audio_groups', { search: 'über', limit: 1 })
    assert.equal(searched.data.items[0].id, otherGroup.id)
    const bulk = service.createAudioGroup(project.id, { name: 'bulk', label: 'bulk_[00]', description: '눈'.repeat(300), prompt: 'snow', inputs: { lyrics: '가'.repeat(16000) } })
    const groups = (await invoke('list_audio_groups', { project_id: project.id, search: 'bulk' })).data
    assert.equal(groups.limit, 200)
    const group = groups.items[0]
    assert.deepEqual([group.id, group.name, group.candidate_count, group.description_excerpt, group.has_prompt], [bulk.id, bulk.name, 0, '눈'.repeat(160), true])
    for (const key of ['description', 'prompt', 'inputs']) assert.ok(!(key in group))
    assert.deepEqual((await invoke('list_audio_groups', { group_id: bulk.id })).data, bulk)
    for (const name of ['set_audio_candidate_review', 'delete_audio_candidate', 'create_audio_group_comment', 'update_audio_group_comment', 'delete_audio_group_comment']) {
      await assert.rejects(listener.callTool({ name, arguments: {} }), { code: -32602 }, name)
    }
    const { subscribeToRuntimeEvents } = await import('../src/services/runtime-events/runtimeEventBus')
    const changes: unknown[] = []
    const stopEvents = subscribeToRuntimeEvents((event) => { if (event.name === 'audio.changed') { assert.equal(event.topic, 'audio'); changes.push(event.payload) } })
    try {
      const notes = 'Use this take'.repeat(30)
      const reviewed = await invoke('set_audio_candidate_review', { candidate_id: summary.candidate_id, expected_revision: summary.revision, review: 'selected', notes })
      assert.equal(reviewed.error, false, reviewed.text)
      assert.equal(reviewed.data.review, 'selected')
      assert.equal(reviewed.data.notes, notes)
      const page = (await invoke('list_audio_candidates', { group_id: summary.group_id, review: 'selected' })).data
      assert.deepEqual([page.limit, page.offset, page.total], [50, 0, page.candidates.length])
      const take = page.candidates.find((item: { candidate_id: string }) => item.candidate_id === summary.candidate_id)
      const detail = (await invoke('get_audio_candidate', { candidate_id: summary.candidate_id })).data
      assert.deepEqual([take.has_notes, take.notes_excerpt, detail.notes], [true, notes.slice(0, 160), notes])
      for (const key of ['name', 'candidate_id', 'duration_seconds', 'review', 'revision']) assert.equal(take[key], detail[key])
      for (const key of ['provenance', 'edit', 'notes', 'audio_file_sha256', 'sample_rate', 'channels', 'size_bytes']) assert.ok(key in detail && !(key in take))
      assert.equal((await invoke('set_audio_candidate_review', { candidate_id: summary.candidate_id, expected_revision: summary.revision, review: 'rejected' })).error, true, 'stale review cannot overwrite the selected state')
      assert.equal((await invoke('delete_audio_candidate', { candidate_id: summary.candidate_id, expected_revision: summary.revision })).error, true, 'a changed review cannot be deleted with an old revision')
      assert.equal(service.getAudioCandidate(summary.candidate_id).deleted_at, null)
      const deleted = await invoke('delete_audio_candidate', { candidate_id: summary.candidate_id, expected_revision: reviewed.data.revision })
      assert.equal(deleted.error, false, deleted.text)
      assert.equal(deleted.data.deleted, 1)
      assert.equal((await invoke('set_audio_candidate_review', { candidate_id: summary.candidate_id, expected_revision: reviewed.data.revision, review: 'pending' })).error, true)
      assert.equal((await invoke('get_audio_download', { candidate_id: summary.candidate_id })).error, true, 'a deleted take has no download path')

      const created = await invoke('create_audio_group_comment', { group_id: summary.group_id, text: 'Please shorten the tail' })
      assert.equal(created.error, false, created.text)
      assert.equal(created.data.author_account_id, adminId)
      const args = { group_id: summary.group_id, comment_id: created.data.id, expected_revision: created.data.revision }
      const edited = await invoke('update_audio_group_comment', { ...args, text: 'Keep the tail' })
      assert.equal(edited.error, false, edited.text)
      assert.equal((await invoke('update_audio_group_comment', { ...args, text: 'Stale edit' })).error, true)
      assert.equal((await invoke('delete_audio_group_comment', args)).error, true, 'stale comment cannot be deleted')
      const completed = await invoke('set_audio_group_comment_status', { ...args, expected_revision: edited.data.revision, status: 'completed', completion_note: 'Kept' })
      assert.equal(completed.error, false, completed.text)
      const removed = await invoke('delete_audio_group_comment', { ...args, expected_revision: completed.data.revision })
      assert.equal(removed.error, false, removed.text)
      assert.equal(removed.data.deleted, true)
      assert.equal(changes.length, 6, 'only successful mutations publish refresh hints')
      assert.ok(changes.every((value) => (value as { group_id: string }).group_id === summary.group_id), 'refresh is scoped to the affected group')
    } finally { stopEvents() }

    const { registerAudioExportJobHandlers } = await import('../src/services/audio/audioExportJob')
    registerAudioExportJobHandlers()
    const insert = audioDb.prepare(`INSERT INTO audio_candidates (id, group_id, file_hash, origin, name, review, created_at, updated_at)
      VALUES (?, ?, ?, 'uploaded', 'take', 'selected', '2020-01-01', '2020-01-01')`)
    for (let index = 1; index <= 26; index++) insert.run(`bulk-${index}`, bulk.id, summary.audio_file_sha256)
    const { McpServer } = await import('@modelcontextprotocol/server')
    const { registerAudioTools } = await import('../src/mcp/tools/audioTools')
    const chatServer = new McpServer({ name: 'audio-chat', version: '1' })
    registerAudioTools(chatServer, { scopes: ['read'], source: 'llm-chat' })
    const chat = await connectServer(chatServer)
    assert.equal((await invoke('list_audio_groups', {}, chat)).data.limit, 25)
    const takes = (await invoke('list_audio_candidates', { group_id: bulk.id }, chat)).data
    assert.deepEqual([takes.limit, takes.candidates.length, takes.total], [20, 20, 26])
    assert.equal('notes_excerpt' in takes.candidates[0], false)
    assert.equal((await invoke('list_audio_candidates', { group_id: bulk.id, limit: 200, offset: 20 }, chat)).data.candidates.length, 6)

    const exported = await invoke('export_audio_selected', { project_id: project.id, audio_group_id: bulk.id, format: 'wav', normalize: false, trim_silence: false })
    assert.equal(exported.error, false, exported.text)
    const { manifest, status, count, size_bytes, download_path } = exported.data
    assert.deepEqual([status, count, manifest.count, manifest.files.length, manifest.files_omitted], ['completed', 26, 26, 25, 1])
    assert.equal(manifest.files[24].filename, 'bulk_25.wav')
    assert.ok(size_bytes > 0 && download_path)
    assert.equal(Object.keys(exported.data)[0], 'export_job_id')
    assert.equal(Object.keys(exported.data).at(-1), 'manifest')
  })

  await t.test('MCP: analyze_audio measures shared files and takes, with optional pictures', async () => {
    const { createMcpServer } = await import('../src/mcp/server')
    const { ALL_MCP_HTTP_SCOPES } = await import('../src/mcp/context')
    const { Client, InMemoryTransport } = await import('@modelcontextprotocol/client')
    const { McpServer } = await import('@modelcontextprotocol/server')
    const { registerAudioEditExportTools } = await import('../src/mcp/tools/audioEditExportTools')
    const { FileStoreService, fileOwnerKey, chatAttachmentOwner } = await import('../src/services/fileStoreService')
    const { ensureFileStoreDirectories, fileStoreIncoming } = await import('../src/services/fileStorePaths')
    const { runtimePaths } = await import('../src/config/runtimePaths')
    const { ChatProfileStore } = await import('../src/services/codex-chat/chatProfiles')
    ensureFileStoreDirectories()
    const owner = fileOwnerKey(adminId)
    const put = (fileOwner: string, source: string, name: string) => {
      const incoming = path.join(fileStoreIncoming, `analysis-${Math.random().toString(36).slice(2)}.part`)
      fs.copyFileSync(source, incoming)
      return (FileStoreService.upload(fileOwner, null, [{ path: incoming, originalname: name, size: fs.statSync(incoming).size } as never], true) as Array<{ id: string }>)[0]
    }
    // audio_check.py's self-test sound: 200 ms of silence, then a tone 20 dB too loud (0.7 s in all).
    const lateLoud = path.join(fixtures, 'late-loud.wav')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-af', 'adelay=200:all=1,volume=20dB', lateLoud])
    // 0.5 s of tone, then silence to 3 s: cut at 1 s the silent end must not read as a dead tail.
    const longTail = path.join(fixtures, 'long-tail.wav')
    execFileSync(ffmpeg, ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-af', 'apad=whole_dur=3', longTail])
    const shared = put(owner, lateLoud, 'late-loud.wav')
    const long = put(owner, longTail, 'long-tail.wav')
    const attachment = put(chatAttachmentOwner(adminId), lateLoud, 'private.wav')
    const notes = FileStoreService.writeText(owner, null, 'analysis-notes.txt', 'not audio', { create: true })
    const analysisProject = service.createAudioProject({ name: 'analysis' }, adminId)
    const take = await service.importAudioFromFileStore({ projectId: analysisProject.id }, owner, shared.id, adminId)

    const connect = async (mcp: InstanceType<typeof McpServer>) => {
      const client = new Client({ name: 'audio-analysis-test', version: '1' })
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
      await Promise.all([mcp.connect(serverTransport), client.connect(clientTransport)])
      t.after(async () => { await client.close(); await mcp.close() })
      return client
    }
    const admin = await connect(createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', requester: { accountId: adminId, accountType: 'admin' } }))
    const keyGroup = AuthPermissionGroup.createCustomGroup({ name: 'analysis-key', permissionKeys: ['content.read'] })
    const key = await connect(createMcpServer({ scopes: [...ALL_MCP_HTTP_SCOPES], source: 'http', keyId: 'analysis-key', keyGroup: keyGroup.group_key }))
    type Part = { type: string; text?: string; data?: string; mimeType?: string }
    const analyze = async (client: Awaited<ReturnType<typeof connect>>, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name: 'analyze_audio', arguments: args }) as { isError?: boolean; content: Part[] }
      const text = reply.content[0]?.text ?? ''
      return { error: reply.isError === true, text, report: reply.isError ? null : JSON.parse(text), images: reply.content.filter((part) => part.type === 'image') }
    }

    const started = Date.now()
    const byFile = await analyze(admin, { file_id: shared.id, window_seconds: 0.3 })
    t.diagnostic(`analyze_audio 0.7 s file: ${Date.now() - started} ms`)
    assert.equal(byFile.error, false, byFile.text)
    const report = byFile.report
    assert.deepEqual([report.source_kind, report.source_id, report.name, report.kind, report.truncated], ['file_store', shared.id, 'late-loud.wav', 'oneshot', false])
    assert.ok(Math.abs(report.analyzed_seconds - 0.7) < 0.02 && Math.abs(report.duration_s - 0.7) < 0.02, report.analyzed_seconds)
    assert.ok(report.leading_silence_ms > 190 && report.leading_silence_ms < 210, String(report.leading_silence_ms))
    for (const flag of ['LATE_ATTACK', 'CLIP_RISK', 'TOO_LONG']) assert.ok(report.flags.includes(flag), `${flag} in ${report.flags}`)
    assert.ok(report.true_peak_dbtp > -1 && report.sample_peak_dbfs > -1)
    assert.ok(Object.values(report.band_mean_db).every((value) => typeof value === 'number'), JSON.stringify(report.band_mean_db))
    assert.match(report.advisory, /listening/)
    assert.equal(byFile.images.length, 0, 'no pictures unless asked')

    const byKey = await analyze(key, { file_id: shared.id })
    assert.equal(byKey.error, false, byKey.text)
    assert.equal(byKey.report.leading_silence_ms, report.leading_silence_ms, 'an HTTP key with read rights analyses shared files')

    const tempEntries = () => fs.existsSync(runtimePaths.tempDir) ? fs.readdirSync(runtimePaths.tempDir).filter((name) => name.startsWith('audio-analysis-')) : []
    const visual = await analyze(admin, { candidate_id: take.id, include_visuals: true })
    assert.equal(visual.error, false, visual.text)
    assert.deepEqual([visual.report.source_kind, visual.report.source_id, visual.report.images], ['candidate', take.id, ['spectrogram', 'waveform']])
    assert.equal(visual.images.length, 2)
    assert.ok(visual.images.every((image) => image.mimeType === 'image/jpeg' && Buffer.from(image.data!, 'base64').subarray(0, 2).equals(Buffer.from([0xff, 0xd8]))))
    assert.deepEqual(tempEntries(), [], 'picture files are removed')

    const cut = await analyze(admin, { file_id: long.id, max_seconds: 1 })
    assert.equal(cut.error, false, cut.text)
    assert.deepEqual([cut.report.truncated, cut.report.analyzed_seconds], [true, 1])
    assert.ok(cut.report.duration_s > 2.9 && cut.report.trailing_silence_ms > 400, JSON.stringify(cut.report))
    assert.ok(!cut.report.flags.includes('DEAD_TAIL'), 'a cut analysis raises no end-edge flag')
    const whole = await analyze(admin, { file_id: long.id })
    assert.ok(whole.report.flags.includes('DEAD_TAIL') && !whole.report.truncated)
    const loopCut = await analyze(admin, { file_id: long.id, kind: 'loop', max_seconds: 1 })
    assert.ok(!loopCut.report.flags.some((flag: string) => ['LOOP_GAP', 'LOOP_LEVEL_STEP'].includes(flag)), loopCut.report.flags.join())

    for (const [args, message] of [
      [{ file_id: attachment.id }, /찾을 수 없어/],
      [{ file_id: notes.id }, /오디오 파일만/],
      [{ file_id: shared.id, candidate_id: take.id }, /하나만/],
    ] as const) {
      const refused = await analyze(admin, args)
      assert.equal(refused.error, true, JSON.stringify(args))
      assert.match(refused.text, message)
    }
    assert.equal((await analyze(key, { file_id: attachment.id })).error, true, 'a key never reaches a private attachment')

    // A chat whose profile does not see images still gets the numbers, without the pictures.
    const blind = ChatProfileStore.create({ name: 'Blind', engine: 'claude', mcpEnabled: true, mcpScopes: ['read'], visionEnabled: false })
    const chatServer = new McpServer({ name: 'audio-analysis-chat', version: '1' })
    registerAudioEditExportTools(chatServer, { scopes: ['read'], source: 'llm-chat', requester: { accountId: adminId, accountType: 'admin' }, chatContext: { threadId: 0, profileId: blind.id, kind: 'direct' } })
    const chat = await analyze(await connect(chatServer), { candidate_id: take.id, include_visuals: true })
    assert.equal(chat.error, false, chat.text)
    assert.equal(chat.images.length, 0)
    assert.match(chat.report.visuals_omitted_reason, /Image viewing is off/)
    assert.equal('images' in chat.report, false)
  })
})
