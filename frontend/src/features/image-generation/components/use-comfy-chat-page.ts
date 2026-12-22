import { CHAT_PAGE_LIMITS, isComfySeedField, isPrivateChatPageKey, isSnapRefSimplePictureSet, SNAPREF_SIMPLE_MAX_REFERENCES, SNAPREF_SIMPLE_NODE_EDITOR, SNAPREF_SIMPLE_STRENGTH, type ChatPageData, type ChatPageField } from '@conai/shared'
import { useI18n } from '@/i18n'
import { useChatPageRegistration } from '@/features/codex-chat/chat-page-context'
import { useChatPageMedia } from '@/features/codex-chat/use-chat-page-media'
import { useChatDraftTransaction } from '@/features/codex-chat/use-chat-draft-transaction'
import { pageAction, pageChoice, pageFreeText, pageObject } from '@/features/codex-chat/page-action-helpers'
import { useChatPagePermissions } from '@/features/codex-chat/use-chat-page-permissions'
import { IMAGE_GENERATION_TARGET_GROUP_KEY, useGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import { useQuery } from '@tanstack/react-query'
import type { WorkflowMarkedField, WorkflowResultViewMode } from '@/lib/api-image-generation-types'
import { comfyRefModLibraryQueryKey, getComfyRefModLibrary } from '@/lib/api-image-generation-workflows'
import { uploadWorkflowInputAsset, deleteWorkflowInputAsset, importWorkflowInputAsset, readableUploadName, workflowInputFileInfo } from '@/lib/api-workflow-input-assets'
import { getImageDraftRevision, type WorkflowFieldDraftValue } from '../image-generation-shared'
import { applyComfyChatNode, comfyNodeChatData, COMFY_NODE_PATCH_SCHEMA } from './comfy-chat-node'
import { normalizeMiniMaxH3DirectorNodeValue, getMiniMaxH3DirectorAssets, isMiniMaxH3DirectorInputLink, isWorkflowInputAssetRef } from './minimax-h3-director-dasiwa-utils'
import { applyMiniMaxDirectorChatMedia } from './comfy-chat-director-media'
import { acceptsWorkflowMedia } from './workflow-media-field-input'
import { getSnapRefSimpleAssets, readSnapRefSimpleSlots, writeSnapRefSimpleSlots } from './snapref-simple-utils'
import { useChatPresetInsertion } from './use-chat-preset-insertion'
import { useChatCharacterSettingInsertion } from './use-chat-character-setting-insertion'
import { useChatArtStyleInsertion } from './use-chat-art-style-insertion'
import { useGenerationChatRuns, type GenerationSubmitResult } from './use-generation-chat-runs'
import { useLosslessPngChatField } from './use-generation-image-save-options'
import { buildComfyDraftFromHistoryPayload } from '../history-settings-mapping'
import type { GenerationHistoryRecord } from '@/lib/api-image-generation-types'

type Options = { enabled?: boolean; workflows?: Array<{ id: number; name: string }>; loraOptions?: string[]; onSelect?: (id: number) => void; onOpenCreate?: () => void; onOpenEdit?: (id: number, assertCurrent: () => void) => Promise<void>; onRefresh?: () => Promise<void>; generate: () => Promise<GenerationSubmitResult>; records: GenerationHistoryRecord[]; queueCount: number; replaceDraft: (draft: Record<string, WorkflowFieldDraftValue>) => void
  /** The normal page's server route ('auto' | 'tag:<tag>' | 'server:<id>'); its runs also use the target group. */
  route?: string
  /** The workflow only saves a RefMod: its Director needs no model connection. */
  refModExportOnly?: boolean }
const protectedField = (field: WorkflowMarkedField) => isPrivateChatPageKey(`${field.id}.${field.label}.${field.jsonPath}`)
function mediaName(value: WorkflowFieldDraftValue | undefined) { return value && typeof value === 'object' && !Array.isArray(value) && 'fileName' in value ? readableUploadName(String(value.fileName)) : '' }
function nodeRunSummary(value: ChatPageData): ChatPageData {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const prompt = value.prompt && typeof value.prompt === 'object' && !Array.isArray(value.prompt)
    ? Object.fromEntries(Object.entries(value.prompt).filter(([, item]) => typeof item === 'string').map(([key, item]) => [key, pageFreeText(String(item).slice(0, 240))]))
    : undefined
  return {
    fieldId: value.fieldId, label: value.label, editor: value.editor,
    mode: value.mode, width: value.width, height: value.height, duration: value.duration, frameRate: value.frame_rate,
    ...(prompt ? { prompt } : {}),
    ...(Array.isArray(value.loras) ? { loras: value.loras.slice(0, 20) } : {}),
    ...(Array.isArray(value.references) ? { references: value.references } : {}),
    ...(Array.isArray(value.timelineItems) ? { timelineItems: value.timelineItems.slice(0, 10) } : {}),
  }
}

/** Normal and public ComfyUI pages share this exact input and complex-node adapter. */
export function useComfyChatPage(workflow: { id: number; name: string; assistant_revision?: string; result_view_mode?: WorkflowResultViewMode } | null | undefined, marked: WorkflowMarkedField[], draft: Record<string, WorkflowFieldDraftValue>, ownerId: number | null, onChange: (id: string, value: WorkflowFieldDraftValue) => void, options: Options) {
  const { t } = useI18n()
  const runs = useGenerationChatRuns('comfy.generate', 'comfyui', options.records, options.generate, workflow?.id)
  const { requestPath: targetGroup } = useGenerationTargetGroupPath(IMAGE_GENERATION_TARGET_GROUP_KEY)
  const permissions = useChatPagePermissions()
  const active = workflow?.id === ownerId
  const safe = active ? marked.filter((field) => !protectedField(field)) : []
  const nodeFields = safe.filter((field) => field.type === 'node' && ['minimax_h3_director_dasiwa', 'power_lora_loader_rgthree', SNAPREF_SIMPLE_NODE_EDITOR].includes(field.node_editor ?? ''))
  const mediaFields = safe.filter((field) => field.type === 'image' || field.type === 'audio' || field.type === 'video' || field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR || (field.node_editor === 'minimax_h3_director_dasiwa' && (field.node_visible_fields ?? ['timeline_data']).includes('timeline_data') && !isMiniMaxH3DirectorInputLink(normalizeMiniMaxH3DirectorNodeValue(draft[field.id]).timeline_data)))
  const media = useChatPageMedia(mediaFields.map((field) => field.id))
  const promptTargets = safe.filter((field) => field.type === 'text' || field.type === 'textarea').map((field) => field.id)
  const presets = useChatPresetInsertion(promptTargets)
  const characterSettings = useChatCharacterSettingInsertion()
  const referenceTargets = characterSettings.canReference ? safe.filter((field) => field.type === 'image').map((field) => field.id) : []
  const characterSettingActions = promptTargets.length ? characterSettings.actions({
    target: pageChoice(promptTargets),
    ...(referenceTargets.length ? { referenceTarget: pageChoice(referenceTargets) } : {}),
  }, ['target'], 'target = a text field id. referenceTarget = an image field id that gets the reference image; omit it for tags only.') : []
  const artStyles = useChatArtStyleInsertion()
  const styleImageTargets = artStyles.canImages ? safe.filter((field) => field.type === 'image').map((field) => field.id) : []
  const artStyleActions = promptTargets.length ? artStyles.actions({
    target: pageChoice(promptTargets),
    negativeTarget: pageChoice(promptTargets),
    ...(styleImageTargets.length ? { imageTarget: pageChoice(styleImageTargets) } : {}),
  }, ['target'], 'target / negativeTarget = text field ids for the positive / negative prompt (without negativeTarget the negative is left out).' + (styleImageTargets.length ? ' imageTarget = the image field for one image.' : ''), styleImageTargets.length > 0) : []
  const commit = useChatDraftTransaction(draft, (next) => { for (const [id, value] of Object.entries(next)) onChange(id, value) })
  const commitHistory = useChatDraftTransaction(draft, options.replaceDraft)
  // Only the normal page sends save options, and only for runs that land in the library (as with the target group).
  const lossless = useLosslessPngChatField(options.route !== undefined && workflow?.result_view_mode !== 'artifact_explorer')
  const fields: ChatPageField[] = safe.filter((field) => field.type !== 'image' && field.type !== 'audio' && field.type !== 'video' && field.type !== 'node').slice(0, CHAT_PAGE_LIMITS.fields - lossless.fields.length).flatMap((field) => {
    const value = draft[field.id] ?? ''
    if (typeof value !== 'string' && !(Array.isArray(value) && value.every((part) => typeof part === 'string'))) return []
    const select = field.type === 'select' && !!field.options?.length && field.options.length <= CHAT_PAGE_LIMITS.options
    return [{ id: field.id, label: field.label, type: field.type === 'number' ? 'number' as const : select ? 'select' as const : 'text' as const, value,
      ...(field.type === 'number' ? { min: field.min, max: field.max, integer: Number.isInteger(field.step) && (field.step ?? 0) >= 1, allowEmpty: !field.required } : {}), ...(select ? { options: field.options } : {}) }]
  })
  const workflowChoices = options.workflows?.slice(0, 512) ?? []
  // Seeds the backend rolls per run unless this field gives one (backend comfyui/seedControl): empty or -1 = new seed each run.
  const seedFields = safe.filter(isComfySeedField)
  // Read-only view of the RefMod library the Director panel already loaded for this route (never fetched here).
  const refModServerId = options.route?.startsWith('server:') ? Number(options.route.slice('server:'.length)) : undefined
  const refModLibrary = useQuery({ queryKey: comfyRefModLibraryQueryKey(refModServerId), queryFn: () => getComfyRefModLibrary({ serverId: refModServerId }), enabled: false, staleTime: Infinity }).data
  const chatNodes = nodeFields.map((field) => comfyNodeChatData(field, draft[field.id], { refModExportOnly: options.refModExportOnly, refModLibrary: refModLibrary?.status === 'ok' ? refModLibrary.entries : undefined }))
  useChatPageRegistration(options.enabled !== false ? {
    kind: 'comfyui', title: workflow ? t({ ko: 'ComfyUI · {name}', en: 'ComfyUI · {name}' }, { name: workflow.name }).slice(0, 160) : 'ComfyUI', resourceId: workflow ? String(workflow.id) : 'comfy-picker', fields: [...fields, ...lossless.fields], localRevision: JSON.stringify([getImageDraftRevision(draft), marked, workflow?.assistant_revision]),
    data: { recentRuns: runs.recentRuns, generating: runs.generating, workflows: workflowChoices.map((item) => ({ id: item.id, name: item.name })), seedFields: seedFields.map((field) => field.id), nodes: chatNodes, media: media.candidates, presets: presets.candidates,
      options: { ...Object.fromEntries(safe.filter((field) => field.options?.length).map((field) => [field.id, field.options!.slice(0, 512)])), loras: (options.loraOptions ?? []).slice(0, 512) }, selected: { workflowId: workflow?.id ?? 0, ...(options.route !== undefined ? { route: options.route, targetGroup: workflow?.result_view_mode === 'artifact_explorer' ? '' : targetGroup ?? '' } : {}), name: workflow?.name ?? '', queueCount: options.queueCount, inputs: safe.filter((field) => !mediaFields.includes(field) && field.type !== 'node').slice(0, 20).map((field) => ({ id: field.id, label: pageFreeText(field.label), value: pageFreeText(String(draft[field.id] ?? '').slice(0, 240)) })), nodes: chatNodes.slice(0, 10).map(nodeRunSummary), images: mediaFields.map((field) => ({ fieldId: field.id, label: field.label, name: mediaName(draft[field.id]) })) } },
    actions: [...(workflow && active ? runs.actions : []), ...media.actions, ...presets.actions, ...characterSettingActions, ...artStyleActions,
      ...(nodeFields.length ? [pageAction('comfy.node', t({ ko: 'H3·LoRA·SnapRef 노드 입력', en: 'Edit H3, LoRA or SnapRef inputs' }), t({ ko: 'nodes에 나온 노드별 schema에 맞춰 patch를 입력해. 타임라인은 기존 미디어 ID만 편집하고 새 미디어는 media.attach로 등록해. SnapRef 사진도 media.attach(slot 1–8)로 넣고, patch는 모드·충실도·어댑터와 사진별 강도·제거만 바꿔.', en: 'Match patch to the node-specific schema in nodes. Edit existing timeline media IDs; attach new media with media.attach. SnapRef pictures also go in with media.attach (slot 1–8); its patch changes mode, fidelity, adapter and each picture\'s strength or removal.' }), pageObject({ fieldId: pageChoice(nodeFields.map((field) => field.id)), patch: COMFY_NODE_PATCH_SCHEMA }, ['fieldId', 'patch']))] : []),
      ...(options.onSelect && workflowChoices.length ? [pageAction('comfy.select', t({ ko: '워크플로 선택', en: 'Select workflow' }), t({ ko: '등록된 워크플로를 선택해. 선택한 화면이 바로 돌아오니 이어서 입력을 채워.', en: 'Select a registered workflow; the new screen comes back so you can fill its inputs next.' }), pageObject({ id: pageChoice(workflowChoices.map((item) => item.id)) }, ['id']))] : []),
      ...(options.onRefresh ? [pageAction('comfy.refresh', t({ ko: '워크플로·선택 목록 최신화', en: 'Refresh workflow and options' }), t({ ko: '서버에 저장된 최신 워크플로와 선택 목록을 다시 읽어.', en: 'Reload the latest saved workflow and input options.' }))] : []),
      ...(permissions.canEdit && options.onOpenCreate ? [pageAction('comfy.open_create', t({ ko: '워크플로 등록 편집기 열기', en: 'Open workflow registration editor' }), t({ ko: '새 워크플로 편집기를 열어. 열린 편집기가 바로 돌아오니 이어서 JSON·marked field를 입력해.', en: 'Open the new workflow editor; the editor comes back so you can enter JSON and marked fields next.' }))] : []),
      ...(permissions.canEdit && options.onOpenEdit && workflow ? [pageAction('comfy.open_edit', t({ ko: '현재 워크플로 편집기 열기', en: 'Open selected workflow editor' }), t({ ko: '현재 워크플로의 JSON과 marked field 편집기를 열어.', en: 'Open the selected workflow JSON and marked-field editor.' }))] : []),
    ],
    apply: (values) => {
      const { rest: patch, commit: commitLossless } = lossless.take(values)
      // Validate the whole patch, including long select lists, before invoking any ordinary input handler.
      for (const [id, value] of Object.entries(patch)) { const field = safe.find((item) => item.id === id); if (!field || (field.type === 'select' && !field.options?.includes(String(value)))) throw new Error('현재 선택 목록에 없는 입력이야.') }
      for (const [id, value] of Object.entries(patch)) onChange(id, value as WorkflowFieldDraftValue)
      commitLossless()
    },
    applyAction: async (id, args, assertCurrent) => {
      assertCurrent()
      if (id === 'generation.history_load') {
        const payload = await runs.loadHistory(args, assertCurrent)
        const result = buildComfyDraftFromHistoryPayload(payload, marked, draft)
        if (!result) throw new Error(t({ ko: '이 기록에는 불러올 워크플로우 입력이 없어.', en: 'This record has no workflow inputs to load.' }))
        return commitHistory(result.draft)
      }
      if (await runs.apply(id, args, assertCurrent)) return
      if (id === 'comfy.select') { options.onSelect?.(Number(args.id)); return }
      if (id === 'comfy.open_create') { options.onOpenCreate?.(); return }
      if (id === 'comfy.open_edit' && workflow) { await options.onOpenEdit?.(workflow.id, assertCurrent); return }
      if (id === 'comfy.refresh') { await options.onRefresh?.(); return }
      if (id === 'character_setting.insert') {
        const textField = promptTargets.includes(String(args.target)) ? String(args.target) : null
        const imageField = args.referenceTarget === undefined ? null : referenceTargets.includes(String(args.referenceTarget)) ? String(args.referenceTarget) : undefined
        if (!textField || imageField === undefined) throw new Error('입력 필드가 바뀌었어.')
        const loaded = await characterSettings.load(args, imageField ? 'required' : 'off')
        assertCurrent()
        const before = draft[textField]
        const next = { ...draft, [textField]: characterSettings.text(args, typeof before === 'string' || Array.isArray(before) ? before : '', loaded.appearance) }
        if (imageField && loaded.reference) next[imageField] = loaded.reference
        return commit(next)
      }
      if (id === 'art_style.insert') {
        const fieldIds = [String(args.target), ...(args.negativeTarget === undefined ? [] : [String(args.negativeTarget)])]
        const imageField = args.imageTarget === undefined ? null : String(args.imageTarget)
        if (fieldIds.some((fieldId) => !promptTargets.includes(fieldId)) || (imageField !== null && !styleImageTargets.includes(imageField))) throw new Error('입력 필드가 바뀌었어.')
        const loaded = await artStyles.load(args)
        assertCurrent()
        if (loaded.references.length && !imageField) throw new Error(t({ ko: 'imageIds를 넣을 imageTarget을 함께 줘.', en: 'Give imageTarget for imageIds.' }))
        const next = { ...draft }
        // Both prompts may go into the same field: the negative appends to what the positive wrote.
        for (const [fieldId, text] of [[fieldIds[0], loaded.positive], [fieldIds[1], loaded.negative]] as const) {
          if (!fieldId || !text) continue
          const before = next[fieldId]
          next[fieldId] = artStyles.append(typeof before === 'string' || Array.isArray(before) ? before : '', text)
        }
        if (imageField && loaded.references[0]) next[imageField] = loaded.references[0]
        return commit(next)
      }
      const field = safe.find((item) => item.id === args.fieldId)
      if (!field) throw new Error('입력 필드가 바뀌었어.')
      const next = { ...draft }
      // Like the editor's remove and replace, SnapRef pictures, videos and sounds CoNAI stored that a committed change drops are marked for deletion.
      const commitField = (value: typeof next) => {
        const undo = commit(value)
        if (field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR || field.type === 'audio' || field.type === 'video') {
          const storedAssets = (input: unknown) => isWorkflowInputAssetRef(input) ? [input] : getSnapRefSimpleAssets(input && typeof input === 'object' && !Array.isArray(input) ? input as Record<string, unknown> : {})
          const kept = new Set(storedAssets(value[field.id]).map((asset) => asset.id))
          for (const asset of storedAssets(draft[field.id])) if (!kept.has(asset.id)) void deleteWorkflowInputAsset(asset.id).catch(() => undefined)
        }
        return undo
      }
      if (id === 'comfy.node') next[field.id] = applyComfyChatNode(field, draft[field.id], args.patch, options.loraOptions)
      else if (id === 'preset.insert') { const before = draft[field.id]; next[field.id] = presets.value(args, Array.isArray(before) ? before.join('\n\n') : String(before ?? '')) }
      else if (field.type === 'image') { next[field.id] = id === 'media.clear' ? '' : await (await media.load(args)).toImage(); assertCurrent() }
      else if ((field.type === 'audio' || field.type === 'video') && id === 'media.clear') next[field.id] = ''
      else if ((field.type === 'audio' || field.type === 'video') && id === 'media.attach') {
        const asset = await importWorkflowInputAsset(args.source === 'file' ? 'files' : 'library', String(args.id))
        try {
          assertCurrent()
          if (!acceptsWorkflowMedia(field.type, workflowInputFileInfo(asset))) throw new Error(field.type === 'audio' ? '이 입력에는 소리나 영상만 넣을 수 있어.' : '이 입력에는 영상만 넣을 수 있어.')
          return commitField({ ...next, [field.id]: asset })
        } catch (error) { void deleteWorkflowInputAsset(asset.id).catch(() => undefined); throw error }
      }
      else if (field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR) {
        const node = draft[field.id] && typeof draft[field.id] === 'object' && !Array.isArray(draft[field.id]) ? draft[field.id] as Record<string, unknown> : {}
        const slots = readSnapRefSimpleSlots(node)
        if (id === 'media.clear') {
          // Picture 1 is required; itemId names one of pictures 2–8, without it every extra picture goes.
          const slot = args.itemId === undefined ? null : Number(args.itemId)
          if (slot !== null && (!Number.isInteger(slot) || slot < 2 || slot > slots.length)) throw new Error('SnapRef는 itemId에 지울 사진 번호(2–8)를 줘. 첫 번째 사진은 필수야.')
          next[field.id] = writeSnapRefSimpleSlots(node, slot === null ? slots.slice(0, 1) : slots.filter((_, index) => index !== slot - 1))
        } else if (id === 'media.attach') {
          const slot = args.slot === undefined ? (isSnapRefSimplePictureSet(slots[0].picture) ? slots.length + 1 : 1) : Number(args.slot)
          if (slot < 1 || slot > Math.min(slots.length + 1, SNAPREF_SIMPLE_MAX_REFERENCES)) throw new Error('SnapRef 사진 칸은 1부터 다음 빈 칸까지(최대 8)만 쓸 수 있어.')
          const loaded = await media.load(args); assertCurrent()
          if (!loaded.blob.type.startsWith('image/')) throw new Error('SnapRef에는 이미지만 넣을 수 있어.')
          const asset = await uploadWorkflowInputAsset(new File([loaded.blob], loaded.fileName, { type: loaded.blob.type }))
          try {
            assertCurrent()
            next[field.id] = writeSnapRefSimpleSlots(node, slot <= slots.length
              ? slots.map((entry, index) => index === slot - 1 ? { ...entry, picture: asset } : entry)
              : [...slots, { picture: asset, strength: SNAPREF_SIMPLE_STRENGTH.default }])
            return commitField(next)
          } catch (error) { void deleteWorkflowInputAsset(asset.id); throw error }
        } else throw new Error('등록되지 않은 미디어 작업이야.')
      }
      else if (field.node_editor === 'minimax_h3_director_dasiwa') {
        return applyMiniMaxDirectorChatMedia({ id, value: draft[field.id], args, load: media.load, assertCurrent, assets: getMiniMaxH3DirectorAssets, commit: (value) => commit({ ...next, [field.id]: value }) })
      } else throw new Error('등록되지 않은 ComfyUI 작업이야.')
      assertCurrent()
      return commitField(next)
    },
  } : null)
}
