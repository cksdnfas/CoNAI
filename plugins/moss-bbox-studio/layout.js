// MOSS-Image layout prompts (https://github.com/OpenMOSS/MOSS-Image/blob/main/USERGUIDE.md#layout-prompts-experimental):
// the prompt is a JSON document whose boxes are `yxyx` pixels measured from the canvas centre (`abs_centralized`).
// Here a draft keeps every box as fractions of the canvas, so resizing the canvas keeps the composition.
// Pure functions only (no DOM, no host calls) so they can be tested on their own.
import { t } from './lang.js'

export const KINDS = [
  { id: 'character', label: t({ ko: '인물', en: 'Character' }) },
  { id: 'object', label: t({ ko: '오브젝트', en: 'Object' }) },
  { id: 'text', label: t({ ko: '텍스트', en: 'Text' }) },
]

/** Sizes are multiples of 16, which the model requires. */
export const SIZE_PRESETS = [
  { id: '9:16', size: [1088, 1920] },
  { id: '3:4', size: [1152, 1536] },
  { id: '1:1', size: [1024, 1024] },
  { id: '4:3', size: [1536, 1152] },
  { id: '16:9', size: [1920, 1088] },
]

/** The palette the app's image detail view uses for layout regions, so a region keeps its colour everywhere. */
export const REGION_COLORS = ['#f95e14', '#4cc9f0', '#ffd166', '#9be564', '#f78fb3', '#b8a1ff']

export const MIN_BOX = 0.02
/** The shortest and the longest side a canvas can have. */
const MIN_SIDE = 64, MAX_SIDE = 4096

const clamp = (value, low, high) => Math.min(high, Math.max(low, value))
const text = (value) => (typeof value === 'string' ? value.trim() : '')
const roundTo = (value, step) => Math.round(value / step) * step

/** `size` is the size that was asked for; plannedSize() gives the one the workflow makes of it. */
export function newDraft(size = SIZE_PRESETS[0].size) {
  return { size: [...size], summary: '', meta: [], canvas: 'single', items: [] }
}

export function cloneDraft(draft) {
  return JSON.parse(JSON.stringify(draft))
}

export function kindId(value) {
  return KINDS.some((kind) => kind.id === value) ? value : 'object'
}

/** Order the corners and keep the box inside the canvas; null when it is too small to mean anything. */
export function normalizeBox(box) {
  if (!Array.isArray(box) || box.length !== 4 || !box.every(Number.isFinite)) return null
  const [x0, y0, x1, y1] = box
  const result = [clamp(Math.min(x0, x1), 0, 1), clamp(Math.min(y0, y1), 0, 1), clamp(Math.max(x0, x1), 0, 1), clamp(Math.max(y0, y1), 0, 1)]
  return result[2] - result[0] >= MIN_BOX && result[3] - result[1] >= MIN_BOX ? result : null
}

/** A new region without a box goes to the middle, one step down and right of any box already there. */
function freeBox(items) {
  for (let step = 0; step < 10; step++) {
    const shift = step * 0.04
    if (step === 9 || !items.some(({ box }) => Math.abs(box[0] - 0.3 - shift) < 0.01 && Math.abs(box[1] - 0.4 - shift) < 0.01)) return [0.3 + shift, 0.4 + shift, 0.6 + shift, 0.6 + shift]
  }
}

export function addRegion(draft, region = {}) {
  const box = normalizeBox(region.box) ?? freeBox(draft.items)
  draft.items.push({ label: kindId(region.label), caption: text(region.caption), text: text(region.text), box })
  return draft.items.length - 1
}

export function moveRegion(draft, index, delta) {
  const target = index + delta
  if (!draft.items[index] || target < 0 || target >= draft.items.length) return index
  ;[draft.items[index], draft.items[target]] = [draft.items[target], draft.items[index]]
  return target
}

/** Remove one region; returns the selection that keeps following `selected`, or the neighbour when that one was removed. */
export function removeRegion(draft, index, selected) {
  draft.items.splice(index, 1)
  return Math.min(selected > index ? selected - 1 : selected, draft.items.length - 1)
}

