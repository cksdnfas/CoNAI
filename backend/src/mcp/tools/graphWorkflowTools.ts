import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { GraphExecutionModel, parseGraphExecutionOutputs } from '../../models/GraphExecution'
import { GraphWorkflowModel } from '../../models/GraphWorkflow'
import { GraphWorkflowExecutionQueue } from '../../services/graphWorkflowExecutionQueue'
import { decorateGraphExecutionRecord } from '../../services/graphWorkflowViewService'
import type { GraphWorkflowDocument, GraphWorkflowExposedInput, ModuleSelectOption } from '../../types/moduleGraph'
import { isChatMcpSource, resolveMcpInlineWaitMs, type McpRequestContext } from '../context'
import { buildIdempotencyRequestHash, resolveIdempotencyScope } from './generationJobTools'
import { ModuleDefinitionModel } from '../../models/ModuleDefinition'
import { parseModuleDefinition, resolveSystemOperationKey } from '../../services/graph-workflow-executor/shared'
import { McpArtifactService } from '../../services/mcpArtifactService'
import { MediaMetadataModel } from '../../models/Image/MediaMetadataModel'
import { ImageSafetyService } from '../../services/imageSafetyService'
import { mediaWithinContextRating } from '../../services/codex-chat/chatContentRating'
import { mcpGroupPathSchema, resolveMcpTargetGroup } from './mcpTargetGroup'
import { errorResult, textResult } from '../toolResults'
import { assertRunnerInputsAllowed, normalizeGraphRunInputValues, validateGraphRunInputs } from '../../services/graph-workflow-executor/graphRunRules'
import { NODE_OPTION_SOURCES } from '../../services/graph-workflow-executor/node-option-sources'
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

/** Live choices shown per input with an `options_source` (model rows, characters…); the full list can be longer. */
const LIVE_OPTIONS_SHOWN = 40
type LiveOptions = { options: ModuleSelectOption[]; truncated: boolean; defaultOption: string | null }

/** The live choices of the inputs that pick from a list, read once per list as the node editor reads them. */
async function resolveLiveInputOptions(inputs: GraphWorkflowExposedInput[], accountId: number | null) {
  const sources = [...new Set(inputs.flatMap((input) => input.options_source ? [input.options_source] : []))]
  return new Map(await Promise.all(sources.map(async (source): Promise<[string, LiveOptions]> => {
    const read = NODE_OPTION_SOURCES[source]
    const all = (read ? await Promise.resolve(read({ accountId })).catch(() => []) : []).filter((option) => !option.disabled)
    return [source, {
      options: all.slice(0, LIVE_OPTIONS_SHOWN).map((option) => (option.label === option.value ? option.value : { value: option.value, label: option.label.slice(0, 80) })),
      truncated: all.length > LIVE_OPTIONS_SHOWN,
      defaultOption: all.find((option) => option.is_default)?.value ?? null,
    }]
  })))
}

const REFERENCES_VALUE_FORMAT = '[{ "label"?: "...", "data_url": "<PNG/JPEG/WebP data URL>" | { "composite_hash": "<library image hash>" } }]'

function describeGraphInput(input: GraphWorkflowExposedInput, live?: LiveOptions) {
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
    options: live?.options.length ? live.options : input.options,
    ...(live?.truncated ? { options_truncated: true } : {}),
    // Empty picks the list's default (a provider's default model, the ★ row).
    ...(typeof live?.defaultOption === 'string' ? { default_option: live.defaultOption } : {}),
    ...(input.allow_custom_value ? { allow_custom_value: true } : {}),
    // Run inputs keep library images by reference; the executor loads the bytes.
    ...(input.data_type === 'image' || input.data_type === 'mask' ? { value_format: '{ "composite_hash": "<library image hash from search_images>" }' } : {}),
    ...(input.data_type === 'json' && input.port_key === 'references' ? { value_format: REFERENCES_VALUE_FORMAT } : {}),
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

/** The enabled final-result nodes: where a run's outputs come from, with the group path a node fixes for its results. */
function describeFinalResultNodes(graph: GraphWorkflowDocument) {
  const finalModuleIds = new Set(ModuleDefinitionModel.findByIds([...new Set(graph.nodes.map((node) => node.module_id))])
    .filter((module) => module.engine_type === 'system' && resolveSystemOperationKey(parseModuleDefinition(module)) === 'system.final_result')
    .map((module) => module.id))
  const fedAtRun = (nodeId: string) => graph.edges.some((edge) => edge.target_node_id === nodeId && edge.target_port_key === 'group_path')
    || (graph.metadata?.exposed_inputs ?? []).some((input) => input.node_id === nodeId && input.port_key === 'group_path')
  return graph.nodes.filter((node) => node.disabled !== true && finalModuleIds.has(node.module_id)).map((node) => {
    const path = node.input_values?.group_path
    const fixedGroupPath = typeof path === 'string' && path.trim() && !fedAtRun(node.id) ? path.trim() : null
    return { node_id: node.id, label: node.label ?? null, ...(fixedGroupPath ? { group_path: fixedGroupPath } : {}) }
  })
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
      // A history-backed result is served through its history row, which does not wait for library postprocessing.
      const download = canDownload
        ? await (output.history_id
          ? McpArtifactService.createHistoryDescriptor(output.history_id, context.baseUrl as string, context.requester)
          : McpArtifactService.createMediaDescriptor(hash, context.baseUrl as string, context.requester)).catch(() => null)
        : null
      return download ? { ...output, download } : output
    })),
  }
}

