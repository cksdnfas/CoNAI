import { withAudioQueueReadDb } from '../../database/audioDb';
import { getUserSettingsDb } from '../../database/userSettingsDb';

/**
 * Read the live queue (schema `audio_queue`) for counts and filtering before pagination. `read` must be synchronous and
 * get its connection from `getAudioDb()`; it sees committed data only, also when called inside an audio transaction.
 */
export function readWithAudioQueue<T>(read: () => T): T {
  return withAudioQueueReadDb(getUserSettingsDb().name, read);
}

// A partial order needs attention under failed or cancelled. The order itself retains its native status.
export const PROJECT_ORDER_STATES = `order_states AS MATERIALIZED (
  SELECT o.id, o.group_id, o.created_at, o.workflow_id, max(q.workflow_name) AS recorded_name,
    CASE
      WHEN max(coalesce(q.status, j.status_cache) NOT IN ('completed', 'failed', 'cancelled')) THEN 'active'
      WHEN max(coalesce(q.status, j.status_cache) = 'failed') THEN 'failed'
      WHEN max(coalesce(q.status, j.status_cache) = 'cancelled') THEN 'cancelled'
      ELSE 'completed'
    END AS state
  FROM audio_groups g JOIN audio_orders o ON o.group_id = g.id
  JOIN audio_order_jobs j ON j.order_id = o.id
  LEFT JOIN audio_queue.generation_queue_jobs q ON q.id = j.job_id
  WHERE g.project_id = @projectId GROUP BY o.id
)`;
