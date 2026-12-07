import { PromptCollectionModel } from '../models/PromptCollection';
import { PromptGroupService } from './promptGroupService';
import { SynonymService } from './synonymService';
import { isProtectedLoRAGroup } from './promptCollectionProtection';
import { PromptGroupModel } from '../models/PromptGroup';
import { db } from '../database/init';
import { getPromptCollectionTableName } from '../utils/promptTables';

export class PromptCollectionMutationError extends Error {
  constructor(message: string, readonly status: 400 | 409 = 409) { super(message); }
}

export class PromptCollectionMutationService {
  static async setSynonyms(mainPrompt: string, synonyms: string[], type: 'positive' | 'negative' | 'auto' = 'positive') {
    try {
      return await SynonymService.setSynonymsAndMerge(mainPrompt, synonyms, type);
    } catch (error) {
      console.error('Error setting synonyms:', error);
      throw error;
    }
  }

  static async removeSynonym(mainPromptId: number, synonymToRemove: string, type: 'positive' | 'negative' | 'auto' = 'positive') {
    try {
      return await SynonymService.removeSynonym(mainPromptId, synonymToRemove, type);
    } catch (error) {
      console.error('Error removing synonym:', error);
      throw error;
    }
  }

  static async setGroupId(promptId: number, groupId: number | null, type: 'positive' | 'negative' | 'auto' = 'positive') {
    try {
      const prompt = await PromptCollectionModel.findById(promptId, type);
      if (prompt?.group_id && PromptGroupService.isDanbooruManagedGroupId(prompt.group_id, type)) {
        throw new Error('Danbooru auto-group prompts are managed automatically');
      }
      if (groupId !== null && PromptGroupService.isDanbooruManagedGroupId(groupId, type)) {
        throw new Error('Danbooru auto-groups are managed automatically');
      }
      return await PromptCollectionModel.setGroupId(promptId, groupId, type);
    } catch (error) {
      console.error('Error setting group ID:', error);
      throw error;
    }
  }

  static async deletePrompt(id: number, type: 'positive' | 'negative' | 'auto' = 'positive'): Promise<boolean> {
    return this.deletePromptInTransaction(id, type);
  }

  /** Synchronous domain validation is shared by single deletes and the atomic bulk transaction. */
  private static deletePromptInTransaction(id: number, type: 'positive' | 'negative' | 'auto'): boolean {
    try {
      if (!Number.isSafeInteger(id) || id <= 0) throw new PromptCollectionMutationError('Invalid prompt ID', 400);
      if (!['positive', 'negative', 'auto'].includes(type)) throw new PromptCollectionMutationError('Invalid prompt type', 400);
      const prompt = PromptCollectionModel.findById(id, type);
      if (prompt?.group_id) {
        const group = PromptGroupModel.findById(prompt.group_id, type);
        if (isProtectedLoRAGroup(group)) {
          throw new PromptCollectionMutationError('LoRA prompts are protected');
        }
        if (PromptGroupService.isDanbooruManagedGroupId(prompt.group_id, type)) {
          throw new PromptCollectionMutationError('Danbooru auto-group prompts are managed automatically');
        }
      }
      if (prompt?.usage_count > 0) throw new PromptCollectionMutationError('Prompts with remaining usage cannot be deleted');

      return PromptCollectionModel.delete(id, type);
    } catch (error) {
      console.error('Error deleting prompt:', error);
      throw error;
    }
  }

