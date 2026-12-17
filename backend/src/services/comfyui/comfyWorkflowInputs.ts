import type { ComfyUIServerRecord } from '../../types/comfyuiServer'
import type { MarkedField, WorkflowRecord } from '../../types/workflow'
import { ComfyUIServerModel, WorkflowServerModel } from '../../models/ComfyUIServer'
import { ComfyUIService } from '../comfyuiService'
import { normalizeComparableModelOption, reconcileComfyModelSelectionValues } from '../comfyModelSelectionResolver'
import { ComfyInputValidationError, prepareComfyPromptData, validateComfyPromptData } from '../prepareComfyPromptData'
import { DROPDOWN_RANDOM_OPTION_VALUE, resolveWorkflowPromptValues, workflowDropdownChoices } from '../workflowPromptValueResolver'
import { isHiddenWorkflowField, visibleWorkflowFields } from '../workflowHiddenFieldPolicy'
import { isChatMcpSource, type McpRequestContext } from '../../mcp/context'
import { validateMcpToolArguments } from '../../mcp/requestSecurity'
import { requireContextPermission, requireRequesterRight } from '../../middleware/featureAccess'
import {
  findUnresolvedMiniMaxH3RefModSlots,
  isComfySeedField,
  isProtectedWorkflowKey,
  MINIMAX_H3_REFMOD_MAX_SLOTS,
  normalizeMiniMaxH3RefModRows,
  SNAPREF_SIMPLE_EDITABLE_KEYS,
  SNAPREF_SIMPLE_FIDELITY,
  SNAPREF_SIMPLE_MAX_REFERENCES,
  SNAPREF_SIMPLE_MODES,
  SNAPREF_SIMPLE_NODE_EDITOR,
  SNAPREF_SIMPLE_STRENGTH,
  SNAPREF_SIMPLE_UNUSED,
  validateMiniMaxH3RefModRows,
} from '@conai/shared'

const MINIMAX_DIRECTOR_EDITOR = 'minimax_h3_director_dasiwa'
const MINIMAX_META_KEY = '__conai_minimax_h3_director'
const MINIMAX_MODES = new Set(['T2VA', 'I2VA', 'FL2VA', 'L2VA', 'REF2VA', 'Image Inpaint'])
const FRIENDLY_MINIMAX_KEYS = new Set([
  'prompt_mode',
  'simple_prompt',
  'resolution',
  'postprocess',
  'media',
  'assets',
  'refmods',
])

/** Section inputs of the former structured prompt mode, and the heading names models tend to send as keys. */
const MINIMAX_SECTION_INPUT_KEYS = [
  'imd', 'soundscape', 'music', 'ref',
  'subject_definitions', 'summary', 'retention_analysis', 'detailed_description',
  'integrated_multimodal_description', 'overall_soundscape', 'non_diegetic_music',
]

export type MiniMaxMediaInput = {
  id?: string
  type?: 'image' | 'video' | 'audio'
  slot?: number
  order?: number
  enabled?: boolean
  start?: number
  duration?: number
  trim_start?: number
  trim_end?: number | null
  source_duration?: number
  source_width?: number
  source_height?: number
  prompt?: string
  value?: string
  file_name?: string
  data_url?: string
  mime_type?: string
  file_path?: string
  composite_hash?: string
}

function isRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseRecord(value: unknown, fallback: Record<string, any> = {}) {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || !value.trim()) return fallback
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

function parseSuppliedRecord(value: unknown, label: string) {
  if (value === undefined) return {}
  if (isRecord(value)) return value
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (isRecord(parsed)) return parsed
    } catch {
      // Fall through to the boundary error below.
    }
  }
  throw new Error(`${label} must be a JSON object or an object-valued JSON string`)
}

export function hasMeaningfulValue(value: unknown) {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.trim().length > 0
  if (Array.isArray(value)) return value.length > 0
  return true
}

/** A required visible input without a meaningful value: the run path's rule, shared with RefMod entry readiness. */
export function isMissingRequiredWorkflowInput(field: MarkedField, value: unknown) {
  return Boolean(field.required) && !isHiddenWorkflowField(field) && !hasMeaningfulValue(value)
}

export function parseMcpMarkedFields(workflow: Pick<WorkflowRecord, 'id' | 'marked_fields'>): MarkedField[] {
  if (!workflow.marked_fields) return []
  const parsed = JSON.parse(workflow.marked_fields)
  if (!Array.isArray(parsed)) {
    throw new Error(`Workflow ${workflow.id} has invalid marked_fields JSON`)
  }
  return parsed as MarkedField[]
}

