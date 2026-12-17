import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { CustomDropdownListModel } from '../../models/CustomDropdownList';
import { WildcardModel, WildcardItemModel } from '../../models/Wildcard';
import { WildcardService } from '../../services/wildcardService';
import { errorResult, textResult } from '../toolResults';

export function registerResourceTools(server: McpServer): void {
  // 커스텀 드롭다운 목록 조회 (경량)
  server.registerTool(
    'list_custom_dropdown_lists',
    { description: 'List all custom dropdown lists (e.g. LoRA models, preprocessors, checkpoints). Returns list names and item counts without the actual items.', inputSchema: z.object({}) },
    async () => {
      try {
        const lists = CustomDropdownListModel.findAll();

        const summary = lists.map(list => ({
          id: list.id,
          name: list.name,
          description: list.description,
          item_count: list.items.length,
          is_auto_collected: list.is_auto_collected,
        }));

        return textResult(summary);
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 커스텀 드롭다운 아이템 검색
  server.registerTool(
    'search_custom_dropdown_items',
    { description: 'Find items in a custom dropdown list (e.g. LoRA, checkpoints); returns items, total and page. If the list is missing, choose its name with list_custom_dropdown_lists.', inputSchema: z.object({
      list_name: z.string().describe('Name of the dropdown list to search in'),
      query: z.string().optional().describe('Search keyword to filter items (case-insensitive). If omitted, returns all items with pagination.'),
      page: z.number().int().min(1).default(1).describe('Page number'),
      limit: z.number().int().min(1).max(200).default(50).describe('Results per page'),
    }) },
    async ({ list_name, query, page, limit }) => {
      try {
        const list = CustomDropdownListModel.findByName(list_name);
        if (!list) {
          return errorResult(`Dropdown list "${list_name}" not found`);
        }

        // 아이템 필터링
        let filtered = list.items;
        if (query) {
          const lowerQuery = query.toLowerCase();
          filtered = list.items.filter(item => item.toLowerCase().includes(lowerQuery));
        }

        // 페이지네이션
        const total = filtered.length;
        const offset = (page - 1) * limit;
        const paginated = filtered.slice(offset, offset + limit);

        return textResult({
          list_name: list.name,
          items: paginated,
          total,
          page,
          limit,
        });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 와일드카드 검색
  server.registerTool(
    'search_wildcards',
    { description: 'Search wildcards by name, browse hierarchy, or list root wildcards. Wildcards are prompt building blocks with General/ComfyUI/NAI variants.', inputSchema: z.object({
      query: z.string().optional().describe('Search keyword for wildcard name (partial match); combines with parent_id/roots_only'),
      parent_id: z.number().int().optional().describe('Filter by parent wildcard ID (for hierarchy browsing)'),
      roots_only: z.boolean().default(false).describe('Only return root-level wildcards (no parent)'),
      include_items: z.boolean().default(false).describe('Include wildcard items (prompt content) in results'),
      tool: z.enum(['general', 'comfyui', 'nai']).optional().describe('When include_items=true, only return items for this tool'),
      page: z.number().int().min(1).default(1).describe('Page number'),
      limit: z.number().int().min(1).max(200).default(50).describe('Results per page'),
    }) },
    async (params) => {
      try {
        let wildcards: any[];
        let total: number;

        if (params.query && params.parent_id === undefined && !params.roots_only) {
          // 이름 검색
          const result = WildcardModel.search(params.query, params.page, params.limit);
          wildcards = result.wildcards;
          total = result.total;
        } else {
          // 특정 부모의 자식, 루트, 또는 전체; query가 있으면 그 안에서 이름을 함께 거른다
          let matched = params.parent_id !== undefined
            ? WildcardModel.findByParentId(params.parent_id)
            : params.roots_only ? WildcardModel.findRoots() : WildcardModel.findAll();
          const query = params.query?.toLowerCase();
          if (query) matched = matched.filter(w => w.name.toLowerCase().includes(query));
          total = matched.length;
          const offset = (params.page - 1) * params.limit;
          wildcards = matched.slice(offset, offset + params.limit);
        }

        // 결과 구성
        const results = wildcards.map(w => {
          const entry: any = {
            id: w.id,
            name: w.name,
            description: w.description,
            parent_id: w.parent_id,
            type: w.type,
            chain_option: w.chain_option,
            include_children: w.include_children === 1,
            only_children: w.only_children === 1,
            children_count: WildcardModel.countChildren(w.id),
          };

          if (params.include_items) {
            const items = params.tool
              ? WildcardItemModel.findByWildcardIdAndTool(w.id, params.tool)
              : WildcardItemModel.findByWildcardId(w.id);
            entry.items = items.map(item => ({
              tool: item.tool,
              content: item.content,
              weight: item.weight,
            }));
          }

          return entry;
        });

        return textResult({
          wildcards: results,
          total,
          page: params.page,
          limit: params.limit,
        });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 랜덤 프롬프트 미리보기 (생성 화면의 미리보기와 같은 해석기)
  server.registerTool(
    'preview_random_prompt',
    { description: 'Preview random prompt expansion with the generation resolver; returns samples and used wildcards. Each sample and actual generation draws independently, so this checks possibilities, not the next image.', inputSchema: z.object({
      text: z.string().trim().min(1).max(8000).describe('Random syntax: ++name++, __name__, __name|2__, Danbooru __tag:group__, prompt groups __my:group__, chains and weight ranges.'),
      tool: z.enum(['comfyui', 'nai', 'codex', 'general']).describe('Engine wildcard variants; general uses shared items.'),
      count: z.number().int().min(1).max(10).default(3).describe('Number of samples'),
      prompt_kind: z.enum(['positive', 'negative']).default('positive').describe('Which prompt field; __my:group__ picks from positive or negative prompt groups accordingly'),
    }) },
    async ({ text, tool, count, prompt_kind }) => {
      try {
        return textResult({
          samples: WildcardService.parseMultiple(text, tool, count, prompt_kind),
          used_wildcards: WildcardService.extractWildcardNames(text),
        });
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );
}
