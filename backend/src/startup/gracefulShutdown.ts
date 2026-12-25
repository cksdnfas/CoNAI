export const SHUTDOWN_DRAIN_TIMEOUT_MS = 3000;
export const SHUTDOWN_FORCE_EXIT_TIMEOUT_MS = 10000;

export interface GracefulShutdownServer {
  close(callback?: (error?: Error) => void): unknown;
  closeIdleConnections?(): void;
  closeAllConnections?(): void;
}

export interface ShutdownTimerHandle {
  unref(): void;
}

export interface GracefulShutdownDependencies {
  stopMemoryTelemetry?(): void | Promise<void>;
  shutdownRuntimeEventStreams(): number | Promise<number>;
  stopGenerationQueue(): void | Promise<void>;
  stopGraphWorkflowExecutionQueue(): void | Promise<void>;
  stopGraphWorkflowScheduleService(): void | Promise<void>;
  cancelRuntimeWatcherStartup(): void | Promise<void>;
  waitForRuntimeWatcherStartup(): void | Promise<void>;
  stopBackupSourceWatcher(): void | Promise<void>;
  stopFileWatcher(): void | Promise<void>;
  stopCustomNodeWatcher(): void | Promise<void>;
  stopAutoScanScheduler(): void | Promise<void>;
  stopAutoTagScheduler(): void | Promise<void>;
  stopTempImageCleanupScheduler(): void | Promise<void>;
  stopFileStoreMaintenance?(): void | Promise<void>;
  stopGenerationHistoryCleanupScheduler(): void | Promise<void>;
  cleanupTempFiles(): void | Promise<void>;
  stopTaggerDaemon(): void | Promise<void>;
  shutdownRuntimeJobs(): number | Promise<number>;
  closeMainDatabase(): void | Promise<void>;
  closeUserSettingsDatabase(): void | Promise<void>;
  closeApiGenerationDatabase(): void | Promise<void>;
  closeAudioDatabase?(): void | Promise<void>;
  closeAuthDatabase?(): void | Promise<void>;
  closeDanbooruDatabase?(): void | Promise<void>;
  scheduleTimeout(callback: () => void, delayMs: number): ShutdownTimerHandle;
  processExit(code: number): void;
}

export interface GracefulShutdownOptions {
  server: GracefulShutdownServer | null;
  isSafeSmokeMode: boolean;
  shouldOwnTempFileLifecycle: boolean;
  dependencies?: GracefulShutdownDependencies;
  drainTimeoutMs?: number;
  forceExitTimeoutMs?: number;
  logger?: Pick<Console, 'log' | 'warn' | 'error'>;
}

export type GracefulShutdown = (signal: string) => Promise<void>;

export interface ShutdownSignalRegistrar {
  on(signal: 'SIGTERM' | 'SIGINT', listener: () => void): unknown;
}

