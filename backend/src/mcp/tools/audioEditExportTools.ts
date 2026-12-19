import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { resolveMcpInlineWaitMs, type McpRequestContext } from '../context';
import { errorResult, runToolResult as run } from '../toolResults';
import { McpArtifactService } from '../../services/mcpArtifactService';
import { saveAudioEdit } from '../../services/audio/audioEdit';
import { AudioServiceError, audioCandidateFile, audioProjectCleanupPlan, deleteAudioGroupCandidates, deleteAudioProjectUnselectedCandidates, getAudioCandidate, restoreAudioCandidates } from '../../services/audio/audioService';
import { publishRuntimeEvent } from '../../services/runtime-events/runtimeEventBus';
import { audioBlobPath } from '../../services/audio/audioStore';
import { AUDIO_ANALYSIS_MAX_SECONDS, analyzeAudioFile, type AudioAnalysisSource } from '../../services/audio/audioAnalysis';
import { requireFileStoreReader } from '../../services/fileStoreAccess';
import { FileStoreService } from '../../services/fileStoreService';
import { isAudioFileName } from '../../services/fileStoreAudio';
import { ChatProfileStore, profileSeesImages } from '../../services/codex-chat/chatProfiles';
import {
  AUDIO_EXPORT_INLINE_MAX_FILES,
  audioExportPlan,
  buildAudioExport,
  resolveAudioExportOptions,
  type AudioExportOwner,
} from '../../services/audio/audioExport';
import { getAudioExportJob, startAudioExportJob, type AudioExportJobResult } from '../../services/audio/audioExportJob';
import { waitForRuntimeJob } from '../../services/sprite/spriteService';
import { candidateSummary, changed } from './audioTools';

/**
 * Audio edits, cleanup of unselected takes and exports for agents. Reviews use the candidate-review tool;
 * the cleanup tool never removes a selected take.
 */

const id = z.string().trim().min(1).max(64);
const MANIFEST_FILE_LIMIT = 25;

const exportOptionShape = {
  format: z.enum(['wav', 'ogg']).optional().describe('Default: the saved export setting (ogg unless changed)'),
  quality: z.number().int().min(0).max(10).optional().describe('OGG Vorbis quality'),
  normalize: z.boolean().optional().describe('Per-file loudness normalisation (EBU R128)'),
  trim_silence: z.boolean().optional().describe('Trim only leading and trailing silence; keep pauses between sounds (default true unless saved otherwise)'),
  target_lufs: z.number().min(-70).max(-5).optional(),
  peak_db: z.number().min(-9).max(0).optional().describe('True-peak ceiling in dBTP'),
  loudness_range: z.number().min(1).max(50).optional(),
  sample_rate: z.union([z.literal(0), z.literal(22050), z.literal(44100), z.literal(48000)]).optional().describe('0 keeps the source rate'),
  channels: z.number().int().min(0).max(2).optional().describe('0 keeps the source channels'),
};

function ownerOf(context: McpRequestContext): AudioExportOwner {
  return { accountId: context.requester?.accountId ?? null, accountType: context.requester?.accountType ?? null };
}

/** A download for the caller: signed artifact over HTTP MCP, the session route path for the in-app chat. */
async function exportDownload(context: McpRequestContext, exportId: string, downloadPath: string) {
  if (!context.baseUrl) return { download_path: downloadPath };
  return { artifact: await McpArtifactService.createAudioExportDescriptor(exportId, context.baseUrl, context.requester) };
}

async function describeExportJob(context: McpRequestContext, jobId: string) {
  const job = getAudioExportJob(jobId, ownerOf(context));
  if (!job) throw new AudioServiceError(`Audio export job not found: ${jobId}`, 404);
  const result = job.result as AudioExportJobResult | null;
  const base = { export_job_id: job.jobId, status: job.status, progress: job.progress, error: job.failureMessage ?? null };
  if (job.status !== 'completed' || !result?.export_id) return base;
  return { ...base, file_name: result.file_name, size_bytes: result.size_bytes, count: result.count, ...(await exportDownload(context, result.export_id, result.download_path ?? '')) };
}

/** A shared file-store sound (never a private chat attachment) or a live take, resolved for the caller. */
function analysisSource(context: McpRequestContext, fileId: string | undefined, candidateId: string | undefined): AudioAnalysisSource {
  if (!fileId === !candidateId) throw new AudioServiceError('file_id 또는 candidate_id 중 하나만 줘.');
  if (fileId) {
    const { entry, filePath } = FileStoreService.resolveFile(requireFileStoreReader(context), fileId);
    if (entry.kind !== 'file' || entry.chatAttachment) throw new AudioServiceError('파일을 찾을 수 없어.', 404);
    if (!isAudioFileName(entry.name)) throw new AudioServiceError('파일함의 오디오 파일만 분석할 수 있어.', 422);
    return { kind: 'file_store', id: fileId, name: entry.name, path: filePath };
  }
  const { candidate, file } = audioCandidateFile(candidateId!);
  if (candidate.deleted_at) throw new AudioServiceError('삭제된 후보야.', 404);
  return { kind: 'candidate', id: candidate.id, name: candidate.name, path: audioBlobPath(file.hash, file.ext) };
}

