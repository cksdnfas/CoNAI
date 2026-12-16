import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { PromptCollectionModel } from '../../models/PromptCollection';
import { PromptGroupModel } from '../../models/PromptGroup';
import {
  danbooruBrowserService, resolveDanbooruDbInfo, type DanbooruBrowserArtistRecord,
  type DanbooruBrowserCharacterRecord, type DanbooruBrowserTagRecord,
} from '../../services/danbooruBrowserService';
import { isCurrentDanbooruSchemaFile } from '../../services/danbooruBrowser/dbResolver';
import { errorResult, textResult } from '../toolResults';

const sectionSchema = z.enum(['all', 'tags', 'artists', 'characters']).default('all');
const searchInputs = {
  query: z.string().describe('One English or Korean keyword. Spaces or underscores work for tag names.'),
  page: z.number().int().min(1).default(1),
  limit: z.number().int().min(1).max(100).optional().describe('Per page. Defaults to 10 per section for all, 20 for one section.'),
};
// Lists carry no related tags, so the defaults stay well under the default 12,000-char tool output limit.
const defaultDictionaryLimit = (section: z.infer<typeof sectionSchema>) => section === 'all' ? 10 : 20;
const DANBOORU_PAGE = 'Prompts → Danbooru tab (/prompts?tab=danbooru)';

function dictionaryFields(item: DanbooruBrowserTagRecord | DanbooruBrowserArtistRecord | DanbooruBrowserCharacterRecord, text: string) {
  const { name, translatedName, description, descriptionEn, match, matchedAlias } = item;
  const localized = 'copyrights' in item || ('categoryName' in item && (item.categoryName === 'character' || item.categoryName === 'copyright'));
  const preferEnglish = text && descriptionEn?.toLowerCase().includes(text) && !description?.toLowerCase().includes(text);
  return {
    name, translatedName: translatedName || undefined, match, matchedAlias: matchedAlias || undefined,
    aliases: localized ? description || undefined : undefined,
    description: (localized || preferEnglish ? descriptionEn : description || descriptionEn) || undefined,
  };
}

const copyrightFields = (copyrights: DanbooruBrowserCharacterRecord['copyrights']) =>
  copyrights.map(({ name, translatedName, isPrimary }) => ({ name, translatedName: translatedName || undefined, isPrimary }));

const characterListFields = (item: DanbooruBrowserCharacterRecord, text: string) => ({
  tagId: item.tagId, ...dictionaryFields(item, text), worksCount: item.worksCount, copyrights: copyrightFields(item.copyrights),
});

/** Null when the dictionary is ready; a read failure throws to the caller's path-free error. */
function checkDanbooruDb() {
  const info = resolveDanbooruDbInfo();
  if (!info.available) return {
    available: false, status: 'not_installed', install_hint: `Install the Danbooru dictionary in ${DANBOORU_PAGE}.`,
  };
  if (!isCurrentDanbooruSchemaFile(info.path, { throwOnReadError: true })) return {
    available: false, status: 'outdated_schema',
    error: `The installed Danbooru database uses an outdated schema. Update it in ${DANBOORU_PAGE}.`,
  };
  return null;
}

async function searchDanbooru(query: string, section: z.infer<typeof sectionSchema>, page: number, limit: number) {
  try {
    const unavailable = checkDanbooruDb();
    if (unavailable) return unavailable;

    const params = { q: query, page, limit };
    const text = query.trim().toLowerCase();
    const tags = section === 'all' || section === 'tags'
      ? danbooruBrowserService.listTags({ ...params, includeDescription: true }) : undefined;
    const artists = section === 'all' || section === 'artists' ? danbooruBrowserService.listArtists(params) : undefined;
    const characters = section === 'all' || section === 'characters'
      ? await danbooruBrowserService.listCharacters({ ...params, includeImages: false, relatedTagLimit: 0 }) : undefined;
    const pages = [tags, artists, characters];
    const hasDescription = pages.some(result => result?.items.some(item => item.match === 'description'));
    const noMatches = text && !pages.some(result => result?.pagination.total);
    return {
      available: true, status: 'ready',
      note: hasDescription ? "Items with match='description' matched the description. Verify it before using these tags in a prompt." : undefined,
      hint: noMatches ? 'No matches in the local Danbooru DB. Try one shorter English or Korean tag, artist, or character name at a time. Avoid lists and sentences.' : undefined,
      tags: tags && {
        pagination: tags.pagination,
        items: tags.items.map(item => ({
          id: item.id, ...dictionaryFields(item, text), category: item.categoryName, usageCount: item.usageCount,
        })),
      },
      artists: artists && {
        pagination: artists.pagination,
        items: artists.items.map(item => ({
          tagId: item.tagId, ...dictionaryFields(item, text), worksCount: item.worksCount,
        })),
      },
      characters: characters && {
        pagination: characters.pagination,
        items: characters.items.map(item => characterListFields(item, text)),
      },
    };
  } catch {
    // An optional dictionary failure must not discard saved prompts or expose server paths.
    return { available: true, status: 'error', error: 'The installed Danbooru database could not be searched.' };
  }
}

