import './support/testTemp'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import Database from 'better-sqlite3'

function databaseBytes(tagName: string, options: { withDescriptions?: boolean; legacy?: boolean } = {}): Buffer {
  const db = new Database(':memory:')
  try {
    if (options.legacy) {
      db.exec(`
        CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, display_name TEXT,
          post_count INTEGER, category_code INTEGER, category_name TEXT, is_deprecated INTEGER);
        CREATE INDEX idx_tags_name ON tags(name);
        CREATE INDEX idx_tags_normalized_name ON tags(normalized_name);
        CREATE TABLE tag_translations (tag_id INTEGER, locale TEXT, translated_name TEXT);
      `)
      db.prepare('INSERT INTO tags VALUES (1, ?, ?, ?, 100, 0, ?, 0)').run(tagName, tagName, tagName, 'general')
      return db.serialize()
    }
    db.exec(`
      CREATE TABLE tags (id INTEGER PRIMARY KEY, name TEXT, normalized_name TEXT, display_name TEXT,
        description_en TEXT, name_ko TEXT, description_ko TEXT,
        post_count INTEGER, category_code INTEGER, category_name TEXT, is_deprecated INTEGER);
      CREATE INDEX idx_tags_name ON tags(name);
      CREATE INDEX idx_tags_normalized_name ON tags(normalized_name);
      CREATE INDEX idx_tags_name_ko ON tags(name_ko);
      CREATE TABLE tag_aliases (alias_name TEXT, alias_normalized_name TEXT, target_tag_id INTEGER, status TEXT);
      CREATE TABLE artists (tag_id INTEGER, name TEXT, normalized_name TEXT, post_count INTEGER);
      CREATE TABLE characters (tag_id INTEGER, name TEXT, normalized_name TEXT, post_count INTEGER);
      CREATE TABLE copyrights (tag_id INTEGER, name TEXT, normalized_name TEXT, post_count INTEGER);
      CREATE TABLE taxonomy_nodes (id INTEGER, node_key TEXT, node_type TEXT, title_en TEXT,
        description_en TEXT, title_ko TEXT, description_ko TEXT, direct_member_tag_count INTEGER, member_tag_count INTEGER);
      CREATE TABLE character_copyright_links (character_tag_id INTEGER, copyright_tag_id INTEGER, confidence REAL, is_primary INTEGER);
      CREATE TABLE character_related_tags (character_tag_id INTEGER, related_tag_id INTEGER, score REAL);
      CREATE TABLE taxonomy_tag_memberships (taxonomy_node_id INTEGER, tag_id INTEGER);
      CREATE INDEX idx_taxonomy_tag_memberships_tag ON taxonomy_tag_memberships(tag_id);
    `)
    if (options.withDescriptions) {
      db.prepare('INSERT INTO tags VALUES (1, ?, ?, ?, ?, ?, ?, 100, 0, ?, 0)').run(
        tagName, tagName, tagName, 'English tag description', '테스트 태그', '한국어 태그 설명', 'general',
      )
      db.prepare("INSERT INTO tags VALUES (2, 'desc_only_tag', 'desc_only_tag', 'desc only tag', 'Shoulder length style', '다른 이름', '순위비교가 포함된 어깨 아래 스타일 설명', 50, 0, 'general', 0)").run()
      db.prepare("INSERT INTO tags VALUES (3, 'low_name_tag', 'low_name_tag', 'low name tag', 'Other desc', '순위비교 이름', '기타 설명', 5, 0, 'general', 0)").run()
      db.prepare("INSERT INTO tags VALUES (4, 'kinomoto_sakura', 'kinomoto_sakura', 'kinomoto sakura', NULL, '키노모토 사쿠라', '유체리, 사쿠라', 9000, 4, 'character', 0)").run()
      db.prepare("INSERT INTO tags VALUES (5, 'cardcaptor_sakura', 'cardcaptor_sakura', 'cardcaptor sakura', NULL, '카드캡터 사쿠라', '카드캡터 체리', 11000, 3, 'copyright', 0)").run()
      db.prepare("INSERT INTO characters VALUES (4, 'kinomoto_sakura', 'kinomoto_sakura', 9000)").run()
      db.prepare("INSERT INTO copyrights VALUES (5, 'cardcaptor_sakura', 'cardcaptor_sakura', 11000)").run()
      db.prepare('INSERT INTO character_copyright_links VALUES (4, 5, 1.0, 1)').run()
      db.prepare('INSERT INTO character_related_tags VALUES (4, 1, 0.8)').run()
      db.exec(`
        CREATE INDEX idx_alias_name ON tag_aliases(alias_normalized_name);
        INSERT INTO tags VALUES
          (6, 'cat', 'cat', 'cat', NULL, '고양이', NULL, 1, 0, 'general', 0),
          (7, 'cat_ears', 'cat_ears', 'cat ears', NULL, NULL, NULL, 2, 0, 'general', 0),
          (8, 'black_cat', 'black_cat', 'black cat', NULL, NULL, NULL, 3, 0, 'general', 0),
          (9, 'bobcat', 'bobcat', 'bobcat', NULL, NULL, NULL, 4, 0, 'general', 0),
          (10, 'feline', 'feline', 'feline', NULL, NULL, NULL, 5, 0, 'general', 0),
          (11, 'pet', 'pet', 'pet', 'A cat or dog', NULL, NULL, 90, 0, 'general', 0),
          (12, 'ink', 'ink', 'ink', NULL, '잉크', NULL, 1, 1, 'artist', 0),
          (13, 'painter', 'painter', 'painter', 'Ink artist', NULL, NULL, 90, 1, 'artist', 0),
          (14, 'rin', 'rin', 'rin', NULL, '작은 별빛', NULL, 1, 4, 'character', 0),
          (15, 'karin', 'karin', 'karin', NULL, '카린', '별빛 소녀', 90, 4, 'character', 0),
          (16, 'elena', 'elena', 'elena', '별빛', '엘레나', NULL, 100, 4, 'character', 0);
        INSERT INTO artists SELECT id, name, normalized_name, post_count FROM tags WHERE category_name = 'artist';
        INSERT INTO characters SELECT id, name, normalized_name, post_count FROM tags WHERE id BETWEEN 14 AND 16;
        INSERT INTO tag_aliases VALUES
          ('Wild_Cat', 'wild_cat', 10, 'active'), ('Catlike', 'catlike', 10, 'active'),
          ('Cat', 'cat', 10, 'deleted'), ('Nib', 'nib', 12, 'active'), ('Star', 'star', 14, 'active');
      `)
      db.prepare("INSERT INTO taxonomy_nodes VALUES (10, 'appearance', 'manual_group', 'Appearance', 'English group description', '외형', '한국어 분류 설명', 1, 1)").run()
    } else {
      db.prepare('INSERT INTO tags VALUES (1, ?, ?, ?, NULL, ?, NULL, 100, 0, ?, 0)').run(
        tagName, tagName, tagName, '테스트 태그', 'general',
      )
      db.prepare("INSERT INTO taxonomy_nodes VALUES (10, 'appearance', 'manual_group', 'Appearance', NULL, '외형', NULL, 1, 1)").run()
    }
    db.prepare('INSERT INTO taxonomy_tag_memberships VALUES (10, 1)').run()
    return db.serialize()
  } finally {
    db.close()
  }
}

