import type { McpServer } from '@modelcontextprotocol/server';
import { callPluginServerTool, pluginServerTools } from '../../services/plugins/pluginServerTools';
import { checkToolImages } from '../../services/toolResultImages';
import type { McpRequestContext } from '../context';
import { forwardedToolInputSchema } from '../forwardedToolSchema';

/**
 * Tools plugin server modules registered (`p_<plugin>_<tool>`), under the scope each module gave its tool, so each
 * profile's scopes and tool list decide as for any app tool. They run as the requester of the call.
 */
export function registerPluginServerTools(server: McpServer, context: McpRequestContext): void {
  for (const tool of pluginServerTools()) {
    server.registerTool(tool.name, {
      description: `${tool.description || tool.localName} (Plugin: ${tool.pluginId}.)`,
      inputSchema: forwardedToolInputSchema(tool.inputSchema),
    }, async (args: unknown, extra: unknown) => {
      const signal = (extra as { mcpReq?: { signal?: AbortSignal } } | undefined)?.mcpReq?.signal;
      const result = await callPluginServerTool(tool.name, (args ?? {}) as Record<string, unknown>, context.requester, signal, context.chatContext, context.source === 'plugin' ? context.pluginPublicScope : undefined);
      // A plugin calling its own tool gets the result as it is; a model only what its provider can read.
      return (context.source === 'plugin' ? result : { ...result, content: await checkToolImages(result.content) }) as never;
    });
  }
}
