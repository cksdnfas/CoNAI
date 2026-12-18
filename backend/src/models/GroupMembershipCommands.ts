import { db } from '../database/init';
import { chunkArray, pageBoundary, placeholders } from '../services/maintenance/libraryBatch';

export interface GroupBulkAddCounts {
  addedCount: number;
  convertedCount: number;
  skippedCount: number;
  errors: string[];
}

export interface GroupBulkRemoveCounts {
  removedCount: number;
  skippedCount: number;
  errors: string[];
}

export interface GroupBulkMoveCounts {
  movedCount: number;
  convertedCount: number;
  skippedCount: number;
  autoRemovedCount: number;
  errors: string[];
}

export class GroupNotFoundError extends Error {
  constructor(id: number) { super(`Group ${id} not found`); }
}

function requireGroup(id: number) {
  if (!db.prepare('SELECT 1 FROM groups WHERE id = ?').get(id)) throw new GroupNotFoundError(id);
}

type Counts = { added: number; converted: number; skipped: number };

/** All callers share the manual/auto transition; atomic assignments and paged batches have different failure contracts. */
function manualPageWriter(groupId: number) {
  const insert = db.prepare("INSERT INTO image_groups (group_id, composite_hash, order_index, collection_type) VALUES (?, ?, 0, 'manual')");
  const convert = db.prepare("UPDATE image_groups SET collection_type = 'manual' WHERE group_id = ? AND composite_hash = ? AND collection_type = 'auto'");
  return (hashes: string[], counts: Counts, onMissing: (hash: string) => void, onError?: (hash: string, error: unknown) => void) => {
    const rows = db.prepare(`SELECT m.composite_hash, ig.collection_type FROM media_metadata m
      LEFT JOIN image_groups ig ON ig.group_id = ? AND ig.composite_hash = m.composite_hash
      WHERE m.composite_hash IN (${placeholders(hashes.length)})`).all(groupId, ...hashes) as Array<{ composite_hash: string; collection_type: string | null }>;
    const members = new Map(rows.map(row => [row.composite_hash, row.collection_type]));
    for (const hash of hashes) {
      const previous = members.get(hash);
      if (previous === undefined) { onMissing(hash); continue; }
      if (previous === 'manual') { counts.skipped++; continue; }
      try {
        if (previous === 'auto') {
          convert.run(groupId, hash);
          counts.converted++;
        } else {
          insert.run(groupId, hash);
          counts.added++;
        }
        members.set(hash, 'manual');
      } catch (error) {
        if (!onError) throw error;
        onError(hash, error);
      }
    }
  };
}

export function addImagesToGroupManually(groupId: number, hashes: string[]) {
  return db.transaction(() => {
    requireGroup(groupId);
    const write = manualPageWriter(groupId);
    const counts = { added: 0, converted: 0, skipped: 0 };
    const missing_hashes: string[] = [];
    for (const page of chunkArray([...new Set(hashes)])) {
      write(page, counts, hash => { missing_hashes.push(hash); counts.skipped++; });
    }
    return { ...counts, missing_hashes };
  }).immediate();
}

export async function addImagesManuallyInPages(groupId: number, hashes: string[]): Promise<GroupBulkAddCounts> {
  const counts = { added: 0, converted: 0, skipped: 0 };
  const errors: string[] = [];
  const write = manualPageWriter(groupId);
  const apply = db.transaction((page: string[]) => {
    requireGroup(groupId);
    write(page, counts, hash => errors.push(`Image ${hash}: Image not found`),
      (hash, error) => errors.push(`Image ${hash}: ${(error as Error).message}`));
  });
  for (const page of chunkArray(hashes)) {
    apply.immediate(page);
    await pageBoundary({});
  }
  return { addedCount: counts.added, convertedCount: counts.converted, skippedCount: counts.skipped, errors };
}

