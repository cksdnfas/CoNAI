import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { fileWriteSource, type McpRequestContext } from '../context';
import { errorResult, textResult } from '../toolResults';
import { contextContentLimit } from '../../services/codex-chat/chatContentRating';
import { pullAgentPcFileToConai, pushConaiFileToAgentPc } from '../../services/agentPcFiles';

const fileIdSchema = z.string().regex(/^[a-f0-9]{32}$/);
const mediaHashSchema = z.string().trim().regex(/^(?:[a-f0-9]{48}|[a-f0-9]{32})$/);
/** Files in one pull call; results stay well under a profile's tool output limit. */
const MAX_PULL_FILES = 20;
const instanceIdSchema = z.string().regex(/^[a-z][a-z0-9]{0,15}$/);

/**
 * Binary file/image transfer tools bridging CoNAI (shared file store, library, chat attachments)
 * and isolated Docker Agent PCs (/data/workspace) without routing binary bytes through LLM tokens.
 */
export function registerAgentPcTools(server: McpServer, context: McpRequestContext): void {
  if (!context.requester) return;

  server.registerTool(
    'agent_pc_pull_file',
    {
      description:
        'Pull files or images directly from an Agent PC /data/workspace into CoNAI shared file store (and optionally import images/videos into the library so they display inline in chat). Several files: one call with remote_paths. Show pulled files in chat with a `files: <file_id>` line inside a ```card block.',
      inputSchema: z.object({
        remote_path: z
          .string()
          .min(1)
          .max(500)
          .optional()
          .describe('Relative path inside the Agent PC /data/workspace (e.g. "shots/page.png" or "downloads/report.pdf").'),
        remote_paths: z
          .array(z.string().min(1).max(500))
          .min(1)
          .max(MAX_PULL_FILES)
          .optional()
          .describe('Several paths instead of remote_path. Returns files in the same order; one that failed has an error and the rest are still saved.'),
        instance_id: instanceIdSchema
          .optional()
          .describe('Agent PC ID. Optional for the profile connected to a PC, or when only one is registered.'),
        file_name: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional target filename in CoNAI shared file store (defaults to remote basename; remote_path only).'),
        folder_id: fileIdSchema
          .nullable()
          .optional()
          .describe('Optional CoNAI shared folder ID; omit to save under "에이전트 PC/<instance_id>".'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Overwrite existing file with the same name (default false; auto-renames on collision).'),
        import_to_library: z
          .boolean()
          .optional()
          .describe('For image/video files: also import into CoNAI library so the image renders inline in chat and appears in the gallery (default false).'),
        group_path: z
          .string()
          .trim()
          .min(1)
          .max(200)
          .optional()
          .describe('Optional library group path when import_to_library is true (defaults to "에이전트 PC").'),
      }),
    },
    async ({ remote_path, remote_paths, instance_id, file_name, folder_id, overwrite, import_to_library, group_path }) => {
      try {
        if ((remote_path === undefined) === (remote_paths === undefined)) throw new Error('Pass exactly one of remote_path or remote_paths.');
        if (remote_paths && file_name !== undefined) throw new Error('file_name works only with remote_path.');
        const pull = (remotePath: string) => pullAgentPcFileToConai({
          instanceId: instance_id,
          profileId: context.chatContext?.profileId,
          remotePath,
          requester: context.requester,
          folderId: folder_id,
          fileName: file_name,
          overwrite,
          importToLibrary: import_to_library,
          groupPath: group_path,
          writeSource: fileWriteSource(context),
        });
        if (remote_path !== undefined) return textResult(await pull(remote_path));
        const files = [];
        for (const path of remote_paths!) {
          files.push(await pull(path).catch((error: unknown) => ({ remote_path: path, error: error instanceof Error ? error.message : String(error) })));
        }
        const failed = files.filter((file) => 'error' in file).length;
        const result = textResult({ saved: files.length - failed, failed, files });
        return failed === files.length ? { ...result, isError: true } : result;
      } catch (error) {
        return errorResult(error);
      }
    },
  );

  server.registerTool(
    'agent_pc_push_file',
    {
      description:
        'Send a file or image from CoNAI (a file attached to this chat, a shared file-store file_id, or a library composite_hash) directly into an Agent PC /data/workspace so EGO browser or scripts can upload or process it.',
      inputSchema: z.object({
        file_id: fileIdSchema
          .optional()
          .describe('32-char ID of a file attached to this chat or stored in CoNAI shared file store. Pass exactly one of file_id or composite_hash.'),
        composite_hash: mediaHashSchema
          .optional()
          .describe('Composite hash of an image/video in CoNAI library. Pass exactly one of file_id or composite_hash.'),
        instance_id: instanceIdSchema
          .optional()
          .describe('Agent PC ID. Optional for the profile connected to a PC, or when only one is registered.'),
        remote_path: z
          .string()
          .trim()
          .min(1)
          .max(500)
          .optional()
          .describe('Relative destination path inside /data/workspace (defaults to "inbox/<filename>").'),
      }),
    },
    async ({ file_id, composite_hash, instance_id, remote_path }) => {
      try {
        const pushed = await pushConaiFileToAgentPc({
          instanceId: instance_id,
          profileId: context.chatContext?.profileId,
          remotePath: remote_path,
          requester: context.requester,
          threadId: context.chatContext?.threadId,
          contentLimit: contextContentLimit(context),
          fileId: file_id,
          compositeHash: composite_hash,
        });
        return textResult(pushed);
      } catch (error) {
        return errorResult(error);
      }
    },
  );
}
