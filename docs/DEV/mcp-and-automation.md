# MCP·지식·페이지 설정

[개발 구조와 연결 지점](../../DEVELOPMENT.md)에서 분리한 도메인 문서다. 정책은 [AGENTS.md](../../AGENTS.md)를 따른다.

## MCP와 화면 없는 자동화

| 변경 지점 | 코드 |
| --- | --- |
| 도구 등록과 공통 실행 경계 | [server.ts](../../backend/src/mcp/server.ts) |
| 호출자·계정·프로필·범위 | [context.ts](../../backend/src/mcp/context.ts), [toolAccess.ts](../../backend/src/mcp/toolAccess.ts) |
| 채팅용 도구 탐색 | [toolCatalog.ts](../../backend/src/mcp/toolCatalog.ts) |
| HTTP 진입과 요청 검증 | [index.ts](../../backend/src/mcp/index.ts), [httpAccess.ts](../../backend/src/mcp/httpAccess.ts), [requestSecurity.ts](../../backend/src/mcp/requestSecurity.ts) |
| 기능별 도구 | `backend/src/mcp/tools/` |
| 화면 없는 자동화·프롬프트 자원 제안 | [automationTools.ts](../../backend/src/mcp/tools/automationTools.ts), [promptResourceProposalTools.ts](../../backend/src/mcp/tools/promptResourceProposalTools.ts), [chatAutomationProposals.ts](../../backend/src/services/codex-chat/chatAutomationProposals.ts), [chatPromptResourceProposals.ts](../../backend/src/services/codex-chat/chatPromptResourceProposals.ts) |

일반 페이지 연결은 계정·프로필이 이미 허용한 도구와 연결 파일 접근을 유지한다. 공개 페이지와 게시판 봇 호출의 별도 제한은 유지하며 페이지 내용은 권한 부여로 취급하지 않는다. 생성 프리셋은 자유 생성만 제한하고 허용된 워크플로 조회·진단은 유지한다. 오디오 검수·메모·댓글·단건 삭제는 기존 서비스를 공유하며 도구 수정에는 조회 리비전을 요구하고 성공 시 `audio.changed`로 해당 그룹을 갱신한다. `delete_unselected_audio_candidates`의 `restore: true`는 `restoreAudioCandidates(ids, groupId)`로 그 그룹의 소프트 삭제 후보만 되살린다.

채팅은 필요한 도구를 `open_tools`로 탐색하고 `run_tool`로 호출하는 카탈로그와 직접 제공되는 도구를 함께 사용한다. 외부 클라이언트의 도구 노출과 채팅의 노출은 같지 않다. 새 도구는 적절한 카테고리·권한·설명·입출력 제한과 호출 후 상태 확인을 연결한다. 카탈로그를 통하더라도 기존 검증과 권한 검사를 유지한다. 서버가 `tool_calls`로 바꾸지 못하고 본문에 남긴 도구 호출(Hermes JSON·Qwen XML)은 `backend/src/services/codex-chat/textToolCalls.ts`가 복구한다. 직접 API 라운드는 `llmChatService.ts`의 `streamReply`에서, pi는 `piChatCompletion.ts`의 `message_end` 확장에서 같은 함수를 쓰며, 제공된 도구와 카탈로그 도구(`run_tool` 경유)만 실행한다.

