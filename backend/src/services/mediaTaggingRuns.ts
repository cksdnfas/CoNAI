import type { MediaTaggingState } from '@conai/shared';

/**
 * Tag extraction running now, in memory. The person's button, the background rating of stored files and library
 * tagging share it: a second request for the same content joins instead of running the models again. Only started runs
 * are listed, each until its models end, however long its callers wait.
 */
export type TaggingPhase = Extract<MediaTaggingState, { status: 'running' }>['phase'];
type TaggingResult = { success: boolean; error?: string };
type Run = { startedAt: string; phase: TaggingPhase; result: Promise<TaggingResult> };

/** How long the last failure is told when no new run replaces it. */
const FAILURE_KEPT_MS = 10 * 60_000;
/** A broken AI runtime fails every item of a library-wide run. */
const FAILURES_MAX = 500;
/** Folders of this server in front of a file name: `C:\…\`, `\\host\…\`, `/…/`, their backslashes doubled or not. Not a URL. */
const SERVER_FOLDERS = /(?:(?<!\p{L})[a-z]:|(?<![\p{L}\p{N}_.:\\/]))[\\/]+(?:[^\s\\/:](?:[^\\/:\n]*[^\s\\/:])?[\\/]+)+/giu;
const runs = new Map<string, Run>();
/** Oldest first. */
const failures = new Map<string, { error: string; at: number }>();

export const libraryTaggingKey = (compositeHash: string) => `library:${compositeHash}`;
/** `revision`: the content's (statRevision), so an overwritten file never joins or reports the old content's run. */
export const fileTaggingKey = (fileId: string, revision: string) => `file:${fileId}:${revision}`;

export const withoutServerFolders = (text: string) => text.replace(SERVER_FOLDERS, '');
/** Whoever may read the item sees why its run failed: one line, no server folders. The worker client logs the rest. */
const readableReason = (error: string) => withoutServerFolders(error.trim().split('\n', 1)[0]).slice(0, 300);

function noteFailure(key: string, error: string) {
  const now = Date.now();
  for (const [old, failure] of failures) {
    if (failures.size < FAILURES_MAX && now - failure.at < FAILURE_KEPT_MS) break;
    failures.delete(old);
  }
  failures.delete(key);
  failures.set(key, { error, at: now });
}

export function mediaTaggingState(key: string): MediaTaggingState | null {
  const run = runs.get(key);
  if (run) return { status: 'running', phase: run.phase, startedAt: run.startedAt };
  const failure = failures.get(key);
  if (!failure || Date.now() - failure.at >= FAILURE_KEPT_MS) return null;
  return { status: 'failed', error: failure.error, failedAt: new Date(failure.at).toISOString() };
}

/** The run on `key` now, if any. A key's runs all give the same result type. */
export function runningMediaTagging<T extends TaggingResult>(key: string): Promise<T> | undefined {
  return runs.get(key)?.result as Promise<T> | undefined;
}

/** Join the run on `key`, or start one. `start` reports the phases the worker client learns; until then it is queued. */
export function runMediaTagging<T extends TaggingResult>(key: string, start: (onPhase: (phase: TaggingPhase) => void) => Promise<T>): Promise<T> {
  const running = runningMediaTagging<T>(key);
  if (running) return running;
  failures.delete(key);
  const run: Omit<Run, 'result'> = { startedAt: new Date().toISOString(), phase: 'queued' };
  const result = Promise.resolve().then(() => start((phase) => { run.phase = phase; })).then((value) => {
    if (value.success) return value;
    const error = readableReason(value.error || 'Tagging failed');
    noteFailure(key, error);
    return { ...value, error };
  }, (error: unknown) => {
    noteFailure(key, readableReason(error instanceof Error ? error.message : String(error)));
    throw error;
  }).finally(() => runs.delete(key));
  runs.set(key, Object.assign(run, { result }));
  return result;
}
