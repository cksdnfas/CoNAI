import assert from 'node:assert/strict'
import { test } from 'node:test'
import { OPENAI_IMAGE_RATIOS, OPENAI_IMAGE_TIERS, isValidOpenAiImageSize, resolveOpenAiImageSize } from '@conai/shared'

test('every OpenAI ratio and tier resolves to a size the API accepts', () => {
  for (const ratio of OPENAI_IMAGE_RATIOS) {
    for (const tier of OPENAI_IMAGE_TIERS) {
      const size = resolveOpenAiImageSize(ratio, tier)
      assert.ok(isValidOpenAiImageSize(size), `${ratio} ${tier} -> ${size}`)
    }
  }
  assert.equal(resolveOpenAiImageSize('1:1', '1K'), '1024x1024')
  assert.equal(resolveOpenAiImageSize('3:2', '1.5K'), '1536x1024')
  assert.equal(resolveOpenAiImageSize('2:3', '1.5K'), '1024x1536')
  assert.equal(resolveOpenAiImageSize('16:9', '4K'), '3840x2160')
  assert.equal(resolveOpenAiImageSize('1:1', '4K'), '2160x2160')
  assert.equal(resolveOpenAiImageSize('auto', '2K'), 'auto')
  assert.equal(isValidOpenAiImageSize('1000x1000'), false)
  assert.equal(isValidOpenAiImageSize('3840x1024'), false)
})