/** One Director timeline item in the shape the editor reads (also used for RefMod entries adopted from a record). */
export function createMiniMaxMediaItem(media: MiniMaxMediaInput, index: number) {
  const type = media.type === 'video' || media.type === 'audio' ? media.type : 'image'
  const id = typeof media.id === 'string' && media.id.trim()
    ? media.id.trim()
    : `mcp-${type}-${Date.now()}-${index}`
  const duration = Number.isFinite(Number(media.duration)) ? Number(media.duration) : type === 'image' ? 1 : 2
  const item: Record<string, unknown> = {
    id,
    type,
    enabled: media.enabled !== false,
    order: Number.isFinite(Number(media.order)) ? Number(media.order) : index,
    slot: Number.isFinite(Number(media.slot)) ? Number(media.slot) : index,
    start: Number.isFinite(Number(media.start)) ? Number(media.start) : index,
    duration,
    value: typeof media.value === 'string' ? media.value : media.file_name ?? '',
  }

  for (const key of ['trim_start', 'trim_end', 'source_duration', 'source_width', 'source_height', 'prompt'] as const) {
    if (media[key] !== undefined) item[key] = media[key]
  }
  if (type === 'video') item.media_mode = 'video'
  return item
}

function buildMiniMaxAssets(mediaItems: MiniMaxMediaInput[], timelineItems: Array<Record<string, unknown>>) {
  const assets: Record<string, unknown> = {}
  mediaItems.forEach((media, index) => {
    const itemId = String(timelineItems[index]?.id ?? '')
    if (!itemId) return
    const fallbackExtension = media.type === 'video' ? 'mp4' : media.type === 'audio' ? 'wav' : 'png'
    if (media.file_path) throw new ComfyInputValidationError('서버 파일 경로는 워크플로 입력으로 사용할 수 없어.')
    const asset = {
      fileName: media.file_name ?? `mcp-${media.type ?? 'image'}-${index}.${fallbackExtension}`,
      dataUrl: media.data_url,
      mimeType: media.mime_type,
      composite_hash: media.composite_hash,
    }
    if (Object.values(asset).some((value) => hasMeaningfulValue(value))) {
      assets[itemId] = asset
    }
  })
  return assets
}

function activeMiniMaxItems(value: Record<string, any>) {
  const timeline = parseRecord(value.timeline_data)
  return (Array.isArray(timeline.items) ? timeline.items : [])
    .filter((item): item is Record<string, any> => isRecord(item) && item.enabled !== false)
}

function miniMaxMediaDuration(item: Record<string, any>) {
  const start = Number(item.trim_start ?? 0)
  const end = Number(item.trim_end ?? item.source_duration ?? item.duration)
  if (Number.isFinite(start) && Number.isFinite(end)) return Math.max(0, end - start)
  return Number(item.duration)
}

/** Enforce the fixed start/end image slots used by frame-conditioned Director modes. */
function validateMiniMaxFrameMedia(field: MarkedField, mode: string, items: Array<Record<string, any>>) {
  const requiredSlots = mode === 'I2VA' ? [0] : mode === 'FL2VA' ? [0, 1] : mode === 'L2VA' ? [1] : null
  if (!requiredSlots) return false

  const invalidItems = items.filter((item) => item.type !== 'image' || !requiredSlots.includes(Number(item.slot)))
  if (invalidItems.length > 0) {
    throw new Error(
      `${field.label || field.id}: ${mode} accepts enabled image media only in slot(s) ${requiredSlots.join(', ')}; received invalid slot or media type`,
    )
  }

  for (const slot of requiredSlots) {
    const count = items.filter((item) => Number(item.slot) === slot).length
    const role = slot === 0 ? 'start' : 'end'
    if (count !== 1) {
      throw new Error(`${field.label || field.id}: ${mode} requires exactly one enabled ${role} image at slot=${slot}; received ${count}`)
    }
  }
  return true
}

