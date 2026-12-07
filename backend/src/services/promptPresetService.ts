import { PromptPresetModel, type PromptPresetCreateData, type PromptPresetItemInput, type PromptPresetUpdateData, type PromptPresetWithItems } from '../models/PromptPreset';

/** The preset screen's saves (POST/PUT /api/prompt-presets), shared with reviewed chat proposals. */
export type PromptPresetMutationResult = { ok: true; preset: PromptPresetWithItems | undefined } | { ok: false; status: 400 | 404 | 409; error: string };

export function normalizePresetItems(value: unknown): PromptPresetItemInput[] | null {
  if (!Array.isArray(value)) {
    return null;
  }

  return value
    .map((item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }

      const source = item as Record<string, unknown>;
      const description = typeof source.description === 'string' ? source.description.trim() : '';
      const itemValue = typeof source.value === 'string' ? source.value.trim() : '';
      if (!description || !itemValue) {
        return null;
      }

      return { description, value: itemValue };
    })
    .filter((item): item is PromptPresetItemInput => item !== null);
}

function normalizePresetName(value: unknown) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizePresetDescription(value: unknown) {
  return typeof value === 'string' ? value.trim() : null;
}

function resolvePresetParentId(value: unknown, missingValue: number | null | undefined, currentPresetId?: number) {
  const parentId = value === undefined ? missingValue : value === null ? null : Number(value);

  if (parentId !== null && parentId !== undefined) {
    if (!Number.isInteger(parentId) || !PromptPresetModel.findById(parentId)) {
      return { ok: false as const, error: 'Parent prompt preset not found' };
    }

    if (currentPresetId !== undefined && PromptPresetModel.checkCircularReference(currentPresetId, parentId)) {
      return { ok: false as const, error: 'Circular parent reference detected' };
    }
  }

  return { ok: true as const, parentId };
}

export function createPromptPreset(body: Record<string, any> | undefined): PromptPresetMutationResult {
  const name = normalizePresetName(body?.name);
  if (!name) {
    return { ok: false, status: 400, error: 'Name is required' };
  }

  const items = normalizePresetItems(body?.items);
  if (!items || items.length === 0) {
    return { ok: false, status: 400, error: 'At least one description/value item is required' };
  }

  if (PromptPresetModel.findByName(name)) {
    return { ok: false, status: 409, error: 'Prompt preset with this name already exists' };
  }

  const parentResult = resolvePresetParentId(body?.parent_id, null);
  if (!parentResult.ok) {
    return { ok: false, status: 400, error: parentResult.error };
  }

  const data: PromptPresetCreateData = {
    name,
    description: normalizePresetDescription(body?.description),
    parent_id: parentResult.parentId,
    items,
  };

  const preset = PromptPresetModel.create(data);
  return { ok: true, preset: PromptPresetModel.findByIdWithItems(preset.id) };
}

/** null: `revisionMatches` refused the current record (the caller answers that conflict). */
export function updatePromptPreset(id: number, body: Record<string, any> | undefined, revisionMatches: (current: unknown) => boolean): PromptPresetMutationResult | null {
  const existing = PromptPresetModel.findById(id);
  if (!existing) {
    return { ok: false, status: 404, error: 'Prompt preset not found' };
  }

  const name = body?.name === undefined ? undefined : normalizePresetName(body.name);
  if (name !== undefined && !name) {
    return { ok: false, status: 400, error: 'Name is required' };
  }

  if (name && name !== existing.name && PromptPresetModel.findByName(name)) {
    return { ok: false, status: 409, error: 'Prompt preset with this name already exists' };
  }

  const parentResult = resolvePresetParentId(body?.parent_id, undefined, id);
  if (!parentResult.ok) {
    return { ok: false, status: 400, error: parentResult.error };
  }

  const normalizedItems = body?.items === undefined ? undefined : normalizePresetItems(body.items);
  if (body?.items !== undefined && (!normalizedItems || normalizedItems.length === 0)) {
    return { ok: false, status: 400, error: 'At least one description/value item is required' };
  }
  const items = normalizedItems ?? undefined;

  const data: PromptPresetUpdateData = {
    ...(name !== undefined ? { name } : {}),
    ...(body?.description !== undefined ? { description: normalizePresetDescription(body.description) } : {}),
    ...(parentResult.parentId !== undefined ? { parent_id: parentResult.parentId } : {}),
    ...(items !== undefined ? { items } : {}),
  };

  if (!revisionMatches(PromptPresetModel.findByIdWithItems(id))) return null;
  const preset = PromptPresetModel.update(id, data);
  return { ok: true, preset: PromptPresetModel.findByIdWithItems(preset.id) };
}
