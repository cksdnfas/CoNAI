// The canvas: region boxes, and drawing, moving and resizing them with a mouse, a finger or the keyboard.
import { t } from './lang.js'
import { KINDS, REGION_COLORS, normalizeBox, setBoxPixels } from './layout.js'

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']
/** The least size, as a part of the canvas, a handle leaves. */
const LEAST = 0.03

export const regionColor = (index) => REGION_COLORS[index % REGION_COLORS.length]
export const kindLabel = (item) => KINDS.find((kind) => kind.id === item.label)?.label ?? ''
/** The accessible name of a region, on the canvas and in the list. */
export const regionName = (item, index) => [t({ ko: `영역 ${index + 1}`, en: `Region ${index + 1}` }), kindLabel(item), item.label === 'text' && item.text, item.caption.slice(0, 80)].filter(Boolean).join(', ')

/**
 * `state` is read live and `size()` gives the canvas in pixels. `select(index, options)`, `moved()` during a drag, `changed(group)`
 * after an edit, `remove(index)` and `hovered(index)` tell the page what happened; `focusPrompt()` runs after a mouse picked or drew a region.
 */
export function createCanvas({ canvas, state, size, select, moved, changed, remove, hovered, focusPrompt }) {
  const items = () => state.draft.items
  let drag = null

  function place(element, index) {
    const item = items()[index]
    const [x0, y0, x1, y1] = item.box
    const width = (x1 - x0) * canvas.clientWidth, height = (y1 - y0) * canvas.clientHeight
    const selected = index === state.sel
    element.style.cssText = `--c:${regionColor(index)};left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%`
    element.classList.toggle('selected', selected)
    element.classList.toggle('narrow', width < 84)
    element.classList.toggle('small', width < 56 || height < 56)
    element.classList.toggle('below-edge', y0 * canvas.clientHeight >= (selected ? 26 : 20))
    element.setAttribute('aria-pressed', String(selected))
    element.setAttribute('aria-label', regionName(item, index))
    const [number, kind] = element.firstChild.children
    number.textContent = index + 1
    kind.textContent = kindLabel(item)
  }

  function render() {
    while (canvas.children.length > items().length) canvas.lastChild.remove()
    while (canvas.children.length < items().length) {
      const box = document.createElement('div')
      box.className = 'bx'
      box.tabIndex = 0
      box.dataset.index = canvas.children.length
      box.setAttribute('role', 'button')
      box.innerHTML = `<span class="tag"><b></b><span></span></span>${HANDLES.map((handle) => `<span class="handle" data-handle="${handle}"></span>`).join('')}`
      canvas.append(box)
    }
    items().forEach((_, index) => place(canvas.children[index], index))
    highlight(items()[state.hovered] ? state.hovered : null)
  }

  /** One region is hovered on the canvas or in the list: the others step back. */
  function highlight(index) {
    state.hovered = index
    for (const [at, box] of [...canvas.children].entries()) box.classList.toggle('dim', index !== null && at !== index)
  }

  const fractions = (event) => {
    const rect = canvas.getBoundingClientRect()
    return [clamp((event.clientX - rect.left) / rect.width, 0, 1), clamp((event.clientY - rect.top) / rect.height, 0, 1)]
  }

  // Boxes overlap, so the hit is decided by geometry instead of stacking order: the smallest box under the pointer wins
  // (a background box never hides the ones inside it) and equal sizes go to the later, upper one, as in the image detail region map.
  const boxAt = (x, y) => {
    let hit = -1
    let hitArea = Infinity
    items().forEach(({ box: [x0, y0, x1, y1] }, index) => {
      const area = (x1 - x0) * (y1 - y0)
      if (x >= x0 && x <= x1 && y >= y0 && y <= y1 && area <= hitArea) { hit = index; hitArea = area }
    })
    return hit
  }

  /** Puts everything back as it was before the press. */
  const cancel = () => {
    if (!drag) return
    const { mode, index, box, selected } = drag
    drag = null
    if (mode !== 'draw') items()[index].box = box
    else if (index >= 0) items().splice(index, 1)
    select(selected)
  }

  // Dragging a box moves it, its handles resize it, and dragging on empty canvas draws a new one; a plain press on empty canvas deselects.
  canvas.addEventListener('pointerdown', (event) => {
    // A second finger means the first one was not an edit.
    if (!event.isPrimary) { cancel(); return }
    if (event.button !== 0) return
    const [x, y] = fractions(event)
    // Only the selected box has handles, and they keep priority over a smaller box under them.
    const handle = event.target.dataset.handle
    const index = handle ? state.sel : boxAt(x, y)
    drag = { mode: handle ? 'resize' : index >= 0 ? 'move' : 'draw', handle, index, x, y, startX: event.clientX, startY: event.clientY, selected: state.sel, moving: false, box: index >= 0 ? [...items()[index].box] : null }
    if (index >= 0 && index !== state.sel) select(index)
    canvas.setPointerCapture(event.pointerId)
  })

  canvas.addEventListener('pointermove', (event) => {
    if (!event.isPrimary) return
    const [x, y] = fractions(event)
    if (!drag) {
      if (event.pointerType === 'mouse') { const index = boxAt(x, y); highlight(index < 0 ? null : index); hovered(state.hovered) }
      return
    }
    // A press that trembles is still a press.
    if (!drag.moving && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < (event.pointerType === 'touch' ? 6 : 3)) return
    drag.moving = true
    if (drag.mode === 'draw' && drag.index < 0) {
      items().push({ label: 'object', caption: '', text: '', box: [drag.x, drag.y, drag.x, drag.y] })
      drag.index = items().length - 1
      select(drag.index)
    }
    const item = items()[drag.index]
    if (drag.mode === 'move') {
      const [x0, y0, x1, y1] = drag.box
      const width = x1 - x0, height = y1 - y0
      const left = clamp(x0 + x - drag.x, 0, 1 - width), top = clamp(y0 + y - drag.y, 0, 1 - height)
      item.box = [left, top, left + width, top + height]
    } else if (drag.mode === 'resize') {
      const [x0, y0, x1, y1] = drag.box
      const dx = x - drag.x, dy = y - drag.y
      item.box = [
        drag.handle.includes('w') ? clamp(x0 + dx, 0, x1 - LEAST) : x0,
        drag.handle.includes('n') ? clamp(y0 + dy, 0, y1 - LEAST) : y0,
        drag.handle.includes('e') ? clamp(x1 + dx, x0 + LEAST, 1) : x1,
        drag.handle.includes('s') ? clamp(y1 + dy, y0 + LEAST, 1) : y1,
      ]
    } else {
      item.box = [Math.min(drag.x, x), Math.min(drag.y, y), Math.max(drag.x, x), Math.max(drag.y, y)]
    }
    place(canvas.children[drag.index], drag.index)
    moved()
  })

  canvas.addEventListener('pointerup', (event) => {
    if (!drag || !event.isPrimary) return
    const { mode, index, moving } = drag
    if (mode === 'draw' && !moving) { drag = null; select(-1); return }
    if (mode === 'draw') {
      const box = normalizeBox(items()[index].box)
      if (!box) { cancel(); return }
      items()[index].box = box
    }
    drag = null
    if (moving) changed()
    if (event.pointerType === 'touch') return
    if (mode === 'draw' || !moving) focusPrompt()
    else canvas.children[index]?.focus({ preventScroll: true })
  })
  canvas.addEventListener('pointercancel', cancel)
  canvas.addEventListener('pointerleave', () => { if (!drag) { highlight(null); hovered(null) } })
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && drag) { event.preventDefault(); cancel() } })

  canvas.addEventListener('keydown', (event) => {
    const index = Number(event.target.closest('.bx')?.dataset.index)
    const item = items()[index]
    if (!item || drag || event.ctrlKey || event.metaKey || event.altKey) return
    const step = { ArrowLeft: ['x', -1], ArrowRight: ['x', 1], ArrowUp: ['y', -1], ArrowDown: ['y', 1] }[event.key]
    if (step) {
      const axis = step[0] === 'x' ? 0 : 1, pixels = size()
      if (index !== state.sel) select(index)
      item.box = setBoxPixels(item.box, pixels, step[0], item.box[axis] * pixels[axis] + step[1] * (event.shiftKey ? 10 : 1))
      changed(`nudge:${index}`)
    } else if (event.key === 'Enter' || event.key === ' ') { select(index); if (event.key === 'Enter') focusPrompt() }
    else if (event.key === 'Delete' || event.key === 'Backspace') remove(index)
    else if (event.key === 'Escape') select(-1)
    else return
    event.preventDefault()
  })

  // Labels and handles depend on the size of a box in pixels.
  new ResizeObserver(render).observe(canvas)
  return { render, highlight }
}
