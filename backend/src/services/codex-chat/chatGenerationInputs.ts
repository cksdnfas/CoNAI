import { z } from 'zod'
import { supportsNaiCharacterPrompts } from '@conai/shared'
import type { MarkedField, WorkflowRecord } from '../../types/workflow'
import { mcpDropdownChoices, parseMcpMarkedFields, requireDropdownChoice } from '../comfyui/comfyWorkflowInputs'
import { comfyAssetFields, resolvePresetGraphWorkflow, resolvePresetWorkflow, type ChatComfyPresetConfig, type ChatGenerationPreset } from './chatGenerationPresets'
import type { GraphWorkflowExposedInput } from '../../types/moduleGraph'
import { isHiddenWorkflowField } from '../workflowHiddenFieldPolicy'
import { graphInputKeyIn, hasMeaningfulValue, normalizeGraphRunInputValues } from '../graph-workflow-executor/graphRunRules'

/**
 * What a generation preset asks to be filled: the `generate_image` tool's input in `inline` presets, and the JSON the
 * prompt writer answers with in `after` presets (chatGenerationPrompting.ts). One schema for both, so a written
 * prompt is checked exactly like a tool call.
 */

export const SCENE_DESCRIPTION = 'What this moment shows, as comma-separated Danbooru-style tags: subject count, pose, action, expression, clothing, setting, lighting, camera angle. Do not add quality, artist or style tags and no negative tags; the preset already holds them.'

const SHARED_SCENE_DESCRIPTION = 'Tags shared by the whole picture, comma-separated Danbooru-style: subject count (2girls, 1boy 1girl), setting, lighting, composition, camera angle. When the picture shows specific characters, put each one\'s looks, clothing, expression, pose and action in its own characters entry, not here. Do not add quality, artist or style tags and no negative tags; the preset already holds them.'

/** Codex reads sentences, so its scene is described in words rather than tags. */
export const CODEX_SCENE_DESCRIPTION = 'What this moment shows, in plain English sentences: who is in the picture and how many, their looks, clothing, pose, action and expression, the setting, lighting, mood and camera angle. Do not add style, medium or quality words and nothing to avoid; the preset already holds them.'

/** A field description sits closer to the value than the preset's guide, so it defers to the guide by itself. */
const GUIDE_FIRST_NOTE = 'Where the preset\'s prompt guide says otherwise, follow the guide.'

function isGuided(preset: Pick<ChatGenerationPreset, 'prompting'>) {
  return Boolean(preset.prompting.guide || preset.prompting.guideSkill?.title)
}

/** `self`: offered only to an inline speaker with appearance tags; the server adds those tags to that entry. */
function naiCharactersSchema(self: boolean) {
  return z.array(z.object({
    prompt: z.string().min(1).max(4000).describe('This character\'s own tags only: who it is, hair, eyes, body, clothing, expression, pose, action.'),
    uc: z.string().max(4000).optional().describe('Negative tags for this character only.'),
    center_x: z.number().min(0).max(1).optional().describe('Horizontal position from 0.1 (left) to 0.9 (right); 0.5 is the middle. Omit center_x and center_y on every entry to let NovelAI place the characters.'),
    center_y: z.number().min(0).max(1).optional().describe('Vertical position from 0.1 (top) to 0.9 (bottom); 0.5 is the middle.'),
    ...(self ? { self: z.boolean().optional().describe('true on the entry that is you, the speaking character: the server adds your saved appearance tags to it, so write only this moment there.') } : {}),
  })).max(6).optional().describe('One entry per character in the picture (NovelAI takes at most six), each with its own tags. Replaces the preset\'s fixed characters when not empty.')
}

function acceptsDropdownChoice(field: MarkedField, value: unknown) {
  try {
    requireDropdownChoice(field, value)
    return true
  } catch {
    return false
  }
}

/** `sceneField`: the filled text field holding the scene tags, where a character's appearance tags can go; null when none is filled. */
export type PresetInputShape = { shape: Record<string, z.ZodTypeAny>; fill: string; workflowName: string | null; problem: string | null; sceneField: string | null }

