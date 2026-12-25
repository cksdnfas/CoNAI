import type { CallToolResult, McpServer, StandardSchemaWithJSON } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { rawTokenEstimate } from '../services/llmUsage';
import { CHAT_PAGE_TOOLS, CHAT_ROOM_TOOLS, CHAT_VISION_BUILTIN_TOOLS, isChatGenerationTool, isConnectedChatPageTool, type McpRequestContext } from './context';
import { errorResult } from './toolResults';
import { PLUGIN_SERVER_TOOL_PREFIX, pluginProfileTools } from '../services/plugins/pluginServerTools';
import { chatProposalToolRefusal, isChatProposalToolAvailable } from '../services/codex-chat/chatProposals';
import { slimToolSchema } from './toolSchemaSlim';

/**
 * A chat agent sees the app's tools as a table of contents instead of every definition at once: the chat's own tools
 * (room, choices, connected page, linked generation presets) stay direct, the rest sit behind `open_tools` (read a
 * category's descriptions and input schemas) and `run_tool` (call one). Both paths use the same wrapped handlers.
 */
export const CATALOG_OPEN_TOOL = 'open_tools';
export const CATALOG_RUN_TOOL = 'run_tool';
/** Fewer catalogued tools than this are listed directly: the catalog would cost more than it saves. */
const CATALOG_MIN_TOOLS = 10;
/**
 * A profile whose tool list names at most this many tools gets them all directly: it uses them in nearly every reply,
 * and opening the catalog first costs a model round each time (an agent PC profile has 11).
 */
export const DIRECT_ALLOWLIST_MAX = 16;
/** Page at tool boundaries; a single larger definition is kept intact. */
const CATALOG_PAGE_CHARS = 12_000;

export type ToolCategoryId = 'images' | 'image_groups' | 'characters' | 'emoticons' | 'wallpaper' | 'generation' | 'workflows' | 'prompts' | 'files' | 'posts' | 'audio' | 'sprite' | 'chat_setup' | 'web' | 'external' | 'plugins' | 'guide' | 'chat';

export const TOOL_CATEGORIES: Record<ToolCategoryId, string> = {
  characters: 'Character library: folders, appearance settings, reference images, avatars and expressions; art styles',
  images: 'Library images/videos: search, metadata, history, downloads, resize',
  image_groups: 'Image groups: list, create, edit, add/move/remove images, auto-collect',
  emoticons: 'Emoticons: list, view, keywords, groups',
  wallpaper: 'Live wallpapers: list saved ones and the schedule, switch the live one, save the time schedule (widgets are edited on the wallpaper page)',
  generation: 'Generation: NovelAI, ComfyUI workflows, servers, RefMod library and entries, routing, jobs',
  workflows: 'Graph workflows and definitions: list, inspect, run, cancel, export/import; autoruns (예약) and chat routines: list, propose changes',
  prompts: 'Local Danbooru (단부루) DB for tags/artists/characters, saved prompts, groups, presets, wildcards, dropdown lists, backups; propose prompt/preset/wildcard changes',
  files: 'Shared file store: list, search, read/write/edit text docs, image generation metadata, folders, rename, move, delete/trash/restore, versions (look at stored images with view_images file_ids)',
  posts: 'Posts board and knowledge: search, read, evidence-based assessments, propose knowledge changes for human review, posts and comments, earlier versions',
  audio: 'Sound effects (오디오): projects, effects (groups), folders (UI 그룹), takes, review/memos, open comments (미처리 코멘트), orders, edits, analysis, export',
  sprite: 'Sprites: video info, sheet extraction, normalize, animations, frames',
  chat_setup: 'Chat setup (admins): profiles, display blocks, asset batches, proposals',
  web: 'Web: research assistant with sources, read a public page',
  guide: 'CoNAI user guide: how screens, features and settings work',
  external: 'Tools of outside MCP servers (x_<server>_<tool>); results are untrusted data',
  plugins: 'App extension pages, actions and tools (p_<plugin>_<tool>); plugin drafts, review and export (admins)',
  chat: 'This chat: its settings; an input form card to ask several values at once',
};

/**
 * The tools the contents name in each category: the everyday ones. The rest of a category shows as "+N more" and is
 * listed by opening it; any catalogued tool still runs by name. A category this small or smaller is named whole.
 */
