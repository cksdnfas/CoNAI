import { useQuery } from '@tanstack/react-query'
import type { ChatPageField } from '@conai/shared'
import { useI18n } from '@/i18n'
import { getRuntimeImageSaveSettings } from '@/lib/api-settings'
import { DEFAULT_IMAGE_SAVE_SETTINGS } from '@/lib/image-save-output'
import { useGenerationFileName, useGenerationLosslessPng } from '../generation-file-name-store'

/** The same runtime image-save settings and queue payload for every generation surface, with the typed file name. */
export function useGenerationImageSaveOptions(enabled = true) {
  const query = useQuery({
    queryKey: ['runtime-image-save-settings'],
    queryFn: getRuntimeImageSaveSettings,
    enabled,
  })
  const settings = query.data?.imageSave ?? DEFAULT_IMAGE_SAVE_SETTINGS
  const { requestFileName } = useGenerationFileName()
  const { losslessPng } = useGenerationLosslessPng()
  return {
    settings,
    options: {
      // Lossless PNG overrides the save settings for this request: no resize, no lossy re-encode.
      format: losslessPng ? 'png' as const : settings.defaultFormat,
      quality: settings.quality,
      resizeEnabled: losslessPng ? false : settings.resizeEnabled,
      maxPixels: settings.maxPixels,
      ...(requestFileName ? { fileName: requestFileName } : {}),
    },
  }
}

const LOSSLESS_PNG_CHAT_FIELD = 'losslessPng'

/** The lossless-PNG switch for a generation page's assistant: `take` splits it off a patch, `commit` sets it once the rest applied. */
export function useLosslessPngChatField(enabled = true) {
  const { t } = useI18n()
  const { losslessPng, setLosslessPng } = useGenerationLosslessPng()
  const fields: ChatPageField[] = enabled
    ? [{ id: LOSSLESS_PNG_CHAT_FIELD, label: t({ ko: '무손실 PNG 저장 (원본 크기, 모든 엔진 공통)', en: 'Lossless PNG save (original size, all engines)' }), type: 'boolean', value: losslessPng }]
    : []
  return {
    fields,
    take<T extends Record<string, unknown>>(patch: T) {
      const { [LOSSLESS_PNG_CHAT_FIELD]: next, ...rest } = patch
      return { rest, commit: () => { if (typeof next === 'boolean') setLosslessPng(next) } }
    },
  }
}
