import { GROUP_AUTO_COLLECT_AI_TOOLS } from '@conai/shared';

/**
 * Generation-tool groups (`ai_tool_group` filters and the model tab's tool tabs). The SQL filter, the in-memory evaluators
 * and the model suggestions all classify through here, so a tool tab, its "whole tool" chip and its models agree.
 */
export type AiToolGroup = typeof GROUP_AUTO_COLLECT_AI_TOOLS[number];

const NAI_TOOLS = ['novelai', 'nai'];
const API_TOOLS = ['openai', 'gemini', 'image_api', 'api'];

export function normalizeAiToolGroup(value: unknown): AiToolGroup | null {
  const normalized = String(value ?? '').trim().toLowerCase();
  return (GROUP_AUTO_COLLECT_AI_TOOLS as readonly string[]).includes(normalized) ? normalized as AiToolGroup : null;
}

/** The group of one row; `other` also covers rows without a tool. Older Codex results were saved as ai_tool 'Unknown', model 'codex'. */
export function classifyAiToolGroup(aiTool: string | null | undefined, modelName: string | null | undefined): AiToolGroup {
  const tool = (aiTool ?? '').trim().toLowerCase();
  if (NAI_TOOLS.includes(tool)) return 'nai';
  if (tool === 'codex' || ((tool === '' || tool === 'unknown') && (modelName ?? '').trim().toLowerCase() === 'codex')) return 'codex';
  if (API_TOOLS.includes(tool)) return 'api';
  if (tool === 'comfyui') return 'comfyui';
  return 'other';
}

/** In-memory `ai_tool_group` match; the `other` filter needs a tool name. null for an unknown group. */
export function matchesAiToolGroup(value: unknown, aiTool: string | null | undefined, modelName: string | null | undefined): boolean | null {
  const group = normalizeAiToolGroup(value);
  if (!group) return null;
  if (group === 'other' && !(aiTool ?? '').trim()) return false;
  return classifyAiToolGroup(aiTool, modelName) === group;
}

const sqlList = (values: string[]) => values.map((value) => `'${value}'`).join(', ');

/** SQL twin of classifyAiToolGroup over the given columns. */
export function buildAiToolGroupCaseSql(toolColumn: string, modelColumn: string): string {
  const tool = `LOWER(TRIM(COALESCE(${toolColumn}, '')))`;
  return `CASE
    WHEN ${tool} IN (${sqlList(NAI_TOOLS)}) THEN 'nai'
    WHEN ${tool} = 'codex' OR (${tool} IN ('', 'unknown') AND LOWER(TRIM(COALESCE(${modelColumn}, ''))) = 'codex') THEN 'codex'
    WHEN ${tool} IN (${sqlList(API_TOOLS)}) THEN 'api'
    WHEN ${tool} = 'comfyui' THEN 'comfyui'
    ELSE 'other'
  END`;
}

/** SQL twin of matchesAiToolGroup; null for an unknown group. */
export function buildAiToolGroupConditionSql(value: unknown, toolColumn: string, modelColumn: string): string | null {
  const group = normalizeAiToolGroup(value);
  if (!group) return null;
  const condition = `(${buildAiToolGroupCaseSql(toolColumn, modelColumn)}) = '${group}'`;
  return group === 'other' ? `(TRIM(COALESCE(${toolColumn}, '')) != '' AND ${condition})` : condition;
}