/** Build the production adapters separately so the coordinator can be exercised without process or DB effects. */
export function createProductionGracefulShutdownDependencies(): GracefulShutdownDependencies {
  return {
    stopMemoryTelemetry: async () => {
      const { stopMemoryTelemetry } = await import('../config/memoryTelemetry');
      stopMemoryTelemetry();
    },
    shutdownRuntimeEventStreams: async () => {
      const { closeAgentPcDisplayTunnels } = await import('../services/agentPcProxy');
      closeAgentPcDisplayTunnels();
      const { RuntimeEventBroadcaster } = await import('../services/runtime-events/runtimeEventBroadcaster');
      return RuntimeEventBroadcaster.shutdown();
    },
    stopGenerationQueue: async () => {
      const { ChatTaskRunner } = await import('../services/codex-chat/chatTasks');
      ChatTaskRunner.stop();
      const { ChatRoutineRunner } = await import('../services/codex-chat/chatRoutines');
      const routinesDrained = ChatRoutineRunner.stopAndDrain();
      const { PostBotRunner } = await import('../services/posts/postBotRunner');
      const boardCallsDrained = PostBotRunner.stop();
      const { ChatAgentRunner } = await import('../services/codex-chat/chatAgentCalls');
      ChatAgentRunner.stop();
      await Promise.all([routinesDrained, boardCallsDrained]);
      const { ChatGenerationReactionService } = await import('../services/codex-chat/chatGenerationReactions');
      await ChatGenerationReactionService.stop();
      const { ChatGenerationPromptingService } = await import('../services/codex-chat/chatGenerationPrompting');
      await ChatGenerationPromptingService.stop();
      const { closeClaudeChatMcpServer } = await import('../services/codex-chat/claudeChatCompletion');
      await closeClaudeChatMcpServer();
      const { closeExternalMcpServers } = await import('../services/externalMcp/externalMcpServers');
      await closeExternalMcpServers();
      const { closePluginServers } = await import('../services/plugins/pluginServerRuntime');
      await closePluginServers();
      const { GenerationQueueService } = await import('../services/generationQueueService');
      const { GeneratedVideoOptimizationService } = await import('../services/generatedVideoOptimizationService');
      // Together, so a slow generation job cannot delay the FFmpeg abort past the forced exit.
      await Promise.all([GenerationQueueService.stopAndDrain(), GeneratedVideoOptimizationService.stopAndDrain()]);
    },
    stopGraphWorkflowExecutionQueue: async () => {
      const { GraphWorkflowExecutionQueue } = await import('../services/graphWorkflowExecutionQueue');
      await GraphWorkflowExecutionQueue.stop();
    },
    stopGraphWorkflowScheduleService: async () => {
      const { GraphWorkflowScheduleService } = await import('../services/graphWorkflowScheduleService');
      await GraphWorkflowScheduleService.stopAndDrain();
    },
    cancelRuntimeWatcherStartup: async () => {
      const { cancelRuntimeWatcherStartup } = await import('./startRuntimeSideEffectServices');
      cancelRuntimeWatcherStartup();
    },
    waitForRuntimeWatcherStartup: async () => {
      const { waitForRuntimeWatcherStartup } = await import('./startRuntimeSideEffectServices');
      await waitForRuntimeWatcherStartup();
    },
    stopBackupSourceWatcher: async () => {
      const { BackupSourceWatcherService } = await import('../services/backupSourceWatcherService');
      await BackupSourceWatcherService.stopAll();
    },
    stopFileWatcher: async () => {
      const { FileWatcherService } = await import('../services/fileWatcherService');
      await FileWatcherService.stopAll();
    },
    stopCustomNodeWatcher: async () => {
      const { CustomNodeWatcherService } = await import('../services/customNodeWatcherService');
      const { CustomNodeRegistryService } = await import('../services/customNodeRegistryService');
      const registryDrained = CustomNodeRegistryService.stopAndDrain();
      try { await CustomNodeWatcherService.stopAll(); } finally { await registryDrained; }
    },
    stopAutoScanScheduler: async () => {
      const { AutoScanScheduler } = await import('../services/autoScanScheduler');
      await AutoScanScheduler.stopAndDrain();
    },
    stopAutoTagScheduler: async () => {
      const { autoTagScheduler } = await import('../services/autoTagScheduler');
      await autoTagScheduler.stopAndDrain();
    },
    stopTempImageCleanupScheduler: async () => {
      const { TempImageCleanupScheduler } = await import('../cron/tempImageCleanup');
      TempImageCleanupScheduler.stop();
    },
    stopFileStoreMaintenance: async () => {
      const { stopFileStoreMaintenance } = await import('../services/fileStoreService');
      stopFileStoreMaintenance();
    },
    stopGenerationHistoryCleanupScheduler: async () => {
      const { CleanupService } = await import('../services/cleanupService');
      CleanupService.stopPeriodicCleanup();
    },
    cleanupTempFiles: async () => {
      const { TempImageService } = await import('../services/tempImageService');
      const { settingsService } = await import('../services/settingsService');
      const settings = settingsService.loadSettings();
      const shouldCleanupCanvas = settings.general.autoCleanupCanvasOnShutdown ?? false;
      await TempImageService.cleanupAll(!shouldCleanupCanvas);
    },
    stopTaggerDaemon: async () => {
      // Running jobs must record 'shutdown' before losing the daemon, or they end as handler errors. Idempotent.
      const { RuntimeJobRunner } = await import('../services/runtimeJobs/runtimeJobRunner');
      RuntimeJobRunner.shutdown();
      const { imageTaggerService } = await import('../services/imageTaggerService');
      await imageTaggerService.stopDaemon();
      const { semanticIndexer } = await import('../services/embeddings/semanticIndex');
      const drained = semanticIndexer.stop();
      const { textWorker } = await import('../services/aiWorker/textEmbeddingService');
      const { stopFileStoreAudioIndexing } = await import('../services/fileStoreAudio');
      await Promise.all([drained, textWorker.stop(), stopFileStoreAudioIndexing()]);
    },
    shutdownRuntimeJobs: async () => {
      const { RuntimeJobRunner } = await import('../services/runtimeJobs/runtimeJobRunner');
      const interrupted = RuntimeJobRunner.shutdown();
      const { shutdownKnowledgeEvaluationRuntime } = await import('../services/posts/knowledge/knowledgeEvaluation');
      const { shutdownPostTopicEvaluationRuntime } = await import('../services/posts/postTopicEvaluation');
      const { DatabaseMaintenanceScheduler } = await import('../services/maintenance/databaseMaintenanceScheduler');
      const { waitForDatabaseBackup } = await import('../services/maintenance/databaseBackupService');
      DatabaseMaintenanceScheduler.stop();
      shutdownKnowledgeEvaluationRuntime();
      shutdownPostTopicEvaluationRuntime();
      await RuntimeJobRunner.shutdownAndDrain();
      const { BackgroundQueueService } = await import('../services/backgroundQueue');
      await BackgroundQueueService.stopAndDrain();
      // The abort above stops a running backup at its next page step; let it close its handles before the
      // connections are closed.
      await waitForDatabaseBackup();
      return interrupted;
    },
    closeMainDatabase: async () => {
      const { closeDatabase } = await import('../database/init');
      closeDatabase();
    },
    closeUserSettingsDatabase: async () => {
      const { closeUserSettingsDb } = await import('../database/userSettingsDb');
      closeUserSettingsDb();
    },
    closeApiGenerationDatabase: async () => {
      const { closeApiGenerationDb } = await import('../database/apiGenerationDb');
      closeApiGenerationDb();
    },
    closeAudioDatabase: async () => {
      const { closeAudioDb } = await import('../database/audioDb');
      closeAudioDb();
    },
    closeAuthDatabase: async () => {
      const { closeAuthDb } = await import('../database/authDb');
      closeAuthDb();
    },
    closeDanbooruDatabase: async () => {
      const { danbooruBrowserService } = await import('../services/danbooruBrowserService');
      danbooruBrowserService.close();
    },
    scheduleTimeout: (callback, delayMs) => setTimeout(callback, delayMs),
    processExit: (code) => process.exit(code),
  };
}

