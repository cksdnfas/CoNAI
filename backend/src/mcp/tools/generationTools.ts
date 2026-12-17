import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { WorkflowModel } from '../../models/Workflow';
import { ComfyUIServerModel } from '../../models/ComfyUIServer';
import { GenerationHistoryService } from '../../services/generationHistoryService';
import { HistoryCommandService } from '../../services/historyCommandService';
import type { ComfyUIServerRecord } from '../../types/comfyuiServer';
import type { WorkflowRecord } from '../../types/workflow';
import { registerNovelAiGenerationTools } from './generationNovelAiTools';
import { cleanupMcpComfyTempFile, processMcpComfyOutput } from './mcpComfyOutputService';
import { mcpGroupPathSchema, resolveMcpTargetGroup } from './mcpTargetGroup';
import {
  createMcpWorkflowInputTemplate,
  describeMcpMarkedField,
  parseMcpMarkedFields,
  prepareMcpComfyWorkflow,
  resolveMcpComfyServer,
} from '../../services/comfyui/comfyWorkflowInputs';
import type { McpRequestContext } from '../context';
import { registerGenerationJobTools } from './generationJobTools';
import { McpArtifactService } from '../../services/mcpArtifactService';
import { historyWithinContextRating } from '../../services/codex-chat/chatContentRating';
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository';
import { resolveRequestBodyLimitsMb } from '../../middleware/requestBodyLimits';
import { getMcpGenerationRoutingOptions, getMcpGenerationRoutingRules } from '../../services/generation-queue/generationJobRouting';
import { requesterHasRight } from '../../middleware/featureAccess';
import { isChatMcpSource } from '../context';
import { COMFY_SEED_RULE } from '../../services/comfyui/seedControl';
import { checkComfyWorkflowOnServers } from '../../services/comfyui/workflowServerCheck';
import { visibleWorkflowFields } from '../../services/workflowHiddenFieldPolicy';
import { ComfyUiWorkflowConversionError, describeComfyUiWorkflowConversionFailure, resolveApiWorkflowJson } from '../../services/comfyui/uiWorkflowConversion';
import { errorResult, textResult } from '../toolResults';
import { fetchMiniMaxH3RefModLibrary } from '../../services/comfyui/refmodLibrary';
import { completeRefModRecords, failRefModRecords, linkRefModRecords } from '../../services/comfyui/refmodRecords';

export function registerGenerationTools(server: McpServer, context: McpRequestContext): void {
  registerWorkflowListTools(server);
  registerComfyGenerationTools(server, context);
  registerWorkflowDetailTools(server, context);
  registerNovelAiGenerationTools(server, context);
  registerGenerationJobTools(server, context);
}

function resolveUsableWorkflow(workflowId: number): WorkflowRecord {
  const workflow = WorkflowModel.findByIdIncludingDeleted(workflowId);
  if (!workflow) {
    const reference = HistoryQueryRepository.findWorkflowReference(workflowId);
    if (reference) throw new Error(`삭제된 워크플로우(사용 불가): ${reference.workflow_name ?? `ID ${workflowId}`}`);
    throw new Error(`Workflow with ID ${workflowId} not found`);
  }
  if (workflow.deleted_at) {
    throw new Error(`삭제된 워크플로우(사용 불가): ${workflow.name}`);
  }
  return workflow;
}

async function replaceOutputPathsWithArtifacts(result: Awaited<ReturnType<typeof saveMcpComfyOutputs>>, context: McpRequestContext) {
  const { outputPaths: _internalPaths, ...safeResult } = result;
  if (context.requester && !requesterHasRight(context.requester, 'read')) {
    const { historyId: _historyId, historyIds: _historyIds, ...receipt } = safeResult;
    return receipt;
  }
  if (!context.baseUrl) return isChatMcpSource(context.source) ? safeResult : result;
  const artifacts = (await Promise.all(result.historyIds.map(async (id) => await historyWithinContextRating(context, id)
    ? McpArtifactService.createHistoryDescriptor(id, context.baseUrl as string, context.requester)
    : null))).filter(Boolean);
  return { ...safeResult, artifacts };
}

