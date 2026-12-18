import { useId, useState } from 'react'
import { SegmentedControl } from '@/components/common/segmented-control'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Modal, ModalBody } from '@/components/ui/modal'
import { useI18n } from '@/i18n'
import { GROUP_IMAGE_DROP_LABELS, type GroupImageDropAction, type GroupImageDropPreference } from '../group-image-drop-preference'
import { GroupModalFooter, GroupModalRow } from './group-modal-parts'

const dropDescription = {
  ko: '추가는 현재 그룹에도 남기고, 이동은 현재 그룹과 하위 그룹에서 빼고 옮겨.',
  en: 'Add keeps existing memberships. Move removes them from this group and its subgroups except the target branch.',
}

export function GroupImageDropDialog({ targetName, count, onClose, onConfirm }: {
  targetName: string
  count: number
  onClose: () => void
  onConfirm: (action: GroupImageDropAction, remember: boolean) => void
}) {
  const { t, formatNumber } = useI18n()
  const [remember, setRemember] = useState(false)
  const checkboxId = useId()
  return (
    <Modal
      open
      size="sm"
      onClose={onClose}
      title={t({ ko: '‘{name}’ 그룹에 이미지 {count}장을 어떻게 넣을까?', en: 'How should we put {count} images in “{name}”?' }, { name: targetName, count: formatNumber(count) })}
      description={t(dropDescription)}
    >
      <ModalBody>
        <GroupModalRow label={t({ ko: '다음부터 묻지 않기', en: 'Don’t ask again' })} htmlFor={checkboxId}>
          <Checkbox id={checkboxId} checked={remember} onCheckedChange={(value) => setRemember(value === true)} />
        </GroupModalRow>
      </ModalBody>
      <GroupModalFooter>
        <Button variant="secondary" onClick={() => onConfirm('add', remember)}>{t({ ko: '추가', en: 'Add' })}</Button>
        <Button variant="default" onClick={() => onConfirm('move', remember)}>{t({ ko: '이동', en: 'Move' })}</Button>
      </GroupModalFooter>
    </Modal>
  )
}

export function GroupImageDropPreferenceDialog({ preference, onSave, onClose }: {
  preference: GroupImageDropPreference
  onSave: (value: GroupImageDropPreference) => void
  onClose: () => void
}) {
  const { t } = useI18n()
  const [choice, setChoice] = useState(preference)
  const title = t({ ko: '이미지 드래그 동작', en: 'Image drop behavior' })
  return (
    <Modal open size="sm" onClose={onClose} title={title} description={t(dropDescription)}>
      <ModalBody>
        <SegmentedControl
          fullWidth
          ariaLabel={title}
          value={choice ?? 'ask'}
          items={Object.entries(GROUP_IMAGE_DROP_LABELS).map(([value, label]) => ({ value, label: t(label) }))}
          onChange={(value) => setChoice(value === 'add' || value === 'move' ? value : null)}
        />
      </ModalBody>
      <GroupModalFooter>
        <Button onClick={() => onSave(choice)}>{t({ ko: '저장', en: 'Save' })}</Button>
      </GroupModalFooter>
    </Modal>
  )
}
