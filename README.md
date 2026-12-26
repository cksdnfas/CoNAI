<div align="center">

# CoNAI

**이미지·영상·오디오 관리와 AI 생성, 채팅, 지식 정리, 자동화를 한곳에서**

[![Docs](https://img.shields.io/badge/docs-GitHub%20Pages-2ea44f?style=for-the-badge)](https://cksdnfas.github.io/CoNAI/)
[![Version](https://img.shields.io/badge/version-26.12.26-4f46e5?style=for-the-badge)](docs/RELEASE-MD/RELEASE_26.12.26.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.13.0-339933?style=for-the-badge)](package.json)
[![Docs Deploy](https://img.shields.io/github/actions/workflow/status/cksdnfas/CoNAI/docs-pages.yml?label=pages&style=for-the-badge)](https://github.com/cksdnfas/CoNAI/actions/workflows/docs-pages.yml)

[사용자 문서](https://cksdnfas.github.io/CoNAI/) · [처음 시작하기](docs/GUIDE/START_HERE.md) · [에이전트 PC](docs/GUIDE/PLUGINS.md#에이전트-pc) · [26.12.26 릴리즈 노트](docs/RELEASE-MD/RELEASE_26.12.26.md)

</div>

---

CoNAI는 개인이나 소규모 팀이 직접 운영하는 미디어 라이브러리입니다. 이미지의 생성 설정을 찾아 다시 사용하고, 영상과 오디오를 편집하며, 파일과 게시글을 채팅에서 참조할 수 있습니다. 반복 작업은 워크플로우와 채팅 루틴으로 예약합니다.

---

## 26.12.26 변경 사항

> **업데이트 전에 [데이터를 백업하세요](docs/RELEASE-MD/RELEASE_26.12.26.md#업그레이드-전-확인).** 갤러리와 파일함의 미디어 정보를 통합하면 이전 버전에서 DB를 열 수 없습니다.

- [에이전트 PC](docs/GUIDE/PLUGINS.md#에이전트-pc)가 공식 플러그인으로 추가됐습니다. 별도 Docker PC의 화면과 파일을 열고 전용 채팅 프로필에 작업을 맡깁니다.
- 갤러리와 [파일함](docs/GUIDE/FILES.md#라이브러리와-주고받기)이 같은 미디어의 프롬프트·태그·평점을 공유합니다. 업로드 후처리 중에도 원본을 열 수 있습니다.
- [오디오](docs/GUIDE/AUDIO.md)에서 AI 채택본을 날짜별로 검수하고 [Video Canvas](docs/GUIDE/PLUGINS.md#video-canvas-video-canvas)에서 생성한 영상을 타임라인으로 편집합니다.
- 기본 태거는 Haruka Base입니다. 캐릭터·스타일·프롬프트에서 선택한 항목을 생성 화면으로 바로 보냅니다.

---

## 빠른 링크

| 항목 | 링크 |
| --- | --- |
| 사용자 문서 | https://cksdnfas.github.io/CoNAI/ |
| 가이드 목록 | https://cksdnfas.github.io/CoNAI/GUIDE/ |
| 설치와 실행 | https://cksdnfas.github.io/CoNAI/GUIDE/INSTALLATION.html |
| Docker로 실행 | https://cksdnfas.github.io/CoNAI/GUIDE/DOCKER.html |
| 이미지 생성 개요 | https://cksdnfas.github.io/CoNAI/GUIDE/GENERATION_OVERVIEW.html |
| 워크플로우 편집 | https://cksdnfas.github.io/CoNAI/GUIDE/WORKFLOW_EDITOR.html |
| MCP 가이드 | https://cksdnfas.github.io/CoNAI/GUIDE/MCP_GUIDE.html |
| 에이전트 PC | [컨테이너 설치](docs/GUIDE/DOCKER.md#실행) · [연결과 사용](docs/GUIDE/PLUGINS.md#처음-연결하기) |
| 공개 버전 | [최신 다운로드](https://github.com/cksdnfas/CoNAI/releases/latest) · [전체 릴리즈 노트](docs/RELEASE-MD/index.md) |

---

## 주요 기능

### 미디어 라이브러리

- ComfyUI, NovelAI, Stable Diffusion 메타데이터 추출
- 이미지, GIF, 비디오 프리뷰와 상세 뷰어
- 평점, 태그, 그룹, 업로드 결과, 생성 이력 관리
- 유사 이미지/중복 검사와 상세 비교 흐름

### 검색과 정리

- 프롬프트 · 모델 · 평가 탭 라이브러리 검색
- 단부루 사전 한국어 이름·설명 검색, 프롬프트 그룹, wildcard 탐색
- 감시 폴더와 백업 소스 기반 파일 등록
- 캐릭터·그림 스타일·RefMod 관리

### 생성과 워크플로우

- NAI · Codex · 이미지 API(OpenAI·Gemini 나노바나나) · ComfyUI를 한 생성 탭에서
- 모듈 그래프 워크플로 편집·실행과 노드 워크플로 공용 페이지
- 생성 큐·예약 실행·재시도·취소, 생성 로그 탭

### 파일함과 오디오

- 공용 파일함과 프로젝트 작업 공간
- 파일함 폴더를 연결하는 오디오 라이브러리와 전역 미니 플레이어
- 파일·라이브러리 통합 휴지통과 동반 복원

### 채팅과 외부 연동

- Codex·Claude Code·API LLM 채팅과 페이지 어시스턴트
- 공식 플러그인 4종(에이전트 PC·MOSS BBox Studio·Video Canvas·HyperFrames)
- 페이지 접근과 읽기·수정·삭제 권한, 프로필별 도구 선택
- **설정 → 시스템 → MCP**에서 HTTP MCP를 켜고 Claude Code·Hermes Agent 등 외부 클라이언트 연동

---

## 기술 스택

| 영역 | 스택 |
| --- | --- |
| Frontend | React 19, TypeScript, Vite, React Query, Tailwind/Radix 계열 UI |
| Backend | Node.js, TypeScript, Express, better-sqlite3, sharp, ffmpeg |
| Shared | 공통 타입, 상수, 유틸 패키지 |
| Docs | VitePress + GitHub Pages |
| Integration | MCP SDK, ComfyUI API, NovelAI, 로컬 파일 시스템 |

---

## 설치와 실행

### 로컬에서 실행

Node.js `22.13.0` 이상과 npm이 필요합니다. 저장소 최상위 폴더에서 실행합니다.

```bash
npm install
npm run setup
npm run start:built
```

브라우저에서 `http://localhost:1666`을 엽니다. 처음 실행하거나 소스가 바뀌면 통합 빌드를 먼저 만듭니다. Windows에서는 [RUN_CoNAI.bat](RUN_CoNAI.bat)으로 기존 실행을 종료하고 다시 시작할 수도 있습니다.

### 개발 서버

```bash
npm run dev
```

개발 모드는 공용 패키지와 공식 플러그인을 준비한 뒤 프론트엔드(`http://localhost:1677`)와 백엔드(`http://localhost:1666`)를 실행합니다. [설치와 실행](docs/GUIDE/INSTALLATION.md)에서 다른 실행 방식을 확인하세요.

### Docker로 실행

Node.js 설치 없이 컨테이너 하나로 실행합니다. 기본 이미지는 **CPU 전용**입니다.

```bash
docker compose up -d --build        # http://localhost:1666
```

NVIDIA GPU는 별도 빌드로 선택합니다. CUDA 빌드는 `compose.gpu.yaml`의 `TORCH_BACKEND` 인자를 사용하며 환경 변수 `CONAI_TORCH_BACKEND`로 선택합니다. GPU·드라이버별 선택은 [Docker 가이드](docs/GUIDE/DOCKER.md)를 참고합니다.

```bash
docker compose -f compose.yaml -f compose.gpu.yaml up -d --build
```

| 확인할 것 | 내용 |
| --- | --- |
| 데이터 | `conai-data` 볼륨 → `/app/data/user` |
| 첫 관리자 | 컨테이너 안에서 `POST http://127.0.0.1:1666/api/auth/setup`으로 생성 |
| 감시 폴더 | 호스트 폴더를 볼륨으로 마운트하고 컨테이너 경로로 등록 |
| 프록시 없이 공개 | `TRUST_PROXY=false` 설정 |
| GPU 확인 | `docker compose exec conai /opt/conai-ai/bin/python -c "import torch; print(torch.cuda.is_available())"` |

GPU 확인, Coolify 배포 설정, 환경 변수는 [Docker로 실행 가이드](https://cksdnfas.github.io/CoNAI/GUIDE/DOCKER.html)에 정리돼 있습니다.

### 에이전트 PC 연결 (선택)

관리자가 **확장 → 플러그인 → 공식**에서 **에이전트 PC**를 켭니다. 플러그인은 앱에 포함되며 실제 PC는 별도 컨테이너입니다. ZIP 설치와 Docker 소켓 공유는 필요 없습니다.

이미 기본 Compose로 CoNAI를 실행 중이라면 같은 프로젝트에서 PC만 추가합니다.

```bash
docker compose -f compose.yaml -f compose.agent-pc.yaml up -d --build --no-deps agent-pc
```

[설치 환경별 주소와 인증 정보](docs/GUIDE/DOCKER.md#실행)를 확인해 **확장 → 에이전트 PC → 연결 설정**에 입력합니다. **저장하고 연결**을 누른 뒤 원격 화면과 MCP 도구 수를 각각 확인합니다. 채팅 모델과 루틴은 [플러그인 가이드](docs/GUIDE/PLUGINS.md#에이전트-pc)를 참고하세요.

---

## 자주 쓰는 스크립트

```bash
npm run dev                         # shared/backend/frontend 동시 개발 실행
npm run build                       # 전체 빌드
npm run docs:build                  # VitePress 문서 빌드
npm run docs:dev                    # 문서 개발 서버
npm run build:portable              # 포터블 패키지 빌드
npm run deploy:docker:build         # Docker 이미지 빌드·실행
npm run build:all                   # 통합 + 번들 + 포터블 빌드
npm run db:migrate --prefix backend # DB 마이그레이션 (초기화 아님)
```

---

## 환경 변수와 런타임 경로

루트의 [`.env.example`](.env.example)을 기준으로 `.env`를 구성합니다.

주요 항목:

- `PORT` 기본 `1666`
- `LOCALE` 기본 `en`
- `BIND_ADDRESS` 기본 `0.0.0.0`
- `FRONTEND_URL`
- `RUNTIME_BASE_PATH` 기본 `./user`
- `RUNTIME_UPLOADS_DIR`, `RUNTIME_DATABASE_DIR`, `RUNTIME_LOGS_DIR`, `RUNTIME_MODELS_DIR`, `RUNTIME_TEMP_DIR`

앱 데이터는 기본적으로 `user/`에 모입니다. 에이전트 PC의 로그인 상태와 작업 파일은 해당 PC의 `/data` 볼륨에 따로 저장합니다. 경로를 옮기기 전에 [데이터 경로와 백업](docs/GUIDE/DATA_PATHS_AND_BACKUP.md)을 확인하세요.

---

## 프로젝트 구조

```text
CoNAI/
├─ backend/        # API 서버, DB, MCP, 생성/검색/파일 처리
├─ frontend/       # React UI
├─ shared/         # 공통 타입/상수/유틸
├─ docs/           # VitePress 사용자 문서와 릴리즈 노트
├─ plugins/        # 공식 플러그인, SDK, 설치 예제
├─ docker/agent-pc/ # 선택 설치하는 에이전트 PC 이미지
├─ scripts/        # 빌드/배포/검증 스크립트
├─ user/           # 런타임 데이터 루트(git 제외)
└─ build-output/   # 빌드 산출물(git 제외)
```

---

## 문서

- **개발 기준**: [AGENTS.md](AGENTS.md)
- **개발 구조와 AI 연결**: [DEVELOPMENT.md](DEVELOPMENT.md)
- **플러그인 제작과 공용 연결 확장**: [제작 가이드](docs/GUIDE/PLUGIN_DEVELOPMENT.md)
- **GitHub Pages**: https://cksdnfas.github.io/CoNAI/
- **가이드 홈**: [`docs/GUIDE/`](docs/GUIDE)
- **릴리즈 노트**: [`docs/RELEASE-MD/`](docs/RELEASE-MD)
- **Docker 가이드**: [`docs/GUIDE/DOCKER.md`](docs/GUIDE/DOCKER.md)
- **MCP 가이드**: [`docs/GUIDE/MCP_GUIDE.md`](docs/GUIDE/MCP_GUIDE.md)
- **워크플로우 편집**: [`docs/GUIDE/WORKFLOW_EDITOR.md`](docs/GUIDE/WORKFLOW_EDITOR.md)

[`docs-pages.yml`](.github/workflows/docs-pages.yml)은 `main`, `master`, `alphatest`에 문서나 해당 워크플로 변경을 푸시하면 GitHub Pages를 배포합니다. 다운로드 가능한 버전은 [GitHub Releases](https://github.com/cksdnfas/CoNAI/releases)에서 확인하세요.
