import fs from 'fs'
import { ImageFileModel } from '../../models/Image/ImageFileModel'
import { characterOutfitIndex, composeCharacterAppearance } from '@conai/shared'
import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { getArtStyle, resolveArtStyleFile } from '../artStyles'
import { getCharacterSetting } from '../characterLibrary'
import { EmoticonService } from '../emoticonService'
import { saveArtifactBuffer } from './artifacts'
import { throwIfExecutionAborted } from './execution-abort'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import {
  bufferToDataUrl,
  parsePositiveIntegerish,
  type ExecutionContext,
  type ParsedModuleDefinition,
  type RuntimeArtifact,
} from './shared'

// Only a wired port is worth reading a file for.
function isWired(context: ExecutionContext, node: GraphWorkflowNode, portKey: string) {
  return context.workflow.graph.edges.some((edge) => edge.source_node_id === node.id && edge.source_port_key === portKey)
}

/** One library image as a graph image artifact, read from its active file. */
async function libraryImageArtifact(hash: string, kind: string): Promise<RuntimeArtifact> {
  const file = ImageFileModel.findActiveByHash(hash)[0]
  if (!file) throw new Error(`라이브러리에서 이미지 파일을 찾을 수 없어: ${hash}`)
  const mimeType = file.mime_type || 'image/png'
  return {
    type: 'image',
    value: bufferToDataUrl(await fs.promises.readFile(file.original_file_path), mimeType),
    metadata: { kind, composite_hash: hash, original_file_path: file.original_file_path },
  }
}

/** Load one character look: its appearance for an outfit, reference images and expressions. */
export async function executeLoadCharacterSettingNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const settingId = parsePositiveIntegerish(resolvedInputs.character_setting_id)
  if (settingId === null) throw new Error('캐릭터를 골라줘.')
  const setting = getCharacterSetting(settingId)
  const outfit = typeof resolvedInputs.outfit === 'string' ? resolvedInputs.outfit.trim() : ''
  // A named outfit must exist: a typo would otherwise load the default one silently.
  if (outfit && !setting.outfits.some((entry) => entry.name.trim().toLowerCase() === outfit.toLowerCase())) {
    throw new Error(`'${setting.name}'에 '${outfit}' 의상이 없어. 있는 의상: ${setting.outfits.map((entry) => entry.name).join(', ') || '(없음)'}`)
  }
  const outfitIndex = characterOutfitIndex(setting.outfits, outfit)
  const expressions = setting.expressionGroupId === null ? {} : Object.fromEntries(
    EmoticonService.listEntries(setting.expressionGroupId).flatMap((entry) => entry.keywords.map((keyword) => [keyword, entry.compositeHash])),
  )
  const referenceHash = setting.referenceHash ?? setting.references[0]?.hash ?? null

  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    appearance: buildRuntimeArtifact('prompt', composeCharacterAppearance(setting, outfitIndex), { kind: 'system-load-character-setting', character_setting_id: setting.id }),
    outfit_tags: buildRuntimeArtifact('prompt', setting.outfits[outfitIndex]?.tags ?? '', { kind: 'system-load-character-setting', character_setting_id: setting.id }),
    references: buildRuntimeArtifact('json', setting.references.map((entry) => ({ composite_hash: entry.hash, category: entry.category })), { kind: 'system-character-references' }),
    expressions: buildRuntimeArtifact('json', expressions, { kind: 'system-character-expressions' }),
    metadata: buildRuntimeArtifact('json', {
      id: setting.id,
      name: setting.name,
      path: setting.path,
      outfit: setting.outfits[outfitIndex]?.name ?? null,
      outfits: setting.outfits.map((entry) => entry.name),
      reference_hash: referenceHash,
      avatar_hash: setting.avatarHash,
    }, { kind: 'system-character-metadata' }),
  }
  for (const [port, hash] of [['reference_image', referenceHash], ['avatar', setting.avatarHash]] as const) {
    if (!hash || !isWired(context, node, port)) continue
    throwIfExecutionAborted(context, node.id)
    nodeArtifacts[port] = await libraryImageArtifact(hash, `system-character-${port}`)
  }
  completeSystemNode(context, node, nodeArtifacts)
}

/** Load one art style: its prompts and its reference image copies. */
export async function executeLoadArtStyleNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  _moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const styleId = parsePositiveIntegerish(resolvedInputs.style_id)
  if (styleId === null) throw new Error('스타일을 골라줘.')
  const style = getArtStyle(styleId)

  const nodeArtifacts: Record<string, RuntimeArtifact> = {
    positive: buildRuntimeArtifact('prompt', style.positive, { kind: 'system-load-art-style', style_id: style.id }),
    negative: buildRuntimeArtifact('prompt', style.negative, { kind: 'system-load-art-style', style_id: style.id }),
    images: buildRuntimeArtifact('json', style.images.map((entry) => ({ id: entry.id, name: entry.name, mimeType: entry.mimeType })), { kind: 'system-art-style-images' }),
    metadata: buildRuntimeArtifact('json', {
      id: style.id, title: style.title, description: style.description, badges: style.badges, keywords: style.keywords, image_count: style.images.length,
    }, { kind: 'system-art-style-metadata' }),
  }
  const cover = style.images[0]
  if (cover && isWired(context, node, 'image')) {
    const file = resolveArtStyleFile(style.id, cover.id)
    if (!file) throw new Error(`스타일 이미지 파일을 찾을 수 없어: ${cover.name}`)
    throwIfExecutionAborted(context, node.id)
    const buffer = await fs.promises.readFile(file.filePath)
    const saved = await saveArtifactBuffer(context.executionId, node.id, 'image', 'image', buffer, { mimeType: cover.mimeType, originalFileName: cover.name })
    nodeArtifacts.image = {
      type: 'image',
      value: bufferToDataUrl(buffer, saved.mimeType),
      storagePath: saved.storagePath,
      metadata: { kind: 'system-art-style-image', style_id: style.id, file_id: cover.id },
    }
  }
  completeSystemNode(context, node, nodeArtifacts)
}