화면 없이 쓰는 자동화 도구는 `list_workflow_schedules`(워크플로 예약의 상태·다음 실행·입력값·`revision`·`workflow_version`, 최대 200개), `list_chat_routines`(관리자, 루틴과 `revision`), `propose_automation`(workflows 분류; `workflow_schedule`의 create·update·pause·resume·delete, `chat_routine`의 create·update·toggle·delete·run_now)이다. `propose_prompt_resource`(prompts 분류)는 `prompt`·`preset`·`wildcard`의 create·update·delete를 제안한다. 제안 도구는 채팅 문맥에서만 등록되며 제안 시점에 대응 화면 액션 권한을 `requireProposalActionRight`로 먼저 확인한다. 결과는 새 카드 종류 `automation`·`prompt_resource`이고 기존 `/api/chat-proposals/:id/apply`가 적용한다(새 HTTP 라우트·권한 키 없음). 적용은 채팅 소유 계정으로 해당 화면 액션 권한을 다시 확인하고, 조회한 리비전/워크플로 버전이 달라졌거나 이미 적용·무시한 카드면 409로 거절한 뒤 화면과 같은 도메인 서비스(`promptCollectionMutationService`, `promptPresetService`, `WildcardService`, `graphWorkflowScheduleMutations`·`GraphWorkflowScheduleService`, `chatRoutines`)로 저장한다. 확인·저장·적용 표시는 같은 동기 구간에서 실행해 중복 적용을 막는다. 연결된 프롬프트 화면에서는 페이지 작업을 우선한다.

`inProcessClient.ts`는 채팅의 직접·카탈로그 도구 호출과 플러그인의 네이티브 도구 호출에 암묵적 호출 타이머를 두지 않고 취소 신호를 전달한다. 플러그인 서버 도구에도 고정 기한은 없으며 각 작업·모델의 설정된 제한은 별도다. `llmChatCompletion.ts`의 스트림 유휴 감시와 그 용도의 Claude/Pi 생명주기 콜백은 제거했다. Claude 프로세스 기한은 설정된 경우에만 건다. 외부 MCP는 서버별 호출 제한을 유지한다.

`save_lore`·`propose_profile_assets`는 해당 종류의 제안이 실제 저장되면 같은 답변의 이후 호출을 거절한다(실패 횟수가 아니라 `ChatProposalStore`의 현재 reply ID 기준). API LLM 채팅의 답변 경로(`llmChatService.ts`)와 `run_tool`은 `chatProposalToolRefusal` 메시지로, 브리지 직접 호출과 Codex는 각 도구 핸들러의 메시지로 거절한다. 도구 목록에서는 빼지 않는다. 카탈로그도 이미 사용한 자산 제안의 스키마를 다시 제공하지 않는다. 1:1 `chat_reply_to`는 이전 메시지를 인용할 때만 필요하며 `message_id`가 필수이고 수신자 선택은 없다. 첫 턴부터 목록에 있고 이전 메시지가 없으면 호출을 거절한다(Codex는 기존처럼 검사 없음, 작성창 도구 선택은 빈 채팅에서 제외). 플러그인 wake도 전용 방의 이전 대화를 유지하므로 이전 메시지가 있으면 인용할 수 있다. 기존 Qwen XML 복구는 공백·HTML escape를 지원하며, 직접 API의 마지막 텍스트 전용 라운드에서도 인식한 마크업은 발화로 저장하지 않고 도구 실행 상한은 유지한다. 미제공 도구의 유효한 호출 문법도 발화에서 제거하되 실행 권한은 주지 않는다.

일반 플러그인 profile 실행의 `pluginTools`로 명시한 도구는 `toolCatalog.isDirectChatTool`에서 이번 실행의 전체 입력 스키마를 처음부터 제공한다. 나머지 네이티브·플러그인 도구의 지연 카탈로그와 계정·프로필 권한 검사는 그대로다. 플러그인의 네이티브 도구 단건 호출은 `server.ts`가 도구 이름→등록 함수 메타데이터를 재사용해 필요한 등록만 실행한다. 모르는 이름은 전체 등록에서 찾고, 플러그인 서버 도구·외부 MCP 도구는 호출마다 조회하며, 권한은 실행 시점에 검사한다. MCP 서버/클라이언트 연결은 계정 간 공유를 피하려고 호출마다 만든다.