/** A box after one of its pixel values (`x`, `y`, `w`, `h`) was typed: kept inside the canvas and at least the smallest size. */
export function setBoxPixels(box, size, key, pixels) {
  const axis = key === 'x' || key === 'w' ? 0 : 1
  const value = pixels / size[axis]
  if (!Number.isFinite(value)) return box
  const next = [...box]
  const length = box[axis + 2] - box[axis]
  if (key === 'x' || key === 'y') { next[axis] = clamp(value, 0, 1 - length); next[axis + 2] = next[axis] + length }
  else next[axis + 2] = clamp(box[axis] + Math.max(value, MIN_BOX), 0, 1)
  return next
}

/** The document the model reads: boxes converted to `yxyx` pixels from the canvas centre. */
export function buildLayout(draft) {
  const [width, height] = draft.size
  return {
    summary: { meta: [...draft.meta], canvas: draft.canvas || 'single', caption: draft.summary },
    items: draft.items.map((item) => {
      const [x0, y0, x1, y1] = item.box
      return {
        label: item.label,
        caption: item.caption,
        ...(item.label === 'text' && item.text ? { text: item.text } : {}),
        bbox: [Math.round(y0 * height - height / 2), Math.round(x0 * width - width / 2), Math.round(y1 * height - height / 2), Math.round(x1 * width - width / 2)],
      }
    }),
    bbox_coord_space: 'abs_centralized',
    bbox_format: 'yxyx',
  }
}

/** The string a workflow's prompt field receives. */
export function stringifyLayout(draft) {
  return JSON.stringify(buildLayout(draft))
}

function toFractions(bbox, format, space, width, height) {
  if (!Array.isArray(bbox) || bbox.length !== 4 || !bbox.every(Number.isFinite)) return null
  let x0, y0, x1, y1
  if (format === 'yxyx') [y0, x0, y1, x1] = bbox
  else if (format === 'xyxy') [x0, y0, x1, y1] = bbox
  else if (format === 'xywh') [x0, y0, x1, y1] = [bbox[0], bbox[1], bbox[0] + bbox[2], bbox[1] + bbox[3]]
  else return null
  if (space === 'abs_centralized') [x0, x1, y0, y1] = [x0 + width / 2, x1 + width / 2, y0 + height / 2, y1 + height / 2]
  if (space === 'abs_centralized' || space === 'abs') [x0, x1, y0, y1] = [x0 / width, x1 / width, y0 / height, y1 / height]
  else if (space !== 'relative') return null
  return normalizeBox([x0, y0, x1, y1])
}

/**
 * Read a layout prompt back into a draft for a canvas of `size`; null when the text is not a layout document.
 * Besides MOSS's own box format it reads `xyxy`/`xywh` boxes and absolute or relative coordinates that other box tools write.
 */
export function parseLayoutPrompt(prompt, size) {
  const source = text(prompt)
  if (!source.startsWith('{')) return null
  let data
  try { data = JSON.parse(source) } catch { return null }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const summary = data.summary && typeof data.summary === 'object' && !Array.isArray(data.summary) ? data.summary : null
  if (!Array.isArray(data.items) && !summary) return null

  const draft = newDraft(size)
  draft.summary = text(summary?.caption)
  draft.meta = Array.isArray(summary?.meta) ? summary.meta.map(text).filter(Boolean) : []
  draft.canvas = text(summary?.canvas) || 'single'
  const format = text(data.bbox_format) || 'yxyx'
  const space = text(data.bbox_coord_space) || 'abs_centralized'
  let skipped = 0
  for (const item of Array.isArray(data.items) ? data.items : []) {
    if (!item || typeof item !== 'object') continue
    const box = toFractions(item.bbox, format, space, size[0], size[1])
    if (!box) { skipped += 1; continue }
    draft.items.push({ label: kindId(text(item.label) || text(item.type)), caption: text(item.caption), text: text(item.text), box })
  }
  return { draft, skipped }
}

/** Aspect ratios offered when the workflow's ratio field does not list its own options. */
export const RATIOS = ['9:16', '2:3', '3:4', '1:1', '4:3', '3:2', '16:9', '21:9']

