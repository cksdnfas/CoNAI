import type { ChatExecutionContext } from '@conai/shared'
import { chatPageToolSignature, type McpRequester } from '../../mcp/context'
import type { ChatResearchExecution } from './chatResearch'
import { createInProcessToolRegistry } from '../../mcp/server'
import { slimToolSchema } from '../../mcp/toolSchemaSlim'
import type { ChatScope } from './chatSettings'
import type { ChatCompletionTool } from './llmChatCompletion'
import { currentChatPage } from './chatPageBridge'
import { ChatProfileStore } from './chatProfiles'
import { pluginServerToolsSignature } from '../plugins/pluginServerTools'

export type ChatMcpToolResult = { content?: unknown[]; structuredContent?: unknown; isError?: boolean }

/** One registry per reply, replaced synchronously when its page or installed tools change. */
export async function openChatMcpBridge(requester: McpRequester, scopes: ChatScope[], toolAllowlist: string[] | null = null, options: { generationPresetIds?: number[]; chatContext?: ChatExecutionContext; allowEmpty?: boolean; contentRatingLimit?: number | null; toolCatalog?: boolean; toolCatalogBudget?: () => number; research?: ChatResearchExecution; source?: 'codex-chat' | 'llm-chat'; composerPreview?: boolean; profilePreview?: boolean; workspaces?: import('@conai/shared').WorkspaceBinding[] } = {}) {
  const chatTools: ChatCompletionTool[] = []
  const catalogTools = new Set<string>()
  let fixedDirectTools: ReadonlySet<string> | undefined
  const chatContext = options.chatContext ? { ...options.chatContext } : undefined
  const livePage = () => chatContext?.page ? currentChatPage(requester, chatContext.page) : undefined
  const signature = () => `${chatPageToolSignature(livePage())}|assist:${chatContext ? ChatProfileStore.pageAssistEnabled(chatContext.profileId) : false}|plugins:${pluginServerToolsSignature()}`
  const closed = new AbortController()
  const bind = () => {
    const registry = createInProcessToolRegistry({ scopes: [...scopes], requester, source: options.source ?? 'llm-chat', toolAllowlist, generationPresetIds: options.generationPresetIds ?? [], chatContext, contentRatingLimit: options.contentRatingLimit, toolCatalog: options.toolCatalog, fixedDirectTools, toolCatalogBudget: options.toolCatalogBudget, research: options.research, composerPreview: options.composerPreview, profilePreview: options.profilePreview, workspaces: options.workspaces })
    chatTools.splice(0, chatTools.length, ...registry.tools.map((tool): ChatCompletionTool => ({
      type: 'function', function: { name: tool.name, description: tool.description, parameters: slimToolSchema(tool.inputSchema) },
    })))
    catalogTools.clear()
    for (const name of registry.catalogTools) catalogTools.add(name)
    return registry
  }
  let boundSignature = signature()
  let binding = bind()
  const refresh = () => {
    if (closed.signal.aborted) return false
    const nextSignature = signature()
    if (nextSignature === boundSignature) return false
    binding = bind()
    boundSignature = nextSignature
    return true
  }

  return {
    tools: chatTools,
    catalogTools,
    freezeDirectTools() { fixedDirectTools ??= binding.names },
    async refresh() { return refresh() },
    async call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<ChatMcpToolResult> {
      const active = signal ? AbortSignal.any([signal, closed.signal]) : closed.signal
      active.throwIfAborted()
      refresh()
      // Stop waiting even for handlers which cannot interrupt their underlying work.
      try {
        return await new Promise<ChatMcpToolResult>((resolve, reject) => {
          const abort = () => reject(active.reason)
          active.addEventListener('abort', abort, { once: true })
          binding.call(name, args, active).then(resolve, reject).finally(() => active.removeEventListener('abort', abort))
        })
      } finally { refresh() }
    },
    async close() { closed.abort() },
  }
}

export type ChatMcpBridge = Awaited<ReturnType<typeof openChatMcpBridge>>