플러그인 `llm.discard({jobId})`는 `pluginLlm.callPluginLlm` → `discardPluginLlmJob` → `pluginProfileRun.discardPluginProfileRun`으로 연결한다. terminal 일반 profile 결과의 `profileRun.messageIds`와 기존 `delivery.messageId`만 사용하며, `forgetRooms`와 정규 방 namespace 해석을 공유하고 계정·플러그인·프로필 링크 및 native/프로필 실행 잠금을 확인한다. `CodexChatService.deleteMessages`/`CodexChatStore.deleteMessages`는 기존 native 요약 revision 무효화와 세션 삭제를 재사용하는 정확 삭제 경로다(기존 UI에는 단건 메시지 삭제가 아닌 초기화/재생성이 있다). 제안·첨부·답변 메타데이터는 함께 정리하고 다른 메시지와 적용된 도구 효과는 보존한다. SDK 두 surface와 shared feature/type, 페이지 host dispatcher가 같은 메서드를 전달한다. 상세 계약은 `plugins/README.md`, 공용 연결 목록은 플러그인 제작 가이드를 따른다.

라이브러리로 들어가는 모든 앱 산출물(스프라이트, 영상 캡처·변환, 에이전트 업로드, 보관함 가져오기)은 `backend/src/services/libraryMediaIngest.ts`의 `saveMediaBytesToLibrary`/`saveMediaFileToLibrary`로 저장한다(날짜 폴더, `processSavedMediaFile` 등록, 그룹 배정, 등록 실패 시 쓴 파일 제거). `imageLibraryTools.ts`는 업로드·메타데이터 수정·자동 태깅·삭제·복원을 기존 라이브러리 서비스에 연결한다: `upload_image`와 스프라이트 `data_url` 입력은 `libraryMediaDataUrl.ts`의 MIME 매핑(HTTP 업로드 허용 목록 공유)을 쓰고, 업로드는 HTTP 업로드와 같은 시그니처·디코딩 검사(`validateUploadedMediaBytes`)를 거친다. 메타데이터 저장은 409 `revision_conflict`를 유지하고, 삭제는 휴지통 보호가 켜진 경우에만 실행해 반환한 휴지통 이름으로 엄격 복원한다. `fileStoreTools.ts`의 바이너리 도구는 `FileStoreService.upload`의 확장자 정책·크기 한도를 재사용하고 저장 MIME은 확장자로 정한다. 덮어쓰기는 파일 ID를 유지하되 첨부·게시글이 참조하는 파일은 거부하고 삭제 보호가 켜져 있으면 이전 바이트를 파일함 휴지통에 남기며, 라이브러리↔보관함 복사는 계정 본인의 `content.read`와 업로드 검증을 거친다. `write_binary_file`의 임의 MIME 허용은 `requestSecurity.validateMcpToolArguments`가 도구 이름으로 판단하므로 채팅·HTTP·플러그인 경로가 같은 규칙을 쓴다. `mediaEditTools.ts`의 `save_video_frame`·`crop_images`·`convert_images`·`clip_video`·`join_videos`는 `services/mediaEdit/`의 `media-edit` 런타임 작업을 공유하며 `get_media_edit_job`에서 소유권을 확인해 대기·조회·취소한다.