/** "9:16", "16x9 (wide)" → 0.5625, 1.777…; null when the text holds no ratio. */
export function parseRatio(value) {
  const match = /(\d+(?:\.\d+)?)\s*[:x×/]\s*(\d+(?:\.\d+)?)/i.exec(String(value ?? ''))
  const ratio = match ? Number(match[1]) / Number(match[2]) : 0
  return Number.isFinite(ratio) && ratio > 0 ? ratio : null
}

/** A size of `megapixels` at `ratio` (width ÷ height), each side a multiple of `step`. */
export function sizeFromRatio(ratio, megapixels, { pixels = 1e6, step = 16 } = {}) {
  const width = Math.sqrt(megapixels * pixels * ratio)
  return [roundTo(width, step), roundTo(width / ratio, step)]
}

export const megapixelsOf = (size, pixels = 1e6) => Math.round((size[0] * size[1] * 100) / pixels) / 100

/** Marked-field roles the plugin fills; each maps to the id of one of the workflow's Marked Fields (or ''). `size` roles apply to one size mode. */
export const FIELD_ROLES = [
  { id: 'prompt', label: t({ ko: '레이아웃 프롬프트', en: 'Layout prompt' }), required: true },
  { id: 'negative', label: t({ ko: '네거티브 프롬프트', en: 'Negative prompt' }) },
  { id: 'seed', label: t({ ko: '시드', en: 'Seed' }) },
  { id: 'width', label: t({ ko: '너비', en: 'Width' }), size: 'size' },
  { id: 'height', label: t({ ko: '높이', en: 'Height' }), size: 'size' },
  { id: 'ratio', label: t({ ko: '종횡비', en: 'Aspect ratio' }), size: 'ratio' },
  { id: 'megapixels', label: t({ ko: '메가픽셀', en: 'Megapixels' }), size: 'ratio' },
]

/** `sizeMode` says how the workflow takes its size: 'size' = width and height fields, 'ratio' = an aspect ratio and a megapixel field. */
export const emptyMapping = () => ({ sizeMode: 'size', prompt: '', negative: '', seed: '', width: '', height: '', ratio: '', megapixels: '' })

/**
 * `options` holds the values the user set for the workflow's other fields, keyed by Marked Field id; a field not in it keeps the
 * workflow's own value. `others` keeps the mapping and options of the workflows chosen before, by workflow id.
 */
export const emptySetup = () => ({ workflowId: null, mapping: emptyMapping(), options: {}, others: {} })

/** The select value that makes the server pick one of the list's items at random (the generation tab offers it too). */
export const RANDOM_OPTION = '__random__'

/** A select whose choices live in a custom dropdown list takes that list's items, as the generation tab does. */
export function withDropdownOptions(fields, lists) {
  const itemsByName = new Map((lists ?? []).map((list) => [list.name, list.items]))
  return (fields ?? []).map((field) => {
    const items = field.dropdown_list_name ? itemsByName.get(field.dropdown_list_name) : null
    return items ? { ...field, type: 'select', options: items.filter((item) => typeof item === 'string' && item.trim() !== '') } : field
  })
}

/** What a select offers: its own options, led by "random" when they come from a dropdown list. */
export const selectChoices = (field) => [...(field.dropdown_list_name ? [RANDOM_OPTION] : []), ...(field.options ?? []).map(String)]

const OPTION_TYPES = ['select', 'number', 'text', 'textarea']

/** The workflow's fields the editor lets the user adjust: every one the plugin does not fill itself. `fixed` ones (a LoRA stack, an input image) keep the workflow's own value. */
export function splitOptionFields(fields, mapping) {
  const used = new Set(rolesFor(mapping).map((role) => mapping[role.id]).filter(Boolean))
  const rest = (fields ?? []).filter((field) => !used.has(field.id))
  return { adjustable: rest.filter((field) => OPTION_TYPES.includes(field.type)), fixed: rest.filter((field) => !OPTION_TYPES.includes(field.type)) }
}

/** The value shown for a field: the user's, else the workflow's own default. */
export const optionValue = (field, options) => (Object.hasOwn(options, field.id) ? options[field.id] : field.default_value ?? '')

