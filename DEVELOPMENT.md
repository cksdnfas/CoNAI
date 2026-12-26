# CoNAI 개발 구조와 연결 지점

그룹 이동의 `GroupMoveOptions.edit`는 단일 그룹의 동시 필드 편집을 같은 이동 트랜잭션에 포함한다(중첩 `parent_id` 불가). 편집·이동 초안 전체가 토큰에 포함되며 미리보기/취소/실패는 어느 필드도 저장하지 않는다. 원본 소속은 수동으로 승격하고 명시적 키워드만 합친다. 파일명 fallback은 유지하고 기존 무관한 대상 소속은 다시 쓰지 않는다. 일반 비충돌 이동은 소속 내용 해시/키워드 조회를 생략하며 충돌에서만 내용 스냅샷을 만든다. 조상 대상 병합과 완료 이력을 포함한 외부 참조는 원본 보존을 위해 거부한다. 선택 하위 그룹은 선택 조상과 동행하며 `moved`는 독립 선택 루트 수다.

그룹 이동은 `groupMutationService.moveCustomGroups` → `groupMoveService.executeGroupMove`를 HTTP 단건/대량·MCP·페이지 어시스턴트가 공유한다. `preview:true`는 롤백된 트랜잭션에서 최대 500개 그룹의 재귀 충돌 목록과 SHA-256 `merge_token`을 반환한다. 원본 설정 소실과 정확한 원본/대상 ID를 확인한 뒤에만 토큰으로 실행한다. 실행은 동일 행·소속·리소스를 다시 확인하며 변경 시 전체 롤백한다. 대상 설정은 보존하고 미디어 해시·리소스 키로 중복 제거한다. 외부 DB의 생성 큐/이력·채팅 프로필 참조와 키워드 충돌은 안전하게 거부한다. 기존 권한 검사와 페이지 어시스턴트 검토 카드는 유지한다.

확인: 2026-12-25, 현재 작업 트리 기준. 정책은 [AGENTS.md](AGENTS.md), 화면 규칙은 [프론트 구조](frontend/APP_ARCHITECTURE.md)와 [디자인 기준](frontend/DESIGN_PRESET.md)을 따른다. 이 문서는 전체 API 명세를 복제하지 않고 변경할 코드의 진입점을 안내한다.

## 기본 구조

| 영역 | 책임과 진입점 |
| --- | --- |
| `frontend/` | 화면, 공용 UI, 페이지 어시스턴트 어댑터. [라우터](frontend/src/app/router.tsx), [앱 셸](frontend/src/components/layout/app-shell.tsx) |
| `backend/` | HTTP API, 권한, DB, MCP, 채팅·작업 실행. [서버 진입점](backend/src/index.ts), `src/routes/`, `src/services/` |
| `shared/` | UI·API·도구가 공유하는 타입과 검증. `src/types/`, `src/utils/` |
| `docs/GUIDE/` | 현재 사용자 흐름. [목록](docs/GUIDE/index.md) |
| `user/` | 기본 런타임 데이터. 실제 위치는 [runtimePaths](backend/src/config/runtimePaths.ts)와 배포 설정을 따른다. |

개발 포트 기본값은 backend `1666`, frontend `1677`이다. 실행은 [README](README.md)를 따른다. 의존성 버전·검증 명령의 원본은 각 `package.json`이며 문서에 패치 버전을 중복 고정하지 않는다.

## 공용 실행 수명

백엔드 한 프로세스가 DB와 런타임 작업을 소유한다. [stdio MCP](backend/src/mcp/stdio.ts)는 [`localStdioBridge.ts`](backend/src/mcp/localStdioBridge.ts)로 실행 중인 로컬 서버에 요청을 넘기고 서버가 없을 때만 DB를 직접 연다. [`RuntimeJobRunner`](backend/src/services/runtimeJobs/runtimeJobRunner.ts)는 같은 프로세스에서 작업을 실행하며, `lane`별 `maxConcurrent`를 넘은 작업은 거절하지 않고 `queued`로 등록 순서대로 기다린다.

