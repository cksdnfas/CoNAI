import { type GraphWorkflowNode } from '../../types/moduleGraph'
import {
  resolveSystemOperationKey,
  type ExecutionContext,
  type ParsedModuleDefinition,
} from './shared'
import {
  executeConstantAudioNode,
  executeConstantBooleanNode,
  executeConstantImageNode,
  executeConstantJsonNode,
  executeConstantNumberNode,
  executeConstantPromptNode,
  executeConstantTextNode,
  executeConstantVideoNode,
} from './system-constant-operations'
import { executeRandomTextChoiceNode, executeRegexTextTransformNode, executeTextMergeNode, executeWildcardTransformNode } from './system-text-operations'
import { executeCallLlmNode } from './system-llm-operations'
import { executeLoadLlmPresetNode } from './system-llm-preset-operations'
import {
  executeFindSimilarImages,
  executeExtractArtistFromImage,
  executeExtractTagsFromImage,
} from './system-image-analysis-operations'
import { executeRandomPromptFromGroup } from './system-prompt-operations'
import { executeFinalResultNode } from './system-result-operations'
import {
  executeLoadImageFromReference,
  executeLoadPromptFromReference,
  executeRandomImageFromLibrary,
  executeRandomVideoFromLibrary,
} from './system-reference-operations'
import { executeCodexImageGenerationNode } from './system-codex-operations'
import { executeImageApiGenerationNode } from './system-image-api-operations'
import { executeNaiImageGenerationNode } from './execute-nai'
import { executeCallCodexMessageNode } from './system-codex-message-operations'
import { executeJsonExtractNode } from './system-json-operations'
import {
  executeApiRequestNode,
  executeBase64DecodeNode,
  executeBase64EncodeNode,
} from './system-api-operations'
import { executeLoadArtStyleNode, executeLoadCharacterSettingNode } from './system-asset-operations'
import { executeAddToGroupNode, executeGroupImagesNode, executeLibrarySearchNode } from './system-library-operations'
import { CHAT_NODE_HANDLERS } from './system-chat-node-handlers'
import { executeCoalesceNode, executeJsonBuildNode, executeLogicSwitchNode, executeMathNode, executeTextTemplateNode } from './system-data-operations'
import { LLM_NODE_HANDLERS } from './system-llm-node-handlers'
import { executeReadRuntimeStatusNode } from './system-runtime-operations'
import { executeWorkflowCallNode, executeWorkflowLoopNode } from './system-workflow-call-operations'
import { executeAudioEditNode, executeAudioOrderNode } from './system-audio-operations'
import { executeAiEraseNode, executeImageResizeNode, executeVideoConcatNode, executeVideoFrameNode, executeVideoTrimNode } from './system-media-edit-operations'
import type { SystemOperationHandler } from './system-operation-handler'
import {
  executeLogicAndNode,
  executeLogicCompareNode,
  executeLogicConditionSelectNode,
  executeLogicIfBranchNode,
  executeLogicNotNode,
  executeLogicOrNode,
  executeLogicTextMatchNode,
  executeLogicValuePresenceNode,
  executeWorkflowStopNode,
} from './system-logic-operations'

const SYSTEM_OPERATION_HANDLERS: Record<string, SystemOperationHandler> = {
  'system.constant_text': executeConstantTextNode,
  'system.constant_prompt': executeConstantPromptNode,
  'system.constant_json': executeConstantJsonNode,
  'system.constant_image': executeConstantImageNode,
  'system.constant_video': executeConstantVideoNode,
  'system.constant_audio': executeConstantAudioNode,
  'system.constant_number': executeConstantNumberNode,
  'system.constant_boolean': executeConstantBooleanNode,
  'system.regex_text_transform': executeRegexTextTransformNode,
  'system.json_extract': executeJsonExtractNode,
  'system.api_request': executeApiRequestNode,
  'system.base64_encode': executeBase64EncodeNode,
  'system.base64_decode': executeBase64DecodeNode,
  'system.merge_text': executeTextMergeNode,
  'system.random_text_choice': executeRandomTextChoiceNode,
  'system.apply_wildcards': executeWildcardTransformNode,
  'system.random_prompt_from_group': executeRandomPromptFromGroup,
  'system.load_llm_preset': executeLoadLlmPresetNode,
  'system.call_llm': executeCallLlmNode,
  'system.call_codex_message': executeCallCodexMessageNode,
  'system.generate_image_nai': executeNaiImageGenerationNode,
  'system.generate_image_codex': executeCodexImageGenerationNode,
  'system.generate_image_api': executeImageApiGenerationNode,
  'system.find_similar_images': executeFindSimilarImages,
  'system.load_prompt_from_reference': executeLoadPromptFromReference,
  'system.load_image_from_reference': executeLoadImageFromReference,
  'system.random_image_from_library': executeRandomImageFromLibrary,
  'system.random_video_from_library': executeRandomVideoFromLibrary,
  'system.library_search': executeLibrarySearchNode,
  'system.group_images': executeGroupImagesNode,
  'system.add_to_group': executeAddToGroupNode,
  'system.load_character_setting': executeLoadCharacterSettingNode,
  'system.load_art_style': executeLoadArtStyleNode,
  'system.extract_tags_from_image': executeExtractTagsFromImage,
  'system.extract_artist_from_image': executeExtractArtistFromImage,
  'system.logic_and': executeLogicAndNode,
  'system.logic_or': executeLogicOrNode,
  'system.logic_not': executeLogicNotNode,
  'system.logic_compare': executeLogicCompareNode,
  'system.logic_text_match': executeLogicTextMatchNode,
  'system.logic_value_presence': executeLogicValuePresenceNode,
  'system.logic_condition_select': executeLogicConditionSelectNode,
  'system.logic_if_branch': executeLogicIfBranchNode,
  'system.workflow_stop': executeWorkflowStopNode,
  'system.logic_switch': executeLogicSwitchNode,
  'system.coalesce': executeCoalesceNode,
  'system.text_template': executeTextTemplateNode,
  'system.json_build': executeJsonBuildNode,
  'system.math': executeMathNode,
  'system.workflow_call': executeWorkflowCallNode,
  'system.workflow_loop': executeWorkflowLoopNode,
  'system.audio_order': executeAudioOrderNode,
  'system.audio_edit': executeAudioEditNode,
  'system.final_result': executeFinalResultNode,
  'system.video_frame': executeVideoFrameNode,
  'system.image_resize': executeImageResizeNode,
  'system.video_trim': executeVideoTrimNode,
  'system.video_concat': executeVideoConcatNode,
  'system.ai_erase': executeAiEraseNode,
  ...LLM_NODE_HANDLERS,
  ...CHAT_NODE_HANDLERS,
  'system.read_runtime_status': executeReadRuntimeStatusNode,
}

/** List the built-in system operation keys that the workflow executor can run. */
export function getSupportedSystemOperationKeys() {
  return Object.keys(SYSTEM_OPERATION_HANDLERS)
}

/** Execute a CoNAI system-native module node through a stable operation key. */
export async function executeSystemModule(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  const operationKey = resolveSystemOperationKey(moduleDefinition)

  if (!operationKey) {
    throw new Error(`System module ${moduleDefinition.name} is missing operation_key`)
  }

  const executeOperation = SYSTEM_OPERATION_HANDLERS[operationKey]
  if (!executeOperation) {
    throw new Error(`System module operation not implemented yet: ${operationKey}`)
  }

  await executeOperation(context, node, moduleDefinition, resolvedInputs)
}
