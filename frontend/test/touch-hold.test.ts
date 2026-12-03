import assert from 'node:assert/strict'
import { test } from 'node:test'
import { TOUCH_HOLD_LINGER_MS, TOUCH_HOLD_MS, createTouchHold } from '../src/lib/touch-hold'

function fakeTimers() {
  let now = 0
  let nextId = 1
  const pending = new Map<number, { at: number; fn: () => void }>()
  return {
    setTimeout: (fn: () => void, ms: number) => {
      pending.set(nextId, { at: now + ms, fn })
      return nextId++
    },
    clearTimeout: (id: unknown) => { pending.delete(id as number) },
    advance(ms: number) {
      now += ms
      for (const [id, timer] of [...pending]) {
        if (timer.at <= now) {
          pending.delete(id)
          timer.fn()
        }
      }
    },
  }
}

const touch = (x = 0, y = 0) => ({ pointerType: 'touch', clientX: x, clientY: y })

test('a hold opens the tooltip, the lift keeps it briefly and swallows the click', () => {
  const timers = fakeTimers()
  const states: boolean[] = []
  const hold = createTouchHold((open) => states.push(open), timers)
  hold.down(touch())
  timers.advance(TOUCH_HOLD_MS)
  assert.deepEqual(states, [true])
  hold.up()
  assert.equal(hold.active(), true)
  timers.advance(TOUCH_HOLD_LINGER_MS)
  assert.deepEqual(states, [true, false])
  assert.equal(hold.consumeClick(), true)
  assert.equal(hold.consumeClick(), false)
})

test('a normal tap shows nothing and its click goes through', () => {
  const timers = fakeTimers()
  const states: boolean[] = []
  const hold = createTouchHold((open) => states.push(open), timers)
  hold.down(touch())
  timers.advance(TOUCH_HOLD_MS - 100)
  hold.up()
  timers.advance(5000)
  assert.deepEqual(states, [])
  assert.equal(hold.consumeClick(), false)
})

test('moving the finger cancels the hold; a mouse never starts one', () => {
  const timers = fakeTimers()
  const states: boolean[] = []
  const hold = createTouchHold((open) => states.push(open), timers)
  hold.down(touch(0, 0))
  hold.move(touch(0, 30))
  timers.advance(TOUCH_HOLD_MS * 2)
  hold.down({ pointerType: 'mouse', clientX: 0, clientY: 0 })
  timers.advance(TOUCH_HOLD_MS * 2)
  assert.deepEqual(states, [])
  assert.equal(hold.active(), false)
})
