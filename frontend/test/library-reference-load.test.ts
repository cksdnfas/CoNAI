import assert from 'node:assert/strict'
import test from 'node:test'
import { SNAPREF_SIMPLE_UNUSED, snapRefSimpleReferenceKey } from '@conai/shared'
import { appendSnapRefSimplePictures } from '../src/features/image-generation/components/snapref-simple-utils'
import { placeNaiCharacterReference } from '../src/features/image-generation/components/use-nai-form-controller'
import { canLoadHistorySettings, mapHistoryRecordToImageRecord } from '../src/features/image-generation/components/generation-history-panel-helpers'
import {
  DEFAULT_IMAGE_API_FORM,
  buildImageApiPayload,
  imageApiFormFromPayload,
  imageApiFormFromPreset,
  imageApiPresetOptions,
  imageApiReferenceSources,
  imageApiReferenceStubs,
  isOpenAiDraftSizeValid,
  normalizeImageApiForm,
  readImageApiReferenceStubs,
  resolveGeminiDraftOptions,
} from '../src/features/image-generation/image-api-draft'
import type { GenerationHistoryRecord } from '../src/lib/api-image-generation-types'

const image = (fileName: string) => ({ dataUrl: `data:image/png;base64,${fileName}`, fileName, mimeType: 'image/png' })

test('SnapRef: loaded pictures fill an empty picture 1 first, then follow the used ones up to the limit', () => {
  const first = appendSnapRefSimplePictures({ [snapRefSimpleReferenceKey(1)]: '' }, ['a', 'b'])
  assert.equal(first.added, 2)
  assert.equal(first.value[snapRefSimpleReferenceKey(1)], 'a')
  assert.equal(first.value[snapRefSimpleReferenceKey(2)], 'b')
  assert.equal(first.value[snapRefSimpleReferenceKey(3)], SNAPREF_SIMPLE_UNUSED)

  const full = appendSnapRefSimplePictures(first.value, Array.from({ length: 10 }, (_, index) => `p${index}`))
  assert.equal(full.added, 6)
  assert.equal(full.value[snapRefSimpleReferenceKey(8)], 'p5')
})

test('NAI: a style image goes in as a style reference; a character image keeps the row type', () => {
  const added = placeNaiCharacterReference([], null, image('style.png'), 'style')
  assert.equal(added[0].type, 'style')
  const replaced = placeNaiCharacterReference([{ type: 'character', strength: '0.6', fidelity: '1' }], 0, image('char.png'))
  assert.equal(replaced[0].type, 'character')
  assert.equal(replaced[0].image?.fileName, 'char.png')
})

test('Image API: a reference from the library sends where it came from, even after resizing; an upload does not', () => {
  const kept = 'a'.repeat(48)
  const resized = 'b'.repeat(48)
  const payload = buildImageApiPayload({ ...DEFAULT_IMAGE_API_FORM, references: [{ ...image('kept.png'), compositeHash: kept }, { ...image('resized.webp'), sourceCompositeHash: resized }, image('upload.png')] }, 'a fox')
  assert.deepEqual(payload.references?.map((reference) => reference.source_composite_hash), [kept, resized, undefined])
})

test('Image API: the saved draft keeps only library hashes, so a reload can load those slots back; uploads come back empty', () => {
  const kept = 'a'.repeat(48)
  const resized = 'b'.repeat(48)
  const references = [{ ...image('kept.png'), compositeHash: kept }, { ...image('resized.webp'), sourceCompositeHash: resized }, image('upload.png'), null]
  const saved = JSON.parse(JSON.stringify({ ...DEFAULT_IMAGE_API_FORM, references: imageApiReferenceStubs(references) }))
  assert.equal(JSON.stringify(saved).includes('data:'), false, 'no image bytes in storage')
  const stubs = [{ sourceCompositeHash: kept, fileName: 'kept.png' }, { sourceCompositeHash: resized, fileName: 'resized.webp' }, null, null]
  assert.deepEqual(readImageApiReferenceStubs(saved), stubs)
  assert.deepEqual(normalizeImageApiForm(saved).references, [null, null, null, null], 'slots stay in place, empty until loaded')
  assert.deepEqual(imageApiReferenceSources({ references: [{ label: 'kept.png', source_composite_hash: kept, sha256: 'x', data_url: null }, { sha256: 'y' }] }), [stubs[0], null])
})

