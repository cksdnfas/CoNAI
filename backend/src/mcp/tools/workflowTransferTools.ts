import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { normalizeLegacyWorkflowFieldRoles, validateWorkflowFieldRoles } from '@conai/shared';
import { WorkflowModel } from '../../models/Workflow';
import { HistoryQueryRepository } from '../../repositories/history/HistoryQueryRepository';
import { ComfyUiWorkflowConversionError, describeComfyUiWorkflowConversionFailure, resolveApiWorkflowJson } from '../../services/comfyui/uiWorkflowConversion';
import { errorResult, textResult } from '../toolResults';

export function registerWorkflowTransferTools(server: McpServer): void {
  server.registerTool(
    'export_workflow_definition',
    { description: 'Export a portable CoNAI workflow definition for import_workflow_definition. If the ID is missing or hard-deleted, choose another from list_workflows.', inputSchema: z.object({ workflow_id: z.number().int().positive() }) },
    async ({ workflow_id }) => {
      const workflow = WorkflowModel.findByIdIncludingDeleted(workflow_id);
      if (!workflow) {
        const reference = HistoryQueryRepository.findWorkflowReference(workflow_id);
        return errorResult(reference
          ? `삭제된 워크플로우(사용 불가): ${reference.workflow_name ?? `ID ${workflow_id}`}`
          : `Workflow with ID ${workflow_id} not found`);
      }
      const { artifact_root_path: _internalArtifactPath, deleted_at: _deletedAt, ...portable } = workflow;
      return textResult({ format: 'conai-workflow', version: 1, workflow: portable });
    },
  );

  server.registerTool(
    'import_workflow_definition',
    { description: 'Import a CoNAI definition or ComfyUI editor ("Save") workflow; returns id/name. Editor conversion needs a registered ComfyUI server and preserves fixed seeds. On conversion failure, correct the reported issue or supply API-format JSON.', inputSchema: z.object({ workflow: z.record(z.string(), z.unknown()).describe('export_workflow_definition.workflow shape; requires name and workflow_json (JSON string, API or editor format); optional marked_fields array/JSON string and workflow settings. Name must be unused.') }) },
    async ({ workflow }) => {
      try {
        const name = typeof workflow.name === 'string' ? workflow.name.trim() : '';
        const workflowJson = typeof workflow.workflow_json === 'string' ? workflow.workflow_json : '';
        if (!name || !workflowJson) throw new Error('name and workflow_json are required');
        JSON.parse(workflowJson);
        const apiWorkflowJson = await resolveApiWorkflowJson(workflowJson).catch((error: unknown) => {
          throw error instanceof ComfyUiWorkflowConversionError ? new Error(describeComfyUiWorkflowConversionFailure(error)) : error;
        });
        if (WorkflowModel.existsByName(name)) throw new Error('Workflow name already exists');
        const markedFields = normalizeLegacyWorkflowFieldRoles(Array.isArray(workflow.marked_fields)
          ? workflow.marked_fields
          : typeof workflow.marked_fields === 'string'
            ? JSON.parse(workflow.marked_fields)
            : []);
        const roleError = validateWorkflowFieldRoles(markedFields);
        if (roleError) throw new Error(roleError);
        const id = WorkflowModel.create({
          name,
          description: typeof workflow.description === 'string' ? workflow.description : undefined,
          workflow_json: apiWorkflowJson.workflowJson,
          marked_fields: markedFields,
          api_endpoint: typeof workflow.api_endpoint === 'string' ? workflow.api_endpoint : undefined,
          is_active: workflow.is_active !== false,
          color: typeof workflow.color === 'string' ? workflow.color : undefined,
          result_view_mode: workflow.result_view_mode === 'artifact_explorer' ? 'artifact_explorer' : 'history',
          artifact_directory_mode: workflow.artifact_directory_mode === 'per_run' ? 'per_run' : 'shared',
          kind: workflow.kind === 'audio' ? 'audio' : 'image',
        });
        return textResult({ id, name });
      } catch (error) {
        return errorResult(`Workflow import error: ${(error as Error).message}`);
      }
    },
  );

  server.registerTool(
    'restore_deleted_workflow',
    { description: 'Restore a soft-deleted workflow; returns restored status. If hard-deleted, use import_workflow_definition with an exported definition instead.', inputSchema: z.object({ workflow_id: z.number().int().positive() }) },
    async ({ workflow_id }) => {
      if (!WorkflowModel.restore(workflow_id)) {
        const reference = HistoryQueryRepository.findWorkflowReference(workflow_id);
        return errorResult(reference
          ? `복구할 수 없는 삭제된 워크플로우: ${reference.workflow_name ?? `ID ${workflow_id}`}`
          : `Deleted workflow ${workflow_id} not found`);
      }
      return textResult({ workflow_id, restored: true });
    },
  );
}