/**
 * One exposed ComfyUI field. `preset`: the value it gets when left out (the preset's fixed value, else the workflow's
 * saved one). Text is always asked for: the saved text is another picture's prompt, and the model cannot see it to
 * choose it. A dropdown or a number may be left out, and the description says what that keeps. `canSearch`: the
 * caller is offered search_custom_dropdown_items, so a list too long to send is looked up instead of guessed.
 */
function fieldSchema(field: MarkedField, preset: unknown, canSearch: boolean, guided: boolean): z.ZodTypeAny {
  const choices = mcpDropdownChoices(field)
  const label = field.description ? `${field.label}: ${field.description}` : field.label
  const notes: string[] = []
  // A fixed value left on this field that its dropdown no longer offers cannot be kept: left out, the job is refused.
  let required = preset === undefined ? field.required === true : !acceptsDropdownChoice(field, preset)
  let schema: z.ZodTypeAny
  if (choices?.inline) {
    schema = z.enum(choices.options as [string, ...string[]])
  } else if (choices) {
    // Checked here as well as at queueing, so a wrong value comes back with the closest items wherever the input is read.
    schema = z.string().min(1).superRefine((value, ctx) => {
      try { requireDropdownChoice(field, value) } catch (error) { ctx.addIssue({ code: 'custom', message: (error as Error).message }) }
    })
    notes.push(`Takes one exact item of the dropdown list ${JSON.stringify(choices.listName)} (${choices.options.length} items)${canSearch ? ': find it with search_custom_dropdown_items first' : ''}; any other value is refused with the closest items.`)
  } else if (field.type === 'number') {
    let numeric = z.number()
    if (typeof field.min === 'number') numeric = numeric.min(field.min)
    if (typeof field.max === 'number') numeric = numeric.max(field.max)
    schema = numeric
  } else if (field.type === 'image') {
    schema = z.string().describe('A data URL of the image.')
  } else if (field.type === 'audio' || field.type === 'video') {
    schema = z.union([z.string().min(1), z.object({ composite_hash: z.string().min(1) })])
    notes.push(`Takes a data URL of the ${field.type}, a file name in the ComfyUI input folder${field.type === 'video' ? ', or { composite_hash } of a library video' : ''}.`)
  } else if (field.type === 'node') {
    schema = z.record(z.string(), z.unknown())
  } else {
    schema = z.string().min(1).max(8000)
    if (field.type !== 'select') {
      required = true
      // The workflow's label says nothing of the format the guide asks for, and it sits closer to the value than the guide.
      if (guided) notes.push(GUIDE_FIRST_NOTE)
    }
  }
  if (!required && (choices || field.type === 'number' || field.type === 'select') && (typeof preset === 'string' || typeof preset === 'number')) {
    notes.push(`Leave out to keep the preset value ${field.type === 'number' ? String(preset) : JSON.stringify(preset)}.`)
  }
  schema = schema.describe(notes.length > 0 ? [/[.!?]$/.test(label) ? label : `${label}.`, ...notes].join(' ') : label)
  return required ? schema : schema.optional()
}

/**
 * A ComfyUI preset's workflow fields, or why it cannot run now. A fixed value its dropdown no longer offers is refused
 * at queueing, on every call and with nothing the model can change, so the preset says so up front (tool description,
 * settings list). Fields the model fills are left out of that: its value replaces the fixed one.
 */
function comfyPresetFields(preset: ChatGenerationPreset): { problem: string } | { config: ChatComfyPresetConfig; workflow: WorkflowRecord; marked: MarkedField[] } {
  const config = preset.comfyui
  const { workflow, problem } = config ? resolvePresetWorkflow(config) : { workflow: null, problem: '워크플로가 없어.' }
  if (!config || !workflow) return { problem: problem ?? 'Workflow unavailable' }
  let marked: MarkedField[]
  try {
    marked = parseMcpMarkedFields(workflow)
  } catch {
    return { problem: `워크플로 "${workflow.name}"의 입력 필드 설정을 읽을 수 없어. 워크플로를 다시 저장해줘.` }
  }
  const stale = marked.find((field) => !isHiddenWorkflowField(field) && !config.exposedFieldIds.includes(field.id) && config.fixedInputs[field.id] !== undefined && !acceptsDropdownChoice(field, config.fixedInputs[field.id]))
  if (stale) return { problem: `프리셋의 고정 값 ${JSON.stringify(config.fixedInputs[stale.id])}이(가) "${stale.label || stale.id}" 드롭다운에 없어. 프리셋 편집기에서 다시 골라줘.` }
  return { config, workflow, marked }
}

