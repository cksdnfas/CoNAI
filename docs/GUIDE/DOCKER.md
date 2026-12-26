# Docker로 실행

CoNAI는 저장소 루트의 `Dockerfile`과 `compose.yaml`로 컨테이너 하나에 백엔드·프론트엔드·태거를 함께 띄울 수 있습니다. 기본 이미지는 **CPU 전용**이고, NVIDIA GPU는 별도 빌드로 선택합니다.

## 요구사항

| 항목 | 기준 |
| --- | --- |
| Docker | Docker Engine 또는 Docker Desktop, Compose v2 |
| 디스크 | 이미지 빌드용 수 GB + 미디어 저장 공간 |
| 네트워크 | 첫 실행 시 태거 모델을 Hugging Face에서 내려받음 |
| GPU (선택) | NVIDIA 드라이버, Linux는 NVIDIA Container Toolkit, Windows는 Docker Desktop WSL2 백엔드 |

## CPU로 실행 (기본)

```bash
docker compose up -d --build
```

- 접속 주소: `http://localhost:1666` (프론트엔드도 같은 포트에서 제공)
- 데이터: `conai-data` 볼륨 → 컨테이너의 `/app/data/user`
- 상태 확인: `docker compose ps`에서 `healthy`, 로그는 `docker compose logs -f conai`

태그 추출(기본 Haruka Base, WD v3)과 작가 추출(Kaloscope 3)은 CPU에서도 동작합니다. 한 장씩 올리는 용도로는 충분하지만, 기존 이미지 수천 장을 처음 등록하면 자동 태깅이 끝날 때까지 몇 시간이 걸릴 수 있습니다. 8스레드 CPU 기준으로 WD는 장당 약 0.3초, Haruka Base는 약 0.4~0.5초, Kaloscope 3은 약 0.6초입니다. PixAI v1.0은 GPU 전용이라 GPU 이미지에서만 고를 수 있습니다.

이미지 안의 Python 환경(`/opt/conai-ai`)은 **설정 › 자동 › AI 런타임**에서 앱이 직접 설치하는 환경과 같은 구성(uv가 받은 Python 3.12 + PyTorch)입니다.

## NVIDIA GPU로 실행 (선택)

GPU 이미지는 `runtime-gpu` 빌드 단계를 사용합니다. 일반 `docker build .`나 `compose.yaml`만으로는 CPU 이미지가 만들어집니다.

```bash
docker compose -f compose.yaml -f compose.gpu.yaml up -d --build
```

### GPU 세대에 맞는 CUDA 빌드 고르기

`runtime-gpu`는 빌드 인자 `TORCH_BACKEND`로 PyTorch CUDA 빌드를 고릅니다. compose에서는 환경 변수 `CONAI_TORCH_BACKEND`로 넘깁니다.

| 값 | 대상 GPU | 드라이버 |
| --- | --- | --- |
| `cu130` (기본) | RTX 20 시리즈 이상 (RTX 50 시리즈 포함) | 580 이상 |
| `cu126` | GTX 900/1000, V100, 또는 드라이버를 580 이상으로 올릴 수 없을 때 | 560 이상 |
| `cu132` | `cu130`과 같은 범위 (직접 고를 때만) | 580 이상 |

```bash
CONAI_TORCH_BACKEND=cu126 docker compose -f compose.yaml -f compose.gpu.yaml up -d --build
```

### GPU가 실제로 쓰이는지 확인

```bash
docker compose exec conai nvidia-smi
docker compose exec conai /opt/conai-ai/bin/python -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.cuda.get_arch_list())"
```

| 확인 항목 | 정상 | CPU로 떨어진 상태 |
| --- | --- | --- |
| `nvidia-smi` | GPU 이름 표시 | 명령 실패 → 컨테이너에 GPU가 전달되지 않음 |
| `torch` | `True`, 버전에 `+cu` 포함, 목록에 GPU의 `sm_` 번호 포함 | `+cpu` 또는 `False` → CPU 이미지이거나 CUDA 빌드가 GPU와 맞지 않음 |