async function runCleanupStep<T>(
  action: () => T | Promise<T>,
  onSuccess: (result: T) => void,
  warning: string,
  logger: Pick<Console, 'warn'>,
): Promise<void> {
  try {
    const result = await action();
    onSuccess(result);
  } catch (error) {
    logger.warn(warning, error);
  }
}

/** Coordinate the established shutdown sequence without owning startup or server creation. */
export function createGracefulShutdownCoordinator(options: GracefulShutdownOptions): GracefulShutdown {
  const {
    server,
    isSafeSmokeMode,
    shouldOwnTempFileLifecycle,
    dependencies = createProductionGracefulShutdownDependencies(),
    drainTimeoutMs = SHUTDOWN_DRAIN_TIMEOUT_MS,
    forceExitTimeoutMs = SHUTDOWN_FORCE_EXIT_TIMEOUT_MS,
    logger = console,
  } = options;
  let isShuttingDown = false;

  return async (signal: string): Promise<void> => {
    if (isShuttingDown) {
      logger.log(`Received ${signal}, but shutdown is already in progress...`);
      return;
    }

    isShuttingDown = true;
    logger.log(`\n🛑 Received ${signal}. Shutting down gracefully...`);

    const forceExitTimer = dependencies.scheduleTimeout(() => {
      logger.error('❌ Forced shutdown after timeout');
      dependencies.processExit(1);
    }, forceExitTimeoutMs);
    forceExitTimer.unref();

    const activeServer = server;
    let serverClosePromise: Promise<void> | null = null;
    if (activeServer) {
      // Stop accepting new requests first, but keep SSE alive while workers drain
      // so their final state remains observable.
      serverClosePromise = new Promise<void>((resolve) => {
        try {
          activeServer.close((error) => {
            if (error) {
              logger.warn('⚠️  Error closing HTTP server:', error);
            }
            resolve();
          });
        } catch (error) {
          logger.warn('⚠️  Error closing HTTP server:', error);
          resolve();
        }

        try {
          activeServer.closeIdleConnections?.();
        } catch (error) {
          logger.warn('⚠️  Error closing idle HTTP connections:', error);
        }
      });
    }

    if (!isSafeSmokeMode) {
      if (dependencies.stopMemoryTelemetry) {
        await runCleanupStep(
          dependencies.stopMemoryTelemetry,
          () => undefined,
          '⚠️  Error stopping memory telemetry:',
          logger,
        );
      }
    }

    const step = (action: () => void | Promise<void>, success: string, warning: string) =>
      runCleanupStep(action, () => logger.log(success), warning, logger);
    const stopGraphWorkflows = async () => {
      await step(dependencies.stopGraphWorkflowScheduleService, '✅ Graph workflow schedule service stopped', '⚠️  Error stopping graph workflow schedule service:');
      await step(dependencies.stopGraphWorkflowExecutionQueue, '✅ Graph workflow execution queue drained', '⚠️  Error stopping graph workflow execution queue:');
    };
    const stopWatchersAndSchedulers = async () => {
      await runCleanupStep(dependencies.cancelRuntimeWatcherStartup, () => undefined, '⚠️  Error cancelling runtime watcher startup:', logger);
      await runCleanupStep(dependencies.waitForRuntimeWatcherStartup, () => undefined, '⚠️  Error waiting for runtime watcher startup:', logger);
      await Promise.all([
        step(dependencies.stopBackupSourceWatcher, '✅ Backup source watcher service stopped', '⚠️  Error stopping backup source watcher service:'),
        step(dependencies.stopFileWatcher, '✅ File watcher service stopped', '⚠️  Error stopping file watcher service:'),
        step(dependencies.stopCustomNodeWatcher, '✅ Custom node watcher service stopped', '⚠️  Error stopping custom node watcher service:'),
        step(dependencies.stopAutoScanScheduler, '✅ Auto-scan scheduler stopped', '⚠️  Error stopping auto-scan scheduler:'),
        step(dependencies.stopAutoTagScheduler, '✅ Auto-tag scheduler stopped', '⚠️  Error stopping auto-tag scheduler:'),
        step(dependencies.stopTempImageCleanupScheduler, '✅ Temp image cleanup scheduler stopped', '⚠️  Error stopping temp image cleanup scheduler:'),
        step(dependencies.stopGenerationHistoryCleanupScheduler, '✅ Generation history cleanup scheduler stopped', '⚠️  Error stopping generation history cleanup scheduler:'),
      ]);
    };

    // Stage 1: stop every source of new work and drain the queues.
    if (dependencies.stopFileStoreMaintenance) {
      await runCleanupStep(dependencies.stopFileStoreMaintenance, () => undefined, '⚠️  Error stopping file store maintenance:', logger);
    }
    if (!isSafeSmokeMode) {
      await Promise.all([
        (async () => {
          // Workflows must record their shutdown abort before the queue and MCP/plugin servers end their child work.
          await stopGraphWorkflows();
          await step(dependencies.stopGenerationQueue, '✅ Generation queue drained', '⚠️  Error stopping generation queue:');
        })(),
        stopWatchersAndSchedulers(),
      ]);
    }

    // Stage 2: runs after the producers above, which may submit jobs while they drain.
    await Promise.all([
      runCleanupStep(
        dependencies.shutdownRuntimeJobs,
        (interruptedJobCount) => {
          if (interruptedJobCount > 0) {
            logger.log(`✅ Runtime jobs marked as interrupted (${interruptedJobCount})`);
          }
        },
        '⚠️  Error closing runtime jobs:',
        logger,
      ),
      isSafeSmokeMode ? undefined : step(dependencies.stopTaggerDaemon, '✅ Tagger daemon stopped', '⚠️  Error stopping tagger daemon:'),
    ]);

    // Stage 3: temp files, streams and the server; databases close last.
    if (shouldOwnTempFileLifecycle) {
      await step(dependencies.cleanupTempFiles, '✅ All temp files cleaned up', '⚠️  Error cleaning up temp files:');
    }

    await runCleanupStep(
      dependencies.shutdownRuntimeEventStreams,
      (closedStreamCount) => {
        if (closedStreamCount > 0) {
          logger.log(`✅ Runtime event streams closed (${closedStreamCount})`);
        }
      },
      '⚠️  Error closing runtime event streams:',
      logger,
    );

    if (activeServer && serverClosePromise) {
      await Promise.race([
        serverClosePromise,
        new Promise<void>((resolve) => {
          dependencies.scheduleTimeout(resolve, drainTimeoutMs).unref();
        }),
      ]);

      try {
        activeServer.closeAllConnections?.();
      } catch (error) {
        logger.warn('⚠️  Error closing remaining HTTP connections:', error);
      }
      logger.log('✅ Server closed');
    } else {
      logger.log('✅ Server was not running or already closed');
    }

    await runCleanupStep(
      dependencies.closeMainDatabase,
      () => logger.log('✅ Main database connection closed'),
      '⚠️  Error closing main database:',
      logger,
    );
    await runCleanupStep(
      dependencies.closeUserSettingsDatabase,
      () => logger.log('✅ User settings database connection closed'),
      '⚠️  Error closing user settings database:',
      logger,
    );
    await runCleanupStep(
      dependencies.closeApiGenerationDatabase,
      () => logger.log('✅ API generation database connection closed'),
      '⚠️  Error closing API generation database:',
      logger,
    );
    if (dependencies.closeAudioDatabase) {
      await runCleanupStep(
        dependencies.closeAudioDatabase,
        () => logger.log('✅ Audio database connection closed'),
        '⚠️  Error closing audio database:',
        logger,
      );
    }
    if (dependencies.closeAuthDatabase) {
      await runCleanupStep(
        dependencies.closeAuthDatabase,
        () => logger.log('✅ Auth database connection closed'),
        '⚠️  Error closing auth database:',
        logger,
      );
    }
    if (dependencies.closeDanbooruDatabase) {
      await runCleanupStep(
        dependencies.closeDanbooruDatabase,
        () => logger.log('✅ Danbooru database connection closed'),
        '⚠️  Error closing Danbooru database:',
        logger,
      );
    }

    dependencies.processExit(0);
  };
}

/** Register only the two process signals supported by the existing backend lifecycle. */
export function registerGracefulShutdownSignalHandlers(
  shutdown: GracefulShutdown,
  registrar: ShutdownSignalRegistrar = process,
): void {
  registrar.on('SIGTERM', () => void shutdown('SIGTERM'));
  registrar.on('SIGINT', () => void shutdown('SIGINT'));
}
