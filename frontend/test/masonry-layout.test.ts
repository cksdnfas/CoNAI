import assert from 'node:assert/strict'
import { test } from 'node:test'
import { layoutMasonry } from '../src/lib/masonry-layout'

test('the next card goes under the shortest column, not under a tall one', () => {
  // Two portrait cards and a square one fill the first row; the next square card belongs under the square one.
  const layout = layoutMasonry([630, 630, 357, 357], 3, 4)
  assert.deepEqual(layout.columns, [0, 1, 2, 2])
  assert.deepEqual(layout.tops, [0, 0, 0, 361])
  assert.equal(layout.height, 718)
})

test('equal columns fill left to right, ignoring sub-pixel measurement noise', () => {
  assert.deepEqual(layoutMasonry([300, 300.4, 299.7, 100, 100, 100], 3, 0).columns, [0, 1, 2, 0, 1, 2])
})

test('an empty list has no height', () => {
  assert.deepEqual(layoutMasonry([], 3, 8), { columns: [], tops: [], height: 0 })
})