/** Run inputs a model can fill: words, numbers, switches and library images (video, audio stay with the workflow). */
export function isModelFillableGraphInput(input: GraphWorkflowExposedInput) {
  return input.data_type !== 'video' && input.data_type !== 'audio'
}

const isBlankValue = (value: unknown) => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')

/** One run input of a module-graph preset; `preset` is what it gets when left out (the fixed value, else the workflow's). */
function graphInputSchema(input: GraphWorkflowExposedInput, preset: unknown, guided: boolean): z.ZodTypeAny {
  const name = input.label || input.id
  const label = input.description ? `${name}: ${input.description}` : name
  const notes: string[] = []
  let required = input.required === true && isBlankValue(preset)
  let schema: z.ZodTypeAny
  if (input.options?.length) schema = z.enum(input.options as [string, ...string[]])
  else if (input.data_type === 'number') schema = z.number()
  else if (input.data_type === 'boolean') schema = z.boolean()
  else if (input.data_type === 'image' || input.data_type === 'mask') {
    schema = z.object({ composite_hash: z.string().min(1) })
    notes.push('A library image as { composite_hash } (from search_images).')
  } else {
    schema = z.string().min(1).max(8000)
    // As with ComfyUI text: the saved text is another run's, and the model cannot see it to choose it.
    required = true
    if (guided) notes.push(GUIDE_FIRST_NOTE)
  }
  if (!required && !isBlankValue(preset) && (typeof preset === 'string' || typeof preset === 'number' || typeof preset === 'boolean')) {
    notes.push(`Leave out to keep ${JSON.stringify(preset)}.`)
  }
  schema = schema.describe(notes.length > 0 ? [/[.!?]$/.test(label) ? label : `${label}.`, ...notes].join(' ') : label)
  return required ? schema : schema.optional()
}

/** A module-graph preset's run inputs for the model, or why it cannot run (workflow gone, inactive, unreadable). */
function graphPresetShape(preset: ChatGenerationPreset): PresetInputShape {
  const config = preset.graph
  const resolved = config ? resolvePresetGraphWorkflow(config) : null
  if (!config || !resolved?.workflow) return { shape: {}, fill: '', workflowName: null, problem: resolved?.problem ?? '워크플로가 없어.', sceneField: null }
  // A preset saved before an input got its own key names it by node_id:port_key.
  const fixedInputs = normalizeGraphRunInputValues(resolved.inputs, config.fixedInputs)
  const exposed = resolved.inputs.filter((input) => graphInputKeyIn(config.exposedInputIds, input) && isModelFillableGraphInput(input))
  const unfilled = resolved.inputs.filter((input) => input.required && !exposed.includes(input) && !hasMeaningfulValue(fixedInputs[input.id] ?? input.default_value))
  if (unfilled.length > 0) return { shape: {}, fill: '', workflowName: resolved.workflow.name, problem: `필수 입력에 값이 없어: ${unfilled.map((input) => input.label || input.id).join(', ')}`, sceneField: null }
  const guided = isGuided(preset)
  const shape: Record<string, z.ZodTypeAny> = {}
  for (const input of exposed) shape[input.id] = graphInputSchema(input, fixedInputs[input.id] ?? input.default_value, guided)
  const texts = exposed.filter((input) => input.data_type === 'text' || input.data_type === 'prompt')
  const named = texts.filter((input) => /positive|prompt|scene|프롬프트|긍정|장면/i.test(`${input.id} ${input.label}`) && !/negative|부정/i.test(`${input.id} ${input.label}`))
  const sceneField = (texts.length === 1 ? texts : named.length === 1 ? named : [])[0]?.id ?? null
  const fill = exposed.length > 0 ? `Fill ${exposed.map((input) => `${input.id} (${input.label || input.id})`).join(', ')}.` : 'It takes no input.'
  return { shape, fill, workflowName: resolved.workflow.name, problem: null, sceneField }
}

