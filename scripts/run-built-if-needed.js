#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { ensureWorkspaceDependencies } = require('./ensure-workspace-dependencies');

const ROOT_DIR = path.resolve(__dirname, '..');
const BACKEND_DIR = path.join(ROOT_DIR, 'backend');
const BACKEND_ENTRY = path.join(BACKEND_DIR, 'dist', 'backend', 'src', 'index.js');
const FRONTEND_INDEX = path.join(BACKEND_DIR, 'dist', 'frontend', 'index.html');

// libuv 스레드풀 기본값은 4로, 비동기 fs/crypto 호출 전부가 이 4개 스레드를
// 공유한다. 기동 직후 chokidar 초기 스캔·폴더 스캔·해시 작업이 큐를 채우면
// HTTP 이미지 스트리밍까지 같은 큐에서 대기하므로 웹 탐색 전체가 밀린다.
// 반드시 프로세스 시작 전에 주입해야 하며(첫 스레드풀 사용 시 고정), .env 는
// 프로세스 시작 후에 로드되므로 여기 런처가 유일하게 안전한 주입 지점이다.
const runtimeThreadPoolEnv = process.env.UV_THREADPOOL_SIZE
  ? {}
  : { UV_THREADPOOL_SIZE: '16' };

const cliArgs = process.argv.slice(2);
const args = new Set(cliArgs);
const isCheckOnly = args.has('--check');
const isBuildOnly = args.has('--build-only');
const isSkipBuild = args.has('--skip-build');

// 단독 api/worker 요청을 전체 서버로 바꿔 실행하면 같은 DB에 서버가 둘 붙을 수 있으므로 거부한다.
function handleRemovedSplitRuntimeArgs() {
  const roleArg = cliArgs.find((arg) => arg === '--api' || arg === '--worker'
    || (arg.startsWith('--runtime-role=') && arg !== '--runtime-role=all'));
  if (roleArg) {
    console.error(`❌ ${roleArg} was removed: CoNAI always runs as a single process. Start it without this option.`);
    process.exit(1);
  }

  if (args.has('--split')) {
    console.warn('⚠️  --split was removed: running as a single process.');
  }
}

const SOURCE_TARGETS = [
  path.join(ROOT_DIR, '.env'),
  path.join(ROOT_DIR, '.env.example'),
  path.join(ROOT_DIR, '.env.local'),
  path.join(ROOT_DIR, '.env.production'),
  path.join(ROOT_DIR, '.env.production.local'),
  path.join(ROOT_DIR, 'package.json'),
  path.join(ROOT_DIR, 'package-lock.json'),
  path.join(ROOT_DIR, 'scripts', 'build-integrated.js'),
  path.join(ROOT_DIR, 'scripts', 'ensure-workspace-dependencies.js'),
  path.join(ROOT_DIR, 'frontend', 'package.json'),
  path.join(ROOT_DIR, 'frontend', 'index.html'),
  path.join(ROOT_DIR, 'frontend', 'public'),
  path.join(ROOT_DIR, 'frontend', 'scripts'),
  path.join(ROOT_DIR, 'frontend', 'src'),
  path.join(ROOT_DIR, 'frontend', 'tsconfig.app.json'),
  path.join(ROOT_DIR, 'frontend', 'tsconfig.json'),
  path.join(ROOT_DIR, 'frontend', 'tsconfig.node.json'),
  path.join(ROOT_DIR, 'frontend', 'vite.config.ts'),
  path.join(ROOT_DIR, 'backend', 'package.json'),
  path.join(ROOT_DIR, 'backend', 'src'),
  path.join(ROOT_DIR, 'backend', 'tsconfig.json'),
  path.join(ROOT_DIR, 'shared', 'package.json'),
  path.join(ROOT_DIR, 'shared', 'src'),
  path.join(ROOT_DIR, 'shared', 'tsconfig.json'),
];

const OUTPUT_TARGETS = [BACKEND_ENTRY, FRONTEND_INDEX];

function exists(targetPath) {
  return fs.existsSync(targetPath);
}

