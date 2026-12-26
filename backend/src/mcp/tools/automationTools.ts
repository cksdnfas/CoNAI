import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { automationProposalSchema, chatRoutineSummaries, proposeAutomation, workflowScheduleSummaries } from '../../services/codex-chat/chatAutomationProposals'
import type { McpRequestContext } from '../context'
import { errorResult, textResult } from '../toolResults'

/** Workflow autoruns (예약) and chat routines without a screen: reads at once, changes as review cards. */
export function registerAutomationTools(server: McpServer, context: McpRequestContext): void {
  server.registerTool('list_workflow_schedules', {
    description: 'List workflow autoruns (예약): status, timing, next run, input values, revision and workflow_version (the values propose_automation binds to). At most 200.',
    inputSchema: z.object({ workflow_id: z.number().int().positive().optional().describe('Only this graph workflow\'s schedules') }),
  }, async ({ workflow_id }) => {
    try { return textResult(workflowScheduleSummaries(workflow_id)) } catch (error) { return errorResult(error) }
  })
  server.registerTool('list_chat_routines', {
    description: 'Admin chat routines with revision for propose_automation. Array in ascending id order, up to 50. On 50 rows or truncated output, continue with after = last complete id. List messages are previews. Use id alone for the full instruction. Propose only changed fields.',
    inputSchema: z.object({
      after: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      id: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    }).strict().refine(({ after, id }) => after === undefined || id === undefined, 'Use after or id, not both.'),
  }, async (args) => {
    try { return textResult(chatRoutineSummaries(args)) } catch (error) { return errorResult(error) }
  })
  if (!context.chatContext) return
  server.registerTool('propose_automation', {
    description: 'Propose a workflow autorun change (create, update, pause, resume, delete) or a chat routine change (create, update, toggle, delete, run_now; administrators) as a review card; nothing changes until the user applies it, with the same checks and permissions as the reservations tab and routine editor. List first (list_workflow_schedules, list_chat_routines) and pass the listed revision as expected_revision.',
    inputSchema: automationProposalSchema,
  }, async (args) => {
    try {
      const proposal = proposeAutomation(context.chatContext!, context.requester, args)
      return textResult({ proposalId: proposal.id, note: 'The card is shown to the user; nothing changes until they apply it.' }, { structuredContent: { proposal } })
    } catch (error) {
      return errorResult(error)
    }
  })
}
