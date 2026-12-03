import { createContext } from 'react'

/**
 * Whether a tile's hover quick actions stay in the tab order. The list turns one off only when the same action is
 * reachable by keyboard from the tile's own activation (the viewer / detail page); the default keeps both tabbable.
 */
export const ImageListQuickActionTabStopsContext = createContext({ reference: true, edit: true })
