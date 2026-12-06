import assert from 'node:assert/strict'
import test from 'node:test'
import { SNAPREF_SIMPLE_UNUSED, snapRefSimpleReferenceKey } from '@conai/shared'
import { appendSnapRefSimplePictures } from '../src/features/image-generation/components/snapref-simple-utils'
import { placeNaiCharacterReference } from '../src/features/image-generation/components/use-nai-form-controller'
import { DEFAULT_IMAGE_API_FORM, buildImageApiPayload } from '../src/features/image-generation/image-api-draft'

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