`open_tools`는 `query`로 이름·설명을 검색하고 `detail: "summary"`로 짧은 목록을 조회한다. 기본 `schema`는 정의를 자르지 않으며 `max_tokens`와 API 채팅의 남은 컨텍스트 안에서 페이지를 나눈다. 개별 정의도 들어가지 않으면 필요한 크기를 알린다. `tools`로 이름을 주면 `category`를 함께 줘도 그 도구만 연다(이름과 분류를 같이 넘기는 모델에게 분류 전체 스키마가 가던 것을 막는다). `run_tool`이 실패하면 다음 호출에 필요한 것을 결과에 붙인다: 이 답변에서 한 번도 열지 않은 도구는 설명과 스키마 전체(`Definition of …`, 도구당 한 번), 이미 연 도구는 인자 검증 오류일 때 스키마만(`Input schema of …`). 모델에 보내는 입력 스키마는 [toolSchemaSlim.ts](../../backend/src/mcp/toolSchemaSlim.ts)의 `slimToolSchema`를 거친다(API 채팅 브리지의 도구 목록, `open_tools` 결과, 실패 시 붙이는 스키마). 모델에게 정보가 없는 부분(`$schema`, zod가 정수마다 쓰는 안전 정수 상·하한, `format: "uuid"` 옆의 긴 `pattern`, 자유 객체의 `propertyNames`·빈 `additionalProperties`)만 빼고 실제 제한(`maxLength`·`minLength`·`enum`·범위)은 그대로 두며, 서버 검증은 원래 스키마로 한다. MCP 서버 자체의 `tools/list`(Codex·외부 클라이언트)는 바꾸지 않는다. `offer_choices`의 `without_page` 설명은 페이지가 연결된 요청(과 Codex)에서만 사용 조언을 싣는다. 일반 도구의 큰 JSON 결과는 `truncated`와 재조회 안내를 포함한 JSON으로 축약한다. 정밀한 파일 편집·페이지 작업은 축약된 결과를 완전한 원문으로 취급하지 않는다.

MCP 결과의 라이브러리 텍스트(프롬프트·메타데이터·자동 태그)는 호출 문맥의 허용 등급을 따른다. `chatContentRating.ts`의 `ratingRestrictedHashes`와 `hideRatingRestrictedRows`/`hideRatingRestrictedText`가 등급을 넘는 항목에 `rating_restricted: true`를 붙이고 설명 텍스트를 가린다. 저장된 점수만 보며(태거 실행 없음) 호출당 한 번 조회한다. 라이브러리 프롬프트나 태그를 반환하는 새 도구도 이 헬퍼를 사용한다. 페이지 어시스턴트 화면은 `chatPageView.ts`의 `ratingFilteredPage`가 `PAGE_MEDIA_TEXT` 표(화면 종류별 가릴 필드·데이터)를 기준으로 저장된 스냅샷을 바꾸지 않고 사본에서 가린다. 미디어 프롬프트나 태그를 보여 주는 새 페이지 어댑터는 이 표에 등록한다.

배경화면 도구(`list_wallpapers`·`set_live_wallpaper`·`save_wallpaper_schedule`)는 편집 화면과 같은 `services/wallpaperSettings.ts` 검증과 `updateAppearanceSettings` 저장을 쓰고, 변경 도구는 `toolAccess.ts`의 `ADMIN_ONLY_TOOLS`로 관리자만 실행한다. 일정 판정은 라이브 화면과 공유하는 `@conai/shared`의 `resolveScheduledWallpaperPresetId`를 사용한다. 라이브 화면은 설정을 5분 주기로 다시 읽는다. 위젯·배경 편집은 페이지 연결(`wallpaper-chat-page.ts`)이 담당한다.

HTTP MCP는 설정에서 활성화하고 키로 인증한다. 외부 노출·계정 경계는 엄격하게 유지한다. 신뢰된 내부 작업에 과거 문서의 “모든 변경마다 별도 승인·백업” 절차를 일괄 적용하지 않는다. 실제 제품의 검토 카드와 권한, 사용자가 승인한 작업 범위를 따른다. 사용법은 [MCP 가이드](../../docs/GUIDE/MCP_GUIDE.md)를 참고한다.

ComfyUI 라이브러리 입력은 계정의 `content.read`를 검사한다. 계정 없는 HTTP MCP 작업은 `queueMcpImageGrant.ts`의 서버 서명으로 키·그룹·워크플로·입력을 묶고 등록, 디스패치, 관리자 재시도 때 키의 **현재** 그룹 권한을 다시 읽는다. 키 삭제나 현재 그룹의 조회 권한 회수는 거부되지만, 다른 그룹으로 옮겨도 그 그룹에 `content.read`가 있으면 허용된다. 그래프의 라이브러리 읽기는 `graphImageAuthority.ts`가 매번 같은 현재 권한을 확인한다. stdio MCP와 계정 없는 레거시 예약은 서버가 기록한 신뢰 출처를 사용하고, 로그인 해제 시 기존 내부 접근 정책을 유지한다.