function validateMiniMaxValue(field: MarkedField, value: Record<string, any>) {
  const mode = value.mode
  if (typeof mode !== 'string' || !MINIMAX_MODES.has(mode)) {
    throw new Error(`${field.label || field.id}: mode must be one of ${Array.from(MINIMAX_MODES).join(', ')}`)
  }

  const duration = Number(value.duration)
  if (!Number.isInteger(duration) || duration < 1 || duration > 60) {
    throw new Error(`${field.label || field.id}: duration must be an integer from 1 to 60`)
  }
  const frameRate = Number(value.frame_rate)
  if (!Number.isFinite(frameRate) || frameRate < 0.1 || frameRate > 240) {
    throw new Error(`${field.label || field.id}: frame_rate must be from 0.1 to 240`)
  }

  const timeline = parseRecord(value.timeline_data)
  const unresolvedRefModSlots = findUnresolvedMiniMaxH3RefModSlots({
    mode,
    prompt: value.prompt,
    builder: parseRecord(value.builder_state, parseRecord(timeline.builder_state)),
    continuity: timeline.continuity,
    refmods: normalizeMiniMaxH3RefModRows(timeline.refmods),
  })
  if (unresolvedRefModSlots.length > 0) {
    const tags = unresolvedRefModSlots.map((slot) => `<RefMod ${slot}>`).join(', ')
    throw new Error(`${field.label || field.id}: the prompt uses ${tags} without an active refmods row in that slot (REF2VA only). Add the row or remove the tag from simple_prompt.`)
  }

  const items = activeMiniMaxItems(value)
  if (validateMiniMaxFrameMedia(field, mode, items)) {
    return
  }
  if (mode === 'Image Inpaint') {
    if (items.length !== 1 || items[0].type !== 'image') {
      throw new Error(`${field.label || field.id}: Image Inpaint requires exactly one enabled image and no video or audio`)
    }
    return
  }
  if (mode !== 'REF2VA') return

  const imageItems = items.filter((item) => item.type === 'image')
  const videoItems = items.filter((item) => item.type === 'video')
  const audioItems = items.filter((item) => item.type === 'audio')
  if (imageItems.length > 9) throw new Error(`${field.label || field.id}: REF2VA supports at most 9 images`)
  if (videoItems.length > 3) throw new Error(`${field.label || field.id}: REF2VA supports at most 3 videos`)
  if (audioItems.length > 3) throw new Error(`${field.label || field.id}: REF2VA supports at most 3 audio references`)
  if (items.length > 12) throw new Error(`${field.label || field.id}: REF2VA supports at most 12 references total`)
  if (audioItems.length > 0 && imageItems.length + videoItems.length === 0) {
    throw new Error(`${field.label || field.id}: REF2VA audio requires at least one image or video reference`)
  }

  for (const item of [...videoItems, ...audioItems]) {
    const mediaDuration = miniMaxMediaDuration(item)
    if (!Number.isFinite(mediaDuration) || mediaDuration < 2 || mediaDuration > 15) {
      throw new Error(`${field.label || field.id}: each REF2VA video or audio range must be from 2 to 15 seconds`)
    }
  }
  const videoDuration = videoItems.reduce((sum, item) => sum + miniMaxMediaDuration(item), 0)
  const audioDuration = audioItems.reduce((sum, item) => sum + miniMaxMediaDuration(item), 0)
  if (videoDuration > 15) throw new Error(`${field.label || field.id}: total REF2VA video duration cannot exceed 15 seconds`)
  if (audioDuration > 15) throw new Error(`${field.label || field.id}: total REF2VA audio duration cannot exceed 15 seconds`)
}

