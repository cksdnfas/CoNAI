# 설치와 실행

이 문서는 CoNAI를 로컬에서 설치하고 실행하는 절차를 정리합니다.

## 요구사항

| 항목 | 기준 |
| --- | --- |
| Node.js | `>= 22.13.0` (`package.json`의 engines 기준) |
| npm | Node.js와 함께 설치되는 npm |
| OS | Windows 권장 |
| 디스크 | 이미지/비디오 저장 공간 충분히 확보 |

Node.js 없이 컨테이너로 실행하려면 [Docker로 실행](./DOCKER.md)을 보세요.

## 설치

프로젝트 루트에서 실행합니다.

```bash
npm install
```

루트의 `npm install`은 shared, backend, frontend 워크스페이스 의존성도 함께 설치합니다.

## `.env` 준비

저장소 최상위 폴더에서 다음 명령을 실행하면 `.env.example`을 복사해 `.env`를 만듭니다. 기존 파일은 유지합니다.

```bash
npm run setup
```

주요 기본값:

```ini
PORT=1666
BIND_ADDRESS=0.0.0.0
FRONTEND_URL=http://localhost:1677
ENABLE_EXTERNAL_IP=false
RUNTIME_BASE_PATH=./user
```

처음에는 로컬/내부망 기준으로 시작하고, 외부 공개가 필요할 때만 네트워크와 보안을 별도로 점검하세요.

## 통합 실행

```bash
npm run start:built
```

처음 실행하거나 코드가 바뀌면 통합 빌드를 만듭니다. 브라우저에서 `http://localhost:1666`을 엽니다. API와 백그라운드 작업은 백엔드 프로세스 하나가 처리합니다.

Windows의 `RUN_CoNAI.bat`은 기존 실행을 종료하고 의존성과 DB 상태를 정리한 뒤 통합 실행합니다. 진행 중인 작업을 먼저 마치세요. 같은 데이터 경로에서 개발 서버와 통합 서버를 동시에 실행하지 마세요.

## 개발 서버 실행

```bash
npm run dev
```

기본 주소:

| 항목 | 주소 |
| --- | --- |
| Backend | `http://localhost:1666` |
| Frontend | `http://localhost:1677` |

루트의 `npm run dev`는 공용 패키지와 공식 플러그인을 먼저 빌드하고 shared, backend, frontend를 함께 실행합니다. Windows에서는 `RUN_CoNAI_DEV.bat`으로도 시작할 수 있습니다.

## 프로덕션 빌드

```bash
npm run build
```

전체 빌드는 shared, backend, frontend 순서로 진행됩니다.

## 빌드한 프론트엔드 미리보기

```bash
npm run start
```

프론트엔드 미리보기 서버와 백엔드를 함께 실행합니다. 미리보기 주소는 터미널 출력을 확인합니다.

## 공식 플러그인 확인

관리자로 **확장 → 플러그인 → 공식**을 엽니다. 에이전트 PC, MOSS BBox Studio, Video Canvas, HyperFrames는 앱이 처음 설치할 때 꺼져 있습니다. 사용할 항목만 켭니다.

에이전트 PC에는 별도 Docker 환경이 필요합니다. CoNAI를 호스트에서 실행한다면 [PC만 설치](./DOCKER.md#실행)하고 [연결 설정](./PLUGINS.md#처음-연결하기)에 호스트에서 접근할 수 있는 주소를 넣으세요.

## 문서 사이트 실행

개발 미리보기:

```bash
npm run docs:dev
```

문서 빌드:

```bash
npm run docs:build
```

## 자주 쓰는 빌드 명령

| 명령 | 용도 |
| --- | --- |
| `npm run build` | 일반 전체 빌드 |
| `npm run build:integrated` | 통합 빌드 |
| `npm run build:portable` | 포터블 패키지 생성 |
| `docker compose up -d --build` | 루트 `Dockerfile`로 Docker 이미지 빌드·실행 ([Docker로 실행](./DOCKER.md)) |
| `npm run build:all` | 통합/번들/포터블 빌드 묶음 |

## 실행 후 확인

1. 통합 실행은 `http://localhost:1666`, 개발 서버는 `http://localhost:1677`에 접속합니다.
2. **설정 → 계정·권한**에서 계정을 확인합니다.
3. 기존 폴더를 등록할 때는 **설정 → 라이브러리 → 폴더**에 추가합니다.
4. **설정 → 유지보수**에서 전체 스캔을 실행하고 갤러리에서 이미지를 확인합니다.

## 자주 막히는 지점

| 증상 | 확인 |
| --- | --- |
| `npm install` 실패 | Node 버전, 네트워크, lockfile 충돌 확인 |
| 프론트가 안 열림 | `1677` 포트 사용 여부 확인 |
| 백엔드 API 실패 | `1666` 포트, `FRONTEND_URL`, 방화벽 확인 |
| 이미지가 안 보임 | 감시 폴더 등록과 전체 스캔 상태 확인 |
| 권한 화면만 보임 | 로그인/권한 그룹 설정 확인 |

다음 문서: [초기 설정](./INITIAL_SETUP.md)
