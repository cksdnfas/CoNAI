import './support/testTemp'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'

/** A dictionary with only what the library's sorting reads: tag categories, taxonomy groups, translations, one character. */
function writeDictionary(file: string) {
  const db = new Database(file)
  db.exec(`
    CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, display_name TEXT, category_code INTEGER, category_name TEXT, post_count INTEGER, is_deprecated INTEGER DEFAULT 0);
    CREATE TABLE tag_aliases (alias_normalized_name TEXT, target_tag_id INTEGER, status TEXT);
    CREATE TABLE tag_translations (tag_id INTEGER, locale TEXT, translated_name TEXT);
    CREATE TABLE taxonomy_nodes (id INTEGER PRIMARY KEY, node_key TEXT, node_type TEXT);
    CREATE TABLE taxonomy_tag_memberships (taxonomy_node_id INTEGER, tag_id INTEGER);
    CREATE TABLE characters (tag_id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, post_count INTEGER);
    CREATE TABLE copyrights (tag_id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, post_count INTEGER);
    CREATE TABLE character_copyright_links (character_tag_id INTEGER, copyright_tag_id INTEGER, confidence REAL, is_primary INTEGER);
    CREATE TABLE character_related_tags (character_tag_id INTEGER, related_tag_id INTEGER, score REAL);
  `)
  const tag = db.prepare('INSERT INTO tags (id, name, normalized_name, category_code, category_name, post_count) VALUES (?, ?, ?, 0, ?, 10)')
  for (const [id, name, category] of [[1, 'aqua_hair', 'general'], [2, 'school_uniform', 'general'], [3, 'smile', 'general'], [4, 'hatsune_miku', 'character'], [5, 'vocaloid', 'copyright'], [6, 'twintails', 'general']] as const) tag.run(id, name, name, category)
  const node = db.prepare("INSERT INTO taxonomy_nodes (id, node_key, node_type) VALUES (?, ?, 'manual_group')")
  for (const [id, key] of [[10, 'appearance__hair__hair_color'], [11, 'wardrobe__uniforms_costumes'], [12, 'appearance__expression'], [13, 'appearance__hair__hair_style']] as const) node.run(id, key)
  const member = db.prepare('INSERT INTO taxonomy_tag_memberships VALUES (?, ?)')
  for (const [nodeId, tagId] of [[10, 1], [11, 2], [12, 3], [13, 6]]) member.run(nodeId, tagId)
  db.prepare("INSERT INTO tag_translations VALUES (1, 'ko', '물빛 머리')").run()
  db.prepare("INSERT INTO characters VALUES (4, 'hatsune_miku', 'hatsune_miku', 100)").run()
  db.prepare("INSERT INTO copyrights VALUES (5, 'vocaloid', 'vocaloid', 50)").run()
  db.prepare('INSERT INTO character_copyright_links VALUES (4, 5, 1, 1)').run()
  const related = db.prepare('INSERT INTO character_related_tags VALUES (4, ?, ?)')
  // smile is an expression (left out of a fill); school_uniform is below the frequent-tag score.
  for (const [tagId, score] of [[1, 0.47], [6, 0.29], [3, 0.2], [2, 0.05]]) related.run(tagId, score)
  db.close()
}