/** The user's values after one field is set. A blank or non-numeric entry in a number or select field drops the value so the workflow's own applies; a text field may be emptied on purpose. */
export function setOptionValue(options, field, raw) {
  const next = { ...options }
  const entry = String(raw ?? '')
  if (field.type === 'text' || field.type === 'textarea') next[field.id] = entry
  else if (entry.trim() === '' || (field.type === 'number' && !Number.isFinite(Number(entry)))) delete next[field.id]
  else next[field.id] = field.type === 'number' ? Number(entry) : entry
  return next
}

/** Why a value cannot be used for a field, as a sentence; '' when it can. */
export function optionProblem(field, raw) {
  const entry = String(raw ?? '')
  const name = field.label || field.id
  if (field.type === 'number') {
    const value = Number(entry)
    if (entry.trim() === '' || !Number.isFinite(value)) return t({ ko: `${name} 값은 숫자여야 해.`, en: `${name} must be a number.` })
    if ((typeof field.min === 'number' && value < field.min) || (typeof field.max === 'number' && value > field.max)) {
      const range = field.min === undefined ? `at most ${field.max}` : field.max === undefined ? `at least ${field.min}` : `between ${field.min} and ${field.max}`
      return t({ ko: `${name} 값은 ${field.min ?? '제한 없음'}~${field.max ?? '제한 없음'} 사이여야 해.`, en: `${name} must be ${range}.` })
    }
  }
  if (field.type === 'select' && field.options?.length && !selectChoices(field).includes(entry)) {
    // The published snapshot omits a long list's items, so name the ones that contain the entry.
    const near = selectChoices(field).filter((choice) => choice.toLowerCase().includes(entry.toLowerCase())).slice(0, 20)
    return t({
      ko: `${name}에 없는 선택지야. ${near.length ? `비슷한 선택지: ${near.join(' | ')}` : '화면의 선택지에서 골라줘.'}`,
      en: `${name} has no such choice. ${near.length ? `Similar ones: ${near.join(' | ')}` : 'Pick one from the list.'}`,
    })
  }
  return ''
}

export const rolesFor = (mapping) => FIELD_ROLES.filter((role) => !role.size || role.size === mapping.sizeMode)

/** Fields of a workflow that can take a role's value. */
export function compatibleFields(fields, roleId) {
  const accepted = roleId === 'prompt' || roleId === 'negative' ? ['text', 'textarea'] : roleId === 'ratio' ? ['select', 'text', 'textarea', 'number'] : ['number']
  return (fields ?? []).filter((field) => accepted.includes(field.type))
}

/** The aspect ratios the editor offers: the ratio field's own select options when it has some, else the common ones. */
export function ratioChoices(field) {
  const own = field?.type === 'select' && Array.isArray(field.options) ? field.options : null
  const values = own ?? RATIOS
  return values.map((value) => ({ value: String(value), ratio: parseRatio(value) })).filter((choice) => choice.ratio !== null)
}

/** The choice closest to a canvas, or null when none is within 3 %. */
export function nearestRatio(choices, size) {
  const target = size[0] / size[1]
  const best = choices.reduce((found, choice) => (!found || Math.abs(choice.ratio - target) < Math.abs(found.ratio - target) ? choice : found), null)
  return best && Math.abs(best.ratio - target) / target <= 0.03 ? best : null
}

/** What the ratio field receives for a canvas: a select option, "9:16" text or a decimal number; null when a select has no matching option. */
export function ratioValue(field, size) {
  if (field?.type === 'number') return Math.round((size[0] / size[1]) * 1e4) / 1e4
  const own = nearestRatio(ratioChoices(field), size)
  if (field?.type === 'select') return own?.value ?? null
  return (own ?? nearestRatio(ratioChoices(null), size))?.value ?? null
}

const textLike = (field) => field.type === 'text' || field.type === 'textarea'
const numeric = (field) => field.type === 'number'
const named = (field, pattern) => pattern.test(`${field.id} ${field.label ?? ''}`)
const RATIO_NAME = /aspect|ratio|종횡|비율/i
const MEGAPIXEL_NAME = /mega|pixel|\bmp\b|메가/i

