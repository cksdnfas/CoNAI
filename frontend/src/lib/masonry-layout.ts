export interface MasonryLayout {
  /** Column of each item, by item index. */
  columns: number[]
  /** Top offset of each item inside the list, by item index. */
  tops: number[]
  /** Height of the tallest column. */
  height: number
}

/** Sub-pixel differences between measured heights must not pull an item away from the leftmost of equal columns. */
const TIE_TOLERANCE_PX = 1

/** Masonry placement: each item, in list order, goes to the column that currently ends highest (leftmost on a tie). */
export function layoutMasonry(heights: readonly number[], columnCount: number, rowGap: number): MasonryLayout {
  const bottoms = Array.from({ length: Math.max(1, columnCount) }, () => 0)
  const columns: number[] = []
  const tops: number[] = []
  for (const height of heights) {
    let column = 0
    for (let candidate = 1; candidate < bottoms.length; candidate++) {
      if (bottoms[candidate] < bottoms[column] - TIE_TOLERANCE_PX) column = candidate
    }
    columns.push(column)
    tops.push(bottoms[column])
    bottoms[column] += height + rowGap
  }
  return { columns, tops, height: heights.length > 0 ? Math.max(...bottoms) - rowGap : 0 }
}