  static deletePrompts(ids: number[], type: 'positive' | 'negative' | 'auto' = 'positive'): number[] {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000) throw new PromptCollectionMutationError('Invalid prompt IDs: select 1–1000 prompts', 400);
    return db.transaction(() => [...new Set(ids)].filter((id) => this.deletePromptInTransaction(id, type)))();
  }

  /** A group that prompts may be assigned to or taken from by hand: not the protected LoRA group, not one Danbooru manages. */
  static async assertAssignableGroup(groupId: number, type: 'positive' | 'negative' | 'auto' = 'positive'): Promise<void> {
    const group = await PromptGroupService.getGroupById(groupId, type);
    if (isProtectedLoRAGroup(group)) {
      throw new Error('LoRA group is protected');
    }
    if (PromptGroupService.isDanbooruManagedGroupId(groupId, type)) {
      throw new Error('Danbooru auto-groups are managed automatically');
    }
  }

  /** Why prompts in this group cannot be taken out by hand; null when they can. */
  private static async sourceRefusal(groupId: number, type: 'positive' | 'negative' | 'auto'): Promise<string | null> {
    if (isProtectedLoRAGroup(await PromptGroupService.getGroupById(groupId, type))) return 'LoRA prompts are protected';
    return PromptGroupService.isDanbooruManagedGroupId(groupId, type) ? 'Danbooru auto-group prompts are managed automatically' : null;
  }

  static async assignPromptToGroup(promptId: number, groupId: number | null, type: 'positive' | 'negative' | 'auto' = 'positive'): Promise<boolean> {
    try {
      const prompt = await PromptCollectionModel.findById(promptId, type);
      if (prompt?.group_id) {
        const refusal = await this.sourceRefusal(prompt.group_id, type);
        if (refusal) throw new Error(refusal);
      }

      if (groupId !== null) await this.assertAssignableGroup(groupId, type);

      return await PromptCollectionModel.setGroupId(promptId, groupId, type);
    } catch (error) {
      console.error('Error assigning prompt to group:', error);
      throw error;
    }
  }

  /**
   * Moves many prompts in one transaction under the rules of assignPromptToGroup, checking each group once instead of
   * once per prompt: a refused target throws, prompts sitting in the LoRA group or a Danbooru-managed group stay put,
   * and unknown ids count as failed.
   */
  static async movePromptsToGroup(
    promptIds: number[],
    groupId: number | null,
    type: 'positive' | 'negative' | 'auto' = 'positive',
  ): Promise<{ moved: number; failed: number; firstError?: string }> {
    if (groupId !== null) await this.assertAssignableGroup(groupId, type);
    const ids = [...new Set(promptIds)];
    if (ids.length === 0) return { moved: 0, failed: 0 };

    const table = getPromptCollectionTableName(type);
    const rows = db.prepare(`SELECT id, group_id FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`)
      .all(JSON.stringify(ids)) as Array<{ id: number; group_id: number | null }>;
    const refused = new Map<number, string>();
    for (const sourceId of new Set(rows.flatMap((row) => row.group_id === null ? [] : [row.group_id]))) {
      const refusal = await this.sourceRefusal(sourceId, type);
      if (refusal) refused.set(sourceId, refusal);
    }
    const movable = rows.filter((row) => row.group_id === null || !refused.has(row.group_id));
    db.transaction(() => { for (const row of movable) PromptCollectionModel.setGroupId(row.id, groupId, type); })();

    return {
      moved: movable.length,
      failed: ids.length - movable.length,
      ...(refused.size > 0 ? { firstError: refused.values().next().value as string } : {}),
    };
  }

  static async batchAssignPromptsToGroup(
    prompts: string[],
    groupId: number | null,
    type: 'positive' | 'negative' | 'auto' = 'positive'
  ): Promise<{ created: number; updated: number; failed: string[] }> {
    try {
      let created = 0;
      let updated = 0;
      const failed: string[] = [];

      let addMethod;
      let tableName;

      if (type === 'positive') {
        addMethod = PromptCollectionModel.addOrIncrement.bind(PromptCollectionModel);
        tableName = 'prompt_collection';
      } else if (type === 'auto') {
        addMethod = PromptCollectionModel.addOrIncrementAuto.bind(PromptCollectionModel);
        tableName = 'auto_prompt_collection';
      } else {
        addMethod = PromptCollectionModel.addOrIncrementNegative.bind(PromptCollectionModel);
        tableName = 'negative_prompt_collection';
      }

      if (groupId !== null) await this.assertAssignableGroup(groupId, type);

      for (const promptText of prompts) {
        const trimmedPrompt = promptText.trim();
        if (!trimmedPrompt) continue;

        try {
          const { db } = require('../database/init');
          const existing = db.prepare(`SELECT id, group_id FROM ${tableName} WHERE prompt = ?`).get(trimmedPrompt) as any;

          if (existing) {
            if (existing.group_id) {
              const currentGroup = await PromptGroupService.getGroupById(existing.group_id, type);
              if (isProtectedLoRAGroup(currentGroup) || PromptGroupService.isDanbooruManagedGroupId(existing.group_id, type)) {
                failed.push(trimmedPrompt);
                continue;
              }
            }

            const success = await PromptCollectionModel.setGroupId(existing.id, groupId, type);
            if (success) {
              updated++;
            } else {
              failed.push(trimmedPrompt);
            }
          } else {
            await addMethod(trimmedPrompt, groupId || undefined);
            created++;
          }
        } catch (error) {
          console.error(`Error assigning prompt "${trimmedPrompt}":`, error);
          failed.push(trimmedPrompt);
        }
      }

      return { created, updated, failed };
    } catch (error) {
      console.error('Error batch assigning prompts:', error);
      throw error;
    }
  }
}