/** Pick a likely field for each role by its type, id and label. The user can change every choice. */
export function guessFieldMapping(fields) {
  const list = Array.isArray(fields) ? fields : []
  const pick = (candidates, ...patterns) => {
    for (const pattern of patterns) {
      const found = candidates.find((field) => named(field, pattern))
      if (found) return found.id
    }
    return ''
  }
  const texts = list.filter(textLike)
  const negative = pick(texts, /negative|네거티브|부정|\buc\b/i)
  const positives = texts.filter((field) => field.id !== negative && !named(field, /negative|네거티브|부정/i) && !named(field, RATIO_NAME))
  const mapping = {
    ...emptyMapping(),
    prompt: pick(positives, /layout|json|레이아웃/i, /positive|prompt|프롬프트/i) || positives[0]?.id || '',
    negative,
    width: pick(list.filter(numeric), /width|너비|가로/i),
    height: pick(list.filter(numeric), /height|높이|세로/i),
    seed: pick(list.filter(numeric), /seed|시드/i),
    ratio: pick(compatibleFields(list, 'ratio'), RATIO_NAME),
    megapixels: pick(list.filter(numeric), MEGAPIXEL_NAME),
  }
  if (mapping.ratio && mapping.megapixels && !(mapping.width && mapping.height)) mapping.sizeMode = 'ratio'
  return mapping
}

/** True when the workflow gets the canvas size, in whichever mode is chosen. */
export const sizeConnected = (mapping) => (mapping.sizeMode === 'ratio' ? Boolean(mapping.ratio && mapping.megapixels) : Boolean(mapping.width && mapping.height))

const inputs = (field) => String(field?.jsonPath ?? '').split('.inputs.')[0]

/** The pixels of one megapixel and the step of each side in the node that makes the size: read from ComfyUI's Resolution Selector, an estimate for any other. */
function sizeRule(field, { fields, options, graph }) {
  const node = graph?.[inputs(field)]
  const multiple = fields.find((item) => item.jsonPath === `${inputs(field)}.inputs.multiple`)
  const step = Number(multiple ? optionValue(multiple, options) : node?.inputs?.multiple ?? 8)
  return node?.class_type === 'ResolutionSelector' && step > 0 ? { pixels: 1024 ** 2, step, exact: true } : { pixels: 1e6, step: 16, exact: false }
}

/**
 * The size the workflow makes of the canvas and the values its size fields get. The server keeps a number inside its field's own
 * limits, so the page stays inside them too. `exact` is false when the workflow rounds the size in a way the page cannot see, `graph`
 * is its node graph, and `raw` the size before that rounding.
 */
export function plannedSize({ size }, { mapping, fields = [], options = {}, graph = null }) {
  const field = (role) => fields.find((item) => item.id === mapping[role])
  if (mapping.sizeMode !== 'ratio') {
    const range = ({ min, max } = {}) => [Math.max(MIN_SIDE, Math.ceil((min ?? 0) / 16) * 16), Math.min(MAX_SIDE, Math.floor((max ?? MAX_SIDE) / 16) * 16)]
    const limits = { width: range(field('width')), height: range(field('height')) }
    // A picture larger than the limits keeps its shape.
    const fit = Math.min(1, limits.width[1] / size[0], limits.height[1] / size[1])
    const planned = [clamp(roundTo(size[0] * fit, 16), ...limits.width), clamp(roundTo(size[1] * fit, 16), ...limits.height)]
    return { size: planned, raw: planned, megapixels: megapixelsOf(planned), limits, pixels: 1e6, exact: true }
  }
  const rule = sizeRule(field('megapixels'), { fields, options, graph }), sent = ratioValue(field('ratio'), size)
  const ratio = (typeof sent === 'number' ? sent : parseRatio(sent)) ?? size[0] / size[1]
  const longest = Math.floor((MAX_SIDE ** 2 * Math.min(ratio, 1 / ratio) * 100) / rule.pixels) / 100
  const limits = { megapixels: [Math.max(0.1, field('megapixels')?.min ?? 0), Math.min(16, field('megapixels')?.max ?? 16, longest)] }
  const megapixels = clamp(megapixelsOf(size, rule.pixels), ...limits.megapixels)
  return { size: sizeFromRatio(ratio, megapixels, rule), raw: sizeFromRatio(ratio, megapixels, { ...rule, step: 1 }), megapixels, limits, pixels: rule.pixels, exact: rule.exact }
}

