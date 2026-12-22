// Masonry by columns: each tile goes under the shortest column, so appending a page never moves earlier tiles.
// Heights are tracked as height/width ratios (every column has the same width).
export function masonry(container, { columnWidth, gap = 6 }) {
  let columns = [], heights = [], items = []
  function place(item) {
    const index = heights.indexOf(Math.min(...heights))
    columns[index].append(item.node); heights[index] += item.ratio
  }
  /** Reads the width once; call it after the container moved. */
  function layout() {
    const width = container.clientWidth, wanted = Math.max(2, Math.floor((width + gap) / (columnWidth(width) + gap)))
    if (!width || (wanted === columns.length && container.contains(columns[0]))) return
    columns = Array.from({ length: wanted }, () => { const column = document.createElement('div'); column.className = 'masonry-col'; return column })
    heights = columns.map(() => 0)
    container.replaceChildren(...columns)
    for (const item of items) place(item)
  }
  if (typeof ResizeObserver === 'function') new ResizeObserver(() => { if (items.length) layout() }).observe(container)
  return {
    layout,
    /** Adds a page of `[node, ratio]` (ratio = height / width of the tile). */
    add(page) {
      layout()
      for (const [node, ratio] of page) { const item = { node, ratio: ratio + gap / 150 }; items.push(item); if (columns.length) place(item) }
    },
    clear() { items = []; columns = []; heights = []; container.replaceChildren() },
    get size() { return items.length },
  }
}
