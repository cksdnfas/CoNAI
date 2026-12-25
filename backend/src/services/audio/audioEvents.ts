import { getAudioDb } from '../../database/audioDb';
import { publishRuntimeEvent } from '../runtime-events/runtimeEventBus';

/** Tell open pages which groups changed; one event per group. */
export function publishAudioChanged(groupIds: string[]): void {
  const groups = getAudioDb().prepare('SELECT id, project_id FROM audio_groups WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(groupIds)) as Array<{ id: string; project_id: string }>;
  for (const group of groups) {
    publishRuntimeEvent({ name: 'audio.changed', topic: 'audio', payload: { group_id: group.id, project_id: group.project_id } });
  }
}

/** The groups these candidates sit in now; read it before a move to include where they came from. */
export function audioGroupIdsOf(candidateIds: string[]): string[] {
  return getAudioDb().prepare('SELECT DISTINCT group_id FROM audio_candidates WHERE id IN (SELECT value FROM json_each(?))')
    .pluck().all(JSON.stringify(candidateIds)) as string[];
}