`user.db`의 구조 변경은 [`userSettingsMigrations.ts`](backend/src/database/userSettingsMigrations.ts)에 버전을 추가하고 `user_db_migrations`에 적용 기록을 남긴다. 현재 1은 서비스별 지연 스키마 통합, 2는 채팅 메시지의 미디어·대체 답변 분리, 3은 엔진 세션 분리다. 서비스가 처음 호출될 때 테이블을 만드는 코드를 새로 두지 않는다.

같은 채팅방의 깨우기·에이전트 호출은 [`chatRoomQueue.ts`](backend/src/services/codex-chat/chatRoomQueue.ts)의 `withChatRoomTurn`으로 순서를 지키며, 대기 기한은 앞선 예약과 진행 중인 답변을 기다리는 시간에만 적용된다. 채팅 제목·메시지·생성 결과 변경은 SSE `chat` 토픽으로 대화 소유 계정에만 보낸다(`visibility: 'owner'`).

표시 블록·스킬·프로필·프로필 수정·캐릭터 라이브러리·그림 스타일 제안 카드의 저장은 [`chatPersistentProposals.ts`](backend/src/services/codex-chat/chatPersistentProposals.ts)가 `POST /api/chat-proposals/:id/apply`에서 처리한다. 도메인 저장·프로필 연결·저장 표시를 `user.db` 트랜잭션 하나로 커밋한 뒤 알린다. 그림 스타일만 이미지 복사가 비동기라 저장 커밋 직후에 표시한다. 편집 창에서 고쳐 저장한 카드는 기존 `/saved`를 쓴다.

[채팅 목록](backend/src/routes/codex-chat.routes.ts)은 각 방의 `(thread_id, id)` 인덱스 끝에서 미리보기 한 건을 읽는다. 자동화 종류는 응답할 방만 조회하고 기본 방과 보관함 유무는 계정 전체에서 확인한다. [루틴](backend/src/services/codex-chat/chatRoutines.ts)은 예약 시각이 된 ID만 모은다. 러너는 반복 루틴의 남은 횟수를 확인한 뒤 다음 시각을 저장하고 방을 깨운다. 성공·실패 모두 횟수에 포함하며 한도에 도달하면 다음 시각을 지운다. [예약 실행](backend/src/services/graphWorkflowScheduleService.ts)은 ID·리비전·예정 시각만 모으고 실행 직전에 활성 상태와 세 값을 다시 대조하면서 워크플로 버전과 직전 실행 상태를 읽는다.

작업 큐의 예약 건수와 [예약 미리보기](backend/src/models/GraphWorkflowSchedule.ts)는 [예약 목록과 같은 열람 범위](backend/src/routes/graph-workflows/schedule-routes.ts)를 쓴다. 미리보기는 활성 우선으로 정렬하고 한 쪽에 필요한 일정과 워크플로 이름·버전만 20개씩 반환한다. [서버 상태 노드](backend/src/services/graph-workflow-executor/system-runtime-operations.ts)는 태그가 없으면 대기·배정 건수만 센다. 태그가 있으면 취소 요청을 제외하고 워크플로·요청 서버·태그가 같은 작업을 묶어 기존 서버 배정 규칙을 적용한다.