/** Why a chat gets no pictures: its profile's model does not see images (HTTP and plugin callers always may). */
function visualsOmittedReason(context: McpRequestContext): string | null {
  if (!context.chatContext) return null;
  const profile = ChatProfileStore.find(context.chatContext.profileId, context.chatContext.threadId);
  return profile && profileSeesImages(profile) ? null : 'Image viewing is off for this chat profile.';
}

export function registerAudioEditExportTools(server: McpServer, context: McpRequestContext): void {
  const accountId = context.requester?.accountId ?? null;

  server.registerTool('edit_audio_candidate', { description: 'Save a non-destructive audio edit; returns a new pending-review candidate, origin edited, linked to the unchanged source. Keep request_key for identical retries.', inputSchema: z.object({
    candidate_id: id,
    end: z.number().positive().describe('Trim end in source seconds'),
    start: z.number().min(0).optional().describe('Trim start in source seconds (default 0)'),
    gain_db: z.number().min(-60).max(24).optional(),
    pitch_semitones: z.number().min(-24).max(24).optional().describe('Pitch shift that keeps the length'),
    speed: z.number().min(0.25).max(4).optional().describe('Tempo factor; changes the length'),
    fade_in: z.number().min(0).max(5).optional().describe('Seconds on the result after speed (default 0.005)'),
    fade_out: z.number().min(0).max(5).optional().describe('Seconds on the result after speed (default 0.01)'),
    request_key: z.string().min(8).max(128).optional().describe('Repeat-safe key: the same key returns the edit already saved'),
  }) }, ({ candidate_id, request_key, ...params }) => run(async () => candidateSummary(await saveAudioEdit(candidate_id, params, { accountId, requestKey: request_key }))));

  server.registerTool('delete_unselected_audio_candidates', { description: 'Soft-delete unselected candidates of one audio group; restore: true brings listed deleted ones back (list_audio_candidates deleted=only). Selected takes are never deleted: if any listed candidate is selected the whole call fails.', inputSchema: z.object({
    group_id: id,
    candidate_ids: z.array(id).min(1).max(500),
    restore: z.boolean().optional().describe('Bring these deleted candidates back instead'),
  }) }, ({ group_id, candidate_ids, restore }) => run(() => changed(group_id, () => (restore
    ? restoreAudioCandidates(candidate_ids, group_id)
    : { deleted: deleteAudioGroupCandidates(group_id, candidate_ids, false).deleted }))));

  server.registerTool('cleanup_audio_project_unselected', { description: 'Preview or soft-delete unselected candidates across an audio project. Omit expected_revision to preview counts and get plan_revision; pass expected_revision to soft-delete only if the matched set is unchanged. Defaults skip effects with zero selected takes and the 받은 파일 inbox. Selected takes are never deleted; files follow the normal retention policy.', inputSchema: z.object({
    project_id: id,
    exclude_unadopted_groups: z.boolean().optional().describe('Skip non-inbox effects with zero selected takes (default true)'),
    exclude_inbox: z.boolean().optional().describe('Skip the project\'s 받은 파일 inbox (default true)'),
    expected_revision: z.string().regex(/^[a-f0-9]{64}$/).optional().describe('plan_revision from a preview call; omit to preview without deleting'),
  }) }, ({ project_id, exclude_unadopted_groups, exclude_inbox, expected_revision }) => run(() => {
    const options = { excludeUnadoptedGroups: exclude_unadopted_groups, excludeInbox: exclude_inbox };
    if (expected_revision === undefined) return audioProjectCleanupPlan(project_id, options);
    const result = deleteAudioProjectUnselectedCandidates(project_id, expected_revision, options);
    for (const groupId of result.affected_group_ids) {
      publishRuntimeEvent({ name: 'audio.changed', topic: 'audio', payload: { group_id: groupId, project_id } });
    }
    return { deleted: result.deleted, group_count: result.group_count };
  }));

  server.registerTool('export_audio_selected', { description: `Export selected takes with group-label names: one WAV/OGG or a ZIP. Returns download or export_job_id for get_audio_download when over ${AUDIO_EXPORT_INLINE_MAX_FILES} files. Manifest shows the first ${MANIFEST_FILE_LIMIT} files. Options follow saved settings unless supplied; if empty, select takes first.`, inputSchema: z.object({
    project_id: id,
    audio_group_id: id.optional().describe('Only this group of the project'),
    ...exportOptionShape,
    wait_seconds: z.number().min(0).max(120).optional().describe('Seconds to wait for a background export (default 60; chat max 30)'),
  }) }, ({ project_id, audio_group_id, wait_seconds, ...options }) => run(async () => {
    const resolved = resolveAudioExportOptions(options);
    const plan = audioExportPlan(project_id, audio_group_id ?? null, resolved);
    const manifest = {
      project_name: plan.project_name, count: plan.count, options: resolved,
      ...(plan.count > MANIFEST_FILE_LIMIT ? { files_omitted: plan.count - MANIFEST_FILE_LIMIT } : {}),
      files: plan.files.slice(0, MANIFEST_FILE_LIMIT).map(({ id: candidateId, group_name, filename }) => ({ candidate_id: candidateId, group_name, filename })),
    };
    if (plan.count <= AUDIO_EXPORT_INLINE_MAX_FILES) {
      const result = await buildAudioExport(project_id, audio_group_id ?? null, resolved, ownerOf(context));
      return { status: 'completed', file_name: result.file_name, size_bytes: result.size_bytes, ...(await exportDownload(context, result.export_id, result.download_path)), manifest };
    }
    const job = startAudioExportJob({ projectId: project_id, groupId: audio_group_id ?? null, options: resolved, owner: ownerOf(context) }, plan.count);
    await waitForRuntimeJob(job.jobId, resolveMcpInlineWaitMs(context.source, wait_seconds));
    return { ...(await describeExportJob(context, job.jobId)), manifest };
  }));

  server.registerTool('analyze_audio', { description: 'Measure one sound: loudness (LUFS, LRA, true peak), peak/RMS, DC offset, edge silence, head/tail level and 3-band balance, with defect flags for its use (kind). Give exactly one of file_id or candidate_id. Metrics screen out defects; adoption still needs a person listening.', inputSchema: z.object({
    file_id: z.string().regex(/^[a-f0-9]{32}$/).optional().describe('Shared file-store audio file (list_files media audio)'),
    candidate_id: id.optional().describe('Audio workspace take'),
    kind: z.enum(['oneshot', 'loop', 'bgm']).optional().describe('Use that decides the flags (default oneshot)'),
    window_seconds: z.number().positive().max(3600).optional().describe('Longest length the game timing allows; longer gets TOO_LONG'),
    max_seconds: z.number().min(1).max(AUDIO_ANALYSIS_MAX_SECONDS).optional().describe('Analyze only the first seconds (default 60 oneshot, 120 loop/bgm); a longer file reports truncated'),
    include_visuals: z.boolean().optional().describe('Add spectrogram and waveform pictures (default false; vision models only)'),
  }) }, async ({ file_id, candidate_id, kind, window_seconds, max_seconds, include_visuals }) => {
    try {
      const source = analysisSource(context, file_id, candidate_id);
      const omitted = include_visuals ? visualsOmittedReason(context) : null;
      const { report, images } = await analyzeAudioFile(source, { kind, windowSeconds: window_seconds, maxSeconds: max_seconds, visuals: include_visuals === true && !omitted });
      return { content: [
        { type: 'text' as const, text: JSON.stringify(omitted ? { ...report, visuals_omitted_reason: omitted } : report) },
        ...images.map((image) => ({ type: 'image' as const, data: image.data, mimeType: 'image/jpeg' })),
      ] };
    } catch (error) {
      return errorResult(error);
    }
  });

  server.registerTool('get_audio_download', { description: 'Get a download for one audio candidate\'s original stored file (candidate_id), or the status and download of a background export (export_job_id). For format conversion, loudness (LUFS) normalization or silence trimming use export_audio_selected.', inputSchema: z.object({
    candidate_id: id.optional().describe('Stored candidate file; specify exactly one of candidate_id or export_job_id.'),
    export_job_id: id.optional().describe('Background export status/download instead of candidate_id.'),
  }) }, ({ candidate_id, export_job_id }) => run(async () => {
    if (Boolean(candidate_id) === Boolean(export_job_id)) throw new AudioServiceError('candidate_id 또는 export_job_id 중 하나만 줘.');
    if (export_job_id) return describeExportJob(context, export_job_id);
    if (!context.baseUrl) {
      if (getAudioCandidate(candidate_id!).deleted_at) throw new AudioServiceError('후보 파일을 찾을 수 없어.', 404);
      return { download_path: `/api/audio/candidates/${candidate_id}/file?download=1` };
    }
    const artifact = await McpArtifactService.createAudioDescriptor(candidate_id!, context.baseUrl, context.requester);
    if (!artifact) throw new AudioServiceError('후보 파일을 찾을 수 없어.', 404);
    return { artifact };
  }));
}