test('Image API: OpenAI 1536x1024, 1024x1536 and custom valid sizes round-trip through history and presets', () => {
  const payloadSize = (form: typeof DEFAULT_IMAGE_API_FORM, prompt: string) => {
    const payload = buildImageApiPayload(form, prompt)
    return 'size' in payload ? payload.size : undefined
  }
  const landscape = imageApiFormFromPayload({ provider: 'openai', prompt: 'wide', size: '1536x1024' }, DEFAULT_IMAGE_API_FORM)
  assert.deepEqual([landscape.openaiRatio, landscape.openaiTier, landscape.openaiCustomSize], ['3:2', '1.5K', ''])
  assert.equal(payloadSize(landscape, 'wide'), '1536x1024')

  const portrait = imageApiFormFromPayload({ provider: 'openai', prompt: 'tall', size: '1024x1536' }, DEFAULT_IMAGE_API_FORM)
  assert.deepEqual([portrait.openaiRatio, portrait.openaiTier, portrait.openaiCustomSize], ['2:3', '1.5K', ''])
  assert.equal(payloadSize(portrait, 'tall'), '1024x1536')

  const custom = imageApiFormFromPayload({ provider: 'openai', prompt: 'banner', size: '1280x720' }, DEFAULT_IMAGE_API_FORM)
  assert.deepEqual([custom.openaiRatio, custom.openaiCustomSize], ['custom', '1280x720'])
  assert.equal(isOpenAiDraftSizeValid(custom), true)
  assert.equal(payloadSize(custom, 'banner'), '1280x720')
  assert.equal(imageApiPresetOptions(custom).size, '1280x720')

  const presetRestored = imageApiFormFromPreset({ provider: 'openai', model: '', options: { size: '1280x720', quality: 'high', background: 'auto', output_format: 'png' } })
  assert.deepEqual([presetRestored.openaiRatio, presetRestored.openaiCustomSize, presetRestored.openaiQuality], ['custom', '1280x720', 'high'])

  const invalidCustom = { ...DEFAULT_IMAGE_API_FORM, openaiRatio: 'custom', openaiCustomSize: '1000x1000' }
  assert.equal(isOpenAiDraftSizeValid(invalidCustom), false)
  const invalidPayload = imageApiFormFromPayload({ provider: 'openai', prompt: 'bad', size: '1000x1000' }, DEFAULT_IMAGE_API_FORM)
  assert.deepEqual([invalidPayload.openaiRatio, invalidPayload.openaiCustomSize], ['auto', ''])
})

test('Image API: Nano Banana 3 options and special tasks round-trip through draft, payload and presets', () => {
  const nb3Form = imageApiFormFromPayload({
    provider: 'gemini',
    model: 'gemini-nano-banana-3',
    prompt: 'compass icon',
    aspect_ratio: '8:1',
    image_size: '8K',
    background: 'transparent',
    output_format: 'png',
    thinking_level: 'high',
    google_search: 'web_and_image',
  }, DEFAULT_IMAGE_API_FORM)
  const nb3Payload = buildImageApiPayload(nb3Form, 'compass icon') as Record<string, unknown>
  assert.deepEqual(
    [nb3Payload.aspect_ratio, nb3Payload.image_size, nb3Payload.background, nb3Payload.output_format, nb3Payload.thinking_level, nb3Payload.google_search],
    ['8:1', '8K', 'transparent', 'png', 'high', 'web_and_image'],
  )
  assert.deepEqual(imageApiPresetOptions(nb3Form), {
    aspect_ratio: '8:1',
    image_size: '8K',
    background: 'transparent',
    output_format: 'png',
    thinking_level: 'high',
    google_search: 'web_and_image',
  })

  // Model & task capability gating for Google Search grounding
  assert.deepEqual(
    resolveGeminiDraftOptions({ ...nb3Form, models: { openai: '', gemini: 'gemini-3-pro-image' } }).googleSearchModes,
    ['off', 'web'],
  )
  assert.equal(
    resolveGeminiDraftOptions({ ...nb3Form, models: { openai: '', gemini: 'gemini-3-pro-image' } }).googleSearch,
    'off',
    'web_and_image resets to off when switched to a web-only model',
  )
  assert.deepEqual(
    resolveGeminiDraftOptions({ ...nb3Form, models: { openai: '', gemini: 'gemini-3.1-flash-lite-image' } }).googleSearchModes,
    [],
  )
  assert.deepEqual(
    resolveGeminiDraftOptions({ ...nb3Form, geminiTask: 'upscale' }).googleSearchModes,
    [],
  )

  const upscaleForm = imageApiFormFromPayload({ provider: 'gemini', task: 'upscale', image_size: '4K' }, DEFAULT_IMAGE_API_FORM)
  const upscalePayload = buildImageApiPayload({ ...upscaleForm, references: [image('src.png')] }, 'ignored') as Record<string, unknown>
  assert.equal(upscalePayload.task, 'upscale')
  assert.equal(upscalePayload.image_size, '4K')
  assert.equal('prompt' in upscalePayload, false)
  assert.equal('aspect_ratio' in upscalePayload, false)

  const maskForm = imageApiFormFromPayload({ provider: 'gemini', task: 'mask_edit', prompt: 'edit mug', image_size: '2K' }, DEFAULT_IMAGE_API_FORM)
  assert.equal(maskForm.geminiBaseImage, null)
  assert.equal(maskForm.geminiMaskImage, null)
  const maskPayload = buildImageApiPayload({ ...maskForm, geminiBaseImage: image('base.png'), geminiMaskImage: image('mask.png') }, 'edit mug') as Record<string, unknown>
  assert.equal(maskPayload.task, 'mask_edit')
  assert.equal('image' in maskPayload && 'mask' in maskPayload, true)
  assert.equal('aspect_ratio' in maskPayload, false)
})

test('a module-graph result offers copy prompt but not load settings', () => {
  const record = { id: 7, service_type: 'comfyui', generation_status: 'completed', graph_execution_id: 3 } as GenerationHistoryRecord
  assert.equal(mapHistoryRecordToImageRecord(record).graph_execution_id, 3)
  assert.equal(canLoadHistorySettings(mapHistoryRecordToImageRecord(record)), false)
  assert.equal(canLoadHistorySettings(mapHistoryRecordToImageRecord({ ...record, graph_execution_id: null })), true)
  assert.equal(canLoadHistorySettings({}), true, 'an image detail without the field is a provider result')
})
