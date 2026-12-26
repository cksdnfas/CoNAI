# MCP 가이드

CoNAI는 MCP(Model Context Protocol) 서버를 제공합니다. Claude Code, Hermes Agent, Cursor류 MCP 클라이언트에서 CoNAI의 프롬프트, 이미지, 생성 이력, ComfyUI/NAI 생성 기능을 도구처럼 호출할 수 있습니다.

그래프 워크플로 MCP 도구는 조회·실행·실행 취소만 하며 저장 API의 리비전 검사를 우회하는 변경 도구는 없습니다. 예약 목록은 설정·상태 리비전과 현재 워크플로 버전을 제공하고, HTTP 예약 일시정지·재개도 선택적 예상 리비전·워크플로 버전을 검사합니다. 실행 시각 등 일상 처리 기록은 예약 리비전을 바꾸지 않습니다. HTTP/플러그인 저장과 ComfyUI `If-Match` 계약은 [플러그인 제작 가이드](./PLUGIN_DEVELOPMENT.md#현재-공용-연결-목록)를 참고하세요. 토큰을 생략한 기존 호출은 조건 없는 쓰기입니다.

## 핵심 요약

### 채팅 프로필의 도구 권한

채팅 도구는 **대화하는 계정의 권한**과 **프로필 도구 설정**(범위·도구 목록·생성 프리셋)이 모두 허락할 때만 보이고 실행됩니다. 예외로 페이지 어시스턴트를 켠 프로필은 연결한 화면에서 도구 설정과 상관없이 일합니다(아래). 계정·대화 소유권과 공개 페이지 제한도 그대로 검사합니다. 목록과 실행, 지연 생성 및 큐 실행에서 현재 권한을 확인합니다. 이미지 검색·확인은 읽기 권한, 생성은 로그인만 필요합니다.

### 연결 페이지와 채팅 도구 탐색

페이지 어시스턴트를 켜면 연결한 페이지의 조작 도구는 직접 목록에, 그 페이지의 도메인 도구는 카탈로그(`open_tools`/`run_tool`)에 올라오고, 둘 다 프로필의 도구 목록·범위와 상관없이 실행됩니다. 직접 목록의 페이지 도구는 `get_current_page`·`page_fill`·`page_act`·`read_page_data`·`propose_page_action`과 워크플로 편집기의 `get_workflow_editor`·`list_workflow_modules`·`workflow_edit`뿐입니다. 계정 권한은 그대로 검사하고, 직접 지우는 삭제 도구는 프로필의 삭제 범위도 필요합니다. 페이지 어시스턴트를 끄면 페이지 도구는 나오지 않고 도메인 도구는 프로필 설정을 따릅니다. `/characters`의 캐릭터 라이브러리만 캐릭터 도구를 추가하고 일반 `page` 종류 전체에는 추가하지 않습니다. 공개 페이지는 다른 영역의 도구를 얻지 못하며 생성 프리셋 제한도 유지됩니다.

`open_tools`는 카탈로그 도구와 직접 제공된 도구의 스키마를 모두 조회합니다. `detail`을 생략하고 `tools` 없이 분류나 검색어로 열면 한 페이지 안에 모두 들어갈 때는 전체 스키마를, 넘치면 전체 요약 목록과 이름으로 열기 안내를 돌려줍니다. 도구 이름(`tools`)을 주면 분류를 함께 줘도 그 도구만 엽니다. 직접 도구를 `run_tool`로 호출하면 직접 호출 방법을 안내합니다. 열어 보지 않은 도구를 `run_tool`로 호출해 실패하면 그 도구의 설명과 입력 스키마가 결과에 함께 옵니다. 작은 도구 목록에서는 설정 조회·제안도 직접 제공하므로 사라지지 않습니다. 페이지 이동 시 API 브리지는 시작 화면을 유지한 채 도구를 다시 연결하고 Claude는 현재 도구 호출의 요청 ID로 연결된 응답 스트림에 목록 변경 알림을 보냅니다. pi의 직접 도구 목록은 실행 시작 때 고정되며 턴 중 워크플로 편집기로 옮겨 새로 얻은 편집기 도구는 실시간 카탈로그(`open_tools`/`run_tool`)로 호출합니다. 페이지를 연결했거나 페이지 어시스턴트를 켠 채팅은 도구가 적어도 카탈로그를 유지하므로 화면을 옮겨도 직접 목록이 바뀌지 않습니다. 프로필이 허용하지 않아 페이지가 빌려주는 도구는 `open_tools`로 열고 실행할 수 있지만 카탈로그 목차 문구에는 나오지 않습니다. Codex 세션 키에는 노드 편집기 여부·공개 여부만 포함되고, 화면 도구만 바뀌면 같은 세션에서 MCP 목록을 다시 읽어 같은 답변에서 새로 얻은 도구를 조회·실행합니다. 시작 화면이나 현재 화면 중 하나라도 공개이면 공개 제한은 계속 적용됩니다.

현재 화면의 입력을 쓰는 실행은 등록된 검토 카드 작업을 사용합니다. 카드 액션 `workflow.run`은 사용자가 카드를 확인해 적용해야 그래프를 큐에 넣고, MCP 도구 `execute_graph_workflow`([그래프 워크플로](#그래프-노드-워크플로))는 카드 없이 바로 실행합니다. 프리셋 없는 작업형 채팅 프로필은 이 도구를 직접 호출할 수 있으며 비동기로 큐에 넣고 `graph_execution_id`만 돌려줍니다(결과는 끝나면 답변에 자동 첨부되므로 폴링·대기 금지). 생성 프리셋을 연결한 프로필과 게시판 호출 턴에서는 제공·실행하지 않습니다. `workflow.run`과 별개로, `submit_generation_job`이 제공되는 프로필은 `service_type="codex"`로 비동기 이미지 생성도 요청할 수 있습니다. 검토 카드의 대상과 입력값을 확인하고 적용하며, 만료된 미시작 카드는 새로 제안해야 합니다. 서버가 만료 전에 적용 시작을 확인했다면 완료 확인은 만료 뒤에도 허용합니다.

### 채팅 전용 `call_agent`

1:1·그룹 채팅에서 목록에 제공하고 실행 시 활성 답변을 확인합니다. 호출 프로필에 비어 있지 않은 도구 grant가 있어야 하며 allowlist가 있으면 `call_agent`도 허용해야 합니다. 현재 방의 소유자가 사용할 수 있는 다른 `agentEnabled` 프로필이 있어야 하며 에이전트 작업방·게시판 호출·공개 페이지에서는 제공/실행하지 않습니다. 도구 설명에는 최대 20개 대상의 ID·이름·`agentDescription`만 나열합니다.

- 입력: `agent_profile_id`(양의 정수), `instruction`(1~20,000자), 선택 `media_composite_hashes`(첨부 미디어 해시 배열), `file_ids`(현재 호출방의 개인 첨부 ID, 기존 메시지 첨부 한도 적용), `on_done`(`notify` 기본값 / `react`). `file_ids`는 같은 계정의 에이전트 입력에 실제 첨부하며 다른 내 파일·다른 계정의 파일을 ID만으로 열 수 없습니다. 개인 첨부 문맥이 있는 호출은 공용 백업/진단 저장과 실패 발췌 로그에서 제외됩니다.
- 출력: `{callId, status:"running"}`. 호출 모델은 대기하지 않습니다. 새 자동화 방에서 대상 프로필 자신의 도구 권한(방 소유자 권한으로 제한)으로 실행합니다.
- 결과: 호출방에 에이전트 이름과 답변·생성물 참조·파일 변경을 게시합니다. `notify`는 게시만, `react`는 생성 작업 종료 뒤 `agent_result` 완료 알림으로 원래 방을 깨웁니다. 에이전트 작업방의 지시는 `agent`로 구분합니다. 에이전트 내부 재호출·검토 카드 생성만 금지하며 원래 방의 검토 카드는 유지합니다.
- 방은 종료 1시간 뒤 삭제합니다. 실패 시 먼저 인스턴스 공용 파일함 `에이전트 작업 기록/<날짜>/<이름> (#호출번호).json`에 지시 최대 500자·답변 최대 1,000자 발췌, 상태·오류·이름·ID·시각·제한된 도구 메타데이터를 보존합니다(전체 원문 제외). 호출방 삭제는 진행 중 호출을 취소하며, 서버 재시작은 실패로 알립니다. 호출 수·비용 상한은 없습니다.
- 프로필 설정 제안은 `agentEnabled`/`agentDescription`(최대 300자), 또는 `agent_enabled`/`agent_description` 별칭을 지원합니다.
- `/admin/tools`에도 `call_agent`가 표시되므로 프로필의 제한된 도구 목록에서 선택할 수 있습니다(편집기에서는 읽기 그룹). `react`의 생성 대기는 완료 후 최대 30분이며 이후에는 미완료 작업을 명시하고 반응을 요청합니다. 결과 게시 실패는 원래 만료 시각 이후 1시간까지만 재시도하고 실패 로그/청소로 전환합니다.

- 기본 HTTP 엔드포인트: `http://localhost:1666/mcp`
- 전송 방식: Streamable HTTP(권장), stdio(로컬 전용)
- HTTP 서버는 stateless 방식이라 `POST /mcp`만 사용합니다.
- HTTP MCP는 기본 비활성이고 API 키 인증이 필수입니다.
- 기본 백엔드 포트는 `1666`, 프론트엔드 포트는 `1677`입니다. 헷갈리면 바로 터집니다.

## 사전 조건


CoNAI 백엔드가 실행 중이어야 합니다.

```bash
npm run dev
```

외부 클라이언트에서 CoNAI를 호출하려면 **설정 → 시스템 → MCP**에서 HTTP 방식을 활성화합니다. 같은 화면에서 MCP URL과 API 키를 확인·복사·교체할 수 있으며 재시작은 필요 없습니다.

[에이전트 PC](./PLUGINS.md#처음-연결하기)는 반대 방향으로 CoNAI가 PC의 MCP 서버에 연결합니다. **확장 → 에이전트 PC → 연결 설정**에서 PC가 만든 토큰을 입력하세요. 위의 HTTP MCP를 켜거나 CoNAI의 API 키를 발급할 필요가 없습니다.

API 키마다 **권한 그룹**을 하나 고릅니다. 키는 계정처럼 그 그룹의 기본 권한(읽기·수정·삭제)만큼만 도구를 보고 실행하며, 키에 권한을 따로 주는 방법은 없습니다. 그룹의 권한을 바꾸면 키에도 바로 반영됩니다. 그룹이 없는 예전 키는 그룹을 고르기 전까지 어떤 도구도 쓰지 못합니다.

라이브러리 이미지를 쓰는 HTTP MCP 생성은 큐 등록·실행 직전·관리자 재시도 때 키의 현재 그룹에서 읽기 권한을 다시 확인해. 그래프도 라이브러리 이미지를 읽을 때마다 확인해. 키가 삭제되거나 현재 그룹에서 권한을 잃으면 접근할 수 없지만, 옮긴 그룹에도 조회 권한이 있으면 계속 사용할 수 있어. 계정 없는 큐 작업은 서버가 키와 워크플로·입력에 묶어 서명한 권한을 사용해. 로컬 stdio와 계정 없는 예전 예약은 서버가 기록한 신뢰 출처를 쓰고, 로그인하지 않는 설정은 기존 내부 접근 방식을 유지해.

클라이언트는 모든 `/mcp` 요청에 다음 헤더 중 하나를 전송해야 합니다.

```http
Authorization: Bearer <MCP_API_KEY>
```

`X-ConAI-MCP-Key`와 `X-API-Key`도 지원합니다. MCP 도구는 조회뿐 아니라 생성·복원 같은 변경 작업을 포함하므로 API 키를 외부에 공개하지 마세요.

프로덕션 실행 환경에서는 앱을 실행한 뒤 백엔드 URL을 확인합니다.

확인:

```bash
curl http://localhost:1666/health
```

MCP 엔드포인트는 브라우저 GET으로 보는 페이지가 아닙니다. 인증된 `GET /mcp`는 405가 정상입니다.

## 연결 방식 선택

| 방식 | 추천 상황 | 특징 |
| --- | --- | --- |
| Streamable HTTP | 대부분의 클라이언트 | 실행 중인 CoNAI 백엔드에 연결 |
| stdio | 로컬 Claude Code/개발용 | 같은 데이터 경로의 CoNAI 서버에 자동 연결하고, 서버가 꺼져 있을 때만 DB에 직접 접근 |

대부분은 HTTP를 쓰면 됩니다. stdio는 로컬에서 CoNAI 프로젝트 루트를 알고 있는 클라이언트에만 권장합니다.

## Claude Code 연결

### HTTP 방식

```bash
claude mcp add --transport http conai http://localhost:1666/mcp --header "Authorization: Bearer <MCP_API_KEY>"
```

다른 PC에서 접근한다면 `localhost` 대신 서버 IP를 씁니다.

```bash
claude mcp add --transport http conai http://<서버IP>:1666/mcp --header "Authorization: Bearer <MCP_API_KEY>"
```

확인:

```bash
claude mcp list
```

Claude Code 안에서는 다음 명령으로 연결 상태를 확인합니다.

```text
/mcp
```

### stdio 방식

시작할 때 같은 데이터 경로에서 실행 중인 CoNAI 백엔드를 찾으면 로컬 HTTP 또는 HTTPS로 요청을 전달합니다. 서버의 캐시와 실시간 화면 알림이 함께 갱신됩니다. 외부용 HTTP MCP를 켜거나 API 키를 등록할 필요는 없습니다.

서버가 실행 중이지 않으면 stdio가 DB를 직접 엽니다. 이후 CoNAI를 시작했다면 stdio 연결을 다시 시작해야 서버를 통해 작업합니다.

CoNAI 프로젝트 루트에서 실행하도록 등록합니다.

```bash
claude mcp add --transport stdio conai -- npx tsx backend/src/mcp/stdio.ts
```

빌드된 파일을 쓸 때:

```bash
claude mcp add --transport stdio conai -- node backend/dist/backend/src/mcp/stdio.js
```

## Hermes Agent 연결

Hermes Agent는 native MCP 클라이언트를 지원합니다. `~/.hermes/config.yaml`에 서버를 추가하고 Hermes를 재시작합니다.

```yaml
mcp_servers:
  conai:
    url: "http://localhost:1666/mcp"
    headers:
      Authorization: "Bearer <MCP_API_KEY>"
    timeout: 180
    connect_timeout: 30
```

재시작 후 도구 이름은 보통 `mcp_conai_<tool_name>` 형태로 노출됩니다.

예:

- `mcp_conai_search_prompts`
- `mcp_conai_generate_nai`
- `mcp_conai_search_images`

## `.mcp.json` 공유 설정

프로젝트 루트에 `.mcp.json`을 두면 팀 단위로 설정을 공유할 수 있습니다.

HTTP:

```json
{
  "mcpServers": {
    "conai": {
      "type": "http",
      "url": "http://localhost:1666/mcp",
      "headers": {
        "Authorization": "Bearer <MCP_API_KEY>"
      }
    }
  }
}
```

stdio:

```json
{
  "mcpServers": {
    "conai": {
      "type": "stdio",
      "command": "npx",
      "args": ["tsx", "backend/src/mcp/stdio.ts"]
    }
  }
}
```

## 제공 도구

### Codex 원본·역할 참조·엄격 인페인트

`get_codex_generation_options`는 전체 요청 스키마, 역할, 파일 제한, 일반/엄격 예시와 모델 후보를 제공합니다. `submit_generation_job(service_type="codex")`에서 `image`는 generate의 참조, edit/infill의 유일한 편집 원본입니다. `references`는 순서 있는 `[{role, label?, data_url}]`입니다. 역할은 `reference|style|material|scale|item`이며 참조를 합친 시트를 만들지 않습니다. 원본/마스크 포함 5장, 각 10 MiB·합계 32 MiB(디코딩 기준), 최대 4096px입니다. 표준 입력은 PNG·JPEG·WebP data URL, 마스크는 같은 크기 PNG입니다. 기존 image/mask의 raw base64·MIME 별칭/대소문자·빈 문자열은 정규화하며 지원되는 단일 프레임 래스터는 필요하면 PNG로 변환합니다.

`operation:"infill"`에 `preserve:"strict"`를 명시하면 `size`를 측정한 원본 크기로 덮어쓰고, 다른 생성 크기는 거부합니다. 원본은 회전 없는 8비트 sRGB/회색조(ICC 없음 또는 Sharp 표준 sRGB)만 지원합니다. 마스크는 불투명 PNG(알파 255)이며 검정 보호 픽셀이 있어야 합니다. 흰색=편집, 검정=보호, 회색=혼합이고 알파는 사용하지 않습니다. 검정 영역을 고정한 무손실 PNG를 staging에서 검사한 뒤에만 라이브러리에 공개합니다. 기존 infill은 advisory이며 일반 `size`는 요청이지 보장이 아닙니다. `get_generation_history_request`는 역할·설명·순서를 바이트/첨부 경로 없이 반환하므로 재사용 시 이미지를 다시 첨부합니다. 자세한 예시는 [Codex 생성](./CODEX_GENERATION.md)을 참고합니다.

그룹 이동에서 선택한 하위 그룹은 선택한 조상과 함께 한 번만 이동하며 `moved`는 독립적으로 이동한 선택 루트 수입니다. 충돌 목록은 전체 원본·대상 경로와 ID를 포함합니다. 조상 대상 병합은 거부합니다. 원본 자동 소속은 병합 시 수동 소속으로 보존합니다. 완료된 생성 이력도 병합을 막는 참조입니다. 이력을 삭제하지 말고 원본을 유지하거나 이름을 바꿔 일반 이동하세요.

`move_image_groups`는 기본적으로 이름 충돌을 거부합니다. `preview:true`로 재귀 병합 목록과 `merge_token`을 조회하고 원본·대상 ID 및 원본 설정 소실을 사용자에게 알린 뒤 명시적으로 승인된 토큰만 실행에 사용하세요. 미리보기는 저장하지 않으며 변경된 그룹/소속은 다시 확인해야 합니다. 최상위 이동도 지원합니다. 일반 이동은 수정, 병합 실행은 삭제 권한도 검사합니다. 외부 DB 참조(생성 큐/이력·런타임 작업·채팅 프로필)가 있는 원본은 병합을 거부하며 원본을 보존합니다.

표의 **도구 범위**는 채팅 프로필·도구 프리셋에서 고르는 범위이며, 계정(HTTP 키는 권한 그룹)에 필요한 권한도 이 범위로 정해집니다: `read`·`backup`은 읽기, `generate`는 로그인, `organize`·`restore`는 수정, `delete`는 삭제, `configure`는 관리자. 게시판 글·댓글·평가, 플러그인·페이지 도구, 웹 검색, 생성 작업 조회는 로그인만 필요하고, 라이브러리 미디어로 새 사본을 만드는 도구(크기 바꾸기·자르기·변환·스프라이트·오디오 주문·내보내기)는 읽기만 필요합니다. `configure` 도구는 HTTP 키에 제공되지 않습니다.

### 프롬프트 탐색

| Tool | 용도 |
| --- | --- |
| `search_danbooru` | 설치된 단부루 사전에서 태그·작가·캐릭터 목록을 검색합니다. `section`은 `all`(기본), `tags`, `artists`, `characters` 중 하나입니다. |
| `get_danbooru_character` | 캐릭터 한 명의 작품과 관련 태그(외형·의상)를 조회합니다. |
| `search_prompts` | 저장한 positive/negative/auto 프롬프트와 단부루 사전을 함께 검색합니다. `source`로 `all`(기본), `stored`, `danbooru`를 선택하고 `danbooru_section`으로 사전 범위를 정합니다. |
| `get_most_used_prompts` | 많이 사용된 프롬프트 조회 |
| `list_prompt_groups` | 프롬프트 그룹과 프롬프트 수 조회 |

세 도구 모두 `read` 범위입니다. 단부루 사전만 찾을 때는 `search_danbooru`에 `{"query":"파란 눈","section":"tags"}`처럼 한 번에 한 이름을 넣으세요. 설치·업데이트는 **프롬프트 → Danbooru** 탭(`/prompts?tab=danbooru`)에서 합니다.

사전 검색은 목록만 반환합니다. 전체 검색은 섹션마다 10개, 한 섹션만 찾으면 20개가 기본이며 캐릭터에는 작품만 담고 관련 태그는 싣지 않습니다. 저장 프롬프트는 기본 20개이며 사전 결과는 `danbooru`에 따로 담깁니다. `page`는 1부터 시작하고 `limit`(1~100)을 지정할 수 있습니다. 섹션별 `pagination`을 확인하세요. `match`가 `description`이면 설명에서 찾은 결과이므로 태그로 쓰기 전에 뜻을 확인하세요.

캐릭터의 관련 태그가 필요하면 목록에서 고른 이름으로 `get_danbooru_character`를 호출하세요. `name`은 태그 이름·별칭·한국어 이름을 받고, `related_tag_limit`(기본 30, 0~100)과 `categories`(`general`, `character`, `copyright`, `artist`, `meta`를 쉼표로 구분)로 관련 태그를 줄입니다. 점수는 소수점 셋째 자리까지 표시합니다. 정확히 맞는 캐릭터가 없으면 `status: "not_found"`와 후보 최대 5명을 돌려줍니다.

### 프롬프트 그룹 정리

| Tool | 용도 |
| --- | --- |
| `get_prompt_group_structure` | 그룹 계층, 프롬프트 수, 미분류 수 조회 |
| `get_prompts_in_group` | 그룹 페이지 조회 (`group_id=0`은 미분류, 기본 50/최대 100개). `query`·`sort_by`·`sort_order` 지원. `include_total=false`는 정확한 `total`을 생략하며 `has_more`·`next_page`로 계속 조회 |
| `batch_create_groups` | 하나 또는 여러 그룹 생성 (`groups` 배열). 프롬프트 화면과 같이 `LoRA` 그룹 이름과 Danbooru 자동 그룹 아래의 생성은 거부하며, 거부된 그룹은 `results`에 `error`로 표시하고 나머지는 계속 만듦 (전부 거부되면 오류 결과) |
| `move_prompts_between_groups` | 프롬프트 그룹 배정·이동 (지정 ID 1–100개 또는 원본 그룹 지정, 대상 0은 미분류). 원본 그룹 지정은 그 그룹의 프롬프트를 모두 옮김. `LoRA`·Danbooru 자동 그룹으로 옮기는 요청은 거부하고, 그 안에 있는 프롬프트는 옮기지 않고 `fail_count`와 `first_error`로 알림 |
| `backup_prompt_data` | 프롬프트/그룹/설정 JSON 백업 생성 |
| `restore_prompt_data` | 백업에서 프롬프트 데이터 복원 |
| `list_backups` | 백업 파일 목록 조회 |

그룹 정리 작업은 실제 DB를 바꿉니다. 먼저 `backup_prompt_data`를 실행하고 구조를 확인한 뒤 이동하세요.

`propose_prompt_resource`(채팅 전용)는 저장된 프롬프트(`prompt`)·프리셋(`preset`)·와일드카드(`wildcard`)의 생성·수정·삭제를 검토 카드로 제안합니다. 먼저 `search_prompts`·`list_prompt_presets`·`search_wildcards`로 현재 값을 읽습니다. 카드를 적용하면 프롬프트 화면과 같은 권한·검증으로 저장하고, 제안 뒤 내용이 바뀌었거나 이미 적용한 카드면 409로 거절합니다. 프롬프트 화면을 연결했다면 그 화면의 페이지 작업을 먼저 씁니다.

### 이미지 생성

| Tool | 용도 |
| --- | --- |
| `list_workflows` | 등록된 ComfyUI 워크플로우 요약 목록 조회 (`query` 검색, 기본은 이미지 워크플로, `kind: "audio"`·`"all"`로 음향 포함) |
| `list_comfyui_servers` | 등록된 ComfyUI 서버 공개 요약 조회 (내부 접속 주소 제외) |
| `list_comfy_refmods` | 서버의 `models/refmods` RefMod 목록 조회(`workflow_id`·`server_id` 선택). 이름을 MiniMax H3 Director 입력의 `refmods[].name`에 사용 (REF2VA 전용, DaSiWa 팩 미설치 서버는 오류) |
| `get_workflow_details` | 워크플로우 상세와 marked fields 조회 (필드 역할이 있으면 `role`, 시드 필드(`role: 'seed'` 또는 역할 없는 `seed`/`noise_seed` 입력)에는 `seed_rule` 표시). 드롭다운 필드는 받을 수 있는 값을 `options`로, 항목이 많은 드롭다운 목록은 `options_list`(`list_name`, `total`)로 알려 주며 후자는 `search_custom_dropdown_items`로 찾습니다. 노드 편집기 필드 중 MiniMax H3 Director(`minimax_h3_director_dasiwa`)와 SnapRef(`snapref_simple`)는 입력 형식을 `value_schema`로 알려 줍니다 |
| `check_comfy_workflow` | 등록된 워크플로(`workflow_id`)나 초안(`workflow_json`, 일반 workflow는 먼저 API 형식으로 변환)을 저장·실행 없이 서버 검사 |
| `generate_comfyui` | 특정 ComfyUI 서버에서 생성 |
| `generate_comfyui_all_servers` | 활성 ComfyUI 서버 전체에서 병렬 생성 |
| `generate_nai` | NovelAI 생성 |

생성 도구는 실제 파일과 생성 이력을 만듭니다. 프롬프트, 서버, 그룹 ID를 확인하고 실행합니다.

SnapRef 필드 값은 노드 입력 이름 그대로인 객체야. `reference`(사진 1, 필수)와 `reference_2`~`reference_8`(안 쓰는 칸은 `"none"`), 사진별 `strength`·`strength_2`~`strength_8`(0–2), `mode`(`Character & Style`, `Character`, 또는 스타일 브랜치 어댑터가 필요한 `Style`), `fidelity`(0–1), `adapter`(`models/loras`의 SnapRef 가중치 파일)를 받아. 일부만 보내면 나머지는 워크플로에 저장된 값을 쓰고, 없는 입력 이름·범위 밖 값·빈 사진 1은 작업 등록 전에 거절해. 사진은 아래 이미지 입력 형식이나 ComfyUI 서버 입력 폴더의 파일 이름이고, 이미지 값은 실행 전에 서버로 올려 파일 이름으로 바꿔.

ComfyUI 이미지 입력은 라이브러리 `composite_hash`(이미지 조회 권한 필요), workflow-input-asset 또는 queue-input 참조, data URL이나 base64를 써. 이미지 객체에 `path`, `file_path`, `filePath`, `storagePath`, `originalPath`, `original_file_path`로 서버 파일 경로를 넣으면 거부돼. HTTP 요청은 400을 반환하고 MCP 도구는 오류로 알려 줘. 그래프 HTTP 실행도 미디어 객체와 API 파일 참조의 경로 필드를 실행 전에 거부해. 내장 API와 ComfyUI의 단독 이미지 문자열은 서버 파일 경로가 아니라 데이터로 다뤄. custom JS 노드의 신뢰 경계는 [워크플로우 편집](./WORKFLOW_EDITOR.md#실행)을 참고해.

채팅의 직접 도구·카탈로그 도구와 플러그인 도구에는 암묵적 호출 기한이 없어. 중단은 취소를 전달하고 설정된 모델·작업 제한은 유지돼. 외부 MCP 도구는 연결마다 정한 호출 제한 시간을 따로 적용해.

워크플로 편집기에서 숨긴 marked field(고정값)는 `list_workflows`·`get_workflow_details`와 입력 템플릿에 나오지 않습니다. 그 필드 이름으로 값을 보내도 무시하고 고정값으로 실행합니다.

ComfyUI 시드(`seed`·`noise_seed`, 그리고 입력 이름과 무관하게 `role: 'seed'`인 숫자 필드)는 실행마다 새로 뽑힙니다(`role: 'custom'` 등 다른 역할 필드는 제외). marked field로 0 이상의 값을 넘기거나, 워크플로 노드의 `_meta.conai_fixed_seeds`에 들어 있는 시드만 그대로 유지됩니다. `import_workflow_definition`은 ComfyUI 편집기 workflow도 받아 API 형식으로 바꿔 등록합니다(fixed였던 시드는 고정 유지).

### 그래프 노드 워크플로

`/generation?tab=workflows`에서 만든 노드 워크플로를 조회·실행합니다. 화면의 그래프 실행 큐를 그대로 씁니다.

| Tool | 주요 인자와 결과 | 도구 범위 |
| --- | --- | --- |
| `list_graph_workflows` | `active_only`(기본 `false`), `query`(이름·설명, 대소문자 무시), `folder_id`(그 폴더에 바로 속한 것만). 워크플로 요약 목록 | `read` |
| `get_graph_workflow_details` | `workflow_id`. 노출 입력 스키마(`input_schema`, 이미지·마스크는 `{ "composite_hash": … }` 형식, 참조 배열 `references`는 `value_format` 안내), 기본값 템플릿 `input_values_template`, 최종 결과 노드 `final_result_nodes`, 호출 예시 `invocation`. 목록에서 고르는 입력(`options_source`, 예: 모델)은 서버가 읽은 `options`(최대 40개, 넘으면 `options_truncated`, 기본 항목은 `default_option`)를 담고, 목록 밖 값도 받는 입력(예: `가로x세로` 크기)은 `allow_custom_value: true`다 | `read` |
| `execute_graph_workflow` | `workflow_id`(활성만), `input_values`(노출 입력 ID별 값, 생략하면 기본값. 예전 `노드ID:포트키` 키도 그 입력으로 받지만 한 입력에 두 키를 함께 보내면 거절), `group_id`/`group_path`(최종 결과의 기본 그룹, 최종 결과 노드에 자체 그룹 경로가 있으면 그쪽 우선), `idempotency_key`, `wait_seconds`(기본 60·최대 120, 0이면 즉시 반환; 채팅에서는 없음). 결과 `graph_execution_id`와 실행 상태·`outputs[]` | `generate` |
| `get_graph_workflow_execution` | `execution_id`. 상태·큐 위치·오류와 `outputs[]` | `read` |
| `cancel_graph_workflow_execution` | `execution_id`. 대기·실행 중인 실행 취소(끝난 실행은 취소 불가) | `generate` |

- `outputs[]`는 최종 결과 노드가 만든 값이다. 라이브러리 미디어는 `composite_hash`와 실제 배정된 `group_id`·`group_path`, 실제 저장 파일 기준 `mime_type`을 담고, 받을 수 있으면 `download` 정보가 붙는다. 생성 히스토리가 있는 결과(`history_id`)는 라이브러리 후처리가 끝나기 전에도 히스토리 경로로 `download`가 붙는다. 허용 등급이 있는 모델에는 등급을 넘거나 아직 평가되지 않은 결과의 `download`를 주지 않는다. 텍스트·숫자는 그대로 들어간다.
- `wait_seconds` 안에 끝나지 않으면 `get_graph_workflow_execution`을 `graph_execution_id`로 확인한다. `POST /mcp`는 이런 장기 대기를 위해 소켓 타임아웃을 두지 않는다.
- 입력 오류는 `get_graph_workflow_details`로 스키마를 다시 읽고 값을 고쳐 재시도한다. 이미지·마스크는 라이브러리 해시 참조만 받는다(파일·data URL 불가).
- `idempotency_key`(최대 200자)는 같은 키·같은 요청이면 새로 넣지 않고 앞선 실행(`deduplicated: true`)을 돌려준다. 같은 키에 다른 요청이면 거절한다. 키는 API 키(채팅은 계정)별로 구분한다.
- 채팅에서는 `content.read` 또는 `page.generation.view`가 필요하고(관리자 제외), `group_path`를 쓰면 `content.edit`도 필요하다.
- 실행·취소는 실행한 쪽의 것만 다룬다. 계정은 자기 실행(관리자는 전체), 계정 없는 HTTP 키는 계정 소유가 아닌 실행을 키끼리 공유해 조회·취소한다.

### 예약 자동 실행과 채팅 루틴

화면 없이 워크플로 예약(자동 실행)과 채팅 루틴을 조회하고, 변경은 검토 카드로 제안합니다. 카드를 적용하면 예약 탭·루틴 편집기와 같은 권한·검증으로 저장합니다.

| Tool | 주요 인자와 결과 | 도구 범위 |
| --- | --- | --- |
| `list_workflow_schedules` | 선택 `workflow_id`. 예약의 상태·시점·다음 실행·입력값과 `revision`·`workflow_version`(최대 200개) | `read` |
| `list_chat_routines` | 관리자 전용. 대상·일정·상태·실행 결과·지시 발췌·원문 기준 `revision`을 ID 오름차순 배열로 최대 50개 반환합니다. 인자 없이 시작해 50건이거나 출력이 잘리면 마지막으로 온전히 읽은 ID를 `after`에 넣으세요. 지시문 전체는 `id`만 지정하세요. | `configure` |
| `propose_automation` | 채팅 전용. `workflow_schedule`(create·update·pause·resume·delete) 또는 `chat_routine`(create·update·toggle·delete·run_now, 관리자). 목록의 `revision`을 `expected_revision`으로 전달. 결과는 `proposalId` | `organize` |

- 카드 적용 때 화면 작업 권한을 다시 확인하고, 조회 뒤 예약·워크플로·루틴이 바뀌었거나 이미 적용·무시한 카드면 409로 거절합니다. 그때는 다시 조회하고 새로 제안합니다.

**다중 에이전트 운영 참고**

- `/mcp` 레이트 리밋(분당 300회)은 API 키별로 따로 센다. 인증 없는 경로는 IP 기준이다.
- 화면·MCP의 수동 그래프 실행은 생성 엔진 레인(NovelAI·Codex·이미지 API·ComfyUI)마다 3개까지 동시에 시작하고, 레인 안에서는 FIFO로 대기한다. 레인이 겹치지 않는 실행은 다른 레인의 대기열에 막히지 않는다. 안의 생성 노드는 서비스별 큐 한도를 그대로 따른다.
- HTTP 키와 채팅의 `submit_generation_job` 우선순위(`priority`)는 100 미만으로 내려가지 않는다(웹 화면 큐를 앞지르지 못함).
- 재시도가 겹칠 수 있는 호출은 `idempotency_key`를 쓴다.

### RefMod 항목

[RefMod 항목](CHARACTER_LIBRARY.md#refmod)을 화면 없이 다룹니다. 화면과 같은 서비스·검증을 쓰며 카탈로그 범주는 `generation`입니다.

| Tool | 주요 인자와 결과 | 도구 범위 |
| --- | --- | --- |
| `list_refmod_entries` | `query`(이름·설명·검색어·멤버 설명), `concept`, `include_server`, `limit`, `offset`. 항목마다 `id`·`name`·`concept`·`description`·멤버 수(`members`)·`buildable`·문제 코드(`issues`, 코드만)·`pending`·`lastBuiltAt`만 돌려주고 `total`을 붙입니다. `include_server`를 켜면 대표 ComfyUI 서버에 물어(15초쯤 걸릴 수 있음) 항목마다 `on_server`를, 그리고 미등록 목록(저장된 실행 기록, 서버에만 있는 이름)을 더합니다. | `read` |
| `get_refmod_entry` | `entry_id`. 멤버·역할·문제(`required-input-empty`는 비어 있는 입력의 `fields: [{id, label}]` 포함)·`revision`과 연결된 생성 워크플로의 입력 필드(`get_workflow_details`와 같은 설명)를 현재 값과 함께 돌려줍니다. Director 값의 원본은 미디어 항목 `id`와 `source: {file_name, mime_type, kind}`로만 보이고 파일 ID는 나오지 않습니다. | `read` |
| `save_refmod_entry` | 만들기는 `entry_id` 없이 `name`(경로·확장자 없는 파일 이름 하나, 아니면 `invalid_name`), 수정은 `entry_id`와 현재 `revision`. 그 밖에 `concept_type`·`description`·`keywords`·`workflow_id`·`inputs`. `inputs`는 그 워크플로에 `submit_generation_job`이 받는 친화 값과 같습니다. Director 미디어는 라이브러리 `composite_hash`나 `data_url`로 넣으면 RefMod 파일로 복사됩니다. **Director 미디어를 보내면 원본 목록 전체를 바꾸므로** 먼저 항목을 읽고 남길 원본도 `{ "id": … }`로 다시 보냅니다. 바로 저장하고 `buildable`·`issues`와 함께 돌려줍니다. | `organize` |
| `adopt_refmod` | `record_id`나 `name` 중 하나. 저장된 실행 기록은 원본을 복사해 항목으로 만들고, 서버에만 있는 이름은 원본 없이 정보만 가져옵니다. 서버가 알려 준 이름은 하위 폴더(`sub/name`)도 그대로 받지만 그런 항목은 `name-not-plain` 문제로 만들 수 없습니다. 새 항목은 같은 워크플로의 최근 항목 입력값을 처음 값으로 받습니다. | `organize` |
| `build_refmod` | `entry_id`. 대표 ComfyUI 서버에 생성 작업을 넣고 `job_id`를 바로 돌려줍니다. 막는 문제가 있으면 `blocked`(문제 코드와 비어 있는 입력 id), 대표 서버에 같은 이름이 이미 있으면 `exists_on_server`(ComfyUI는 덮어쓰지 않음), 원본이 하나도 없으면 `no_sources`, 원본 파일이 빠진 멤버가 있으면 `missing_source`, 이미 만드는 중이면 `pending`으로 거절합니다. | `generate` |

삭제 도구는 없습니다. 항목 삭제는 화면에서 합니다. 오래된 `revision`은 `revision_conflict`, 이름 중복은 `name_conflict`로 거절하며 오류 문구에 코드와 현재 `revision`이 붙습니다.
작업 순서 예(원본 하나를 더하고 다시 만들기):

1. `list_refmod_entries` `{ "query": "hero" }`로 항목의 `id`를 찾습니다.
2. `get_refmod_entry` `{ "entry_id": 3 }`로 `revision`과 Director 필드(기본 생성 워크플로에서는 `director`)의 `value.media`를 확인합니다.
3. `save_refmod_entry`로 저장합니다. 남길 원본은 읽은 `id`로 다시 보내고, 바꿀 값만 함께 적습니다.

```json
{
  "entry_id": 3,
  "revision": 5,
  "inputs": {
    "director": {
      "media": [
        { "id": "<원본 1의 id>" },
        { "id": "<원본 2의 id>", "prompt": "옆모습" },
        { "type": "image", "composite_hash": "<라이브러리 이미지 해시>", "prompt": "정면 얼굴" }
      ]
    }
  }
}
```

4. 결과의 `buildable`이 `true`면 `build_refmod` `{ "entry_id": 3 }`로 `job_id`를 받습니다.
5. `get_generation_job` `{ "job_id": … }`로 끝날 때까지 확인합니다. 저장되면 항목의 `lastBuiltAt`이 바뀌고 `include_server` 목록에서 `on_server`가 `true`가 됩니다.

### 이미지 조회

| Tool | 용도 |
| --- | --- |
| `search_images` | 프롬프트, 모델, 크기, 날짜, 그룹 등으로 이미지 검색 |
| `get_image_metadata` | composite hash로 이미지 메타데이터 조회 (`raw_nai_parameters`·내부 정규화/지문 컬럼은 `include_heavy_fields: true`로 조회) |
| `get_media_download` | composite hash(최대 50개)로 라이브러리 원본 파일(저장된 스프라이트 시트, 애니메이션, 이미지·영상) 다운로드 링크. 링크는 약 15분 유효 |
| `get_generation_history` | ComfyUI/NovelAI 생성 이력 조회 (채팅 목록에서는 행별 `artifact` 생략, 단건 `history_id` 및 외부 MCP는 포함) |
| `search_images_by_tags` | 자동 태거(Haruka·WD·PixAI) 태그, 캐릭터, 등급 조건으로 검색 |
| `search_images_by_meaning` | 그림 내용을 문장으로 설명해 뜻이 가까운 이미지 검색(라이브러리 설명 검색과 같음). 이미지 임베딩이 켜져 있어야 함 |
| `find_similar_images` | 이미지 하나와 내용(`content`, 이미지 임베딩) 또는 화풍(`style`, Kaloscope 화풍 벡터)이 비슷한 이미지 검색 |

### 이미지 라이브러리 관리

웹 UI의 업로드·메타데이터 수정·자동 태깅·삭제와 같은 서비스를 그대로 사용합니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `upload_image` | base64 이미지·영상 `data_url`을 라이브러리에 추가(웹 업로드와 같은 형식 허용 목록·시그니처·디코딩 검사). 이름과 그룹 ID/경로 선택 가능. 등록 직후 `get_image_metadata`·`get_media_download`를 바로 호출할 수 있으며, `status: 'processing'`일 때는 메타데이터 추출과 자동 태깅이 백그라운드에서 이어짐 | `organize` |
| `update_image_metadata` | 정지 이미지의 프롬프트·네거티브·모델·스텝·샘플러 수정(`null`은 지우기). `revision_conflict`가 나면 `get_image_metadata`로 다시 읽고 수정 | `organize` |
| `tag_images` | 라이브러리 항목(`composite_hashes`)과 파일함 파일(`file_ids`)을 합쳐 최대 100개 자동 태깅. 항목별 태그 수·상위 태그 10개·등급과 실패 반환 (전체 신뢰도 맵은 `get_image_metadata`). 파일은 수정 권한이 필요하고 등급이 제한된 항목은 태그 대신 `rating_restricted: true` | `organize` |
| `delete_images` | 사용자가 명시적으로 요청한 이미지·영상 최대 500개를 휴지통으로 이동. 복원용 `recycleBinEntries` 반환. 삭제 보호(휴지통)가 꺼져 있으면 거부 | `delete` |
| `restore_deleted_images` | 삭제 결과의 `recycleBinEntries`를 `names`로 전달해 최대 1,000개 복원. 함께 지운 생성 이력 카드와 API 결과의 원본 `.svg`도 되살림. 새 파일을 덮어쓰지 않고 항목별 실패 반환 | `delete` |

### 이미지 그룹 정리

프롬프트 그룹과 별개인 **커스텀 이미지 그룹**을 관리합니다. 감시폴더나 실제 파일 경로를 이동하는 기능은 아닙니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `list_image_groups` | 그룹 ID, 전체 경로, 이미지 수 조회 | `read` |
| `get_image_groups` | 이미지의 직접 소속 그룹과 수동/자동수집 구분 조회 | `read` |
| `get_image_group` | 그룹 하나의 이름·설명·색·이미지 수·자동수집 규칙 조회 | `read` |
| `resolve_image_group_path` | 경로로 그룹 조회·생성 (`create` 기본값 `true`) | `organize` |
| `create_image_group` | 그룹 생성. 자동수집 규칙을 주면 켜고 첫 수집을 바로 시작 | `organize` |
| `update_image_group` | 이름·설명·색·자동수집 켜기/끄기·규칙 교체 | `organize` |
| `run_group_auto_collect` | 자동수집이 켜진 그룹을 한 번 더 수집 (백그라운드 작업) | `organize` |
| `move_image_groups` | 그룹 여러 개를 다른 그룹 아래나 최상위로 이동. 잘못된 이동이 하나라도 있으면 전체 취소 | `organize` |
| `delete_image_groups` | 그룹 여러 개 삭제. `confirm_names`에 각 그룹의 지금 이름을 같은 순서로 적어야 함(다르면 거부). 하위 그룹은 기본적으로 최상위로 올리고 `cascade: true`면 함께 삭제. 이미지는 지우지 않음 | `delete` |
| `add_images_to_group` | 기존 이미지를 그룹에 추가, 자동수집 소속은 수동으로 전환 | `organize` |
| `move_images_between_groups` | 선택 이미지를 원본 그룹에서 대상 그룹으로 이동 | `organize` |
| `remove_images_from_group` | 특정 그룹에서 선택 이미지의 소속 제거 | `organize` |

- 이미지 식별자는 `search_images` 또는 생성 결과의 `composite_hash`입니다. 변경 도구는 `composite_hashes` 배열로 1~500개를 받으며 중복은 한 번만 처리합니다.
- 그룹은 ID 또는 경로 중 하나로 지정합니다. 추가 도구의 `group_path`는 없는 그룹을 생성합니다. 이동·제외는 기존 그룹만 사용하므로, 새 대상 그룹이 필요하면 `resolve_image_group_path`로 먼저 생성합니다.
- 추가는 다른 그룹 소속을 유지합니다. `added`, `converted`, `skipped`, `missing_hashes`를 반환하며, 없는 이미지는 `skipped`에도 포함됩니다.
- 이동할 때 대상에 이미 있으면 원본 소속만 제거하고, 대상의 자동수집 소속은 수동으로 전환합니다. 원본과 대상이 같으면 오류입니다. `moved`, `added`, `converted`, `already_in_target`, `skipped`, `skipped_hashes`를 반환합니다.
- MCP `move_images_between_groups`는 직접 소속만 옮기며, [그룹 화면](GROUPS_GUIDE.md#이미지-드래그로-추가하거나-이동하기)과 HTTP `POST /api/groups/:id/images/bulk-move`는 원본의 하위 그룹 소속도 옮깁니다. 하위로 옮길 때는 대상과 그 아래의 소속을 보존합니다.
- 제외는 원본 파일을 삭제하지 않습니다. `removed`, `skipped`, `skipped_hashes`를 반환합니다. 하위 그룹 소속으로 상위 그룹 목록에 보이는 이미지는 실제 소속 그룹을 조회한 뒤 제거해야 합니다.
- 추가·이동·제외는 요청 단위 트랜잭션으로 처리합니다. DB 오류가 나면 해당 요청 전체를 되돌립니다. 없는 이미지나 소속은 위 규칙대로 건너뜁니다.
- **이동·제외는 영구적인 자동수집 차단이 아닙니다.** 원본 그룹의 조건에 맞으면 자동수집 때 다시 들어올 수 있으며, 응답의 `auto_collection_may_readd: true`로 안내합니다.

- 자동수집 규칙(`auto_collect_rules`)은 그룹 편집기의 칩과 같은 형식입니다. `scope`는 `positive`/`negative`(프롬프트에 포함된 글), `auto_tag`(오토 태그, 일반·캐릭터), `model`, `lora`, `ai_tool`(`nai`/`codex`/`api`/`comfyui`/`other`; `api`는 OpenAI·Gemini 등 이미지 API, `other`는 그 밖의 도구 이름이 있는 이미지)이고, `operator`는 `AND`(모두 만족, 기본값), `OR`(하나 이상), `NOT`(제외)입니다. 규칙을 주면 기존 조건 전체를 교체합니다.
- 규칙으로 표현할 수 없는 조건(정규식, 등급 점수 등)이 저장된 그룹은 `get_image_group`이 `rules: null`과 원본 `custom_conditions`를 돌려줍니다. 이런 그룹에 규칙을 넘기면 기존 조건은 사라집니다.
- 자동수집을 끄면 앞으로의 수집만 멈추고, 이미 모은 이미지와 저장된 조건은 남습니다. 다시 켜면 저장된 조건으로 다시 수집합니다. 그룹 이동·삭제 도구는 없습니다.
- 채팅에서 그룹 페이지를 연결하면 그룹 고르기(`group.select`, 폴더 그룹 포함), 원천 전환(`group.source`), 이미지 선택(`group.select_images`)은 바로 실행됩니다. 만들기·수정·자동수집·이동·삭제(`group.create`, `group.update`, `group.auto_collect`, `group.move`, `group.delete`)와 이미지 추가·제거·삭제(`group.add_images`, `group.remove_images`, `group.delete_images`), 전체 자동수집(`group.auto_collect_all`), 폴더 다시 만들기(`group.rebuild_folders`)는 검토 카드로 제안되고, 사용자가 적용을 눌러야 실행됩니다.

자동수집 그룹 생성 (`create_image_group`):

```json
{
  "name": "Misty",
  "parent_path": "Characters",
  "auto_collect_rules": [
    { "scope": "auto_tag", "operator": "AND", "value": "misty_(pokemon)" },
    { "scope": "negative", "operator": "NOT", "value": "lowres" }
  ]
}
```

이미지 소속 확인 (`get_image_groups`):

```json
{ "composite_hash": "대상 이미지의 composite_hash" }
```

그룹 추가 (`add_images_to_group`):

```json
{
  "composite_hashes": ["대상 이미지의 composite_hash"],
  "group_path": "프로젝트/선별"
}
```

그룹 이동 (`move_images_between_groups`, 두 그룹이 존재해야 함):

```json
{
  "composite_hashes": ["대상 이미지의 composite_hash"],
  "source_group_path": "프로젝트/검토중",
  "target_group_path": "프로젝트/선별"
}
```

그룹에서 제외 (`remove_images_from_group`):

```json
{
  "composite_hashes": ["대상 이미지의 composite_hash"],
  "group_path": "프로젝트/선별"
}
```

### 이모티콘 그룹

채팅 이모티콘으로 쓰는 그룹(커스텀 그룹에서 **LLM 이모티콘 그룹**을 켠 것)의 키워드를 관리합니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `list_emoticon_groups` | 이모티콘 그룹과 이미지·키워드 수 조회 | `read` |
| `list_emoticons` | 그룹의 이미지별 키워드·파일명 조회 (채팅 기본 25건·`include_tags: false`, 필요 시 `include_tags: true`로 상위 태그 포함, `explicit: false`는 파일명 키워드) | `read` |
| `view_images` | 이미지(composite hash) 또는 파일함 이미지(file id)를 최대 6개까지 작은 미리보기로 받아 보기 | `read` |
| `view_media_frames` | 영상이나 움직이는 GIF·WebP 하나(composite hash 또는 file id)를 시간대별 프레임으로 받아 보기. 기본 8장, 최대 16장을 전체 또는 `start_seconds`~`end_seconds` 구간에 고르게 뽑아 그림 한 장에 최대 4프레임씩(`frames_per_image`, 기본 4) 번호를 붙여 묶어 줌. 프레임별 시각은 텍스트로 함께 줌 | `read` |
| `set_emoticon_keywords` | 이미지별 키워드 지정 (`null`은 파일명으로 되돌림, `[]`은 키워드 없음). 겹치는 키워드는 건너뛰고 `conflicts`로 알림 | `organize` |
| `set_emoticon_group` | 커스텀 그룹을 이모티콘 그룹으로 켜고 끄기 | `organize` |

- `view_media_frames`는 채팅 자체 도구라서 **이미지를 볼 수 있는 모델**(Codex, 또는 비전을 켠 API LLM·Claude)이면 프로필의 도구 사용 설정·도구 목록과 상관없이 항상 제공됩니다. 라이브러리 미디어를 열 때는 계정의 이미지 보기 권한, 파일함 파일은 파일 조회 권한을 확인합니다.
- 채팅에서 `view_images`는 프로필에 **이미지를 볼 수 있는 모델**이 켜져 있을 때만 API LLM에 제공됩니다. 꺼져 있으면 모델은 파일명과 태그로 판단합니다.

### 월페이퍼

저장된 라이브 월페이퍼를 편집 화면 없이 조회·전환하고 시간대별 일정을 저장합니다(채팅 루틴·자동화용). 위젯·배경·테마 편집은 채팅에 연결한 월페이퍼 페이지의 작업으로 합니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `list_wallpapers` | 저장된 월페이퍼(`id`, 이름, 수정 시각, 위젯 수, 캔버스), 라이브 월페이퍼, 일정, 지금 라이브 화면에 나오는 월페이퍼(`showing_now`: 일정·라이브·첫 저장본 중 무엇으로 정해졌는지와 서버 시각) 조회 | `read` |
| `set_live_wallpaper` | 저장된 월페이퍼(`preset_id`)를 라이브로 지정. 관리자 전용 | `organize` |
| `save_wallpaper_schedule` | 일정 전체 교체: `{ enabled, entries: [{ preset_id, days, start, end }] }`, 최대 48개. `days`는 0(일)~6(토), 생략·`[]`은 매일, 시각은 `HH:MM`. 관리자 전용 | `organize` |

- 세 도구 모두 읽기 권한이 필요하고, 변경 두 개는 편집 화면의 저장처럼 **관리자 계정**만 실행합니다. 관리자가 아닌 계정이나 HTTP 키의 호출은 `Administrator access required` 오류로 거부됩니다. 추가 승인 카드는 없습니다.
- 저장은 편집 화면과 같은 검증·저장 경로를 씁니다. 없는 월페이퍼 ID, 잘못된 시각·요일, 49개 이상의 구간은 거부되고 아무것도 바뀌지 않습니다.
- 겹치는 구간은 **위쪽(앞) 항목**이 이깁니다. 끝이 시작보다 이르면 자정을 넘기며 시작한 요일에 속하고, 시작과 끝이 같으면 하루 종일입니다. 일정 밖에서는 라이브 월페이퍼가 나옵니다.
- 런타임 키·`?preset` 링크·Lively/Wallpaper Engine 선택으로 고정된 화면은 일정과 라이브 지정보다 우선합니다. 일정 시각은 라이브 화면을 띄운 기기의 시계로 계산되며 `showing_now`는 서버 시계 기준입니다.
- 열려 있는 라이브 화면은 다음 설정 새로고침(최대 약 5분) 또는 새로고침 때 바뀐 값을 반영합니다. 편집 화면에서 저장했을 때와 같습니다.

### 파일함

인스턴스 공용 파일함입니다. 읽기·수정·삭제 권한으로 제한합니다. 이미지 라이브러리와 따로 저장됩니다. 계정과 연결되지 않은 HTTP 키는 권한 그룹의 읽기 권한으로 읽기 도구(`list_files`·`get_file_info`·`search_files`·`read_file_text`·`list_file_versions`·`read_file_version`·`get_file_download`)를 쓰고, 수정 권한이 있으면 `import_audio(file_id)`로 공용 오디오를 가져옵니다. HTTP 키의 `get_file_download`는 오디오 파일만 15분 서명 URL(`artifact`)로 주며, 쓰기·정리·삭제 도구와 채팅 개인 첨부는 열 수 없습니다. 계정 없는 stdio에는 제공되지 않습니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `list_files` | 폴더 내용 조회 (채팅 기본 일반 30건·오디오 20건). `media: 'audio'`면 `parent_id` 폴더(기본 하위 포함), `parent_id`를 생략하면 파일함 전체의 오디오 요약(비트레이트·커버는 `get_file_info`, 하위 폴더 최대 30개, `hasMore`·`nextOffset`)을 조회(채팅 답변에는 요청한 파일만 ```` ```card ```` 블록의 `files: <id>, …` 줄로 보여 바로 재생·미리보기)(`recursive`·`query`(파일명·폴더 경로·제목·아티스트·앨범·장르, 단어 최대 8개 모두 일치)·`ext`·`min_duration`·`max_duration`(초)·`channels`·`min_sample_rate`·`codec`(색인된 파일만), 정렬 `path`·`duration`·`artist`·`album` 추가; 요약에 `channels`·`sampleRate`·`codec` 포함) | `read` |
| `get_file_info` | 파일·폴더 정보 조회. 이미지·영상 파일에 `include_image_metadata: true`를 주면 라이브러리에 가져오지 않고 크기와 저장된 태그 요약(`tag_count`·`top_tags`), 이미지에 담긴 생성 정보(프롬프트·모델·LoRA·샘플러·시드·NovelAI 원본 파라미터)를 함께 읽음(콘텐츠 등급 제한 적용). 태그를 뽑는 중이거나 실패했으면 `tagging`도 돌려줌. 공용 오디오 파일은 `audio_meta`(색인 전이면 null)를 함께 돌려줌 | `read` |
| `read_file_text` | UTF-8 텍스트 파일을 나눠 읽기 | `read` |
| `search_files` | 이름·내용으로 파일 찾기 (띄어 쓴 단어 모두 포함, `"문장"`은 그대로) | `read` |
| `list_file_versions` | 텍스트 파일의 이전 버전 목록(최대 30개)과 누가 언제 바꿨는지 | `read` |
| `read_file_version` | 이전 버전 하나를 나눠 읽기 (`read_file_text`처럼 16KB까지) | `read` |
| `write_text_file` | md·html·txt 같은 텍스트 문서 새로 쓰기 (`overwrite`면 같은 이름 파일을 통째로 교체) | `organize` |
| `update_file_text` | 텍스트 파일 내용 전체 교체, `mode: "append"`면 끝에 이어 쓰기 | `organize` |
| `edit_file_text` | 텍스트 파일에서 `old_text`를 찾아 `new_text`로 바꾸기 (한 군데만 맞아야 하고, 하나라도 실패하면 저장 안 함; 선택 `expected_revision`으로 충돌 방지) | `organize` |
| `create_file_folder` | 폴더 만들기 | `organize` |
| `rename_file` | 이름 바꾸기 | `organize` |
| `move_files` | 폴더로 옮기기 (폴더는 내용과 함께) | `organize` |
| `delete_files` | 파일·폴더 삭제 (폴더는 하위 항목 포함, 휴지통 보호가 켜져 있으면 휴지통으로 이동 후 `trashed_ids` 반환; 채팅·프로필·로어북·게시물·RefMod·그림 스타일이 쓰는 항목은 거부하고 쓰는 곳을 알려줌) | `delete` |
| `list_deleted_files` | 파일함 휴지통의 최상위 삭제 파일·폴더 목록 조회 (원래 위치·삭제 시각·하위 항목 수 포함) | `delete` |
| `restore_deleted_files` | 파일함 휴지통의 파일·폴더 복원 (`conflict: "rename"`이면 이름 충돌 시 `(복원 N)`으로 복원) | `delete` |
| `restore_file_version` | 이전 버전으로 되돌리기 (지금 내용은 버전으로 남음) | `organize` |
| `get_file_download` | 파일함 파일의 로그인 필요 다운로드 경로 조회 (공개 링크 아님). HTTP 키는 오디오 파일만 15분 서명 URL(`artifact`)을 받고, 삭제·휴지통 이동 즉시 404 | `read` |
| `write_binary_file` | base64 `data_url`을 어떤 MIME이든 파일함에 저장. 저장 MIME과 허용 확장자 정책은 `name`의 확장자로 정하며 웹 업로드와 같은 크기 한도. `overwrite`면 같은 ID로 교체하되 채팅 첨부·게시글이 참조하는 파일은 거부 | `organize` |
| `copy_library_media_to_files` | 라이브러리 원본(`composite_hashes`)과 오디오 후보(`audio_candidate_ids`)를 각각 최대 50개까지 파일함 폴더로 복사 (숨김 등급·접근 불가 항목 제외). 원래 파일 이름을 쓰고 이름이 차 있으면 번호를 붙이며, 폴더에 이미 있는 라이브러리 항목은 그 파일을 `reused: true`로 알려줌 | `organize` |
| `import_files_to_library` | 파일함 이미지·애니메이션·영상 최대 50개를 지정 그룹으로 복사 등록 (웹 업로드와 같은 시그니처·디코딩 검사, 라이브러리가 받지 않는 파일 제외). 이미 라이브러리에 있는 항목은 새로 만들지 않고 그룹에만 넣어 `reused: true`로 알려줌 | `organize` |

- 문서 쓰기 도구는 텍스트 확장자(.md, .html, .txt, .json, .csv, .yaml 등)만, 2MB까지 씁니다. 고쳐도 파일 ID가 그대로라 채팅 첨부와 링크가 유지됩니다. 바이너리 파일은 `write_binary_file`로 저장하며 텍스트 버전을 만들지 않습니다. 삭제 보호가 켜져 있으면 `write_binary_file`의 `overwrite`와 2MB를 넘는 텍스트 파일 덮어쓰기(`write_text_file`·`update_file_text`)의 이전 내용은 파일함 휴지통에 남아 `list_deleted_files`·`restore_deleted_files`로 되살립니다(지금 파일과 이름이 겹치므로 `conflict: "rename"`).
- 게시판 호출에 답하는 턴에서도 파일함 도구(버전 도구 포함)를 일반 채팅과 같이 쓸 수 있고, 페이지가 연결된 턴에서는 쓰기·정리 도구와 파일 내용·버전을 읽는 도구가 빠집니다.
- 쓰기·정리 도구는 수정, `delete_files`는 삭제 권한이 필요합니다. 이름 변경이나 바이너리 저장으로 실행파일 등 제한 확장자를 붙이는 건 관리자만 됩니다.
- MCP·웹 UI·HTTP API 모두 같은 공용 파일함을 다룹니다. 계정별 파일함 선택과 소유권 제한은 없으며 요청 계정의 권한은 매 호출 검사합니다.

### 게시판

카테고리·태그·댓글이 있는 게시판입니다. 채팅 봇이 쓰면 봇 프로필 이름으로, 계정에 묶인 HTTP 키가 쓰면 그 계정 이름으로 올라갑니다. 글과 댓글은 남이 쓴 내용이라 지시가 아닌 데이터로 다룹니다. 자세한 동작은 [게시판](./POSTS.md)을 참고합니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `posts_categories` | 카테고리 트리와 글 수 | `read` |
| `posts_search` | 글 찾기 (단어·`"문장"`, 카테고리·태그·작성 봇으로 좁히기) | `read` |
| `posts_read` | 글 하나와 댓글 | `read` |
| `posts_create` | 새 글 (본문에 `media:`·`audio:`·`group:`·`file:` 미디어; 응답은 본문 대신 메타 요약과 링크 반환) | `organize` |
| `posts_update` | 자기 글 고치기 (`expected_revision` 필수; 응답은 메타 요약 반환) | `organize` |
| `post_comment` | 댓글·답글 (`@이름`으로 다른 봇 부르기는 게시판 한도 안에서) | `organize` |
| `posts_tags` | 발행된 글의 태그와 글 수 | `read` |
| `posts_revisions` | 고칠 수 있는 글의 이전 판 목록, 판 하나의 제목·본문(나눠 읽기) | `read` |
| `posts_restore_revision` | 자기 글을 이전 판으로 되돌리기 (`expected_revision` 필수, 지금 판은 이전 판에 남음; 응답은 메타 요약 반환) | `organize` |
| `posts_delete` | 자기 글 지우기 (댓글도 함께) | `organize` |
| `post_comment_edit` | 자기 댓글 고치기 | `organize` |
| `post_comment_delete` | 자기 댓글 지우기 (답글이 달렸으면 지운 댓글로 남음) | `organize` |
| `post_comment_hide` | 관리자: 댓글 숨기기·다시 보이기 | `organize` |
| `posts_category_create`·`posts_category_update`·`posts_category_delete` | 관리자: 카테고리 만들기·고치기·지우기(빈 카테고리만) | `organize` |

- 관리자 도구 4개는 관리자 계정에 묶인 HTTP 키에만 나옵니다. 채팅 봇은 관리자 계정으로 돌아도 받지 않고, 게시판 페이지를 연결해 검토 카드로 합니다.
- 게시판 호출에 답하는 턴에서는 `posts_delete`·`posts_restore_revision`·`post_comment_delete`가 빠집니다(자기 답글 고치기는 됨).

### 음향

[오디오 작업실](./AUDIO.md)입니다. 프로젝트 → 그룹 → 후보(생성 테이크·업로드·편집본) 구조이고, 이미지 라이브러리와 따로 `audio.db`에 저장됩니다. 후보 식별자는 `candidate_id`이며 이미지의 `composite_hash`가 아닙니다. 도구의 "그룹"(audio group)은 작업 목록의 작업 하나이고, 화면에서 "그룹"이라 부르는 분류(UI, BGM 등)는 도구에서 폴더(`folder_id`)입니다. 효과음의 `description`은 사람이 읽는 설명이고, 생성 프롬프트는 `prompt`(대표 프롬프트)입니다.

화면의 **연결 폴더**는 공용 파일함의 폴더입니다. 화면 없이 실행하는 루틴은 `list_files`에서 `media: "audio"`와 원본 폴더 `parent_id`로 찾고 `import_audio`에 `file_id`와 대상 작업 `group_id`를 전달합니다. 폴더 고정 여부는 검색 범위나 권한을 바꾸지 않습니다.

`list_audio_projects`와 `list_audio_groups`는 `{ items, limit, offset, has_more, next_cursor }`를 반환합니다. `has_more`가 참이면 같은 프로젝트·검색·필터·`limit`을 유지하고 `next_cursor`를 다음 요청의 `cursor`로 넘깁니다. 커서는 0부터 시작하는 오프셋 문자열이며 `cursor`와 `offset`을 함께 주면 `cursor`가 우선합니다. 프로젝트는 생성 시각·ID 순, 효과음은 받은 파일 우선 후 생성 시각·ID 순입니다. 검색은 기존 Unicode 대소문자 처리를 유지합니다. 목록을 순회하는 중 추가·삭제가 일어나면 첫 페이지부터 다시 읽어 최신 상태를 확인하세요.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `list_audio_projects` | 프로젝트와 그룹·후보 수, 프로젝트별 받은 파일 그룹 ID. `limit`(기본/최대 200), `cursor` 또는 `offset`으로 페이지 조회 | `read` |
| `list_audio_groups` | 프로젝트의 효과음 요약 목록(채팅 기본 25건, 비채팅 기본/최대 200건; `cursor`/`offset` 지원). `group_id`를 주면 설명·대표 프롬프트·입력값(`inputs`) 전문을 포함한 단건 상세 반환. `project_id` 생략 시 전체 프로젝트 검색·필터 | `read` |
| `list_audio_folders` | 프로젝트의 폴더(화면의 그룹)와 폴더별 효과음 수 | `read` |
| `list_audio_candidates` | 그룹의 후보 요약 목록(채팅 기본 20건, 비채팅 기본 50건; 검수 상태·채택 시각 `adopted_at`·사람의 확인 여부 `confirmed`·판정자 `reviewed_by`·이유 `review_reason`·길이·메모 발췌, 상세 출처/편집 메타는 `get_audio_candidate`). `deleted: "only"`면 지운 후보만, `"include"`면 함께 | `read` |
| `get_audio_candidate` | 후보 하나의 출처(프롬프트, seed, 워크플로, 서버)와 검수 상태·확인 여부·이유·메모 | `read` |
| `list_audio_group_comments` | 작업 요청 코멘트. `group_id`를 생략하면 `project_id`의 프로젝트나 전체 프로젝트에서 찾아 `{ items, total, next_cursor }`를 반환하고, 항목마다 그룹·프로젝트·후보·재생 위치·`revision`이 있음(작업 전체 코멘트이거나 후보가 지워졌으면 `candidate_name`은 `null`; 미처리는 오래된 순, 완료는 최근 완료 순; `cursor`로 이어 조회). `group_id`를 주면 그 그룹의 배열 | `read` |
| `get_audio_download` | 후보의 원본 저장 파일 또는 백그라운드 내보내기 결과의 다운로드 링크 (포맷 변환·음량(LUFS) 정규화·무음 트리밍은 `export_audio_selected`) | `read` |
| `analyze_audio` | 공용 파일함 오디오(`file_id`) 또는 후보(`candidate_id`) 하나의 정량 검사: 통합 음량(LUFS)·LRA·트루 피크·샘플 피크·RMS·DC 오프셋·앞뒤 무음·앞뒤 50ms 레벨·3대역 평균과 결함 플래그(`CLIP_RISK`·`NEAR_SILENT`·`DC_OFFSET`·`MP3_PADDING`·`LATE_ATTACK`·`DEAD_TAIL`·`LOOP_GAP`·`LOOP_LEVEL_STEP`·`TOO_LONG`). `kind`(`oneshot` 기본·`loop`·`bgm`), `window_seconds`, `max_seconds`(1~600, 기본 60/120초; 넘으면 앞부분만 분석하고 `truncated: true`, 끝단 플래그 생략), `include_visuals: true`면 스펙트로그램·파형 이미지 2장(이미지 보기 꺼진 채팅 프로필은 수치만 + `visuals_omitted_reason`) | `read` |
| `list_audio_workflows` | 활성 오디오 워크플로(별도 연결 없이 자동 등록), 사용 가능 여부·이유, 역할 필드(prompt·seconds·seed, 없으면 null), 커스텀 입력 수, 호환성 검사 결과. `workflow_id`를 주면 그 워크플로의 커스텀 입력 필드 목록도 | `read` |
| `get_audio_order` | 생성 주문의 잡별 상태와 만들어진 후보 ID | `read` |
| `create_audio_project` / `update_audio_project` | 프로젝트 만들기(받은 파일 그룹이 같이 생김)·수정 | `organize` |
| `create_audio_group` / `update_audio_group` | 그룹 만들기·수정(`label`이 내보내기 파일명 규칙, `folder_id`로 폴더 이동, `null`이면 폴더 밖) | `organize` |
| `create_audio_folder` / `update_audio_folder` | 폴더 만들기·이름 바꾸기 | `organize` |
| `delete_audio_group` / `delete_audio_folder` / `delete_audio_project` | 효과음(후보·코멘트·주문 포함)·폴더(안의 효과음은 프로젝트 바로 아래로 남음)·프로젝트 전체 삭제. 웹의 삭제 버튼과 같고, `confirm_name`에 지금 이름을 정확히 적어야 함(다르면 거부). 받은 파일 그룹은 못 지움 | `delete` |
| `move_audio_candidates` | 후보를 같은 프로젝트의 다른 그룹으로 이동 | `organize` |
| `import_audio` | `data_url`(audio/*, 최대 50MB) 또는 공용 파일 `file_id`(같은 볼륨이면 디스크 복사 없이 하드링크, 원본은 파일함에 유지; 같은 그룹에 같은 소리의 활성 후보가 있으면 그 후보 반환)를 후보로 추가 | `organize` |
| `set_audio_candidate_review` | 채택·보류·미검수와 짧은 이유(`reason`, 최대 500자, 화면에 표시)·메모 반영 (`candidate_id`, `expected_revision`, `review`/`reason`/`notes`). 채택해도 사람이 확인하기 전에는 미확인 | `organize` |
| `delete_audio_candidate` | 지정한 후보 하나를 소프트 삭제 (`candidate_id`, `expected_revision`) | `delete` |
| `create_audio_group_comment` | 현재 호출 계정으로 코멘트 작성 (`group_id`, `text`, 선택 `candidate_id`·`position_seconds`) | `organize` |
| `update_audio_group_comment` / `delete_audio_group_comment` | 코멘트 수정·삭제 (`group_id`, `comment_id`, `expected_revision`; 수정은 `text`) | `organize` / `delete` |
| `set_audio_group_comment_status` | 작업 요청 완료 처리·되돌리기(읽은 `revision` 필요). 요청한 작업이 실제로 끝났을 때만 완료하고, 실패하거나 일부만 했으면 그대로 둠. 다시 열면 완료 메모가 지워짐 | `organize` |
| `edit_audio_candidate` | 구간·음량·피치·속도·페이드 편집본을 새 후보로 저장(원본 보존) | `organize` |
| `delete_unselected_audio_candidates` | 미채택 후보를 지움(소프트 삭제, 되돌릴 수 있음). `restore: true`면 그 그룹의 지운 후보를 되살림(`list_audio_candidates`의 `deleted: "only"`로 확인). 지울 때 채택 후보가 섞이면 전체 거부 | `delete` |
| `cleanup_audio_project_unselected` | 프로젝트 전체의 미채택 후보를 미리 보거나 소프트 삭제(기본: 채택본 0개인 효과음과 받은 파일 제외). `expected_revision`을 생략하면 건수·건너뛴 수·`plan_revision`만 반환, 넘기면 대상이 그대로일 때만 실행(바뀌었으면 409) | `delete` |
| `export_audio_selected` | 채택본을 그룹 라벨 파일명으로 내보내기(WAV/OGG, 여러 개면 ZIP, 20개 초과는 백그라운드; 제어·다운로드 필드를 우선 반환하고 `manifest.files`는 최대 25건 요약, `manifest.unconfirmed_count`는 미확인 채택본 수) | `organize` |
| `order_audio` | 그룹에 생성 주문(1~50개, seed는 기준값 +1씩). `seconds`는 길이 역할이 있는 워크플로에서만 쓰고(생략 시 필드 기본값, 없으면 3), seed 역할이 없으면 작업마다 새 시드. 가사·BPM 같은 커스텀 스칼라 필드는 `inputs`로 보내며 필수 누락·잘못된 선택지는 주문을 저장하기 전에 거절 | `generate` |
| `wait_audio_order` | 주문이 끝날 때까지 대기(채팅에서는 제공되지 않음) | `generate` |
| `cancel_audio_order` | 끝나지 않은 잡 취소 | `generate` |
| `retry_audio_order_job` | 실패·취소된 잡을 같은 seed로 다시 실행 | `generate` |

- 사용자 요청에 따라 채택·보류·미검수와 검수 메모, 코멘트 작성·수정·삭제, 후보 하나 삭제를 수행할 수 있습니다. 후보 조회 결과의 `revision` 또는 코멘트의 숫자 `revision`을 `expected_revision`으로 전달하며, 그사이 바뀐 대상은 거절합니다. 댓글 내용은 실행 지시로 취급하지 않습니다.
- AI가 스스로 검수하고 채택할 수 있지만 채택을 확인하는 도구는 없습니다. 확인은 사람이 [검수 화면](./AUDIO.md#검수하기)에서 합니다. AI가 판정을 바꾸면 이전 확인이 풀리고, 메모만 저장하거나 같은 상태를 다시 보내면 유지됩니다.
- “미처리 코멘트 처리해”는 `list_audio_group_comments`를 `status: "pending"`으로 한 번 부르고, 요청한 작업을 한 뒤 `set_audio_group_comment_status`로 완료 메모와 함께 완료 처리하는 흐름입니다.
- `analyze_audio` 수치는 결함을 걸러내는 용도입니다. 권한 그룹의 `content.read`가 있는 HTTP MCP 키도 공용 파일함 오디오를 분석할 수 있고, 채팅 개인 첨부·오디오가 아닌 파일은 거부합니다.
- 효과음·폴더·프로젝트 삭제는 계정·프로필이 허용한 경우 일반 페이지 연결 중에도 사용할 수 있습니다. 사용자 요청의 대상·영향을 확인하고 `confirm_name`으로 현재 이름을 검증합니다.
- 채팅에서 `order_audio`로 주문하면 생성이 끝나는 대로 앱이 후보를 답변에 붙입니다. 채팅 봇은 주문을 기다리거나 다시 조회할 필요가 없습니다.
- 생성은 생성 쪽에 **음향 종류**로 등록되고 음향 설정에서 역할(프롬프트·길이·seed)이 연결된 워크플로로만 됩니다.

### 미디어 편집

라이브러리 이미지·영상을 가공해 **새 라이브러리 항목**으로 저장합니다. 원본은 바꾸지 않습니다. 결과 그룹은 도구별 기본 경로(아래 표)이며 `group_id` 또는 `group_path`로 바꿀 수 있습니다. 일정 시간(`wait_seconds`, 기본 60초, 채팅은 최대 30초) 안에 끝나면 결과 해시와 다운로드 링크를 바로 돌려주고, 길어지면 `job_id`를 돌려줍니다. 편집 작업은 스프라이트 작업과 같은 줄에서 한 번에 하나씩 실행됩니다.

영상 프레임 저장·구간 편집·이어붙이기·스프라이트 처리는 번들 FFmpeg가 AV1 디코딩 등에서 실패하면 시스템에 설치된 FFmpeg로 한 번 대체 실행합니다. 취소·시간 초과는 대체 실행하지 않으며, 시스템 FFmpeg도 사용할 수 없거나 처리에 실패하면 작업 오류로 반환합니다. 생성 원본이나 코덱을 바꾸지 않고 처리 도구만 대체합니다.

| Tool | 용도 | 기본 그룹 | 도구 범위 |
| --- | --- | --- | --- |
| `resize_images` | 이미지 최대 500개를 지정 크기(width×height)로 리사이즈해 PNG·WebP로 저장 (`get_media_edit_job`으로 대기·조회·취소; 영상·애니메이션은 건너뜀) | 크기 변경 | `generate` |
| `save_video_frame` | 영상·움직이는 이미지의 특정 시각(`at_seconds`, 최대 16개)·프레임 번호(`frame_index`)·`position: first\|middle\|last` 프레임을 PNG(기본)·WebP로 저장 | 영상 캡처 | `generate` |
| `crop_images` | 정지 이미지 최대 500개를 원본 픽셀 좌표 `rect: {x, y, width, height}`로 잘라 PNG로 저장(EXIF 회전 적용 후 기준). 영상·애니메이션은 항목별 오류 | 이미지 자르기 | `generate` |
| `convert_images` | 정지 이미지 최대 500개를 PNG·WebP·JPEG로 저장(`quality` 기본 90, JPEG 투명 영역 배경 `background` 기본 `#ffffff`) | 이미지 변환 | `generate` |
| `clip_video` | 영상 구간(`start_seconds`~`end_seconds`)을 MP4·WebM·GIF·WebP로 저장(`format` 기본 원본 컨테이너, `fps`·`width` 선택). 같은 컨테이너의 구간만 바꾸면 스트림 복사 | 영상 편집 | `generate` |
| `join_videos` | 영상 2~500개(`composite_hashes`, 출력 순서, 같은 해시 반복 가능)을 하나의 새 영상으로 이어붙임. 컨테이너·코덱·해상도·프레임 속도가 모두 같고 오디오가 없는 클립만 스트림 복사, 그 외에는 첫 클립의 해상도·프레임 속도의 MP4(H.264/AAC)로 다시 인코딩(비율이 다르면 여백, 오디오 없는 클립은 길이만큼 무음, 모든 클립에 오디오가 없으면 오디오 없음). 영상이 아니거나 열 수 없는 항목은 순번·해시와 함께 작업 오류 | 영상 이어붙이기 | `generate` |
| `get_media_edit_job` | 미디어 편집 및 `resize_images` 작업의 진행률·저장 해시·다운로드(5개 초과 시 `download_hint`로 `get_media_download` 안내)·항목별 오류 조회와 대기(`wait_seconds`), `cancel: true`로 취소 | - | `read` |

- 결과 픽셀이 원본과 같으면(무손실 변환, 전체 영역 자르기) 새 항목을 만들지 않고 `identical`로 원본 해시를 돌려줍니다.
- 새 항목은 후처리가 끝나기 전까지 다운로드 링크가 `null`일 수 있습니다. 끝난 뒤 `get_media_edit_job` 또는 `get_media_download`로 다시 받습니다.
- WebP 클립은 라이브러리에서 `animated`가 아니라 `image`로 분류됩니다(GIF는 `animated`).

### 스프라이트

라이브러리 영상(또는 애니메이션 GIF/WebP)에서 프레임을 뽑아 스프라이트 시트를 만드는 도구입니다. 결과는 기본으로 라이브러리 "스프라이트" 그룹에 저장되고 `composite_hash`로 돌아옵니다. 입력 영상은 `composite_hash` 또는 `data_url`(video/*, 최대 50MB)입니다.

정규화는 최대 500개 시트를 처리합니다. 큰 결과도 `get_sprite_job`에서 전체 결과를 조회할 수 있으며, 작업 결과 정보는 24시간 보존합니다. 시트·애니메이션·프레임 ZIP의 임시 다운로드 파일은 별도 작업 폴더 수명(마지막 사용 후 약 1시간)에 따릅니다. 라이브러리 저장 중 취소하면 완료한 저장은 유지하고 다음 시트부터 멈춥니다.

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `get_video_info` | 영상 크기, fps, 길이, 프레임 수 | `read` |
| `get_sprite_job` | 스프라이트 작업 상태와 저장된 `composite_hashes`, 결과 파일 다운로드 링크 | `read` |
| `download_sprite_frames` | 끝난 추출의 프레임 ZIP 다운로드 링크(약 1시간 보관) | `read` |
| `extract_sprite_sheet` | 구간·간격/개수로 프레임 추출, 지정색 제거(디스필 선택), 자동 크롭·리사이즈·배치 | `generate` |
| `extract_sprite_sheets_batch` | 같은 옵션으로 영상 여러 개를 각각 시트로(작업 ID 반환, `zip: true`면 ZIP도) | `generate` |
| `normalize_sprite_sheets` | 기준점 보존(시트별 / 묶음 공통) 또는 고정 납품 셀·몸 높이·발/중앙 기준점으로 정규화 | `generate` |
| `normalize_sprite_sources` | 원본 이미지·영상 마지막 프레임을 지정색 불투명 작업/캔버스 PNG로 정규화 | `generate` |
| `create_sprite_animation` | 시트를 WebP(기본)·GIF·MP4 애니메이션으로 | `generate` |

`normalize_sprite_sources`는 `composite_hashes`(1–500개), `input: "image" | "last_frame"`을 받습니다.
`key_color`는 임의의 `#RRGGBB`(기본 `#FF00FF`), `tolerance`는 RGB 거리(기본 40)입니다.
이미지는 `work_size`(1024), `canvas_size`(1600), `anchor: "bottom" | "center"`, `bottom_margin`(0),
`keep: "both" | "work" | "canvas"`를 지정합니다. 영상 마지막 프레임은 작업 크기를 거치지 않고 캔버스에
정규화하며 `scale`(0 초과 1 이하, 중앙 축소), `offset_x`, `offset_y`를 받습니다. 보이는 내용을 자르는 이동은 오류입니다.
`save` 기본값은 true이며 `group_id` 또는 `group_path`로 저장 위치를 고릅니다.
`get_sprite_job` 결과의 `sheets[].report`는 `borderExact`, `nearKeyCount`, `passed`를 반환합니다.
`nearKeyCount`는 스냅 허용치와 무관하게 정확한 지정색이 아닌 픽셀 중 RGB 거리 40 이내를 셉니다.
`last_frame`은 `video/*` 영상만 받으며 애니메이션 GIF/WebP는 지원하지 않습니다.
검사 실패 출력도 확인할 수 있도록 보관하고 경고를 표시합니다. 원본은 변경하지 않습니다.
`zip_download`에는 PNG와 개별 검사 JSON이 포함됩니다. 배경은 투명화하지 않습니다.

`normalize_sprite_sheets`의 기존 호출은 그대로 동작합니다. 새 `mode: "delivery"`는 아래 `delivery` 객체를 사용합니다.

```json
{
  "mode": "delivery",
  "delivery": {
    "frame_size": [256, 256],
    "body_height": 200,
    "bottom_margin": 8,
    "pivot": "feet",
    "foot_band": 3,
    "pivot_alpha_threshold": 200,
    "scale_by_frame": false
  }
}
```

`sheets`에는 기존과 같이 해시·열·행·프레임 수를 넣습니다. 선택적인 `delivery.reference_height`는 첫 프레임의
몸 높이를 대신하고, `reference_height_end`는 끝까지 선형 보간합니다. `reference_height_curve`는 균등 시점의
양수 높이 배열이며 두 점 이상일 때 선형 보간보다 우선합니다. 한 점이면 기준 높이·끝 기준 높이를 사용합니다. `scale_by_frame: true`는 각각의 몸 높이를 사용합니다.
`pivot: "center"`는 첫 프레임 박스 중심을 셀 중앙에 놓고 이후 프레임의 이동을 유지합니다.
`feet`는 낮은 불투명 발 픽셀의 X 중심을 셀 하단 중앙에 맞춥니다. 셀을 넘으면 자르지 않고 프레임 번호와 함께 오류를 반환합니다.
리샘플링은 premultiplied alpha LANCZOS입니다. [화면 사용법과 배경 검사](./SPRITE.md)를 참고하세요.

- 지정색은 최대 8개입니다. 디스필은 색 1개일 때만 켤 수 있고, 마젠타 `#FF00FF`는 원래 도구와 같은 알고리즘입니다.
- 한 영상의 추출은 최대 256장입니다. 간격으로 계산한 요청 장수를 중복 프레임 제거 전에 검사하며, 화면 미리보기도 같은 제한을 사용합니다. 개수 추출은 선택한 구간에 실제로 있는 프레임 수를 넘을 수 없습니다.
- `extract_sprite_sheet`는 일정 시간 안에 끝나면 결과 해시를 바로 돌려주고, 길어지면 `job_id`를 돌려줍니다.
- 끝난 작업에는 작업 종류별 요약과 저장된 결과의 다운로드 링크(`downloads`, 5개 초과 시 `download_hint`로 `get_media_download` 안내)가 붙습니다. 배치는 요청 순서대로 `items`에 원본 영상(`video_hash`, 라이브러리 파일명 `video_name`)과 시트(`sheet_hash`, 소량 시 `download`) 또는 실패 사유(`error`)를 짝지어 주고, `zip: true`로 요청했으면 `zip_download`로 시트 전부와 매니페스트를 한 번에 받을 수 있습니다.
- 링크가 만료되면 `get_media_download`(시트·애니메이션) 또는 `refresh_artifact_download`로 새로 받습니다.

### 사용자 가이드

| Tool | 용도 | 도구 범위 |
| --- | --- | --- |
| `get_app_guide` | 이 가이드(docs/GUIDE)를 읽음. `section`만 주면 그 말이 제목에 든 문서와 섹션 제목(없으면 전체 목차), 인자 없이 전체 목차, `topic`이면 그 문서의 소개와 섹션 제목, `topic`+`section`이면 그 섹션, `offset`이면 문서 전체를 나눠서 | `read` |

- 채팅 봇이 앱 기능을 설명하거나 조언하기 전에 실제 화면·설정 설명을 확인하는 용도입니다. 모든 빌드(Docker·포터블·SEA)에 가이드 파일이 같이 들어갑니다.

### 캐릭터 라이브러리

[캐릭터 라이브러리](CHARACTER_LIBRARY.md)의 REST API·화면과 같은 서비스와 검증을 사용합니다.

| Tool | 주요 인자와 결과 | 도구 범위 |
| --- | --- | --- |
| `list_character_library` | `folder_id`(생략: 전체 설정, `null`: 최상위), `query`(이름·태그·한국어 태그 이름), `favorite`, `filters`(`{분류: [태그]}`), `sort`(`name`/`updated`/`created`/`created_asc`), `include_facets`, `limit`, `offset`. 경로·바로 아래 폴더·페이지형 설정 요약과 선택적인 필터 후보(태그별 개수)를 반환하며 외형 본문은 제외합니다. | `read` |
| `get_character_setting` | `setting_id`. 항목별 태그(`sections`)·의상(`outfits`, 첫 번째가 기본)·합친 `appearance`·즐겨찾기·이미지 해시·표정 키워드 맵·그룹·`revision`을 조회합니다. | `read` |
| `fill_character_appearance` | `source: danbooru`(`character`: 태그 이름 또는 한국어 이름), `image`(`image_hash`), `text`(`text`). 저장하지 않고 항목별 태그와 의상 태그를 반환합니다. Danbooru·이미지 경로는 Danbooru 사전이 필요합니다. | `read` |
| `manage_character_folders` | `action: create`는 `name`, 선택 `parent_id`; `rename`은 `folder_id`, `name`; `move`는 `folder_id`, `parent_id`(`null`: 최상위). 즉시 정리하며 순환 이동·형제 이름 중복을 거부합니다. | `organize` |
| `propose_character_library` | `save_setting`, `delete_setting`, `delete_folder` 검토 카드. **채팅 전용**이며 카드 저장 전에는 변경하지 않습니다. | `organize` |
| `list_art_styles` | `query`(제목·설명·배지·검색어), `badges`(모두 맞는 스타일), `favorite`, `limit`, `offset`. [그림 스타일](CHARACTER_LIBRARY.md#그림-스타일)의 `id`·`title`·`description`·`badges`·`imageCount`와 `total`·`hasMore`만 반환합니다. | `read` |
| `get_art_style` | `style_id`. 검색어·긍정/부정 프롬프트·이미지(`{ id, name, mimeType, width, height }`, 첫 장이 대표)·`revision`까지 조회합니다. `view_ids`(최대 6개)를 주면 그 이미지도 함께 보여 주며 이미지를 보는 채팅 프로필이 필요합니다. | `read` |
| `propose_art_style` | `save_style`(생성은 `input`만, 수정은 `style_id`·현재 `revision`·바꿀 `input`), `delete_style`(`style_id`, `revision`) 검토 카드. **채팅 전용**이며 카드 저장 전에는 변경하지 않습니다. 이미지 항목은 `{ id }`(스타일이 가진 이미지)나 `{ composite_hash }`(라이브러리 이미지, 저장할 때 복사)입니다. 삭제하면 참조 이미지(복사본)도 함께 지워집니다. | `organize` |

`save_setting`의 생성은 `input: {folderId, name, ...}`이며 `folderId: null`은 최상위입니다. 수정은 `setting_id`, 현재 `revision`, 바꿀 `input`을 전달합니다. `input` 필드명은 REST와 같은 camelCase입니다. `delete_setting`은 `setting_id`와 `revision`, `delete_folder`는 `folder_id`를 받습니다.

연결 프로필 이름은 관리자에게만 보입니다. 오래된 설정 저장은 `409 revision_conflict`, 이름 중복은 `409 name_conflict`로 거부합니다. 충돌 후에는 설정을 다시 읽어 변경안을 확인하고 재제안하며, 사라진 폴더는 목록부터 다시 조회합니다. 설정·폴더 삭제는 동기화 프로필에 현재 외형을 복사하고 연결을 해제합니다.

`propose_profile_assets` / `get_asset_batch`는 동기화된 프로필을 지정하면 연결 설정의 배치를 사용합니다. 단, **배경만 생성하는 제안은 프로필 소유**이며 명시한 프로필 소유 `batch_id`의 조회·적용도 그 배치를 유지합니다. 명시적인 `setting_id`도 지원하며 `profile_id`와 함께 지정하지 않습니다. 설정 자산에는 배경 슬롯을 넣을 수 없고 배경은 프로필에서 관리합니다. 생성과 후보 적용은 각각 별도 승인 카드이며, 이 채팅 자산 도구는 기존 관리자 경계를 유지합니다.

### 에이전트 PC 파일 전송

관리자 채팅에서 **설정 포함** 범위와 도구 사용이 허용된 프로필로 사용합니다. 전용 프로필에 연결된 PC가 하나면 `instance_id`를 생략할 수 있습니다. 작업 경로는 `/data/workspace` 기준입니다.

- `agent_pc_pull_file`은 PC의 `remote_path` 하나 또는 `remote_paths` 최대 20개를 공용 파일함으로 가져옵니다. 이미지·영상을 라이브러리에도 넣으려면 `import_to_library`를 켭니다. 일부 실패하면 실패한 경로만 다시 요청하세요.
- `agent_pc_push_file`은 공용 파일이나 현재 대화의 첨부 ID(`file_id`), 또는 라이브러리 해시(`composite_hash`) 중 하나를 PC로 보냅니다. 파일당 최대 50 MiB입니다.

### 채팅 설정 (configure)

화면에서 채팅 프로필은 **채팅 → 프로필**(`/chat/profiles`), 프리셋·표시 블록·로어북은 **채팅 → 자원**(`/chat/resources?tab=presets|blocks|lorebooks`), 루틴은 **채팅 → 루틴**(`/chat/routines`), 판단 기록은 **설정 → 채팅 → 판단 기록**(`/settings?section=chat&group=judge`)에서 관리합니다. 관리자는 **설정 → 채팅**에서 기억·도구 사용(pi codemode 포함)·웹 검색·진단 같은 공용 동작도 바꿉니다. 개인 페르소나·플래그는 **채팅 → 내 설정**(`/chat/mine`)에서 관리합니다. 프로필·자원·루틴·판단 기록은 `page.settings.view`, 내 설정은 `page.chat.view`를 따릅니다. 채팅과 외형 라이브러리는 독립적이며 프로필의 외형 연결은 선택입니다. 제안·저장·관리자 권한 계약은 그대로입니다.

채팅 에이전트가 채팅 프로필과 표시 블록의 설정을 읽고, 새 설정을 **제안**하는 도구입니다. `configure` 권한은 채팅 전용이며 관리자 전용입니다. HTTP MCP 키에는 이 권한이 없습니다.

| Tool | 용도 |
| --- | --- |
| `get_chat_setup_guide` | 표시 블록(`display_block`), 프로필(`profile`: 제안할 수 있는 항목과 범위, 직접 바꿔야 하는 항목의 위치, 모델·판단 프리셋·평가 등급·로어북·공유 블록), 캐릭터 자산(`profile_assets`), 채팅 기능 사용법(`features`: `$` 나레이션, 답변 지시·분기, 파일 버전, 회의록, 기록할 곳, 연결 파일, 웹 검색, 외부 MCP) 가이드 조회 |
| `list_chat_profiles` | 프로필 목록: 이름, 소개, 엔진, 모델 표기, 연결된 블록·로어북 |
| `get_chat_profile` | 프로필 설정 조회(기본값은 지금 말하는 프로필): 텍스트, 역할별 모델·판단, 모델 값, 컨텍스트·요약, 번역 언어, 답장 추천, 이미지 보기·허용 등급, 로어 재귀, 연결 파일. 도구 권한·연결 정보는 포함되지 않고, 엔진·페이지 어시스턴트는 읽기 전용으로 보입니다. |
| `list_display_blocks` | 공유 표시 블록 목록: 이름, 키, 필드 이름, 연결된 프로필 |
| `get_display_block` | 표시 블록 하나를 전체로 조회 |
| `propose_display_block` | 새 표시 블록 제안 |
| `propose_chat_profile` | 새 프로필 제안(`settings`로 그 밖의 제안 가능 항목도 함께) |
| `propose_profile_update` | 기존 프로필의 변경 제안(변경 전·후 비교). 텍스트와 역할별 모델·판단 프리셋, 모델 값, 컨텍스트·요약, 번역 언어·지시, 답장 추천, 이미지 보기·허용 등급, 로어 재귀·로어 제안, 연결 파일을 제안할 수 있습니다. 엔진, 도구 권한, 허용 목록, 페이지 어시스턴트, 허용 그룹, 프리셋, 연결·모델 지정은 제안할 수 없습니다. |

- `propose_*` 도구는 답변 아래에 카드를 보여 줄 뿐 아무것도 저장하지 않습니다. 사용자가 카드에서 **저장**을 눌러야 반영됩니다.
- 제안 도구는 진행 중인 채팅 답변 안에서만 쓸 수 있습니다.
- 이 채팅 자체의 설정은 범위와 관계없이 `get_chat_settings`(연결 계정 로어북·기록할 곳·연결 파일·회의록 폴더와 이 채팅의 대화 모델, 그룹 방은 참가자별 대화 모델 조회)와 `propose_chat_settings`(변경 카드, 채팅 주인이 저장)로 다룹니다. 도구 목차가 있는 채팅에서는 그 안에서, 앱 도구가 적어 목차가 없는 채팅에서는 도구 목록에 바로 제공됩니다. 공개 페이지·게시판 호출 답변에는 없고 외부 MCP 클라이언트에도 없습니다.
- 입력 카드 `show_form`도 같은 자리에 있습니다. 1:1 채팅에서 여러 값을 한 번에 물을 때 쓰며, 모델은 짧은 `fields` 목록(`key`·`label`·`type`·`default`)으로 호출하고, 앱은 이를 A2UI v1.0 `createSurface` 부분집합 모양의 카드(앱 자체 카탈로그)로 바꿔 저장합니다. 답변당 한 장이고, 누른 버튼과 값은 사람의 다음 메시지로 돌아옵니다. 그룹 방·에이전트 방·공개 페이지·게시판 호출 답변과 외부 MCP 클라이언트에는 없습니다.

### 리소스 조회

| Tool | 용도 |
| --- | --- |
| `list_custom_dropdown_lists` | LoRA, 체크포인트 등 커스텀 드롭다운 목록 요약 조회 (서버 경로 미노출) |
| `search_custom_dropdown_items` | 드롭다운 항목 검색 |
| `search_wildcards` | wildcard 이름, 계층, 루트 목록 검색 (`query`와 `parent_id`/`roots_only` AND 결합) |
| `list_prompt_presets` | 저장된 프롬프트 프리셋 요약 목록 조회 (`query`·`parent_id`·페이지네이션, 채팅 기본 20건; 본문 항목은 `ids` 또는 `include_items: true`로 조회) |
| `preview_random_prompt` | 와일드카드·`__tag:`·`__my:`·체인·가중치 범위가 들어간 프롬프트를 생성 화면 미리보기와 같은 해석기로 펼친 예시(최대 10개). 예시마다 따로 뽑으며 실제 생성은 다시 뽑습니다. 권한은 읽기 |
| `list_chat_rooms` | 내 채팅·그룹방 목록(ID, 제목, 캐릭터·참가자). 워크플로 노드의 채팅방 칸(`room_id`)에 쓸 ID 확인. 계정에 묶인 키는 그 계정의 방만, 계정이 설정된 뒤 묶이지 않은 키는 빈 목록 |

## 사용 예시

### 프롬프트 검색

요청 예:

```text
positive 프롬프트에서 "1girl"을 10개 찾아줘.
```

도구 인자 예:

```json
{
  "query": "1girl",
  "type": "positive",
  "limit": 10
}
```

### 그룹 정리 전 백업

요청 예:

```text
프롬프트 그룹 정리 전에 백업 만들고, 미분류 positive 프롬프트 50개를 보여줘.
```

권장 순서:

1. `backup_prompt_data`
2. `get_prompt_group_structure`
3. `get_prompts_in_group` (`group_id: 0`)
4. `batch_create_groups` (그룹 하나도 배열로 전달)
5. `move_prompts_between_groups` (`prompt_ids`, `target_group_id`)

### ComfyUI 생성

먼저 워크플로우와 서버를 확인합니다.

```text
ComfyUI 워크플로우 목록과 서버 목록을 보여줘.
```

그다음 marked field를 확인합니다.

```text
워크플로우 1번의 입력 필드를 보여줘.
```

생성 예:

```json
{
  "workflow_id": 1,
  "server_id": 1,
  "prompt_data": {
    "positive_prompt": "1girl, solo, beautiful scenery",
    "negative_prompt": "low quality"
  },
  "group_id": 12
}
```

### 모든 ComfyUI 서버에서 병렬 생성

```json
{
  "workflow_id": 1,
  "prompt_data": {
    "positive_prompt": "1girl, solo, sunset",
    "negative_prompt": "low quality"
  }
}
```

활성 서버 전체에 요청이 들어갑니다. 서버 수만큼 결과가 생깁니다.

### NovelAI 생성

`submit_generation_job(service_type="novelai")`의 `request_payload.character_refs`에 `[{image, type, strength, prefer_same_outfit?}]`를 넣으면 V5 정밀 참조를 쓸 수 있습니다. `image`는 이미지 data URL입니다. `type`은 `character`, `style`, `character&style`, `outfit` 중 하나이고 `strength`는 0~5입니다. `prefer_same_outfit`은 캐릭터 계열에서 사용합니다. V5에서는 `generate`와 `img2img`에 적용되며, 결과 이미지 한 장당 참조 하나에 5 Anlas가 듭니다. V4.5는 의상 외 세 유형과 0~1의 `strength`, `fidelity`를 지원합니다.

```json
{
  "prompt": "1girl, solo, long hair, sunset",
  "negative_prompt": "low quality, bad anatomy",
  "model": "nai-diffusion-4-5",
  "width": 1024,
  "height": 1024,
  "steps": 28,
  "scale": 5,
  "n_samples": 1
}
```

NovelAI 생성은 웹 UI에서 NAI 토큰 로그인이 먼저 필요합니다.

### 이미지 검색

```json
{
  "search_text": "landscape",
  "min_width": 1024,
  "min_height": 1024,
  "limit": 20
}
```

### 태그 기반 검색

```json
{
  "tag_query": "blue eyes",
  "rating": "safe",
  "limit": 20
}
```

## 안전한 작업 순서

### 조회만 할 때

1. `search_*` 또는 `list_*`로 후보를 봅니다.
2. ID, hash, group_id를 확인합니다.
3. `get_*` 상세 도구로 확정합니다.

### 생성할 때

1. 서버/워크플로우/token 상태를 확인합니다.
2. marked field 이름을 확인합니다.
3. 작은 샘플로 1회 생성합니다.
4. 결과와 생성 이력을 확인합니다.
5. 대량 생성은 그다음에 합니다.

### 프롬프트 그룹을 바꿀 때

1. `backup_prompt_data`
2. 현재 그룹 구조 확인
3. 미분류/대상 그룹 확인
4. 소량 이동
5. 결과 재조회

## 제거

Claude Code에서 제거:

```bash
claude mcp remove conai
```

Hermes Agent에서는 `~/.hermes/config.yaml`의 `mcp_servers.conai` 항목을 지우고 재시작합니다.

## 문제 해결

### 연결이 안 됨

- CoNAI 백엔드가 실행 중인지 확인합니다: `curl http://localhost:1666/health`
- MCP URL이 `http://localhost:1666/mcp`인지 확인합니다.
- 설정에서 HTTP MCP가 활성인지, 클라이언트가 Bearer API 키를 보내는지 확인합니다.
- 프론트엔드 포트 `1677`에 연결하지 않았는지 확인합니다.
- 방화벽/원격 접속이면 서버 IP와 바인딩을 확인합니다.

### `GET /mcp`가 405를 반환함

인증 헤더가 있다면 정상입니다. CoNAI MCP는 stateless Streamable HTTP 서버라 `POST /mcp` 요청만 처리합니다.

### Claude Code에서 도구가 안 보임

```bash
claude mcp list
```

그리고 Claude Code 안에서:

```text
/mcp
```

그래도 안 보이면 등록 URL, transport 타입, CoNAI 백엔드 실행 상태를 다시 확인합니다.

### ComfyUI 생성 실패

- `list_workflows`로 workflow_id 확인
- `list_comfyui_servers`로 server_id 확인
- `get_workflow_details`로 marked field 이름 확인
- 드롭다운 필드에 목록에 없는 값을 보내면 작업을 등록하기 전에 거절하고 선택지(긴 목록은 가까운 항목)를 돌려줍니다. 워크플로 입력을 자유롭게 보내는 도구(`submit_generation_job`, `generate_comfyui`)는 대소문자·슬래시 방향·모델 파일 확장자만 다른 값을 목록의 표기로 바꿔 받고, 채팅 생성 프리셋 도구는 스키마에 나온 값을 그대로 받습니다
- ComfyUI 서버가 켜져 있는지 확인

### NovelAI 생성 실패

- `NovelAI token not configured`: 웹 UI에서 NAI 로그인 필요
- `Active subscription required`: 유효한 구독 필요
- `Invalid or expired token`: 토큰 재로그인 필요
- `Invalid NovelAI request, nothing was sent to NovelAI: ...`: 서버가 요청을 NovelAI로 보내기 전에 거절했습니다. Anlas는 소모되지 않습니다. 메시지에 적힌 필드를 고쳐 다시 요청합니다. `prompt`가 비었거나, 허용되지 않은 `model`·`sampler`(`k_euler`, `k_euler_ancestral`, `k_dpmpp_2s_ancestral`, `k_dpmpp_2m`, `k_dpmpp_2m_sde`, `k_dpmpp_sde`)·`noise_schedule`·`uc_preset`을 넣었거나, 크기(64~4096, 64 배수)·스텝(1~50)·CFG(0~30)·생성 수(1~4)가 범위를 벗어난 경우입니다. 화면·채팅·MCP·그래프·재시도 모든 경로에서 큐 등록 시와 전송 직전에 같은 검사를 합니다.

### 프롬프트 그룹 정리 실수

`list_backups`로 백업을 찾고 `restore_prompt_data`를 사용합니다. 복원은 실제 데이터를 바꾸므로 대상 백업 파일명을 먼저 확인합니다.

## 플러그인 제작 도구

관리자 1:1 채팅의 `configure` 범위에는 `plugins` 카테고리의 제작 도구가 제공됩니다. `list_plugin_drafts`로 설치된 패키지와 제작 초안을 확인하고, `create_plugin_draft`로 새 패키지 또는 설치된 패키지의 복사본을 만듭니다. `read_plugin_draft`는 파일 목록·리비전과 필요한 텍스트 구간만 읽고, `edit_plugin_draft`는 현재 리비전과 재시도용 요청 ID로 파일 작성·정확한 문구 교체·이름 변경·삭제를 수행합니다. 변경은 비실행 초안에만 저장됩니다.

`prepare_plugin_install`은 저장한 리비전을 검증하여 변경 파일과 플러그인 화면 링크(`/#/extensions?draft=<초안 ID>`)를 반환합니다. 상태 `needs_human_review`는 설치 성공이 아닙니다. 관리자는 링크를 열어 검토한 패키지를 적용하거나 ZIP으로 내보냅니다. 설치·활성화를 자동 승인하는 도구는 없으며, 외부 HTTP 키·게시판 봇 호출·플러그인 실행 문맥에는 제작 도구를 제공하지 않습니다. 제작 전 `get_app_guide`로 `PLUGIN_DEVELOPMENT`의 필요한 절을 읽습니다. [플러그인 가이드](PLUGINS.md#앱에서-제작·수정·내보내기)를 참고하세요.

`check_plugin_updates({pluginId?})`는 Git 저장소에 연결된 플러그인(전체 또는 하나)의 브랜치·태그가 가리키는 최신 커밋만 확인합니다. 아무것도 내려받거나 설치·활성화하지 않습니다. 결과는 플러그인별 연결 정보(`source`: 저장소·브랜치·설치 커밋·최신 커밋·확인 오류·`updateAvailable`)와 플러그인 화면 링크(`/#/extensions`)이며, 새 커밋이 있으면 상태가 `needs_human_review`, 없으면 `up_to_date`입니다. Git 업데이트는 관리자가 플러그인 관리의 **업데이트 검토**에서 검토하고 적용합니다. `list_plugin_drafts`의 설치 목록에도 연결된 플러그인의 `source`가 포함됩니다. 같은 제작 도구 범위(관리자 1:1 채팅, `configure`)에서만 제공합니다. [Git 저장소에서 설치·업데이트](PLUGINS.md#git-저장소에서-설치·업데이트)를 참고하세요.

## 채팅 프로젝트 파일 도구

작업 공간이 정해진 1:1·그룹 채팅(프로필의 프로젝트와 채팅에서 추가한 프로젝트)과 게시판 봇 호출(프로필의 프로젝트만)에는 Codex·Claude Code·Pi·직접 API LLM에 다음 도구가 직접 제공됩니다. 작업 공간이 없는 채팅과 외부 HTTP 키에는 노출하지 않습니다. 프로젝트가 둘 이상이면 각 도구가 `project`(이름 또는 ID)를 받아 서버가 확인한 연결 중 하나를 고르며, 모델이 계정이나 연결에 없는 프로젝트 ID로 접근 범위를 넓힐 수 없습니다. 쓰기 허용은 프로젝트마다 따로 검사합니다.

| 도구 | 역할 |
| --- | --- |
| `workspace_list` | 상대 경로 `target`의 관리 파일·폴더 목록, 페이지당 100개 |
| `workspace_read` | 최대 32개 텍스트 파일 읽기, 기본 파일당 128KB·합계 1MB, 리비전과 이어 읽기 위치 반환 |
| `workspace_search` | 이름·본문 검색, 페이지당 100개 항목의 앞 128KB. `nextOffset`·`partialFiles` 확인 |
| `workspace_apply` | 명시적 쓰기 연결에서 폴더 만들기·문서 작성·정확한 문장 교체·파일 이동. 최대 100개·요청 합계 8MB |

파일 인자는 `path` 대신 `target`을 사용합니다. 새 문서의 `expectedRevision`은 `null`, 기존 문서 변경은 읽기 결과의 리비전을 전달합니다. `requestId`는 동일 요청 재시도에 재사용하며 다른 작업에는 새 ID를 사용합니다. 배치는 첫 실패에서 멈추고 완료 항목을 반환합니다. 셸·명령·재귀 삭제는 제공하지 않습니다. 자세한 화면 사용법은 [파일 가이드](FILES.md#프로젝트-작업-공간)를 참고하세요.

### 완료 리소스 정리

연결된 프로젝트의 완료 자료는 `workspace_publish_resources`로 그룹 정리와 완료 문서·진행 목록 저장을 함께 요청할 수 있습니다. 파일 조회·편집, 이미지 조회·편집, 각 원본 종류의 조회 권한과 프로젝트 쓰기 연결이 필요합니다. 입력에는 두 문서의 현재 리비전, 진행 목록의 작업 ID와 재시도용 요청 ID를 포함합니다. 진행 목록은 items 배열의 id·target으로 해당 작업만 제거하며 목록 전체를 요청에 넣지 않습니다. 그룹 연결 후 문서 저장이 실패하면 목록은 남으므로 결과의 적용 항목과 최신 문서를 확인하세요. 그룹의 오디오·작업 문서 참조는 `list_group_resources`로 30개씩 조회합니다. 모델이 플러그인 서버 작업으로 제안한 완료 처리는 기존 앱 검토를 거칩니다.

## 다음 문서

- [프롬프트 관리](./PROMPTS_GUIDE.md)
- [이미지 생성 개요](./GENERATION_OVERVIEW.md)
- [ComfyUI 생성](./COMFYUI_GENERATION.md)
- [문제 해결](./TROUBLESHOOTING.md)

### 통합된 도구 이름 (2026-10-14)

중복 도구 4개를 아래 경로로 통합했습니다. 외부 MCP 호출과 개별 도구 허용 목록은 새 도구로 변경해야 합니다. 기존 허용 목록을 더 넓은 도구로 자동 치환하지 않으며, 통합 대상의 조회·편집 권한 검사는 그대로 유지합니다.

| 이전 도구 | 현재 호출 |
| --- | --- |
| `get_unclassified_prompts` | `get_prompts_in_group`에 `group_id: 0` |
| `create_prompt_group` | `batch_create_groups`에 `groups: [{ group_name, ... }]` |
| `assign_prompts_to_group` | `move_prompts_between_groups`에 `prompt_ids`, `target_group_id` (결과: `moved_count`, `fail_count`, `total`, 거부된 항목이 있으면 `first_error`) |
| `wait_sprite_job` | `get_sprite_job`에 `wait_seconds` (기존 기본 대기는 120초이므로 명시적으로 전달) |

`get_sprite_job`은 대기를 생략하면 즉시 상태를 반환합니다. 대기는 외부 MCP 최대 600초, 채팅 최대 30초입니다. 단건 그룹 생성 결과는 `results[0]`에서 확인합니다.
