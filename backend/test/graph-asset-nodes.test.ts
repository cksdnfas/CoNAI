import './support/testTemp'
import { scratchDir } from './support/scratchRuntime'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import sharp from 'sharp'

test('character and art style nodes load their library data through the real handlers', { timeout: 90000 }, async (t) => {
  const settings = await import('../src/database/userSettingsDb')
  settings.initializeUserSettingsDb()
  ;(await import('../src/database/apiGenerationDb')).initializeApiGenerationDb()
  const auth = await import('../src/database/authDb')
  auth.initializeAuthDb()
  const imagesDb = await import('../src/database/init')
  await imagesDb.initializeDatabase()
  const library = await import('../src/services/characterLibrary')
  const styles = await import('../src/services/artStyles')
  const { ingestMedia } = await import('../src/services/codex-chat/chatCardAssets')
  const { storeWorkflowInputAssetFile } = await import('../src/services/workflowInputAssetStore')
  const { BackgroundQueueService } = await import('../src/services/backgroundQueue')
  const { MediaPostprocessCoordinator } = await import('../src/services/background-media/mediaPostprocessCoordinator')
  const { skippedStage } = await import('../src/services/background-media/mediaProcessingTypes')
  const { settingsService } = await import('../src/services/settingsService')
  const { executeLoadArtStyleNode, executeLoadCharacterSettingNode } = await import('../src/services/graph-workflow-executor/system-asset-operations')
  const { NODE_OPTION_SOURCES } = await import('../src/services/graph-workflow-executor/node-option-sources')
  t.mock.method(BackgroundQueueService, 'addMetadataExtractionTask', () => {})
  t.mock.method(MediaPostprocessCoordinator, 'triggerAutoTagProcessing', () => skippedStage('auto-tag', 'test'))
  const baseSettings = settingsService.loadSettings()
  t.mock.method(settingsService, 'loadSettings', () => ({ ...baseSettings, tagger: { ...baseSettings.tagger, enabled: false } }))
  t.after(async () => {
    settings.closeUserSettingsDb()
    auth.getAuthDb().close()
    imagesDb.closeDatabase()
    const { logger } = await import('../src/utils/logger')
    await new Promise<void>((resolve) => logger.close(resolve))
  })

  /** Run a handler; `wired` lists the output ports with an edge, as only those load images. */
  async function run(operation: (...args: any[]) => unknown, inputs: Record<string, unknown>, wired: string[] = []) {
    const edges = wired.map((port) => ({ id: port, source_node_id: 'n', source_port_key: port, target_node_id: 'x', target_port_key: 'in' }))
    const context = { executionId: 7, workflow: { id: 1, graph: { nodes: [], edges } }, artifactsByNode: new Map(), signal: new AbortController().signal, getAbortReason: () => null }
    await operation(context, { id: 'n' }, { name: 'node' }, inputs)
    return context.artifactsByNode.get('n') as Record<string, { value: any; storagePath?: string }>
  }
  const png = (background: string) => sharp({ create: { width: 16, height: 16, channels: 3, background } }).png().toBuffer()
  const image = async (background: string) => (await ingestMedia(await png(background))).compositeHash

  const reference = await image('#41aabc')
  const avatar = await image('#bc4a80')
  const setting = library.createCharacterSetting({
    folderId: null, name: 'Loader', referenceHash: reference, avatarHash: avatar,
    sections: { hair: 'blue hair' }, outfits: [{ name: 'Casual', tags: 'hoodie' }, { name: 'Swimsuit', tags: 'bikini' }],
    references: [{ hash: reference, category: null }],
  })

  await t.test('character: outfit picks the appearance and outfit tags; blank is the default outfit', async () => {
    const swim = await run(executeLoadCharacterSettingNode, { character_setting_id: String(setting.id), outfit: 'swimsuit' })
    assert.equal(swim.appearance.value, 'blue hair, bikini')
    assert.equal(swim.outfit_tags.value, 'bikini')
    assert.equal(swim.metadata.value.outfit, 'Swimsuit')
    const fallback = await run(executeLoadCharacterSettingNode, { character_setting_id: setting.id, outfit: '  ' })
    assert.equal(fallback.appearance.value, 'blue hair, hoodie')
    assert.deepEqual(swim.references.value, [{ composite_hash: reference, category: null }])
    assert.deepEqual(swim.expressions.value, {})
  })

  await t.test('character: images are read only for wired ports', async () => {
    assert.equal((await run(executeLoadCharacterSettingNode, { character_setting_id: setting.id })).reference_image, undefined)
    const wired = await run(executeLoadCharacterSettingNode, { character_setting_id: setting.id }, ['reference_image', 'avatar'])
    assert.match(wired.reference_image.value, /^data:image\/png;base64,/)
    assert.equal(wired.reference_image.value.length > 30 && wired.avatar.value !== wired.reference_image.value, true)
  })

  await t.test('character: a missing id or a mistyped outfit fails clearly', async () => {
    await assert.rejects(run(executeLoadCharacterSettingNode, {}), /캐릭터를 골라줘/)
    await assert.rejects(run(executeLoadCharacterSettingNode, { character_setting_id: setting.id, outfit: 'Typo' }), /Typo.*Casual, Swimsuit/)
  })

  const shot = path.join(scratchDir, 'style-upload.png')
  fs.writeFileSync(shot, await png('#7bd53a'))
  const style = await styles.createArtStyle({
    title: 'Loader style', positive: 'watercolor', negative: 'lineart',
    images: [{ composite_hash: await image('#d53a7b') }, await storeWorkflowInputAssetFile(shot, { fileName: 'second.png', mimeType: 'image/png', bytes: fs.statSync(shot).size })],
  })

  await t.test('style: prompts and image list; the first image is saved as a run artifact only when wired', async () => {
    const plain = await run(executeLoadArtStyleNode, { style_id: style.id })
    assert.equal(plain.positive.value, 'watercolor')
    assert.equal(plain.negative.value, 'lineart')
    assert.equal(plain.images.value.length, 2)
    assert.equal(plain.image, undefined)
    const wired = await run(executeLoadArtStyleNode, { style_id: String(style.id) }, ['image'])
    assert.match(wired.image.value, /^data:image\//)
    assert.ok(wired.image.storagePath && fs.existsSync(wired.image.storagePath))
    await assert.rejects(run(executeLoadArtStyleNode, {}), /스타일을 골라줘/)
  })

  await t.test('option sources list the libraries by name', async () => {
    assert.ok((await NODE_OPTION_SOURCES.character_settings({ accountId: null })).some((option) => option.value === String(setting.id) && option.label === 'Loader'))
    assert.deepEqual(await NODE_OPTION_SOURCES.art_styles({ accountId: null }), [{ value: String(style.id), label: 'Loader style' }])
  })
})
