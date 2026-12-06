import { FileText, Gem } from 'lucide-react'
import { FILE_NAMING_LIMITS } from '@conai/shared'
import { IconInputField } from '@/components/common/search-field'
import { IconButton } from '@/components/ui/icon-button'
import { useI18n } from '@/i18n'
import { useGenerationFileName, useGenerationLosslessPng } from '../generation-file-name-store'

/**
 * The `filename` layout block of the generation screens: the name new results are stored under, and with
 * `losslessToggle` (screens that send the save options) the shared "무손실 PNG 저장" switch.
 */
export function GenerationFileNameField({ losslessToggle = false }: { losslessToggle?: boolean }) {
  const { t } = useI18n()
  const { fileName, setFileName } = useGenerationFileName()
  const { losslessPng, setLosslessPng } = useGenerationLosslessPng()
  const field = (
    <IconInputField
      icon={FileText}
      value={fileName}
      onChange={setFileName}
      placeholder={t({ ko: '파일 이름', en: 'File name' })}
      clearLabel={t({ ko: '파일 이름 지우기', en: 'Clear file name' })}
      maxLength={FILE_NAMING_LIMITS.stemLength}
      autoComplete="off"
      spellCheck={false}
    />
  )
  if (!losslessToggle) return field
  return (
    <div className="flex min-w-0 items-center gap-1">
      {field}
      <IconButton variant="ghost" active={losslessPng} label={t({ ko: '무손실 PNG 저장', en: 'Save as lossless PNG' })} onClick={() => setLosslessPng(!losslessPng)}>
        <Gem />
      </IconButton>
    </div>
  )
}