### 단부루 사전 조회

[promptTools.ts](../../backend/src/mcp/tools/promptTools.ts)의 `search_danbooru`와 `search_prompts`는 같은 `searchDanbooru`로 관련 태그 없는 목록(`relatedTagLimit: 0`)을 만든다. 전자는 `query, section, page, limit`과 사전 결과를 최상위에, 후자는 저장 프롬프트와 별도로 `danbooru`에 사전 결과를 둔다. 전체 검색의 기본값은 섹션별 10개, 단일 섹션은 20개다. 저장 프롬프트 기본값은 20개다. 명시한 `limit`은 양쪽에 적용한다. 예전 `related_tag_limit` 인자는 없어졌고 보내면 무시한다.

캐릭터 한 명의 상세는 `get_danbooru_character`가 `danbooruBrowserService.getCharacterDetail`로 읽는다. 태그 이름·별칭·한국어 이름(대소문자 무시)으로 한 명을 찾아 작품과 관련 태그(기본 30·최대 100, `categories` 필터)를 반환하고 샘플 이미지 파일은 읽지 않는다. 관련 태그 점수는 소수점 셋째 자리로 반올림한다. 못 찾으면 `not_found`와 목록 검색 후보 최대 5명을 돌려준다. 화면용 HTTP 목록(`/api/danbooru-browser/characters`)은 기존처럼 카드에 관련 태그와 이미지를 담는다.

각 섹션은 `items`와 `pagination`을 반환한다. `match`는 `exact`, `name`, `translation`, `alias`, `description` 중 하나다. [검색 서비스](../../backend/src/services/danbooruBrowserService.ts)는 현재 페이지의 활성 별칭만 모아 `matchedAlias`를 조회한다. 캐릭터·작품은 한글 현지화명을 `aliases`로 구분한다. MCP는 URL·이미지·중복 이름을 생략하고 설명으로 찾은 페이지에는 `note`, 검색어가 있고 전체 결과가 없으면 `hint`를 붙인다. 세 도구는 `checkDanbooruDb`로 설치·스키마 상태를 같이 판정한다. `status`는 `ready`, `not_found`(상세만), `not_installed`, `outdated_schema`, `error`로 구분하고 서버 경로를 노출하지 않는다.

세 도구는 `read` 범위와 프롬프트 화면 연결 규칙을 공유한다. [사용자 설정 초기화](../../backend/src/database/userSettingsSchema.ts)는 프로필·프리셋의 명시적 도구 배열에 `search_prompts`가 있으면 `search_danbooru`를(`migration:search_danbooru_allowlist`), `search_prompts`나 `search_danbooru`가 있으면 `get_danbooru_character`를(`migration:get_danbooru_character_allowlist`) 한 번씩 추가한다. 같은 트랜잭션에서 각 마커를 `user_preferences`에 기록하므로 이후 수동 해제는 유지된다.

## 지식·작업 기록·평가

게시글/지식과 채팅 작업의 기존 기반을 확장한다. 별도 지식 저장소나 작업 관리 계층을 만들기 전에 아래 흐름을 확인한다.

