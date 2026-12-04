import { useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useI18n } from '@/i18n'
import { createGenerationQueueJob } from '@/lib/api-image-generation-queue'
import type { GenerationImageSaveOptions, WorkflowMarkedField, WorkflowResultViewMode } from '@/lib/api-image-generation'
import { refreshGenerationQueueViews } from './generation-queue-actions'
import { useComfyFieldValidation } from './use-comfy-field-validation'
import { IMAGE_GENERATION_TARGET_GROUP_KEY, useGenerationTargetGroupPath } from '@/features/groups/generation-target-group-store'
import {
  buildWorkflowPromptData,
} from '../image-generation-drafts'
import {
  getErrorMessage,
  parseNumberInput,
  type WorkflowFieldDraftValue,
} from '../image-generation-shared'

type ServerLike = {
  id: number
  name: string
  backend_type?: 'comfyui' | 'modal'
  routing_tags?: string[]
}

type ComfyServerTestLike = {
  status?: {
    backend_type?: 'comfyui' | 'modal'
    is_connected?: boolean
  }
}

const COMFY_QUEUE_REGISTRATION_COUNT_MIN = 1
const COMFY_QUEUE_REGISTRATION_COUNT_MAX = 32

function normalizeRoutingTag(value: string) {
  return value.trim().toLowerCase()
}

function isModalServer(server: ServerLike, serverTests: Record<number, ComfyServerTestLike>) {
  return server.backend_type === 'modal' || serverTests[server.id]?.status?.backend_type === 'modal'
}

/** Clamp the requested ComfyUI queue registration count into a safe integer range. */
export function clampComfyQueueRegistrationCount(value: string) {
  const parsed = Math.trunc(parseNumberInput(value, COMFY_QUEUE_REGISTRATION_COUNT_MIN))
  return Math.min(COMFY_QUEUE_REGISTRATION_COUNT_MAX, Math.max(COMFY_QUEUE_REGISTRATION_COUNT_MIN, parsed))
}

