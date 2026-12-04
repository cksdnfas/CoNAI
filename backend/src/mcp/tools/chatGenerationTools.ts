import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { ChatGenerationPresetStore, presetUsesReference, type ChatGenerationPreset } from '../../services/codex-chat/chatGenerationPresets';
import { presetInputShape } from '../../services/codex-chat/chatGenerationInputs';
import { presetGuideText, writeEarlyPresetJob } from '../../services/codex-chat/chatGenerationPrompting';
import { queueChatGraphPresetRun } from '../../services/codex-chat/chatGraphPresetRuns';
import { ChatDeferredGenerationStore } from '../../services/codex-chat/chatDeferredGenerations';
import { requireActiveChatReply } from '../../services/codex-chat/chatReplyRegistry';
import { chatGenerationToolName, type McpRequestContext } from '../context';
import { enqueueMcpGenerationJob } from './generationJobTools';
import { ChatProfileStore } from '../../services/codex-chat/chatProfiles';
import { isContextToolAllowed, requireMcpToolAccess } from '../toolAccess';
import { requireRequesterRight } from '../../middleware/featureAccess';
import { errorResult, textResult } from '../toolResults';

import { buildChatGenerationPresetJob, CHAT_NAI_PAYLOAD_MAX_BYTES, joinPrompt } from '../../services/codex-chat/chatGenerationPayload';
export { buildChatGenerationPresetJob, CHAT_NAI_REFERENCE_MAX_BYTES, CHAT_NAI_PAYLOAD_MAX_BYTES } from '../../services/codex-chat/chatGenerationPayload';

/**
 * An inline preset's flag for pictures of the speaking character: the server puts the profile's appearance tags before
 * the scene, so the tags never sit in the model's context. Offered only to a speaker that has appearance tags.
 */
const SELF_FIELD = 'include_self';
const SELF_DESCRIPTION = 'Whether the speaking character appears. If true, saved appearance is added: write only pose, expression, action, changed clothing and setting, not usual looks.';

/** The speaker's appearance goes to the characters entries marked self, else (include_self) before the scene field. */
function withSpeakerAppearance(context: McpRequestContext, args: Record<string, unknown>, selfField: string | null) {
  const characters = Array.isArray(args.characters) ? args.characters as Array<Record<string, unknown>> : [];
  if (characters.some((entry) => entry.self === true)) {
    const appearance = speakerAppearance(context);
    return { ...args, characters: characters.map(({ self, ...entry }) => (self === true ? { ...entry, prompt: joinPrompt([appearance, String(entry.prompt ?? '')]) } : entry)) };
  }
  return selfField && args[SELF_FIELD] === true ? { ...args, [selfField]: joinPrompt([speakerAppearance(context), String(args[selfField] ?? '')]) } : args;
}

function speakerAppearance(context: McpRequestContext) {
  return context.chatContext ? ChatProfileStore.find(context.chatContext.profileId)?.appearance.trim() ?? '' : '';
}

function describe(preset: ChatGenerationPreset, body: string) {
  if (preset.kind === 'graph') return [
    `Run the workflow preset "${preset.name}"${preset.instruction ? `: ${preset.instruction}` : ''}.`,
    body,
    'Returns a queued run; fixed preset values apply. The app attaches its results when it finishes: continue your reply, do not wait or poll.',
  ].join(' ');
  return [
    `Generate an image with the preset "${preset.name}"${preset.instruction ? `: ${preset.instruction}` : ''}.`,
    body,
    'Returns a queued job; fixed preset settings apply. The app attaches the finished image: continue your reply, do not wait or poll.',
  ].join(' ');
}

/**
 * The preset's few lines of guide for the model filling the tool; they reach a running Codex session with the preset
 * signature. A linked guide document never comes here: its preset is written after the reply (ChatPresetPrompting).
 */
function withGuide(description: string, preset: ChatGenerationPreset) {
  const guide = presetGuideText(preset);
  return guide ? `${description}\n\nPrompt guide for this preset. Follow it when you fill the fields; where it differs from a field description or the general generation rules, the guide wins:\n${guide}` : description;
}

function generationProfile(context: McpRequestContext, toolName: string, args: Record<string, unknown>, reference: boolean) {
  requireMcpToolAccess(context, toolName, args);
  if (!reference) return null;
  requireRequesterRight(context.requester, 'read');
  return context.chatContext ? ChatProfileStore.find(context.chatContext.profileId, context.chatContext.threadId) : null;
}