| 책임 | 코드 |
| --- | --- |
| 게시글·버전·댓글 | [postStore.ts](../../backend/src/services/posts/postStore.ts), `frontend/src/features/posts/` |
| 지식 상태와 평가 저장 | [knowledgeStore.ts](../../backend/src/services/posts/knowledgeStore.ts), [knowledgeAssessment.ts](../../backend/src/services/posts/knowledgeAssessment.ts) |
| 실행 정체성·참조 버전·근거 | [knowledgeRuntime.ts](../../backend/src/services/posts/knowledge/knowledgeRuntime.ts), [knowledgeUseEvidence.ts](../../backend/src/services/posts/knowledge/knowledgeUseEvidence.ts) |
| 실제 작업 관측 | [knowledgeTaskObservations.ts](../../backend/src/services/posts/knowledge/knowledgeTaskObservations.ts) |
| 평가 작업·중복 방지·진행 상태 | [knowledgeEvaluation.ts](../../backend/src/services/posts/knowledge/knowledgeEvaluation.ts) |
| 지식 수정 제안 | [knowledgeProposals.ts](../../backend/src/services/posts/knowledge/knowledgeProposals.ts) |
| 채팅 단계·예산·중단·재개 | [chatTasks.ts](../../backend/src/services/codex-chat/chatTasks.ts), [chatTask.ts](../../shared/src/types/chatTask.ts) |
| 반복 작업 | [chatRoutines.ts](../../backend/src/services/codex-chat/chatRoutines.ts) |

작업의 카드·생성 대기는 `chat_tasks.wait_ids`에 정확한 대상 ID를 저장한다. `task_wait`의 `proposal_ids`는 같은 방의 검토 카드, `job_ids`는 같은 실행 계정의 생성 또는 서버가 해당 방에 연결한 생성만 허용한다. `runtime_job_ids`(UUID)는 `runtime_jobs`의 런타임 작업(플러그인 작업·미디어 편집 등)으로, 요청 계정이 채팅의 계정과 같은 것만 허용하고 채팅 연결이 없어 항상 명시한다. 런타임 작업의 종료는 러너의 `job.status` 이벤트로 재개 판정을 다시 하며, 시작 시 복구(`RuntimeJobRunner.bootstrap`이 작업 복구 시퀀스에서 먼저 실행)·사라진 대상의 멈춤·예산은 생성 대기와 같다. 하위 프로세스 작업의 종료와 하트비트 스위프 종료는 이 프로세스에 이벤트가 오지 않아 다음 서버 시작 때 확인한다. 이어가기 차례는 페이지 연결 프로필이면 `captureChatPage`로 연결된 탭의 지금 화면을 받아 보내고, 탭이 응답하지 않으면 마지막으로 보고된 화면을 쓴다. ID 생략 시 현재 답변의 비플랜 카드·생성 연결만 선택하며 이전 답변이나 자산 카드의 생성은 ID를 명시한다. 등록 직후·대상 완료 이벤트·서버 시작 시 같은 상태 확인을 재사용하고, 관련 없는 카드·계정 작업은 재개 판정에서 제외한다. 구버전의 대상 없는 대기나 사라진 대상은 실제 결과 확인 후 수동 재개하도록 멈춘다. 실행 중 재시작은 기존처럼 일시정지하며 부작용을 재실행하지 않는다. 모델의 단계 변경·대기·종료는 `ChatTaskStore.requireActive`로 사용자 일시정지와 미승인 상태를 보호한다. `done`은 대기가 끝나고 모든 단계가 완료·생략된 경우만 허용한다. 일회성 예약 실행 실패는 즉시 `error_stopped`로 남기며 자동 재시도하지 않는다(바쁜 방의 미시작 재시도와 반복 루틴의 연속 실패 기준은 유지).

실행 주체와 근거는 서버가 확인한 문맥으로 연결한다. 외부 MCP의 검증되지 않은 자기보고와 서버가 관측한 실행을 구분한다. 문서가 바뀌면 이전 버전에 대한 평가를 현재 버전의 평가처럼 사용하지 않는다. 결과·실패 원인·산출물 참조·다음 행동은 이어받을 수 있게 남기되 반복 메시지와 전체 원문을 중복 저장하지 않는다.