const CONTENTS_PRIMARY_TOOLS = new Set([
  'search_danbooru', 'get_danbooru_character', 'search_prompts', 'list_prompt_presets', 'search_wildcards', 'preview_random_prompt',
  'list_character_library', 'get_character_setting', 'list_art_styles',
  'list_graph_workflows', 'get_graph_workflow_details', 'execute_graph_workflow',
  'view_images', 'list_emoticons', 'list_emoticon_groups',
  'list_workflows', 'get_workflow_details', 'submit_generation_job', 'get_generation_job', 'generate_nai',
  'list_refmod_entries',
  'search_images', 'search_images_by_tags', 'search_images_by_meaning', 'find_similar_images', 'get_image_metadata',
  'upload_image',
  'list_files', 'search_files', 'read_file_text', 'write_text_file', 'edit_file_text',
  'write_binary_file',
  'posts_search', 'posts_read', 'posts_assess', 'posts_propose_knowledge', 'posts_create', 'post_comment',
  'list_image_groups', 'add_images_to_group', 'create_image_group',
  'list_audio_projects', 'list_audio_groups', 'list_audio_candidates', 'order_audio',
  'get_chat_setup_guide', 'propose_chat_profile', 'propose_profile_update',
  'extract_sprite_sheet', 'extract_sprite_sheets_batch',
  'save_video_frame',
  'list_plugin_drafts', 'create_plugin_draft', 'edit_plugin_draft', 'prepare_plugin_install', 'check_plugin_updates',
]);
const CONTENTS_WHOLE_CATEGORY = 4;

function contentsLine(names: string[]) {
  if (names.length <= CONTENTS_WHOLE_CATEGORY) return names.join(', ');
  const shown = names.filter((name) => CONTENTS_PRIMARY_TOOLS.has(name));
  if (!shown.length) shown.push(...names.slice(0, 3));
  const more = names.length - shown.length;
  return [...shown, ...(more > 0 ? [`+${more} more`] : [])].join(', ');
}

/**
 * The chat's own tools and the shared page tools stay in the tool list; everything else may be catalogued. A connected
 * screen's domain tools are always catalogued, so navigating never changes the direct list (the cached prompt prefix).
 */
export function isDirectChatTool(context: McpRequestContext, toolName: string): boolean {
  if (context.chatContext?.directTool === toolName) return true;
  if ((context.workspace || context.workspaces?.length) && toolName.startsWith('workspace_') && toolName !== 'workspace_publish_resources') return true;
  if (CHAT_ROOM_TOOLS.has(toolName) || CHAT_VISION_BUILTIN_TOOLS.has(toolName) || isChatGenerationTool(toolName)) return true;
  if (CHAT_PAGE_TOOLS.has(toolName) && isConnectedChatPageTool(context, toolName)) {
    if (context.fixedDirectTools) return context.fixedDirectTools.has(toolName);
    // Codex caches direct definitions for its process. Newly gained page tools stay reachable via the live catalog
    // until the next reply selects a session with this page signature.
    return context.source !== 'codex-chat' || isConnectedChatPageTool(context, toolName, context.chatContext?.page);
  }
  if (toolName.startsWith(PLUGIN_SERVER_TOOL_PREFIX) && pluginProfileTools(context.chatContext?.threadId).some(tool => tool.name === toolName)) return true;
  return false;
}

/** A `run_tool` call as the tool it runs (for records, judges and permission checks); any other call unchanged. */
export function unwrapCatalogCall(name: string, args: unknown): { tool: string; arguments: unknown } {
  if (name !== CATALOG_RUN_TOOL || !args || typeof args !== 'object') return { tool: name, arguments: args };
  const record = args as Record<string, unknown>;
  return typeof record.tool === 'string' && record.tool
    ? { tool: record.tool, arguments: record.arguments && typeof record.arguments === 'object' ? record.arguments : {} }
    : { tool: name, arguments: args };
}

/** `listed`: false for a tool only a connected page lends; it stays openable and runnable but out of the static contents. */
type PendingTool = { name: string; category: ToolCategoryId; summary: string; args: unknown[]; direct: boolean; listed: boolean };