export function registerPromptTools(server: McpServer): void {
  server.registerTool(
    'search_danbooru',
    { description: '단부루 사전 — list matching tags/artists/characters from the local Danbooru dictionary DB by name, alias, or description. Use instead of web_search. Lists only; for one character\'s works and related tags use get_danbooru_character.',
      inputSchema: z.object({ ...searchInputs, section: sectionSchema }) },
    async ({ query, section, page, limit }) => {
      const size = limit ?? defaultDictionaryLimit(section);
      return textResult({ query, section, page, limit: size, ...await searchDanbooru(query, section, page, size) });
    }
  );

  server.registerTool(
    'get_danbooru_character',
    { description: '단부루 캐릭터 상세 — look up one character in the local Danbooru DB by tag name, alias, or Korean name and return its copyrights and related tags (appearance/costume). Use after search_danbooru.',
      inputSchema: z.object({
        name: z.string().trim().min(1).describe('Exact Danbooru character tag name (e.g. kinomoto_sakura), alias, or Korean name.'),
        related_tag_limit: z.number().int().min(0).max(100).default(30).describe('Max related tags to return (default 30, max 100).'),
        categories: z.string().optional().describe('Optional comma-separated tag categories for related tags: general, character, copyright, artist, meta.'),
      }) },
    async ({ name, related_tag_limit, categories }) => {
      try {
        const unavailable = checkDanbooruDb();
        if (unavailable) return textResult(unavailable);
        const character = danbooruBrowserService.getCharacterDetail(name, { relatedTagLimit: related_tag_limit, relatedTagCategories: categories });
        if (!character) {
          const text = name.toLowerCase();
          const candidates = await danbooruBrowserService.listCharacters({ q: name, page: 1, limit: 5, includeImages: false, relatedTagLimit: 0 });
          return textResult({
            available: true, status: 'not_found', name,
            hint: 'Exact character not found. Pick a name from candidates or search with search_danbooru.',
            candidates: candidates.items.map(item => characterListFields(item, text)),
          });
        }
        return textResult({
          available: true, status: 'ready',
          character: {
            tagId: character.tagId, name: character.name, translatedName: character.translatedName || undefined,
            aliases: character.description || undefined, description: character.descriptionEn || undefined,
            worksCount: character.worksCount, copyrights: copyrightFields(character.copyrights),
            relatedTags: character.relatedTags.map(({ name, translatedName, categoryName, score }) => ({
              name, translatedName: translatedName || undefined, categoryName, score: score == null ? undefined : Math.round(score * 1000) / 1000,
            })),
          },
        });
      } catch {
        return textResult({ available: true, status: 'error', error: 'The installed Danbooru database could not be read.' });
      }
    }
  );

  server.registerTool(
    'search_prompts',
    { description: 'Search saved prompts and list matches from the local dictionary DB (Danbooru 단부루 사전). For dictionary only use search_danbooru; for one character\'s related tags use get_danbooru_character. Dictionary IDs differ from saved prompt IDs. Install in Prompts → Danbooru tab.', inputSchema: z.object({
      ...searchInputs,
      source: z.enum(['all', 'stored', 'danbooru']).default('all'),
      danbooru_section: sectionSchema,
      type: z.enum(['positive', 'negative', 'auto']).default('positive').describe('Saved prompt type'),
      sort_by: z.enum(['usage_count', 'created_at', 'prompt']).default('usage_count').describe('Saved prompt sort field'),
      sort_order: z.enum(['ASC', 'DESC']).default('DESC').describe('Saved prompt sort order'),
    }) },
    async ({ query, source, danbooru_section, type, page, limit, sort_by, sort_order }) => {
      try {
        const storedLimit = limit ?? 20;
        const dictionaryLimit = limit ?? defaultDictionaryLimit(danbooru_section);
        const result = source === 'danbooru' ? { prompts: [], total: 0 }
          : PromptCollectionModel.searchPrompts(query, page, storedLimit, sort_by, sort_order, type);
        return textResult({
          ...result, page, limit: source === 'danbooru' ? dictionaryLimit : storedLimit, source,
          danbooru: source === 'stored' ? undefined : await searchDanbooru(query, danbooru_section, page, dictionaryLimit),
        });
      } catch (error) {
        return errorResult(`Error searching prompts: ${(error as Error).message}`);
      }
    }
  );

  // 가장 많이 사용된 프롬프트 조회
  server.registerTool(
    'get_most_used_prompts',
    { description: 'Get the most frequently used prompts, sorted by usage count.', inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(20).describe('Number of prompts to return'),
    }) },
    async ({ limit }) => {
      try {
        const prompts = PromptCollectionModel.getMostUsedPrompts(limit);

        return textResult(prompts);
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );

  // 프롬프트 그룹 목록 조회
  server.registerTool(
    'list_prompt_groups',
    { description: 'List prompt groups with counts; use get_prompts_in_group to read their prompts.', inputSchema: z.object({
      type: z.enum(['positive', 'negative', 'auto']).default('positive').describe('Prompt group type'),
      include_hidden: z.boolean().default(false).describe('Include hidden groups'),
    }) },
    async ({ type, include_hidden }) => {
      try {
        const groups = PromptGroupModel.findAllWithCounts(include_hidden, type);

        return textResult(groups);
      } catch (error) {
        return errorResult(`Error: ${(error as Error).message}`);
      }
    }
  );
}
