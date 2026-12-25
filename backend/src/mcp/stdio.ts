/**
 * MCP Stdio 진입점
 *
 * Claude Code에서 stdio 방식으로 직접 사용할 수 있는 별도 진입점.
 * 실행 중인 로컬 백엔드로 요청을 전달하고, 서버가 없을 때만 DB를 직접 연다.
 *
 * 사용법:
 *   npx tsx backend/src/mcp/stdio.ts
 *   node backend/dist/backend/src/mcp/stdio.js
 *
 * Claude Code 설정:
 *   claude mcp add --transport stdio conai -- npx tsx backend/src/mcp/stdio.ts
 */

import './stdioConsole';
import dotenv from 'dotenv';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { resolveEnvPath } from '../utils/envPath';
import { createProductionGracefulShutdownDependencies } from '../startup/gracefulShutdown';

dotenv.config({ path: resolveEnvPath(__dirname), quiet: true });

async function main() {
  const { tryForwardStdioToRunningServer } = await import('./localStdioBridge');
  if (await tryForwardStdioToRunningServer()) return;

  // Importing the server or database/init opens images.db, even before initializeDatabase runs.
  const { ensureRuntimeDirectories } = await import('../config/runtimePaths');
  const { configureSharpRuntime } = await import('../config/sharpRuntime');
  ensureRuntimeDirectories();
  configureSharpRuntime();

  const { createMcpServer } = await import('./server');
  const { initializeDatabase } = await import('../database/init');
  const { initializeUserSettingsDb } = await import('../database/userSettingsDb');
  const { migrateFileStoreLayout } = await import('../services/fileStorePaths');
  const { initializeApiGenerationDb } = await import('../database/apiGenerationDb');

  const stopping = new Promise<void>((resolve) => {
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
  });
  try {
    await initializeDatabase();
    initializeUserSettingsDb();
    migrateFileStoreLayout();
    initializeApiGenerationDb();

    const server = serveStdio(() => createMcpServer(), {
      onerror: (error) => console.error('[MCP] stdio error:', error.message),
    });
    console.error('[MCP] CoNAI MCP server running on stdio');
    await stopping;
    await server.close();
  } finally {
    const db = createProductionGracefulShutdownDependencies();
    const results = await Promise.allSettled([
      db.closeMainDatabase(), db.closeUserSettingsDatabase(), db.closeApiGenerationDatabase(),
      db.closeAudioDatabase?.(), db.closeAuthDatabase?.(), db.closeDanbooruDatabase?.(),
    ]);
    for (const result of results) {
      if (result.status === 'rejected') {
        console.error('[MCP] Database cleanup failed:', result.reason);
        process.exitCode = 1;
      }
    }
  }
  process.exit();
}

main().catch((error) => {
  console.error('[MCP] Fatal error:', error);
  process.exit(1);
});