function normalizeMiniMaxValue(field: MarkedField, provided: unknown) {
  const defaults = isRecord(field.default_value) ? field.default_value : {}
  const incoming = isRecord(provided) ? provided : {}
  const value: Record<string, any> = { ...defaults, ...incoming }
  const defaultTimeline = parseRecord(defaults.timeline_data, { version: 1, items: [], prompt_blocks: [] })
  const incomingTimeline = parseSuppliedRecord(incoming.timeline_data, `${field.label || field.id}.timeline_data`)
  const defaultPostprocess = isRecord(defaultTimeline.postprocess) ? defaultTimeline.postprocess : {}
  const incomingPostprocess = isRecord(incomingTimeline.postprocess) ? incomingTimeline.postprocess : {}
  const friendlyPostprocess = isRecord(incoming.postprocess) ? incoming.postprocess : {}
  const timeline: Record<string, any> = {
    ...defaultTimeline,
    ...incomingTimeline,
    resolution: {
      ...(isRecord(defaultTimeline.resolution) ? defaultTimeline.resolution : {}),
      ...(isRecord(incomingTimeline.resolution) ? incomingTimeline.resolution : {}),
      ...(isRecord(incoming.resolution) ? incoming.resolution : {}),
    },
    postprocess: {
      ...defaultPostprocess,
      ...incomingPostprocess,
      ...friendlyPostprocess,
      simple: {
        ...(isRecord(defaultPostprocess.simple) ? defaultPostprocess.simple : {}),
        ...(isRecord(incomingPostprocess.simple) ? incomingPostprocess.simple : {}),
        ...(isRecord(friendlyPostprocess.simple) ? friendlyPostprocess.simple : {}),
      },
      model: {
        ...(isRecord(defaultPostprocess.model) ? defaultPostprocess.model : {}),
        ...(isRecord(incomingPostprocess.model) ? incomingPostprocess.model : {}),
        ...(isRecord(friendlyPostprocess.model) ? friendlyPostprocess.model : {}),
      },
      rtx: {
        ...(isRecord(defaultPostprocess.rtx) ? defaultPostprocess.rtx : {}),
        ...(isRecord(incomingPostprocess.rtx) ? incomingPostprocess.rtx : {}),
        ...(isRecord(friendlyPostprocess.rtx) ? friendlyPostprocess.rtx : {}),
      },
    },
  }

  const defaultBuilder = parseRecord(defaults.builder_state)
  const incomingBuilder = parseSuppliedRecord(incoming.builder_state, `${field.label || field.id}.builder_state`)
  const builder: Record<string, any> = {
    ...defaultBuilder,
    ...incomingBuilder,
    ref: {
      ...(isRecord(defaultBuilder.ref) ? defaultBuilder.ref : {}),
      ...(isRecord(incomingBuilder.ref) ? incomingBuilder.ref : {}),
    },
  }
  // The Director takes one prompt text. Section inputs of the former structured mode would be dropped
  // without notice, so they are refused with the way to write them instead.
  const sectionKeys = MINIMAX_SECTION_INPUT_KEYS.filter((key) => incoming[key] !== undefined)
  if (sectionKeys.length > 0 || incoming.prompt_mode === 'structured') {
    throw new Error(`${field.label || field.id}: ${[...sectionKeys, ...(incoming.prompt_mode === 'structured' ? ['prompt_mode: structured'] : [])].join(', ')} is no longer a separate input. Put the whole prompt in simple_prompt and write the sections inside it under their headings (e.g. "summary:", "overall_soundscape:", "non_diegetic_music:").`)
  }
  // The supplied prompt is the whole prompt: a saved default in structured mode must not replace it.
  const suppliedPrompt = incoming.simple_prompt ?? (typeof incoming.prompt === 'string' ? incoming.prompt : undefined)
  if (typeof suppliedPrompt === 'string') {
    builder.prompt_mode = 'simple'
    builder.simple_prompt = suppliedPrompt
  }
  builder.mode = value.mode
  builder.duration = value.duration
  builder.version = value.mode === 'REF2VA' ? 2 : 1

  const media = Array.isArray(incoming.media)
    ? incoming.media.filter((item): item is MiniMaxMediaInput => isRecord(item))
    : null
  // Explicit input is always checked; rows stored in the saved timeline only matter in REF2VA,
  // where the DaSiWa node reads them (other modes keep them hidden, as the Director UI does).
  const rawRefmods = incoming.refmods !== undefined
    ? incoming.refmods
    : value.mode === 'REF2VA' ? timeline.refmods : undefined
  if (rawRefmods !== undefined) {
    if (!Array.isArray(rawRefmods) || !rawRefmods.every(isRecord)) {
      throw new Error(`${field.label || field.id}.refmods must be an array of { slot, name, enabled, strength, description } objects`)
    }
    const rows = normalizeMiniMaxH3RefModRows(rawRefmods)
    const issues = validateMiniMaxH3RefModRows(rows)
    if (issues.length > 0) {
      const messages = issues.map((issue) => {
        switch (issue.code) {
          case 'too-many-rows': return `at most ${issue.max} rows are allowed`
          case 'invalid-slot': return `slot ${issue.slot} must be an integer from 1 to ${MINIMAX_H3_REFMOD_MAX_SLOTS}`
          case 'duplicate-slot': return `duplicate slot ${issue.slot}`
          case 'missing-name': return `slot ${issue.slot} requires a name from list_comfy_refmods`
          case 'invalid-strength': return `slot ${issue.slot} strength must be from 0 to 1 (received ${issue.strength})`
        }
      })
      throw new Error(`${field.label || field.id}.refmods: ${messages.join('; ')}`)
    }
    timeline.refmods = rows
  }
  const timelineItems = media ? media.map(createMiniMaxMediaItem) : Array.isArray(timeline.items) ? timeline.items : []
  timeline.items = timelineItems
  timeline.builder_state = builder
  value.timeline_data = JSON.stringify(timeline)
  value.builder_state = JSON.stringify(builder)

  const explicitAssets = isRecord(incoming.assets) ? incoming.assets : {}
  const existingMeta = isRecord(value[MINIMAX_META_KEY]) ? value[MINIMAX_META_KEY] : {}
  const existingAssets = isRecord(existingMeta.assets) ? existingMeta.assets : {}
  const mediaAssets = media ? buildMiniMaxAssets(media, timelineItems as Array<Record<string, unknown>>) : {}
  value[MINIMAX_META_KEY] = {
    ...existingMeta,
    assets: { ...existingAssets, ...explicitAssets, ...mediaAssets },
  }

  for (const key of FRIENDLY_MINIMAX_KEYS) delete value[key]
  validateMiniMaxValue(field, value)
  return value
}

