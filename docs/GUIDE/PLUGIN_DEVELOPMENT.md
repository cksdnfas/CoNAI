# 플러그인 제작 가이드

확인: 2026-10-16, 현재 작업 트리 기준.

CoNAI의 화면·내부 자료·AI·백그라운드 작업을 연결하는 플러그인을 만드는 개발자와 AI를 위한 안내입니다. 이 문서는 Git으로 공유하며, 개인 플러그인 제작 중 추가한 **메인 앱의 공용 연결**도 여기에서 관리합니다. 현재 작업 트리의 연결이 과거 배포 버전에도 있다고 가정하지 말고 설치할 호스트의 구현을 확인하세요.

| 문서 | 역할 |
| --- | --- |
| [AI 개발 가이드](../../AGENTS.md) | 개발 정책과 필수 기준 |
| 이 문서 | 제작 순서, 연결 선택, 공용 확장 기록 |
| [플러그인 SDK 계약](../../plugins/README.md) | 메서드·입출력·제한·실행 경계의 상세 명세 |
| [개발 구조](../../DEVELOPMENT.md#선택-설치-확장) | 메인 코드 탐색 지도 |
| [선택 설치 확장](./PLUGINS.md) | 사용자의 설치·실행·설정 방법 |

## 1. 소스 위치와 구현 범위

| 대상 | 위치와 원칙 |
| --- | --- |
| 공개 플러그인·개발 예제 | `plugins/<id>/`. Git에 포함합니다. |
| 개인 플러그인 | `local-plugins/<id>/`. Git과 기본 Docker 빌드에서 제외합니다. |
| 개인 전용 렌더러·테스트·문서 | `local-plugins/` 아래에 별도로 보관합니다. 공개 코드·테스트가 이 파일을 요구하면 안 됩니다. |
| 공용 SDK·호스트 연결 | `plugins/sdk/`, `shared/`, `backend/`, `frontend/`의 기존 플러그인 경로를 확장합니다. Git에 포함하고 이 문서에 기록합니다. |

플러그인의 화면, 템플릿, 제작 규칙, 외부 엔진별 처리는 패키지에 둡니다. 메인 앱은 다른 플러그인도 재사용할 파일·미디어·AI·작업 연결과 기존 도메인 검증을 담당합니다. 필요하지 않은 범용 계층을 미리 만들지 않습니다.

기존 SDK와 네이티브 도구/API로 요청을 완성할 수 있는지 먼저 확인합니다. 연결이 없으면 필요한 공용 경로를 최소한으로 확장합니다. 플러그인 화면을 메인 React 번들에 직접 삽입하거나 플러그인별 별도 저장·LLM 실행 엔진을 만드는 방식은 피합니다.

## 2. 패키지 만들기

관리자는 앱의 **설정 → 플러그인 관리 → 새 플러그인**에서 SDK가 포함된 제작 초안을 만들거나, 설치된 플러그인의 **소스 수정**에서 패키지를 복사할 수 있습니다. 소스 저장·자산 업로드 후 **검증 및 설치 검토**로 정확한 리비전의 변경 파일을 확인하고 적용합니다. 초안과 설치된 패키지 모두 **ZIP 내보내기**를 지원하며 전용 데이터·계정별 설정은 제외합니다. 앱 안의 제작은 아래 로컬 빌드와 같은 manifest·설치 검증기를 사용하며 외부 패키지 관리자나 셸을 실행하지 않습니다.

채팅은 관리자 1:1 대화의 `configure` 범위에서 `list_plugin_drafts` → `create_plugin_draft` → `read_plugin_draft` / `edit_plugin_draft` → `prepare_plugin_install`을 사용합니다. 생성과 변경에는 안정된 `requestId`, 변경과 검토에는 현재 `revision`을 전달합니다. 초안 저장은 실행 코드 적용이 아니며, 설치 준비 결과는 `needs_human_review`와 관리 화면 링크입니다. 실제 설치·활성화를 완료했다고 보고하면 안 됩니다. 새 기능의 페이지 작업과 SDK 핸들러를 함께 작성하고, 이 가이드는 `get_app_guide(topic: "PLUGIN_DEVELOPMENT")`로 필요한 절만 읽습니다.

작업과 가까운 실행 예제부터 읽으세요.

| 예제 | 참고할 기능 |
| --- | --- |
| [text-editor](../../plugins/text-editor/plugin.json) | 파일 읽기, 초안, 페이지 어시스턴트, 저장 검토 |
| [app-workbench](../../plugins/app-workbench/README.md) | 기존 앱 도구, 화면 없는 서버 작업 |
| [chat-instructions](../../plugins/chat-instructions/server.mjs) | Node 서버 모듈, 전용 DB, 훅, MCP 도구 등록 |
| [generation-helper](../../plugins/generation-helper/plugin.json) | 기존 화면의 레이아웃 블록·생성 버튼과 큐 이벤트 |

패키지 루트에는 `plugin.json`, 진입 HTML, 외부 JS/CSS 파일을 둡니다. 서버 처리가 필요하면 manifest에 `"server": { "entry": "server.mjs" }`를 선언하고 `activate(conai)`를 내보냅니다. 페이지 스크립트는 `connectPlugin(handlers)`로 연결하고 공용 `conai-plugin.css`와 `--conai-*` 테마 변수를 사용합니다. 한국어 UI 문구는 반말로 작성합니다.

Manifest의 `id`와 페이지 ID는 안정적으로 유지하고, 업데이트할 때 `version`을 올립니다. 페이지 작업은 `<pluginId>.<action>` ID, 설명, 입력 스키마와 `tier: 'view' | 'draft' | 'direct' | 'commit'`을 등록합니다. 작업 설명은 작업마다 1,500자까지입니다(manifest의 플러그인 설명은 1,000자). 페이지를 연결한 채팅이 작업 목록과 함께 읽는 글이므로 다른 작업 설명에 있는 내용은 되풀이하지 않고 그 작업을 가리킵니다. 조회·초안은 `effect: 'draft'`, 즉시 실행·검토 후 저장은 `effect: 'save'`입니다. `direct`는 현재 화면 리비전을 확인하고 바로 실행하며 `commit`은 검토 카드를 사용합니다. 등급은 어시스턴트 경로에만 적용되고 핸들러 안의 SDK 앱 호출은 화면 조작처럼 바로 실행되므로, 사람 승인이 필요한 저장·출력·비용 작업은 `commit`으로 선언합니다(4절 참고). 작업을 추가할 때 본체 허용 목록을 수정하지 않습니다. `pages[].actions`의 스키마는 **CoNAI 페이지 스키마**입니다. 정수는 `{ "type": "number", "integer": true }`로 표현합니다. 서버의 `conai.tools.register`가 받는 JSON Schema와 혼동하지 마세요. 실제 검증기는 [chatPageAction.ts](../../shared/src/utils/chatPageAction.ts)에 있습니다. 채팅의 페이지 작업은 [chatPageBridge.ts](../../backend/src/services/codex-chat/chatPageBridge.ts)가 페이지의 응답을 20초 기다리므로 핸들러는 그 안에 끝나야 합니다. 오래 걸리는 작업은 시작과 대기를 나누고 대기 호출마다 15초 안쪽으로 끊어 다시 부르게 하세요.

저장소 루트에서 패키지를 만듭니다.

```sh
# 공개 예제
node scripts/build-plugin.mjs text-editor
# 개인 플러그인: local-plugins/my-plugin/
node scripts/build-plugin.mjs --local my-plugin
```

출력은 각각 `build-output/plugins/`, `build-output/local-plugins/`입니다. 빌드 스크립트가 SDK JS/CSS를 함께 넣습니다. 현재 스크립트는 패키지 폴더에서 Markdown만 제외하므로(manifest `skills`로 선언한 스킬 폴더 안의 Markdown은 남김) `node_modules`, 테스트, 실행 바이너리, Docker 빌드 문맥은 ZIP 대상 폴더 밖에 두세요. ZIP은 압축 8MiB·해제 16MiB·개별 파일 4MiB·256개 항목 제한이 있으며 패키지 관리자 설치 훅은 실행하지 않습니다. 상세 허용 형식은 [Package contract](../../plugins/README.md#package-contract)를 따릅니다.

관리자가 **설정 → 플러그인**에서 ZIP을 설치·활성화한 뒤 상단 **확장** 메뉴의 **플러그인**에서 실행합니다. 기존 ID에 업로드하면 업데이트되며 데이터가 유지됩니다. 제거는 전용 데이터도 삭제하므로 업데이트 전에 제거하지 않습니다. 메인 연결도 바꿨다면 호스트 빌드·재시작과 플러그인 ZIP 업데이트를 함께 안내하세요.

공개 Git 저장소로 배포하면 관리자가 **Git에서 설치**로 설치하고 **업데이트 확인**으로 새 커밋을 검토해 반영할 수 있습니다([사용 흐름](./PLUGINS.md#git-저장소에서-설치업데이트)). 저장소에는 `plugin.json`이 있는 플러그인 폴더를 둡니다. 저장소 루트도, `plugins/<id>/` 같은 하위 폴더도 되며 관리자가 설치할 때 그 경로를 입력합니다. 호스트는 로컬 빌드 스크립트와 같은 규칙으로 패키지를 만듭니다. 폴더 아래 파일만 넣고 점으로 시작하는 파일·폴더, Markdown, 패키지 허용 형식이 아닌 파일은 제외하며(검토 화면에 표시) 호스트의 SDK `conai-plugin.js`/`conai-plugin.css`를 넣습니다. 저장소의 SDK 사본은 무시하므로 커밋하지 않아도 됩니다. 링크(symlink)와 경로 탈출은 거절합니다. 빌드 단계를 실행하지 않으므로 번들된 실행 파일을 커밋하고, 업데이트마다 `version`을 올립니다. 태그로 배포하면 관리자가 특정 태그를 고정해 설치할 수 있습니다.

### 화면 스타일과 공용 UI

플러그인 화면은 앱 페이지 툴바 아래, 앱 본문 여백 안쪽에 본문 너비로 놓인 iframe입니다. 공용 `conai-plugin.css`는 테마 변수와 기본 요소뿐 아니라 메인 앱 공용 컴포넌트와 같은 모양의 클래스를 제공합니다. 화면마다 레이아웃·여백·위젯을 새로 만들면 글자가 배경 가장자리에 붙고 플러그인마다 모양이 달라지므로 아래 순서를 지킵니다.

- **링크 순서**: `<link rel="stylesheet" href="conai-plugin.css">`를 먼저, 플러그인 `style.css`를 그다음에 둡니다. 빌드 스크립트가 넣는 SDK 사본을 수정하지 않습니다. 설치된 플러그인은 다시 빌드해 올릴 때까지 패키지에 들어 있던 사본을 계속 사용합니다.
- **SDK 클래스 먼저**: 탭·세그먼트·필터 칩·검색창·아이콘 버튼·목록 행·미디어 카드·키-값 목록·빈 상태·서랍·대화상자는 SDK 클래스를 사용합니다. 플러그인 CSS에는 배치(그리드·너비·순서·반응형 이동)와 그 플러그인에만 있는 요소(플레이어, 타임라인 등)만 씁니다. 클래스 목록은 [SDK CSS class reference](../../plugins/README.md#sdk-css-class-reference)에 있습니다.
- **토큰**: 색은 `--conai-*` 테마 변수, 간격과 크기는 `--conai-edge`(프레임 가장자리의 포커스 링 공간), `--conai-gutter`(본문 창과 열 구분선 사이, 32px·1200px 미만 24px), `--conai-sidebar-width`(232px), `--conai-sidebar-pad-x`·`--conai-sidebar-pad-top`, `--conai-toolbar-height`(56px), `--conai-control-height`·`--conai-field-height`·`--conai-row-height`, `--conai-text-inset`(배경이 생기는 요소의 최소 글자 여백)을 사용합니다. 너비가 다른 열은 `--conai-sidebar-width`만 바꿉니다.
- **여백 불변 조건**: hover·active·선택·채움·표면처럼 배경이 생길 수 있는 요소는 그 배경이 닿는 모든 쪽에 글자 여백을 둡니다. 평면 미디어 카드(`.conai-media-card`)는 어떤 상태에서도 배경을 갖지 않습니다. 선택은 미디어의 링으로 표시하고 캡션은 미디어 가장자리에 맞춰 일정한 간격 아래에 둡니다. 배경이 필요한 카드는 `.boxed`를 씁니다. 상태 클래스(`.active` 등)는 해당 컴포넌트 클래스 안에서만 모양이 생기며 SDK에는 임의의 `button.active` 모양이 없습니다.
- **두 번째 여백 금지**: 호스트가 이미 본문 여백을 둡니다. `body { padding: 16px }` 같은 임의의 루트 여백을 더하지 말고 문서형 화면은 `.conai-page`(작은 내장 패널은 `.conai-page.compact`), 전체 높이 도구는 `.conai-app`을 루트에 둡니다. 본문 창은 열 구분선과 만나는 쪽에만 `--conai-gutter`를 받습니다.
- **컴포넌트 여백을 다시 정하지 않음**: SDK 컴포넌트의 padding·높이·배경을 덮어쓰지 않습니다. 크기와 위치는 배치 규칙으로 정하고, 맞는 컴포넌트가 없으면 같은 불변 조건을 지키는 플러그인 전용 클래스를 만듭니다. 여러 플러그인에 필요한 모양이면 SDK에 추가하고 SDK 계약 문서를 함께 갱신합니다.
- **글자는 필요한 만큼만**: 제목·섹션·설정·버튼·빈 상태 아래에 설명 문장을 붙이지 않습니다. 라벨이 설명이며, 문장이 필요한 라벨은 라벨을 고칩니다. 보이는 문장은 그것 없이는 올바르게 조작할 수 없을 때만 씁니다: 되돌릴 수 없는 결과·비용·보안, 오류나 막힌 상태와 그 이유, 저장을 막는 검증, 진행률과 개수, 다른 앱에서 해야 하는 설정 단계. 기능 소개와 사용법 안내 문장은 넣지 않습니다. 기준은 메인 앱의 [Helper text](../../frontend/DESIGN_PRESET.md#helper-text)와 같습니다.
- **한 정보는 한 번만**: 상태는 배지 하나 또는 문장 하나로 표시합니다. 정상 상태는 배지(`통과`, `연결됨`)만 두고 같은 뜻의 문장을 덧붙이지 않습니다. 문장은 문제가 있을 때 무엇이 왜 막혔는지에만 씁니다. 호스트 툴바가 페이지 제목을 이미 보여 주므로 전체 페이지의 `.conai-header`에 같은 제목(`.conai-title`)을 다시 두지 않습니다. 페이지·탭·대화상자 제목을 그 안에서 다시 제목으로 쓰지 않고, 창을 여는 버튼의 이름을 창 안에서 다시 설명하지 않습니다. 같은 값(개수·이름·상태)을 헤더·사이드바·본문에 중복해 두지 않습니다.
- **버튼 배치**: 나란히 놓이는 버튼은 한 줄(`.toolbar`, 대화상자는 `.conai-dialog-foot`)에 간격을 두고 둡니다. 가로 공간이 있는데 세로로 쌓거나 버튼끼리 붙이지 않습니다. 한 영역의 주 동작(`.primary`)은 하나입니다.
- **대화상자 구조**: `dialog` 안은 제목(`h2`) 하나, 입력, 마지막 줄의 `.conai-dialog-foot` 순서입니다. 푸터 오른쪽에 취소(`.ghost`)와 동사형 주 동작(`만들기`·`가져오기`·`저장`)을 둡니다. 닫기만 있는 창은 푸터에 `닫기` 하나를 둡니다. 항목 하나를 고르면 끝나는 창은 주 동작 버튼 없이 항목 선택으로 끝냅니다.
- **앱 안의 자료는 고르게 합니다**: 라이브러리 이미지·영상은 호스트 선택 창([공용 연결 목록](#현재-공용-연결-목록))으로 고르게 하고 해시·ID·경로를 입력하게 하지 않습니다. 목록에는 썸네일과 이름을 보여 주고 해시 같은 내부 식별자를 이름으로 쓰지 않습니다.

| 메인 앱 컴포넌트 | SDK 클래스 |
| --- | --- |
| `PageToolbar` | `.conai-header`(제목 `.conai-title`, 오른쪽 정렬 `.conai-spacer`) |
| `PageWithSidebar` | `.conai-app` > `.conai-split` > `.conai-sidebar`(오른쪽 열은 `.end`) + `.conai-pane` |
| `SidebarNav` / `SidebarItem` | `.conai-nav` > `.conai-nav-item`(현재 행 `.active` 또는 `aria-current`) |
| `RowGroup` 제목 / overline 라벨 | `.conai-group-head` / `.conai-overline` |
| `TextTabs` | `.conai-tabs` |
| `SegmentedControl` | `.conai-segmented` |
| `ToggleChip` | `.conai-chips` > `.conai-chip` |
| `SearchField` | `label.conai-search` > `input[type=search]` |
| `IconButton`(ghost / overlay) | `.conai-icon-button`(`.sm`, `.overlay`) |
| `Badge variant="overlay"` | `.conai-overlay-badge`(`.tl` `.tr` `.bl` `.br`, `.xs`), 사진 위 이름은 `.conai-overlay-caption` |
| 미디어 타일 / `Panel` 상호작용 카드 | `.conai-media-card` > `.conai-media` + `.conai-media-body`, 표면 카드는 `.boxed` |
| `ListRow` / `ResourceRow` | `.conai-list` > `.conai-list-row`(`.conai-row-main` > `.conai-row-title` + `.conai-row-meta`) |
| `EmptyState` | `.conai-empty` |
| `BottomDrawerSheet` / 떠 있는 서랍 | `.conai-drawer` + `.conai-backdrop` |
| `Modal` / `EditorFooter` | `dialog` 기본 스타일 / `.conai-dialog-foot` |

새 플러그인 화면을 마치기 전에 확인합니다.

1. 루트가 `.conai-page` 또는 `.conai-app`이고 임의의 루트 padding이 없다.
2. 앱에 있는 위젯을 직접 만들지 않고 SDK 클래스를 썼다.
3. hover·선택·채움 상태에서 글자가 배경 가장자리에 붙지 않는다. 사진 위 배지·캡션도 같다.
4. 평면 카드가 선택·hover 상태에서 배경을 갖지 않는다.
5. 데스크톱(1200px 이상)과 좁은 화면(900px 미만)에서, 열이 있는 화면은 중간 너비(900–1199px)에서도 열고 서랍·대화상자까지 확인했다.
6. 보이는 설명 문장은 위 조건에 해당하는 것만 남았고, 같은 상태·이름·값이 두 번 표시되지 않는다.
7. 나란한 버튼이 한 줄에 간격을 두고 놓였고, 대화상자가 제목·입력·`.conai-dialog-foot` 순서다.
8. 앱 안의 자료를 해시·ID 입력으로 받지 않는다.

## 3. 필요한 연결 선택하기

브라우저의 `api`와 서버 모듈의 `conai`는 서로 다른 실행 문맥입니다.

서버 모듈의 `conai.*` 호출이 실패하면 호스트 메시지를 담은 `Error`로 거절됩니다. 숫자 `status`가 붙을 수 있습니다. 모델 작업 없이 접수 단계에서 거절된 경우는 400(잘못된 입력)·403·404·409(버전 변경)·413(문맥 초과)·429(혼잡)입니다. 408은 접수된 호출이 시간을 넘긴 것이라 모델 작업이 이미 쓰였을 수 있습니다. 접수된 호출 안에서 모델·엔진이 실패하면 `status`가 없거나 공급자 상태가 붙습니다. 재시도와 비용 환불은 이 구분으로 판단하세요.

| 필요 | 우선 사용할 연결 |
| --- | --- |
| 현재 화면을 AI가 조회·선택·편집 | manifest의 페이지 작업 + `connectPlugin(handlers)` + `api.publish` |
| 기존 앱 도구 실행 | 브라우저 `api.app.tools/call/run`, 서버 `conai.tools.list/call` |
| 기존 HTTP 기능·업로드·스트리밍 | 브라우저 `api.app.fetch`, 다운로드는 `api.app.download` |
| 파일·연결 프로젝트 편집 | `files.*`, `workspace.*`, 기존 파일/프로젝트 도구와 리비전 검사 |
| 작은 설정·변경 이벤트·이동 | `api.storage`, `api.events`, `api.navigation`(`open`은 떠나는 플러그인 주소를 이동 상태 `sourcePath`로 남겨, 그렇게 연 이미지 상세를 닫으면 홈이 아니라 그 플러그인 페이지로 돌아옴. 구현 `plugin-page.tsx`, `image-source-navigation.ts`) |
| 사용자가 라이브러리 이미지·영상 선택 | `api.pickMedia({kind?:'image'\|'video'\|'all', max?:number, title?:string})`; 선택 참조 배열, 창 취소는 `[]` |
| 모델의 단일 답변 | `api.llm` 또는 `conai.llm`의 기본 `text` 모드 |
| 대화방 없이 프로필의 판단 모델·프리셋 사용 | `llm.decide`(직접 질문), `llm.judgeTurn`(프리셋의 before/after 항목) |
| 프로필 설정·성격·로어북 조회 | `llm.profiles()`의 `details`(관리자는 저장된 설정 전체, 그 밖의 계정은 일반 프로필 목록과 같은 공개 보기이며 이미지 해시·크롭은 읽기 권한이 있을 때만; 이미지 바이트·라이브러리 연결 상세 제외), 외형 출처 `character: {settingId, synced} \| null`, `loreSelectionLimit`; `llm.profile({profileId})`는 로어북 항목·판단 프리셋도 반환(관리자가 아니면 일반 API처럼 전역 로어북 항목은 빈 배열, 판단 프리셋과 `judge`는 id·이름만) |
| 프로필 폴더별 선택 | `llm.profiles()`/`llm.profile()`의 선택적 `folderId`, `folderPath: {id,name}[]`, `sortOrder`; `pluginLlm.ts`는 사용 권한으로 거른 뒤 경로를 일괄 계산하며 숨겨진 형제 폴더는 노출하지 않음. 이전 호스트에서는 누락을 최상위로 취급 |
| 프로필 폴더 변경 제안 | `manage_chat_profile_folders`의 목록만 즉시 조회. 생성·이름 변경·이동·삭제는 `profile_folder` 카드이며 `/api/chat-proposals/:id/apply`가 관리자·대화 소유권·현재 대상 스냅샷을 확인한 뒤 변경과 영수증을 원자 저장. 연결 페이지 없이 승인 가능하고 중복/오래된 승인은 거부. 프로필 이동은 대상 끝에 추가 |
| AI가 도구를 골라 실제 작업 | 같은 LLM API의 `mode: 'profile'` |
| 플러그인 고유 서버 기능을 AI/MCP에 노출 | `conai.tools.register`; 등록 이름은 `p_<pluginId>_<name>` 형식이며 pluginId의 `-`를 `_`로 변환 |
| 오래 걸리는 처리 | `conai.onJob` + `conai.jobs.start/get/cancel` |
| 처리에 내부 원본 사용·결과 등록 | 서버 `conai.media.resolve/save`; 화면 재생은 `api.media.open`, `files.media`, `workspace.media` |
| 채팅 생성 프리셋·가이드 스킬 섹션 조회 | 서버 `conai.generationPresets.list()/get(id)`(관리자만, 모듈 그래프 프리셋은 빠짐), `conai.skills.section({skillId,path})`(모든 계정, 현재 본문), `conai.skills.list()`(관리자만, 연결 가능한 섹션·그룹); 화면은 자기 `api.server`로 사용 |
| 페이지가 만든 HTML을 렌더 없이 바로 재생 | `api.preview.open/update`; 소재 참조와 패키지 파일을 경로에 연결해 화면 안 iframe으로 표시 |

`serverActions`는 manifest에서 기존 앱 도구에 입력을 연결하는 계약입니다. `conai.tools.register`는 실행 중인 서버 모듈의 함수를 도구로 등록합니다. 등록 시점과 입력 계약이 다르므로 서로 대체 가능한 선언으로 가정하지 마세요.

설치된 화면은 앱과 같은 origin의 신뢰된 iframe입니다. 직접 앱 API 요청, 외부 CDN·네트워크, worker, localStorage/IndexedDB 등 일반 브라우저 기능을 사용할 수 있습니다. `api.app.fetch`와 서버 `conai.app.fetch`도 모든 `/api` 경로를 현재 계정 권한으로 호출합니다. 새 기능마다 본체 경로 목록을 패치할 필요가 없습니다. 일반 기능 헤더도 전달하지만 계정 인증·origin·프록시 헤더는 호스트가 관리합니다. 브라우저 자체 CORS 정책은 그대로입니다. 출처가 불명확한 HTML이나 모델 출력은 별도 `api.preview` 격리 문서로 표시하세요. 상세 경계는 [Browser boundary](../../plugins/README.md#browser-boundary)를 참고하세요.

## 4. AI가 실제 기능을 사용할 수 있게 만들기

### 무상태 텍스트 문맥 예산과 실패 진단

페이지 `api.llm.measure`와 서버 `conai.llm.measure`는 `{profileId,message,history?,userName?,useLorebooks?,maxTokens?,structuredOutput?,translation?,model?:'chat'|'judge'}`를 받습니다. `start` 텍스트 입력과 같은 엄격 검증·계정/프로필 권한이며 `requestId`·`mode`·`research`·`timeoutMs`는 받지 않습니다. 모델 호출·작업 생성 없이 동기 계산하고 SDK에서는 브리지 응답을 기다립니다. 반환은 `{inputTokens,outputReserve,contextTokens:number|null,available:number|null,engine:'api'|'claude-code'|'codex',estimator:'tokenizer'|'heuristic'}`입니다. 현재는 네이티브 휴리스틱 추정기를 재사용합니다. 캐릭터·예시·로어·작성자 메모·JSON 안내·표시 블록 제외 및 Codex 최종 프롬프트를 포함하며 일반 요청은 `available = contextTokens - outputReserve - inputTokens`입니다. `translation.only`는 청크별 입력과 출력 예약의 최댓값을 각각 보고합니다. 청크의 출력 예약은 맞춰진 출력 상한이며, 상한이 없으면 번역 계획의 추정 예약을 씁니다. `available`은 각 청크의 `contextTokens - chunk.inputTokens - chunkReserve` 중 최솟값입니다. 최대 입력과 최대 예약이 서로 다른 청크에 속할 수 있어 일반 요청의 등식은 적용되지 않습니다.

`profiles().context`는 대화 대상의 `{contextTokens:number|null,maxOutputTokens:number|null}`입니다. API LLM 프로필(직접·Pi)은 편집기의 **최대 컨텍스트**와 만료되지 않은 서버 탐색/거절 학습값 중 작은 값을 쓰며 하나만 알면 그것을 씁니다. 채팅·Pi 세션과 같은 기준입니다. Claude/Codex 문맥은 `null`이며 엔진 변경 전 숨겨진 값으로 거절하지 않습니다. 조회 때 네트워크 탐색은 하지 않습니다. 판단·번역 행은 해당 대상 캐시를 씁니다. **출력과 시간은 프로필/연결 설정 그대로**이며 명시적 `maxTokens`는 기존 상한을 낮추기만 합니다. 설정/요청 상한이 없으면 제공자에 보내지 않습니다. 2048은 측정용으로만 쓰고 전송/거절 근거로 쓰지 않습니다. Codex에는 출력 강제가 없어 `maxOutputTokens:null`입니다.

새 텍스트 `start`(판단 모델 포함)의 입장 예약 M은 프로필 출력 상한이 있으면 `min(유효 maxTokens, 256)`, 없으면 0입니다. 큰 출력 천장 전체를 반드시 생성할 양으로 예약하지 않습니다. 입력+이 작은 예약이 알려진 문맥을 넘으면 작업/제공자 호출 전에 **413** `문맥이 모델 한도를 넘었어 (입력 약 N + 출력 M > 한도 L 토큰). 입력을 줄여줘.`로 거절합니다. 측정 결과 `available` 음수만으로 거절하지 않으며 실제 제공자 문맥 거절도 안전 분류로 413을 반환합니다. 미확인 문맥은 진행하고 기존 요청 ID는 먼저 복구합니다. 로어 읽기/추정은 SQLite 쓰기 트랜잭션 밖에서 실행하고 대기 뒤 프로필/대상/로어를 다시 확인합니다. 텍스트는 무상태/호스트 압축 없음이며 Pi도 직접 API completion입니다. Codex는 이미지 인자가 `-`를 삼키지 않도록 `exec … -- -`와 stdin을 사용하고 명시적 시간만 전달합니다.

구조화 번역은 **호출당 128개 이하**로 알려진 번역 문맥에 맞춰 순차 청크로 나눕니다. 문맥/출력 상한을 모르면 128개 이하는 한 요청을 유지합니다. 네이티브 추정치 2배 여유는 계획용이지 제공자 상한이 아니며 긴 단일 문자열을 이 여유만으로 거절하지 않습니다. 실제 문맥 초과·청크 실패·비정상 증폭(번역값이 `max(4000, 원문 길이×4)` 초과)은 원 답변을 보존해 `translation.status:'failed'`로 반환합니다. 길이를 잘라 반환하지 않습니다. 플러그인에는 90초 번역 제한을 추가하지 않고 명시적 남은 요청 시간/연결 설정을 따릅니다. 네이티브 호출은 전체 청크 합계가 아닌 호출별 기존 제한을 유지합니다.

플러그인 전용 메시지/이력/JSON 안내/판단 본문 길이 상한은 없습니다. **전체 요청 본문은 호스트 HTTP 정책(기본 5 MiB, `JSON_BODY_LIMIT_MB` 설정)**을 따르고 서버 워커 LLM도 같은 직렬화 본문 한도를 검사합니다. 실제 문맥은 프로필로 판단합니다. **인스턴스 실행 4개 + 플러그인당 대기 64개/대기 입력 합계 64 MiB**로 메모리·CLI를 보호하며 초과는 429 busy입니다. 실행 중인 요청은 대기 한도에서 빠지고 입력 맵에는 입력/측정치만 둡니다. 결과는 전부 반환하고 `truncated`는 length 종료만 뜻합니다. 64 KiB 초과 결과는 비공개 파일(8 MiB 자원 보호)로 같은 모양을 보존하며 누락/손상 파일의 get/cancel/재조회는 410입니다. 일반 `/api/jobs` 목록/단건/취소는 `result:null` 요약만 반환해 프로필/조사 권한 검사를 우회하지 않습니다. 완료 충돌/오류의 고아 파일도 정리합니다. 24시간 멱등, 권한/digest/취소 재검사, 같은 방 쓰기 잠금, 경로 안전성, 크래시 루프 보호는 유지합니다.

실패는 기존 네이티브 연결 분류를 재사용해 고정 접두사로 구분합니다: `문맥이 모델 한도를 넘었어`, `출력 토큰 한도에서 답변이 잘렸어`, `요청 제한 시간을 넘었어`(플러그인 답변/판단·제공자 요청·유휴·CLI 구분), `모델 요청 한도에 걸렸어`(402/429), `모델 인증·권한이 거부됐어`(401/403), `모델·연결을 사용할 수 없어`, `모델 제공자 요청이 실패했어`(HTTP 상태), `모델 실행기가 실패했어`(노출된 종료 코드), `모델 서버에 연결하지 못했어`, `요청이 취소됐어`, `모델 응답을 처리하지 못했어`. 판단도 같은 안전 분류를 사용하고 불완전 답변은 `판단 답변이 불완전해`로 표시합니다. 제공자 본문·URL·키·모델 출력은 숨기고 알려진 진단 문구 또는 표준 HTTP 사유만 200자 이내로 공개합니다. Codex stderr는 첫 줄의 안전 문구만, Claude는 기존 전송층에서 종료 코드/stderr를 노출하지 않아 세부 정보가 없습니다. 기존 권한 회수 오류와 작업 취소 상태는 유지합니다.

새 호스트·SDK와 `llm.measure` 기능이 필요합니다(서버는 함수 존재 확인). 승인·리비전·자동 재시도·별도 동시성 풀은 추가하지 않습니다. 회귀는 `backend/test/plugin-server.test.ts`(측정/413/안전 오류), `backend/test/chat-translation.test.ts`(청크/실패), `backend/test/workflow-llm-nodes.test.ts`(Codex argv), 기존 판단 테스트와 양쪽 타입 검사/페이지 브리지 lint로 확인합니다. 측정은 토크나이저 보장이 아니고 미확인 문맥/Codex 출력 강제는 미지원입니다.

화면의 **조회 → 대상 선택 → 입력/편집 → 실행 → 결과 확인**을 같은 도메인 처리에 연결합니다. 페이지 제목이나 이동 링크만 제공한 상태를 AI 지원 완료로 기록하지 않습니다.

- 화면 상태에는 안정된 대상 ID, 현재 리비전, `dirty`, 필요한 발췌·작업 ID만 제공합니다. 원문 전체·바이너리·비밀값·인증 URL을 반복 전송하지 않습니다.
- 조회는 `view`, 화면 안의 되돌릴 수 있는 초안 변경은 `draft`로 선언합니다. 핸들러가 저장·출력·외부 비용처럼 화면 밖에 남는 변경을 하면 `commit`(`effect: 'save'`)으로 선언합니다. 어시스턴트는 `page_act` 대신 `propose_page_action`으로 검토 카드를 만들고, 사람이 채팅에서 적용하면 연결된 화면에서 같은 핸들러가 실행됩니다. 현재 화면 리비전 확인 후 바로 실행해도 되는 변경만 `direct`로 선언합니다. 등급은 어시스턴트 경로에만 적용됩니다. 사람이 화면 버튼으로 같은 함수를 부르면 추가 승인 없이 실행되고, 핸들러 안의 `api.app.call/run`도 현재 계정 권한으로 바로 실행되므로 `draft`·`direct` 핸들러가 앱 호출로 저장하면 검토 없이 저장됩니다. 명시적 `files.proposeWrite`·`workspace.propose*`는 그대로 검토를 거칩니다. 예: HyperFrames의 `hyperframes.save`·`copy`·`render`는 `commit`입니다.
- UI와 도구가 같은 함수·검증을 호출하게 합니다. 서버 도구에는 실제 입력 검증과 계정 권한 확인이 필요합니다. `scope` 선언만으로 인자·소유권 검증이 끝나지 않습니다.
- 화면 없이 실행할 기능은 서버 도구와 상태 조회를 제공합니다. 브라우저 작업에는 현재 페이지 연결이 필요하다는 점을 명시합니다.
- `mode: 'profile'`은 기존 채팅 엔진·도구 카탈로그·프로필 권한·검토를 사용합니다. 별도 에이전트 루프를 만들지 말고 `profileRun`의 실제 도구 결과와 작업 상태로 성공을 판단합니다.
- 거절한 일반 프로필 발화를 방 문맥에서 빼려면 페이지 `api.llm.discard({jobId})` 또는 서버 `conai.llm.discard({jobId})`를 사용합니다. `pluginLlm.ts`의 공용 dispatcher가 동일 플러그인·계정의 terminal 작업, non-research `profileRun`, 기존 `delivery.messageId` 영수증을 확인합니다. `pluginProfileRun.ts`는 `forgetRooms`와 같은 정규 방 namespace/소유권 검사와 실행 잠금을 사용하고, native `CodexChatService.deleteMessages`/`CodexChatStore.deleteMessages`로 그 입력과 `profileRun.messageIds`만 삭제합니다. 실행 중/잠금 보유는 409, 다른/연결 해제/재생성된 방은 404이며 재호출은 `{jobId,deleted:0}`입니다. 다른 발화·방은 남기고 제안/첨부/답변 메타데이터·영향받은 요약과 세션 기억을 정리하지만 이미 저장한 로어/파일/생성물 등 도구 효과를 되돌리지는 않습니다. 호스트/공유 타입과 양쪽 SDK 업데이트 및 페이지 feature `llm.discard`가 필요하며, 구형 결과에 영수증이 없으면 추측하지 않고 거부합니다. `plugin-server.test.ts`가 소유권·terminal·잠금·정확 삭제를, page SDK 테스트가 요청 전달을 검증합니다.
- 일반 profile 실행의 `pluginTools?: string[]`는 호출 플러그인의 등록된 **로컬 도구 이름** 중 이번 실행에만 추가할 목록입니다(기본 없음, 중복/미등록 거부). 네이티브 프로필 허용 목록·계정 권한·검토는 유지하고 도구가 꺼진 프로필에 작업/선택 도구를 함께 열지 않습니다. 같은 플러그인의 도구 핸들러에는 호스트가 `context.run:{requestId,profileId,threadId}`를 전달합니다. 활성 요청·계정·도메인 리비전·멱등 기록을 검사하고 프롬프트의 비밀 토큰을 권한으로 사용하지 마세요.
- 명시한 `pluginTools`는 `backend/src/mcp/toolCatalog.ts`에서 전체 입력 스키마를 첫 모델 요청부터 직접 제공합니다. 다른 도구는 기존 지연 카탈로그를 유지하고 실행 종료 시 임시 grant도 사라집니다. SDK 변경은 필요 없으며 업데이트된 호스트가 필요합니다. `chat-tool-catalog.test.ts`와 `plugin-server.test.ts`가 스키마 노출·실제 실행·권한 경계를 검증합니다.
- `roomKey?: string`(ASCII 영숫자/`_ . : -`, 공백 없이 1–100자)은 플러그인·프로필 ID에 결합하는 계정 소유 방 키입니다. 생략하면 기본 방을 재사용합니다. 별도 도메인 인스턴스는 다른 키를, 초기화/삭제 후 재생성에는 새 세대 키를 사용하세요. 같은 계정/플러그인/프로필/roomKey 요청은 **전역 실행 4슬롯을 얻기 전에** FIFO로 기다리며 취소·명시 기한을 지킵니다. `pluginTools`/`roomKey`는 text·measure·research에 사용할 수 없습니다. SDK 전달 방식은 같고 호스트/공유 타입 업데이트가 필요합니다.
- `api.llm.room`/`conai.llm.room({profileId,roomKey?,roomTitle?})`는 실행 잠금을 기다리지 않고 조회하며 생성만 짧게 직렬화합니다. `{threadId}`가 바뀌면 초기 요약/로어를 준비하세요. `start.expectedThreadId`가 있으면 조회만 하고, 삭제/연결 해제된 방을 재생성하지 않습니다. `roomTitle`은 roomKey와 함께 받는 1–60자 표시용 접미사이며 생성 제목에 사용하고 기존 제목은 보존합니다.
- `forgetRooms({roomKey})`는 같은 계정·플러그인·정확한 키만 정리해 `{rooms:[{threadId,status:'deleted'|'unlinked'}]}`를 반환합니다. 모든 user 메시지가 plugin wake인 방만 공용 네이티브 삭제 서비스로 지우며 자체 로어북/외관도 정리합니다(로어 병합·자동 백업 없음). 사람이 쓴 메시지가 있으면 연결만 해제하고 일반 채팅/로어/외관을 보존합니다. 실행 잠금에 진입한 작업·생성 중·네이티브 답변 중에는 409이므로 먼저 취소한 job을 bounded get/wait로 terminal까지 확인하세요. 아직 잠금 전인 단순 접수 작업은 검사 대상이 아니며 expectedThreadId가 방 재생성을 막습니다. 다른 계정/플러그인/research/일반 사용자 방은 대상이 아닙니다. SDK 두 표면·기능 표식·공유 타입/호스트 업데이트가 필요합니다.
- 완료되고 취소되지 않은 첫 답변만 후속 단계로 넘어가 전역 슬롯을 반환합니다. 후속 호출은 일반 채팅 연결 제한을 사용합니다. 취소 시 방 잠금은 그 순간 캡처한 준비/답변/명령 Promise만 기다리며 나중에 시작한 다른 작업 때문에 취소가 연장되지 않습니다. 새 실행은 별도로 현재 방의 완료를 취소 가능하게 기다립니다.
- 실패한 headless 후속 메시지를 저장하지 않는 엔진은 `profileRun.followUpFailed:true`로 실패를 알립니다. 플러그인 drain은 이 경우 같은 첫 답변을 재판단해 무한 재시도하지 않습니다. 일반 채팅 예약 동작은 바꾸지 않습니다.
- 지원 엔진의 후속 답변은 같은 실행에서 기다립니다. 완료된 첫 답변은 후속 실패로 버리지 않고 완료된 말만 합치며 실패한 저장 메시지는 `incompleteMessageIds`로 구분합니다. 후속 단계의 플러그인 기한 만료는 `followUpFailed/followUpTimedOut:true`와 완료된 말을 반환합니다. 첫 답변의 시간 초과는 실패, 명시 취소는 항상 취소입니다. `job.delivery:{threadId,messageId}`로 전달된 문맥을 취소 경로에서도 병합하고 커서/로어 리비전을 뒤로 돌리지 마세요. 작은 고정 지시·도구 규칙은 이력 창에서 사라질 수 있으므로 매번 포함하고, 로어/외부 기억만 증분 전달합니다. 새 threadId에는 초기 요약/로어를 다시 넣습니다. 일반 채팅 중단/수정과 Codex 후속 제약은 그대로입니다.
- 대화방 없는 판단은 `api.llm`/`conai.llm`의 `decide({profileId,state,questions,timeoutMs?})` 또는 `judgeTurn({profileId,stage,user,conversation,actions?,timeoutMs?})`를 직접 기다립니다. `model:'judge'`의 자유문 답변과 달리 네이티브 TypeSafe/LLM 판단 엔진·프로필 모델 우선순위와 프리셋 항목을 재사용합니다. `decide`는 프리셋 없이도 가능하며, 판단 모델이 없으면 `판단 모델이 없어`로 시작하는 409입니다. `judgeTurn`은 프리셋이나 모델이 없으면 모델 호출 없는 빈 결과이고, 도구 패턴·지시문·후속 여부만 반환하며 실제 행동·후속 예약은 하지 않습니다. 부분 실패는 안전한 `error`와 가능한 답변을 반환합니다.
- 판단은 상태/지시문/선택지 설명/기준/행동 이름/대화 텍스트에 별도 길이 거절을 하지 않습니다. 전체 본문 한도와 질문 1–8개, 선택지 2개 이상(개수 상한 없음), 대화/행동 각각 40개, 고유 ID 형식은 유지합니다. 네이티브 `cutForJudge`의 1500자 발췌는 채팅과 같습니다. 플러그인별 판단 호출 수 제한은 없으며 명시적 `timeoutMs`를 내부 호출까지 전달합니다. 생략하면 연결/엔진 설정을 따르고 **TypeSafe 연결 시간이 없으면 네이티브 기본 20초**를 유지합니다. Codex 텍스트도 생략 시 엔진 기본 10분입니다. 새 플러그인 기본 시간/출력 상한을 만들지 않습니다.
- `profiles().judge`의 이름·후속 지시문·방 설정은 자르지 않고 반환하며 빈 지시문만 네이티브 기본값으로 채웁니다. `statusBlocks`는 활성 블록의 키·이름·필드 제약 요약이고, 템플릿·CSS·블록 지시문을 포함한 블록 전체는 `details.style.blocks`에 있습니다. JSON 답변은 충돌하는 표시 블록 안내만 빼고 캐릭터·로어·번역은 유지합니다. 조사 증거도 12 KiB 합계 잘림 없이 모두 보존하고 기존 발췌/자료 접근 규칙과 공통 결과 파일 보호만 적용합니다.
- 엄격한 자료 조사는 `research: {slotId, activityId, allowedPostIds, purpose?}`를 추가합니다. API·Claude Code·Codex·Pi의 기존 제한된 실행 경로를 사용하며 엔진을 대체하지 않습니다. 조사 횟수도 아래의 전역 도구 한도를 따릅니다. 예전 `maxModelCalls`·`maxTurns`·`maxToolCalls`는 받기만 하고 무시합니다. 슬롯·활동·요청마다 새 문맥에서 공개된 지정 게시글 검색/본문 읽기만 제공합니다. 이전 대화·로어·연결 파일·의미 기억·판단/번역·훅은 가져오지 않습니다. 원문 읽기만 `profileRun.research.evidence`로 반환하며 모델의 자기보고는 근거가 아닙니다. 상세 입력/출력·한도는 [SDK 조사 계약](../../plugins/README.md#isolated-read-only-post-research)을 따릅니다.
- 공유된 발췌의 요약은 `mode:'profile', research:{…,purpose:'summary'}`를 사용합니다. 모든 엔진에서 도구가 없고 API 1회/Claude·Pi 1턴으로 제한합니다. API는 매 요청 직전 자료를 확인하고 마지막 호출은 텍스트 전용입니다. 네이티브는 시작·도구 호출·결과 반환과 실행 중 1초마다 자료를 확인하지만 내부 제공자 요청 직전의 원자적 검사는 보장할 수 없습니다. Claude 턴 소진은 부분 결과일 수 있고 Codex는 내부 호출/턴/출력 토큰 상한을 제공하지 않습니다. 원본 변경은 금지하지만 기존 감사 영수증은 남습니다.
- 상태 화면의 과거 인용/결과는 반환 전에 `conai.tools.call('posts_search',{post_ids:ids,status:'published',limit:50})`로 현재 자료 접근을 재검사합니다. ID 1–100, 페이지 최대 50이며 검색 결과의 `revision`/`content_version`/`content_hash`로 변경 여부를 확인합니다. 숨김/삭제/권한 거부는 인용·파생 결과를 숨기고, 검사 실패를 오래된 캐시로 대체하지 않습니다. 연구 도구에서는 ID 목록이 호스트 범위와 교집합으로 제한됩니다. 기존 SQL·권한 경로와 배치 조회를 사용하며 별도 LLM API/SDK 버전은 추가하지 않습니다. 최신 호스트가 필요합니다.
- `maxTokens`를 생략하면 모든 모드가 프로필 설정을 따르며 설정이 없으면 제공자 기본값을 유지합니다. 명시적 값은 양의 안전 정수이고 프로필 상한은 낮추기만 합니다. 이전 요청 한도는 다음 요청으로 이어지지 않습니다. `timeoutMs` 생략도 text·profile·조사 모두 엔진/연결 설정을 따릅니다. 명시적 답변·판단 시간은 양의 정수이며 JavaScript 타이머의 실제 최대값 2,147,483,647ms까지만 받습니다. SDK `api.app.wait`·`api.llm.wait`도 임의 10분 상한 없이 지정한 시간/취소를 따르고 생략하면 계속 기다립니다. 계정·승인·취소·재시도 경계는 바뀌지 않습니다.
- 도구·임베딩·외부 렌더러가 없는 경우 필요한 설정과 다음 행동을 알립니다. 실제 설치되지 않은 기능을 기본 제공으로 설명하지 않습니다.

### AI 실행 한도와 문맥은 호스트 설정을 먼저 따른다

플러그인의 AI 호출은 앱 전역 설정과 프로필 설정을 기본으로 사용합니다. 프로필은 **채팅 → 프로필**(`/chat/profiles`)에서 관리하며, 외형 라이브러리 연결은 선택입니다. **도구 호출 반복 한도**와 **pi codemode**는 **설정 → 채팅 → 도구 사용**과 상단 **채팅 설정** 시트에서 바꿉니다. 플러그인이 자체 예산·문맥 규칙을 만들면 엔진마다 다르게 동작하고 사용자가 설정을 여러 곳에서 맞춰야 하므로 만들지 않습니다.

| 항목 | 기준 | 플러그인이 할 일 |
| --- | --- | --- |
| 도구 사용 횟수 | 전역 **도구 호출 반복 한도**(설정 › 채팅 › 도구 사용, 기본 50·1–200). 한 답변의 모델↔도구 왕복 수이며 API·pi·Claude Code, `profile` 실행·조사, 웹 검색, pi codemode 스크립트 호출 수가 모두 따릅니다. 닿으면 도구를 거두고 지금까지 한 일로 답합니다. Codex는 자체 반복을 사용합니다. | 호출·턴·도구 예산을 계산하거나 보내지 않습니다. 한도에 닿은 결과를 자동 재시도로 늘리지 않습니다. |
| 출력 길이 | 프로필의 최대 출력 토큰 | `maxTokens`는 짧은 답이 목적일 때만 보내 낮춥니다. |
| 대화 문맥 | 프로필의 컨텍스트 턴/토큰, 요약, 로어, 연결 파일, 번역, 도구 결과 길이. `profile` 실행은 플러그인 전용 자동화 방에서 이 설정으로 문맥을 관리합니다. | 전체 대화·화면 스냅샷을 `history`로 매번 다시 보내지 않습니다. `history`에는 프로필이 모르는 추가 참고만 짧게 넣습니다. 여러 턴 작업은 `text` 모드에 문맥을 쌓지 말고 `profile` 실행을 사용합니다. |
| 시간 제한 | 모든 모드가 프로필 엔진·연결 설정을 따름 | 정말 필요한 경우에만 `timeoutMs`를 보냅니다. |

채팅의 직접·카탈로그 도구와 플러그인 서버 도구, 플러그인에서 부르는 네이티브 도구에는 암묵적 호출 기한이 없어. 명시적 취소와 모델·작업별 설정은 유지하고, 외부 MCP 서버는 각자의 호출 제한 시간을 써. 서버 모듈의 페이지 요청·긴 작업과 훅에는 각각 별도 제한이 있어.

플러그인 설정 화면에 같은 의미의 한도·토큰·문맥 턴 입력을 따로 두지 않습니다. 동작을 바꿀 필요가 있으면 사용할 프로필을 고르게 하고, 프로필 편집기나 전역 설정으로 안내합니다. 엄격한 격리가 필요한 조사(`research`)만 이전 대화·로어·기억을 가져오지 않는 예외입니다.

설치·활성화한 플러그인은 앱 기능입니다. 서버 모듈이 없어도 기존 권한으로 앱 API와 LLM을 사용할 수 있습니다. `capabilities`·`appTools`는 관리자가 페이지를 공용으로 공개했을 때 보는 계정에게 빌려줄 범위(읽기·수정까지)입니다. 채팅에서는 이 선언과 서버 도구가 닿는 범위가 모두 프로필 도구 범위 안일 때만 플러그인을 실행합니다. 페이지·서버 모듈이 부르는 앱 도구는 모두 `appTools`에, 쓰는 호스트 기능은 `capabilities`(`files.*`, `workspace.*`, `media.process`, `media.read` — `conai.media.resolve`·미리보기·작업 결과 미디어, `media.save` — `conai.media.save`, `media.pick` — 호스트 미디어 선택기 `api.pickMedia`가 열려 있는 동안의 라이브러리·그룹·검색, `jobs` — `conai.jobs`)에 적습니다. 빌려주는 판단은 호스트(`backend/src/services/plugins/pluginPublicScope.ts`)가 매 호출 다시 하며, 페이지·서버 모듈이 직접 부르는 네이티브 REST는 코어 경로 표(`backend/src/services/plugins/pluginAppRoutes.ts`)의 ID로 `appRoutes`에 적습니다. 그 창에서 온 요청만 빌리며, `api.app.fetch`·`conai.app.fetch`는 창 정보를 자동으로 붙이고 `<img>`·`<video>`·`<audio>` 주소는 `api.app.url(path)`(또는 SDK의 `appUrl`)로 만듭니다. 표에 없는 경로, 삭제 권한·관리자 전용·configure 범위·LLM은 빌려주지 않습니다. 선언을 바꾸면 관리자가 다시 공개해야 새 목록이 적용됩니다.

`appRoutes`에 쓸 수 있는 ID(없는 ID는 설치 거절):

| ID | 경로 |
| --- | --- |
| `images.read` | `GET /api/images/<hash>`, `/file`, `/thumbnail` |
| `images.extract-metadata` | `POST /api/images/extract-metadata`(저장 안 함) |
| `audio.candidate-file` | `GET /api/audio/candidates/<id>/file` |
| `files.thumbnail` | `GET /api/files/<id>/thumbnail` |
| `refmods.read` | `GET /api/refmods` |
| `workflows.read` | `GET /api/workflows`, `/<id>`, `/<id>/servers` |
| `custom-dropdown-lists.read` | `GET /api/custom-dropdown-lists`, `/<id>`, `/by-name/<name>` |
| `workflow-input-assets` | `POST /api/workflow-input-assets`, `GET`·`DELETE /<id>` |
| `generation-history.read` | `GET /api/generation-history`, `/<id>`, `/<id>/<file·thumbnail·image·request>`(보는 계정 기록만) |
| `generation-queue` | `POST /api/generation-queue`(ComfyUI만), `GET /<id>`, `POST /<id>/cancel`(자기 작업만) |

목록 화면·검색·통계(`/api/images/count`, `/random`, `/semantic-search` 등)는 표에 없습니다. 라이브러리 탐색이 필요하면 `appTools`의 `search_images` 또는 `capabilities`의 `media.pick`(호스트 선택기)을 씁니다.

오디오도 같습니다. 빌려주는 REST는 재생 파일(`audio.candidate-file`)뿐이고, 프로젝트·효과음·후보 목록과 후보 상세 경로(`/api/audio/projects`, `/api/audio/groups`, `/api/audio/candidates/<id>` 등)는 표에 없습니다. 보는 계정이 음원을 고르게 하려면 `appTools`에 `list_audio_groups`·`list_audio_candidates`(필요하면 `list_audio_projects`·`get_audio_candidate`)를 적거나, 플러그인이 저장해 둔 후보 ID를 씁니다. `capabilities`에 `audio.read` 같은 값은 없습니다.

개인 채팅·세션·작업의 계정 경계와 인스턴스 공용 파일함의 정책은 [보안과 권한](./SECURITY_AND_PERMISSIONS.md)을 따릅니다.

## 5. 내부 이미지·영상·오디오 사용하기

검색과 원본 해석, 화면 미리보기를 구분합니다.

사용자가 고를 때는 `api.supports('pickMedia')`를 확인한 뒤 `api.pickMedia({kind:'all'})`을 호출합니다. 호스트의 첨부 창(`AttachModal`의 라이브러리 탭)이 전체 페이지와 내장 생성 블록 위에 열립니다. 결과는 `{compositeHash,kind,mimeType,width,height,name}[]`이며 크기를 알 수 없으면 `null`입니다. `max`를 생략하면 별도 개수 상한을 추가하지 않고, 제목·선택·취소 UI는 기존 선택기를 재사용합니다. 선택은 미디어 읽기 권한을 부여하지 않습니다. 원본·메타데이터는 기존 네이티브 경로와 계정 권한으로 읽습니다. 자세한 입력·취소·호환성은 [SDK 계약](../../plugins/README.md#library-media-picker)에 있습니다.

1. 기존 `search_images`로 프롬프트·그룹·`media_type`을 지정해 필요한 범위만 검색합니다. 태그는 `search_images_by_tags`, 장면 설명은 임베딩이 준비된 경우 `search_images_by_meaning`을 사용합니다. 파일함은 `search_files`, 오디오는 기존 오디오 조회 도구를 사용합니다.
2. 검색된 실제 ID로 후보를 확인합니다. 필요하면 `get_image_metadata`, `view_images`, `view_media_frames`를 사용하며 프로필·모델·도구 지원 범위를 확인합니다. 검색 결과의 짧은 설명만으로 시각 내용을 확인했다고 보고하지 않습니다.
3. 프로젝트에는 `{source:'library', compositeHash}`, `{source:'files', fileId}`, `{source:'audio', candidateId}` 같은 안정된 참조를 저장합니다. 만료되는 재생 URL과 원본 절대 경로를 영구 참조로 사용하지 않습니다.
4. 신뢰된 서버 모듈은 `conai.media.resolve(reference)`로 현재 권한에 맞는 원본과 `fingerprint`를 얻습니다. 반환된 경로는 서버 내부에만 두고 원본 복사·사용 전후 및 결과 등록 전에 변경 여부를 검사합니다. 이 함수 자체가 원본 복사나 원본 버전 고정을 수행하지는 않습니다.
5. 처리 결과는 플러그인 데이터 폴더에 만든 뒤 `conai.media.save({path, groupPath?})`로 기존 라이브러리에 등록합니다. 원본을 보존하고 결과와 사용한 원본 참조·리비전을 연결합니다.

화면에서 재생할 주소는 참조 종류마다 다르게 만듭니다. 공용 페이지에서도 같은 방식이 그대로 동작합니다.

| 참조 | 화면 주소 | 공용 페이지 선언 |
| --- | --- | --- |
| `{source:'library', compositeHash}` | `api.app.url('/api/images/<hash>/file')`(썸네일은 `/thumbnail`) | `appRoutes`: `images.read` |
| `{source:'audio', candidateId}` | `api.app.url('/api/audio/candidates/<id>/file')` | `appRoutes`: `audio.candidate-file` |
| 앱 도구 결과의 미디어 | `api.media.open(artifactId)` → `{url, expiresAt, mimeType, name}` | `capabilities`: `media.read` |

`api.media.open`은 앱 도구 결과에 들어 있는 `artifact_id`만 받습니다. 후보 ID·해시·파일 ID를 넘기면 실패합니다. 오디오 후보를 이 방식으로 열려면 `get_audio_download({candidate_id})` 결과의 `artifact.artifact_id`를 쓰고 `appTools`에 `get_audio_download`를 적습니다. 저장해 둔 참조를 재생할 때는 위 표의 앱 주소가 더 단순합니다. 경로 문자열을 `src`에 그대로 넣으면 공용 페이지에서 권한을 빌리지 못하니 항상 `api.app.url`로 감쌉니다.

서버의 `conai.media`와 브라우저의 `api.media.open`을 혼동하지 마세요. `resolve`는 현재 계정의 해당 소재 조회 권한을 검사하며, `save`는 수정 권한을 요구합니다. `save`의 `path`는 해당 패키지 데이터 폴더 내부 상대 경로이고 링크·경로 탈출·크기 제한 검사를 거칩니다. 세부 형식과 한도는 [Server processing jobs and internal media](../../plugins/README.md#server-processing-jobs-and-internal-media)에 있습니다.

## 6. 긴 작업과 외부 실행 환경

`conai.onJob(async (data, { signal, jobId, account, report }) => result)`에 처리를 등록하고 `conai.jobs.start({requestId, data})`로 시작합니다. 즉시 반환된 ID로 `get/cancel`을 사용하고 `report({percent, phase?, message?})`로 진행률을 전달합니다. 현재 `conai.jobs`는 로그인한 계정이면 쓸 수 있습니다. 플러그인당 실행 중·대기 중인 작업은 앱 전체(계정과 무관)에서 하나뿐이라 이미 있으면 `start`가 429로 거절됩니다.

동일 입력을 복구 조회할 때 같은 요청 ID를 유지하고, 의도적인 새 실행에만 새 ID를 사용합니다. `data`의 JSON 객체는 키 순서가 달라도 같은 입력이며, 배열의 순서나 값이 달라지면 다른 입력입니다. 업데이트 전 접수된 작업은 최초 요청과 같은 순서로 한 번 재조회하면 이후에는 키 순서가 달라도 됩니다. 실패·취소·만료를 자동 재실행으로 바꾸지 않습니다. 저장 충돌은 최신 리비전을 다시 읽어 해결하고, 응답을 기다리는 요청 취소와 이미 접수된 영구 작업 취소를 구분합니다. 취소는 이미 완료한 저장·외부 비용을 되돌리지 않습니다.

Node 서버 모듈은 파일·네트워크·프로세스 접근이 가능한 신뢰된 앱 코드이며 보안 샌드박스가 아닙니다. 모델이 만든 코드나 외부 프로젝트를 실행하는 렌더러는 별도 격리 환경에 필요한 자료만 전달합니다. 설치 파일·대용량 의존성을 ZIP에 억지로 넣지 말고 별도 런타임 설치 방법, 지원 OS, 호스트/Docker 간 경로 매핑, 준비 상태 확인을 패키지 문서에 적습니다. 자식 프로세스에도 동시 실행·메모리·시간 상한과 중단·임시 파일 정리를 구현합니다.

CoNAI Docker 이미지는 헤드리스 렌더링용으로 `/usr/bin/chromium`과 Noto CJK·컬러 이모지 폰트를 포함합니다(FFmpeg는 `ffmpeg`·`ffprobe`로 PATH에 있음). 서버 모듈이 자식 프로세스로 실행할 수 있고, 컨테이너 안에서는 root로 돌기 때문에 `--no-sandbox`가 필요합니다. 이 브라우저는 본체와 같은 컨테이너·네트워크에서 실행되어 격리 경계가 아니므로, 신뢰하지 않는 입력에는 아래 Docker 격리 실행을 사용합니다. 직접 실행(Windows 등)에는 포함되지 않으므로 플러그인이 설치된 Chrome·Edge를 찾거나 준비 상태를 화면에 보여 줍니다. 서버 모듈은 워커 스레드라 중지될 때 자식 프로세스가 함께 끝나지 않으므로 플러그인이 직접 처리해야 합니다(예: 자식이 stdin 파이프가 닫히면 종료). Puppeteer는 POSIX에서 Chromium을 별도 프로세스 그룹으로 띄우므로 프로세스 그룹 강제 종료만으로는 브라우저가 남습니다. 브라우저를 띄운 프로세스가 스스로 종료하게 한 뒤 강제 종료합니다. 이미지는 `tini`를 PID 1로 써서 남은 고아 프로세스를 회수합니다.

서버 모듈의 시작·중지·재시작은 플러그인별로 직렬화돼. 빠르게 껐다 켜도 중지 후 현재 활성 상태를 다시 확인해 일치하는 서버를 유지해.

### Docker로 격리 실행하기

렌더러 같은 격리 환경은 Docker 컨테이너로 실행할 수 있습니다. CoNAI 본체는 Docker를 쓰지 않으므로 이 연결은 플러그인이 직접 만듭니다.

- **연결 경로**: docker CLI에 의존하지 말고 Docker Engine API를 소켓으로 호출합니다. Linux와 컨테이너 안은 `/var/run/docker.sock`, Windows는 `\\.\pipe\docker_engine`(Docker Desktop은 `\\.\pipe\dockerDesktopLinuxEngine`도 가능)를 쓰고 `DOCKER_HOST`의 `unix://`·`npipe://`를 우선합니다. 컨테이너 안의 CoNAI 이미지에는 docker CLI가 없습니다.
- **CoNAI가 컨테이너 안일 때**: 배포 설정에서 `/var/run/docker.sock:/var/run/docker.sock`을 연결해야 합니다(Coolify는 Persistent Storage에 호스트 경로로 추가). 이 소켓은 **서버 모듈이 있는 모든 활성 플러그인과 앱 본체가 함께 쓰는 호스트 Docker 관리자 권한**입니다. 플러그인별로 나눌 수 없습니다. 플러그인 README에 이 요구와 위험을 적고, 소켓이 없으면 "연결 안 됨" 상태와 필요한 설정을 화면에 보여 줍니다(`/.dockerenv`로 컨테이너 실행을 구분).
- **경로 매핑**: Docker 데몬은 마운트 원본을 호스트 기준으로 해석합니다. 컨테이너 안에서는 자기 컨테이너(`GET /containers/<hostname>/json`)의 `Mounts`에서 데이터 폴더를 담은 마운트를 찾아, named volume이면 `VolumeOptions.Subpath`(Engine API 1.45 이상), 바인드면 그 `Source` 아래 경로로 바꿔 전달합니다. 컨테이너 밖에서는 로컬 경로를 그대로 바인드합니다.
- **파일 권한**: 컨테이너 안의 CoNAI는 root로 실행되어 데이터 폴더가 root 소유로 만들어집니다. 비root로 도는 작업 컨테이너가 써야 하는 출력 폴더는 쓰기 권한을 열어 줍니다.
- **실행 경계**: 이미지·명령·마운트는 플러그인 코드에 고정하고 모델·프로젝트·페이지 입력에서 받지 않습니다. 작업 컨테이너에는 그 작업의 입력 복사본과 빈 출력 폴더만 연결하고 `NetworkMode: none`, 읽기 전용 루트, `CapDrop: ALL`, `no-new-privileges`, 메모리·CPU·PID·시간 상한을 둡니다. 끝나거나 취소되면 컨테이너와 작업 폴더를 지웁니다.
- **이미지 설치**: 이미지를 빌드하거나 받는 동작은 호스트를 바꾸므로 관리자 계정만 시작·취소할 수 있게 하고(`configure` 범위 도구 + 계정 확인), 진행 단계와 실패 이유를 화면에 보여 줍니다. 빌드 파일을 바꾸면 이미지 태그도 바꿉니다.

## 7. 메인 공용 연결을 확장할 때의 기록 규칙

**플러그인 작업 때문에 메인 코드를 확장하거나 기존 공용 계약을 바꾸면, 같은 작업에서 이 문서의 공용 연결 목록과 해당 설명을 반드시 갱신합니다.** 개인 플러그인이 계기여도 공용 변경 기록은 Git 문서에 남깁니다. 개인 패키지의 README나 최종 작업 보고만으로 대체하지 않습니다.

대상은 신규 HTTP 라우트뿐 아니라 SDK 메서드, MessageChannel 브리지, 공유 타입·검증, MCP 도구, 서버 서비스, 저장·미디어 접근, 작업 실행·취소·종료 경로를 포함합니다. 구현 없이 문서만 바꿔 권한·승인 정책을 확장하지 않습니다.

공용 연결을 추가·수정할 때 다음 내용을 해당 항목에 반영합니다. 별도의 작업별 보고서를 늘리지 말고 기존 설명을 최신 상태로 고칩니다.

| 기록할 내용 | 포함할 정보 |
| --- | --- |
| 필요와 책임 | 기존 연결로 부족했던 점, 메인이 담당하는 공용 기능과 패키지에 남는 기능 |
| 호출 계약 | 브라우저/서버 메서드 또는 도구 이름, 핵심 입력·결과, SDK 상세 항목 링크 |
| 구현 위치 | 변경한 공유 타입·브리지·라우트·서비스·호출부 링크 |
| 실행 경계 | 계정 권한, 승인, 경로, 리비전, 중복 방지, 실패·취소·재시작 의미 |
| 호환성과 배포 | 호스트/SDK 업데이트 필요 여부, 지원 확인 방법, 이전 버전에서의 동작과 미지원 범위 |
| 검증 | 관련 기존 테스트 또는 중요한 영구 회귀 테스트, 실제 확인한 경로와 미검증 범위 |

세부 API는 [SDK 계약](../../plugins/README.md), 코드 탐색 지점은 [DEVELOPMENT.md](../../DEVELOPMENT.md), 사용자가 겪는 변경은 [PLUGINS.md](./PLUGINS.md)도 함께 갱신합니다. 비밀값·개인 파일 경로·개인 플러그인 소스는 공용 기록에 넣지 않습니다.

### 현재 공용 연결 목록

라이브러리 선택·조건부 이미지 열기 연결 검증: `backend/test/plugins.test.ts` 21/21, `frontend/test/plugin-sdk.test.ts` 11/11 통과. shared TypeScript 빌드와 backend/frontend 타입 검사 통과. 실제 선택 모달·요청 취소/종료 UI·양성 프롬프트별 버튼/메뉴·상세/뷰어 이동·내장 블록·권한별 브라우저 동작은 실행하지 않았으며 Docker QA 확인이 남아 있습니다.

생성 버튼의 `POST /api/plugins/:pluginId/generation-actions/:actionId`도 요청 취소를 `pluginServerRuntime.ts`의 `runGenerationActionHook`과 `generation.action` 핸들러의 `signal`까지 전달한다. 이미 취소된 요청은 실행하지 않는다. 핸들러의 비동기 I/O도 이 신호를 사용해야 하며 완료된 변경은 되돌리지 않는다. 기존 30초 UI 응답 제한과 계정·작업 검증은 유지한다. SDK 형식 변경 없이 호스트 업데이트로 적용되고 `backend/test/plugin-server.test.ts`의 생성 훅 회귀가 검증한다.

설치 플러그인 신뢰 계약: 화면의 origin 격리와 기능별 API 허용 목록, 페이지·작업·연결 수 제한, SDK 동시 요청 수·초당 호출 차단·기본 10분 중단을 제거했다. `pluginNativeApi.ts`, `plugin-assets.routes.ts`, `plugin-page.tsx`, `conai-plugin.js`가 구현한다. 네이티브 경로·계정 권한·버전/세션 확인·리비전·멱등·취소는 유지한다. `direct/commit` 작업은 manifest와 `chatPageAction.ts`에서 검증하며 명시적 `propose*`와 MCP 변경 제안은 검토한다. 서버 요청·작업·채팅 지침 훅에 별도 실행 마감이나 도구 결과 512 KiB 잘림을 두지 않고 호출자의 취소와 모델/연결 설정을 따른다. SDK 이벤트는 서버가 계정별로 허용한 채팅 이벤트도 전달한다. URL·코드·일반 경로를 페이지 데이터/스키마에서 이름만으로 차단하지 않으며 인증정보와 비정상 객체는 계속 거절한다. HTTP `run_tool`은 등록 대상의 입력 계약을 따르고, 도구 등록 리비전으로 실행 중 API/Claude 브리지와 다음 Codex 세션의 스키마를 갱신한다. 새 작업 등급은 호스트 업데이트가 필요하고 SDK 자체의 이전 요청 제한은 SDK를 다시 번들해야 제거된다. 회귀 위치는 `backend/test/plugins.test.ts`, `plugin-server.test.ts`, `chat-tool-catalog.test.ts`, `external-mcp.test.ts`, `frontend/test/plugin-sdk.test.ts`다. HTTP 본문·패키지 압축 해제·버퍼 메모리 보호, 생성물 preview 격리와 브라우저 CORS는 유지한다.

공용 설정의 네이티브/페이지 설정 `If-Match`는 저장 섹션을 비교하며 페이지 설정 조회는 허용 필드만 반환한다. 리비전은 서버의 비공개 키로 서명하므로 숨긴 값의 해시를 노출하지 않는다. 키는 기존 세션 비밀값에서 분리하거나 새로 만들고 런타임 설정에 원자적으로 고정한다. 서명 도입 전의 토큰은 사용할 수 없어 다시 조회해야 한다. General의 `permissionGroupColors`는 별도 즉시 저장이므로 리비전에서 제외하고 조건부 General PUT에는 넣을 수 없다. 조건부 태거 PUT도 레거시 `pythonPath`를 거부한다. 두 필드의 기존 리비전 없는 쓰기는 유지된다. 관리자 `/api/settings`의 `pageSettingsRevisions['ai-runtime']`는 AI 런타임 PUT에 선택적으로 사용할 수 있다. `/api/settings/llm-presets/options`는 각 목록의 `collectionRevisions`를 반환하며 조건부 `/api/settings/llm` PUT은 한 종류만 교체하고 오래된 값은 409다. 월페이퍼 목록 교체는 공용 화면 리비전과 열린 프리셋의 로컬 기준을 확인하고 라이브 선택은 ID만 보낸다. 페이지 설정은 관리자만 저장하며 자동 병합·재시도는 없다. 구현은 `pageSettings.ts`, `nativeEditRevision.ts`, 설정 라우트와 설정·월페이퍼 편집기이고 호스트 업데이트만 필요하며 SDK 형식은 바뀌지 않는다. 관련 회귀는 `backend/test/admin-route-guards.test.ts`, `backend/test/settings-storage.test.ts`, `frontend/test/settings-revision.test.tsx`와 월페이퍼 편집기 테스트다.

워크플로 편집 충돌 방지: `GET /api/graph-workflows/:id`와 예약 목록은 각각 행 `revision`을 반환하고 예약 목록은 현재 `workflow_version`도 반환한다. 그래프 PUT의 선택 `expected_revision`은 그래프와 이름·설명·폴더 등 전체 행을 원자적으로 비교한다. 예약 생성은 선택 `expected_graph_version`, 예약 PUT은 선택 `expected_revision`·`expected_graph_version`·`expected_status`, 예약 `/pause`와 `/resume`은 선택 `expected_revision`·`expected_graph_version`을 검사한다. 불일치는 409이고 자동 병합·재시도는 없다. 그래프 `version`은 실행·스냅샷용이고 메타데이터 쓰기는 별도 `revision`을 올린다. 예약 `revision`은 설정과 상태·중지 사유 변경에서만 오르며 다음 실행 시각·실행 이력 같은 일상적인 처리 기록은 올리지 않는다. 화면의 재개는 목록에서 검토한 예약 리비전과 워크플로 버전을 보내고, 예약 어시스턴트도 저장 카드에서 `active`가 명시된 경우만 상태를 바꾼다. 기존 권한은 유지하며 토큰을 생략한 기존 서버·플러그인 호출은 조건 없는 쓰기로 남는다. ComfyUI `GET /api/workflows/:id`의 `assistant_revision`은 선택적 `If-Match`에 쓰고 사람·어시스턴트 편집기는 열린 토큰을 고정한다. 서버의 토큰 비교와 저장은 같은 쓰기 트랜잭션이다. 구현은 `backend/src/database/graphWorkflowRevisionSchema.ts`, 그래프 모델·라우트, `frontend/src/lib/api-module-graph.ts`와 각 편집기다. 새 호스트가 필요하고 SDK 변경은 없다. MCP 그래프 도구는 조회·실행만 하며 저장 계약은 바뀌지 않는다. 회귀 범위는 `backend/test/graph-workflow-conflicts.test.ts`와 `frontend/test/workflow-save-conflicts.test.ts`다.

프롬프트 프리셋·프롬프트 항목·와일드카드·ComfyUI 워크플로의 선택적 `If-Match`(`assistant_revision`) 불일치는 409와 `code: "revision_conflict"`를 반환한다. 오류 문구는 표시용이므로 판별에는 `code`를 쓴다. 사람 편집기도 열 때의 토큰을 고정해 보내고, 거부되면 초안은 그대로 둔 채 목록만 새로 받는다. 구현은 `nativeEditRevision.ts`와 각 편집기이고, 회귀 범위는 `backend/test/native-editor-revisions.test.ts`와 `frontend/test/native-editor-conflicts.test.ts`다.

열린 편집기의 오래된 초안이 자산 생성·외형 동기화·로어 제안·파일 변경을 덮어쓰지 않도록 네이티브 프로필·전역/계정/채팅 로어북 편집 저장은 선택적 `revision` 검사와 409 `revision_conflict`·현재 `data`를 제공한다. 비문자열 리비전은 400이며 조회한 객체를 `revision`과 함께 다시 보내면 검사가 켜진다. 생략한 서버·MCP·플러그인 쓰기와 기존 관리자·채팅/소유권 경계는 그대로다. 동기화 외형과 파일 로어북의 최신 변경도 검사하며 클라이언트가 충돌 해결 후 재시도한다. 채팅 자체 로어북 PUT은 책이 없으면 `"absent"`를 보내 생성 충돌을 검사한다. 책이 비워져 사라진 뒤 옛 리비전으로 저장하면 현재 `data: null`인 409다. 채팅 안의 편집기도 열 때의 항목·리비전을 보존한다. 파일 가져오기 전체 교체는 이 편집기 충돌 해결 범위가 아니다. 구현은 `chatProfiles.ts`, `chatLorebook.ts`, `chatLorebookFiles.ts`와 각 라우트이며 호스트 업데이트만 필요하고 SDK 형식은 그대로다. 상세 계약과 회귀는 [SDK 계약](../../plugins/README.md) 및 `chat-profile-assets.test.ts`·`chat-settings-page.test.ts`·`chat-lore-context.test.ts`를 따른다.

관리자 프로필 단건 조회는 자기 표정 그룹 또는 동기화된 설정의 표정 그룹 `expressionGroupId`를 제공한다(동기화 목록에도 포함). 편집기가 외형 연결의 자체 그룹 교체와 다른 변경을 구분하기 위한 값이며 기존 관리자 권한을 유지한다. 공용 `CHAT_MAX_EMOTICON_GROUPS`는 서버가 이미 쓰던 그룹 상한을 편집기 리베이스와 공유한다.

로어북은 삭제 후 위치 ID가 다른 항목에 재사용되어 충돌 병합·시맨틱 벡터 키를 오인하지 않도록 영구 항목 ID를 저장한다. `chatLorebookIds.ts`는 기존 ID 정규화(trim·80자)를 유지한다. 기존 책의 전체 교체·파일 재조정·파일 가져오기 업데이트에서 ID가 빠졌다면 정규화된 제목과 본문이 같은 기존 항목의 ID를 순서대로 한 번씩 배정하며 명시적 ID가 우선한다. 일치하지 않는 항목과 뒤쪽 중복 ID에는 새 UUID를 붙인다. 첫 파일 재조정에서도 DB의 기존 위치 ID를 보존해 제안의 `replaces`와 변경 없는 항목의 벡터 키가 유지된다. 제목·본문을 바꾸면서 같은 항목으로 남기려면 ID를 돌려보내야 한다. `normalizeLorebook`을 쓰는 저장·가져오기 경로에 공통 적용되며 DB는 `userSettingsSchema.ts`의 한 번짜리 마이그레이션, 계정/채팅 파일은 기존 시작 시 재조정·파일 변경 훅·스탬프 변경 조회에서 원본 JSON 형태를 보존한 조건부 파일 쓰기로 반영한다. 잘못된 DB JSON은 건너뛰고, 파일 blob이 없으면 캐시를 유지해 저장으로 복구할 수 있다. 정상 조회는 ID 쓰기를 반복하지 않는다. `api-codex-chat-lorebooks.ts`의 항목별 3방향 병합을 두 편집기가 공유하고, 같은 ID의 서로 다른 수정·삭제 대 수정만 확인한다. 플러그인에 자동 재시도나 새 승인 권한을 주지 않으며 기존 파일/SQLite 저장의 비분산 트랜잭션 경계와 파일 도구의 리비전 검사는 유지한다. `chat-lorebook-files.test.ts`, `chat-lore-context.test.ts`, `chat-semantic.test.ts`, `frontend/test/chat-page-context.test.ts`가 ID 영속성·빈 책 충돌·벡터 재사용·항목별 보존 회귀를 검증한다.

기존 플러그인 호환을 위해 `/api/prompt-groups/:id/prompts`는 100을 넘는 양의 정수 `limit`을 거부하지 않고 100으로 제한합니다. 응답의 `pagination.limit`과 페이지 오프셋에는 실제 적용한 크기를 사용하며, 알 수 없는 `type`은 이전처럼 긍정 프롬프트 테이블을 조회합니다.

프롬프트 그룹 조회는 기존 네이티브 HTTP 브리지를 통해 `/api/prompt-groups/summaries`의 집계 요약과 `/:id/prompts`의 제한된 페이지(최대 100개)를 사용합니다. UI·MCP 모두 `backend/src/services/promptGroupService.ts`를 공유하며, 라우트는 `backend/src/routes/promptGroups.ts`에 있습니다. 정확한 개수는 기본 포함하고 `include_total=false`로 생략할 수 있습니다. 기존 `/grouped-prompts`는 플러그인 호환을 위해 한 릴리스만 레거시로 유지합니다. 기존 읽기 권한·취소/재시도 경계는 그대로이고 조회에 승인/리비전은 필요하지 않습니다. 새 호스트가 필요하지만 SDK 버전은 바뀌지 않습니다. 상세 계약은 [SDK 계약](../../plugins/README.md)을 참고하세요. MCP 연결 회귀는 `backend/test/chat-tool-catalog.test.ts`, 인덱스 마이그레이션은 `backend/test/migration-baseline.test.ts`로 확인합니다.

현재 목록은 기능별 계약의 색인입니다. 새로운 연결은 행을 추가하고, 기존 연결을 바꿨다면 해당 행과 설명을 수정합니다. 일회성 작업 이력이나 출시 완료 목록으로 사용하지 않습니다.

읽기 전용 조사는 새로운 호스트가 필요하며 SDK 호출 형식은 동일합니다. 이전 호스트가 `research`를 거부하면 제한 필드를 지우고 재시도하지 않습니다. 기존 계정·프로필·게시판 권한, 작업 ID·멱등/입력 충돌·취소/시간 제한·작업 만료를 유지합니다. 자동화 방은 기존 채팅에서 삭제할 수 있습니다. 결과 조회에도 현재 읽기 권한이 필요하고, 저장된 증거는 당시 버전의 읽기 기록이지 현재 원문의 유효성 보장이 아닙니다. `model_limit`/`turn_limit`는 부분 결과이며 검증 완료가 아닙니다. 댓글 원문·첨부 자료·외부 웹·변경/자동 게시와 통화 금액 상한은 지원하지 않습니다. 게시/초안 저장은 조사 밖에서 기존 명시적 검토/저장 경로를 사용합니다. 공개 호스트 테스트는 모의 모델로 범위·실제 증거·격리·호출 예산·권한 회수·취소를 검증하며 개인 플러그인 소스를 요구하지 않습니다.

플러그인의 단일 네이티브 도구 호출은 [MCP 서버 등록](../../backend/src/mcp/server.ts)에서 도구 이름과 등록 함수만 재사용하고, 현재 요청의 계정·프로젝트 문맥으로 필요한 등록을 다시 만듭니다. 첫 조회 또는 아직 알려지지 않은 조건부 도구는 전체 등록을 탐색하며, 실행 중인 서버 플러그인 도구는 매번 현재 등록을 확인합니다. MCP 입력 검증·실행 직전 권한·결과·취소 및 기존 승인 경계는 그대로이고 계정 간 클라이언트나 실행 핸들러를 공유하지 않습니다. SDK 형식은 바뀌지 않으며 호스트 업데이트가 필요합니다. [서버 플러그인 회귀](../../backend/test/plugin-server.test.ts)가 결과·권한과 동적 도구를 확인합니다. 호출마다 MCP 서버/클라이언트 연결은 아직 만듭니다.

| 공용 연결과 책임 | 호출 계약 | 메인 구현·검증 |
| --- | --- | --- |
| 캐릭터 라이브러리·참고 갤러리 | 플러그인도 독자 외형 저장소 없이 `/api/character-library`의 폴더·설정을 재사용한다. 설정의 `references: [{hash, category: string \| null}]`·`referenceCategories`는 순서 있는 전체 교체이고 해시는 중복 불가, 분류명은 대소문자 무시 중복 불가. 분류 삭제는 기존 이미지를 미분류로 남기고 미디어를 삭제하지 않는다. 요약은 `referenceCount`·`expressionCount`를 포함한다. `POST /settings/:id/references/catalog`의 `{character, revision}`은 설치 사전의 샘플을 등록해 `{setting,added,dropped}`를 반환한다. 읽기는 읽기 권한, 쓰기·카탈로그 가져오기는 수정 권한, 삭제는 삭제 권한이 필요하다. REST와 MCP `propose_character_library save_setting`이 같은 검증·리비전/409와 검토 카드 경계를 쓰며, `characters.changed`로 갱신한다. ZIP 버전 1은 갤러리·분류를 보존하고 이전 묶음의 누락 필드는 빈 목록이다. 자동 쓰기 재생 없음, 요청 취소는 저장된 이미지/완료된 변경을 되돌리지 않음. 새 호스트 필요, 기존 SDK fetch 형식 유지 | [SDK 계약](../../plugins/README.md#character-library-apis), [공유 타입](../../shared/src/types/characterLibrary.ts), `characterLibrary.ts`·`characterLibraryInput.ts`·`characterLibrarySchema.ts`·`character-library.routes.ts`, `danbooruBrowserService.ts`의 `characterSampleImages`, `characterLibraryTools.ts`·`characterLibraryProposals.ts`; `backend/test/character-library.test.ts`·`character-library-look.test.ts`의 무결성·이전 묶음 회귀와 backend 타입 검사. 실제 플러그인 화면·구버전 호스트 실행은 미검증 |
| 로어북 항목 정체성·저장 충돌 | 영구 ID를 반환·재전송, 뒤쪽 중복은 새 ID, 채팅 PUT의 선택적 `revision`/`absent`, 409의 현재 책 또는 null. 기존 권한·승인 유지 | `chatLorebookIds.ts`·`chatLorebookFiles.ts`·`codex-chat-lorebooks.routes.ts`·`api-codex-chat-lorebooks.ts`·`api-codex-chat-core.ts`; `chat-lorebook-files.test.ts`·`chat-lore-context.test.ts`·`frontend/test/chat-page-context.test.ts` |
| 계정 로어북의 "대화 기록 연결" | 계정 책의 `connectsChats`(기본 true)를 `POST /api/codex-chat/lorebooks`와 `PATCH /lorebooks/:id`(선택적 `revision`)로 정하고 목록·상세가 반환한다. false인 책은 전역 책처럼 연결된 채팅 판정과 1:1 방의 기록 도구 부여에서 빠지며 로어는 그대로 들어간다. 채팅 책·전역 책은 대상이 아니다(400). 계기: AI 어항이 세계관 책을 주민 방마다 걸어도 주민이 서로의 방 대화를 `room_history_search`로 읽지 못하게 하기 위함. 기존 페이지 `api.app.fetch` 경로를 쓰며 SDK 변경은 없고 새 호스트가 필요하다 | `userSettingsSchema.ts`(`connects_chats`), `chatLorebook.ts`·`chatLorebookFiles.ts`·`chatHistorySearch.ts`·`codex-chat-lorebooks.routes.ts`, 편집기 `chat-lorebook-editor-page.tsx`; `chat-knowledge.test.ts` |
| 서버 모듈의 네이티브 HTTP 경로 | `conai.app.fetch(path, { method?, headers?, body? })`가 페이지 `api.app.fetch`와 같은 기능 경로(`pluginNativeApiPath`)를 호출 계정으로 실행하고 `Response`를 돌려준다. 호스트는 계정·메서드·정확한 경로에 묶인 1회용 권한으로 자기 앱에 루프백 요청을 보내며, 그 권한은 저장되지 않는 요청 전용 세션이 되어 쿠키를 만들거나 돌려주지 않는다. 각 라우트의 권한·소유·리비전·본문 검사는 그대로고, 계정 없는 호출은 403이다. 응답은 한 번에 받으며(64 MiB까지) 미디어는 `conai.media`를 쓴다. 계기: AI 어항이 페이지가 닫혀 있어도 세계관 책을 만들고 주민 방에 연결해야 함. 새 호스트가 필요하다 | `pluginServerNative.ts`(세션 미들웨어는 `initializeSessionMiddleware.ts`에서 세션보다 먼저), `pluginServerRuntime.ts`; `plugin-server.test.ts`의 계정·쿠키 제거·재사용 거부·경로 거부 |
| 텍스트 호출에 계정 로어북 추가 | 텍스트 `llm.start`/`llm.measure`의 `lorebookIds`(최대 20)가 계정 책을 그 요청에만 프로필 책 앞에 붙이고 같은 키워드 규칙으로 고른다. 계정 책은 공유 자원이라 채팅 연결처럼 어느 계정의 책이든 쓸 수 있고, 채팅·전역 책과 없는 책은 404, 프로필 모드는 거부한다. 계기: 대화방 없는 주민 판단·GM 호출도 슬롯의 세계관 책을 읽게 함 | `pluginLlm.ts`·`chatProfileReply.ts`·`chatLoreContext.ts`의 `booksForRequest`(`extraBookIds`), 공유 `PluginLlmInput`; `chat-lore-context.test.ts`·`plugin-server.test.ts` |
| 프로필 실행의 도구·방·후속 답변 | `pluginTools`, `roomKey`/`roomTitle`, 생성 전용 room guard, 조회 전용 expectedThreadId, `forgetRooms`의 deleted/unlinked. user 메시지 보존·네이티브 삭제 정리, 취소 시점 Promise 캡처·terminal 영수증 | 공유 `PluginLlm*`·SDK 두 표면·`pluginLlm.ts`·`pluginProfileRun.ts`·`chatThreadDeletion.ts`·`chatRoomWake.ts`; `plugin-server.test.ts`의 사용자 방/로어/외관 보존·조회 비차단·늦은 작업, `chat-lorebook-merge.test.ts`의 기존 삭제 라우트, `chat-judge.test.ts`의 drain 회귀 |
| 무상태 LLM 예산·안전 실패 진단 | `llm.measure`와 `profiles.context`, 새 텍스트 `start`의 알려진 문맥 초과 413. API/Pi 직접 completion·Claude·Codex는 무상태/호스트 압축 없음. Codex stdin, 번역 128개/토큰 청크, 안전 오류 접두사. 기존 권한·취소·멱등 경계 유지, 추가 승인/리비전/재시도 없음; 새 호스트·SDK 필요 | `pluginLlm.ts`·`pluginLlmErrors.ts`·`pluginJudge.ts`, `workflow-llm-runtime.ts`·`serverContextLimit.ts`·`codexMessageService.ts`·`chatTranslation.ts`, 공유 타입/SDK/페이지 화이트리스트. `plugin-server`·`chat-translation`·`workflow-llm-nodes`·판단 회귀 및 타입/lint 검사; 상세 계약과 미지원 범위는 위 설명과 SDK 계약 |
| 대화방 없는 프로필 판단·설정 조회 | `llm.decide`/`llm.judgeTurn`이 프로필 판단 설정과 네이티브 프리셋/로그(threadId null)를 사용. 본문/설정 문자열 임의 길이 거절·잘림 및 플러그인별 동시 호출 수 제한 없음. 전체 5 MiB 기본 전송 정책과 입력 형식·ID 검증은 유지. 시간은 명시적 요청 → 연결/엔진 기본(TypeSafe 미설정 20초) 순서. 권한·변경/비활성화 중단, 자동 재시도/행동 실행 없음 | `pluginLlm.ts`·`pluginLlmInput.ts`·`pluginJudge.ts`·`judgeEngine.ts`, SDK/공유 타입. `plugin-server`·`chat-judge`·`workflow-llm-nodes` 회귀와 타입 검사 |
| 프로필 전체 조회·외형 출처와 공통 로어 선택 개수 | 판단·대화 입력에 실제 프로필 설정과 외형 출처가 필요해 확장. `llm.profiles()`의 `details`는 계정의 일반 프로필 API와 같은 범위다: 관리자에게는 페르소나·인사·로어/요약/문맥/판단·style·모델 설정을 반환하되 이미지 바이트와 `characterLink`/내부 표정 그룹 필드는 제외하고, 그 밖의 계정에는 `GET /api/codex-chat/profiles`의 공개 보기(`chatProfileViews.ts`의 `toPublicProfile`에서 `characterLink` 제외)를 주며 읽기 권한이 없으면 아바타·배경·참조 해시와 크롭은 null. `character: {settingId, synced} \| null`은 외형 출처만 알리며 이름·폴더는 읽기 권한으로 별도 조회. 동기화 중 외형·참조/아바타는 설정의 현재값이고 `assetVersion`은 설정 revision도 반영(배경은 프로필 소유). `loreSelectionLimit`은 공통 로어 선택 개수, `llm.profile({profileId})`는 로어북·판단 프리셋도 반환하되 관리자가 아닌 계정에는 일반 API와 같이 전역 로어북 `entries: []`, 판단 프리셋 `{id, name}`, `judge`는 `presetId`·`presetName`·`available`만(나머지 null). 판단 실행(`judgeTurn`·`decide`)은 프리셋 전체를 그대로 쓴다. 기존 계정·프로필/이미지 권한 유지, 조회 승인·쓰기 리비전·재시도·취소 의미 변화 없음. `character` 추가는 새 호스트 필요, 기존 SDK 메서드 재사용; 이전 호스트에는 필드가 없어 미연결로 단정하지 않음 | [SDK 상세](../../plugins/README.md#profile-replies), [공유 타입](../../shared/src/types/plugin.ts), [`pluginLlm.ts`](../../backend/src/services/plugins/pluginLlm.ts)의 `pluginProfileOf`·`readPluginLlmProfile`, [프로필 유효 외형](../../backend/src/services/codex-chat/chatProfileCharacters.ts). 회귀: `backend/test/plugin-server.test.ts`(동기화 외형·`character`, `details.characterLink` 제외, 관리자가 아닌 계정의 공개 보기). 실제 플러그인 화면·구버전 호스트 실행은 미검증 |
| 공용 페이지 | 특정 플러그인 페이지만 플러그인 페이지 접근 없이 열 수 있게 하려고 추가(공용 워크플로와 같은 방식). 관리자 `PUT /api/plugins/:pluginId/pages/:pageId/public {public}`, 목록 `GET /api/plugins/public-pages`, `InstalledPlugin.publicPages`. 주소 `/public/ext/<plugin>/<page>`(공유 `pluginPageRoute`); `chatPagePermission`은 `''`, 서버는 `requirePluginPage`·인스턴스 열기·매 호출(`requirePluginInstance`)에서 `page.extensions.view` 또는 공개 여부를 다시 확인해 공개 해제 시 열린 창도 끊긴다. 공개는 페이지 열기만 허용하고 파일·LLM·앱 도구·네이티브 API는 보는 계정 권한 그대로이므로, 공개할 페이지는 권한 오류(403)를 화면에서 처리한다. 채팅은 `/public/` 공용 페이지 규칙(등록 작업 허용, 그 밖의 도메인 도구 제한). manifest·SDK 변경 없음, 호스트 업데이트 필요 | [공유 경로](../../shared/src/utils/chatPageAction.ts)의 `pluginPageRoute`, [권한 맵](../../shared/src/utils/chatPage.ts), [저장·조회](../../backend/src/services/plugins/pluginRegistry.ts), [인스턴스 검사](../../backend/src/services/plugins/pluginHost.ts), [라우트](../../backend/src/routes/plugins.routes.ts), [채팅 페이지 검사](../../backend/src/services/codex-chat/chatPageContext.ts), [관리 스위치](../../frontend/src/features/plugins/plugin-management.tsx), [공용 경로 화면](../../frontend/src/features/plugins/plugin-page.tsx), [이용 가능 페이지](../../frontend/src/features/auth/access-overview-page.tsx); [공개·해제 회귀](../../backend/test/plugins.test.ts). 실제 브라우저 화면은 QA Docker 확인 필요 |
| 페이지 메뉴 아이콘 | 플러그인 페이지가 모두 같은 퍼즐 아이콘이라 상단 메뉴에서 구분되지 않아 추가. manifest `pages[].icon`에 호스트 아이콘 이름 하나(`PLUGIN_PAGE_ICONS`)를 적으면 상단 메뉴·설정의 상단 메뉴 편집·이용 가능 페이지·`/extensions` 도구 목록이 그 아이콘을 쓰고, 없으면 퍼즐 아이콘. 패키지 이미지는 받지 않으며 목록은 추가만 함. 권한·승인 변화 없음. SDK 동일, 호스트 업데이트 필요(이전 호스트는 이 필드가 있는 manifest를 거부) | [공유 타입·아이콘 목록](../../shared/src/types/plugin.ts), [manifest 검증](../../backend/src/services/plugins/pluginRegistry.ts), [아이콘 매핑](../../frontend/src/features/plugins/plugin-page-icon.ts), [검증 회귀](../../backend/test/plugins.test.ts) |
| 라이브러리 미디어 선택 | 해시를 직접 입력하지 않고 기존 호스트 선택기를 열기 위한 공용 연결. SDK/호스트 기능 이름 `pickMedia`, 호출 `api.pickMedia({kind?:'image'\|'video'\|'all',max?:number,title?:string}, {signal?,timeoutMs?}?)` → `{compositeHash,kind,mimeType,width,height,name}[]`; 생략한 kind는 all, max는 무제한, 취소는 `[]`. 전체 페이지·내장 생성 블록은 같은 프레임을 쓰고 동시 요청은 순서대로 모달을 연다. 요청 취소·기한·연결 종료는 선택 창을 제거하고 요청을 거절하며 자동 재시도·저장·리비전·추가 승인 없음. 선택은 권한을 부여하지 않고 목록·크기 조회·원본 읽기는 기존 읽기 권한 등 계정 권한 유지. 새 호스트·SDK가 필요하며 `api.supports('pickMedia')`로 확인 | [공유 결과 타입](../../shared/src/types/plugin.ts), [기능 목록](../../shared/src/utils/pluginNativeApi.ts), [SDK](../../plugins/sdk/conai-plugin.js), [프레임 브리지](../../frontend/src/features/plugins/plugin-page.tsx), [첨부 창](../../frontend/src/features/attach/attach-modal.tsx), [SDK 회귀](../../frontend/test/plugin-sdk.test.ts). SDK 선택/빈 응답과 패키지 타입 검사 통과(위 검증 결과); 실제 모달·권한·취소·내장 블록 UI는 Docker QA에서 별도 확인 필요 |
| 이미지 상세에서 플러그인 열기 | `pages[].opensImages: true`는 기존처럼 모든 정지 이미지의 ⋯ 메뉴 항목. `{prompt:string}`은 플래그 없는 JavaScript 정규식 소스로 양성 프롬프트를 검사해 일치하면 페이지 manifest 아이콘과 "<페이지 제목>에서 열기" 툴팁/aria-label을 가진 직접 버튼을 상세 페이지·뷰어의 ⋯ 앞에 표시하고 메뉴 중복은 없앤다. 불일치하면 메뉴에 유지한다. 잘못된 정규식은 manifest 검증에서 거절하며 패턴 길이 상한·샌드박싱 없음. 이동 `/ext/:pluginId/:pageId?image=<compositeHash>`와 32자리 또는 48자리 16진수 검사, `launch: {image:{compositeHash}}`/SDK `api.launch`는 동일. 선언이 없거나 false인 페이지에는 image를 전달하지 않는다. 해시는 접근 권한이 아니며 읽기는 기존 네이티브 경로·계정 권한; 승인·리비전·재시도 변화 없음. 연결 기능은 기존 `launch.image`; 객체형 선언은 새 호스트가 필요하고 boolean만 아는 호스트는 거절한다. MOSS manifest의 JSON 모양 패턴은 items 배열/summary 객체를 찾고 실제 JSON 해석은 플러그인의 기존 파서가 담당 | [타입](../../shared/src/types/plugin.ts), [manifest 검증](../../backend/src/services/plugins/pluginRegistry.ts), [프레임](../../frontend/src/features/plugins/plugin-page.tsx), [목록 훅](../../frontend/src/features/plugins/use-plugin-pages.ts), [공유 액션](../../frontend/src/features/images/components/detail/image-plugin-action.tsx), [상세 행](../../frontend/src/features/images/components/detail/image-detail-actions.tsx), [뷰어 행](../../frontend/src/features/images/components/detail/image-view-modal-actions.tsx). [manifest 회귀](../../backend/test/plugins.test.ts)는 true·객체·잘못된 패턴 검증 대상. 실제 버튼·메뉴 분리·이동은 Docker QA에서 별도 확인 필요 |
| 공식(번들) 플러그인 | 앱 기능에 가까운 플러그인을 설치 없이 제공하되 켜고 끄기로 쓰게 하려고 추가(MOSS BBox Studio가 첫 사용처). 빌드가 `backend/dist/bundled-plugins/<id>.zip`을 만들고(`backend` `build:bundled-plugins`, 새 공식 플러그인은 그 스크립트에 이름 추가), 서버 시작 시 `syncBundledPlugins`가 없으면 꺼진 채 설치, 다이제스트가 다르면 켜짐 상태·데이터를 유지한 채 제자리 갱신한다. `InstalledPlugin.bundled`/`plugins.bundled`가 표시이며 이 행은 제거(`DELETE /api/plugins/:id`)와 일반 설치(ZIP·Git·편집기, 403)가 막히고 켜기·끄기만 된다. 설정 화면은 "공식" 칩을 보이고 제거·소스 수정을 숨긴다. 적용 여부 표시: 제자리 갱신은 `plugins.updated_at`/`previous_version`(`InstalledPlugin.updatedAt`/`previousVersion`, 일반 플러그인 업데이트에도 기록)에 남고, 이번 앱 시작에서 교체된 공식 플러그인은 `InstalledPlugin.bundledUpdated`로 "업데이트됨" 칩이 붙는다. 적용에 실패한 패키지는 프로세스 메모리에 남겨 관리자용 `GET /api/plugins/bundled`(`{failures:[{file,pluginId,error}]}`)로 보여 주고 `POST /api/plugins/bundled/sync`(다시 적용, 다이제스트가 다른 패키지만 교체, 동시 호출은 한 실행 공유)로 재시도한다. 페이지 어시스턴트에는 `bundledFailures`와 `plugin_bundled.sync` 작업을 게시한다. 패키지 ZIP은 항목 시간을 고정해 내용이 같으면 다이제스트도 같고, `--bundled` 빌드는 현재 버전을 정한 커밋 이후 폴더(문서 제외)가 바뀌었는데 `version`이 그대로면 실패한다(Git 이력이 없는 Docker 빌드에서는 건너뜀). 같은 ID의 기존 일반 설치본은 첫 동기화 때 공식 패키지로 교체된다. 승인·리비전 변화 없음. 새 호스트 기능이 아니라 SDK 변경 없음 | [번들 동기화](../../backend/src/services/plugins/pluginBundled.ts), [레지스트리 가드](../../backend/src/services/plugins/pluginRegistry.ts), [빌드 스크립트](../../scripts/build-plugin.mjs), [관리 화면](../../frontend/src/features/plugins/plugin-management.tsx); [회귀](../../backend/test/plugins.test.ts)(공식 패키지 설치·갱신·제거 차단). 실제 SEA/Docker 빌드의 번들 폴더 탐색은 미검증 |
| 플러그인 스킬 | 플러그인 기능의 사용법을 채팅 모델이 필요할 때만 읽도록 패키지와 함께 배포하려고 추가. manifest `skills: ["skills/<폴더>", …]`(최대 20개)의 각 폴더는 [Agent Skills](https://agentskills.io/specification) 폴더(`SKILL.md`의 YAML `name`·`description`과 본문, 옆이나 `references/` 아래의 `.md`·`.txt` 문서)다. 설치 검증은 폴더마다 `SKILL.md`를 요구하고, 로컬 빌드·Git 설치는 선언한 폴더 안의 Markdown을 패키지에 남긴다. 호스트가 설치·업데이트·켜기/끄기·제거마다 공유 채팅 스킬(`source: 'plugin'`, 본문=개요, 문서=섹션)로 맞춘다: 꺼진 동안은 프로필 연결만 남고 `use_skill`·목록에서 빠지며, 업데이트는 기록 없이 내용을 바꾸고, 제거하면 스킬과 프로필 연결이 지워진다. 편집·삭제·`propose_skill`은 거부(읽기 전용)하고 이름이 겹치면 `이름 · <pluginId>`로 바꾼다. 읽을 수 없는 폴더(또는 manifest를 읽을 수 없는 플러그인)의 스킬은 지우지 않고 꺼서 id·프로필 연결·생성 프리셋 가이드를 유지하며, 고친 패키지가 오면 같은 스킬로 돌아온다. 패키지 파일 이름은 영문·숫자와 `_` `-` `.`만 쓸 수 있으므로 문서 이름도 그렇게 짓는다(Git 설치는 어긋난 스킬 문서를 조용히 빼지 않고 오류로 알림). `scripts/`·`assets/`는 실행·반입하지 않는다. 권한·승인 변화 없음(스킬 연결은 관리자 프로필 편집). SDK 동일, 호스트 업데이트 필요(이전 호스트는 이 필드가 있는 manifest를 거부) | [공유 타입](../../shared/src/types/plugin.ts), [manifest·패키지 검증](../../backend/src/services/plugins/pluginRegistry.ts), [Git 패키징](../../backend/src/services/plugins/pluginSources.ts), [로컬 빌드](../../scripts/build-plugin.mjs), [동기화](../../backend/src/services/codex-chat/chatPluginSkills.ts), [폴더 읽기](../../backend/src/services/codex-chat/chatSkillPackages.ts), [스킬 저장소](../../backend/src/services/codex-chat/chatSkills.ts); [설치·끄기·읽기 전용·읽을 수 없는 업데이트·제거 회귀](../../backend/test/plugins.test.ts) |
| 조사 자료의 현재 접근·버전 배치 조회 | 기존 `posts_search({post_ids,status:'published',limit,offset})`: ID 1–100, 페이지 최대 50. 현재 공개된 결과만 `revision`·`content_version`·`content_hash`와 반환. 연구 범위는 교집합, 오류/누락 시 플러그인 캐시 인용·파생 결과 비공개 처리. SDK 동일, 호스트 업데이트 필요 | [게시글 도구](../../backend/src/mcp/tools/postTools.ts), [게시글 SQL / publishedSources](../../backend/src/services/posts/postStore.ts), [실제 권한·버전 회귀](../../backend/test/mcp-posts-files-tools.test.ts) |
| 범위가 제한된 읽기 전용 프로필 조사 | `llm.start({mode:'profile', research:{slotId,activityId,allowedPostIds,purpose?}})`. API·Claude·Codex·Pi 지원. 횟수는 전역 도구 호출 반복 한도 N을 따름: API 요청 N+1, Claude/Pi 턴 N+1, 도구 호출 개수 상한 없음(`maxToolCalls: null`). 예전 `maxModelCalls`·`maxTurns`·`maxToolCalls`는 정수면 받되 무시. 게시글 ID 1–100은 자료 범위 보호. 출력·생략한 시간은 프로필/연결 설정을 따르고 명시적 `maxTokens`는 낮추기만 함. 요약은 도구 없음·1회. 실제 증거·호출/턴 수·종료 이유와 `limits` 반환; 네이티브 모델 호출 수와 Codex 턴 수는 `null`. SDK 동일, 호스트 업데이트 필요 | [공유 타입](../../shared/src/types/plugin.ts), [전역 한도](../../backend/src/services/codex-chat/chatSettings.ts), [호스트 실행](../../backend/src/services/plugins/pluginProfileRun.ts), [제한 상태](../../backend/src/services/codex-chat/chatResearch.ts), [기존 LLM 실행기](../../backend/src/services/codex-chat/llmChatService.ts), [Codex 실행·격리](../../backend/src/services/codex-chat/codexChatService.ts), [MCP 권한](../../backend/src/mcp/toolAccess.ts), [게시글 도구](../../backend/src/mcp/tools/postTools.ts), [공통·네이티브 회귀](../../backend/test/plugin-server.test.ts), [실제 Pi 런타임 회귀](../../backend/test/chat-pi-sessions.test.ts) |
| 앱 내부 제작·관리·배포 | 관리자 초안 파일 CRUD·업로드, 리비전/패키지 해시 검토·적용·ZIP 내보내기. `plugin_author.*` 페이지 작업과 관리자 채팅 제작 도구가 같은 서비스 사용 | [제작 서비스](../../backend/src/services/plugins/pluginAuthoring.ts), [HTTP](../../backend/src/routes/plugin-authoring.routes.ts), [MCP](../../backend/src/mcp/tools/pluginAuthoringTools.ts), [편집기](../../frontend/src/features/plugins/plugin-authoring.tsx), [제작 회귀](../../backend/test/plugin-authoring.test.ts) |
| Git 저장소 설치·업데이트 | ZIP 업로드만으로는 공개 저장소 배포·업데이트 확인이 불편해 추가. 관리자 HTTP `POST /api/plugins/sources/review`(`PluginSourceInput` → `PluginSourceReview`, 설치 없음), `POST /sources/install`(`{reviewId,digest}` → `PluginInstallResult`, 201/200), `POST /sources/check`(`{pluginId?}` → `PluginSourceCheck[]`, 커밋만 확인), `DELETE /:pluginId/source`(연결만 해제). 관리자 응답에만 `InstalledPlugin.source`. MCP `check_plugin_updates`(관리자 1:1 `configure`, 확인만, `needs_human_review`/`up_to_date`). 플러그인 관리 페이지 작업은 초안 목록 등록(`resourceId: 'plugin-authoring'`, 한 페이지에 활성 등록 하나)에 합쳐 `plugin_source.check`(조회), `plugin_source.review`(`{pluginId}` 또는 스킴 없는 `{repository:'github.com/owner/repo', provider?, ref?, folder?}`, 설치 없음. MCP 인수 검사가 `path` 키를 거부하므로 `folder`), 검토가 열린 동안만 `plugin_source.install`(검토 카드)을 제공. 페이지 데이터는 URL을 담지 않는 공용 규칙에 따라 연결 저장소도 `repository`(스킴 제외)로 보냄. GitHub·GitLab·Gitea/Forgejo HTTPS API로 해석한 커밋의 압축 파일만 받음(git 실행 파일·토큰 없음, 공개 주소 전용·리디렉션 재검사·32MiB). 검토는 메모리 10분·최대 8개, 적용은 검토 digest·설치 digest·활성 상태를 다시 검사하고 이미 적용된 재시도는 연결만 보장. ZIP·편집기 설치는 연결을 유지하고 `modified`로 표시, 제거하면 연결 삭제. 비공개·사설망 호스트, SSH, LFS, 자동 업데이트·주기 확인 미지원. 호스트 업데이트 필요, SDK·manifest 변경 없음. 상세: [Git repository installs](../../plugins/README.md#git-repository-installs) | [공유 타입](../../shared/src/types/plugin.ts), [Git 서비스](../../backend/src/services/plugins/pluginSources.ts), [라우트](../../backend/src/routes/plugins.routes.ts), [설치기·제거·연결 표](../../backend/src/services/plugins/pluginRegistry.ts), [패키징·변경 비교 재사용](../../backend/src/services/plugins/pluginAuthoring.ts), [MCP](../../backend/src/mcp/tools/pluginAuthoringTools.ts), [관리 화면·페이지 작업](../../frontend/src/features/plugins/plugin-management.tsx), [Git 설치 창](../../frontend/src/features/plugins/plugin-source-install.tsx), [작업 ID·등급](../../shared/src/utils/chatPageAction.ts), [회귀: 가짜 호스트로 폴더 패키징·SDK·제외 목록·경로/링크 거절, 검토 바이트 적용·digest 409·재시도, ZIP 설치 후 연결 유지, 제거, 확인 결과/오류 저장](../../backend/test/plugin-sources.test.ts). 실제 호스트 API 호출은 자동 테스트하지 않음 |
| 신뢰된 화면·페이지 어시스턴트 | `connectPlugin`, `api.publish`, manifest의 `view/draft/direct/commit` 작업. 화면 리비전과 명시적 제안의 검토를 호스트에서 관리. `commit` 작업은 `propose_page_action` 카드로만 실행된다. 적용 버튼은 브라우저에서 열린 화면의 현재 리비전·작업 정의·인수가 카드와 같은지 확인하고, `POST /api/chat-proposals/:id/page-check`로 서버에서 대화 소유·프로필의 페이지 어시스턴트·계정과 작업 권한·저장된 항목 리비전(`nativeRevision`)을 확인하며 브라우저가 돌려보낸 화면 연결·리비전을 카드의 값과 비교한다. 서버는 시작 시각을 기록하지만 만료·적용·무시된 카드만 거절하고 두 번째 시작을 막지는 않는다. 브라우저가 화면을 한 번 더 확인한 뒤 연결된 화면에서 `direct`와 같은 SDK 핸들러를 부르고 `page-applied`로 영수증을 남긴다. 화면이 열려 있어야 하고, 핸들러에는 승인 표식이 전달되지 않으며, 카드를 만든 뒤 시작 전에 화면 스냅샷이 바뀌면 적용이 거절된다. 플러그인 작업은 실행 중 자기 화면을 바꿀 수 있다. 시작한 뒤에는 중단·연결·페이지 대상만 확인하고, 검토한 리비전·작업 상태는 다시 비교하지 않는다(명령 경로의 확장 화면 규칙과 같다). 작업이 거절·실패하면(핸들러 오류, 오래된 리비전) 오류 메시지(300자)와 함께 서버가 보낸 화면 대비 바뀐 부분이 현재 리비전과 함께 모델에 돌아가므로, 부분 적용·거절의 상세는 긴 메시지 대신 오류 직전에 `publish`한 스냅샷(예: `lastEdit`)에 둔다. 화면이 그대로면 메시지만 간다. `direct` 리비전 검사는 그대로이고 자동 재시도는 없다. 채팅은 작업 응답을 약 20초(명령의 `expiresAt`) 기다리며, 호스트는 작업 뒤 화면 안정 대기를 그 마감에서 claim 요청의 측정 왕복 시간만큼 앞당겨 끝내 응답이 마감 전에 도착하게 한다. 이 마감은 브라우저와 서버의 시계가 같다고 가정하며 큰 응답의 업로드 시간은 따로 계산하지 않는다. 오래 걸리는 일을 기다리는 핸들러는 작업이 도착할 때 마감을 한 번 정하고 남은 시간만 기다린 뒤 돌아오며, 그 이상은 채팅 `task_wait`로 넘긴다. SDK 변경 없이 호스트 업데이트로 적용 | [공유 타입](../../shared/src/types/plugin.ts), [페이지 호스트](../../frontend/src/features/plugins/plugin-page.tsx), [서버 호스트](../../backend/src/services/plugins/pluginHost.ts), [명령 응답](../../backend/src/services/codex-chat/chatPageBridge.ts)·[결과 화면](../../backend/src/mcp/tools/chatPageView.ts)의 `pageOperationFailure`, [응답 마감·화면 안정 대기](../../frontend/src/features/codex-chat/chat-page-context.tsx)의 `settledSnapshot`, [경계 테스트](../../backend/test/plugins.test.ts), 실패 화면 회귀 `backend/test/chat-proposals.test.ts`, 응답 마감 회귀 `frontend/test/chat-page-context.test.ts`(an action answers before its window closes…) |
| 기존 앱 도구·HTTP·스트림 | `api.app.*`, `conai.tools.*`, `serverActions`가 기존 도메인·계정 권한을 재사용. `api.host.nativeApiRoots`의 `/api`는 모든 앱 경로를 뜻하며 이전 exact 검사 플러그인을 위해 기존 루트도 표시한다. HTTP 변경에 별도 플러그인 확인창은 없다. `serverActions` 변경 작업은 기본 `direct`이며 `tier:'commit'`으로 검토 카드를 선택한다. 읽기는 `view`. 명시적 제안·리비전·409 충돌 처리와 자동 쓰기 재생 금지는 유지한다. 채팅 응답의 `?tail=N`(1–500), `messagesFrom`, `changedMessage`, `previousContextRevision` 계약은 그대로다. 취소는 완료된 쓰기를 되돌리지 않는다 | [SDK 상세](../../plugins/README.md#native-feature-apis-uploads-and-streaming), [HTTP 경로 정책](../../shared/src/utils/pluginNativeApi.ts), [네이티브 연결](../../frontend/src/features/plugins/plugin-native-api.ts), [채팅 라우트](../../backend/src/routes/codex-chat.routes.ts), [앱 도구 브리지](../../backend/src/services/plugins/pluginAppBridge.ts), [서버 수명](../../backend/src/services/plugins/pluginServerRuntime.ts). 새 등급 선택은 업데이트된 호스트가 필요하다. |
| 음향 디렉터리의 bounded 조회·기존 플러그인 호환 | 기존 `api.app.fetch`로 프로젝트·프로젝트별/전체 효과음 목록 조회. `limit`/`cursor`/`offset` 중 하나를 주면 `{items, limit, offset, has_more, next_cursor}`(기본/최대 200), 모두 생략하면 기존 전체 배열. SDK 상세: [Audio directory pagination](../../plugins/README.md#audio-directory-pagination) | [HTTP 분기](../../backend/src/routes/audio.routes.ts), [공용 음향 서비스](../../backend/src/services/audio/audioService.ts), [프론트의 명시적 paging](../../frontend/src/lib/api-audio.ts), [200개 초과 배열·커서·오프셋·권한 회귀](../../backend/test/audio-store.test.ts) |
| 오디오 워크플로 자동 등록·커스텀 입력 | 오디오 탭·채팅·그래프 노드가 가사·BPM 같은 워크플로 입력을 쓰도록 확장. `GET /api/audio/workflows` 항목에 `fields`(숨김 제외 마킹 필드 메타데이터)·`roles`({prompt,seconds,seed}, 없는 역할 null)·`role_sources`·`is_default`·`usable`·`unusable_reason`·`compat`·`compat_checked_at` 추가(기존 `binding`은 사용 가능할 때만, `seconds_field_id`·`seed_field_id`는 null 가능). `PUT /api/audio/workflows/:id/binding` `{prompt_field_id, seconds_field_id?, seed_field_id?, is_default?}`는 워크플로 마킹 필드의 공용 `role`(`positive`·`duration`·`seed`)을 저장(null/''은 "없음" = 추론될 필드를 `custom`으로; 응답은 워크플로 요약). `POST /api/audio/orders`와 MCP `order_audio`는 `inputs`(커스텀 스칼라 필드와 참조 음성 `audio` 필드 `{ audio_candidate_id }`, 역할·이미지·영상·노드 필드 거절)와 선택 `seconds`를 받고 주문 응답에 `inputs`·`has_seed`·nullable `seconds`를 돌려준다(seed 없는 워크플로는 `base_seed`·작업 seed -1). 같은 `request_key`에 다른 `inputs`는 409. 효과음 `inputs`는 `PATCH /api/audio/groups/:id` 패치 병합. 권한·승인은 기존 오디오 주문과 같고 재시도는 주문 스냅샷으로 실행. 이미지·영상·노드 입력은 미지원(생성 탭 안내). 참조 음성은 주문 저장 직전 워크플로 입력 복사본으로 실행되고 채팅 주문은 실행 시 읽기 권한을 다시 검사 | [역할·자동 등록](../../backend/src/services/audio/audioWorkflows.ts), [주문](../../backend/src/services/audio/audioOrders.ts), [효과음 입력](../../backend/src/services/audio/audioService.ts), [MCP](../../backend/src/mcp/tools/audioGenerationTools.ts), [회귀](../../backend/test/audio-generation.test.ts) |
| 워크플로 필드 역할(`role`) | 오디오 전용 `audio_role`을 모든 기능이 쓰는 공용 역할로 통합. 마킹 필드 `role`: `positive`(text/textarea, 1개)·`negative`·`lyrics`·`seed`(number, 복수)·`duration`(number, 1개)·`reference_image`(image)·`video_input`(image/video)·`reference_audio`(audio)·`custom`(모든 형식, 자동 추론·시드 롤링 제외). `@conai/shared`의 `validateWorkflowFieldRoles`·`normalizeLegacyWorkflowFieldRoles`·`isComfySeedField`·`workflowFieldRolesForType`·`AUDIO_ORDER_FIELD_TYPES`가 단일 원본. 워크플로 저장·가져오기(REST·MCP)는 옛 `audio_role`을 `role`로 옮기고 검사하며 user.db 기존 행은 초기화 때 한 번 변환. 시드: `role: 'seed'`면 입력 이름과 무관하게 빈 값·음수(-1)에서 매 실행 롤링(마킹 `max` 범위), 숫자 정책은 시드 필드의 음수를 `min`으로 클램프하지 않음, 다른 명시 역할은 `.inputs.seed`여도 롤링 제외. MCP 필드 설명에 `role`, `seed_rule`은 `isComfySeedField` 기준. 채팅 생성 프리셋·캐릭터 자산·그래프 채팅 노드·Video Canvas가 `positive`/`reference_image`/`seed`/`video_input` 역할을 이름 추론보다 먼저 씀. 프론트 워크플로 편집기는 모든 종류의 보이는 필드에 `필드 역할`을 노출하고(형식 변경·숨김 시 맞지 않는 역할 제거, 유일 역할만 다른 필드에서 해제), 편집기 페이지 어시스턴트 `comfy.author`의 `registerFields`/`updateFields` `config.role`(''=자동)도 같은 `validateWorkflowFieldRoles`로 검사. 권한·승인 변화 없음 | [공용 계약](../../shared/src/types/workflowFieldRole.ts), [마이그레이션](../../backend/src/database/workflowFieldRoleMigration.ts), [시드](../../backend/src/services/comfyui/seedControl.ts), [회귀](../../backend/test/workflow-field-roles.test.ts) |
| ComfyUI 상류 완료 신호·조기 슬롯 반환 | 실행기 선택 콜백 `onUpstreamComplete?: () => void`(`comfyGenerationExecutor.ts`의 옵션, 큐는 `queueJobExecutors.ts` 문맥으로 전달)는 ComfyUI history로 완료를 확인한 순간 한 번 불린다. 생성 큐는 이때 서버 슬롯을 출력 저장 전에 반환한다(동시 후처리 2개, Modal 제외). 콜백이 없으면 기존처럼 저장까지 슬롯을 잡는다. 후처리 중 취소는 로컬 저장만 멈추고 `/interrupt`에 `prompt_id`를 보낸다. `stopAndDrain`은 후처리까지 기다린다. 승인·리비전·재시도 의미 변화 없음, SDK 변경 없음 | `comfyGenerationExecutor.ts`, `generation-queue/queueJobExecutors.ts`, `generationQueueService.ts`(`COMFY_EARLY_RELEASE_POSTPROCESS_LIMIT`), `comfyuiService.ts`. 루트 `typecheck`·`build`·`test:queue`·`comfy-executor-cancellation`·`queue-cancellation-routing` 및 실제 ComfyUI v0.46.2(`:8188`) 연속 3건 조기 반환·취소 실측 통과 |
| 화면 없는 프롬프트 자원·자동화 제안 | MCP `propose_prompt_resource`·`propose_automation`과 조회 `list_workflow_schedules`·`list_chat_routines`. 카드 종류 `prompt_resource`·`automation`은 기존 `/api/chat-proposals/:id/apply`로 적용한다(새 HTTP 라우트·권한 키 없음). 제안·적용 모두 `requireProposalActionRight`로 대응 화면 액션 권한을 확인하고, 리비전/워크플로 버전 충돌·중복 적용은 409. 저장은 화면 라우트와 같은 도메인 서비스로 옮긴 `promptCollectionMutationService`(프롬프트 생성·수정), `promptPresetService`, `WildcardService`, `graphWorkflowScheduleMutations`(예약 생성·수정·재개), `chatRoutines`(`saveChatRoutine`·`setChatRoutineActive`·`deleteChatRoutine`)를 쓴다. 플러그인은 기존 HTTP 경로를 그대로 쓰며 SDK 변경 없음, 호스트 업데이트 필요 | [automationTools.ts](../../backend/src/mcp/tools/automationTools.ts), [promptResourceProposalTools.ts](../../backend/src/mcp/tools/promptResourceProposalTools.ts), [chatAutomationProposals.ts](../../backend/src/services/codex-chat/chatAutomationProposals.ts), [chatPromptResourceProposals.ts](../../backend/src/services/codex-chat/chatPromptResourceProposals.ts), [chatProposals.ts](../../backend/src/services/codex-chat/chatProposals.ts), [제안 라우트](../../backend/src/routes/chat-proposals.routes.ts), [카드 화면](../../frontend/src/features/codex-chat/chat-proposal-card.tsx). 격리 실환경 브라우저에서 `prompt_resource`(와일드카드)·`automation`(채팅 루틴) 카드 `[적용]` 클릭 및 DB 저장 검증 통과 |
| 플러그인 켜기·끄기·제거 페이지 작업 | `/extensions`에서만 허용하는 `plugins.toggle`(`pluginId`, `enabled`)·`plugins.remove`(`pluginId`, 공식 플러그인은 거부)는 관리자에게만 등록되는 검토 카드(`commit`)이며 기존 관리자 REST(`PUT /api/plugins/:id/enabled`, `DELETE /api/plugins/:id`)를 그대로 호출한다. `NEVER_AUTO_APPROVED`라 자동 승인되지 않는다. 등록 화면이 없던 `workspace.save`·`workflow.inputs`·`workflow.runs_cleanup`은 공유 권한 목록에서 제거 | [chatPageAction.ts](../../shared/src/utils/chatPageAction.ts), [plugin-management.tsx](../../frontend/src/features/plugins/plugin-management.tsx). 실제 화면 조작은 미검증 |
| 연결 프로젝트·저장 | `workspace.*`. 선언한 플러그인은 파일함 `플러그인/<이름>` 폴더를 작업 공간으로 쓰며(열 때 자동 생성), 파일 저장소의 리비전·버전과 호스트 검토를 재사용 | [프로젝트 연결](../../backend/src/services/plugins/pluginWorkspace.ts), [폴더 어댑터](../../backend/src/services/plugins/pluginFolder.ts), [경계 테스트](../../backend/test/plugins.test.ts) |
| Docker 이미지의 헤드리스 브라우저 | 공식 `hyperframes`(개인 플러그인에서 시작)가 별도 렌더 컨테이너와 `docker.sock` 연결 없이 HTML을 영상으로 출력하려고 추가. 런타임 이미지에 `/usr/bin/chromium`, `fonts-noto-cjk`, `fonts-noto-color-emoji` 포함, 자식 프로세스 회수를 위해 `tini`를 ENTRYPOINT로 사용. 호출 계약은 없고 서버 모듈이 자식 프로세스로 직접 실행(root라 `--no-sandbox`). 본체와 같은 권한·네트워크라 격리·자원 상한은 플러그인 책임. 본체 기능은 사용하지 않으며 직접 실행 환경에는 제공되지 않음 | [Dockerfile](../../Dockerfile) `runtime-base`. 같은 base(`node:24-bookworm-slim`)에 같은 패키지를 설치한 컨테이너에서 root로 렌더·취소를 확인. 본체 이미지 빌드와 `tini` ENTRYPOINT로의 기동은 미검증 |
| AI 프로필 실행 | 출력·문맥·시간은 프로필/연결/엔진 설정 그대로. 별도 입력/안내/결과 길이 컷 없음. 전체 본문 기본 5 MiB(워커 동일), 인스턴스 실행 4개+플러그인당 대기 64개/입력 합계 64 MiB로 보호. 큰 결과는 비공개 8 MiB 파일로 같은 모양 반환; 누락/손상 410, 일반 jobs 경로는 결과 없는 요약. 권한·취소·24시간 멱등·방 쓰기 잠금 유지 | `pluginLlm.ts`·`pluginLlmInput.ts`·`pluginProfileRun.ts`·`runtimeJobStore.ts`·`runtimeJobResults.ts`·`runtime-jobs.routes.ts`; 플러그인·번역·판단·워크플로·결과 파일/권한 회귀와 타입 검사 |
| 서버의 긴 처리 작업 | `conai.onJob`, `conai.jobs.start/get/cancel`. 별도 큐 없이 `plugin-task` 런타임 작업 사용. 서버 런타임 종료 시 큐 이벤트와 플러그인 변경 구독을 함께 해제하고 재시작 시 다시 연결한다. 호스트는 `RuntimeJobRunner.shutdownAndDrain()`으로 취소 신호 전파 후 이 프로세스의 마지막 작업 정리·DB 쓰기를 기다린다. 기존 권한·재시도·중단 상태와 SDK 계약은 바뀌지 않으며, 취소가 완료된 쓰기를 되돌리지는 않는다. 채팅 작업은 `task_wait`의 `runtime_job_ids`로 `jobs.start`의 `jobId`(와 미디어 편집 작업 ID)를 기다릴 수 있다: 채팅과 같은 계정이 시작한 작업만 허용하고, 러너의 `job.status` 종료 이벤트(subprocess 종료·하트비트 스위프 마감 포함)·대기 중 1분 주기의 저장 상태 확인·서버 시작 복구로 재개하며 승인된 작업 밖에서는 채팅을 재개하지 않는다. 모델이 기다릴 ID는 페이지 스냅샷에 게시한다(Video Canvas의 `lastChain`·`lastExport`·`lastExtraction`의 `jobId`). 호스트 업데이트 필요, SDK 변경 없음 | [작업 대기](../../backend/src/services/codex-chat/chatTasks.ts)·[task_wait](../../backend/src/mcp/tools/chatTaskTools.ts), [작업 서비스](../../backend/src/services/plugins/pluginTasks.ts), [서버 실행·종료](../../backend/src/services/plugins/pluginServerRuntime.ts), [런타임 러너](../../backend/src/services/runtimeJobs/runtimeJobRunner.ts), [작업 타입](../../shared/src/types/runtimeJob.ts), [서버 테스트](../../backend/test/plugin-server.test.ts), [작업 종료 회귀](../../backend/test/library-maintenance-jobs.test.ts), 런타임 작업 대기 회귀 `backend/test/assistant-agent.test.ts`(a task waits on its own account’s runtime job…) |
| 라이브러리 영상 이어붙이기 | 공식 `video-canvas`가 짧은 생성 클립 여러 개를 한 영상으로 내보내려고 추가(패키지에 FFmpeg 처리를 두지 않고 기존 미디어 편집 작업을 공유). MCP `join_videos({composite_hashes: string[] /* 출력 순서, 2개 이상, 반복 가능 */, wait_seconds?, group_id?, group_path?})`는 `clip_video`와 같은 결과 모양: 끝나면 `saved[{source_composite_hash /* 첫 클립 */, composite_hash, download}]`·`stream_copy`·`group_id`, 아니면 `job_id`·`next`이며 `get_media_edit_job`으로 대기·조회·`cancel: true` 취소. 결과는 새 라이브러리 영상 하나(기본 그룹 "영상 이어붙이기", 원본 불변). 같은 컨테이너·스트림 파라미터·extradata이고 오디오가 없는 클립만 스트림 복사, 그 외에는 첫 클립 해상도(짝수로 올림)·프레임 속도의 MP4로 재인코딩하고 각 클립 길이는 영상 길이로 맞춘다(오디오 없는 클립은 무음, 전부 없으면 오디오 없음). 영상이 아님·없음·등급 제한 항목은 순번·해시를 담은 오류로 작업 실패. 개수·길이 상한은 추가하지 않고 기존 FFmpeg 호출 시간 제한과 미디어 작업 줄(한 번에 하나)을 따른다. 권한은 로그인과 원본 읽기 권한, 도구 범위 `generate`, 재시도는 새 작업이므로 대기 중 작업을 다시 시작하지 않는다. 새 호스트 필요, SDK 변경 없음(`conai.tools` 등 기존 앱 도구 경로로 호출); 이전 호스트는 도구가 없다는 오류 | [서비스](../../backend/src/services/mediaEdit/mediaEditService.ts)의 `joinVideos`, [FFmpeg](../../backend/src/services/mediaEdit/mediaEditFfmpeg.ts)의 `probeJoinStreams`·`encodeJoinSegment`·`concatVideoFiles`, [MCP](../../backend/src/mcp/tools/mediaEditTools.ts); [회귀](../../backend/test/image-batch-resize.test.ts)(재인코딩 길이·무음 구간 동기, 스트림 복사, 오디오 없음, 항목 오류, 취소, 목록 권한). 실제 `video-canvas` 화면 호출은 미검증 |
| 채팅 생성 프리셋·가이드 스킬 섹션 읽기 | 플러그인 화면이 생성 프리셋(ComfyUI)과 그 가이드를 연결하고, 생성할 때 모든 사용자의 어시스턴트가 가이드의 현재 본문을 읽어야 해서 추가. 서버 전용(읽기만, 변경·사용 횟수 기록 없음). `conai.generationPresets.list()` → `PluginGenerationPreset[]`, `get(id)` → `{id,name,instruction,kind,nai:{model,sampler,noiseSchedule,steps,scale,varietyPlus,transparentBackground,promptPrefix,promptSuffix,negativePrompt,sizes,characters,useCoords,vibes,characterRefs,characterReference}\|null,comfyui:{workflowId,serverId,serverTag,fixedInputs,exposedFieldIds,referenceField,promptField}\|null,prompting:{timing,guide,guideSkill:{skillId,path,skillName,title,updatedDate}\|null,previousImages}}`(NovelAI 프리셋은 `comfyui` null, ComfyUI 프리셋은 `nai` null). `/admin/generation-presets`와 같은 규칙으로 활성 관리자(계정이 없을 때는 부트스트랩 소유자)만 호출하며 매 호출 역할을 다시 읽는다: 그 외·계정 없음 403, 잘못된 id 400, 없는 id 404. `conai.skills.section({skillId,path})` → `{skillId,path,skillName,title,updatedDate,text}`: `guideSkill`과 같은 링크 형식(섹션 또는 `그룹/`)을 생성 프롬프트 작성과 같은 `skillGuide`로 매번 읽으며 호출 계정이면 누구나(관리자 아님). 잘못된 링크 400, 스킬·섹션이 사라짐 404(어느 쪽인지 문구로), 스킬의 플러그인이 꺼짐 409, 계정 없음 403. `conai.skills.list()` → `[{skillId,name,enabled,sections:[{path,title}],groups:[{path,title,count}]}]`: 프리셋 편집기 가이드 선택과 같은 `ChatSkillStore.list()`의 모든 스킬과 `guideSkill`·`skills.section`이 받는 링크(섹션, 그룹은 `그룹/`·제목 `그룹/ (개수)`), 본문 없음, `enabled` false는 스킬의 플러그인이 꺼짐; 관리자만(그 외·계정 없음 403). 호스트 기능 이름 `generationPresets.read`·`skills.section`·`skills.list`(화면 `api.supports`), 서버는 `typeof conai.skills?.section === 'function'`처럼 메서드로 확인. 새 호스트 필요, 브라우저 SDK 변경 없음; 이전 호스트에는 메서드가 없다 | [서버 연결](../../backend/src/services/plugins/pluginServerChat.ts), [워커 SDK·호출 분기](../../backend/src/services/plugins/pluginServerRuntime.ts), [링크 형식](../../backend/src/services/codex-chat/chatGenerationPresets.ts)의 `guideSkillLink`, [섹션 읽기](../../backend/src/services/codex-chat/chatSkills.ts)의 `skillGuide`, [공유 타입](../../shared/src/types/plugin.ts), [기능 목록](../../shared/src/utils/pluginNativeApi.ts), [SDK 계약](../../plugins/README.md#generation-presets-and-guide-skill-sections); [서버 회귀](../../backend/test/plugin-server.test.ts)(관리자 전용 403, 관리자의 스킬 목록, 일반 계정의 섹션 읽기, 없는 섹션 404) |
| 내부 원본 처리·결과 등록 | `conai.media.resolve/save`. 프로젝트의 원본 해석과 네이티브 미디어 등록을 재사용. 화면에는 `api.media.open` 등으로 재생 링크만 전달 | [서버 미디어 연결](../../backend/src/services/plugins/pluginServerMedia.ts), [공유 원본 해석](../../backend/src/services/plugins/pluginWorkspace.ts), [화면 결과 미디어](../../backend/src/services/plugins/pluginArtifactMedia.ts), [서버 테스트](../../backend/test/plugin-server.test.ts) |
| 화면 안 실시간 HTML 미리보기 | `api.preview.open({html, files})` → `{url, expiresAt}`, `api.preview.update(url, …)`는 같은 주소의 내용 교체. 렌더러 없이 편집 결과를 바로 재생하기 위한 연결. 문서는 `sandbox allow-scripts`·인라인 스크립트 허용·자기 경로만 읽기(앱 API·외부 URL 불가). 소재는 요청마다 현재 계정 권한과 원본 fingerprint를 다시 검사하고, 창이 닫히면 함께 만료(마지막 사용 후 10분). 256KB HTML·파일 64개·창당 최신 4개. 호스트 업데이트 필요: `api.supports('preview')`로 확인하고 없으면 기존 동작 유지 | [미리보기 서비스](../../backend/src/services/plugins/pluginPreview.ts), [전달 경로·CSP](../../backend/src/routes/plugin-assets.routes.ts), [발급 라우트](../../backend/src/routes/plugins.routes.ts), [페이지 호스트](../../frontend/src/features/plugins/plugin-page.tsx), [SDK](../../plugins/sdk/conai-plugin.js), [경계 테스트](../../backend/test/plugins.test.ts) |
| 설정·변경 이벤트·이동 | `api.storage/events/navigation`. 설정 CAS, 기존 SSE와 호스트 이동 경로 사용 | [설정 저장](../../backend/src/services/plugins/pluginStorage.ts), [SDK](../../plugins/sdk/conai-plugin.js), [페이지 호스트](../../frontend/src/features/plugins/plugin-page.tsx), [SDK 테스트](../../frontend/test/plugin-sdk.test.ts) |
| 생성 작업 하나의 상태 조회 | `GET /api/generation-queue/:id` → `{ success, data }`(목록의 기본 레코드이며 페이로드가 없고, 목록이 덧붙이는 대기 순번·예상 시간·진행률·`is_mine`·요청자 이름은 없음). 목록 `GET /api/generation-queue`는 끝난 작업을 오래된 것부터 페이지 한도(기본 200건) 뒤에 두어, 자기 작업을 따라가는 화면이 완료·실패 뒤 작업을 목록에서 찾지 못하고 "보내는 중"·"생성 중"에 머무는 문제가 있어 추가(MOSS BBox Studio가 첫 사용처). 취소·재시도와 같은 접근 판정(관리자 또는 요청 계정 본인)이고 없으면 404, 남의 작업은 403. 조회라서 승인·리비전·재시도 의미는 없다. 새 SDK는 필요 없지만 이 경로가 있는 호스트 업데이트가 필요하다(이전 호스트는 404를 돌려주므로 폴링이 상태를 갱신하지 못함) | [라우트](../../backend/src/routes/generation-queue/queue-read-routes.ts), [접근 판정](../../backend/src/routes/generation-queue/queue-route-helpers.ts), [플러그인 사용처](../../plugins/moss-bbox-studio/main.js); [접근 회귀](../../backend/test/queue-job-read-route.test.ts)(본인 200, 없는 작업 404, 남의 작업 403). 실제 플러그인 화면의 폴링 갱신은 미검증 |

긴 처리와 내부 미디어 연결은 영상 렌더링처럼 브라우저 요청 하나로 끝내기 어려운 기능을 위해 추가한 공용 경로입니다. 엔진 선택·명령 인자·제작 화면은 플러그인이 담당하고, 메인은 요청 계정과 작업 상태·중복 실행·원본 접근·라이브러리 등록을 담당합니다. 이를 사용하는 패키지는 해당 메서드를 포함한 호스트가 필요하며 `apiVersion: 1`만으로 지원 여부를 판단하지 않습니다. 브라우저 기능은 `api.host.features`/`api.supports`를 확인하고, 서버 전용 연결은 메서드 존재와 실행 준비 상태를 확인해 업데이트 필요를 안내합니다.

현재 공용 회귀 테스트는 계정 경계, 동일 작업 재요청, 실행 겹침, 취소, 파일 원본 접근과 권한 회수, 결과 경로 탈출 거부를 포함합니다. 외부 렌더러의 실제 출력과 개별 패키지의 UI·모델 호출은 패키지별로 별도 검증합니다. 공개 테스트의 통과만으로 개인 플러그인의 전체 실행을 검증했다고 보고하지 않습니다.

음향 디렉터리의 페이지 조회는 대량 목록을 제한하면서 이미 공개된 HTTP 배열 계약을 유지하기 위한 공용 확장입니다. `/api/audio/projects`, `/api/audio/projects/:projectId/groups`, `/api/audio/groups`가 같은 서비스·읽기 권한을 사용합니다. 조회라서 승인·편집 리비전·중복 쓰기·변경 이벤트의 의미는 추가하지 않습니다. `cursor`는 오프셋 문자열이고 `offset`보다 우선하며, 검색·필터·정렬은 유지합니다. 순회 중 목록이 바뀌면 첫 페이지부터 다시 읽습니다. 전체 배열 경로는 이전 플러그인 호환용으로만 남으며 무제한 응답이므로 새 구현은 반드시 `limit`을 명시합니다. 새 SDK는 필요 없지만 페이지 계약을 구현한 호스트 업데이트는 필요합니다. 구버전 호스트는 쿼리를 무시하고 배열을 반환할 수 있어 `apiVersion: 1`이나 `app.fetch` 지원만으로 페이지 지원을 판단하지 않습니다. MCP 목록은 항상 페이지 형식이며, 실제 플러그인 UI와 구버전 호스트 실행은 별도 검증 대상입니다.

## 8. 검증과 전달

변경 범위에 해당하는 기존 검사만 실행합니다.

| 변경 | 확인 방법 |
| --- | --- |
| 패키지·권한·저장·서버 연결 | `npx tsx --test backend/test/plugins.test.ts backend/test/plugin-server.test.ts` |
| 브라우저 SDK 프로토콜 | frontend 디렉터리에서 `npx tsx --test test/plugin-sdk.test.ts` |
| 공유 타입·호스트 코드 | `npm run build:shared`, 영향받은 backend/frontend 타입 검사·린트·빌드 |
| 문서 | 링크와 실제 계약 대조, `npm run docs:build` |
| 개인 엔진·미디어 출력 | 개인 패키지의 중요한 회귀 검사와 실제 실행. 공개 테스트는 개인 파일에 의존하지 않음 |

실제 흐름에서 소재 조회·선택, 저장 충돌, 작업 ID와 완료 결과, 취소·원본 변경을 확인합니다. 필요한 외부 비용은 사용자가 허용한 범위에서만 사용합니다. 낮은 가치의 일회성 테스트·하네스를 만들지 않습니다.

전달할 때는 ZIP, 필요한 호스트·런타임 업데이트, 설치·활성화 방법, AI에 허용해야 할 도구, 검증 결과와 남은 제약을 짧게 안내합니다. 메인 공용 연결도 바꿨다면 이 문서에서 갱신한 항목을 함께 알려주세요.
