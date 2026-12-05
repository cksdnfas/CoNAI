import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { GraphExecutionModel, parseGraphExecutionOutputs } from '../../models/GraphExecution'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { decorateGraphExecutionRecord } from '../../services/graphWorkflowViewService'
import type { GraphWorkflowDocument, GraphWorkflowExposedInput } from '../../types/moduleGraph'
import { resolveMcpInlineWaitMs, type McpRequestContext } from '../context'
import { McpArtifactService } from '../../services/mcpArtifactService'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { ImageSafetyService } from '../../services/imageSafetyService'
import { mediaWithinContextRating } from '../../services/codex-chat/chatContentRating'
import { mcpGroupPathSchema, resolveMcpTargetGroup } from './mcpTargetGroup'
import { errorResult, textResult } from '../toolResults'
import { assertRunnerInputsAllowed, validateGraphRunInputs } from '../../services/graph-workflow-executor/graphRunRules'
import { isRequesterAdmin } from '../../middleware/featureAccess'
import { QueueRoleLimitError } from '../../services/generation-queue/queueEnqueue'
import { checkWorkflowRoleQueueLimit } from '../../services/generation-queue/queueRoleLimitPolicy'
import { graphRoleLimitInput } from '../../services/publicWorkflows'
import { validateGraphMediaInputs } from '../../routes/graph-workflows/run-handler'

function parseGraphDocument(graphJson: string): GraphWorkflowDocument {
  const parsed = JSON.parse(graphJson)
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.nodes) || !Array.isArray(parsed.edges)) {
    throw new Error('Graph workflow has invalid graph_json')
  }
  return parsed as GraphWorkflowDocument
}

function describeGraphInput(input: GraphWorkflowExposedInput) {
  return {
    id: input.id,
    label: input.label,
    description: input.description,
    data_type: input.data_type,
    ui_data_type: input.ui_data_type,
    required: input.required === true,
    placeholder: input.placeholder,
    has_default: input.default_value !== undefined,
    default_value: input.default_value,
    options: input.options,
    // Run inputs keep library images by reference; the executor loads the bytes.
    ...(input.data_type === 'image' || input.data_type === 'mask' ? { value_format: '{ "composite_hash": "<library image hash from search_images>" }' } : {}),
    source: {
      node_id: input.node_id,
      port_key: input.port_key,
      module_id: input.module_id,
      module_name: input.module_name,
    },
  }
}

/** The value the maker left in an input, as the run form shows it: the one saved on its node, else the declared default. */
function withStoredDefault(graph: GraphWorkflowDocument, input: GraphWorkflowExposedInput): GraphWorkflowExposedInput {
  return { ...input, default_value: graph.nodes.find((node) => node.id === input.node_id)?.input_values?.[input.port_key] ?? input.default_value }
}

// An input with no value is left out: a null would be a supplied value, which clears an optional input or fails a required one.
function createGraphInputTemplate(inputs: GraphWorkflowExposedInput[]) {
  return Object.fromEntries(inputs.flatMap(input => input.default_value === undefined ? [] : [[input.id, input.default_value]]))
}

const FINISHED_RUN_STATUSES = new Set(['completed', 'failed', 'cancelled'])
const RUN_POLL_MS = 1000

/** Wait for a queued run to finish, for at most the inline wait; a run gone from the table counts as finished. */
async function waitForGraphRun(executionId: number, budgetMs: number) {
  const deadline = Date.now() + budgetMs
  while (!FINISHED_RUN_STATUSES.has(GraphExecutionModel.findById(executionId)?.status ?? 'completed') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, RUN_POLL_MS))
  }
}

/** A run is its runner's: an account sees its own (an administrator all), an HTTP key only the runs keys started. */
function mayReadExecution(context: McpRequestContext, ownerAccountId: number | null) {
  if (context.requester) return isRequesterAdmin(context.requester) || (ownerAccountId !== null && ownerAccountId === context.requester.accountId)
  return context.keyGroup === undefined || ownerAccountId === null
}

async function compactGraphExecution(executionId: number, context: McpRequestContext) {
  const execution = GraphExecutionModel.findById(executionId)
  if (!execution || !mayReadExecution(context, execution.requested_by_account_id ?? null)) return null
  const decorated = decorateGraphExecutionRecord(execution)
  return {
    execution: {
      id: decorated.id,
      graph_workflow_id: decorated.graph_workflow_id,
      graph_version: decorated.graph_version,
      status: decorated.status,
      trigger_type: decorated.trigger_type,
      started_at: decorated.started_at,
      completed_at: decorated.completed_at,
      failed_node_id: decorated.failed_node_id,
      error_message: decorated.error_message,
      queue_position: decorated.queue_position,
      cancel_requested: decorated.cancel_requested,
      created_date: decorated.created_date,
      updated_date: decorated.updated_date,
    },
    // What the final-result nodes produced. Library media carries a download descriptor when this caller may fetch it.
    outputs: await Promise.all(parseGraphExecutionOutputs(execution.outputs).map(async (output) => {
      const hash = output.composite_hash
      const metadata = hash ? MediaMetadataModel.findByHash(hash) : null
      const canDownload = hash && context.baseUrl && metadata && !ImageSafetyService.isHidden(metadata.rating_score)
        && await mediaWithinContextRating(context, hash)
      const download = canDownload
        ? await McpArtifactService.createMediaDescriptor(hash, context.baseUrl as string, context.requester).catch(() => null)
        : null
      return download ? { ...output, download } : output
    })),
  }
}

