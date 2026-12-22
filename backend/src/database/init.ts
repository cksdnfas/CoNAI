import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { MigrationManager } from './migrationManager';
import { runtimePaths } from '../config/runtimePaths';
import { checkLegacyDatabase, showUpgradeNotice } from '../utils/versionCheck';
import { configureSqliteConnection } from './sqlitePragmas';
import { USER_DB_PATH } from './userSettingsBootstrap';
import { getDatabaseBackupRoot, runDatabaseBackup } from '../services/maintenance/databaseBackupService';

const DB_PATH = runtimePaths.databaseFile;

// 데이터베이스 디렉토리 생성
const dbDir = runtimePaths.databaseDir;
if (!fs.existsSync(dbDir)) {
  fs.mkdirSync(dbDir, { recursive: true });
}

const databaseFileHadContentAtOpen = fs.existsSync(DB_PATH) && fs.statSync(DB_PATH).size > 0;
export const db: Database.Database = new Database(DB_PATH);
configureSqliteConnection(db, { label: 'images.db' });
export const migrationManager = new MigrationManager(db);

/** The migration older versions cannot open the databases after. */
const UNIFIED_MEDIA_MIGRATION = '048_unify_media_items';

/** One copy of images.db and user.db from before that migration, kept apart from the scheduled backups so nothing prunes it. */
async function backUpBeforeUnifiedMedia(): Promise<void> {
  if (!migrationManager.hasRun('000_create_all_tables') || migrationManager.hasRun(UNIFIED_MEDIA_MIGRATION)) return;
  console.log('💾 데이터베이스 구조를 바꾸기 전에 한 번 백업합니다...');
  const userDb = fs.existsSync(USER_DB_PATH) ? new Database(USER_DB_PATH, { readonly: true }) : null;
  try {
    await runDatabaseBackup({
      root: path.join(getDatabaseBackupRoot(), 'before-unified-media'),
      keep: 1,
      sources: [{ fileName: 'images.db', db }, ...(userDb ? [{ fileName: 'user.db', db: userDb }] : [])],
    });
  } catch (error) {
    throw new Error(`업데이트 전 백업에 실패해서 데이터베이스를 바꾸지 않았습니다. 디스크 여유 공간을 확인한 뒤 다시 시작해 주세요. (${error instanceof Error ? error.message : error})`);
  } finally {
    userDb?.close();
  }
}

export const initializeDatabase = async (): Promise<void> => {
  try {
    // 데이터베이스 파일이 새로 생성되는지 확인
    const isNewDatabase = !databaseFileHadContentAtOpen;

    if (!isNewDatabase) {
      // 기존 데이터베이스 - 레거시 버전 체크
      console.log('🔍 기존 데이터베이스 검사 중...');
      const legacyCheck = checkLegacyDatabase(db);

      if (legacyCheck.isLegacy) {
        showUpgradeNotice(legacyCheck);
        process.exit(1);
      }

      console.log('✅ 기존 데이터베이스에 연결되었습니다.');
      await backUpBeforeUnifiedMedia();
    } else {
      console.log('✅ 새로운 데이터베이스가 생성되었습니다.');
    }

    // 마이그레이션 실행 (신규 시스템 테이블 생성)
    console.log('🔄 마이그레이션 실행 중...');
    await migrationManager.migrate({ requireBaseline: isNewDatabase });

    console.log('🎉 데이터베이스 초기화가 완료되었습니다!');
  } catch (error) {
    console.error('❌ 데이터베이스 초기화 중 오류 발생:', error);
    throw error;
  }
};

// 데이터베이스 연결 종료
export const closeDatabase = (): void => {
  db.close();
};
