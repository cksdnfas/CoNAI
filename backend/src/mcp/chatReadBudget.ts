import { CHAT_PROFILE_DEFAULTS, type ChatExecutionContext, type PluginDraftFile, type StoredFileText } from '@conai/shared';
import { ChatProfileStore } from '../services/codex-chat/chatProfiles';
import { jsonStringPrefix } from '../utils/json';

/** Leave room for metadata, data delimiters and continuation instructions, even on a small profile. */
export function chatReadBudget(chat: ChatExecutionContext, requested: number) {
  const outputLimit = chat.knowledgeOutputLimit ?? ChatProfileStore.find(chat.profileId)?.toolOutputLimit ?? CHAT_PROFILE_DEFAULTS.toolOutputLimit;
  return { outputLimit, limit: Math.min(requested, Math.floor(outputLimit * 2 / 3), outputLimit - 320) };
}

/** Escaping can still expand a JSON chunk. Resume at the actual cut, in file bytes or draft UTF-16 units. */
export function fitChatJsonRead(read: StoredFileText | PluginDraftFile, outputLimit: number, draftOffset = 0) {
  if (JSON.stringify(read).length <= outputLimit) return read;
  const frame = JSON.stringify({ ...read, text: '', nextOffset: Number.MAX_SAFE_INTEGER }).length;
  const text = jsonStringPrefix(read.text, outputLimit - frame + 2);
  if (!text) throw new Error('The file metadata exceeds the chat tool output limit.');
  const nextOffset = 'offset' in read
    ? (read.nextOffset ?? read.size) - Buffer.byteLength(read.text.slice(text.length))
    : draftOffset + text.length;
  return { ...read, text, nextOffset };
}