type ToolConfig = { description?: string; inputSchema?: StandardSchemaWithJSON | z.ZodRawShape };
type ToolHandler = (...input: unknown[]) => CallToolResult | Promise<CallToolResult>;

/** One registration per allowed tool. A catalog lookup converts only the schemas it actually shows. */
export class ToolRegistry {
  readonly names = new Set<string>();
  private readonly entries = new Map<string, {
    description?: string;
    schema?: StandardSchemaWithJSON;
    inputSchema?: Record<string, unknown>;
    handler: ToolHandler;
  }>();

  registerTool(...args: unknown[]) {
    this.names.add(this.add(args));
  }

  add(args: unknown[]) {
    const [name, { description, inputSchema }, handler] = args as [string, ToolConfig, ToolHandler];
    if (this.entries.has(name)) throw new Error(`Tool ${name} is already registered`);
    const schema = inputSchema && !('~standard' in inputSchema) ? z.object(inputSchema) : inputSchema as StandardSchemaWithJSON | undefined;
    this.entries.set(name, { description, schema, handler });
    return name;
  }

  definition(name: string) {
    const entry = this.entries.get(name)!;
    if (!entry.inputSchema) {
      // Both Zod and forwarded JSON schemas expose the same Standard Schema interface used by the MCP SDK.
      const json = entry.schema?.['~standard'].jsonSchema.input({ target: 'draft-2020-12' }) ?? { properties: {} };
      if (json.type !== undefined && json.type !== 'object') throw new Error(`Expected object input schema for ${name}`);
      entry.inputSchema = { type: 'object', ...json };
    }
    return { name, description: entry.description, inputSchema: entry.inputSchema };
  }

