import { type GraphWorkflowNode } from '../../types/moduleGraph'
import { saveAudioEdit } from '../audio/audioEdit'
import { AUDIO_GENERATION_TAB_PROJECT_NAME } from '../audio/audioGenerationOutputs'
import { ensureNamedAudioProjectInbox } from '../audio/audioMaintenance'
import { cancelAudioOrder, createAudioOrder, getAudioOrder } from '../audio/audioOrders'
import { audioCandidateFile } from '../audio/audioService'
import { audioBlobPath } from '../audio/audioStore'
import { isLibraryAudioRef } from '../workflowInputImages'
import { getIncomingPortArtifact, saveCanonicalMediaArtifactReference } from './artifacts'
import { abortableDelay, GraphAbortError, throwIfExecutionAborted } from './execution-abort'
import { hasMeaningfulValue } from './graphRunRules'
import { buildRuntimeArtifact, completeSystemNode } from './system-module-artifacts'
import { graphRunOwner, type ExecutionContext, type ParsedModuleDefinition, type RuntimeArtifact } from './shared'

const ORDER_POLL_MS = 1500

/** A sound of the audio library as a node output, passed on by reference so a final result points at it. */
async function audioCandidateArtifact(context: ExecutionContext, node: GraphWorkflowNode, portKey: string, candidateId: string, operationKey: string): Promise<RuntimeArtifact> {
  const { candidate, file } = audioCandidateFile(candidateId)
  const mimeType = candidate.file.mime_type
  const fileName = `${candidate.name}.${file.ext}`
  const reference = await saveCanonicalMediaArtifactReference(context.executionId, node.id, portKey, 'audio', audioBlobPath(file.hash, file.ext), {
    mimeType,
    originalFileName: fileName,
    metadata: { kind: 'system-audio', operationKey, audioCandidateId: candidate.id },
  })
  return { type: 'audio', value: { audioCandidateId: candidate.id, mimeType, fileName }, storagePath: reference.storagePath, metadata: reference.metadata }
}

/** Order sounds the way the audio studio does, into the 생성 탭 project, and wait for them; a cancelled run cancels the order. */
export async function executeAudioOrderNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  throwIfExecutionAborted(context, node.id)
  const owner = graphRunOwner(context)
  let order = await createAudioOrder({
    group_id: ensureNamedAudioProjectInbox(AUDIO_GENERATION_TAB_PROJECT_NAME),
    text: resolvedInputs.prompt,
    seconds: resolvedInputs.seconds,
    count: resolvedInputs.count,
    seed: resolvedInputs.seed,
    workflow_id: resolvedInputs.workflow_id,
  }, { accountId: owner.requested_by_account_id, accountType: owner.requested_by_account_type, scope: `graph-execution:${context.executionId}` })

  while (order.status === 'active') {
    if (context.signal.aborted || context.shouldCancel?.()) {
      await cancelAudioOrder(order.id)
      throw new GraphAbortError({ ...(context.getAbortReason() ?? { kind: 'user_cancel' }), nodeId: node.id })
    }
    await abortableDelay(ORDER_POLL_MS, context.signal)
    order = getAudioOrder(order.id)
  }

  const [first] = order.audio_candidate_ids
  if (!first) {
    // Cancelled from the audio studio or the queue: the node ends aborted, like a cancelled queue job.
    if (order.status === 'cancelled') throw new GraphAbortError({ kind: 'user_cancel', nodeId: node.id })
    throw new Error(order.jobs.find((job) => job.failure_message)?.failure_message ?? '오디오를 만들지 못했어')
  }

  completeSystemNode(context, node, {
    audio: await audioCandidateArtifact(context, node, 'audio', first, 'system.audio_order'),
    audios: buildRuntimeArtifact('json', order.audio_candidate_ids.map((id) => ({ audio_candidate_id: id })), {
      kind: 'system-audio', operationKey: 'system.audio_order', orderId: order.id,
    }),
  })
}

/** Edit a sound the way the audio studio's edit screen saves one: a new candidate beside its source. */
export async function executeAudioEditNode(
  context: ExecutionContext,
  node: GraphWorkflowNode,
  moduleDefinition: ParsedModuleDefinition,
  resolvedInputs: Record<string, any>,
) {
  // A linked sound carries its candidate in its metadata; a value set on the port is a library ref.
  const linked = getIncomingPortArtifact(context, node.id, 'audio')?.metadata?.audioCandidateId
  const candidateId = typeof linked === 'string' ? linked : isLibraryAudioRef(resolvedInputs.audio) ? resolvedInputs.audio.audio_candidate_id : null
  if (!candidateId) throw new Error('오디오 편집 노드에는 오디오 라이브러리의 소리 1개가 필요해')

  const { duration } = audioCandidateFile(candidateId).file
  const { start, end, gain_db, pitch_semitones, speed, fade_in, fade_out } = resolvedInputs
  throwIfExecutionAborted(context, node.id)
  const edited = await saveAudioEdit(candidateId, {
    start, gain_db, pitch_semitones, speed, fade_in, fade_out,
    // Empty runs to the end; a longer end stops there, so one node fits sounds of any length.
    end: hasMeaningfulValue(end) ? Math.min(Number(end), duration ?? Number.POSITIVE_INFINITY) : duration,
  }, { accountId: graphRunOwner(context).requested_by_account_id })
  completeSystemNode(context, node, { audio: await audioCandidateArtifact(context, node, 'audio', edited.id, 'system.audio_edit') })
}
