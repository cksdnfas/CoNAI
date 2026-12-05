import type { AriaLabelConfig } from '@xyflow/react'
import type { TranslationInput } from '@/i18n'

/** React Flow's own canvas controls and screen reader hints, in the app's language (its defaults are English). */
export function getReactFlowAriaLabels(t: (input: TranslationInput) => string): Partial<AriaLabelConfig> {
  const moved: Record<string, TranslationInput> = {
    up: { ko: '위로', en: 'up' },
    down: { ko: '아래로', en: 'down' },
    left: { ko: '왼쪽으로', en: 'left' },
    right: { ko: '오른쪽으로', en: 'right' },
  }
  return {
    'node.a11yDescription.default': t({ ko: 'Enter나 Space로 노드를 골라. Delete로 지우고 Esc로 취소해.', en: 'Press enter or space to select a node. Press delete to remove it and escape to cancel.' }),
    'node.a11yDescription.keyboardDisabled': t({ ko: 'Enter나 Space로 노드를 골라. 화살표 키로 옮기고 Delete로 지우고 Esc로 취소해.', en: 'Press enter or space to select a node. You can then use the arrow keys to move the node around. Press delete to remove it and escape to cancel.' }),
    'node.a11yDescription.ariaLiveMessage': ({ direction, x, y }) => {
      const where = t(moved[direction] ?? direction)
      return t({ ko: `고른 노드를 ${where} 옮겼어. 새 위치 x: ${x}, y: ${y}`, en: `Moved selected node ${where}. New position, x: ${x}, y: ${y}` })
    },
    'edge.a11yDescription.default': t({ ko: 'Enter나 Space로 연결을 골라. Delete로 지우고 Esc로 취소해.', en: 'Press enter or space to select an edge. You can then press delete to remove it or escape to cancel.' }),
    'controls.ariaLabel': t({ ko: '캔버스 조작', en: 'Canvas controls' }),
    'controls.zoomIn.ariaLabel': t({ ko: '확대', en: 'Zoom in' }),
    'controls.zoomOut.ariaLabel': t({ ko: '축소', en: 'Zoom out' }),
    'controls.fitView.ariaLabel': t({ ko: '화면에 맞추기', en: 'Fit to view' }),
    'controls.interactive.ariaLabel': t({ ko: '편집 잠금', en: 'Lock editing' }),
    'minimap.ariaLabel': t({ ko: '미니맵', en: 'Mini map' }),
    'handle.ariaLabel': t({ ko: '연결점', en: 'Handle' }),
  }
}