/** Manage workflow validation and ComfyUI generation requests for one or many servers. */
export function useComfyGenerationActions({
  selectedWorkflow,
  selectedWorkflowFields,
  workflowDraft,
  selectedTarget,
  queueRegistrationCount,
  activeServers,
  connectedServers,
  comfyServerTests,
  imageSaveOptions,
  refModExportOnly = false,
  onHistoryRefresh,
  showSnackbar,
}: {
  selectedWorkflow: { id: number; name?: string | null; result_view_mode?: WorkflowResultViewMode } | null
  selectedWorkflowFields: WorkflowMarkedField[]
  workflowDraft: Record<string, WorkflowFieldDraftValue>
  selectedTarget: string
  queueRegistrationCount: string
  activeServers: ServerLike[]
  connectedServers: ServerLike[]
  comfyServerTests: Record<number, ComfyServerTestLike>
  imageSaveOptions?: GenerationImageSaveOptions
  /** The workflow only saves a RefMod, so its Director needs no model connection. */
  refModExportOnly?: boolean
  onHistoryRefresh: () => void
  showSnackbar: (input: { message: string; tone: 'info' | 'error' }) => void
}) {
  const { t } = useI18n()
  const queryClient = useQueryClient()
  const [isComfyGenerating, setIsComfyGenerating] = useState(false)
  const { requestPath: targetGroupPath } = useGenerationTargetGroupPath(IMAGE_GENERATION_TARGET_GROUP_KEY)
  const selectedWorkflowId = selectedWorkflow?.id ?? null
  const { fieldIssues, clearFieldIssue, clearFieldIssues, validate } = useComfyFieldValidation(selectedWorkflowId, selectedWorkflowFields, workflowDraft, showSnackbar, { refModExportOnly })

  /**
   * Validate the currently selected workflow fields before any generation request.
   * Every offending field is marked in place; the snackbar only summarizes the first one.
   */
  const validateComfyGeneration = (options?: { announce?: boolean }) => {
    if (!selectedWorkflow) {
      showSnackbar({ message: t({ ko: '먼저 ComfyUI 워크플로우를 선택해줘.', en: 'Select a ComfyUI workflow first.' }), tone: 'error' })
      return false
    }

    return validate(options)
  }

  /** Mark and focus the invalid fields without submitting (used while Generate is disabled); the readiness alert already explains why. */
  const revealComfyFieldIssues = () => {
    validateComfyGeneration({ announce: false })
  }

  /** Build the shared request payload for one ComfyUI queue job. */
  const buildQueuePayload = () => {
    if (!selectedWorkflow) {
      return null
    }

    const promptData = buildWorkflowPromptData(selectedWorkflowFields, workflowDraft)
    return {
      service_type: 'comfyui' as const,
      workflow_id: selectedWorkflow.id,
      workflow_name: selectedWorkflow.name ?? null,
      // Artifact explorer results stay out of the library, so a group would only be created empty.
      requested_group_path: selectedWorkflow.result_view_mode === 'artifact_explorer' ? undefined : targetGroupPath,
      request_summary: `${selectedWorkflow.name ?? `ComfyUI workflow ${selectedWorkflow.id}`} queue job`,
      request_payload: {
        prompt_data: promptData,
        imageSaveOptions,
      },
    }
  }

  /** Queue one or many generation jobs for a specific ComfyUI server. */
  const handleGenerateOnServer = async (serverId: number, enqueueCount = 1) => {
    const basePayload = buildQueuePayload()
    if (!basePayload) {
      return null
    }

    return createGenerationQueueJob({
      ...basePayload,
      requested_server_id: serverId,
      enqueue_count: enqueueCount,
    })
  }

  /** Queue one or many generation jobs using automatic idle-server routing. */
  const handleGenerateAuto = async (enqueueCount = 1) => {
    const basePayload = buildQueuePayload()
    if (!basePayload) {
      return null
    }

    return createGenerationQueueJob({ ...basePayload, enqueue_count: enqueueCount })
  }

  /** Queue one or many generation jobs that target a specific routing tag. */
  const handleGenerateOnTag = async (serverTag: string, enqueueCount = 1) => {
    const basePayload = buildQueuePayload()
    if (!basePayload) {
      return null
    }

    return createGenerationQueueJob({
      ...basePayload,
      requested_server_tag: serverTag,
      enqueue_count: enqueueCount,
    })
  }

  /** Generate one or many queue jobs on the current routing target. */
  const handleGenerateSelected = async () => {
    if (isComfyGenerating || !validateComfyGeneration()) {
      return false
    }

    const registrationCount = clampComfyQueueRegistrationCount(queueRegistrationCount)

    try {
      // PAYLOAD-3: one request carries the count. Firing N requests re-uploaded the whole
      // payload — up to 5MB of base64 img2img input — once per copy.
      let enqueueJob: ((count: number) => Promise<Awaited<ReturnType<typeof createGenerationQueueJob>> | null>) | null = null
      let targetLabel = 'ComfyUI'

      if (selectedTarget === 'auto') {
        const connectedComfyServers = connectedServers.filter((server) => !isModalServer(server, comfyServerTests))
        if (connectedComfyServers.length === 0) {
          showSnackbar({ message: t({ ko: '연결된 ComfyUI 서버가 없어.', en: 'No ComfyUI server is connected.' }), tone: 'error' })
          return false
        }

        enqueueJob = (count) => handleGenerateAuto(count)
        targetLabel = t({ ko: '자동 분산', en: 'Auto routing' })
      } else if (selectedTarget.startsWith('tag:')) {
        const selectedTag = normalizeRoutingTag(selectedTarget.slice('tag:'.length))
        const matchingServers = activeServers.filter((server) => {
          if (!(server.routing_tags ?? []).includes(selectedTag)) {
            return false
          }

          return isModalServer(server, comfyServerTests) || comfyServerTests[server.id]?.status?.is_connected === true
        })
        if (matchingServers.length === 0) {
          showSnackbar({ message: t({ ko: '연결된 #{tag} 서버가 없어.', en: 'No connected #{tag} server.' }, { tag: selectedTag }), tone: 'error' })
          return false
        }

        enqueueJob = (count) => handleGenerateOnTag(selectedTag, count)
        targetLabel = `#${selectedTag}`
      } else if (selectedTarget.startsWith('server:')) {
        const serverId = Number(selectedTarget.slice('server:'.length))
        if (!Number.isFinite(serverId)) {
          showSnackbar({ message: t({ ko: '생성할 서버를 먼저 골라줘.', en: 'Choose a server to generate on first.' }), tone: 'error' })
          return false
        }

        const server = activeServers.find((item) => item.id === serverId)
        if (!server) {
          showSnackbar({ message: t({ ko: '선택한 서버를 찾지 못했어.', en: 'Could not find the selected server.' }), tone: 'error' })
          return false
        }

        if (!isModalServer(server, comfyServerTests) && comfyServerTests[serverId]?.status?.is_connected !== true) {
          showSnackbar({ message: t({ ko: '선택한 서버가 아직 연결 확인되지 않았어.', en: 'The selected server has not been confirmed as connected yet.' }), tone: 'error' })
          return false
        }

        enqueueJob = (count) => handleGenerateOnServer(serverId, count)
        targetLabel = server.name
      } else {
        showSnackbar({ message: t({ ko: '생성 타겟이 올바르지 않아.', en: 'The generation target is invalid.' }), tone: 'error' })
        return false
      }

      if (!enqueueJob) {
        showSnackbar({ message: t({ ko: '생성 타겟이 올바르지 않아.', en: 'The generation target is invalid.' }), tone: 'error' })
        return false
      }

      setIsComfyGenerating(true)
      const response = await enqueueJob(registrationCount)
      const successCount = response?.enqueued_count ?? (response?.record ? 1 : 0)
      const failedCount = registrationCount - successCount

      void refreshGenerationQueueViews(queryClient, onHistoryRefresh)

      if (successCount === 0) {
        showSnackbar({ message: t({ ko: '{target} 큐 등록이 전부 실패했어.', en: 'All {target} queue registrations failed.' }, { target: targetLabel }), tone: 'error' })
      } else if (failedCount <= 0) {
        showSnackbar({ message: t({ ko: '{target} 큐에 {count}건 등록했어.', en: 'Added {count} jobs to the {target} queue.' }, { target: targetLabel, count: successCount }), tone: 'info' })
      } else {
        showSnackbar({ message: t({ ko: '{target} 큐 등록 {succeeded}건 성공, {failed}건 실패.', en: '{target} queue: {succeeded} added, {failed} failed.' }, { target: targetLabel, succeeded: successCount, failed: failedCount }), tone: 'error' })
      }
      return failedCount <= 0 ? true : successCount > 0 ? { queued: successCount, requested: registrationCount } : false
    } catch (error) {
      showSnackbar({ message: getErrorMessage(error, t({ ko: 'ComfyUI 생성에 실패했어.', en: 'ComfyUI generation failed.' })), tone: 'error' })
      return false
    } finally {
      setIsComfyGenerating(false)
    }
  }

  return {
    isComfyGenerating,
    fieldIssues,
    clearFieldIssue,
    clearFieldIssues,
    revealComfyFieldIssues,
    handleGenerateOnServer,
    handleGenerateSelected,
  }
}
