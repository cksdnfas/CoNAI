import fs from 'fs';
import { comfyAssetFields, resolvePresetWorkflow, type ChatGenerationPreset } from './chatGenerationPresets';
import type { ChatProfile } from './chatProfiles';
import { resolveProfileAsset } from './chatProfileAssets';
import { parseMcpMarkedFields } from '../comfyui/comfyWorkflowInputs';

export const CHAT_NAI_REFERENCE_MAX_BYTES = 4 * 1024 * 1024;
export const CHAT_NAI_PAYLOAD_MAX_BYTES = 8 * 1024 * 1024;
/** One Codex attachment's decoded limit (codexImageInputs). */
const CHAT_CODEX_REFERENCE_MAX_BYTES = 10 * 1024 * 1024;

export function joinPrompt(parts: string[]) {
  return parts.map((part) => part.trim().replace(/^,+|,+$/g, '').trim()).filter(Boolean).join(', ');
}

/** Assemble the queue input without contacting a generation service; shared by both preset handlers. */
export async function buildChatGenerationPresetJob(preset: ChatGenerationPreset, args: Record<string, unknown>, profile: Pick<ChatProfile, 'referenceHash' | 'avatarHash' | 'backgroundHash' | 'avatar' | 'background'> | null = null, options: { forceReference?: boolean; omitReference?: boolean } = {}) {
  const summary = `채팅 프리셋 · ${preset.name}`;
  const reference = () => {
    if (!profile?.referenceHash) throw new Error('프로필에 기준 이미지를 골라줘.');
    const asset = resolveProfileAsset(profile, 'reference');
    if (asset.state === 'hidden') throw new Error('안전 등급 때문에 기준 이미지를 쓸 수 없어.');
    if (asset.state !== 'file') throw new Error('기준 이미지 파일을 찾을 수 없어.');
    return asset.file;
  };
  if (preset.kind === 'codex') {
    const config = preset.codex;
    if (!config) throw new Error('Codex 프리셋 설정을 찾을 수 없어.');
    const size = config.sizes.find((entry) => entry.label === args.size) ?? config.sizes[0];
    const useReference = !options.omitReference && (options.forceReference || config.characterReference === 'reference');
    let references: Array<{ role: 'reference'; label: string; data_url: string }> | undefined;
    if (useReference) {
      const file = reference();
      if (fs.statSync(file.path).size > CHAT_CODEX_REFERENCE_MAX_BYTES) throw new Error('Codex 기준 이미지는 10MB까지 쓸 수 있어.');
      const buffer = await fs.promises.readFile(file.path);
      references = [{ role: 'reference', label: 'Character reference', data_url: `data:${file.mimeType};base64,${buffer.toString('base64')}` }];
    }
    // Codex reads sentences: the fixed parts stay their own paragraphs instead of being joined as tags.
    const prompt = [config.promptPrefix, String(args.prompt ?? ''), config.promptSuffix].map((part) => part.trim()).filter(Boolean).join('\n\n');
    const payload: Record<string, unknown> = {
      prompt,
      model: config.model || undefined,
      negative_prompt: config.negativePrompt || undefined,
      operation: 'generate',
      size: `${size.width}x${size.height}`,
      count: 1,
      references,
    };
    return { service_type: 'codex' as const, request_payload: payload, request_summary: summary };
  }
  if (preset.kind === 'image_api') {
    const config = preset.imageApi;
    if (!config) throw new Error('이미지 API 프리셋 설정을 찾을 수 없어.');
    const useReference = !options.omitReference && (options.forceReference || config.characterReference === 'reference');
    let references: Array<{ label: string; data_url: string; source_composite_hash?: string }> | undefined;
    if (useReference) {
      const file = reference();
      if (fs.statSync(file.path).size > CHAT_CODEX_REFERENCE_MAX_BYTES) throw new Error('기준 이미지는 10MB까지 쓸 수 있어.');
      const buffer = await fs.promises.readFile(file.path);
      references = [{ label: 'Character reference', data_url: `data:${file.mimeType};base64,${buffer.toString('base64')}`, source_composite_hash: profile!.referenceHash! }];
    }
    // Natural-language prompts, as for Codex: the fixed parts stay their own paragraphs.
    const prompt = [config.promptPrefix, String(args.prompt ?? ''), config.promptSuffix].map((part) => part.trim()).filter(Boolean).join('\n\n');
    const payload: Record<string, unknown> = { provider: config.provider, model: config.model || undefined, prompt, ...config.options, references };
    return { service_type: 'image_api' as const, request_payload: payload, request_summary: summary };
  }
  if (preset.kind === 'nai') {
    const config = preset.nai;
    if (!config) throw new Error('NAI 프리셋 설정을 찾을 수 없어.');
    const size = config.sizes.find((entry) => entry.label === args.size) ?? config.sizes[0];
    const referenceMode = options.omitReference ? 'none' : options.forceReference && config.characterReference === 'none' ? 'replace' : config.characterReference;
    let characterRefs = options.omitReference ? [] : config.characterRefs;
    if (referenceMode !== 'none') {
      const file = reference();
      if (fs.statSync(file.path).size > CHAT_NAI_REFERENCE_MAX_BYTES) throw new Error('NAI 기준 이미지는 4MB까지 쓸 수 있어.');
      const buffer = await fs.promises.readFile(file.path);
      if (buffer.length > CHAT_NAI_REFERENCE_MAX_BYTES) throw new Error('NAI 기준 이미지는 4MB까지 쓸 수 있어.');
      const item = { image: `data:${file.mimeType};base64,${buffer.toString('base64')}`, type: 'character' as const, strength: 0.6, fidelity: 1 };
      characterRefs = referenceMode === 'append' ? [...characterRefs, item] : [item];
    }
    // Characters the chat model wrote replace the preset's fixed ones; positions count only when it gave some.
    const written = Array.isArray(args.characters) && args.characters.length > 0 ? args.characters as Array<Record<string, unknown>> : null;
    const characters = written
      ? written.map((entry) => ({ prompt: String(entry.prompt ?? ''), uc: String(entry.uc ?? ''), center_x: typeof entry.center_x === 'number' ? entry.center_x : 0.5, center_y: typeof entry.center_y === 'number' ? entry.center_y : 0.5 }))
      : config.characters;
    const payload: Record<string, unknown> = {
      prompt: joinPrompt([config.promptPrefix, String(args.prompt ?? ''), config.promptSuffix]),
      negative_prompt: config.negativePrompt || undefined,
      model: config.model,
      action: 'generate',
      sampler: config.sampler,
      noise_schedule: config.noiseSchedule,
      width: size.width,
      height: size.height,
      steps: config.steps,
      scale: config.scale,
      n_samples: 1,
      use_coords: written ? written.some((entry) => entry.center_x !== undefined || entry.center_y !== undefined) : config.useCoords,
      characters: characters.length > 0 ? characters : undefined,
      vibes: config.vibes.length > 0 ? config.vibes : undefined,
      character_refs: characterRefs.length > 0 ? characterRefs : undefined,
      variety_plus: config.varietyPlus,
      transparent_background: config.transparentBackground,
    };
    if (referenceMode !== 'none' && Buffer.byteLength(JSON.stringify(payload)) > CHAT_NAI_PAYLOAD_MAX_BYTES) throw new Error('NAI 기준 이미지가 포함된 작업 입력은 8MB까지 쓸 수 있어.');
    return { service_type: 'novelai' as const, request_payload: payload, request_summary: summary };
  }
  const config = preset.comfyui;
  if (!config) throw new Error('ComfyUI 프리셋 설정을 찾을 수 없어.');
  // Character assets also find the image field on their own when the workflow has only one; chat tools use the chosen one.
  let referenceField = config.referenceField;
  if (options.forceReference) {
    const { workflow, problem } = resolvePresetWorkflow(config);
    if (!workflow) throw new Error(problem ?? '워크플로를 찾을 수 없어.');
    referenceField = comfyAssetFields(config, parseMcpMarkedFields(workflow)).referenceField;
  }
  const supplied: Record<string, unknown> = {};
  for (const id of config.exposedFieldIds) if (id !== referenceField && args[id] !== undefined) supplied[id] = args[id];
  const inputs = { ...config.fixedInputs, ...supplied };
  if (options.forceReference && !options.omitReference && !referenceField) throw new Error('이 워크플로에는 기준 이미지를 받을 이미지 필드가 없어.');
  if (options.omitReference && referenceField) delete inputs[referenceField];
  if (referenceField && !options.omitReference) {
    const { workflow, problem } = resolvePresetWorkflow(config);
    if (!workflow) throw new Error(problem ?? '워크플로를 찾을 수 없어.');
    if (!parseMcpMarkedFields(workflow).some((field) => field.id === referenceField && field.type === 'image')) throw new Error('기준 이미지 필드가 변경됐어. 프리셋을 다시 저장해줘.');
    reference();
    inputs[referenceField] = { composite_hash: profile!.referenceHash };
  }
  return { service_type: 'comfyui' as const, workflow_id: config.workflowId, server_id: config.serverId ?? undefined, server_tag: config.serverTag ?? undefined, inputs, request_summary: summary };
}