test('Danbooru installs track latest releases and publish only verified databases', { timeout: 30_000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'conai-danbooru-install-'))
  process.env.RUNTIME_BASE_PATH = root
  process.env.RUNTIME_DATABASE_DIR = path.join(root, 'database')
  const customPath = process.env.DANBOORU_SQLITE_PATH
  delete process.env.DANBOORU_SQLITE_PATH
  const { danbooruReleaseInstaller: installer } = await import('../src/services/danbooruBrowser/releaseInstaller')
  const resolver = await import('../src/services/danbooruBrowser/dbResolver')
  const { danbooruBrowserService: browser } = await import('../src/services/danbooruBrowserService')
  t.after(() => {
    browser.close()
    if (customPath === undefined) delete process.env.DANBOORU_SQLITE_PATH
    else process.env.DANBOORU_SQLITE_PATH = customPath
    assert.equal(path.dirname(root), os.tmpdir())
    assert.ok(path.basename(root).startsWith('conai-danbooru-install-'))
    fs.rmSync(root, { recursive: true, force: true })
  })

  let version = 'test-1'
  let bytes = databaseBytes('first_tag')
  let publishedDigest: string | undefined
  let truncate = false
  let lookupStatus = 200
  let downloads = 0
  let lookups = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request) => {
    const url = String(input)
    if (url === 'https://api.github.com/repos/cksdnfas/danbooru-db-viewer/releases/latest') {
      lookups++
      if (lookupStatus !== 200) return new Response('', { status: lookupStatus })
      return Response.json({ tag_name: version, assets: [{
        name: 'danbooru-taxonomy.release.sqlite', size: bytes.length,
        digest: publishedDigest ?? `sha256:${createHash('sha256').update(bytes).digest('hex')}`,
        browser_download_url: `https://github.com/cksdnfas/danbooru-db-viewer/releases/download/${version}/danbooru-taxonomy.release.sqlite`,
      }] })
    }
    assert.ok(url.includes(`/releases/download/${version}/`), 'download URL must come from the latest release')
    downloads++
    return new Response(new Uint8Array(truncate ? bytes.subarray(0, 128) : bytes))
  })
  const finish = async () => {
    for (let i = 0; i < 300; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      const status = await installer.status()
      if (status.phase === 'completed' || status.phase === 'error') return status
    }
    throw new Error('Installation did not finish')
  }

  await t.test('first install, duplicate clicks, cached checks and restart persistence', async () => {
    assert.equal(resolver.resolveDanbooruDbInfo().available, false)
    installer.start()
    installer.start()
    const status = await finish()
    assert.equal(status.phase, 'completed', status.error ?? '')
    assert.equal(downloads, 1)
    assert.equal(status.installedVersion, 'test-1')
    assert.equal(status.updateAvailable, false)
    assert.equal(resolver.resolveDanbooruDbInfo().matchedBy, 'managed')
    assert.equal(browser.listTags({}).items[0].name, 'first_tag')
    assert.equal(browser.listTags({ includeDescription: true }).items[0].description, null)
    assert.equal(browser.listTags({ q: '테스트' }).items[0].name, 'first_tag')
    assert.equal(browser.suggestTags('테스트', 5)[0].name, 'first_tag')
    assert.equal(browser.getSummary().tree.find((node) => node.id === 'taxonomy:10')?.translatedDescription, null)
    browser.close()
    assert.equal(browser.listTags({}).items[0].name, 'first_tag', 'installed file survives reopening the reader')
    const previousLookups = lookups
    await installer.status()
    assert.equal(lookups, previousLookups, 'polling does not repeatedly call GitHub')
  })

  await t.test('a later release replaces the active reader with bilingual descriptions and localized names', async () => {
    const oldPath = resolver.resolveDanbooruDbInfo().path
    const oldReader = new Database(oldPath, { readonly: true })
    try {
      version = 'test-2'
      bytes = databaseBytes('second_tag', { withDescriptions: true })
      assert.equal((await installer.status(true)).updateAvailable, true)
      installer.start()
      const status = await finish()
      assert.equal(status.phase, 'completed', status.error ?? '')
      assert.equal(status.installedVersion, 'test-2')
      assert.equal(browser.listTags({ category: '0' }).items[0].name, 'second_tag')
      assert.equal('description' in browser.listTags({}).items[0], false, 'default tag lookup omits description for compact callers')
      const withDesc = browser.listTags({ category: '0', includeDescription: true }).items[0]
      assert.equal(withDesc.description, '한국어 태그 설명')
      assert.equal(withDesc.descriptionEn, 'English tag description')
      assert.deepEqual(browser.listTags({ q: '어깨 아래', includeDescription: true }).items.map((item) => item.name), ['desc_only_tag'])
      assert.deepEqual(browser.listTags({ q: 'Shoulder length', includeDescription: true }).items.map((item) => item.name), ['desc_only_tag'])
      assert.deepEqual(browser.listTags({ q: '순위비교' }).items.map((item) => item.name), ['low_name_tag', 'desc_only_tag'], 'direct name/translation matches rank ahead of higher-count description-only matches')
      assert.deepEqual(browser.suggestTags('어깨 아래', 5).map((item) => item.name), ['desc_only_tag'], 'autocomplete falls back to Korean tag descriptions')
      assert.deepEqual(browser.suggestTags('Shoulder length', 5).map((item) => item.name), ['desc_only_tag'], 'autocomplete falls back to English tag descriptions')

      // Character Korean localized names stored in description_ko work across list, suggest, and findCharacter.
      const charList = await browser.listCharacters({ q: '유체리', relatedTagLimit: 0 })
      assert.deepEqual(charList.items.map((item) => item.name), ['kinomoto_sakura'])
      assert.equal(charList.items[0].description, '유체리, 사쿠라')
      const charSuggest = await browser.suggestCharacters('유체리', 5, 0)
      assert.deepEqual(charSuggest.map((item) => item.name), ['kinomoto_sakura'])
      const look = browser.characterAppearance('유체리')
      assert.equal(look?.name, 'kinomoto_sakura')
      assert.equal(look?.copyright, 'cardcaptor_sakura')
      assert.equal(browser.characterAppearance('체리'), null, 'findCharacter matches whole comma-delimited tokens only')

      const summaryTree = browser.getSummary().tree
      const appearanceNode = summaryTree.find((node) => node.id === 'taxonomy:10')
      assert.equal(appearanceNode?.description, 'English group description')
      assert.equal(appearanceNode?.translatedDescription, '한국어 분류 설명')
      assert.equal(summaryTree.find((node) => node.id === 'copyright:5')?.translatedDescription, '카드캡터 체리')

      assert.equal(oldReader.prepare('SELECT name FROM tags').pluck().get(), 'first_tag')
      assert.notEqual(resolver.resolveDanbooruDbInfo().path, oldPath)
      const downloadCount = downloads
      installer.start()
      assert.equal((await finish()).phase, 'completed')
      assert.equal(downloads, downloadCount, 'already-current databases are not downloaded again')
    } finally {
      oldReader.close()
    }
  })

  await t.test('검색 출처별 순위와 활성 별칭을 목록과 자동완성에 반영한다', async () => {
    const result = browser.listTags({ q: ' CAT ', category: '0' })
    assert.equal(result.pagination.total, 6)
    assert.deepEqual(result.items.map(item => [item.name, item.match]), [
      ['cat', 'exact'], ['black_cat', 'name'], ['cat_ears', 'name'], ['bobcat', 'name'], ['feline', 'alias'], ['pet', 'description'],
    ])
    assert.equal(result.items[4].matchedAlias, 'Catlike')
    assert.equal(result.items[4].categoryName, 'general')
    assert.equal(browser.listTags({ q: 'wild cat' }).items[0].matchedAlias, 'Wild_Cat')
    assert.equal(browser.listTags({ q: '고양이' }).items[0].match, 'exact')
    assert.equal(browser.listTags({ q: '카드캡터 체리' }).items[0].match, 'alias')
    assert.equal(browser.listTags({ q: '체리' }).items[0].match, 'alias')
    assert.equal(browser.listTags({ q: '%' }).pagination.total, 0)
    assert.deepEqual(browser.listArtists({ q: ' INK ' }).items.map(item => item.match), ['exact', 'description'])
    assert.equal(browser.listArtists({ q: 'nib' }).items[0].matchedAlias, 'Nib')
    assert.deepEqual((await browser.listCharacters({ q: 'rin' })).items.map(item => item.match), ['exact', 'name'])
    assert.deepEqual((await browser.listCharacters({ q: 'rin', sort: 'name' })).items.map(item => item.match), ['name', 'exact'])
    assert.equal((await browser.listCharacters({ q: 'star' })).items[0].matchedAlias, 'Star')
    const tag = browser.suggestTags('wild cat', 1)[0]
    assert.deepEqual([tag.name, tag.categoryName, tag.match, tag.matchedAlias], ['feline', 'general', 'alias', 'Wild_Cat'])
    assert.equal(browser.suggestTags('cat', 1)[0].match, 'exact')
    assert.equal(browser.suggestTags('순위비교', 1)[0].match, 'translation')
    assert.equal(browser.suggestTags('어깨 아래', 1)[0].match, 'description')
    assert.equal((await browser.suggestCharacters('star', 1, 0))[0].matchedAlias, 'Star')
    assert.deepEqual((await browser.suggestCharacters('별빛', 3, 0)).map(item => item.match), ['translation', 'alias', 'description'])
  })

  await t.test('checksum mismatch, truncation, unsupported or legacy schema and GitHub failures keep the installed DB', async () => {
    const installedPath = resolver.resolveDanbooruDbInfo().path
    version = 'test-3'
    for (const failure of ['checksum', 'truncated', 'schema', 'legacy', 'network'] as const) {
      bytes = failure === 'schema'
        ? Buffer.from('not a SQLite database')
        : databaseBytes('third_tag', { legacy: failure === 'legacy' })
      publishedDigest = failure === 'checksum' ? `sha256:${'0'.repeat(64)}` : undefined
      truncate = failure === 'truncated'
      lookupStatus = failure === 'network' ? 403 : 200
      installer.start()
      assert.equal((await finish()).phase, 'error', failure)
      assert.equal(resolver.resolveDanbooruDbInfo().path, installedPath)
      assert.equal(browser.listTags({ category: '0' }).items[0].name, 'second_tag')
      assert.ok(!fs.readdirSync(resolver.danbooruReleaseDirectory).some((name) => name.endsWith('.part') || name === 'install.lock'))
    }
    lookupStatus = 200
    bytes = databaseBytes('third_tag')
    installer.start()
    assert.equal((await finish()).installedVersion, 'test-3', 'retry succeeds after an external failure')
  })

  await t.test('external database paths, outdated DB upgrade flow, and another process installation are protected', async () => {
    const outdatedPath = path.join(root, 'outdated.sqlite')
    fs.writeFileSync(outdatedPath, databaseBytes('old_tag', { legacy: true }))
    process.env.DANBOORU_SQLITE_PATH = outdatedPath
    browser.close()
    assert.equal(browser.isAvailable(), false, 'outdated DB is reported unavailable for graceful degradation')
    const outdatedSummary = browser.getSummary()
    assert.equal(outdatedSummary.database.available, false)
    assert.equal(outdatedSummary.database.outdatedSchema, true)
    assert.throws(() => browser.listTags({}), /outdated schema/)
    process.env.DANBOORU_SQLITE_PATH = path.join(root, 'external.sqlite')
    assert.equal((await installer.status()).canInstall, false)
    assert.throws(() => installer.start(), /custom Danbooru database path/)
    assert.equal(resolver.resolveDanbooruDbInfo().path, process.env.DANBOORU_SQLITE_PATH)
    delete process.env.DANBOORU_SQLITE_PATH

    // Managed outdated DB (existing user upgrading CoNAI before updating DB): status bypasses cache, flags updateAvailable, and upgrades cleanly.
    const legacyBytes = databaseBytes('legacy_managed_tag', { legacy: true })
    const legacyFile = '00000000-0000-0000-0000-000000000001.sqlite'
    fs.writeFileSync(path.join(resolver.danbooruReleaseDirectory, legacyFile), legacyBytes)
    fs.writeFileSync(resolver.danbooruReleaseManifestPath, JSON.stringify({
      version: 'test-3',
      sha256: createHash('sha256').update(legacyBytes).digest('hex'),
      size: legacyBytes.length,
      fileName: legacyFile,
    }))
    browser.close()
    assert.equal(browser.isAvailable(), false)
    assert.equal(browser.getSummary().database.outdatedSchema, true)
    version = 'test-4'
    bytes = databaseBytes('upgraded_tag', { withDescriptions: true })
    const outdatedStatus = await installer.status()
    assert.equal(outdatedStatus.updateAvailable, true, 'outdated managed DB must force-refresh release status and offer update')
    assert.equal(outdatedStatus.latestVersion, 'test-4')
    installer.start()
    const upgraded = await finish()
    assert.equal(upgraded.phase, 'completed', upgraded.error ?? '')
    assert.equal(upgraded.installedVersion, 'test-4')
    assert.equal(browser.isAvailable(), true)
    assert.equal(browser.getSummary().database.available, true)
    assert.equal(browser.getSummary().database.outdatedSchema, undefined)
    assert.equal(browser.listTags({ category: '0' }).items[0].name, 'upgraded_tag')

    const lock = path.join(resolver.danbooruReleaseDirectory, 'install.lock')
    fs.writeFileSync(lock, '')
    installer.start()
    assert.match((await finish()).error ?? '', /Another database installation/)
    assert.ok(fs.existsSync(lock), 'an installer must not delete another process lock')
    fs.unlinkSync(lock)
  })
})