설정 → 태거·Kaloscope의 장치가 `auto`이면 GPU를 먼저 쓰고, GPU를 쓸 수 없을 때 CPU로 넘어갑니다. 로그의 `[AiVisionWorker] ready (… cuda true …)` 줄로도 확인할 수 있습니다. 임베딩(채팅 의미 검색·이미지 검색)은 GPU 이미지에서도 CPU로 돕니다.

## 처음 관리자 계정 만들기

관리자 계정이 없을 때 초기 설정은 **컨테이너 내부(루프백)** 요청만 받습니다. Docker 네트워크를 거친 브라우저 요청은 외부 요청으로 취급되므로, 처음 한 번은 컨테이너 안에서 계정을 만듭니다.

```bash
docker compose exec conai sh
# 컨테이너 안에서
curl -s -X POST http://127.0.0.1:1666/api/auth/setup \
  -H "Content-Type: application/json" \
  -d '{"username":"admin","password":"충분히-긴-비밀번호"}'
exit
```

원격에서 만들어야 하면 `CONAI_SETUP_TOKEN` 환경 변수를 설정하고, 같은 요청에 `x-conai-setup-token` 헤더를 붙입니다. 계정을 만든 뒤에는 토큰을 지우세요.

## Codex 로그인

이미지에 Codex CLI가 들어 있습니다. 관리자 계정으로 **설정 → AI 연결 → CLI 인증과 업데이트** 또는 생성 → Codex 탭에서 인증 창을 열어 **계정 로그인**(일회용 코드) 또는 **API 키**(OpenAI API 키)로 인증합니다.

앱 대신 터미널에서 해도 됩니다.

```bash
docker compose exec conai codex login --device-auth
# 또는 API 키 인증
printenv OPENAI_API_KEY | docker compose exec -i conai codex login --with-api-key
```

로그인 정보는 볼륨의 `/app/data/user/codex`(`CODEX_HOME`)에 저장되므로 이미지를 다시 빌드해도 유지됩니다. 이 폴더에는 계정 토큰이 들어 있으니 볼륨 백업을 다룰 때 주의하세요.

CLI 업데이트는 Codex 탭 상태 옆의 업데이트 버튼(관리자, 새 버전이 있을 때)으로 합니다. 업데이트본은 볼륨의 `/app/data/user/codex-cli`에 설치되어 컨테이너를 다시 만들어도 남습니다.

::: warning Codex sandbox
Docker 기본 설정은 Codex의 Linux sandbox(bwrap)가 쓰는 user namespace를 막습니다. 그래서 이미지는 `CODEX_SANDBOX_MODE=danger-full-access`로 Codex를 sandbox 없이 실행하고, 컨테이너 자체를 격리 경계로 씁니다. 이 상태에서 Codex는 컨테이너 안 파일(`/app/data/user` 포함)에 접근할 수 있으므로, Codex 생성 권한은 신뢰하는 계정에만 주세요.
:::

## Claude Code 로그인과 업데이트

이미지에 Claude Code CLI도 포함됩니다. 관리자 계정으로 **설정 → AI 연결 → AI 연결·모델 슬롯 → CLI 인증과 업데이트**에서 설치 버전·인증 상태를 확인하고 로그인합니다. 인증 페이지가 코드를 표시하면 로그인 창에 붙여넣습니다. 터미널에서도 로그인할 수 있습니다.

```bash
docker compose exec conai claude auth login --claudeai
```

로그인 정보는 `CLAUDE_CONFIG_DIR=/app/data/user/claude`에 보관합니다. 앱에서 설치·업데이트한 CLI는 `/app/data/user/claude-cli`에 저장하므로 기존 데이터 볼륨 하나로 유지됩니다. 이미지 설치본과 업데이트본 중 최신 버전을 실행합니다. 진행 중인 Claude 작업이나 로그인이 있으면 업데이트를 거절합니다. CLI 자체 업데이트는 비활성화하고 앱의 업데이트 기능으로 관리합니다.