/** Why a preset's tool cannot run now (null: it can); what `presetInputShape` reports, without building the schema. */
export function presetProblem(preset: ChatGenerationPreset): string | null {
  if (preset.kind === 'graph') return graphPresetShape(preset).problem
  if (preset.kind !== 'comfyui') return null
  const fields = comfyPresetFields(preset)
  return 'problem' in fields ? fields.problem : null
}

/** The fields a preset's caller fills, and the sentence that says which; a ComfyUI preset that cannot run (workflow gone or unreadable, a fixed value outside its dropdown) has a `problem`. */
export function presetInputShape(preset: ChatGenerationPreset, options: { self?: boolean; canSearch?: boolean } = {}): PresetInputShape {
  if (preset.kind === 'graph') return graphPresetShape(preset)
  if (preset.kind === 'image_api') {
    return { shape: { prompt: z.string().min(1).max(4000).describe(isGuided(preset) ? `${CODEX_SCENE_DESCRIPTION} ${GUIDE_FIRST_NOTE}` : CODEX_SCENE_DESCRIPTION) }, fill: 'Fill only prompt.', workflowName: null, problem: null, sceneField: 'prompt' }
  }
  if (preset.kind === 'codex') {
    const sizes = preset.codex?.sizes ?? []
    const labels = sizes.map((size) => size.label)
    const shape: Record<string, z.ZodTypeAny> = { prompt: z.string().min(1).max(4000).describe(isGuided(preset) ? `${CODEX_SCENE_DESCRIPTION} ${GUIDE_FIRST_NOTE}` : CODEX_SCENE_DESCRIPTION) }
    if (labels.length > 1) {
      shape.size = z.enum(labels as [string, ...string[]]).optional().describe(`Picture size: ${sizes.map((size) => `${size.label} (${size.width}×${size.height})`).join(', ')}. Default ${labels[0]}.`)
    }
    return { shape, fill: labels.length > 1 ? 'Fill prompt and, when the composition calls for it, size.' : 'Fill only prompt.', workflowName: null, problem: null, sceneField: 'prompt' }
  }
  if (preset.kind === 'nai') {
    const sizes = preset.nai?.sizes ?? []
    const labels = sizes.map((size) => size.label)
    const characters = supportsNaiCharacterPrompts(preset.nai?.model)
    const scene = characters ? SHARED_SCENE_DESCRIPTION : SCENE_DESCRIPTION
    const shape: Record<string, z.ZodTypeAny> = { prompt: z.string().min(1).max(4000).describe(isGuided(preset) ? `${scene} ${GUIDE_FIRST_NOTE}` : scene) }
    if (characters) shape.characters = naiCharactersSchema(options.self === true)
    if (labels.length > 1) {
      shape.size = z.enum(labels as [string, ...string[]]).optional().describe(`Picture size: ${sizes.map((size) => `${size.label} (${size.width}×${size.height})`).join(', ')}. Default ${labels[0]}.`)
    }
    const fill = `Fill prompt${characters ? ', characters for the characters in the picture' : ''}${labels.length > 1 ? ' and, when the composition calls for it, size' : ''}.`
    return { shape, fill: characters || labels.length > 1 ? fill : 'Fill only prompt.', workflowName: null, problem: null, sceneField: 'prompt' }
  }
  const fields = comfyPresetFields(preset)
  if ('problem' in fields) return { shape: {}, fill: '', workflowName: null, problem: fields.problem, sceneField: null }
  const { config, workflow, marked } = fields
  const exposed = marked.filter((field) => config.exposedFieldIds.includes(field.id) && field.id !== config.referenceField && !isHiddenWorkflowField(field))
  const shape: Record<string, z.ZodTypeAny> = {}
  const guided = isGuided(preset)
  for (const field of exposed) shape[field.id] = fieldSchema(field, config.fixedInputs[field.id] ?? field.default_value, options.canSearch === true, guided)
  const fill = exposed.length > 0 ? `Fill ${exposed.map((field) => `${field.id} (${field.label})`).join(', ')}.` : 'It takes no input.'
  const promptField = comfyAssetFields(config, marked).promptField
  return { shape, fill, workflowName: workflow.name, problem: null, sceneField: promptField && shape[promptField] ? promptField : null }
}