/** `inline`: the chat model fills the preset's fields now, and the job is queued at once. */
function registerInlinePreset(server: McpServer, context: McpRequestContext, preset: ChatGenerationPreset, toolName: string, hasAppearance: boolean) {
  const { shape, fill, workflowName, problem, sceneField } = presetInputShape(preset, { self: hasAppearance, canSearch: isContextToolAllowed(context, 'search_custom_dropdown_items') });
  if (problem) {
    // Registered anyway so the model learns why instead of finding no generation tool at all.
    server.registerTool(toolName, { description: describe(preset, `Currently unavailable: ${problem}`), inputSchema: z.object({}) }, async () => errorResult(problem));
    return;
  }
  const reference = presetUsesReference(preset);
  const selfField = hasAppearance && sceneField && !(SELF_FIELD in shape) ? sceneField : null;
  const body = `${workflowName ? `${fill} Workflow "${workflowName}".` : fill}${selfField ? ` Also set ${SELF_FIELD}.` : ''}`;
  server.registerTool(
    toolName,
    { description: withGuide(describe(preset, body), preset), inputSchema: z.object(selfField ? { ...shape, [SELF_FIELD]: z.boolean().describe(SELF_DESCRIPTION) } : shape) },
    async (args: Record<string, unknown>) => {
      try {
        const profile = generationProfile(context, toolName, args, reference);
        if (preset.kind === 'graph') return textResult(queueChatGraphPresetRun(context, preset, withSpeakerAppearance(context, args, selfField)));
        return textResult(await enqueueMcpGenerationJob(context, await buildChatGenerationPresetJob(preset, withSpeakerAppearance(context, args, selfField), profile), toolName, preset.kind === 'nai' && reference ? { maxPayloadBytes: CHAT_NAI_PAYLOAD_MAX_BYTES } : {}));
      } catch (error) {
        return errorResult(`${preset.kind === 'graph' ? 'Workflow run' : 'Generation job'} error: ${(error as Error).message}`);
      }
    },
  );
}

/** `after`: the chat model only asks for a picture; its prompt is written from the finished reply (chatGenerationPrompting). */
function registerAfterPreset(server: McpServer, context: McpRequestContext, preset: ChatGenerationPreset, toolName: string) {
  const { problem } = presetInputShape(preset);
  if (problem) {
    server.registerTool(toolName, { description: describe(preset, `Currently unavailable: ${problem}`), inputSchema: z.object({}) }, async () => errorResult(problem));
    return;
  }
  server.registerTool(
    toolName,
    { description: `Request a picture with preset "${preset.name}"${preset.instruction ? `: ${preset.instruction}` : ''}; returns requested status. Generated from your finished reply and attached automatically. Once per moment; continue writing without waiting or polling. Never describe the picture or claim it is finished.`, inputSchema: z.object({ focus: z.string().max(500).optional().describe('Which moment of your reply to show, if not obvious.') }) },
    async (args: Record<string, unknown>) => {
      try {
        requireMcpToolAccess(context, toolName, args);
        requireActiveChatReply(context.chatContext);
        ChatDeferredGenerationStore.add(context, preset.id, toolName, typeof args.focus === 'string' ? args.focus.trim() : '');
        return textResult({ status: 'requested', note: 'The picture will be made from your finished reply. Continue the reply.' });
      } catch (error) {
        return errorResult(`Generation request error: ${(error as Error).message}`);
      }
    },
  );
}

/** `early`: the chat model describes the moment; a call of its own writes the prompt with the guide now, and the job is queued at once. */
function registerEarlyPreset(server: McpServer, context: McpRequestContext, preset: ChatGenerationPreset, toolName: string) {
  const { problem } = presetInputShape(preset);
  if (problem) {
    server.registerTool(toolName, { description: describe(preset, `Currently unavailable: ${problem}`), inputSchema: z.object({}) }, async () => errorResult(problem));
    return;
  }
  server.registerTool(
    toolName,
    { description: describe(preset, 'Describe the moment in scene; the prompt is written from it and the conversation so far.'), inputSchema: z.object({ scene: z.string().trim().min(1).max(2000).describe('The moment to show, in plain words: who is in it, pose, action, expression, clothing, place, time and mood.') }) },
    async (args: Record<string, unknown>) => {
      try {
        generationProfile(context, toolName, args, presetUsesReference(preset));
        return textResult(await writeEarlyPresetJob(context, preset, toolName, String(args.scene ?? '').trim()));
      } catch (error) {
        return errorResult(`Generation job error: ${(error as Error).message}`);
      }
    },
  );
}

/** One `generate_image` tool per generation preset the chat profile links; nothing without presets. */
export function registerChatGenerationTools(server: McpServer, context: McpRequestContext): void {
  const ids = context.generationPresetIds ?? [];
  if (ids.length === 0) return;
  const presets = ChatGenerationPresetStore.resolve(ids);
  const hasAppearance = presets.some((preset) => preset.prompting.timing === 'inline') && Boolean(speakerAppearance(context));
  presets.forEach((preset, index) => {
    const toolName = chatGenerationToolName(index);
    // A workflow preset has no prompt writer of its own: the chat model fills its run inputs.
    if (preset.kind === 'graph') registerInlinePreset(server, context, preset, toolName, hasAppearance);
    else if (preset.prompting.timing === 'after') registerAfterPreset(server, context, preset, toolName);
    else if (preset.prompting.timing === 'early') registerEarlyPreset(server, context, preset, toolName);
    else registerInlinePreset(server, context, preset, toolName, hasAppearance);
  });
}