/**
 * Problems that stop a generation request, as `{ role, text }` with a short sentence. `size` is the canvas, to check that a
 * ratio field has a matching option; that one is solved in the editor, not in the connection, and carries `canvas: true`.
 */
export function mappingProblems(fields, mapping, size) {
  const list = fields ?? []
  const ids = new Set(list.map((field) => field.id))
  const roles = rolesFor(mapping)
  const problems = []
  if (!mapping.prompt || !ids.has(mapping.prompt)) problems.push({ role: 'prompt', text: t({ ko: '레이아웃 프롬프트를 받을 칸을 골라줘', en: 'Choose the field for the layout prompt' }) })
  const taken = new Map()
  for (const role of roles) {
    const id = mapping[role.id]
    if (!id) continue
    if (!ids.has(id)) problems.push({ role: role.id, text: t({ ko: `${role.label} 칸이 워크플로우에 없어. 다시 골라줘`, en: `${role.label}: this field is gone from the workflow. Choose another` }) })
    else if (taken.has(id)) problems.push({ role: role.id, text: t({ ko: `${taken.get(id)}에 이미 연결한 칸이야. 다른 칸을 골라줘`, en: `Already used for ${taken.get(id).toLowerCase()}. Choose another field` }) })
    else taken.set(id, role.label)
  }
  const ratioField = list.find((field) => field.id === mapping.ratio)
  if (mapping.sizeMode === 'ratio' && ratioField && size && ratioValue(ratioField, size) === null) problems.push({ role: 'ratio', canvas: true, text: t({ ko: '워크플로우에 없는 종횡비야. 다시 골라줘', en: 'The workflow lacks this aspect ratio. Choose another' }) })
  return problems
}

export const mappingIssues = (fields, mapping, size) => mappingProblems(fields, mapping, size).map((problem) => problem.text)

/** The `prompt_data` of a queue request: values keyed by Marked Field id, with the size of plannedSize(). A blank seed is left out so each run draws a new one; fields the user did not touch are left to the workflow. */
export function buildPromptData(mapping, { draft, negative = '', seed = '', fields = [], options = {}, graph = null }) {
  const { size, megapixels } = plannedSize(draft, { mapping, fields, options, graph })
  const data = { [mapping.prompt]: stringifyLayout({ ...draft, size }) }
  if (mapping.negative && text(negative)) data[mapping.negative] = text(negative)
  if (mapping.sizeMode === 'ratio') {
    const ratio = mapping.ratio ? ratioValue(fields.find((field) => field.id === mapping.ratio), draft.size) : null
    if (ratio !== null) data[mapping.ratio] = ratio
    if (mapping.megapixels) data[mapping.megapixels] = megapixels
  } else {
    if (mapping.width) data[mapping.width] = size[0]
    if (mapping.height) data[mapping.height] = size[1]
  }
  const parsedSeed = Number(seed)
  if (mapping.seed && String(seed).trim() !== '' && Number.isInteger(parsedSeed) && parsedSeed >= 0) data[mapping.seed] = parsedSeed
  for (const field of splitOptionFields(fields, mapping).adjustable) if (Object.hasOwn(options, field.id)) data[field.id] = options[field.id]
  return data
}

/** What a connected chat sees of the draft: boxes in the model's own pixel coordinates, bounded in size. */
export function describeDraft(draft) {
  const layout = buildLayout(draft)
  return {
    size: draft.size,
    summary: draft.summary,
    meta: draft.meta,
    regions: layout.items.map((item, index) => ({ number: index + 1, kind: item.label, caption: item.caption, ...(item.text ? { text: item.text } : {}), bbox_yxyx_center_px: item.bbox })),
  }
}