/**
 * A supplied SnapRef value over the workflow's saved node inputs, so a partial value keeps the rest. Inputs the node
 * does not have are refused here; ranges, mode and pictures are checked by validateComfyPromptData.
 */
function normalizeSnapRefValue(field: MarkedField, provided: unknown) {
  if (provided === undefined) return field.default_value
  const label = field.label || field.id
  const incoming = parseSuppliedRecord(provided, label)
  const defaults = isRecord(field.default_value) ? field.default_value : {}
  const editable = new Set(SNAPREF_SIMPLE_EDITABLE_KEYS)
  const unknownKeys = Object.keys(incoming).filter((key) => !editable.has(key) && !Object.prototype.hasOwnProperty.call(defaults, key))
  if (unknownKeys.length > 0) {
    throw new Error(`${label}: unknown SnapRef input(s) ${unknownKeys.join(', ')}. Use ${SNAPREF_SIMPLE_EDITABLE_KEYS.join(', ')}`)
  }
  return { ...defaults, ...incoming }
}

/** A dropdown list's items go to a model whole (tool schema, workflow details, an error) up to this many characters; a longer list is searched. */
const DROPDOWN_INLINE_CHARS = 2000
const DROPDOWN_CLOSEST_SHOWN = 12

/** A dropdown field's choices and whether a model is handed all of them; a field's own options always are. */
export function mcpDropdownChoices(field: MarkedField) {
  const choices = workflowDropdownChoices(field)
  return choices ? { ...choices, inline: choices.listName === null || JSON.stringify(choices.options).length <= DROPDOWN_INLINE_CHARS } : null
}

