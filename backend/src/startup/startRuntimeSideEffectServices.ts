import { AutoScanScheduler } from '../services/autoScanScheduler'
import { autoTagScheduler } from '../services/autoTagScheduler'
import { GraphWorkflowScheduleService } from '../services/graphWorkflowScheduleService'
import { GraphWorkflowExecutionQueue } from '../services/graphWorkflowExecutionQueue'
import { GenerationQueueService } from '../services/generationQueueService'
import {
  normalizeRuntimeSideEffectRole,
  resolveRuntimeSideEffectRole,
  type RuntimeSideEffectRole,
} from './runtimeRole'

let watcherStartupPromise: Promise<void> | null = null
let watcherStartupController: AbortController | null = null
let storedMediaBackfillTimer: NodeJS.Timeout | undefined

/** Cancel detached watcher startup before shutdown drains watcher registries, and the stored media backfill still to come. */
export function cancelRuntimeWatcherStartup(): void {
  clearTimeout(storedMediaBackfillTimer)
  watcherStartupController?.abort(new Error('Runtime watcher startup cancelled for shutdown'))
}

/** Let shutdown wait until detached watcher startup can no longer add new handles. */
export async function waitForRuntimeWatcherStartup(): Promise<void> {
  await watcherStartupPromise
}

function warnUnknownRuntimeSideEffectRole() {
  const rawRole = process.env.CONAI_RUNTIME_ROLE || process.env.CONAI_SIDE_EFFECT_ROLE
  if (rawRole && !normalizeRuntimeSideEffectRole(rawRole)) {
    console.warn(`⚠️  Unknown CONAI_RUNTIME_ROLE=${rawRole}; falling back to all`)
  }
}

