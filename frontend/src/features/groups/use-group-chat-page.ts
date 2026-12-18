import { buildGroupAutoCollectFilter, GROUP_AUTO_COLLECT_OPERATORS, GROUP_AUTO_COLLECT_RULE_LIMIT, GROUP_AUTO_COLLECT_SCOPES, readGroupAutoCollectRules, type ChatPageData, type ChatPageField, type ChatPageSchema, type ChatPageValue, type GroupAutoCollectRule } from '@conai/shared'
import { useImagePermissions } from '@/features/auth/use-image-permissions'
import { useChatPage, useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { useChatMediaDeleteDescription } from '@/features/images/chat-media-delete-warning'
import { pageAction, pageArray, pageChoice, pageObject, pageText } from '@/features/codex-chat/page-action-helpers'
import { useChatPageDataPermissions } from '@/features/codex-chat/use-chat-page-permissions'
import { useI18n } from '@/i18n'
import type { GroupMutationInput, GroupRecord, GroupWithHierarchy } from '@/types/group'

const pageBoolean: ChatPageSchema = { type: 'boolean' }
const rulesSchema = pageArray(pageObject({
  scope: pageChoice([...GROUP_AUTO_COLLECT_SCOPES]),
  operator: pageChoice([...GROUP_AUTO_COLLECT_OPERATORS]),
  value: pageText(500),
}, ['scope', 'operator', 'value']), GROUP_AUTO_COLLECT_RULE_LIMIT, 1)

interface GroupChatPageInput {
  sourceKey: string
  isCustomSource: boolean
  groups: GroupWithHierarchy[]
  selectedGroupId?: number
  selectedGroup?: GroupRecord | null
  selectedImageIds: string[]
  selectedImageHashes: string[]
  images: Array<{ composite_hash?: string | null; width?: number | null; height?: number | null }>
  availableImages: Array<{ composite_hash?: string | null }>
  assignableGroups: GroupWithHierarchy[]
  fields: ChatPageField[]
  apply: (patch: Record<string, ChatPageValue>) => void
  openGroup: (groupId: number) => void
  selectSource: (source: 'custom' | 'folders') => void
  selectImages: (hashes: string[]) => void
  addImages: (groupId: number) => Promise<void>
  moveImages: (groupId: number) => Promise<void>
  removeImages: () => Promise<void>
  deleteImages: () => Promise<void>
  autoCollectAll: () => Promise<void>
  rebuildFolders: () => Promise<void>
  createGroup: (input: GroupMutationInput) => Promise<unknown>
  updateGroup: (groupId: number, input: GroupMutationInput) => Promise<unknown>
  runAutoCollect: (groupId: number) => Promise<unknown>
  moveGroups: (groupIds: number[], parentId: number | null) => Promise<unknown>
  deleteGroups: (groupIds: number[], cascade: boolean) => Promise<unknown>
}

function rulesArgument(value: ChatPageData | undefined) {
  return value === undefined ? undefined : value as unknown as GroupAutoCollectRule[]
}

/** Chat connection for the group page: view controls plus reviewed group create/edit/move/delete/auto-collect actions. */
export function useGroupChatPage(input: GroupChatPageInput) {
  const { t } = useI18n()
  const { canAssignGroups, canDeleteImages } = useImagePermissions()
  const canReadImages = useChatPageDataPermissions().canReadImages
  const chatPage = useChatPage()
  const deleteDescription = useChatMediaDeleteDescription(input.selectedImageHashes, canDeleteImages && chatPage?.enabled === true)
  const { isCustomSource, groups, selectedGroup } = input
  const editable = isCustomSource && canAssignGroups
  const selected = isCustomSource && selectedGroup && selectedGroup.id === input.selectedGroupId ? selectedGroup : null
  const selectedRules = selected ? readGroupAutoCollectRules(selected.auto_collect_conditions) : null
  const groupIds = groups.slice(0, 511).map((group) => group.id)
  const imageHashes = canReadImages ? input.images.flatMap((image) => image.composite_hash ? [image.composite_hash] : []).slice(0, 100) : []
  const assignableIds = input.assignableGroups.slice(0, 200).map((group) => group.id)
  const moveTargetIds = assignableIds.filter((id) => id !== selected?.id)
  const ruleHelp = t({
    ko: '자동수집 규칙: scope는 positive/negative(프롬프트에 포함된 글), auto_tag(오토 태그, 예: misty_(pokemon)), model, lora, ai_tool(nai/codex/api/comfyui/other). operator는 AND(모두 만족), OR(하나 이상), NOT(제외).',
    en: 'Auto-collect rules: scope positive/negative (prompt text), auto_tag (tagger tag, e.g. misty_(pokemon)), model, lora, ai_tool (nai/codex/api/comfyui/other). operator AND (all), OR (any), NOT (exclude).',
  })

  useChatPageRegistration({
    kind: 'groups', title: t({ ko: '그룹 목록·이미지', en: 'Groups and images' }), resourceId: `${input.sourceKey}:${input.selectedGroupId ?? 'root'}`,
    fields: input.fields,
    actions: [
      pageAction('group.source', t({ ko: '그룹 원본 바꾸기', en: 'Switch group source' }), t({ ko: '커스텀 그룹 또는 감시폴더를 열어.', en: 'Open custom groups or watched folders.' }), pageObject({ source: pageChoice(['custom', 'folders']) }, ['source'])),
      ...(groupIds.length ? [pageAction('group.select', t({ ko: '그룹 열기', en: 'Open group' }), t({ ko: '목록의 그룹을 열어. 연 화면이 바로 돌아오니 이어서 그 그룹을 다룰 수 있어.', en: 'Open a listed group; the opened screen comes back so you can continue with it.' }), pageObject({ id: pageChoice(groupIds) }, ['id']))] : []),
      ...(imageHashes.length ? [pageAction('group.select_images', t({ ko: '이미지 선택', en: 'Select images' }), t({ ko: '현재 불러온 이미지를 해시로 선택해. data.images는 첫 페이지만 보여 줘. 빈 목록은 선택을 지워.', en: 'Select loaded images by hash; data.images shows only the first page. An empty list clears the selection.' }), pageObject({ hashes: pageArray(pageText(48), 100) }, ['hashes']))] : []),
      ...(canAssignGroups && input.selectedImageIds.length && assignableIds.length ? [pageAction('group.add_images', t({ ko: '선택 이미지를 그룹에 추가', en: 'Add selected images to group' }), t({ ko: '선택한 이미지를 커스텀 그룹에 추가해.', en: 'Add selected images to a custom group.' }), pageObject({ groupId: pageChoice(assignableIds) }, ['groupId']), 'save', { inputFields: [], targets: [{ argument: 'groupId', collection: 'assignableGroups', id: 'id', keys: ['name'] }] })] : []),
      ...(editable && selected && input.selectedImageIds.length && moveTargetIds.length ? [pageAction(
        'group.move_images', t({ ko: '선택 이미지를 다른 그룹으로 이동', en: 'Move selected images to another group' }),
        t({ ko: '현재 그룹과 하위 그룹에서 선택 이미지를 빼고 대상 커스텀 그룹으로 옮겨. 대상과 그 하위 그룹의 소속은 유지해.', en: 'Move selected images out of the current group and its subgroups into the target custom group, keeping memberships in the target branch.' }),
        pageObject({ groupId: pageChoice(moveTargetIds) }, ['groupId']), 'save',
        { inputFields: [], targets: [{ argument: 'groupId', collection: 'assignableGroups', id: 'id', keys: ['name'] }] },
      )] : []),
      ...(editable && selected && input.selectedImageIds.length ? [pageAction('group.remove_images', t({ ko: '선택 이미지를 그룹에서 제거', en: 'Remove selected images from group' }), t({ ko: '선택한 이미지를 현재 그룹과 하위 그룹에서 제거해.', en: 'Remove selected images from the current group and its subgroups.' }), undefined, 'save', { inputFields: [] })] : []),
      ...(canDeleteImages && input.selectedImageHashes.length && deleteDescription ? [pageAction('group.delete_images', t({ ko: '선택 이미지 삭제', en: 'Delete selected images' }), deleteDescription, undefined, 'save', { inputFields: [] })] : []),
      ...(editable ? [pageAction('group.auto_collect_all', t({ ko: '전체 자동수집 실행', en: 'Run all auto-collects' }), t({ ko: '모든 커스텀 그룹의 자동수집을 실행해.', en: 'Run auto-collect for all custom groups.' }), undefined, 'save')] : []),
      ...(!isCustomSource && canAssignGroups ? [pageAction('group.rebuild_folders', t({ ko: '감시폴더 재구축', en: 'Rebuild watched folders' }), t({ ko: '감시폴더 그룹을 재구축해.', en: 'Rebuild watched-folder groups.' }), undefined, 'save')] : []),
      ...(editable ? [pageAction('group.create', t({ ko: '그룹 만들기', en: 'Create group' }), t({ ko: '새 그룹을 만들어. parent_id 0은 최상위야. 규칙을 넣으면 자동수집이 켜지고 바로 모으기 시작해. {help}', en: 'Create a group. parent_id 0 means top level. Rules enable auto-collect and start collecting. {help}' }, { help: ruleHelp }), pageObject({
        name: pageText(200), description: pageText(2000), parent_id: pageChoice([0, ...groupIds]), auto_collect_rules: rulesSchema,
      }, ['name']), 'save')] : []),
      ...(editable && selected ? [pageAction('group.update', t({ ko: '선택 그룹 수정', en: 'Edit selected group' }), t({ ko: '선택한 그룹의 이름·설명·자동수집을 바꿔. 준 필드만 바뀌고, auto_collect_rules는 규칙 전체를 교체해. 저장하면 자동수집을 다시 돌려. {help}', en: 'Edit the selected group. Only given fields change; auto_collect_rules replaces every rule. Saving re-runs auto-collect. {help}' }, { help: ruleHelp }), pageObject({
        id: pageChoice([selected.id]), name: pageText(200), description: pageText(2000), auto_collect_enabled: pageBoolean, auto_collect_rules: rulesSchema,
      }, ['id']), 'save')] : []),
      ...(editable && groupIds.length ? [pageAction('group.move', t({ ko: '그룹 옮기기', en: 'Move groups' }), t({ ko: '목록의 그룹들을 다른 그룹 아래로 옮겨. parent_id 0은 최상위야. 선택한 하위 그룹은 선택한 조상과 함께 한 번만 옮기고 moved는 독립적으로 옮긴 선택 루트 수야. 안의 이미지와 하위 그룹도 같이 옮겨져.', en: 'Move listed groups under another group; parent_id 0 means top level. Selected descendants travel once with selected ancestors; moved counts independently moved selection roots. Images and child groups move along.' }), pageObject({
        ids: pageArray(pageChoice(groupIds), 100, 1), parent_id: pageChoice([0, ...groupIds]),
      }, ['ids', 'parent_id']), 'save')] : []),
      ...(isCustomSource && canDeleteImages && groupIds.length ? [pageAction('group.delete', t({ ko: '그룹 삭제', en: 'Delete groups' }), t({ ko: '사용자가 지우라고 한 그룹만 삭제해. 이미지는 지워지지 않고 소속만 풀려. cascade가 true면 하위 그룹도 지우고, 아니면 하위 그룹은 최상위로 올라가.', en: 'Delete only the groups the person asked to delete. Images stay; only memberships go. cascade true also deletes child groups; otherwise they move to the top level.' }), pageObject({
        ids: pageArray(pageChoice(groupIds), 100, 1), cascade: pageBoolean,
      }, ['ids']), 'save')] : []),
      ...(editable && selected?.auto_collect_enabled ? [pageAction('group.auto_collect', t({ ko: '자동수집 다시 실행', en: 'Run auto-collect' }), t({ ko: '선택한 그룹의 자동수집을 한 번 더 돌려.', en: 'Run auto-collect again for the selected group.' }), pageObject({ id: pageChoice([selected.id]) }, ['id']), 'save')] : []),
    ],
    data: {
      groups: groups.slice(0, 512).map((group) => ({ id: group.id, name: group.name, parent_id: group.parent_id ?? 0 })),
      assignableGroups: input.assignableGroups.slice(0, 200).map((group) => ({ id: group.id, name: group.name })),
      selected: {
        groupId: input.selectedGroupId ?? 0,
        imageIds: input.selectedImageIds,
        imageHashes: input.selectedImageHashes,
        ...(selected ? {
          name: selected.name,
          description: selected.description ?? '',
          parent_id: selected.parent_id ?? 0,
          auto_collect_enabled: Boolean(selected.auto_collect_enabled),
          // null: stored conditions the rules cannot express; replacing the rules drops them.
          auto_collect_rules: selectedRules as unknown as ChatPageData,
        } : {}),
      },
      ...(canReadImages ? { images: input.images.slice(0, 100).map((image) => ({ hash: image.composite_hash ?? '', width: image.width ?? 0, height: image.height ?? 0 })) } : {}),
    },
    apply: input.apply,
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      if (id === 'group.source') { input.selectSource(args.source as 'custom' | 'folders'); return }
      if (id === 'group.select') { input.openGroup(Number(args.id)); return }
      if (id === 'group.select_images') {
        const hashes = args.hashes as string[]
        const available = new Set(input.availableImages.map((image) => image.composite_hash))
        if (hashes.some((hash) => !available.has(hash))) throw new Error('현재 불러온 그룹 이미지가 아니야.')
        input.selectImages([...new Set(hashes)])
        return
      }
      if (id === 'group.add_images') { await input.addImages(Number(args.groupId)); return }
      if (id === 'group.move_images') { await input.moveImages(Number(args.groupId)); return }
      if (id === 'group.remove_images') { await input.removeImages(); return }
      if (id === 'group.delete_images') { await input.deleteImages(); return }
      if (id === 'group.auto_collect_all') { await input.autoCollectAll(); return }
      if (id === 'group.rebuild_folders') { await input.rebuildFolders(); return }
      if (id === 'group.create') {
        const rules = rulesArgument(args.auto_collect_rules)
        await input.createGroup({
          name: String(args.name).trim(),
          description: typeof args.description === 'string' && args.description.trim() ? args.description.trim() : null,
          parent_id: Number(args.parent_id) || null,
          auto_collect_enabled: Boolean(rules?.length),
          auto_collect_conditions: rules?.length ? buildGroupAutoCollectFilter(rules) : undefined,
        })
        return
      }
      if (id === 'group.move' || id === 'group.delete') {
        const requested = new Set((Array.isArray(args.ids) ? args.ids : []).map(Number))
        const ids = groups.filter((group) => requested.has(group.id)).map((group) => group.id)
        if (ids.length !== requested.size || ids.length === 0) throw new Error('목록에 없는 그룹이 있어. 다시 요청해줘.')
        if (id === 'group.move') await input.moveGroups(ids, Number(args.parent_id) || null)
        else await input.deleteGroups(ids, args.cascade === true)
        return
      }
      if (!selected || Number(args.id) !== selected.id) throw new Error('선택한 그룹이 바뀌었어. 다시 요청해줘.')
      if (id === 'group.auto_collect') { await input.runAutoCollect(selected.id); return }
      if (id !== 'group.update') throw new Error('등록되지 않은 그룹 작업이야.')
      const rules = rulesArgument(args.auto_collect_rules)
      const enabled = typeof args.auto_collect_enabled === 'boolean' ? args.auto_collect_enabled : rules ? true : Boolean(selected.auto_collect_enabled)
      if (rules && !enabled) throw new Error('규칙을 넣으면서 자동수집을 끌 수는 없어.')
      const stored = selected.auto_collect_conditions?.trim()
      if (enabled && !rules && !stored) throw new Error('이 그룹엔 자동수집 조건이 없어. 규칙을 같이 넣어줘.')
      await input.updateGroup(selected.id, {
        name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : selected.name,
        description: typeof args.description === 'string' ? args.description.trim() || null : selected.description ?? null,
        color: selected.color ?? null,
        parent_id: selected.parent_id ?? null,
        emoticon_enabled: Boolean(selected.emoticon_enabled),
        auto_collect_enabled: enabled,
        auto_collect_conditions: !enabled ? undefined : rules ? buildGroupAutoCollectFilter(rules) : JSON.parse(stored!),
      })
    },
  })
}