function registerWorkflowListTools(server: McpServer): void {
  // 워크플로우 목록 조회
  server.registerTool(
    'list_workflows',
    { description: 'List registered ComfyUI workflows with IDs, status and marked fields (graph: list_graph_workflows; audio: list_audio_workflows). Inputs: get_workflow_details.', inputSchema: z.object({
      active_only: z.boolean().default(false).describe('Show only active workflows'),
      kind: z.enum(['image', 'audio', 'all']).default('image').describe('Workflow kind to include'),
      query: z.string().trim().min(1).optional().describe('Name or description keyword (partial match)'),
    }) },
    async ({ active_only, kind, query }) => {
      try {
        const keyword = query?.toLowerCase();
        const workflows = WorkflowModel.findAllSummaries(active_only, kind === 'all' ? undefined : kind)
          .filter((w) => !keyword || w.name.toLowerCase().includes(keyword) || !!w.description?.toLowerCase().includes(keyword));

        const summary = workflows.map(w => {
          const markedFields = parseMcpMarkedFields(w);
          return {
            id: w.id,
            name: w.name,
            description: w.description,
            is_active: w.is_active,
            kind: w.kind,
            input_fields: visibleWorkflowFields(markedFields).map(field => ({
              id: field.id,
              label: field.label,
              type: field.type,
              required: field.required === true,
              node_editor: field.node_editor,
            })),
            created_date: w.created_date,
          };
        });

        return textResult(summary);
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // ComfyUI 서버 목록 조회
  server.registerTool(
    'list_comfyui_servers',
    { description: 'List all configured ComfyUI servers, including backend type, capacity, active state, and routing_tags. Use get_generation_routing_options for effective workflow-scoped routing rules.', inputSchema: z.object({
      active_only: z.boolean().default(false).describe('Show only active servers'),
    }) },
    async ({ active_only }) => {
      try {
        // Endpoints are private network addresses; MCP gets the public summary only (see generationJobRouting).
        return textResult(ComfyUIServerModel.findAll(active_only).map(({ id, name, description, backend_type, capacity, routing_tags, is_active, is_default }) =>
          ({ id, name, description: description ?? null, backend_type, capacity, routing_tags: routing_tags ?? [], is_active, is_default })));
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  server.registerTool(
    'list_comfy_refmods',
    { description: 'List the MiniMax H3 RefMod library on a ComfyUI server with the DaSiWa pack. Put returned names in Director refmods[].name (REF2VA only); <RefMod N> aliases are allowed in the prompt, where N is the assigned slot. Defaults to a workflow-linked server, then the default active server.', inputSchema: z.object({
      workflow_id: z.number().int().positive().optional().describe('Workflow whose linked server to use'),
      server_id: z.number().int().positive().optional().describe('Explicit ComfyUI server ID; overrides workflow selection'),
    }) },
    async ({ workflow_id, server_id }) => {
      try {
        const serverRecord = resolveMcpComfyServer(workflow_id, server_id);
        const entries = await fetchMiniMaxH3RefModLibrary(serverRecord);
        return textResult({ server_id: serverRecord.id, server_name: serverRecord.name, entries });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );
}

async function saveMcpComfyOutputs(params: {
  workflow: WorkflowRecord;
  server: ComfyUIServerRecord;
  suppliedInputs: Record<string, unknown>;
  groupId?: number;
  requester?: McpRequestContext['requester'];
  context?: McpRequestContext;
  signal?: AbortSignal;
}) {
  const { comfyService, substitutedWorkflow, refmodRecords } = await prepareMcpComfyWorkflow({
    workflow: params.workflow,
    server: params.server,
    suppliedInputs: params.suppliedInputs,
    context: params.context,
  });

  let historyId: number | undefined;
  try {
  if (refmodRecords.length) params.signal?.throwIfAborted();
  historyId = await GenerationHistoryService.createComfyUIHistory({
    workflowId: params.workflow.id,
    workflowName: params.workflow.name,
    groupId: params.groupId,
    serverId: params.server.id,
    requestedByAccountId: params.requester?.accountId ?? undefined,
    requestedByAccountType: params.requester?.accountType ?? undefined,
  });

    linkRefModRecords(refmodRecords, { historyId });
    const result = await comfyService.generateImages(params.workflow, substitutedWorkflow,
      (promptId) => linkRefModRecords(refmodRecords, { promptId }),
      refmodRecords.length ? params.signal : undefined);
    HistoryCommandService.update(historyId, { generation_status: 'processing' as const });

    const historyIds: number[] = [historyId];
    const savedPaths: string[] = [];
    let failedSaveCount = 0;
    for (let index = 0; index < result.imagePaths.length; index += 1) {
      const tempPath = result.imagePaths[index];
      let outputHistoryId = historyId;

      if (index > 0) {
        try {
          outputHistoryId = await GenerationHistoryService.createComfyUIHistory({
            workflowId: params.workflow.id,
            workflowName: params.workflow.name,
            groupId: params.groupId,
            serverId: params.server.id,
            requestedByAccountId: params.requester?.accountId ?? undefined,
            requestedByAccountType: params.requester?.accountType ?? undefined,
          });
          historyIds.push(outputHistoryId);
        } catch (historyError) {
          failedSaveCount += 1;
          console.error(`[MCP ComfyUI] Failed to create history for extra output ${tempPath}:`, historyError);
          await cleanupMcpComfyTempFile(tempPath);
          continue;
        }
      }

      const savedPath = await processMcpComfyOutput(outputHistoryId, tempPath);
      if (savedPath) savedPaths.push(savedPath);
      else failedSaveCount += 1;
    }

    if (refmodRecords.length) params.signal?.throwIfAborted();
    const savedRefmods = completeRefModRecords(refmodRecords, result.history, result.promptId);
    if (savedPaths.length === 0 && savedRefmods.length === 0) {
      HistoryCommandService.recordError(historyId, 'ComfyUI generation finished but no output file was returned');
    }

    return {
      success: savedPaths.length > 0 || savedRefmods.length > 0,
      ...(savedRefmods.length ? { refmod_record_id: savedRefmods[0].id, refmod_name: savedRefmods[0].name, refmods: savedRefmods } : {}),
      historyId,
      historyIds,
      promptId: result.promptId,
      outputCount: savedPaths.length,
      failedSaveCount,
      outputPaths: savedPaths,
      serverId: params.server.id,
      server: params.server.name,
      workflow: params.workflow.name,
      error: savedPaths.length > 0 || savedRefmods.length > 0 ? undefined : 'No generated output could be saved',
    };
  } catch (error) {
    await failRefModRecords(refmodRecords, error);
    if (historyId) HistoryCommandService.recordError(historyId, error instanceof Error ? error.message : 'Unknown ComfyUI generation error');
    throw error;
  }
}

function registerComfyGenerationTools(server: McpServer, context: McpRequestContext): void {
  const inputSchema = {
    workflow_id: z.number().int().describe('Workflow ID to use'),
    server_id: z.number().int().optional().describe('Optional server for this synchronous compatibility call. Omitting it selects one default/linked server; it does not use automatic queue distribution. Use submit_generation_job for auto or tag routing.'),
    inputs: z.record(z.string(), z.unknown()).optional().describe(`Workflow inputs keyed by marked field ID. Supports partial MiniMax H3 Director objects and media data URLs. ${COMFY_SEED_RULE}`),
    prompt_data: z.record(z.string(), z.unknown()).optional().describe('Legacy alias for inputs.'),
    group_id: z.number().int().optional().describe('Optional group ID to assign generated outputs to'),
    group_path: mcpGroupPathSchema,
  };

  server.registerTool(
    'generate_comfyui',
    { description: 'Run a ComfyUI workflow and wait (blocking); returns saved history IDs and outputs. For long or durable work queue submit_generation_job (async). On input errors, read get_workflow_details first.', inputSchema: z.object(inputSchema) },
    async ({ workflow_id, server_id, inputs, prompt_data, group_id, group_path }, extra) => {
      try {
        const workflow = resolveUsableWorkflow(workflow_id);
        if (!workflow.is_active) throw new Error(`Workflow with ID ${workflow_id} is inactive`);
        const serverRecord = resolveMcpComfyServer(workflow_id, server_id);
        const targetGroupId = resolveMcpTargetGroup(group_id, group_path);
        const result = await saveMcpComfyOutputs({
          workflow,
          server: serverRecord,
          suppliedInputs: (inputs ?? prompt_data ?? {}) as Record<string, unknown>,
          groupId: targetGroupId,
          requester: context.requester,
          context,
          signal: extra.mcpReq.signal,
        });
        return textResult(await replaceOutputPathsWithArtifacts(result, context));
      } catch (error) {
        return errorResult(`ComfyUI generation error: ${(error as Error).message}`);
      }
    },
  );

  server.registerTool(
    'generate_comfyui_all_servers',
    { description: 'Generate synchronously on every active ComfyUI server; returns per-server outputs/errors. Prefer submit_generation_job for durable work. Inspect failures before retrying to avoid duplicate outputs.', inputSchema: z.object({
      workflow_id: z.number().int().describe('Workflow ID to use'),
      inputs: z.record(z.string(), z.unknown()).optional().describe(`Workflow inputs keyed by marked field ID. ${COMFY_SEED_RULE}`),
      prompt_data: z.record(z.string(), z.unknown()).optional().describe('Legacy alias for inputs.'),
      group_id: z.number().int().optional().describe('Optional group ID to assign generated outputs to'),
      group_path: mcpGroupPathSchema,
    }) },
    async ({ workflow_id, inputs, prompt_data, group_id, group_path }, extra) => {
      try {
        const workflow = resolveUsableWorkflow(workflow_id);
        if (!workflow.is_active) throw new Error(`Workflow with ID ${workflow_id} is inactive`);
        const activeServers = ComfyUIServerModel.findAll(true);
        if (activeServers.length === 0) throw new Error('No active ComfyUI servers found');
        const targetGroupId = resolveMcpTargetGroup(group_id, group_path);
        const suppliedInputs = (inputs ?? prompt_data ?? {}) as Record<string, unknown>;
        const settled = await Promise.all(activeServers.map(async (serverRecord) => {
          try {
            const result = await saveMcpComfyOutputs({
              workflow,
              server: serverRecord,
              suppliedInputs,
              groupId: targetGroupId,
              requester: context.requester,
              context,
              signal: extra.mcpReq.signal,
            });
            return await replaceOutputPathsWithArtifacts(result, context);
          } catch (error) {
            return {
              success: false,
              serverId: serverRecord.id,
              server: serverRecord.name,
              workflow: workflow.name,
              error: error instanceof Error ? error.message : 'Unknown generation error',
            };
          }
        }));
        const successCount = settled.filter(result => result.success).length;
        return textResult({
          success: successCount > 0,
          totalServers: activeServers.length,
          successCount,
          failCount: activeServers.length - successCount,
          workflow: workflow.name,
          results: settled,
        });
      } catch (error) {
        return errorResult(`ComfyUI parallel generation error: ${(error as Error).message}`);
      }
    },
  );
}

function registerWorkflowDetailTools(server: McpServer, context: McpRequestContext): void {
  // 워크플로우 상세 조회
  server.registerTool(
    'get_workflow_details',
    { description: 'Get a registered ComfyUI workflow\'s marked-field schema, input template, invocation and routing (graph: get_graph_workflow_details). If missing, choose another from list_workflows.', inputSchema: z.object({
      workflow_id: z.number().int().describe('Workflow ID to get details for'),
    }) },
    async ({ workflow_id }) => {
      try {
        const workflow = WorkflowModel.findByIdIncludingDeleted(workflow_id);
        if (!workflow || workflow.deleted_at) {
          const reference = HistoryQueryRepository.findWorkflowReference(workflow_id);
          return errorResult(!workflow && !reference
            ? `Workflow with ID ${workflow_id} not found`
            : `삭제된 워크플로우(사용 불가): ${workflow?.name ?? reference?.workflow_name ?? `ID ${workflow_id}`}`);
        }

        const markedFields = parseMcpMarkedFields(workflow);
        const mcpBodyLimitMiB = resolveRequestBodyLimitsMb().mcp;
        const routingOptions = getMcpGenerationRoutingOptions(workflow_id);
        // Hidden fields are fixed values: neither the schema nor the template offers them.
        const inputSchema = visibleWorkflowFields(markedFields).map(describeMcpMarkedField);
        const inputTemplate = createMcpWorkflowInputTemplate(markedFields);

        return textResult({
          id: workflow.id,
          name: workflow.name,
          description: workflow.description,
          is_active: workflow.is_active,
          api_endpoint: workflow.api_endpoint,
          color: workflow.color,
          input_schema: inputSchema,
          input_values_template: inputTemplate,
          transport_contract: {
            max_json_body_mib: mcpBodyLimitMiB,
            preferred_media_reference: 'composite_hash',
            data_url_note: 'Base64 data URLs count toward the full JSON request limit.',
          },
          invocation: {
            tool: 'submit_generation_job',
            arguments: {
              service_type: 'comfyui',
              workflow_id: workflow.id,
              inputs: inputTemplate,
            },
            notes: [
              'Every input key is a marked field ID.',
              'Any omitted field uses its saved workflow default.',
              COMFY_SEED_RULE,
              'Omit both server_id and server_tag for automatic queue distribution.',
              'Provide server_id for one fixed active workflow-eligible server, or server_tag for exact normalized tag routing. Do not combine them.',
              isChatMcpSource(context.source)
                ? 'submit_generation_job returns immediately; the result attaches to your reply automatically, so do not wait or poll.'
                : 'submit_generation_job returns immediately; poll get_generation_job at intervals of at least 2 seconds and back off on HTTP 429.',
              'Pass idempotency_key when retrying a submission: the same MCP key and request return the original job, while a different request is rejected.',
              'generate_comfyui remains available only as a synchronous compatibility tool.',
            ],
          },
          routing_rules: getMcpGenerationRoutingRules(),
          routing_options: routingOptions,
          created_date: workflow.created_date,
          updated_date: workflow.updated_date,
        });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  server.registerTool(
    'check_comfy_workflow',
    { description: 'Check ComfyUI server compatibility without saving or running: returns missing nodes/models, invalid values and unused nodes. Fix reported issues before generation; if no servers were checked, configure an eligible active server.', inputSchema: z.object({
      workflow_id: z.number().int().positive().optional().describe('Registered workflow checked against linked servers; use instead of workflow_json'),
      workflow_json: z.string().max(CHECK_WORKFLOW_JSON_MAX).optional().describe(`Draft API JSON or ComfyUI editor ("Save") workflow to convert first; use instead of workflow_id. ${COMFY_SEED_RULE}`),
      include_converted: z.boolean().optional().describe('Also return the converted API workflow JSON when a ComfyUI editor workflow was converted'),
    }) },
    async ({ workflow_id, workflow_json, include_converted }) => {
      try {
        if ((workflow_id === undefined) === (workflow_json === undefined)) throw new Error('Give either workflow_id or workflow_json.');
        let source = workflow_json ?? '';
        if (workflow_id !== undefined) {
          const workflow = WorkflowModel.findById(workflow_id);
          if (!workflow || workflow.deleted_at) throw new Error(`Workflow with ID ${workflow_id} not found`);
          source = workflow.workflow_json;
        }
        let converted: Awaited<ReturnType<typeof resolveApiWorkflowJson>>;
        try {
          converted = await resolveApiWorkflowJson(source);
        } catch (error) {
          if (error instanceof ComfyUiWorkflowConversionError) throw new Error(`${describeComfyUiWorkflowConversionFailure(error)}${error.issues.length > 1 ? ` (${error.issues.slice(0, 8).join(' · ')})` : ''}`);
          throw error;
        }
        const check = await checkComfyWorkflowOnServers(converted.workflowJson, { workflowId: workflow_id ?? null });
        return textResult({
          converted: converted.converted,
          ...(converted.warnings.length > 0 ? { conversion_warnings: converted.warnings } : {}),
          ...(include_converted && converted.converted ? { converted_workflow_json: converted.workflowJson.length <= CHECK_WORKFLOW_JSON_MAX ? converted.workflowJson : null } : {}),
          servers: check.servers,
          output_node_ids: check.output_node_ids,
          unused_node_ids: check.unused_node_ids,
          ...(check.servers.length === 0 ? { note: 'No active ComfyUI server can run this workflow, so nothing was checked.' } : {}),
        });
      } catch (error) {
        return errorResult(`Workflow check error: ${(error as Error).message}`);
      }
    },
  );
}

/** A draft larger than this does not fit a chat argument anyway. */
const CHECK_WORKFLOW_JSON_MAX = 400_000;