pi 실행 방식이 쓰는 pi 런타임은 이미지의 앱 의존성에 포함됩니다. 같은 화면의 **pi** 줄에서 업데이트하면 `/app/data/user/pi-runtime`에 설치되어 데이터 볼륨과 함께 유지되고, 이미지 포함본보다 새로운 버전을 사용합니다.

자동화용 OAuth 토큰은 `claude setup-token`으로 발급해 `CLAUDE_CODE_OAUTH_TOKEN` 환경 변수에 넣을 수도 있습니다. API 키 인증은 **설정 → AI 연결 → CLI 인증과 업데이트**의 Claude Code 인증 창(**API 키** 탭)에 저장하거나 `ANTHROPIC_API_KEY` 환경 변수를 사용합니다. 앱에 저장한 키는 DB에 암호화 보관됩니다. 키·토큰을 이미지나 저장소에 포함하지 않습니다. OAuth 토큰의 만료·교체는 관리자가 처리합니다. 제3자 제품에서 claude.ai 로그인·구독 한도를 제공하는 사용에는 Anthropic 사전 승인이 필요하다는 [공식 연동 안내](https://code.claude.com/docs/en/agent-sdk/overview#get-started)를 확인하세요.

Claude 채팅은 별도의 전용 홈에서 기본 파일·셸 도구를 끄고 허용된 CoNAI 도구만 제공합니다. Codex 이미지 생성의 `CODEX_SANDBOX_MODE`는 Claude 채팅에 적용하지 않습니다.

## 감시 폴더 연결

컨테이너는 호스트 폴더를 직접 볼 수 없습니다. 감시할 폴더를 `compose.yaml`의 `volumes`에 추가하고, CoNAI의 감시 폴더에는 **컨테이너 안 경로**를 등록합니다.

```yaml
services:
  conai:
    volumes:
      - conai-data:/app/data/user
      - D:/AI/outputs:/mnt/outputs   # 호스트 경로:컨테이너 경로
```

**설정 → 라이브러리 → 폴더 → 감시 폴더**(`/settings?section=library&group=folders`)에서 `/mnt/outputs`를 등록합니다.

## 환경 변수

CoNAI 본체의 환경 변수는 `compose.yaml`의 `environment` 또는 배포 도구에서 지정합니다. 에이전트 PC는 `compose.agent-pc.yaml`에 선언한 변수만 셸이나 프로젝트 `.env`에서 읽습니다.

| 변수 | 이미지 기본값 | 설명 |
| --- | --- | --- |
| `PORT` | `1666` | 컨테이너 안 포트 |
| `RUNTIME_BASE_PATH` | `/app/data/user` | 데이터 루트. 볼륨 경로와 맞춰야 함 |
| `TRUST_PROXY` | `1` | 앞단 리버스 프록시 신뢰 단계. 프록시 없이 포트를 바로 공개하면 `false`로 설정 |
| `PUBLIC_BASE_URL` | 없음 | 외부 공개 주소. 허용 origin과 외부 접속 판단에 사용 |
| `CONAI_SETUP_TOKEN` | 없음 | 원격 초기 관리자 생성용 일회성 토큰 |
| `HF_TOKEN` | 없음 | Hugging Face 모델 다운로드 속도 제한 완화(선택) |
| `CODEX_HOME` | `/app/data/user/codex` | Codex CLI 로그인 정보·설정 위치 |
| `CLAUDE_CONFIG_DIR` | `/app/data/user/claude` | Claude Code 로그인 정보·설정 위치 |
| `CLAUDE_NPM_PREFIX` | `/app/data/user/claude-cli` | 앱에서 설치·업데이트한 Claude Code 위치 |
| `CODEX_NPM_PREFIX` | `/app/data/user/codex-cli` | 앱에서 업데이트한 Codex CLI 설치 위치 |
| `CODEX_SANDBOX_MODE` | `danger-full-access` | `codex exec --sandbox` 값. 컨테이너 밖 기본값은 `workspace-write` |

::: warning 프록시 없이 공개할 때
`TRUST_PROXY=1`인 상태에서 리버스 프록시 없이 포트를 바로 열면, 클라이언트가 `X-Forwarded-For` 헤더로 IP를 속일 수 있습니다. 또 Docker Desktop의 브리지 네트워크에서는 모든 접속이 같은 게이트웨이 IP(예: `172.x.0.1`)로 보여서, IP 기준 속도 제한이 방문자 전체에 함께 걸립니다. 방문자별 IP가 필요하면 클라이언트 IP를 넘겨주는 프록시(cloudflared, Caddy, Traefik 등)를 앞에 두고 `TRUST_PROXY=1`을 유지하세요.
:::

## Coolify로 배포

| 항목 | CPU | GPU |
| --- | --- | --- |
| Build Pack | `Dockerfile` | `Dockerfile` |
| Dockerfile Location | `/Dockerfile` | `/Dockerfile` |
| Docker Build Stage Target | 비워 둠 (`runtime` = CPU) | `runtime-gpu` |
| Build Variable | 없음 | 필요할 때만 `TORCH_BACKEND=cu126` (기본 `cu130`) |
| Custom Docker Options | 없음 | `--gpus all` |
| Ports Exposes | `1666` | `1666` |
| Persistent Storage | `/app/data/user` | `/app/data/user` |

Docker 컨테이너를 실행하는 플러그인을 쓸 때만 Persistent Storage에 호스트 경로 `/var/run/docker.sock` → 컨테이너 경로 `/var/run/docker.sock`을 추가하고 다시 배포(재시작)합니다. 이 소켓은 앱과 서버 모듈이 있는 모든 플러그인에 호스트 Docker 관리자 권한을 줍니다. 필요 없으면 연결하지 말고, 연결했다면 코드를 확인한 서버 플러그인만 활성화하세요. 자세한 내용은 [플러그인 관리](./PLUGINS.md#권한과-범위)를 참고하세요.

빌드 단계 대상을 비워 두면 GPU가 있는 서버에서도 CPU 이미지가 만들어집니다. 배포 후에는 위의 [GPU 확인 명령](#gpu가-실제로-쓰이는지-확인)으로 확인하세요.

## 격리 에이전트 PC (EGO 브라우저 · 선택)

[에이전트 PC](./PLUGINS.md#에이전트-pc)는 앱에 포함된 공식 플러그인입니다. 관리자가 플러그인을 켠 뒤, 별도로 실행한 PC의 원격 화면(KasmVNC)과 도구(Streamable HTTP MCP)를 연결합니다. PC에는 EGO 브라우저(Chromium)와 작업 폴더 `/data/workspace`가 있습니다. CoNAI에 Docker 소켓을 연결하거나 두 포트를 인터넷에 공개할 필요가 없습니다.

### 실행

CoNAI 저장소 최상위 폴더에서 **환경에 맞는 명령 하나만** 실행합니다. 기존 프로젝트는 이름(`-p`)과 사용 중인 Compose 파일을 유지합니다. 실행 중인 PC를 업데이트하면 세션이 끊길 수 있으니 작업을 먼저 저장하세요.

```bash
# 이미 Compose로 실행 중인 CoNAI에 PC만 추가하거나 업데이트
docker compose -f compose.yaml -f compose.agent-pc.yaml up -d --build --no-deps agent-pc

# 새로 설치할 때 CoNAI와 PC를 함께 실행
docker compose -f compose.yaml -f compose.agent-pc.yaml up -d --build

# CoNAI는 Windows나 호스트에서 직접 실행하고 PC만 Docker로 실행
docker compose -f compose.agent-pc.yaml up -d --build agent-pc

# 기존 QA 인스턴스에 PC만 추가
docker compose -f compose.qa.yaml -f compose.agent-pc.yaml up -d --build --no-deps agent-pc
```

**주소는 CoNAI 서버가 접속하는 위치를 기준으로 고릅니다.** 아래는 기본 포트를 쓸 때의 값입니다.

| CoNAI 서버 위치 | MCP 주소 | KasmVNC 주소 |
| --- | --- | --- |
| PC와 같은 Compose 네트워크 또는 같은 Coolify 네트워크 | `http://agent-pc:8080/mcp` | `http://agent-pc:6080` |
| PC 컨테이너를 띄운 호스트에서 직접 실행 | `http://127.0.0.1:18080/mcp` | `http://127.0.0.1:6080` |

- 컨테이너 안에서 `127.0.0.1`은 그 컨테이너 자신입니다. 다른 프로젝트라면 두 서비스를 같은 네트워크에 두고 PC에 `agent-pc` 별칭을 지정하세요. 임시 연결 예시는 `docker network connect --alias agent-pc coolify conai-agent-pc-1`입니다. 실제 이름으로 바꾸고 컨테이너를 다시 만들 때 재연결합니다.
- 같은 호스트에 운영용과 QA용 PC를 함께 띄우려면 프로젝트와 볼륨을 분리하고, 한쪽의 실행 환경에 `AGENT_PC_MCP_PORT=28080`, `AGENT_PC_VNC_PORT=26080`처럼 빈 호스트 포트를 지정하세요. Compose 내부 포트 `8080`과 `6080`은 그대로입니다.
- 같은 Compose 옵션으로 `ps agent-pc`를 실행해 `healthy`를 확인한 뒤 [인증 정보](#인증과-보안)를 확인합니다. 이 상태는 MCP 서비스의 응답만 확인합니다. 화면 로그인과 토큰 인증은 플러그인에서 따로 확인하세요.

### 데스크톱과 프로그램 추가

- **화면 보기(KasmVNC)**: `http://127.0.0.1:6080/`에서 바탕화면 우클릭이나 아래 작업 표시줄로 EGO 브라우저, 파일 탐색기, 터미널(`Ctrl+Alt+T`), 편집기를 엽니다. 브라우저는 첫 브라우저 작업 때 시작합니다. 시작할 때부터 Spaces 패널을 열려면 `AGENT_PC_AUTO_OPEN_BROWSER=1`을 지정합니다.
- **데이터 볼륨**: `conai-agent-pc-data` → `/data` (브라우저 프로필·로그인 쿠키·Task Space·`/data/workspace` 파일 보관, 호스트 폴더는 마운트하지 않음).
- **리소스 기본값**: CPU `4`코어(`AGENT_PC_CPUS`), 메모리 `4g`(`AGENT_PC_MEM_LIMIT`), 공유 메모리 `/dev/shm` `1gb`(`AGENT_PC_SHM_SIZE`). 공유 메모리가 256MB 이상이면 Chromium이 `/dev/shm`을 직접 사용해 렌더링 지연을 줄입니다.
- **동시 작업**: 브라우저 작업은 채팅이 달라도 동시에 4개까지 실행합니다. `pc_exec`에서 `&`로 띄운 서버나 프로그램은 호출이 끝난 뒤에도 계속 실행됩니다.
- **프로그램 추가**: `pip install`과 `npm install -g`로 설치한 것은 `/data`에 남습니다. `apt` 프로그램은 에이전트가 설치할 수 없으므로 `AGENT_PC_EXTRA_PACKAGES="firefox-esr ffmpeg"`처럼 지정하고 다시 빌드합니다(Coolify는 같은 이름의 Build Variable). 명령줄 프로그램은 `pc_exec`로, 창이 있는 프로그램과 다른 브라우저는 `pc_desktop`(실행·클릭·입력·키·스크롤 후 화면 반환)으로 바로 씁니다. 별도 MCP 확장은 필요 없습니다. `browser_*` 도구는 내장 Chromium만 조작합니다.
- **세션 격리 옵션**: 기본값은 EGO와 동일하게 로그인 상태를 공유하면서 요청별 Task Space(탭 묶음)만 분리합니다. 요청별 쿠키·스토리지 격리가 필요하면 `EGO_LINUX_TASK_SPACE_STORAGE=isolated`(또는 `isolated-sync`)를 설정하세요. 서로 다른 로그인 계정을 영구 분리하려면 프로필별로 컨테이너를 따로 띄워 외부 MCP에 개별 등록합니다.

### 간단한 프로그램 실행

터미널에서 `cd /data/workspace` 후 Python, Node.js, Git을 사용합니다. 예를 들어 사이트 파일이 있는 폴더에서 `python3 -m http.server 8000 --bind 127.0.0.1`을 실행하면 PC 안의 브라우저에서 `http://127.0.0.1:8000`으로 확인할 수 있습니다. 종료는 `Ctrl+C`입니다.

부팅할 때마다 실행할 명령은 관리자가 UTF-8, LF 형식의 `autostart.sh`에 작성하고 `docker compose -f compose.agent-pc.yaml cp autostart.sh agent-pc:/data/autostart.sh`로 넣습니다. 다음 시작부터 작업 폴더에서 일반 사용자로 실행됩니다. 여러 서비스를 실행할 때는 각 명령 뒤에 `&`를 붙입니다. 로그는 `/tmp/autostart.log`에서 확인합니다. 중단된 프로그램은 자동 재시작하지 않습니다.

### 에이전트 PC 전용 VPN

기본은 VPN 없이 직접 연결합니다. VPN을 쓸 때만 아래 추가 Compose 파일을 함께 적용합니다. 같은 컨테이너에 네트워크 관리 권한과 `/dev/net/tun`이 필요합니다. 호스트와 CoNAI의 경로는 그대로 유지됩니다. 관리자만 신뢰할 수 있는 설정을 설치하세요. 특히 OpenVPN 설정은 관리자 권한으로 해석됩니다.

1. [ExpressVPN 수동 설정](https://www.expressvpn.com/support/vpn-setup/manual-config-for-linux-with-openvpn/)에서 지역별 `.ovpn`을 받아 예를 들어 `seoul.ovpn`으로 저장합니다. 수동 설정 전용 사용자 이름과 암호를 한 줄씩 `openvpn.auth`에 넣습니다. 계정 로그인 암호와 다릅니다. 두 파일 모두 저장소와 작업 폴더 밖에서 보관합니다.
2. 실행 중인 PC에 아래처럼 복사합니다. WireGuard는 두 파일 대신 `Address`, `Endpoint`, `AllowedIPs = 0.0.0.0/0`가 있는 `.conf` 한 개를 복사합니다. 호스트 커널이 WireGuard를 지원해야 합니다.

```sh
docker compose -f compose.agent-pc.yaml cp /secure/seoul.ovpn agent-pc:/data/secrets/seoul.ovpn
docker compose -f compose.agent-pc.yaml cp /secure/openvpn.auth agent-pc:/data/secrets/openvpn.auth
docker compose -f compose.agent-pc.yaml exec agent-pc chmod 600 /data/secrets/seoul.ovpn /data/secrets/openvpn.auth
```

3. `.env`에 `AGENT_PC_VPN_PROFILE=seoul.ovpn` 또는 `AGENT_PC_VPN_PROFILE=work.conf`를 지정합니다. 파일 이름에는 영문, 숫자, 점, 밑줄, 하이픈을 사용합니다. 아래 명령은 단독 설치 기준이며, 기존에 함께 사용한 Compose 파일과 프로젝트 이름은 유지하세요.

```sh
docker compose -f compose.agent-pc.yaml -f compose.agent-pc.vpn.yaml up -d --build --no-deps agent-pc
```

4. 터미널에서 `ip route get 1.1.1.1`로 `tun0` 또는 `wg0` 경로를 확인한 뒤 실제 접속과 출구 IP를 확인합니다. 관리자용 OpenVPN 로그는 `/run/agent-pc-openvpn.log`에 있습니다. PC 연결 상태는 VPN 연결 성공을 의미하지 않습니다.

VPN 모드에서는 프로필 누락·연결 끊김 시 앱의 인터넷 직결과 Docker DNS 접근을 차단합니다. PC 내부 통신과 원격 화면·제어 요청에 대한 응답은 유지됩니다. VPN 서버 주소를 찾을 때만 초기 DNS가 필요합니다. 앱은 터널 안에서 `AGENT_PC_VPN_DNS`에 지정한 IPv4 주소, 프로필이나 서버가 제공한 DNS, `1.1.1.1` 순으로 첫 설정값을 사용합니다. IPv6 직결도 차단합니다. 지역 변경은 프로필 이름을 바꾸고 위 명령을 다시 실행합니다. VPN을 끄려면 프로필 변수를 지우고 VPN용 추가 파일을 빼고 재생성합니다.

### 인증과 보안

- 화면의 기본 사용자 이름은 `admin`입니다. `AGENT_PC_VNC_USER`로 바꿀 수 있습니다.
- `AGENT_PC_MCP_TOKEN` 또는 `AGENT_PC_VNC_PASSWORD`를 비워 두면 첫 실행 때 해당 값을 PC의 `/data/secrets`에 만듭니다. 같은 볼륨으로 다시 실행하면 생성한 값을 재사용합니다.
- 아래는 기본 Compose에 PC를 추가한 경우입니다. **처음 실행한 프로젝트 이름과 Compose 파일 조합**으로 조회합니다. 환경 변수로 직접 지정한 항목은 파일이 없거나 이전 값이 남아 있을 수 있으므로 지정한 값을 사용하세요.

```bash
docker compose -f compose.yaml -f compose.agent-pc.yaml exec agent-pc cat /data/secrets/mcp-token
docker compose -f compose.yaml -f compose.agent-pc.yaml exec agent-pc cat /data/secrets/vnc-password
```

토큰과 비밀번호는 전용 입력란에만 넣으세요. 채팅, 스크린샷, 공개 로그와 Git에 남기지 마세요. 인증을 끄는 `AGENT_PC_ALLOW_NO_AUTH=true`는 다른 서비스도 접근하지 못하는 격리된 로컬 테스트에서만 사용합니다.

### CoNAI 연결 (권장: 공식 `에이전트 PC` 플러그인)

1. 관리자가 **확장 → 플러그인 → 공식**에서 **에이전트 PC**를 켜고 **확장 → 에이전트 PC**를 엽니다.
2. **연결 정보 입력**을 눌러 위 표의 주소, MCP 토큰, 화면 사용자 이름과 비밀번호를 입력합니다. **도움말**에서 환경을 고르고 **이 설정으로 PC 연결**을 누르면 해당 환경의 기본 주소를 채운 새 PC 입력 화면이 열립니다.
3. **외부 MCP 서버 등록·갱신**을 켜고 **저장하고 연결**을 누릅니다. **연결 상태**에서 화면 응답과 사용 가능한 도구 수를 확인하고 **원격 화면**에서 바탕화면을 엽니다. [채팅 프로필·파일 전송·루틴](./PLUGINS.md#처음-연결하기)도 같은 화면에서 설정합니다.
4. 업데이트할 때는 기존 PC의 **연결 설정 → 저장하고 연결**로 새 도구를 반영합니다. 같은 주소라면 저장한 인증 정보를 다시 입력할 필요가 없습니다. 주소가 달라졌다면 해당 토큰이나 비밀번호를 다시 입력하세요.

외부 도구만 수동으로 등록할 때는 **설정 → AI 연결 → AI 연결·모델 슬롯 → 외부 MCP**에서 HTTP 방식과 위 표의 MCP 주소를 선택합니다. `Authorization` 헤더는 `Bearer <MCP 토큰>`, 도구 범위는 `configure`, 호출 제한 시간은 `180`초입니다. 수동 등록만으로 PC 화면과 전용 프로필이 생기지는 않습니다. CoNAI 자체의 외부 공개용 HTTP MCP는 켤 필요가 없습니다.

### Coolify로 단독 배포할 때 (선택)

| 항목 | 값 |
| --- | --- |
| Build Pack | `Dockerfile` |
| Base Directory | `/docker/agent-pc` |
| Dockerfile Location | `/Dockerfile` |
| Ports Exposes | 없음 권장 (CoNAI 내장 화면 프록시 사용 시 `6080`·`8080` 모두 내부 네트워크 전용; 외부 브라우저 직결이 필요할 때만 `6080` 공개 후 관리자 접근 제한) |
| Connect To Predefined Network | ON (`coolify` 네트워크에서 CoNAI와 직접 통신) |
| Persistent Storage | `/data` |
| Environment Variables | `AGENT_PC_MCP_TOKEN`, `AGENT_PC_VNC_USER`, `AGENT_PC_VNC_PASSWORD` |
| Custom Docker Options | `--shm-size=1g --network-alias agent-pc` |

## 업데이트와 백업

### 별도 테스트 인스턴스

파일함·작업 공간·확장과 채팅 엔진 검증에는 운영 Compose와 분리된 설정을 사용합니다.

```bash
docker compose -f compose.qa.yaml up -d --build
docker compose -f compose.qa.yaml ps
```

- 주소는 `http://localhost:17666`이며 호스트의 루프백에만 공개합니다. 운영 서버의 포트와 데이터는 사용하지 않습니다.
- `conai-qa-data` 볼륨에 테스트 DB·파일·프로젝트·확장과 Codex/Claude 인증을 보존합니다. Codex는 `/app/data/user/codex`, Claude는 `/app/data/user/claude`입니다.
- 처음 관리자 계정은 위의 초기 설정 절차에서 `docker compose -f compose.qa.yaml exec conai`를 사용해 만듭니다. 로그인 후 **설정 → AI 연결**에서 Codex와 Claude Code 인증을 진행합니다. 로그인 진행 중에는 컨테이너를 교체하지 않습니다.
- 코드 수정 후 같은 `up -d --build` 명령으로 업데이트합니다. 볼륨을 유지하면 인증과 테스트 자료도 남습니다. `down -v` 또는 볼륨 삭제는 사용하지 않습니다. 인증 취소·토큰 갱신 실패 시에는 다시 로그인해야 합니다.
- 컨테이너에서 Windows 호스트의 API에 연결할 때는 `host.docker.internal`을 사용합니다. 다른 PC의 API는 해당 PC의 주소를 사용합니다. Pi와 직접 API 방식은 테스트 앱의 LLM 연결·모델을 별도로 지정합니다.
- 공식 플러그인은 앱에 포함됩니다. 별도 예제인 문서 편집 확장은 호스트에서 `node scripts/build-plugin.mjs text-editor`로 ZIP을 만든 뒤 설치합니다.

테스트 컨테이너는 고정 호스트 이름 `conai-qa`를 사용합니다. 이는 컨테이너 교체 시 이름 변경으로 인한 중단 작업 판정 문제를 줄이기 위한 설정이며, 다른 호스트의 실행 종료를 자동으로 증명하거나 임의 잠금을 해제하는 기능은 아닙니다. 실제 모델 호출, 브라우저의 저장 승인·충돌 처리, 컨테이너 재생성 후 자료·인증 유지 여부는 각각 확인해야 합니다.

로컬 접속 정보와 테스트 보조 자료를 둔 `local-docs/`는 Git과 Docker 빌드 문맥에서 제외합니다. 실제 인증 파일은 프로젝트 문서나 이미지에 복사하지 않습니다.

### 운영 인스턴스 업데이트

```bash
git pull
docker compose up -d --build        # GPU는 -f compose.yaml -f compose.gpu.yaml 추가
```

기존 볼륨을 유지하세요. [데이터 백업](./DATA_PATHS_AND_BACKUP.md)에는 CoNAI의 `/app/data/user` 전체와 사용 중인 PC별 `/data` 볼륨을 포함합니다. CoNAI 이미지만 업데이트하면 PC 컨테이너는 그대로입니다. PC도 [설치 때 쓴 명령](#실행)으로 다시 빌드합니다.

다음 문서: [초기 설정](./INITIAL_SETUP.md)