/** Start runtime daemons, watchers, and schedulers after core startup succeeds. */
export async function startRuntimeSideEffectServices(
  isSafeSmokeMode: boolean,
  runtimeRole: RuntimeSideEffectRole = resolveRuntimeSideEffectRole(),
) {
  if (isSafeSmokeMode) {
    console.log('🧪 SAFE_SMOKE_MODE enabled, skipping daemon, watcher, and scheduler startup')
    return
  }

  warnUnknownRuntimeSideEffectRole()
  if (runtimeRole !== 'worker') {
    // Generation presets that still link a guide file move it into a skill (no-op once none does).
    const { migratePresetGuideFiles } = await import('../services/codex-chat/chatGenerationPresets')
    try { migratePresetGuideFiles() } catch (error) { console.warn('⚠️ Moving generation preset guide files into skills failed:', error instanceof Error ? error.message : error) }
    // Official plugins that ship with this build are installed or updated before anything reads the plugin list.
    const { syncBundledPlugins } = await import('../services/plugins/pluginBundled')
    await syncBundledPlugins()
    // Plugins' skills follow their packages from here on (install, update, on/off, removal).
    const { syncAllPluginSkills } = await import('../services/codex-chat/chatPluginSkills')
    syncAllPluginSkills()
    // Chats (served by the API) reach the external MCP servers' tools once connected.
    const { startExternalMcpServers } = await import('../services/externalMcp/externalMcpServers')
    startExternalMcpServers()
    // Plugin server modules hook into chats and add tools, so they run where the API runs.
    const { startPluginServers } = await import('../services/plugins/pluginServerRuntime')
    startPluginServers()
  }
  if (runtimeRole === 'api') {
    console.log('🧩 CONAI_RUNTIME_ROLE=api, skipping worker daemons, watchers, queues, and schedulers')
    return
  }

  if (runtimeRole === 'worker') {
    console.log('🧩 CONAI_RUNTIME_ROLE=worker, starting runtime side-effect services')
  }

  if (process.env.ENABLE_FILE_WATCHING !== 'false') {
    // Watcher readiness waits on chokidar's initial scan (minutes on large or
    // network folders), so it must not block the HTTP server from listening.
    const startupController = new AbortController()
    watcherStartupController = startupController
    watcherStartupPromise = (async () => {
      try {
        const { FileWatcherService } = await import('../services/fileWatcherService')
        await FileWatcherService.initialize(startupController.signal)
        startupController.signal.throwIfAborted()

        const { BackupSourceWatcherService } = await import('../services/backupSourceWatcherService')
        await BackupSourceWatcherService.initialize(startupController.signal)
        startupController.signal.throwIfAborted()

        const { CustomNodeWatcherService } = await import('../services/customNodeWatcherService')
        await CustomNodeWatcherService.initialize(startupController.signal)
      } catch (error) {
        if (startupController.signal.aborted) {
          return
        }
        console.warn('⚠️  Failed to start file watcher service:', error instanceof Error ? error.message : error)
        console.warn('   Falling back to scheduled scans only')
      }
    })().finally(() => {
      if (watcherStartupController === startupController) {
        watcherStartupController = null
        watcherStartupPromise = null
      }
    })
    void watcherStartupPromise
  } else {
    console.log('👀 File watching disabled, scheduled scans only')
  }

  const { BackgroundQueueService } = await import('../services/backgroundQueue')
  BackgroundQueueService.startMetadataRecovery()
  const { registerStoredMedia } = await import('../services/storedFileMedia')
  // Waits out the boot-time load; a file someone opens before then is registered on the spot (ensureStoredMedia).
  storedMediaBackfillTimer = setTimeout(() => void registerStoredMedia(), 90_000).unref()
  const { GeneratedVideoOptimizationService } = await import('../services/generatedVideoOptimizationService')
  GeneratedVideoOptimizationService.start()

  AutoScanScheduler.start()
  GraphWorkflowExecutionQueue.start()
  GraphWorkflowScheduleService.start()
  GenerationQueueService.start()
  const { ChatGenerationReactionService } = await import('../services/codex-chat/chatGenerationReactions')
  ChatGenerationReactionService.start()
  const { ChatGenerationPromptingService } = await import('../services/codex-chat/chatGenerationPrompting')
  ChatGenerationPromptingService.start()
  const { ChatTaskRunner } = await import('../services/codex-chat/chatTasks')
  ChatTaskRunner.start()
  const { ChatRoutineRunner } = await import('../services/codex-chat/chatRoutines')
  ChatRoutineRunner.start()
  const { ChatAgentRunner } = await import('../services/codex-chat/chatAgentCalls')
  ChatAgentRunner.start()
  const { PostBotRunner } = await import('../services/posts/postBotRunner')
  PostBotRunner.start()
  try {
    // Audio orders whose rows were stored but not queued before the last shutdown/crash.
    const { reconcileAllAudioOrders } = await import('../services/audio/audioOrders')
    const requeued = reconcileAllAudioOrders()
    if (requeued > 0) console.log(`🔊 Re-queued ${requeued} audio order job(s)`)
  } catch (error) {
    console.warn('⚠️ Audio order reconcile failed:', error instanceof Error ? error.message : error)
  }

  const { CleanupService } = await import('../services/cleanupService')
  CleanupService.startPeriodicCleanup()

  const { DatabaseMaintenanceScheduler } = await import('../services/maintenance/databaseMaintenanceScheduler')
  DatabaseMaintenanceScheduler.start()

  const autoTagSchedulerStarted = autoTagScheduler.start()
  if (!autoTagSchedulerStarted) {
    console.log('🤖 Auto-tag scheduler skipped: all processors disabled')
  }

  // Text embeddings for chat recall, lore and search: a slow background pass, idle while embeddings are off.
  const { semanticIndexer } = await import('../services/embeddings/semanticIndex')
  semanticIndexer.start()
  // Shared audio files without metadata are probed in the background, two at a time.
  const { startFileStoreAudioIndexing } = await import('../services/fileStoreAudio')
  startFileStoreAudioIndexing()

  try {
    const { TempImageCleanupScheduler } = await import('../cron/tempImageCleanup')
    TempImageCleanupScheduler.start()
  } catch (error) {
    console.warn('⚠️  Failed to start temp image cleanup scheduler:', error instanceof Error ? error.message : error)
    console.warn('   Temp files will not be automatically cleaned up')
  }

  // Old chat card copies move into the image library once the boot-time scan load has passed.
  setTimeout(() => {
    import('../services/codex-chat/chatCardAssets')
      .then(({ migrateLegacyChatAssets }) => migrateLegacyChatAssets())
      .catch((error) => console.warn('⚠️  Failed to move chat card images into the library:', error instanceof Error ? error.message : error))
    import('../services/codex-chat/chatProfileAssets')
      .then(({ migrateLegacyProfileAssets }) => migrateLegacyProfileAssets())
      .catch((error) => console.warn('⚠️  Failed to move chat profile images into the library:', error instanceof Error ? error.message : error))
    // Art styles saved before they held their own copies: their library images are copied in once.
    import('../services/artStyles')
      .then(({ convertLegacyArtStyleImages }) => convertLegacyArtStyleImages())
      .catch((error) => console.warn('⚠️  Failed to copy old art style images:', error instanceof Error ? error.message : error))
  }, 90_000).unref()
}
