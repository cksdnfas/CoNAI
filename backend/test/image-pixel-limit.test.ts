import assert from 'node:assert/strict'
import { test } from 'node:test'
import sharp from 'sharp'
import { fitImageToPixelLimit } from '@conai/shared'
import { ImageMetadataWriteService } from '../src/services/imageMetadataWriteService'

const FOUR_K = 3840 * 2160

test('the pixel budget treats every aspect ratio and orientation alike', () => {
  assert.deepEqual(fitImageToPixelLimit(3840, 2160, FOUR_K), { width: 3840, height: 2160 })
  assert.deepEqual(fitImageToPixelLimit(2160, 3840, FOUR_K), { width: 2160, height: 3840 })
  assert.deepEqual(fitImageToPixelLimit(1664, 2432, FOUR_K), { width: 1664, height: 2432 }, 'never enlarges')
  for (const [w, h] of [[5040, 2160], [2160, 5040], [4096, 4096], [7680, 2160]]) {
    const out = fitImageToPixelLimit(w, h, FOUR_K)
    assert.ok(out.width * out.height <= FOUR_K, `${w}x${h} fits`)
    assert.ok(out.width * out.height > FOUR_K * 0.998, `${w}x${h} keeps the budget`)
    assert.ok(Math.abs(out.width / out.height - w / h) < 0.01, `${w}x${h} keeps its ratio`)
  }
})

test('saving shrinks a 21:9 image to the pixel budget instead of a fixed box', async () => {
  const input = await sharp({ create: { width: 5040, height: 2160, channels: 3, background: '#336699' } }).png().toBuffer()
  const { info } = await ImageMetadataWriteService.writeBufferAsFormatBuffer(input, { format: 'webp', maxPixels: FOUR_K })
  assert.deepEqual({ width: info.width, height: info.height }, fitImageToPixelLimit(5040, 2160, FOUR_K))
  const portrait = await sharp({ create: { width: 2160, height: 3840, channels: 3, background: '#336699' } }).png().toBuffer()
  const kept = await ImageMetadataWriteService.writeBufferAsFormatBuffer(portrait, { format: 'webp', maxPixels: FOUR_K })
  assert.deepEqual({ width: kept.info.width, height: kept.info.height }, { width: 2160, height: 3840 })
})
