import type { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import { PromptPresetModel } from '../../models/PromptPreset'
import { isChatMcpSource, type McpRequestContext } from '../context'
import { textResult } from '../toolResults'

/** Access the same prompt library as the generation UI, under the existing MCP read/organize scopes. */
export function registerPromptPresetTools(server: McpServer, context: McpRequestContext) {
  const defaultLimit = isChatMcpSource(context.source) ? 20 : 50
  server.registerTool('list_prompt_presets', { description: 'List saved prompt presets (id, name, description, parent_id, item_count) for reuse in any generation prompt; read their full text with ids or include_items=true.', inputSchema: z.object({
    query: z.string().trim().min(1).optional().describe('Name or description keyword (partial match)'),
    parent_id: z.number().int().positive().nullable().optional().describe('Only children of this preset; null for root presets'),
    ids: z.array(z.number().int().positive()).min(1).max(20).optional().describe('Presets to read; includes their items unless include_items=false'),
    include_items: z.boolean().optional().describe('Include items ({ description, value }); default true with ids, otherwise false'),
    page: z.number().int().min(1).default(1),
    limit: z.number().int().min(1).max(100).optional().describe(`Presets per page (default ${defaultLimit})`),
  }) }, async ({ query, parent_id, ids, include_items = ids !== undefined, page, limit = defaultLimit }) => {
    const keyword = query?.toLowerCase()
    const wanted = ids ? new Set(ids) : null
    const matched = PromptPresetModel.findAll().filter((preset) => (!wanted || wanted.has(preset.id))
      && (parent_id === undefined || preset.parent_id === parent_id)
      && (!keyword || preset.name.toLowerCase().includes(keyword) || !!preset.description?.toLowerCase().includes(keyword)))
    const offset = (page - 1) * limit
    const presets = PromptPresetModel.withItems(matched.slice(offset, offset + limit)).map(({ id, name, description, parent_id: parentId, items }) => ({
      id, name, description: description ?? null, parent_id: parentId, item_count: items.length,
      ...(include_items ? { items: items.map((item) => ({ description: item.description, value: item.value })) } : {}),
    }))
    return textResult({ presets, total: matched.length, page, limit, has_more: offset + presets.length < matched.length })
  })
  server.registerTool('create_prompt_preset', { description: 'Save a prompt preset; returns the saved preset and items. Save positive and negative prompts separately. On name conflict, choose another name; existing presets are never overwritten.', inputSchema: z.object({
    name: z.string().trim().min(1).describe('Unused preset name'),
    description: z.string().optional(),
    parent_id: z.number().int().positive().optional(),
    items: z.array(z.object({ description: z.string().trim().min(1), value: z.string().trim().min(1) })).min(1).max(100),
  }) }, async (input) => {
    try {
      if (PromptPresetModel.findByName(input.name)) throw new Error('Prompt preset with this name already exists')
      if (input.parent_id && !PromptPresetModel.findById(input.parent_id)) throw new Error('Parent prompt preset not found')
      const preset = PromptPresetModel.create(input)
      return textResult(PromptPresetModel.findByIdWithItems(preset.id))
    } catch (error) {
      return { isError: true, content: [{ type: 'text' as const, text: error instanceof Error ? error.message : 'Failed to create prompt preset' }] }
    }
  })
}