일반 게시글 화면·페이지 어시스턴트의 이전 판 목록은 `GET /api/posts/:id/revisions?detail=summary`로 본문 없이 조회한다. 미리보기·복원은 `GET /api/posts/:id/revisions/:revision`으로 선택한 본문만 읽으며, 페이지 작업은 읽기 후 화면 리비전을 다시 확인하고 기존 `expectedRevision` 저장을 사용한다. MCP의 판 지정 조회·복원도 같은 `PostStore.revisions`의 단건 조건을 사용한다. 기존 전체 이력 API와 MCP 목록의 발췌 계약, 편집 권한 및 보존 규칙은 유지한다.

댓글은 `postCommentQueries.ts`의 `(created_at, id)` 커서로 루트 40개와 각 루트의 최근 답글 40개를 읽는다. 답글의 추가 페이지는 `parentId`·`before`, 오래된 직접 링크·편집 대상은 최대 3개 `focusIds`로 조회하고 인용 문맥을 별도로 반환한다. 숨김·계정·게시글 범위는 SQL 조회 전에 적용하며 `PostStore`의 게시글 접근 검사를 공유한다. `use-post-comments.ts`가 화면과 페이지 어시스턴트의 조회 상태를 공유하고, `posts.comments_more`·`posts.comments_at`은 조회 작업이다. MCP와 지식 참조는 필요한 최근 댓글 또는 지정 ID만 읽는다. 게시판 도구가 없는 봇의 대체 문맥도 루트와 최근 답글 40개·호출 댓글로 제한한다.

## 페이지 설정 연결

페이지별 공용 설정 항목·필드 허용 목록·권한·경로 매핑과 설정 행 레지스트리는 `shared/src/constants/pageSettings.ts`가 정의한다. `SETTINGS_ROWS`의 ID·한/영 이름·설명·동의어·section/group·mine/shared·권한·advanced 메타데이터를 설정 행, 검색, Ctrl K, 페이지 설정 시트와 어시스턴트가 공유한다. 앱 셸의 `PageSettingsProvider`와 글자 버튼 `PageSettingsButton`은 관리자의 현재 페이지에 맞는 오른쪽 시트를 열며, `page-settings-dialog.tsx`는 선택한 항목만 조회하고 변경 필드만 저장한다. 시트는 Modal의 포커스·닫기·미저장 확인을 재사용한다. 오디오의 작업 설정 등 기존 기능 모달은 별도로 유지한다.

설정 주소는 `/settings?section=<id>&group=<id>&setting=<row-id>`다. `settings-tabs.ts`가 이전 section/view 주소를 정규화하고 `SettingsJumpTarget`은 지연 렌더된 행이 나타나면 상위 고급 접기를 펼쳐 이동·강조한다. 개인 사용자 프로필·플래그는 `section=mine`이며 `/chat/mine`과 같은 화면이고, 공유 기본 언어와 테마는 `general`이다. 설정 › 채팅은 기본·기억·도구 사용·웹 검색·진단·프로필·프리셋·표시 블록·로어북·루틴·판단 기록·공용 플래그를 제자리에서 편집한다. 프로필과 로어북 편집 주소는 각각 `/settings?section=chat&profile=<id|new>`, `/settings?section=chat&lorebook=<key>`다. AI 연결은 AI 연결·모델 슬롯·AI 사용량·AI 프롬프트만 담으며 pi codemode는 채팅의 도구 사용, 답변 진단·원문 기록·채팅당 보관은 진단 그룹이다. 이전 `section=llm&group=log`는 `section=chat&group=judge`로 연결된다.