헤더의 [작업 큐](frontend/src/features/image-generation/components/generation-queue-header-widget.tsx)는 `GET /api/generation-queue/active-summary`로 활성 건수와 가장 큰 활성 ID를 읽는다. [목록 조회](frontend/src/features/image-generation/components/use-generation-stage-queue.ts)는 열린 큐 탭·생성 화면·진행 중인 RefMod가 공유하며 마지막 구독이 끝나면 해제한다. [확인 필요](frontend/src/features/image-generation/components/generation-queue-attention-tab.tsx)는 [계정별 최신 작업](backend/src/services/codex-chat/chatTasks.ts)과 [관리자용 실패 루틴](backend/src/services/codex-chat/chatRoutines.ts)을 각각 20건씩 읽는다. 상세 계약은 [공용 연결 목록](docs/GUIDE/PLUGIN_DEVELOPMENT.md#현재-공용-연결-목록)에 있다.

채팅 작업 테이블의 진행·대기·확인 필요 부분 인덱스는 처음 접근할 때 기존 DB에도 생성된다. 완료 이벤트는 대기 행의 숫자·문자열 작업 ID를 구분하며, 누락된 이벤트의 1분 주기 확인과 재시작 복구도 같은 대기 인덱스를 사용한다. 루틴 화면과 MCP의 대상 이름은 목록에서 함께 읽고 HTTP는 실행 계정 이름을 일괄 조회한다. 채팅 목록은 관리자에게만 현재 방들의 `has_routine` 표시를 더한다.

[관리자 루틴 목록](backend/src/routes/chat-routines.routes.ts)의 `GET /api/chat-routines/page`는 기본 키 범위에서 50건만 읽는다. 앞쪽은 역순 조회 뒤 뒤집어 항상 ID 오름차순이다. 편집 시 `GET /api/chat-routines/:id`로 원문을 읽는다. [페이지 제안과 자동 승인](backend/src/services/codex-chat/chatPageNativeActions.ts)은 현재 쪽 밖의 ID도 [MCP 제안](backend/src/services/codex-chat/chatAutomationProposals.ts)과 같은 `chatRoutineRevision`으로 묶는다. 카드 확인 시점과 수정·멈춤·재개·실행·삭제 직전에 이 값을 대조한다. 지시문 전체를 포함하고 실행 횟수와 실행 기록은 제외한다.

홈은 첫 쪽의 확정 총건수를 사용하고 미확정일 때만 따로 조회한다. 삭제와 숨김 그룹 추가는 `removeImagesFromPages`로 첫 쪽의 합계를 함께 줄인다. 미디어 선택기는 최근 20쪽의 표시 항목 수로 자동 조회를 제한한다.

게시판 목록과 첨부 창은 `nextPostPage`를 공유한다. 검색 순서가 고정된 경우 서버가 현재 공개 상태를 확인하기 전에 자른 범위만큼 이동한다. `refreshPostSearchIndex`는 글과 댓글의 누락된 색인을 ID 순서로 200개씩 복구하고 트랜잭션 사이에 취소를 확인한다.

채팅 연결 파일 목차는 `FileStoreService.childNames`로 공용 직계 항목의 이름을 순회해 폴더와 파일을 각각 최대 8개만 보관한다. 목차·목록·컨텍스트 화면은 `childCounts`로 하위 항목 수를 묶어 조회한다. 플러그인 검토 창은 요청 ID로 최신 대기 상태를 찾고, 검토 취소와 실행 중단은 [공용 연결 목록](docs/GUIDE/PLUGIN_DEVELOPMENT.md#현재-공용-연결-목록)의 규칙을 따른다.

`runtimeEventBus.ts`는 각 동기 구독자의 예외를 따로 기록한다. 한 구독자의 실패가 뒤의 캐시 무효화·작업 완료·SSE 알림을 막지 않으며, 반환된 구독 해제 함수는 보호 래퍼까지 제거한다. 화면의 로그인·로그아웃은 [`replaceAuthSession`](frontend/src/features/auth/use-auth-status-query.ts)으로 이전 계정의 캐시를 지우고 인증 상태를 교체해 새로고침 없이 SSE 갱신을 잇는다. 공개 API로 읽는 공용 테마·기본 언어는 구독을 유지한 채 다시 읽는다. 권한과 서버 계약은 그대로이며 회귀는 [`runtime-event-queries.test.ts`](frontend/test/runtime-event-queries.test.ts)에 있다.

자동화 전체 멈춤은 [`automationSwitch.ts`](backend/src/services/automationSwitch.ts)가 DB에 저장한 뒤 값이 실제로 바뀐 때만 `automation.switch.changed`(`graph-schedule` 토픽, `{ paused }`)를 로그인한 모든 계정에 보낸다. 화면은 이벤트나 저장 응답의 값을 캐시에 쓰지 않는다. [`refreshAutomationSwitch`](frontend/src/lib/api-chat-routines.ts)가 진행 중인 조회를 취소하고 다시 읽으므로 응답 순서가 뒤바뀌어도 마지막 조회가 남는다. 스트림의 첫 연결 때도 한 번 다시 읽고 재연결은 공용 재동기화를 따른다.

워크플로 편집·삭제와 예약 일시정지·삭제는 `graphWorkflowScheduleService.ts`에서 관련 DB 변경을 한 트랜잭션으로 묶는다. 큐 취소 알림과 실행 중인 노드의 중단 요청은 커밋 뒤에만 보낸다. 그래프 폴더 생성 API(`POST /api/graph-workflows/folders`)에 `assign_to: { workflow_id, expected_revision }`를 주면 폴더 생성과 기존 워크플로의 위치 변경도 함께 커밋된다. 이 필드를 생략한 기존 요청은 폴더만 만든다.

종료 시 `PostBotRunner.stop()`은 진행 중인 답글·미디어 첨부까지 기다리고, `CustomNodeRegistryService.stopAndDrain()`은 감시기 밖에서 요청된 재스캔과 이미 접수한 스캐폴드의 DB 반영까지 기다린다. 감시기만 재시작할 때는 `CustomNodeWatcherService.stopAll()`을 쓴다.

`gracefulShutdown.ts`는 생성 서비스 종료 전에 `ChatTaskRunner.stop()`과 `ChatRoutineRunner.stopAndDrain()`을 호출한다. 작업 러너는 이어가기 타이머와 재개 이벤트 구독을 해제하고, 이미 대기하던 이어가기도 모델 호출 전에 종료 여부를 다시 확인한다. 이미 시작된 작업의 모델 호출은 강제로 취소하지 않는다. 루틴 러너는 예약·수동 실행 접수를 모두 닫고 `wakeChatRoom`의 `signal`로 진행 중인 깨우기를 끊는다. 실행 결과가 DB에 기록된 뒤에만 종료를 계속한다. 중단된 예약 1회 루틴은 실패로, 반복 루틴은 연속 실패에 세지 않는 건너뜀(`skipped`)으로 기록한다. `start()`는 접수를 다시 열고, 비정상 재시작으로 다음 실행 시각 없이 남은 예약 1회 루틴도 실패 처리해 자동 재실행하지 않는다.

자동화 방의 공용 생성 경로는 `chatRoomWake.ts`의 `ensureAutomationRoom`이다. 기존 방은 읽기만 하고, 새 방은 같은 계정·키의 연결을 쓰기 트랜잭션 안에서 다시 확인한 뒤 채팅·설정·연결을 함께 저장한다. 워크플로 예약의 실행 수 제한과 큐 등록은 `graphWorkflowScheduleRuns.ts`의 `enqueueScheduleRuns`에서 예약 시각·지금 실행·배경화면 빠른 실행이 공유한다. 자동 예약의 버전·실행 계정·중복 실행 검사는 폴러에 남는다.

`node-scheduler.ts`는 노드 종료 알림의 로그 저장이 실패해도 최초 실행 오류를 보존하고 형제 노드 드레인을 수행한다. 기존 드레인 시간 제한과 늦은 결과 쓰기 방지는 유지한다. 지식 증거 보존 정리는 만료 원문을 제거하되 이미 비운 평가 증거를 매 sweep마다 다시 쓰지 않는다.

그래프 산출물 보존 정리는 진행 중인 Promise를 공유해 중복 실행하지 않는다. 종료 시 그래프 실행 큐가 멈춘 뒤 `drainGraphWorkflowOutputRetention()`이 예약 타이머와 진행 중인 정리를 마치고 나서 임시 파일·DB를 닫는다. ComfyUI 모델 썸네일 캐시는 서버 ID뿐 아니라 접속 주소도 키에 포함해 주소 변경 후 이전 서버의 이미지·없음 캐시를 재사용하지 않는다.

영상 최적화와 `applyToUpload`가 켜져 있으면 업로드 영상도 생성 영상과 같은 백그라운드 큐에서 원본을 보존한 채 재생본을 만들고, 저장을 마치면 `media.changed` SSE(`playbackOnly: true`)로 알린다. 화면은 [`applyPlaybackCopies`](frontend/src/features/images/image-list-cache.ts)로 불러온 목록의 재생 주소만 바꾸고 목록·건수는 다시 읽지 않는다. 종료 시 `GeneratedVideoOptimizationService.stopAndDrain()`으로 주기 타이머와 새 작업 인수를 멈추고 진행 중인 재생본 저장을 기다린다. 생성 큐 종료 후, 임시 파일·DB 정리 전에 호출한다. 진행 중인 FFmpeg는 AbortSignal로 중단하고 그 행을 `pending`으로 되돌린다(시도 횟수 환원, `lease_until = 0`). 대기·중단된 작업은 DB에 남아 다음 시작에 이어지며 원본은 변경하지 않는다.

파일 감시기의 `stopWatcher()`는 오류 복구 타이머와 진행 중인 재시작 신호를 취소한다. 파일·백업 감시기는 `watcherLifecycleUtils.restartWatcherAfterDelay()`를 공유하고, `stopAll()`은 재시작 대기 중이라 감시기 레지스트리에서 잠시 빠진 폴더도 포함하므로 종료·비활성화 뒤 지연 재시작이 감시기를 다시 열지 않는다.

생성 큐는 등록·완료·취소 시 즉시 배정을 시도한다. `GenerationQueueModel.hasActiveJobs()`는 상태 인덱스로 대기·배정·실행 중인 작업 한 건만 찾는다. 활성 작업이 없으면 30초마다 다시 확인하고, 있으면 기존 3초 주기를 유지한다.

`GenerationQueueService.stopAndDrain()`은 배정용 ComfyUI 점유 조회와 백그라운드 복구의 조회·취소 요청을 중단하고 늦은 응답으로 작업을 배정하지 않는다. 확인된 취소 결과는 저장하고 미확인 건은 기존 `orphan_suspected`·`cancel_sent` 상태로 두어 다음 기동 때 다시 확인한다. 요청 정리, 미참조 입력 정리, 워커 종료와 서버 슬롯을 먼저 반환한 작업의 출력 저장까지 기다린다. 후처리 중인 작업을 취소하면 로컬 저장만 멈춘다.

런타임 작업 종료는 `RuntimeJobRunner.shutdownAndDrain()`을 사용한다. 기존 중단 상태 기록·AbortSignal 전파에 더해 이 프로세스의 핸들러가 마지막 진행률 쓰기와 정리를 마칠 때까지 기다린 뒤 DB를 닫는다. 외부 API 연결 확인의 Civitai/OpenAI 호환/Ollama HTTP 경로는 공통 상태 검사로 응답 본문을 즉시 해제하며 모델 생성 요청을 하지 않는다.

`AutoScanScheduler.stopAndDrain()`은 자동 스캔·파일 검증의 진행 중 호출, 폴더별 대기 스캔, 후속 해시 배치를 정리한다. `BackgroundProcessorService.stopAndDrain()`은 재시도·후속 배치 타이머를 취소하고 이미 시작한 배치의 DB 쓰기를 기다리며, 스케줄러 재시작 시 다시 활성화한다. 런타임 작업도 임시 파일 삭제·AI 워커 종료 전에 취소·드레인한다. 전체 종료의 기존 강제 종료 제한은 유지한다.

## 도메인 문서

세부 코드 지도는 `docs/DEV/`에 도메인별로 나눠 둔다. 변경 대상 문서만 골라 읽는다.

| 문서 | 다루는 주제 | 주요 진입 코드 |
| --- | --- | --- |
| [채팅과 페이지 어시스턴트](docs/DEV/chat-and-page-assistant.md) | 파일함 쓰기 저널, 채팅 봇 권한 상한, 프로필 폴더·에이전트, 페이지 어시스턴트 연결·제안·폼·선택지·보기 카드(`files:` 파일·오디오 행) | `chatPageBridge.ts`, `chatPageAction.ts`, `chatProfiles.ts`, `chat-page-context.tsx` |
| [캐릭터 라이브러리와 외형 재사용](docs/DEV/character-library.md) | 외형 라이브러리·카탈로그·그림 스타일, 프로필 외형 연결, 생성 화면 불러오기, MCP·검토 제안 | `characterLibrary.ts`, `characterLibraryTools.ts`, `artStyles.ts`, `character-catalog-page.tsx` |
| [MCP·지식·페이지 설정](docs/DEV/mcp-and-automation.md) | MCP 서버·도구 카탈로그·요청 보안, 화면 없는 자동화·프롬프트 제안, 지식·작업 기록·평가, 페이지 설정 연결 | `backend/src/mcp/server.ts`, `toolCatalog.ts`, `knowledgeStore.ts`, `chatTasks.ts`, `pageSettings.ts` |
| [미디어 기반을 수정할 때](docs/DEV/media-and-storage.md) | 첨부 창, 계정 전용 채팅 첨부, 항목 도구(⋯ 메뉴·파일함↔라이브러리 복사·태그 추출·영상 편집), 미디어 검색·벡터 캐시·감시 폴더·생성 큐·NAI/Codex/워크플로 저장, DB 압축, 파일함, 휴지통 동반 복원, RefMod | `attach-modal.tsx`, `ImageSearchModel.ts`, `generationQueueService.ts`, `fileStoreService.ts`, `fileLibraryTransfer.ts`, `frontend/src/features/item-tools/` |
| [선택 설치 확장](docs/DEV/plugins-and-extensions.md) | 플러그인 신뢰 경계·네이티브 API·페이지 작업·서버 도구·번들 플러그인 | `pluginNativeApi.ts`, `pluginServerTools.ts`, `plugin-page.tsx`, `pluginBundled.ts` |

## 캐릭터 라이브러리와 외형 재사용

[docs/DEV/character-library.md](docs/DEV/character-library.md)로 옮겼다.

## 단부루 사전

목록·자동완성의 순위와 별칭은 [danbooruBrowserService.ts](backend/src/services/danbooruBrowserService.ts), 사전 목록 `search_danbooru`·통합 `search_prompts`와 캐릭터 상세 `get_danbooru_character`의 응답은 [promptTools.ts](backend/src/mcp/tools/promptTools.ts)에서 관리한다. [응답 계약과 허용 목록 이관](docs/DEV/mcp-and-automation.md#단부루-사전-조회)은 `danbooru-installation.test.ts`와 `chat-tool-catalog.test.ts`로 확인한다.

## 선택 설치 확장

루트 `npm run dev`는 `predev`에서 shared와 백엔드의 `build:bundled-plugins`를 실행한다. 통합·Docker 빌드도 같은 백엔드 빌드 명령을 사용한다. 공식 패키지는 첫 동기화 시 꺼진 상태로 설치하고 갱신 시 사용 설정과 데이터를 보존한다. [에이전트 PC 컨테이너](compose.agent-pc.yaml)는 별도로 배포한다.

[에이전트 PC 설정](backend/src/services/agentPcService.ts)과 [파일 전송](backend/src/services/agentPcFiles.ts)은 외부 MCP ID와 HTTP 주소가 모두 일치할 때만 저장된 인증 정보를 재사용한다. 화면 주소 변경은 비밀번호 재입력이 필요하다. 연결 확인은 PC의 `/health` 서비스 이름·상태와 화면 응답을 구분한다. 연결 갱신을 기다리는 중 PC가 변경·삭제되면 409로 종료한다. 상세 계약과 검증은 [공용 연결 목록](docs/GUIDE/PLUGIN_DEVELOPMENT.md#현재-공용-연결-목록)에 있다.

[플러그인 구조와 연결 지점](docs/DEV/plugins-and-extensions.md)을 참고한다. [Video Canvas](plugins/video-canvas/README.md#타임라인)는 생성 노드와 편집본이 같은 프로젝트를 쓰며 화면과 채팅이 같은 편집 규칙을 따른다. 공식 번들 `plugins/agent-pc`는 관리자 전용 `/api/agent-pc`(`agentPcService.ts`, `agentPcProxy.ts`)와 원격 화면 HTTP/WebSocket 프록시를 통해 격리 Docker 에이전트 PC를 연결한다(`backend/test/agent-pc-proxy.test.ts`).

에이전트 PC의 [시작 스크립트](docker/agent-pc/entrypoint.sh)는 Openbox와 작업 표시줄, 선택한 자동 실행 스크립트를 일반 사용자로 실행한다. 브라우저는 첫 작업이나 화면에서 시작한다. [선택 VPN 구성](compose.agent-pc.vpn.yaml)을 적용하면 [VPN 스크립트](docker/agent-pc/vpn.sh)가 앱 시작 전에 외부 직결을 차단하고 OpenVPN 또는 WireGuard를 구성한다. [설치와 검증](docs/GUIDE/DOCKER.md#에이전트-pc-전용-vpn)을 참고한다. 기존 화면·MCP 계약은 동일하다.

에이전트 PC의 [루틴 탭](plugins/agent-pc/main.js)은 관리자 전용 [프로필별 조회](backend/src/routes/chat-routines.routes.ts)를 사용한다. [ChatRoutineStore.forProfile](backend/src/services/codex-chat/chatRoutines.ts)은 전용 방과 1:1 대화의 요약을 페이지별로 반환한다. 추가·수정은 [기존 루틴 편집기](frontend/src/features/codex-chat/chat-routines.tsx)가 `/chat/routines`의 `newProfile` 또는 `routine`을 읽어 연다. [사용 방법](docs/GUIDE/PLUGINS.md#에이전트-pc)을 참고한다.

## 검증 선택

구현을 모두 마친 뒤 변경을 직접 다루는 집중 검증 하나만 한 번 실행한다. 문서만 바꾸면 링크와 설명의 실제 코드 일치 여부를 확인한다. 문서 빌드 동작 자체를 바꾼 경우에만 `npm run docs:build`를 검증 후보로 선택한다. 무관한 테스트·스모크·전체 검증을 덧붙이지 않는다. 전체 테스트 모음과 1분을 넘길 것으로 예상되는 실행은 Lead만 시작한다.

테스트 코드·픽스처·테스트 설정의 추가나 변경은 Lead 승인이 필요하다. 프로젝트의 정상 테스트 경로에서 실제 동작을 보호하는 테스트와 필요한 픽스처만 유지한다. 일회성 probe·smoke·repro 스크립트와 검증용 임시 파일·로그·덤프·캡처는 작성자가 보고 전에 삭제한다.

아래는 변경별 검증 후보이며 모두 실행하는 체크리스트가 아니다. 여러 파일을 묶은 명령 대신 변경을 다루는 기존 테스트 파일을 우선 선택하고, 최신 정의는 각 `package.json`에서 확인한다.

- 공유 계약: 변경에 맞는 기존 계약 테스트 또는 영향을 받는 backend/frontend 타입 검사.
- 타입 검사: `npm run typecheck --prefix backend`, `npm run typecheck --prefix frontend`.
- 프론트 린트: frontend 디렉터리에서 변경 파일 대상으로 `npx eslint <files>`.
- [오디오 작업 목록과 연결 폴더](docs/GUIDE/AUDIO.md)는 [미디어 저장 흐름](docs/DEV/media-and-storage.md)과 [페이지 어시스턴트](docs/DEV/chat-and-page-assistant.md)를 함께 본다. 작업 조회와 판정 규칙은 `backend/src/services/audio/audioService.ts`, 검수 보드·채택 확인·되돌리기·코멘트 모아 보기는 `audioReview.ts`, 생성 기록은 `audioOrders.ts`, 연결 폴더는 `frontend/src/features/audio/audio-folder-library.tsx`와 기존 파일함 서비스가 담당한다. `listAudioWork`가 고른 채택 우선 후보를 목록 파형과 재생이 공유한다. 첫 화면은 검수 보드이고, 작업·비교 화면은 `audio-page.tsx`에서 `audio-editor-panel.tsx`를 모달로 연다.
- 오디오 파형 공유·취소·계정 경계: `npm run test:audio-waveform --prefix frontend`.
- 미리보기 자원 해제·필터 워커 취소·오디오 재생 경합·배경화면 로딩 취소: `npm run test:media-previews --prefix frontend`. 썸네일 동시 생성·실패 복구는 `backend/test/media-lifecycle.test.ts`, 서버 폴더 원본 변경 검사는 `backend/test/system-folders.test.ts`.
- 그룹 ZIP 선택 범위·동시 다운로드·캡션 무결성·HTTP 취소: `npx tsx --test backend/test/group-download.test.ts`.
- 저장 이름 패턴·폴더 중복 회피(동시 저장 포함)·ZIP 안 이름: `npx tsx --test backend/test/file-naming.test.ts`.
- 앱 시간대 검증·런타임 적용·기본값 유지: `npx tsx --test backend/test/app-time-zone.test.ts`.
- 관리자 휴지통 동반 복원·생성 이력 카드 복원: `npx tsx --test backend/test/system-folders.test.ts`. 파일함 덮어쓰기 보관: `backend/test/file-store-trash.test.ts`.
- 파일함 폴더 이어 올리기·오디오 색인·커버·태그 검색·파일함 전체 오디오 검색(MCP `list_files` `parent_id` 생략, 길이·채널·샘플레이트·코덱 필터)·채팅 첨부 격리·참조 음성 가져오기 권한: `npx tsx --test backend/test/file-store-audio.test.ts`.
- 통합 미디어 테이블(정보 유지, 갤러리로 새지 않음, 예전 태그 병합, 다른 계정의 첨부): `npx tsx --test backend/test/media-items.test.ts`.
- 파일함 그림의 태그 추출(합류·바뀐 바이트·자동 등급 판정 순서): `npx tsx --test backend/test/stored-file-tagging.test.ts`. 파일함↔라이브러리 복사: `backend/test/mcp-posts-files-tools.test.ts`. 채팅 첨부의 보기·태그·저장 계정 경계: `backend/test/chat-private-attachments.test.ts`.
- 파일함→오디오 하드링크 연결·그룹 내 중복 후보 방지·`.oga`·`analyze_audio`(정량 지표·플래그·시각화·잘림·첨부 거부)·검수 보드(AI 채택 미확인·단일 채택·되돌리기·커서·코멘트): `backend/test/audio-store.test.ts`. HTTP MCP 키의 공용 파일함 읽기·오디오 서명 다운로드·`import_audio(file_id)`: `backend/test/mcp-key-groups.test.ts`.
- 채팅: `npm run test:chat --prefix backend` 또는 해당 기존 테스트 파일.
- 지식·게시글: `npm run test:posts-knowledge --prefix backend`.
- 댓글 페이지·직접 링크·조회 중 숨김 반영: `npm run test:post-comments --prefix frontend`.
- 권한/계정 경계: `npm run test:permissions --prefix backend`.
- 문서 검색: `npm run test:documents --prefix backend`.
- 번들·라우팅·의존성 변경: 영향을 받는 빌드.

새 도구/어댑터는 해당 사용 흐름과 오류·충돌·결과 상태를 검증한다. 타입 검사만으로 실제 모델 호출이나 화면 조작이 검증됐다고 보고하지 않는다. 외부 비용이 드는 실행은 사용자가 허용한 범위에서만 수행한다.
