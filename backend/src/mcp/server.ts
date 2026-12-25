import { McpServer } from '@modelcontextprotocol/server';
import { registerPromptTools } from './tools/promptTools';
import { registerGenerationTools } from './tools/generationTools';
import { registerImageTools } from './tools/imageTools';
import { registerImageLibraryTools } from './tools/imageLibraryTools';
import { registerImageGroupTools } from './tools/imageGroupTools';
import { registerResourceTools } from './tools/resourceTools';
import { registerPromptOrganizationTools } from './tools/promptOrganizationTools';
import { registerGraphWorkflowTools } from './tools/graphWorkflowTools';
import { ALL_MCP_HTTP_SCOPES, CHAT_PAGE_TOOLS, isChatMcpSource, isConnectedChatPageTool, type McpRequestContext } from './context';
import { ChatProfileStore } from '../services/codex-chat/chatProfiles';
import { registerChatGenerationTools } from './tools/chatGenerationTools';
import { registerWorkflowTransferTools } from './tools/workflowTransferTools';
import { registerPromptPresetTools } from './tools/promptPresetTools';
import { registerPromptResourceProposalTools } from './tools/promptResourceProposalTools';
import { registerAutomationTools } from './tools/automationTools';
import { registerCharacterLibraryTools } from './tools/characterLibraryTools';
import { registerArtStyleTools } from './tools/artStyleTools';
import { registerRefModEntryTools } from './tools/refmodEntryTools';
import { registerFileStoreTools } from './tools/fileStoreTools';
import { registerPluginTools } from './tools/pluginTools';
import { registerPluginAuthoringTools } from './tools/pluginAuthoringTools';
import { registerWorkspaceTools } from './tools/workspaceTools';
import { chatWorkspaces } from '../services/codex-chat/chatWorkspace';
import { registerChatLinkedFileTools } from './tools/chatLinkedFileTools';
import { registerChatSkillTools } from './tools/chatSkillTools';
import { registerChatSettingsTools } from './tools/chatSettingsTools';
import { registerPostTools } from './tools/postTools';
import { registerEmoticonTools } from './tools/emoticonTools';
import { registerWallpaperTools } from './tools/wallpaperTools';
import { registerChatRoomTools } from './tools/chatRoomTools';
import { registerChatRoomListTools } from './tools/chatRoomListTools';
import { registerChatLoreTools } from './tools/chatLoreTools';
import { registerChatSetupTools } from './tools/chatSetupTools';
import { registerChatPageTools } from './tools/chatPageTools';
import { registerChatTaskTools } from './tools/chatTaskTools';
import { registerChatChoiceTools } from './tools/chatChoiceTools';
import { registerChatFormTools } from './tools/chatFormTools';
import { registerChatAgentTools } from './tools/chatAgentTools';
import { registerSpriteTools } from './tools/spriteTools';
import { registerImageResizeTools } from './tools/imageResizeTools';
import { registerMediaEditTools } from './tools/mediaEditTools';
import { registerAudioTools } from './tools/audioTools';
import { registerAudioGenerationTools } from './tools/audioGenerationTools';
import { registerAudioEditExportTools } from './tools/audioEditExportTools';
import { registerWebTools } from './tools/webTools';
import { registerAgentPcTools } from './tools/agentPcTools';
import { registerExternalMcpTools } from './tools/externalMcpTools';
import { registerPluginServerTools } from './tools/pluginServerTools';
import { findPluginServerTool } from '../services/plugins/pluginServerTools';
import { isContextToolAllowed, requireMcpToolAccess } from './toolAccess';
import { ChatGenerationPresetStore } from '../services/codex-chat/chatGenerationPresets';
import { CATALOG_RUN_TOOL, catalogToolNames, createToolCatalog, DIRECT_ALLOWLIST_MAX, isDirectChatTool, ToolRegistry, type ToolCategoryId } from './toolCatalog';
import { registerAppGuideTools } from './tools/appGuideTools';
import { chatResultMediaRecorder } from '../services/codex-chat/chatResultMediaGrants';
import { refuseSkillLoop } from '../services/codex-chat/chatSkillLoop';

type ToolRegistrar = (server: McpServer, context: McpRequestContext) => void;
// These native result formats contain actual lookup rows, not arbitrary text, echoed inputs or download errors.
const NATIVE_IMAGE_LOOKUP_RESULTS = new Set([
  'search_images', 'search_images_by_tags', 'search_images_by_meaning', 'find_similar_images',
  'get_image_metadata', 'get_generation_history',
]);
// Only names and registrar functions are shared; handlers and their account/workspace context are never cached.
const pluginToolRegistrars = new Map<string, ToolRegistrar>();