`chat-workspace.tsx`의 위쪽 탭 순서는 대화(`/chat`)·프로필(`/chat/profiles`)·자원(`/chat/resources?tab=presets|blocks|lorebooks`)·루틴(`/chat/routines`)·내 설정(`/chat/mine`) 다섯이다. AI 연결과 판단 기록은 설정으로 옮겼고, 예전 `/chat/llm`(`group` 유지)·`/chat/judge`는 `app/router.tsx`의 리다이렉트가 `resolveChatWorkspaceLegacyLocation`으로 설정 주소에 보낸다. 설정의 예전 채팅 그룹(`group=profiles|presets|blocks|lorebooks|routines`, `profile=`, `lorebook=`)은 `settings-tabs.ts`가 `pageSettings.ts`의 `CHAT_GROUP_WORKSPACE_HREF` 표로 해당 채팅 화면에 보내고, 설정 검색·Ctrl+K 행도 같은 표(`settingRowHref`)를 따른다. `chat-workspace-screens.tsx`와 `chat-admin-location.ts`가 설정의 기존 편집기·저장 서비스를 재사용하고, 자원의 루틴 옛 주소는 `/chat/routines`, 캐릭터의 프로필 옛 주소는 `/chat/profiles`로 보낸다. 사용량의 판단 기록 링크는 `/settings?section=chat&group=judge`로 간다. 전체 작업 공간은 `page.chat.view`, 프로필·자원·루틴은 추가로 `page.settings.view`를 요구한다. 상단 채팅 설정 시트는 프로필·자원·루틴·내 설정에 적용된다.

어시스턴트 계약은 shared의 `chatPage.ts`·`chatPageAction.ts`와 서버 `chatPageContext.ts`가 관리자·계정 경계를 확인한다. `profile.*`는 `/settings`·`/chat/profiles`, `resource.*`·`lorebook.*`·`block.*`는 두 경로와 `/chat/resources`에서 허용한다. `settings.routine`·`settings.automation_switch`, `settings.user_profile`·`settings.flag`는 `/settings` 외에도 각각 `/chat/routines`, `/chat/mine`에서 허용하고, `settings.judge_filter`와 `settings.default_model`·`settings.default_judge`·`settings.mcp_server`·`settings.mcp_server_draft`·`settings.usage_period`는 `/settings`에서만 허용한다(`/chat/llm`·`/chat/judge`는 유효한 링크지만 설정으로 넘기기만 한다). `settings.chat_options`는 `/settings`의 기억·도구 사용·웹 검색·진단 공용 옵션을 저장한다. 내 설정은 사용자 프로필·플래그와 허용된 페이지 이동 작업만 사용한다.

상단 **채팅 설정** 시트는 `/chat`과 프로필·자원·루틴·판단 기록 화면에서 채팅 활성화·로어 자동 저장·선택 로어 상위 개수·도구 호출 반복 한도·pi codemode·웹 검색 담당·답변 진단·원문 기록·채팅당 보관을 제공한다. 웹 검색 모델·계정당 하루 검색·로어북 추가 키 언어는 설정에만 있다. NovelAI 인증·ComfyUI 서버는 생성 화면에서 직접 편집하며 설정의 생성 엔진도 같은 편집기를 재사용한다.

`/api/page-settings/:scope`는 명시적 설정 권한과 `If-Match`를 요구한다. 일반·미디어·분석·외형은 기존 설정 라우터를 재사용하되 허용된 필드만 입력·응답에 통과시킨다. 비동기 의존성 검사 뒤에도 실제 저장 직전에 권한과 버전을 재확인한다. 네이티브 설정 응답의 `pageSettingsRevisions`는 전송용 정보이며 저장 파일에 쓰지 않는다. 중앙 설정 편집기도 초안 시작 시 버전을 유지해 같은 공용 항목의 오래된 저장을 막는다.

어시스턴트의 `page.settings_open`은 조회 작업, `page_settings.save`는 검토 카드 작업이다. `page_settings` 스냅샷은 원래 페이지 경로와 허용된 설정 범위에 결합되며, 기존 관리자용 `settings.*` 작업을 다른 경로에 개방하지 않는다. 미저장 변경은 `UnsavedSettingsGuardProvider`가 페이지·모달을 합쳐 하나의 라우터 차단기로 보호한다.
