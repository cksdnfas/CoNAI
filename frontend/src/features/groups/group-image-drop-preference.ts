import { useState } from 'react'

export type GroupImageDropAction = 'add' | 'move'
export type GroupImageDropPreference = GroupImageDropAction | null

const STORAGE_KEY = 'conai:groups:image-drop-action:v1'

export const GROUP_IMAGE_DROP_LABELS = {
  ask: { ko: '매번 묻기', en: 'Always ask' },
  add: { ko: '항상 추가', en: 'Always add' },
  move: { ko: '항상 이동', en: 'Always move' },
}

export function useGroupImageDropPreference() {
  const [preference, setPreference] = useState<GroupImageDropPreference>(() => {
    try {
      const stored = window.localStorage.getItem(STORAGE_KEY)
      return stored === 'add' || stored === 'move' ? stored : null
    } catch {
      return null
    }
  })

  const savePreference = (next: GroupImageDropPreference) => {
    setPreference(next)
    try {
      if (next === null) window.localStorage.removeItem(STORAGE_KEY)
      else window.localStorage.setItem(STORAGE_KEY, next)
    } catch {
      // 저장소가 차단되면 현재 페이지에서만 기억한다.
    }
  }

  return [preference, savePreference] as const
}