function listChildrenSafe(targetPath) {
  try {
    return fs.readdirSync(targetPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

function getLatestModifiedMs(targetPath) {
  if (!exists(targetPath)) {
    return 0;
  }

  const stats = fs.statSync(targetPath);
  if (stats.isFile()) {
    return stats.mtimeMs;
  }

  let latest = stats.mtimeMs;
  for (const entry of listChildrenSafe(targetPath)) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === 'build-output') {
      continue;
    }

    const childPath = path.join(targetPath, entry.name);
    latest = Math.max(latest, getLatestModifiedMs(childPath));
  }

  return latest;
}

function getOldestModifiedMs(paths) {
  let oldest = Number.POSITIVE_INFINITY;

  for (const targetPath of paths) {
    if (!exists(targetPath)) {
      return 0;
    }

    oldest = Math.min(oldest, fs.statSync(targetPath).mtimeMs);
  }

  return Number.isFinite(oldest) ? oldest : 0;
}

function formatLocalTime(timestamp) {
  if (!timestamp) {
    return 'missing';
  }

  return new Date(timestamp).toLocaleString('ko-KR', { hour12: false });
}

function isBuildStale() {
  const missingOutputs = OUTPUT_TARGETS.filter((targetPath) => !exists(targetPath));
  if (missingOutputs.length > 0) {
    return {
      stale: true,
      reason: `missing output: ${missingOutputs.map((item) => path.relative(ROOT_DIR, item)).join(', ')}`,
      latestSourceMs: Math.max(...SOURCE_TARGETS.map(getLatestModifiedMs)),
      oldestOutputMs: 0,
    };
  }

  const latestSourceMs = Math.max(...SOURCE_TARGETS.map(getLatestModifiedMs));
  const oldestOutputMs = getOldestModifiedMs(OUTPUT_TARGETS);

  if (latestSourceMs > oldestOutputMs) {
    return {
      stale: true,
      reason: 'source files are newer than integrated build output',
      latestSourceMs,
      oldestOutputMs,
    };
  }

  return {
    stale: false,
    reason: 'integrated build is up to date',
    latestSourceMs,
    oldestOutputMs,
  };
}

function runCommand(command, commandArgs, options = {}) {
  const result = spawnSync(command, commandArgs, {
    cwd: options.cwd ?? ROOT_DIR,
    stdio: 'inherit',
    shell: options.shell ?? (process.platform === 'win32'),
    env: {
      ...process.env,
      ...(options.env ?? {}),
    },
  });

  if (typeof result.status === 'number') {
    return result.status;
  }

  return 1;
}

function main() {
  handleRemovedSplitRuntimeArgs();

  if (!isCheckOnly) {
    ensureWorkspaceDependencies();
  }

  const status = isBuildStale();

  console.log('');
  console.log('=== CoNAI Build And Run ===');
  console.log(`Build status : ${status.stale ? 'stale' : 'fresh'}`);
  console.log(`Reason       : ${status.reason}`);
  console.log(`Latest source: ${formatLocalTime(status.latestSourceMs)}`);
  console.log(`Build output : ${formatLocalTime(status.oldestOutputMs)}`);
  console.log(`Build mode   : ${isSkipBuild ? 'skip requested' : 'auto'}`);
  console.log('');

  if (isCheckOnly) {
    process.exit(0);
  }

  if (status.stale && isSkipBuild) {
    console.error('Build output is stale, but --skip-build was used.');
    console.error('Run without --skip-build or use RUN_CoNAI.bat to prepare the build once.');
    process.exit(1);
  }

  if (status.stale) {
    console.log('Running production build...');
    const buildExitCode = runCommand('npm', ['run', 'build:integrated'], { cwd: ROOT_DIR });
    if (buildExitCode !== 0) {
      process.exit(buildExitCode);
    }
    console.log('Production build completed.');
    console.log('');
  } else {
    console.log('Skipping build, current integrated output is already up to date.');
    console.log('');
  }

  if (isBuildOnly) {
    process.exit(0);
  }

  console.log('Starting built backend with bundled frontend...');
  console.log('Open: configured PORT from .env (default http://localhost:1666)');
  console.log('');

  const startExitCode = runCommand(process.execPath, [BACKEND_ENTRY], {
    cwd: BACKEND_DIR,
    shell: false,
    env: {
      ...runtimeThreadPoolEnv,
      NODE_ENV: 'production',
    },
  });

  process.exit(startExitCode);
}

main();