test('character looks: dictionary sorting, legacy text, tag search and filters, atomic bulk moves and imports', { timeout: 60000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-character-look-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  process.env.RUNTIME_SAVE_DIR = path.join(root, 'save')
  process.env.RUNTIME_UPLOADS_DIR = path.join(root, 'uploads')
  process.env.RUNTIME_TEMP_DIR = path.join(root, 'temp')
  const dictionary = path.join(root, 'danbooru.sqlite')
  writeDictionary(dictionary)
  process.env.DANBOORU_SQLITE_PATH = dictionary
  const settings = await import('../src/database/userSettingsDb')
  settings.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  const images = await import('../src/database/init')
  await images.initializeDatabase()
  const library = await import('../src/services/characterLibrary')
  const { fillCharacterAppearance } = await import('../src/services/characterAppearanceTags')
  const { danbooruBrowserService } = await import('../src/services/danbooruBrowserService')
  const { ensureCharacterLibrarySchema } = await import('../src/database/characterLibrarySchema')
  t.after(async () => {
    danbooruBrowserService.close()
    settings.closeUserSettingsDb()
    auth.getAuthDb().close()
    images.closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
    assert.equal(path.dirname(root), os.tmpdir())
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
  })

  // A Danbooru character's fill: its tag and work, frequent appearance tags; expressions and rare tags left out.
  const fill = await fillCharacterAppearance({ source: 'danbooru', character: 'Hatsune Miku' }, true)
  assert.equal(fill.sections.identity, 'hatsune miku, vocaloid')
  assert.equal(fill.sections.hair, 'aqua hair, twintails')
  assert.equal(fill.sections.other, '')
  assert.equal(fill.outfitTags, '')

  // A plain text keeps every term and its emphasis: outfit tags become the default outfit, the rest stays in order.
  const miku = library.createCharacterSetting({ folderId: null, name: 'Miku', appearance: 'Hatsune Miku, (aqua hair:1.2), school uniform, smile' })
  assert.equal(miku.sections.identity, 'Hatsune Miku')
  assert.equal(miku.sections.hair, '(aqua hair:1.2)')
  assert.equal(miku.sections.other, 'smile')
  assert.deepEqual(miku.outfits, [{ name: '기본', tags: 'school uniform' }])
  assert.equal(miku.appearance, 'Hatsune Miku, (aqua hair:1.2), smile, school uniform')

  // The same text again keeps a structure edited since; sections and a second outfit recompose the text.
  const edited = library.patchCharacterSetting(miku.id, { revision: miku.revision, outfits: [{ name: '기본', tags: 'school uniform' }, { name: 'Swim', tags: 'swimsuit' }] })
  const unchanged = library.patchCharacterSetting(miku.id, { revision: edited.revision, appearance: edited.appearance })
  assert.equal(unchanged.outfits.length, 2)
  const recomposed = library.patchCharacterSetting(miku.id, { revision: unchanged.revision, sections: { other: '' } })
  assert.equal(recomposed.appearance, 'Hatsune Miku, (aqua hair:1.2), school uniform')
  assert.throws(() => library.patchCharacterSetting(miku.id, { revision: recomposed.revision, appearance: 'x', sections: { hair: 'y' } }), /함께 보낼 수 없어/)

  // Search reaches tags of every outfit and Korean tag names; filters are per dimension.
  const ids = (input: unknown) => library.listCharacterSettings(input).items.map((item) => item.id)
  assert.deepEqual(ids({ query: 'swimsuit' }), [miku.id])
  assert.deepEqual(ids({ query: '물빛' }), [miku.id])
  assert.deepEqual(ids({ filters: { hairColor: ['aqua_hair'] } }), [miku.id])
  assert.deepEqual(ids({ filters: { hairColor: ['aqua_hair'], outfit: ['bikini'] } }), [])
  const facets = library.characterLibraryFacets({})
  assert.equal(facets.available, true)
  assert.deepEqual(facets.dimensions.find((dimension) => dimension.key === 'hairColor')?.values, [{ tag: 'aqua_hair', label: 'aqua hair', translated: '물빛 머리', count: 1 }])

  // A setting stored before sections reads its text as `other` and is indexed at startup.
  const db = settings.getUserSettingsDb()
  const legacyId = Number(db.prepare("INSERT INTO character_settings (folder_id, name, appearance, sections) VALUES (NULL, 'Legacy', 'red hair', NULL)").run().lastInsertRowid)
  ensureCharacterLibrarySchema(db)
  assert.equal(library.getCharacterSetting(legacyId).sections.other, 'red hair')
  assert.deepEqual(library.getCharacterSetting(legacyId).references, [])
  assert.deepEqual(library.getCharacterSetting(legacyId).referenceCategories, [])
  assert.deepEqual(ids({ query: 'red hair' }), [legacyId])

  // A taken name in the destination refuses the whole move: nothing moves.
  const folder = library.createCharacterFolder({ parentId: null, name: 'Work' })
  library.createCharacterSetting({ folderId: folder.id, name: 'Legacy' })
  assert.throws(() => library.bulkCharacterSettings({ action: 'move', ids: [miku.id, legacyId], folderId: folder.id }), /같은 이름/)
  assert.equal(library.getCharacterSetting(miku.id).folderId, null)
  assert.equal(library.bulkCharacterSettings({ action: 'favorite', ids: [miku.id], favorite: true }).changed, 1)
  assert.deepEqual(ids({ favorite: true }), [miku.id])

  // Profiles and workflows wear an outfit by name (case-insensitive); a gone name is the default one. Names are unique.
  const row = library.characterSettingRow(miku.id)
  assert.equal(library.characterSettingAppearance(row, 'swim'), 'Hatsune Miku, (aqua hair:1.2), swimsuit')
  assert.equal(library.characterSettingAppearance(row, 'Gone'), recomposed.appearance)
  assert.throws(() => library.patchCharacterSetting(miku.id, { revision: recomposed.revision, outfits: [{ name: 'A', tags: 'x' }, { name: 'a', tags: 'y' }] }), /의상 이름이 겹쳐/)

  // An exported bundle imported where its name is taken gets a number and keeps its look and favorite mark.
  const { writeZip } = await import('../src/utils/zipArchive')
  const exported = library.exportCharacterLibrary({ ids: [miku.id] }, true)
  const bundlePath = path.join(root, 'bundle.zip')
  await writeZip(bundlePath, [{ name: library.CHARACTER_BUNDLE_DOCUMENT, data: Buffer.from(JSON.stringify(exported.document)) }, ...exported.files.map((file) => ({ name: file.name, file: file.path }))])
  const imported = await library.importCharacterLibrary({ folderId: null, bundlePath }, true, true)
  assert.deepEqual(imported, { createdSettings: 1, createdFolders: 0, renamed: 1, importedImages: 0, droppedImages: 0 })
  const copy = library.listCharacterSettings({ folderId: null, query: 'Miku (2)' }).items[0]
  assert.ok(copy?.favorite)
  assert.equal(library.getCharacterSetting(copy.id).appearance, recomposed.appearance)
  // Version 1 bundles made before galleries existed remain valid.
  delete exported.document.settings[0].references
  delete exported.document.settings[0].referenceCategories
  await writeZip(bundlePath, [{ name: library.CHARACTER_BUNDLE_DOCUMENT, data: Buffer.from(JSON.stringify(exported.document)) }])
  assert.equal((await library.importCharacterLibrary({ folderId: null, bundlePath }, true, true)).createdSettings, 1)
  await assert.rejects(library.importCharacterLibrary({ folderId: null, bundlePath: dictionary }, true, true), /외형 묶음/)

  await t.test('catalog gallery assets and ordered categories round-trip through bundles', async (sub) => {
    const sharp = (await import('sharp')).default
    const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
    const { MediaPostprocessCoordinator } = await import('../src/services/background-media/mediaPostprocessCoordinator')
    const { skippedStage } = await import('../src/services/background-media/mediaProcessingTypes')
    sub.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
    sub.mock.method(MediaPostprocessCoordinator, 'triggerAutoTagProcessing', () => skippedStage('auto-tag', 'test'))
    const gallery = library.createCharacterSetting({ folderId: null, name: 'Catalog gallery', referenceCategories: ['Official', 'Outfits'] })
    const empty = await library.importCharacterCatalogReferences(gallery.id, { character: 'Hatsune Miku', revision: gallery.revision }, true, true)
    assert.equal(empty.added, 0)
    assert.equal(empty.setting.revision, gallery.revision)
    await assert.rejects(library.importCharacterCatalogReferences(gallery.id, { character: 'unknown', revision: gallery.revision }, true, true), (error: unknown) => error instanceof library.CharacterLibraryError && error.status === 404)
    await assert.rejects(library.importCharacterCatalogReferences(gallery.id, { character: 'Hatsune Miku', revision: gallery.revision }, true, false), /content\.edit/)
    const samples = path.join(root, 'database', 'character-images', 'hatsune_miku')
    await fs.promises.mkdir(samples, { recursive: true })
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#41aabc' } }).png().toFile(path.join(samples, '1.png'))
    await sharp({ create: { width: 16, height: 16, channels: 3, background: '#bc4a80' } }).png().toFile(path.join(samples, '2.png'))
    await fs.promises.writeFile(path.join(samples, '3.png'), 'invalid image')
    danbooruBrowserService.close()
    const filled = await library.importCharacterCatalogReferences(gallery.id, { character: 'Hatsune Miku', revision: gallery.revision }, true, true)
    assert.equal(filled.added, 2)
    assert.equal(filled.dropped, 1)
    assert.equal(filled.setting.revision, gallery.revision + 1)
    assert.equal(filled.setting.referenceHash, filled.setting.references[0].hash)
    assert.deepEqual(filled.setting.references.map((entry) => entry.category), [null, null])
    const repeated = await library.importCharacterCatalogReferences(gallery.id, { character: 'Hatsune Miku', revision: filled.setting.revision }, true, true)
    assert.equal(repeated.added, 0)
    assert.equal(repeated.setting.revision, filled.setting.revision)
    await assert.rejects(library.importCharacterCatalogReferences(gallery.id, { character: 'Hatsune Miku', revision: gallery.revision }, true, true), (error: unknown) => error instanceof library.CharacterLibraryError && error.status === 409)
    const categorized = library.patchCharacterSetting(gallery.id, {
      revision: filled.setting.revision,
      references: [{ ...filled.setting.references[1], category: 'Official' }, filled.setting.references[0]],
    })
    const bundle = library.exportCharacterLibrary({ ids: [gallery.id] }, true)
    assert.equal(bundle.files.length, 2)
    assert.deepEqual(bundle.document.settings[0].references, categorized.references)
    assert.deepEqual(bundle.document.settings[0].referenceCategories, ['Official', 'Outfits'])
    await writeZip(bundlePath, [{ name: library.CHARACTER_BUNDLE_DOCUMENT, data: Buffer.from(JSON.stringify(bundle.document)) }, ...bundle.files.map((file) => ({ name: file.name, file: file.path }))])
    assert.equal((await library.importCharacterLibrary({ folderId: null, bundlePath }, true, true)).droppedImages, 0)
    const copied = library.getCharacterSetting(library.listCharacterSettings({ query: 'Catalog gallery (2)' }).items[0].id)
    assert.deepEqual(copied.references, categorized.references)
    assert.deepEqual(copied.referenceCategories, ['Official', 'Outfits'])
    assert.equal(copied.referenceCount, 2)
    bundle.document.settings[0].references!.push({ hash: 'missing-gallery-image', category: 'Outfits' })
    await writeZip(bundlePath, [{ name: library.CHARACTER_BUNDLE_DOCUMENT, data: Buffer.from(JSON.stringify(bundle.document)) }])
    assert.equal((await library.importCharacterLibrary({ folderId: null, bundlePath }, true, true)).droppedImages, 1)
    const partial = library.getCharacterSetting(library.listCharacterSettings({ query: 'Catalog gallery (3)' }).items[0].id)
    assert.deepEqual(partial.references, categorized.references)

    // Gallery eligibility must not erase a successful ingest or another asset-group placement.
    const ineligibleHash = categorized.references[0].hash
    bundle.document.settings[0].references = categorized.references
    bundle.document.settings[0].expressions = [{ hash: ineligibleHash, keywords: ['sample'] }]
    bundle.document.settings[0].candidates = [ineligibleHash]
    images.db.prepare("UPDATE image_files SET mime_type = 'video/mp4' WHERE composite_hash = ?").run(ineligibleHash)
    try {
      await writeZip(bundlePath, [{ name: library.CHARACTER_BUNDLE_DOCUMENT, data: Buffer.from(JSON.stringify(bundle.document)) }, ...bundle.files.map((file) => ({ name: file.name, file: file.path }))])
      const restored = await library.importCharacterLibrary({ folderId: null, bundlePath }, true, true)
      assert.equal(restored.importedImages, 2)
      assert.equal(restored.droppedImages, 0)
      const mixed = library.getCharacterSetting(library.listCharacterSettings({ query: 'Catalog gallery (4)' }).items[0].id)
      assert.deepEqual(mixed.references, [categorized.references[1]])
      const { EmoticonService } = await import('../src/services/emoticonService')
      assert.equal(EmoticonService.listEntries(mixed.expressionGroupId!)[0].compositeHash, ineligibleHash)
      assert.ok(images.db.prepare('SELECT 1 FROM image_groups WHERE group_id = ? AND composite_hash = ?').get(mixed.candidateGroupId, ineligibleHash))
    } finally {
      images.db.prepare("UPDATE image_files SET mime_type = 'image/png' WHERE composite_hash = ?").run(ineligibleHash)
    }
  })

  await t.test('deleted stored gallery images do not block catalog imports or reorder patches', async (sub) => {
    const sharp = (await import('sharp')).default
    const { ingestMedia, activeMediaFile } = await import('../src/services/codex-chat/chatCardAssets')
    const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
    const { MediaPostprocessCoordinator } = await import('../src/services/background-media/mediaPostprocessCoordinator')
    const { skippedStage } = await import('../src/services/background-media/mediaProcessingTypes')
    sub.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
    sub.mock.method(MediaPostprocessCoordinator, 'triggerAutoTagProcessing', () => skippedStage('auto-tag', 'test'))
    const dictionaryDb = new Database(dictionary)
    dictionaryDb.prepare("INSERT INTO characters VALUES (7, 'gallery_regression', 'gallery_regression', 1)").run()
    dictionaryDb.close()
    const samples = path.join(root, 'database', 'character-images', 'gallery_regression')
    await fs.promises.mkdir(samples, { recursive: true })
    await sharp({ create: { width: 19, height: 17, channels: 3, background: '#a622cb' } }).png().toFile(path.join(samples, '1.png'))
    const deletedHash = (await ingestMedia(await sharp({ create: { width: 19, height: 17, channels: 3, background: '#25ab33' } }).png().toBuffer())).compositeHash
    const gallery = library.createCharacterSetting({
      folderId: null, name: 'Deleted gallery image', referenceCategories: ['Official'],
      references: [{ hash: deletedHash, category: 'Official' }],
    })
    images.db.prepare('DELETE FROM image_files WHERE composite_hash = ?').run(deletedHash)
    images.db.prepare('DELETE FROM media_metadata WHERE composite_hash = ?').run(deletedHash)
    assert.equal(activeMediaFile(deletedHash), null)
    const imported = await library.importCharacterCatalogReferences(gallery.id, { character: 'gallery_regression', revision: gallery.revision }, true, true)
    assert.equal(imported.added, 1)
    assert.equal(imported.dropped, 0)
    const added = imported.setting.references[1]
    assert.deepEqual(imported.setting.references, [{ hash: deletedHash, category: 'Official' }, { hash: added.hash, category: null }])
    const groupId = library.characterSettingRow(gallery.id).asset_group_id!
    assert.ok(images.db.prepare('SELECT 1 FROM image_groups WHERE group_id = ? AND composite_hash = ?').get(groupId, added.hash))
    const reordered = [{ hash: added.hash, category: 'Official' }, { hash: deletedHash, category: null }]
    const saved = library.patchCharacterSetting(gallery.id, { revision: imported.setting.revision, references: reordered })
    assert.deepEqual(saved.references, reordered)
    assert.equal(saved.revision, imported.setting.revision + 1)
    assert.equal(activeMediaFile(deletedHash), null)
    assert.equal(images.db.prepare('SELECT 1 FROM image_groups WHERE group_id = ? AND composite_hash = ?').get(groupId, deletedHash), undefined)
  })

  await t.test('26.12.16 taxonomy rules classify nonhuman features, subject counts, culture/franchise and guard deprecated duplicates', async () => {
    const dictionaryDb = new Database(dictionary)
    const addTag = dictionaryDb.prepare('INSERT INTO tags (id, name, normalized_name, category_code, category_name, post_count, is_deprecated) VALUES (?, ?, ?, 0, ?, 10, ?)')
    for (const [id, name, normalized, category, deprecated] of [
      [20, '1girl', '1girl', 'general', 0],
      [21, 'cat_ears', 'cat_ears', 'general', 0],
      [22, 'demon_wings', 'demon_wings', 'general', 0],
      [23, 'redraw_meme', 'redraw_meme', 'general', 0],
      [24, 'crossover', 'crossover', 'general', 0],
      [25, 'theme_song', 'theme_song', 'general', 0],
      [26, 'gap_(touhou)', 'gap_(touhou)', 'general', 0],
      [27, 'hina_sample', 'hina_sample', 'character', 0],
      [28, 'dup_tag', 'dup_tag', 'general', 1],
      [29, 'dup-tag', 'dup_tag', 'general', 0],
    ] as const) addTag.run(id, name, normalized, category, deprecated)
    const addNode = dictionaryDb.prepare("INSERT INTO taxonomy_nodes (id, node_key, node_type) VALUES (?, ?, 'manual_group')")
    for (const [id, key] of [
      [20, 'subject__groups_counts__gender_counts'],
      [21, 'appearance__nonhuman_features__animal_ears'],
      [22, 'appearance__nonhuman_features__wings'],
      [23, 'culture__memes__named_memes'],
      [24, 'franchise__crossover_fandom'],
      [25, 'franchise__songs_events_media'],
      [26, 'franchise__lore_concepts'],
    ] as const) addNode.run(id, key)
    const addMember = dictionaryDb.prepare('INSERT INTO taxonomy_tag_memberships VALUES (?, ?)')
    for (const id of [20, 21, 22, 23, 24, 25, 26]) addMember.run(id, id)
    dictionaryDb.prepare("INSERT INTO characters VALUES (27, 'hina_sample', 'hina_sample', 100)").run()
    const addRelated = dictionaryDb.prepare('INSERT INTO character_related_tags VALUES (27, ?, ?)')
    for (const tagId of [20, 21, 22, 23, 24, 25, 26, 29]) addRelated.run(tagId, 0.3)
    dictionaryDb.exec('ALTER TABLE tag_translations ADD COLUMN description TEXT')
    dictionaryDb.prepare("INSERT INTO tag_translations VALUES (21, 'ko', '고양이 귀', '머리에 돋아난 뾰족한 고양이 형태의 귀')").run()
    dictionaryDb.close()
    danbooruBrowserService.close()

    const filled = await fillCharacterAppearance({ source: 'danbooru', character: 'hina_sample' }, true)
    assert.equal(filled.sections.identity, 'hina sample, 1girl')
    assert.equal(filled.sections.traits, 'cat ears, demon wings')
    assert.equal(filled.sections.other, 'gap (touhou), dup-tag')

    const setting = library.createCharacterSetting({ folderId: null, name: 'Nonhuman facet check', appearance: '1girl, cat ears, demon wings' })
    const updatedFacets = library.characterLibraryFacets({ query: 'Nonhuman facet check' })
    assert.deepEqual(updatedFacets.dimensions.find((dimension) => dimension.key === 'subject')?.values.map((value) => value.tag), ['1girl'])
    assert.deepEqual(updatedFacets.dimensions.find((dimension) => dimension.key === 'species')?.values.map((value) => value.tag), ['cat_ears', 'demon_wings'])
    assert.equal(setting.sections.traits, 'cat ears, demon wings')
    assert.deepEqual(ids({ query: '고양이 형태의 귀' }), [setting.id], 'character library Korean search also matches tag descriptions')

    const activeDupSearch = await danbooruBrowserService.listCharacters({ tags: ['dup_tag'], relatedTagLimit: 0 })
    assert.deepEqual(activeDupSearch.items.map((item) => item.name), ['hina_sample'])
  })
})