export function registerGraphWorkflowTools(server: McpServer, context: McpRequestContext): void {
  server.registerTool(
    'list_graph_workflows',
    { description: 'List module-graph workflows (/generation?tab=workflows), not ComfyUI list_workflows. Inputs: get_graph_workflow_details.', inputSchema: z.object({
      active_only: z.boolean().default(false).describe('Show only active graph workflows'),
      query: z.string().trim().min(1).max(200).optional().describe('Case-insensitive text matched against name or description'),
      folder_id: z.number().int().positive().optional().describe('Only workflows directly in this workflow folder'),
    }) },
    async ({ active_only, query, folder_id }) => {
      try {
        const workflows = folder_id === undefined ? GraphWorkflowModel.findAllSummaries(active_only) : GraphWorkflowModel.findSummariesByFolderIds([folder_id], active_only)
        const needle = query?.toLowerCase()
        return textResult(needle ? workflows.filter((workflow) => `${workflow.name}\n${workflow.description ?? ''}`.toLowerCase().includes(needle)) : workflows)
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`)
      }
    },
  )

  server.registerTool(
    'get_graph_workflow_details',
    { description: 'Get a module-graph workflow\'s run input schema, defaults and invocation template. Image/mask value_format uses library hash references. If missing, select an ID from list_graph_workflows.', inputSchema: z.object({ workflow_id: z.number().int().describe('Graph workflow ID') }) },
    async ({ workflow_id }) => {
      try {
        const workflow = GraphWorkflowModel.findById(workflow_id)
        if (!workflow) throw new Error(`Graph workflow ${workflow_id} not found`)
        const graph = parseGraphDocument(workflow.graph_json)
        const exposedInputs = (graph.metadata?.exposed_inputs ?? []).map((input) => withStoredDefault(graph, input))
        const liveOptions = await resolveLiveInputOptions(exposedInputs, context.requester?.accountId ?? null)
        const inputSchema = exposedInputs.map((input) => describeGraphInput(input, input.options_source ? liveOptions.get(input.options_source) : undefined))
        const inputTemplate = createGraphInputTemplate(exposedInputs)
        return textResult({
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          version: workflow.version,
          is_active: workflow.is_active,
          input_schema: inputSchema,
          input_values_template: inputTemplate,
          final_result_nodes: describeFinalResultNodes(graph),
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

  const chatSource = isChatMcpSource(context.source)
  const executeSchema = z.object({
    workflow_id: z.number().int().describe('Graph workflow ID'),
    input_values: z.record(z.string(), z.unknown()).default({}).describe('Values keyed by exposed input ID; omitted inputs use defaults. Image/mask values must be {composite_hash: "library hash"}, never files or data URLs.'),
    group_id: z.number().int().positive().optional().describe('Default image group for final results. A final-result node with its own group path overrides it.'),
    group_path: mcpGroupPathSchema,
    idempotency_key: z.string().trim().min(1).max(200).optional().describe('Retry key: the same key with the same request returns the earlier run instead of queuing another; a different request with it is refused.'),
    wait_seconds: z.number().min(0).max(120).optional().describe('Seconds to wait for the run to finish (default 60, max 120); 0 returns at once.'),
  })
  server.registerTool(
    'execute_graph_workflow',
    {
      description: chatSource
        ? 'Queue a graph workflow run and return at once with graph_execution_id. What its final-result nodes produce attaches to your reply automatically when it finishes: do not poll or wait. On input errors, read get_graph_workflow_details and correct values before retrying.'
        : 'Run a graph workflow on the graph run queue and wait up to wait_seconds (default 60; 0 returns at once); returns graph_execution_id, execution status and outputs (what its final-result nodes produced: library media by composite_hash, text and numbers inline). If still queued or running, poll get_graph_workflow_execution with graph_execution_id. Pass idempotency_key to retry safely. On input errors, read get_graph_workflow_details and correct values before retrying.',
      // A chat never waits: its reply shows the results when the run ends.
      inputSchema: (chatSource ? executeSchema.omit({ wait_seconds: true }) : executeSchema) as typeof executeSchema,
    },
    async ({ workflow_id, input_values, group_id, group_path, idempotency_key, wait_seconds }) => {
      try {
        const workflow = GraphWorkflowModel.findById(workflow_id)
        if (!workflow) throw new Error(`Graph workflow ${workflow_id} not found`)
        if (!workflow.is_active) throw new Error(`Graph workflow ${workflow_id} is inactive`)
        const graph = parseGraphDocument(workflow.graph_json)
        // A value keyed by an input's older node_id:port_key counts as its own key for every check below.
        const inputValues = normalizeGraphRunInputValues(graph.metadata?.exposed_inputs ?? [], input_values as Record<string, unknown>)
        const runtimeInputs = validateGraphRunInputs(graph.metadata?.exposed_inputs ?? [], inputValues)
        validateGraphMediaInputs(graph, inputValues)
        assertRunnerInputsAllowed(graph, inputValues, context)
        const idempotencyScope = idempotency_key ? resolveIdempotencyScope(context) : undefined
        const existingIdempotent = idempotencyScope && idempotency_key
          ? GraphExecutionModel.findByIdempotencyKey(idempotencyScope, idempotency_key)
          : null
        const idempotencyRequestHash = idempotencyScope && idempotency_key
          ? buildIdempotencyRequestHash({ workflow_id, input_values: runtimeInputs, group_id: group_id ?? null, group_path: group_path ?? null })
          : undefined
        // A retry of a run already queued is not another run: skip role limit and avoid creating groups before idempotency checks.
        let outputGroupId: number | null = null
        if (!existingIdempotent) {
          const overLimit = checkWorkflowRoleQueueLimit({ ...graphRoleLimitInput(workflow, context.requester?.accountId ?? null, context.requester?.accountType ?? null), requestedCount: 1 })
          if (overLimit) throw new QueueRoleLimitError(overLimit)
          outputGroupId = resolveMcpTargetGroup(group_id, group_path) ?? null
        }
        const run = GraphWorkflowExecutionQueue.enqueue(workflow_id, runtimeInputs, undefined, false, {
          outputGroupId,
          requestedByAccountId: context.requester?.accountId ?? null,
          ...(idempotencyScope && idempotency_key ? {
            idempotencyScope,
            idempotencyKey: idempotency_key,
            idempotencyRequestHash,
          } : {}),
        })
        const waitMs = chatSource ? 0 : resolveMcpInlineWaitMs(context.source, wait_seconds)
        if (waitMs > 0) await waitForGraphRun(run.executionId, waitMs)
        const compactResult = await compactGraphExecution(run.executionId, context)
        return textResult({ graph_execution_id: run.executionId, ...('deduplicated' in run ? { deduplicated: true } : {}), ...compactResult })
      } catch (error) {
        return errorResult(`Graph workflow execution error: ${(error as Error).message}`)
      }
    },
  )

  server.registerTool(
    'cancel_graph_workflow_execution',
    { description: 'Cancel a queued or running graph workflow execution you started (graph_execution_id from execute_graph_workflow). A finished run cannot be cancelled.', inputSchema: z.object({ execution_id: z.number().int().positive().describe('Graph workflow execution ID') }) },
    async ({ execution_id }) => {
      try {
        const execution = GraphExecutionModel.findById(execution_id)
        if (!execution || !mayReadExecution(context, execution.requested_by_account_id ?? null)) throw new Error(`Graph workflow execution ${execution_id} not found`)
        return textResult({ execution_id, ...GraphWorkflowExecutionQueue.cancel(execution_id) })
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`)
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