export function createMcpServer(context: McpRequestContext = { scopes: ALL_MCP_HTTP_SCOPES }): McpServer {
  const server = new McpServer({ name: 'conai', version: '2.1.0' });
  registerTools(server, context);
  return server;
}

/** A reply owns its handlers, including the catalog's seen definitions and the current permission context. */
export function createInProcessToolRegistry(context: McpRequestContext) {
  const registry = new ToolRegistry();
  registerTools(registry, context);
  const catalogTools = new Set(catalogToolNames(registry));
  return {
    tools: Array.from(registry.names, name => registry.definition(name)),
    names: registry.names,
    catalogTools,
    call(name: string, args: Record<string, unknown>, signal = new AbortController().signal) {
      return catalogTools.has(name)
        ? registry.invoke(CATALOG_RUN_TOOL, { tool: name, arguments: args }, signal)
        : registry.invoke(name, args, signal);
    },
  };
}

function registerTools(server: McpServer | ToolRegistry, context: McpRequestContext) {
  context = { ...context, workspace: context.source === 'plugin' ? context.workspace : undefined, workspaces: isChatMcpSource(context.source) ? context.workspaces ?? chatWorkspaces(context.requester, context.chatContext?.threadId, context.chatContext?.profileId) : undefined };

  const originalRegister = server.registerTool.bind(server) as (...toolArgs: unknown[]) => unknown;
  const registerDirect = (args: unknown[]) => { originalRegister(...args); };
  const singlePluginTool = context.source === 'plugin' && context.omitPluginTools && context.toolAllowlist?.length === 1
    ? context.toolAllowlist[0] : undefined;
  const selectedRegistrar = singlePluginTool
    ? findPluginServerTool(singlePluginTool) ? registerPluginServerTools
      : singlePluginTool.startsWith('workspace_') ? registerWorkspaceTools : pluginToolRegistrars.get(singlePluginTool)
    : undefined;
  let currentRegistrar: ToolRegistrar | undefined;
  const registerSelected = (registrar: ToolRegistrar) => {
    if (selectedRegistrar && selectedRegistrar !== registrar) return;
    currentRegistrar = registrar;
    // Existing registrars are typed against McpServer but only consume registerTool.
    try { registrar(server as McpServer, context); } finally { currentRegistrar = undefined; }
  };
  // Chat agents get the app tools as a table of contents (toolCatalog.ts); other clients list every tool. With a page
  // assistant the catalog is kept even for few tools, so page tools coming and going never flip the direct list.
  const chatContext = context.chatContext;
  const catalog = !context.research && isChatMcpSource(context.source) && context.toolCatalog !== false
    ? createToolCatalog(server, registerDirect, context.toolCatalogBudget, chatContext, !!chatContext && (!!chatContext.page || !!ChatProfileStore.pageAssistEnabled(chatContext.profileId)),
      // A few chat-wide tools join the listed ones, hence the room above the list itself.
      context.toolAllowlist?.length && context.toolAllowlist.length <= DIRECT_ALLOWLIST_MAX ? DIRECT_ALLOWLIST_MAX * 2 : undefined) : null;
  // The same context without its page: a domain tool it does not allow is only lent by the page for now.
  let pagelessContext: McpRequestContext | undefined;
  const lentByPage = (toolName: string) => !!chatContext?.page && isConnectedChatPageTool(context, toolName)
    && (CHAT_PAGE_TOOLS.has(toolName) || !isContextToolAllowed(pagelessContext ??= { ...context, chatContext: { ...chatContext, page: undefined } }, toolName));
  let category: ToolCategoryId = 'chat';
  const inCategory = (id: ToolCategoryId, register: () => void) => { category = id; register(); category = 'chat'; };
  if (isChatMcpSource(context.source) && context.generationPresetSnapshot === undefined) context.generationPresetSnapshot = JSON.stringify(ChatGenerationPresetStore.resolve(context.generationPresetIds ?? []));
  server.registerTool = ((...args: unknown[]) => {
    const toolName = typeof args[0] === 'string' ? args[0] : '';
    if (context.source === 'plugin' && currentRegistrar && currentRegistrar !== registerPluginServerTools && currentRegistrar !== registerExternalMcpTools) {
      pluginToolRegistrars.set(toolName, currentRegistrar);
    }
    if (!isContextToolAllowed(context, toolName)) return undefined;
    const handler = args[args.length - 1];
    const nativeImageResult = currentRegistrar === registerImageTools && NATIVE_IMAGE_LOOKUP_RESULTS.has(toolName)
      || currentRegistrar === registerEmoticonTools && (toolName === 'view_images' || toolName === 'view_media_frames')
      || currentRegistrar === registerAgentPcTools && toolName === 'agent_pc_pull_file';
    if (typeof handler === 'function' && (isChatMcpSource(context.source) || context.requester || context.keyGroup !== undefined)) {
      args[args.length - 1] = async (...input: unknown[]) => {
        try {
          if (context.research && context.source === 'codex-chat') {
            context.research.validateSources(context.requester!, context.chatContext!.profileId);
            if (!context.research.takeTool()) throw new Error('A summary has no tools. Answer only from the text already supplied.');
          }
          requireMcpToolAccess(context, toolName, input[0] as Record<string, unknown> | undefined);
          refuseSkillLoop(chatContext, toolName, input[0] as Record<string, unknown> | undefined);
        }
        catch (error) { return { isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] }; }
        const recordMedia = nativeImageResult ? chatResultMediaRecorder(context, toolName) : undefined;
        const result = await handler(...input);
        recordMedia?.(result);
        return result;
      };
    }
    if (catalog && !isDirectChatTool(context, toolName)) {
      catalog.add(toolName, category, args, false, !lentByPage(toolName));
      return undefined;
    }
    catalog?.add(toolName, category, args, true);
    return originalRegister(...args);
  }) as typeof server.registerTool;

  inCategory('prompts', () => {
    registerSelected(registerPromptTools);
    registerSelected(registerPromptPresetTools);
    registerSelected(registerPromptOrganizationTools);
    registerSelected(registerResourceTools);
    registerSelected(registerPromptResourceProposalTools);
  });
  inCategory('characters', () => {
    registerSelected(registerCharacterLibraryTools);
    registerSelected(registerArtStyleTools);
  });
  inCategory('generation', () => {
    registerSelected(registerGenerationTools);
    registerSelected(registerChatGenerationTools);
    registerSelected(registerRefModEntryTools);
  });
  inCategory('workflows', () => {
    registerSelected(registerGraphWorkflowTools);
    registerSelected(registerWorkflowTransferTools);
    registerSelected(registerAutomationTools);
  });
  inCategory('images', () => {
    registerSelected(registerImageTools);
    registerSelected(registerImageLibraryTools);
    registerSelected(registerImageResizeTools);
    registerSelected(registerMediaEditTools);
  });
  inCategory('files', () => registerSelected(registerFileStoreTools));
  inCategory('files', () => registerSelected(registerWorkspaceTools));
  if (!context.omitPluginTools) inCategory('plugins', () => {
    registerSelected(registerPluginTools);
    registerSelected(registerPluginAuthoringTools);
  });
  inCategory('posts', () => registerSelected(registerPostTools));
  inCategory('image_groups', () => registerSelected(registerImageGroupTools));
  inCategory('emoticons', () => registerSelected(registerEmoticonTools));
  inCategory('wallpaper', () => registerSelected(registerWallpaperTools));
  inCategory('audio', () => {
    registerSelected(registerAudioTools);
    registerSelected(registerAudioGenerationTools);
    registerSelected(registerAudioEditExportTools);
  });
  registerSelected(registerChatRoomTools);
  registerSelected(registerChatRoomListTools);
  registerSelected(registerChatTaskTools);
  registerSelected(registerChatChoiceTools);
  registerSelected(registerChatFormTools);
  registerSelected(registerChatAgentTools);
  registerSelected(registerChatLoreTools);
  registerSelected(registerChatLinkedFileTools);
  registerSelected(registerChatSkillTools);
  registerSelected(registerChatSettingsTools);
  inCategory('chat_setup', () => registerSelected(registerChatSetupTools));
  registerSelected(registerChatPageTools);
  inCategory('sprite', () => registerSelected(registerSpriteTools));
  inCategory('web', () => registerSelected(registerWebTools));
  inCategory('external', () => {
    registerSelected(registerExternalMcpTools);
    registerSelected(registerAgentPcTools);
  });
  inCategory('plugins', () => registerSelected(registerPluginServerTools));
  inCategory('guide', () => registerSelected(registerAppGuideTools));
  catalog?.install();
}