type PromptCollectionType = 'positive' | 'negative' | 'auto';
export type PromptAuthorInput = { type: PromptCollectionType; prompt: string; synonyms: string[]; groupId: number | null };

/** Native authoring preserves collected usage counts and locked auto-managed groups. */
export function promptAuthorInput(body: Record<string, any> | undefined): PromptAuthorInput {
  const type = body?.type;
  const prompt = body?.prompt;
  const synonyms = body?.synonyms ?? [];
  const groupId = body?.group_id === 0 || body?.group_id == null ? null : body.group_id;
  if (!['positive', 'negative', 'auto'].includes(type) || typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 || !Array.isArray(synonyms) || synonyms.length > 100 || synonyms.some((item: unknown) => typeof item !== 'string' || item.length > 8000) || (groupId !== null && (!Number.isSafeInteger(groupId) || groupId < 1))) throw new Error('프롬프트 입력을 확인해줘.');
  if (groupId !== null) {
    const group = PromptGroupModel.findById(groupId, type);
    if (!group || isProtectedLoRAGroup(group) || PromptGroupService.isDanbooruManagedGroupId(groupId, type)) throw new Error('자동 관리 그룹에는 프롬프트를 작성할 수 없어.');
  }
  return { type: type as PromptCollectionType, prompt: prompt.trim(), synonyms: [...new Set(synonyms.map((item: string) => item.trim()).filter(Boolean))], groupId };
}

/** The prompt screen's save (POST /item): the new row id, or null when the same prompt exists. */
export function createPromptItem(input: PromptAuthorInput): number | null {
  const table = getPromptCollectionTableName(input.type);
  return db.transaction(() => {
    if (db.prepare(`SELECT 1 FROM ${table} WHERE prompt = ?`).get(input.prompt)) return null;
    return Number(db.prepare(`INSERT INTO ${table} (prompt, usage_count, group_id, synonyms) VALUES (?, 0, ?, ?)`).run(input.prompt, input.groupId, JSON.stringify(input.synonyms)).lastInsertRowid);
  })();
}

/** The prompt screen's edit (PUT /item/:id), keeping usage counts; `revisionMatches` sees the current row before the write. */
export function updatePromptItem(id: number, input: PromptAuthorInput, revisionMatches: (current: unknown) => boolean): 200 | 403 | 404 | 409 {
  const table = getPromptCollectionTableName(input.type);
  return db.transaction(() => {
    const current = PromptCollectionModel.findById(id, input.type);
    if (!current) return 404;
    if (!revisionMatches(current)) return 409;
    if (current.group_id && (isProtectedLoRAGroup(PromptGroupModel.findById(current.group_id, input.type)) || PromptGroupService.isDanbooruManagedGroupId(current.group_id, input.type))) return 403;
    if (db.prepare(`SELECT 1 FROM ${table} WHERE prompt = ? AND id <> ?`).get(input.prompt, id)) return 409;
    db.prepare(`UPDATE ${table} SET prompt = ?, group_id = ?, synonyms = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(input.prompt, input.groupId, JSON.stringify(input.synonyms), id);
    return 200;
  })() as 200 | 403 | 404 | 409;
}

export function promptItemUpdateError(status: 403 | 404 | 409) {
  return status === 403 ? '자동 관리 프롬프트는 수정할 수 없어.' : status === 404 ? 'Prompt not found' : '같은 이름이 있거나 프롬프트가 바뀌었어.';
}