export function registerGraphWorkflowTools(server: McpServer, context: McpRequestContext): void {
  server.registerTool(
    'list_graph_workflows',
    { description: 'List user-built workflows from the /generation?tab=workflows workspace.', inputSchema: z.object({ active_only: z.boolean().default(false).describe('Show only active graph workflows') }) },
    async ({ active_only }) => {
      try {
        return textResult(GraphWorkflowModel.findAllSummaries(active_only))
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`)
      }
    },
  )

  server.registerTool(
    'get_graph_workflow_details',
    { description: 'Get a graph workflow\'s exposed input schema, defaults and invocation template. Image/mask value_format uses library hash references. If missing, select an ID from list_graph_workflows.', inputSchema: z.object({ workflow_id: z.number().int().describe('Graph workflow ID') }) },
    async ({ workflow_id }) => {
      try {
        const workflow = GraphWorkflowModel.findById(workflow_id)
        if (!workflow) throw new Error(`Graph workflow ${workflow_id} not found`)
        const graph = parseGraphDocument(workflow.graph_json)
        const exposedInputs = (graph.metadata?.exposed_inputs ?? []).map((input) => withStoredDefault(graph, input))
        const inputSchema = exposedInputs.map(describeGraphInput)
        const inputTemplate = createGraphInputTemplate(exposedInputs)
        return textResult({
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          version: workflow.version,
          is_active: workflow.is_active,
          input_schema: inputSchema,
          input_values_template: inputTemplate,
          invocation: {
            tool: 'execute_graph_workflow',
            arguments: { workflow_id: workflow.id, input_values: inputTemplate },
          },
        })
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`)
      }
    },
  )

  server.registerTool(
    'execute_graph_workflow',
    { description: 'Run a graph workflow on the graph run queue and wait up to 60 seconds; returns execution status and outputs (what its final-result nodes produced: library media by composite_hash, text and numbers inline). If still queued or running, poll get_graph_workflow_execution with execution.id. On input errors, read get_graph_workflow_details and correct values before retrying.', inputSchema: z.object({
      workflow_id: z.number().int().describe('Graph workflow ID'),
      input_values: z.record(z.string(), z.unknown()).default({}).describe('Values keyed by exposed input ID; omitted inputs use defaults. Image/mask values must be {composite_hash: "library hash"}, never files or data URLs.'),
      group_id: z.number().int().positive().optional().describe('Default image group for final results. A final-result node with its own group path overrides it.'),
      group_path: mcpGroupPathSchema,
    }) },
    async ({ workflow_id, input_values, group_id, group_path }) => {
      try {
        const workflow = GraphWorkflowModel.findById(workflow_id)
        if (!workflow) throw new Error(`Graph workflow ${workflow_id} not found`)
        if (!workflow.is_active) throw new Error(`Graph workflow ${workflow_id} is inactive`)
        const graph = parseGraphDocument(workflow.graph_json)
        const runtimeInputs = validateGraphRunInputs(graph.metadata?.exposed_inputs ?? [], input_values as Record<string, unknown>)
        validateGraphMediaInputs(graph, input_values as Record<string, unknown>)
        assertRunnerInputsAllowed(graph, input_values as Record<string, unknown>, context)
        const overLimit = checkWorkflowRoleQueueLimit({ ...graphRoleLimitInput(workflow, context.requester?.accountId ?? null, context.requester?.accountType ?? null), requestedCount: 1 })
        if (overLimit) throw new QueueRoleLimitError(overLimit)
        const outputGroupId = resolveMcpTargetGroup(group_id, group_path)
        const run = GraphWorkflowExecutionQueue.enqueue(workflow_id, runtimeInputs, undefined, false, { outputGroupId: outputGroupId ?? null, requestedByAccountId: context.requester?.accountId ?? null })
        await waitForGraphRun(run.executionId, resolveMcpInlineWaitMs(context.source, undefined))
        const compactResult = await compactGraphExecution(run.executionId, context)
        return textResult(compactResult)
      } catch (error) {
        return errorResult(`Graph workflow execution error: ${(error as Error).message}`)
      }
    },
  )

  server.registerTool(
    'get_graph_workflow_execution',
    { description: 'Get graph execution status and outputs (what its final-result nodes produced). If missing, verify the execution_id returned by execute_graph_workflow.', inputSchema: z.object({ execution_id: z.number().int().describe('Graph workflow execution ID') }) },
    async ({ execution_id }) => {
      try {
        const result = await compactGraphExecution(execution_id, context)
        if (!result) throw new Error(`Graph workflow execution ${execution_id} not found`)
        return textResult(result)
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`)
      }
    },
  )
}