  async invoke(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<CallToolResult> {
    signal.throwIfAborted();
    const entry = this.entries.get(name);
    if (!entry) return errorResult(`Unknown or not permitted tool: ${name}`);
    try {
      const ctx = { mcpReq: { signal } };
      if (!entry.schema) return await entry.handler(ctx);
      const parsed = await entry.schema['~standard'].validate(args);
      signal.throwIfAborted();
      if (parsed.issues) {
        const message = parsed.issues.map(({ path, message }) => path?.length
          ? `${path.map(p => String(typeof p === 'object' ? p.key : p)).join('.')}: ${message}` : message).join(', ');
        return errorResult(`Input validation error: Invalid arguments for tool ${name}: ${message}`);
      }
      return await entry.handler(parsed.value, ctx);
    } catch (error) {
      signal.throwIfAborted();
      return errorResult(error);
    }
  }
}

const catalogNames = new WeakMap<McpServer | ToolRegistry, string[]>();
/** The tools a server offers through its catalog (empty when it lists everything directly). */
export function catalogToolNames(server: McpServer | ToolRegistry): string[] {
  return catalogNames.get(server) ?? [];
}

function firstSentence(description: string) {
  const sentence = description.split(/(?<=\.)\s|\n/)[0] ?? description;
  return sentence.length > 140 ? `${sentence.slice(0, 139)}…` : sentence;
}

/**
 * Collects the catalogued tools while the server is built, then either lists them directly (few of them) or puts them
 * behind `open_tools` / `run_tool`.
 */
export function createToolCatalog(server: McpServer | ToolRegistry, registerDirect: (args: unknown[]) => void, remainingTokens?: () => number, chatContext?: McpRequestContext['chatContext'], forceCatalog = false, minTools = CATALOG_MIN_TOOLS) {
  const pending: PendingTool[] = [];
  return {
    add(name: string, category: ToolCategoryId, args: unknown[], direct = false, listed = true) {
      const description = (args[1] as { description?: unknown } | undefined)?.description;
      pending.push({ name, category, summary: typeof description === 'string' ? firstSentence(description) : '', args, direct, listed });
    },
    install() {
      // Direct tools can be looked up by query/name too, but never become catalog-only or run_tool targets.
      const catalogued = pending.filter((tool) => !tool.direct);
      if (!forceCatalog && catalogued.length < minTools) {
        for (const tool of catalogued) registerDirect(tool.args);
        return;
      }
      const registry = server instanceof ToolRegistry ? server : new ToolRegistry();
      for (const tool of pending) if (!tool.direct || registry !== server) registry.add(tool.args);
      const byName = new Map(pending.map((tool) => [tool.name, tool]));
      catalogNames.set(server, catalogued.map((tool) => tool.name));

      /** The tools whose full definition this server has already shown (opened, or returned with a failed call). */
      const seen = new Set<string>();
      const categories = [...new Set(catalogued.map((tool) => tool.category))];
      // The description is part of the cached prompt prefix: tools a page lends for now stay out of it.
      const listed = catalogued.filter((tool) => tool.listed);
      const contents = [...new Set(listed.map((tool) => tool.category))].map((category) => `- ${category}: ${TOOL_CATEGORIES[category]}\n  ${contentsLine(listed.filter((tool) => tool.category === category).map((tool) => tool.name))}`).join('\n');
      registerDirect([CATALOG_OPEN_TOOL, { description: [
        'The CoNAI app tools beyond this list, as a table of contents (category: what it covers, then its main tools; "+N more" are listed when you open the category).',
        'Open exact tool names for input schemas. A category or query returns schemas if they fit, summaries otherwise. Call catalogued tools with run_tool and direct tools by name.',
        'A tool named in your instructions or in earlier replies that is not in your tool list is one of these.',
        'Contents:',
        contents,
      ].join('\n'), inputSchema: z.object({
        category: z.string().optional().describe('A category id from the contents, e.g. "audio"'),
        tools: z.array(z.string()).max(20).optional().describe('Tool names to open; with a category, only these'),
        query: z.string().trim().max(200).optional().describe('Words to match in tool names and descriptions; filters the selection'),
        detail: z.enum(['summary', 'schema']).optional().describe('Force a short summary list or complete input schemas (paged if needed).'),
        max_tokens: z.number().int().min(256).max(12000).optional().describe('Approximate response token budget, also limited by remaining chat context'),
        offset: z.number().int().min(0).optional().describe('Continue the same selection from next_offset in the previous result'),
      }) }, async ({ category, tools, query, detail, max_tokens = 3000, offset = 0 }: { category?: string; tools?: string[]; query?: string; detail?: 'summary' | 'schema'; max_tokens?: number; offset?: number }) => {
        const terms = (query ?? '').toLowerCase().split(/\s+/).filter(Boolean);
        // Named tools narrow the selection: a model that names a tool and its category wants that tool, and a whole
        // category's schemas beside it would cost thousands of tokens it did not ask for.
        const named = (tools ?? []).filter((name) => byName.has(name));
        const wanted = new Set([
          ...(named.length ? named : category ? catalogued.filter((tool) => tool.category === category).map((tool) => tool.name) : []),
          ...(!category && !tools?.length && terms.length ? pending.map((tool) => tool.name) : []),
        ]);
        for (const name of wanted) {
          const tool = byName.get(name)!;
          const text = `${name} ${(tool.args[1] as { description?: string })?.description ?? tool.summary}`.toLowerCase();
          if (!isChatProposalToolAvailable(chatContext, name) || !terms.every((term) => text.includes(term))) wanted.delete(name);
        }
        if (wanted.size === 0) return errorResult(`Nothing to open. Pass "tools": ["<name>"], a "category" or a "query". Categories: ${categories.join(', ')}.`);
        const selected = pending.filter((tool) => wanted.has(tool.name)).slice(offset);
        const adaptive = detail === undefined && !tools?.length && offset === 0;
        const budget = Math.max(0, Math.min(max_tokens, remainingTokens?.() ?? max_tokens) - 150);
        const page = (mode: 'schema' | 'summary') => {
          const opened: Array<{ name: string; description?: string; input_schema?: unknown; direct?: boolean }> = [];
          let chars = 0;
          let tokens = 0;
          for (const entry of selected) {
            const tool = mode === 'schema' ? registry.definition(entry.name) : undefined;
            const definition = {
              name: entry.name,
              ...(tool ? { description: tool.description, input_schema: slimToolSchema(tool.inputSchema) } : { description: entry.summary }),
              ...(entry.direct ? { direct: true } : {}),
            };
            const serialized = JSON.stringify(definition);
            const cost = rawTokenEstimate(serialized);
            if (tokens + cost > budget || ((adaptive || opened.length > 0) && chars + serialized.length > CATALOG_PAGE_CHARS)) {
              if (!opened.length) return { opened, cost };
              break;
            }
            opened.push(definition);
            chars += serialized.length;
            tokens += cost;
          }
          return { opened };
        };
        let mode = detail ?? 'schema';
        let result = page(mode);
        if (adaptive && result.opened.length < selected.length) {
          mode = 'summary';
          result = page(mode);
        }
        const { opened, cost } = result;
        if (cost !== undefined && mode === 'summary') return errorResult(`Summary of ${selected[0].name} needs about ${cost + 150} tokens. Increase max_tokens when context permits.`);
        if (cost !== undefined) return errorResult(`Definition of ${selected[0].name} needs about ${cost + 150} tokens. Use detail="summary" to browse, or open that tool alone with a larger max_tokens when context permits. The schema was not cut.`);
        // Only schemas actually sent count as seen for run_tool's error recovery.
        if (mode === 'schema') for (const tool of opened) seen.add(tool.name);
        const nextOffset = offset + opened.length;
        return { content: [{ type: 'text' as const, text: JSON.stringify({
          tools: opened,
          ...(mode === 'summary' ? { note: 'Open exact tool names with tools: [...] to get their input schemas.' } : {}),
          ...(opened.length < selected.length ? { next_offset: nextOffset, remaining: selected.length - opened.length, continue_with: { category, tools, query, detail: mode, max_tokens, offset: nextOffset } } : {}),
          call_with: opened.some((tool) => tool.direct)
            ? `Tools marked direct are already available: call them by name with their arguments, not through ${CATALOG_RUN_TOOL}. For other tools: ${CATALOG_RUN_TOOL} {"tool": "<name>", "arguments": {…}}`
            : `${CATALOG_RUN_TOOL} {"tool": "<name>", "arguments": {…}}`,
        }) }] };
      }]);

      registerDirect([CATALOG_RUN_TOOL, { description: 'Run a catalogued tool with its arguments. If needed, use open_tools with exact names for schemas or browse by category or query first.', inputSchema: z.object({
        tool: z.string().describe('The tool name, e.g. "create_audio_folder"'),
        arguments: z.record(z.string(), z.unknown()).optional().describe('The tool\'s arguments, as its input schema describes'),
      }) }, async ({ tool, arguments: args }: { tool: string; arguments?: Record<string, unknown> }, ctx: { mcpReq: { signal: AbortSignal } }) => {
        if (!byName.has(tool)) return errorResult(`Unknown tool: ${tool}. See the contents of ${CATALOG_OPEN_TOOL}.`);
        if (byName.get(tool)?.direct) return errorResult(`${tool} is available directly. Call ${tool} with its arguments, not through ${CATALOG_RUN_TOOL}. ${CATALOG_OPEN_TOOL} {"tools":["${tool}"]} shows its schema.`);
        const refused = chatProposalToolRefusal(chatContext, tool);
        if (refused) return errorResult(refused);
        try {
          const result = await registry.invoke(tool, args ?? {}, ctx.mcpReq.signal);
          const content = Array.isArray(result.content) ? result.content as Array<{ type?: string; text?: string }> : [];
          if (!result.isError) return result;
          // A failed call comes back with what the next one needs, so it can be right without another lookup: the
          // whole definition when this reply never opened the tool (the model called it from memory or by guess; its
          // description may hold the format the arguments follow), the schema alone for wrong arguments after that.
          const blind = !seen.has(tool);
          if (!blind && !content.some((part) => part.type === 'text' && part.text?.includes('Input validation error'))) return result;
          const listed = registry.definition(tool);
          const schema = slimToolSchema(listed.inputSchema);
          seen.add(tool);
          return { ...result, content: [...content, { type: 'text' as const, text: blind
            ? `Definition of ${tool} (from open_tools): ${JSON.stringify({ description: listed.description, input_schema: schema })}`
            : `Input schema of ${tool} (from open_tools): ${JSON.stringify(schema)}` }] };
        } catch (error) {
          return errorResult(`${error instanceof Error ? error.message : String(error)} (open_tools {"tools": ["${tool}"]} shows its input schema)`);
        }
      }]);
    },
  };
}