/** Removes each image from the group and every descendant group, since a parent group lists its subgroups' images. */
export async function removeImagesInPages(groupId: number, hashes: string[]): Promise<GroupBulkRemoveCounts> {
  const remove = db.prepare(`DELETE FROM image_groups WHERE composite_hash = ? AND group_id IN (
    WITH RECURSIVE subtree(id) AS (SELECT ? UNION ALL SELECT g.id FROM groups g JOIN subtree s ON g.parent_id = s.id)
    SELECT id FROM subtree)`);
  const counts: GroupBulkRemoveCounts = { removedCount: 0, skippedCount: 0, errors: [] };
  const apply = db.transaction((page: string[]) => {
    requireGroup(groupId);
    for (const hash of page) {
      try {
        if (remove.run(hash, groupId).changes) counts.removedCount++;
        else counts.skippedCount++;
      } catch (error) {
        counts.errors.push(`Image ${hash}: ${(error as Error).message}`);
      }
    }
  });
  for (const page of chunkArray(hashes)) {
    apply.immediate(page);
    await pageBoundary({});
  }
  return counts;
}

export async function moveImagesBetweenGroupsInPages(
  sourceGroupId: number, targetGroupId: number, hashes: string[],
): Promise<GroupBulkMoveCounts> {
  if (sourceGroupId === targetGroupId) throw new Error('Source and target groups must be different');

  const subtree = db.prepare(`WITH RECURSIVE subtree(id) AS (
    SELECT ? UNION SELECT g.id FROM groups g JOIN subtree s ON g.parent_id = s.id
  ) SELECT id FROM subtree`).pluck();
  const write = manualPageWriter(targetGroupId);
  const remove = db.prepare(`DELETE FROM image_groups WHERE composite_hash = ?
    AND group_id IN (SELECT value FROM json_each(?))`);
  const counts: GroupBulkMoveCounts = { movedCount: 0, convertedCount: 0, skippedCount: 0, autoRemovedCount: 0, errors: [] };

  const apply = db.transaction((page: string[]) => {
    requireGroup(sourceGroupId);
    requireGroup(targetGroupId);
    const sourceSubtree = new Set(subtree.all(sourceGroupId) as number[]);
    const targetSubtree = new Set(subtree.all(targetGroupId) as number[]);
    const targetIsDescendant = sourceSubtree.has(targetGroupId);
    const deleteGroupIds = targetIsDescendant
      ? new Set([...sourceSubtree].filter(id => !targetSubtree.has(id)))
      : sourceSubtree;

    // 한 쪽의 소속을 한 번만 읽고 각 이미지에서 실제로 지울 행만 모은다.
    const sourceMembers = new Map<string, { ids: number[]; auto: number }>();
    const alreadyManual = new Set<string>();
    const rows = db.prepare(`SELECT composite_hash, group_id, collection_type FROM image_groups
      WHERE composite_hash IN (${placeholders(page.length)})`).iterate(...page) as Iterable<{
        composite_hash: string; group_id: number; collection_type: string;
      }>;
    for (const { composite_hash: hash, group_id: id, collection_type: type } of rows) {
      if (id === targetGroupId && type === 'manual') alreadyManual.add(hash);
      if (!sourceSubtree.has(id)) continue;
      const member = sourceMembers.get(hash) ?? { ids: [], auto: 0 };
      if (deleteGroupIds.has(id)) {
        member.ids.push(id);
        if (type === 'auto') member.auto++;
      }
      sourceMembers.set(hash, member);
    }

    const members = page.filter(hash => sourceMembers.has(hash));
    counts.skippedCount += page.length - members.length;
    if (!members.length) return;
    const assigned = { added: 0, converted: 0, skipped: 0 };
    write(members, assigned, hash => {
      counts.errors.push(`Image ${hash}: Image not found`);
      sourceMembers.delete(hash);
    });
    counts.convertedCount += assigned.converted;
    for (const [hash, { ids, auto }] of sourceMembers) {
      const deleted = ids.length ? remove.run(hash, JSON.stringify(ids)).changes : 0;
      counts.autoRemovedCount += auto;
      if (!alreadyManual.has(hash) || deleted > 0) counts.movedCount++;
      else counts.skippedCount++;
    }
  });
  for (const page of chunkArray([...new Set(hashes)])) {
    apply.immediate(page);
    await pageBoundary({});
  }
  return counts;
}
