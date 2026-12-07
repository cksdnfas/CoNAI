import type { McpServer } from '@modelcontextprotocol/server'
import { promptResourceProposalSchema, proposePromptResource } from '../../services/codex-chat/chatPromptResourceProposals'
import type { McpRequestContext } from '../context'
import { errorResult, textResult } from '../toolResults'

/** Saved prompts, presets and wildcards changed from a chat with no screen open: a review card the user applies. */
export function registerPromptResourceProposalTools(server: McpServer, context: McpRequestContext): void {
  if (!context.chatContext) return
  server.registerTool('propose_prompt_resource', {
    description: 'Propose creating, changing or deleting a saved prompt, prompt preset or wildcard as a review card; nothing is saved until the user applies it, with the same checks and permissions as the prompt screen. Read current values first (search_prompts, list_prompt_presets, search_wildcards). On a connected prompt screen prefer its page actions.',
    inputSchema: promptResourceProposalSchema,
  }, async (args) => {
    try {
      const proposal = proposePromptResource(context.chatContext!, context.requester, args)
      return textResult({ proposalId: proposal.id, note: 'The card is shown to the user; nothing changes until they apply it.' }, { structuredContent: { proposal } })
    } catch (error) {
      return errorResult(error)
    }
  })
}