function closestDropdownChoices(options: string[], value: string) {
  const terms = value.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((term) => term.length > 1)
  return options
    .map((option) => ({ option, score: terms.filter((term) => option.toLowerCase().includes(term)).length }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, DROPDOWN_CLOSEST_SHOWN)
    .map((entry) => entry.option)
}

/**
 * A supplied dropdown value as its list spells it (case, slash direction and model file extension aside). Any other
 * value is refused here with the choices: left to the ComfyUI server it fails after the job is queued, where the
 * caller no longer sees why.
 */
export function requireDropdownChoice(field: MarkedField, value: unknown) {
  const choices = mcpDropdownChoices(field)
  // The workflow's saved value is what leaving the field out sends, so an input template sent back is not a wrong choice.
  if (!choices || value === undefined || value === null || value === DROPDOWN_RANDOM_OPTION_VALUE || value === field.default_value) return value
  const text = typeof value === 'number' ? String(value) : value
  if (typeof text === 'string') {
    if (choices.options.includes(text)) return text
    const comparable = normalizeComparableModelOption(text)
    const matches = choices.options.filter((option) => normalizeComparableModelOption(option) === comparable)
    if (matches.length === 1) return matches[0]
  }
  const quoted = (options: string[]) => options.map((option) => JSON.stringify(option)).join(', ')
  let hint = `Use exactly one of: ${quoted(choices.options)}`
  if (!choices.inline) {
    // A caller may have no tool to search the list with (a preset-only profile, the prompt writer): it always gets items to pick from.
    const closest = closestDropdownChoices(choices.options, String(text))
    const shown = closest.length > 0 ? closest : choices.options.slice(0, DROPDOWN_CLOSEST_SHOWN)
    hint = `${closest.length > 0 ? 'Closest' : 'First'} ${shown.length} of ${choices.options.length}: ${quoted(shown)}. Where search_custom_dropdown_items is offered, it finds the others (list_name ${JSON.stringify(choices.listName)})`
  }
  throw new Error(`${field.label || field.id} (${field.id}): ${JSON.stringify(value)} is not a choice of this dropdown. ${hint}.`)
}

export function normalizeMcpWorkflowInputs(markedFields: MarkedField[], suppliedInputs: Record<string, unknown>) {
  const knownIds = new Set(markedFields.map((field) => field.id))
  const unknownIds = Object.keys(suppliedInputs).filter((key) => !knownIds.has(key))
  if (unknownIds.length > 0) {
    throw new Error(`Unknown workflow input field(s): ${unknownIds.join(', ')}`)
  }

  const normalized: Record<string, any> = {}
  for (const field of markedFields) {
    // A hidden field is a fixed value: what a caller (or a stale draft) sends for it is ignored, and it is never missing.
    const hidden = isHiddenWorkflowField(field)
    const hasSuppliedValue = !hidden && Object.prototype.hasOwnProperty.call(suppliedInputs, field.id)
    const suppliedValue = hasSuppliedValue ? suppliedInputs[field.id] : undefined
    const value = field.type === 'node' && field.node_editor === MINIMAX_DIRECTOR_EDITOR
      ? normalizeMiniMaxValue(field, suppliedValue)
      : field.type === 'node' && field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR
        ? normalizeSnapRefValue(field, suppliedValue)
        : hasSuppliedValue ? requireDropdownChoice(field, suppliedValue) : field.default_value

    if (isMissingRequiredWorkflowInput(field, value)) {
      throw new Error(`Required workflow input is missing: ${field.label || field.id} (${field.id})`)
    }
    if (value !== undefined) normalized[field.id] = value
  }
  validateComfyPromptData(markedFields, normalized)
  return normalized
}

/** Registered generation is a website action; chat cannot fill execution-code, endpoint or host-path controls. */
export function requireChatWorkflowInputs(context: McpRequestContext, fields: MarkedField[], supplied: Record<string, unknown>) {
  if (!isChatMcpSource(context.source)) return
  for (const field of fields) {
    if (Object.prototype.hasOwnProperty.call(supplied, field.id)
      && [field.id, field.label, field.jsonPath].some(isProtectedWorkflowKey)) throw new Error(`Chat cannot fill a protected workflow input: ${field.id}`)
  }
}

export function createMcpComfyService(server: ComfyUIServerRecord) {
  return new ComfyUIService(server.endpoint, {
    backendType: server.backend_type,
    capacity: server.capacity,
  })
}

export function resolveMcpComfyServer(workflowId?: number, requestedServerId?: number) {
  if (requestedServerId !== undefined) {
    const server = ComfyUIServerModel.findById(requestedServerId)
    if (!server) throw new Error(`ComfyUI server ${requestedServerId} not found`)
    if (!server.is_active) throw new Error(`ComfyUI server ${requestedServerId} is inactive`)
    return server
  }

  for (const linked of workflowId === undefined ? [] : WorkflowServerModel.findServersByWorkflow(workflowId, true)) {
    const linkedServerId = Number(linked.server_id ?? linked.id)
    const server = Number.isInteger(linkedServerId) ? ComfyUIServerModel.findById(linkedServerId) : null
    if (server?.is_active) return server
  }
  const defaultServer = ComfyUIServerModel.findDefaultActive()
  if (defaultServer) return defaultServer
  const firstActive = ComfyUIServerModel.findAll(true)[0]
  if (firstActive) return firstActive
  throw new Error('No active ComfyUI server is available')
}

export async function prepareMcpComfyWorkflow(params: {
  workflow: WorkflowRecord
  server: ComfyUIServerRecord
  suppliedInputs: Record<string, unknown>
  context?: McpRequestContext
}) {
  const markedFields = parseMcpMarkedFields(params.workflow)
  if (isChatMcpSource(params.context?.source)) {
    requireChatWorkflowInputs(params.context!, markedFields, params.suppliedInputs)
    validateMcpToolArguments([params.suppliedInputs, ...markedFields.map((field) => field.default_value)], () => requireRequesterRight(params.context?.requester, 'read'))
  }
  const promptData = normalizeMcpWorkflowInputs(markedFields, params.suppliedInputs)
  if (validateComfyPromptData(markedFields, promptData) && params.context) {
    requireContextPermission(params.context, 'content.read')
  }
  const comfyService = createMcpComfyService(params.server)
  const { captureRefModRecords, failRefModRecords, linkRefModRecords } = await import('./refmodRecords')
  const refmodRecords = await captureRefModRecords({
    workflowJson: params.workflow.workflow_json, markedFields, promptData,
    serverId: params.server.id, workflowId: params.workflow.id,
  })
  try {
  const preparedPromptData = await prepareComfyPromptData(comfyService, markedFields, promptData, {
    uploadNameBase: `mcp_workflow_${params.workflow.id}`,
  })
  const parsedPromptData = resolveWorkflowPromptValues(markedFields, preparedPromptData, 'comfyui', {
    modelPathSeparator: comfyService.isModalBackend() ? 'posix' : 'windows',
  })
  const resolvedPromptData = await reconcileComfyModelSelectionValues(
    params.workflow.workflow_json,
    markedFields,
    parsedPromptData,
    comfyService,
    { strict: !comfyService.isModalBackend() },
  )
  const substitutedWorkflow = comfyService.substitutePromptData(
    params.workflow.workflow_json,
    markedFields,
    resolvedPromptData,
  )
  linkRefModRecords(refmodRecords, { workflow: substitutedWorkflow })
  return { comfyService, markedFields, substitutedWorkflow, refmodRecords }
  } catch (error) {
    await failRefModRecords(refmodRecords, error)
    throw error
  }
}

function miniMaxInputSchema(field: MarkedField) {
  return {
    format: 'object',
    accepts_partial_value: true,
    modes: Array.from(MINIMAX_MODES),
    properties: {
      mode: { type: 'string', required: false },
      duration: { type: 'integer', minimum: 1, maximum: 60 },
      frame_rate: { type: 'number', minimum: 0.1, maximum: 240 },
      simple_prompt: { type: 'string', description: 'The whole prompt. Write section headings such as "summary:" or "overall_soundscape:" inside this text; there are no separate section inputs.' },
      resolution: { type: 'object', description: 'Aspect, resolution, custom size, and input scaling settings.' },
      postprocess: { type: 'object', description: 'simple/model/rtx upscaling settings.' },
      media: {
        type: 'array',
        description: 'Mode contract: I2VA uses one start image at slot=0; FL2VA uses one start image at slot=0 and one end image at slot=1; L2VA uses one end image at slot=1. Prefer composite_hash for media already managed by CoNAI.',
        item_properties: ['id', 'type', 'slot', 'order', 'enabled', 'duration', 'trim_start', 'trim_end', 'source_width', 'source_height', 'file_name', 'data_url', 'mime_type', 'composite_hash'],
      },
      refmods: {
        type: 'array',
        maxItems: MINIMAX_H3_REFMOD_MAX_SLOTS,
        description: 'REF2VA only. Use names returned by list_comfy_refmods and unique slots 1–8. Prompts may use <RefMod N> aliases for those slots.',
        items: {
          type: 'object',
          required: ['slot', 'name'],
          properties: {
            slot: { type: 'integer', minimum: 1, maximum: MINIMAX_H3_REFMOD_MAX_SLOTS, description: 'Must be unique across RefMod rows.' },
            name: { type: 'string', description: 'Name from list_comfy_refmods: path under models/refmods without extension, using / separators.' },
            strength: { type: 'number', minimum: 0, maximum: 1, default: 1 },
            enabled: { type: 'boolean', default: true },
            description: { type: 'string', default: '' },
          },
        },
      },
      timeline_data: { type: 'string|object', description: 'Raw CoNAI timeline format; friendly media/resolution keys are preferred.' },
      builder_state: { type: 'string|object', description: 'Raw CoNAI prompt builder format; friendly prompt keys are preferred.' },
    },
    visible_fields: field.node_visible_fields ?? [],
    hidden_controls: field.node_hidden_controls ?? [],
    numeric_bounds: field.node_numeric_bounds ?? {},
    media_contracts: {
      I2VA: { required: [{ type: 'image', slot: 0, role: 'start' }] },
      FL2VA: { required: [{ type: 'image', slot: 0, role: 'start' }, { type: 'image', slot: 1, role: 'end' }] },
      L2VA: { required: [{ type: 'image', slot: 1, role: 'end' }] },
    },
    examples: {
      FL2VA_data_url: {
        mode: 'FL2VA',
        duration: 5,
        frame_rate: 24,
        media: [
          { type: 'image', slot: 0, order: 0, file_name: 'start.png', data_url: 'data:image/png;base64,...' },
          { type: 'image', slot: 1, order: 1, file_name: 'end.png', data_url: 'data:image/png;base64,...' },
        ],
      },
      FL2VA_composite_hash: {
        mode: 'FL2VA',
        duration: 5,
        frame_rate: 24,
        media: [
          { type: 'image', slot: 0, order: 0, composite_hash: '<start-composite-hash>' },
          { type: 'image', slot: 1, order: 1, composite_hash: '<end-composite-hash>' },
        ],
      },
    },
  }
}

function snapRefInputSchema(field: MarkedField) {
  const defaults = isRecord(field.default_value) ? field.default_value : {}
  const strength = { type: 'number', minimum: SNAPREF_SIMPLE_STRENGTH.min, maximum: SNAPREF_SIMPLE_STRENGTH.max, step: SNAPREF_SIMPLE_STRENGTH.step, default: SNAPREF_SIMPLE_STRENGTH.default }
  const properties: Record<string, unknown> = {
    adapter: { type: 'string', description: 'SnapRef weights file in the server\'s models/loras.', default: defaults.adapter },
    mode: { type: 'string', enum: [...SNAPREF_SIMPLE_MODES], default: SNAPREF_SIMPLE_MODES[0], description: 'Character & Style: character and art style from the pictures. Character: only the character; style comes from the model and prompt. Style: only the art style of the pictures, so the prompt describes the character and scene; needs an adapter with a style branch (e.g. snapref_v2s_pre1).' },
    fidelity: { type: 'number', minimum: SNAPREF_SIMPLE_FIDELITY.min, maximum: SNAPREF_SIMPLE_FIDELITY.max, step: SNAPREF_SIMPLE_FIDELITY.step, default: SNAPREF_SIMPLE_FIDELITY.default, description: '1 keeps every detail of the pictures; lower follows the prompt more freely.' },
    reference: { type: 'picture', required: true, description: 'Picture 1 of the character, or in Style mode of the art style (required).' },
    strength: { ...strength, description: 'Weight of picture 1: 1 = as trained, 0 = off.' },
  }
  for (let slot = 2; slot <= SNAPREF_SIMPLE_MAX_REFERENCES; slot++) {
    properties[`reference_${slot}`] = { type: 'picture', default: SNAPREF_SIMPLE_UNUSED, description: `Picture ${slot} of the same character (Style mode: the same art style), or "${SNAPREF_SIMPLE_UNUSED}" when unused.` }
    properties[`strength_${slot}`] = { ...strength, description: `Weight of picture ${slot}.` }
  }
  return {
    format: 'object',
    accepts_partial_value: true,
    max_pictures: SNAPREF_SIMPLE_MAX_REFERENCES,
    properties,
    picture_values: 'A picture is { composite_hash } of a CoNAI library image, { fileName, dataUrl } with a data:image/...;base64 URL, or a file name already in the ComfyUI server input folder. CoNAI uploads image values to the server before the run. Every picture shows the same character (Style mode: the same art style); model, clip and vae stay as the workflow links them.',
    examples: {
      two_pictures: {
        mode: SNAPREF_SIMPLE_MODES[0],
        fidelity: 1,
        reference: { composite_hash: '<composite-hash>' },
        strength: 1,
        reference_2: { composite_hash: '<second-composite-hash>' },
        strength_2: 0.6,
      },
    },
  }
}

export function describeMcpMarkedField(field: MarkedField) {
  const choices = mcpDropdownChoices(field)
  return {
    id: field.id,
    label: field.label,
    description: field.description,
    type: choices ? 'select' : field.type,
    required: field.required === true,
    has_default: field.default_value !== undefined,
    placeholder: field.placeholder,
    // Only these values are accepted. A long list is named instead: search_custom_dropdown_items finds its items.
    options: choices?.inline ? choices.options : undefined,
    options_list: choices && !choices.inline ? { list_name: choices.listName, total: choices.options.length } : undefined,
    minimum: field.min,
    maximum: field.max,
    step: field.step,
    json_path: field.jsonPath,
    ...(field.role ? { role: field.role } : {}),
    ...(isComfySeedField(field) ? { seed_rule: 'Empty or -1 rolls a new seed every run; a value of 0 or more keeps that seed for this run.' } : {}),
    node_class_type: field.node_class_type,
    node_editor: field.node_editor,
    value_schema: field.type === 'node' && field.node_editor === MINIMAX_DIRECTOR_EDITOR
      ? miniMaxInputSchema(field)
      : field.type === 'node' && field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR ? snapRefInputSchema(field) : undefined,
  }
}

/** Hidden fields are fixed values, not inputs, so the template leaves them out. */
export function createMcpWorkflowInputTemplate(markedFields: MarkedField[]) {
  return Object.fromEntries(visibleWorkflowFields(markedFields).map((field) => {
    if (field.type === 'node' && field.node_editor === MINIMAX_DIRECTOR_EDITOR) {
      return [field.id, {
        mode: 'T2VA',
        duration: 5,
        frame_rate: 24,
        simple_prompt: 'Describe the scene and camera movement.',
        resolution: { aspect: '16:9', resolution: 'auto', input_scaling: 'Auto' },
        postprocess: { simple: { enabled: false }, model: { enabled: false }, rtx: { enabled: false } },
        media: [],
      }]
    }
    if (field.type === 'node' && field.node_editor === SNAPREF_SIMPLE_NODE_EDITOR) {
      return [field.id, { mode: SNAPREF_SIMPLE_MODES[0], fidelity: 1, reference: { composite_hash: '<composite-hash>' }, strength: 1 }]
    }
    if (field.type === 'number') return [field.id, field.default_value ?? field.min ?? 0]
    if (field.type === 'select') return [field.id, field.default_value ?? workflowDropdownChoices(field)?.options[0] ?? '']
    if (field.type === 'image') return [field.id, { fileName: 'input.png', dataUrl: 'data:image/png;base64,...' }]
    if (field.type === 'audio') return [field.id, { fileName: 'input.wav', dataUrl: 'data:audio/wav;base64,...' }]
    if (field.type === 'video') return [field.id, { composite_hash: '<library-video-composite-hash>' }]
    return [field.id, field.default_value ?? '']
  }))
}
