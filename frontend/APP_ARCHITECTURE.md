# CoNAI Frontend Architecture

갱신: 2026-10-13 · React + Vite + Tailwind + TanStack Query + React Router (hash router).
정책은 [AGENTS.md](../AGENTS.md), 서버·AI 연결은 [DEVELOPMENT.md](../DEVELOPMENT.md)를 따른다.

## Runtime
- Dev server: port `1677` (or `FRONTEND_URL`). Vite proxies `/api`, `/uploads`, `/temp`, `/save` to the backend on `1666`.
- Shared API types come from `@conai/shared` (`../shared`).
- Entry: `main.tsx` → `App.tsx` → `AppProviders` + `RouterProvider(appRouter)`.

## Providers (`src/app/providers.tsx`, outer → inner)
`QueryClientProvider` → `RuntimeEventStreamProvider` (SSE bridge into the query cache) → `I18nProvider` →
`ThemeProvider` (applies the saved appearance settings as CSS variables) → `TooltipProvider` → `SnackbarProvider` →
`ConfirmProvider` (`useConfirm()`).

These providers stay mounted through sign-in and sign-out. Both switch accounts with `replaceAuthSession`
(`features/auth/use-auth-status-query.ts`), which drops every cache but three watched queries: the auth status and the public
shared settings (`GLOBAL_APPEARANCE_QUERY_KEY`, `RUNTIME_LANGUAGE_SETTINGS_QUERY_KEY`), which are read again. The SSE bridge connects and the
shared theme and default language apply right after the switch without a reload. Keep account data out of that list.
Do not call `queryClient.clear()` here: it leaves these providers on dead queries.
Regression: `test/runtime-event-queries.test.ts`, which also covers signing out over an unsaved draft.

The app shell also mounts `ChatPageProvider` → `CodexChatProvider`: page registration and the chat dock share the
current screen state. Inside it, `ItemTransferProvider` (copies between the file store and the library) wraps
`ImageViewModalProvider`. See `components/layout/app-shell.tsx`; these providers are not global route-independent providers.

## Routes (`src/app/router.tsx`, pages lazy-loaded in `src/app/lazy-routes.tsx`)

The app root and `/dev/ui` use `RouteFallback` as their `HydrateFallback` while initial `route.lazy` modules load. Page-level `Suspense` uses the same component.
| Path | Feature folder | Permission |
|---|---|---|
| `/login` | `features/auth` | public |
| `/` | `features/home` (image feed) | shell |
| `/access` | `features/auth` | shell |
| `/groups`, `/groups/:groupId` | `features/groups` | `page.groups.view` |
| `/prompts` | `features/prompts` | `page.prompts.view` |
| `/characters` (`?view=catalog\|styles\|refmods`, `?folder=`, `?q=`, `?page=`, `?setting=`, `?new=`) | `features/characters` (캐릭터 tab: 외형 라이브러리 / 캐릭터 카탈로그; 스타일 tab: 그림 스타일 / RefMod) | `page.characters.view`; catalog also needs `content.read` |
| `/generation` (NAI, ComfyUI, workflows, queue) | `features/image-generation`, `features/module-graph` | `page.generation.view` |
| `/wildcards` | `features/image-generation` | `page.wildcards.view` |
| `/public/workflows/:slug` | `features/image-generation` | public workflow page |
| `/images/:compositeHash`, `/images/:compositeHash/metadata` | `features/images`, `features/metadata` | `page.image-detail.view`, `page.metadata-editor.view` |
| `/upload` | `features/upload` | `page.upload.view` |
| `/chat` | `features/codex-chat` (대화) | `page.chat.view` |
| `/chat/profiles` (`?profile=<id\|new>` opens a modal over the list; `folder`, `q`, `page` stay) | `features/codex-chat` (the chat owns profiles; editors live in `features/settings/components`) | `page.chat.view` + `page.settings.view` |
| `/chat/resources?tab=presets\|blocks\|lorebooks` (`&lorebook=<key>` opens a modal over the lorebook list; other params stay) | `features/codex-chat` reuses settings resource editors | `page.chat.view` + `page.settings.view` |
| `/chat/routines` | `features/codex-chat` (루틴) | `page.chat.view` + `page.settings.view` |
| `/chat/llm` (keeps `group`), `/chat/judge` | redirects to `/settings?section=llm` and `/settings?section=chat&group=judge` (`resolveChatWorkspaceLegacyLocation`, route in `app/router.tsx`) | `page.settings.view` |
| `/chat/mine` | `features/codex-chat` reuses `ChatSettingsMine` (내 설정) | `page.chat.view` |
| `/files` (`?file=<id>` opens that file once in its folder) | `features/files`. The legacy `?view=audio&folder=<id>` redirects to the audio route before rendering Files. | `page.files.view` |
| `/posts` | `features/posts` (board and knowledge) | `page.posts.view` |
| `/audio` (the review board by default, `view=review&project=<id>` for one project; `?group=<id>` opens a task, optional `take=<id>` selects a take once; `view=work`, `compare` (A/B inside a task), `history`, `library&folder=<id>`) | `features/audio/audio-page.tsx` (tasks, compare, history), `audio-board*.tsx` + `use-audio-board*.ts` (review board), `audio-folder-library.tsx`, tabs in `audio-tabs.tsx`. Play buttons, seekable waveforms, volume, position memory and repeat are shared from `audio-playback.tsx`. The task editor opens in a modal. Legacy `view=editor` opens it once over the task. The folder view uses shared Files IDs and the global `file:<id>` queue. | `page.audio.view` |
| `/sprite` | `features/sprite` | `page.sprite.view` |
| `/settings` | `features/settings`; `section=mine` redirects to `/chat/mine` and `section=plugins` to `/extensions` (`MOVED_SECTIONS` in `settings-tabs.ts`) | `page.settings.view`; an account without it still follows those two redirects |
| `/wallpaper` | `features/wallpaper` | `page.wallpaper.view` |
| `/wallpaper/runtime` | `features/wallpaper` | separate runtime access flow; outside app shell |
| `/graph` | redirect to `/generation?tab=workflows` | |
| `/dev/ui` | `features/dev-ui-catalog` | dev builds only |

Everything except `/login`, `/dev/ui` and `/wallpaper/runtime` renders inside `ProtectedAppShell` → `components/layout/app-shell.tsx`.
The public workflow route has its own access flow; being inside the shell does not make it a private workflow.

## App shell navigation

The open queue popup reads the visible active schedule count. Only Reservations loads the current 20-row preview page with workflow labels. Leaving that tab cancels the list request and releases the popup's rows. Both queries use the `graph-workflow-schedules` prefix for schedule events. Keyboard focus enters at the selected tab, moves to the list or section heading on page changes and returns to the trigger on Escape.

The queue badge uses `/api/generation-queue/active-summary` even when the newest job falls outside the first page. The open Jobs tab, generation stage and RefMod builds share `useActiveGenerationQueue`. The Review tab pages through the signed-in account's task approvals and failures and, for administrators, failed routines. Selecting a row opens the existing chat or routine editor. Task and routine events refresh their own lists. A connected chat on `/chat` can read the first task page in `taskAttention` and use `chat.open`.

Where the header folds search into the account menu (`useHeaderKeys`), the gallery toolbar shows a search key with the applied filter count (`HomeSearchToolbarKey`) that opens the same drawer. The library search drawer dismisses suggestions on an outside `click`. Collapsing the list on `pointerdown` moves the search, filter and history controls before the pointer is released.

The skip link focuses the current main region without changing the router hash. A mobile sidebar keeps its opener for the entire open interval. `openDialogs()` excludes closed and inert surfaces so the top dialog owns Escape and background shortcuts resume on close.

The `use-overlay-back-close` module registers its `popstate` listener before `createHashRouter`. A direct hash edit creates an entry without `idx`. The listener gives it the next index and a fresh `key` so the single draft blocker can undo and replay the move. `trackHashHistory` follows router writes before the app shell renders. Overlays share the page index and skip their own close prompt during a guarded move.

While a POP is blocked, automatic steps past closed dialogs pause. Once the router rolls back, Stay returns to the open dialog or the page beneath a closed dialog. Leave lets the router replay the original move.

`useOverlayBackClose` adds one history entry per open overlay after React's effect replay. Closing from the UI consumes only its own `popstate` event, and an overlay that opens in the same update adds its entry after that event. Chromium calls `window`'s `popstate` listeners in the order they were added (capture or not), so the hook's module marks the event with a listener of its own; jsdom does not show this. An immediate browser Back still reaches the next open overlay. `entryName` gives the entry a fixed name for a screen that is up again when its page comes back or reloads: it takes up the entry it left there. The phone-width `/chat` uses it (`chat-thread`), so back from a chat opened out of the list returns to the list; a chat reached by a link has no list behind it and adds no entry. `onReopen` shows that screen again when browser forward returns to its entry. Every other entry is worthless once its overlay is gone (forward after a close, back from a page opened over the overlay), so `useOverlayHistory`, used once in the app shell, steps over it, and it names the entry of an open overlay again after a link to the current page replaced the history state. Code that navigates to the page that is open already uses `replace`, as links do: a second entry for the same address makes one back press do nothing. On mobile, the audio task drawer waits for the requested group so switching tasks never opens the previous drawer in between.

`components/layout/app-navigation.ts` is the one navigation model: each built-in page's path, pinnable header key,
menu group (라이브러리 · 만들기 · 확장; `area` for `/characters`, `/prompts`, `/wildcards`, which are pinnable but in no menu; none for `/access` and `/settings`), plus the
enabled plugin pages, filtered by the account's page permissions (names and icons from `page-access-catalog.tsx`).
The header shows the pinned pages and `AppNavGroupMenu` (`app-nav-menu.tsx`; group icons in `GROUPS` of `app-navigation.ts`); below md `AppBottomNav`
(`app-bottom-nav.tsx`) shows the first four pins and 전체 (`/access`, which lists the same groups with the generation area's 생성 block between 라이브러리 and 만들기: `overview` of `useAppNavigation`). Settings and
내 설정 (`/chat/mine`) are in the account menu, which opens pages with `useOpenPage` so a first load is not cancelled when the menu closes. The pins are the shared `general.headerNavigation` page flags in
`headerNavigationOrder` (tool flags show queue, search and account); before `HEADER_NAVIGATION_VERSION` 2 the page flags
meant shown/hidden, so loading an older settings file keeps only the tool flags and starts from the default pins
(`settingsServiceStorage.ts`). While mounted, the bottom tabs set `data-bottom-nav` on `<html>`, and
`--shell-bottom-inset` reserves their room for the shell, full-height pages and bottom-anchored bars (DESIGN_PRESET
"Page layout"). The shell also mounts the files page's audio player as a global mini player
(`audio-library-player-bar.tsx`, lazy) while a file-store track (`file:` key) is loaded, so playback and its queue
survive navigation; it rests on `--shell-bottom-nav-inset` and sets `data-global-audio-bar`, which adds
`--shell-audio-bar-inset` to `--shell-bottom-inset`. Only its close button stops it; `/audio` stops only its own sound
on unmount.

## Layers

Settings use one sidebar list (`SETTINGS_TABS`) and scrolling sections with group links, not inner tabs.
`section`, `group` and `setting` select a section, scroll group and highlighted registry row. `settings-tabs.ts`
normalizes legacy section/view links; `section=llm&group=log` becomes `section=chat&group=judge`. Settings › 채팅 groups that moved into the
chat workspace (`profiles`, `presets`, `blocks`, `lorebooks`, `routines`, `?profile=`, `?lorebook=`) redirect to the owning chat screen
with their parameters; the table is `CHAT_GROUP_WORKSPACE_HREF` in `pageSettings.ts`, which also sends those registry rows' search and Ctrl K results
(`settingRowHref`) straight to the chat screen. `shared/src/constants/pageSettings.ts`
defines names, descriptions, synonyms, storage scope, permission and advanced metadata. Page search, Ctrl K and the
right-side contextual settings sheet reuse it. `SettingsAdvanced` is local to its group; editor-dialog switches
remain independent of page disclosure state. Generation's `nai`, `comfyui`, `pacing`, `schedules` anchors are stable;
connection controllers and dialogs are imported from image-generation without duplicating their API operations.
Settings › 채팅 keeps 기본, 기억, 도구 사용, 웹 검색, 진단, 판단 기록 and 공용 플래그. 프로필, 프리셋, 표시 블록, 로어북 and 루틴 belong to
the chat workspace (`/chat/profiles?profile=<id|new>`, `/chat/resources?tab=…&lorebook=<key>`, `/chat/routines`); `chat-admin-location.ts` builds
their links and the links to Settings › AI 연결 / 판단 기록. Closing a lorebook modal removes only `lorebook`; saving `new` / `new-account`
replaces it with the saved key while keeping the modal and any later draft edits open. Both editors use the shared navigation guard and `closeOnBack={false}`.
Settings › AI 연결 contains
only AI 연결·모델 슬롯, AI 사용량 and AI 프롬프트; pi codemode belongs to chat's 도구 사용, diagnostics to 진단.
The usage dashboard's judge link opens Settings › 채팅 › 판단 기록.
Personas and flags live only at `/chat/mine` and plugin management only at `/extensions`; their registry rows stay in settings
search and Ctrl K and open those pages (`settingRowHref`). NovelAI authentication and ComfyUI
server editors are available directly on generation screens as well as Settings, without a Settings-management link.
- `src/components/ui/` — design-system primitives (Button, IconButton, Panel, Section, Modal, Input, …). No feature
  knowledge, no API calls. Visual rules live here.
- `src/components/common/` — shared composites built from `ui` (segmented controls, page-with-sidebar / sidebar
  column / two-pane layout, media card, page toolbar, selection bar, tag/prompt result blocks). May know app concepts, not a single feature.
- `src/components/layout/`, `src/components/media/` — app shell and shared media helpers.
- `src/features/<name>/` — pages, feature components and hooks. Features do import each other today (mostly
  `images`, `search`, `groups`, `auth`); when something is reused widely, move it down to `components/common` or `lib`.
- `src/lib/` — API clients (`api-*.ts`), query client, appearance/theme system, formatting utilities.
- `src/types/` — frontend-only view types.

Dirty open `Modal`s use `lib/use-unload-guard.ts` for the browser reload/tab-close warning. On a POP to another page index,
the shared blocker uses the open dialog's warning if no page guard applies. Back within the same index keeps the dialog's
own close confirmation. Routed dialogs with `closeOnBack={false}` keep their page guards. `lib/use-debounced-persist.ts` writes a stable owner's
draft after a delay and flushes pending edits on owner change or unmount.

## Character library

Chat and the appearance library are independent features. `/characters` offers only 외형 라이브러리 and 캐릭터 카탈로그;
profiles live at `/chat/profiles` and may optionally borrow a library look in the editor's 외형 section (unlinked by default).
The profile list uses the same sidebar/toolbar/card-grid frame and generalized folder navigation/path helpers as
appearance settings, but reads its own admin-only profile folder tree. `chat-settings-profiles.tsx` queries SQL pages
by `folder`, `q`, `page`; `profile` opens `ChatProfileRouteModal` over the mounted list without discarding that location.
Closing and browser back use the shared unsaved-change guard (`closeOnBack={false}`); saving a new profile replaces
its URL with the saved id while keeping the dialog open. Conversation menus open the same `ChatProfileEditorModal`
in place for accounts with `page.settings.view`. Card hover and context menus share copy/move/delete actions.
Moves use revision-checked profile
updates; scoped reorder preserves other pages and folders. `chat-profile-groups.tsx` provides shared folder headings
and ordering for profile selectors, using only server-authorized directory paths.

`features/characters/character-library-page.tsx` owns the folder tree, paged name search and editor URL state.
`lib/api-character-library.ts` uses `/api/character-library`; shared contracts live in
`shared/src/types/characterLibrary.ts`. Access is `content.read`/`content.edit`/`content.delete`, header key `characters`;
candidate generation needs administrator access.

- `use-character-setting-editor.ts` preserves drafts and checks revisions; on a stale revision it merges non-overlapping
  changes and retries once, otherwise asks the user to resolve the conflict.
- `components/character-setting-appearance.tsx` reuses settings' `character-appearance-editor.tsx` and
  `use-character-setting-runs.ts` for setting-owned asset batches and expression groups.
- Settings' `chat-profile-character-link.tsx` and `use-profile-character-link.ts` distinguish no link, synced look and
  detached copy. A synced profile edits the setting first, then saves the profile; unresolved conflicts stop that save.
  Background and its generation remain profile-owned.
  Detached/unlinked drafts show the source expression group read-only until saving copies it; missing/inaccessible
  groups show a note. `ensureProfile` persists pending link changes before dependent stores/profile-owned generation.
  Proposal cards refuse synced look-only changes and confirm saving only the remaining fields in mixed proposals.
- Generation's `character-setting-load-button.tsx` copies tags and optional reference into NAI/Codex/ComfyUI forms;
  later library changes do not update those forms. NAI reference placement is independent of character prompt rows.
- 생성에 쓰기 on a setting or an art style, and 생성에 넣기 on prompts, go through `useSendItemToGeneration`
  (`use-generation-carry.ts`; null where the generation page is out of reach). The one item waits in
  `history-settings-load-store.ts` until a form uses it. `LibraryLoadRow` hands a character or style to its load button,
  which picks it as its picker would (`held-item-pick.tsx`); `GenerationCarryStrip` writes prompts into an empty field and
  asks 바꾸기 / 뒤에 붙이기 on a filled one. Where nothing takes it (ComfyUI home, module graph, reservations)
  `HeldItemStrip` shows it with 치우기.
- `module-graph-character-setting-input.tsx` selects `character_setting_id` on a node card/inspector, mutually exclusive
  with `profile_id`. Workflow run inputs still use a numeric field rather than this picker.
- `use-character-library-chat-page.ts` registers `character.*`; the profile adapter exposes `profile.draft` with
  `characterLink` and reviewed `profile.character_save`. Generation adapters expose `character_setting.insert` through
  `use-chat-character-setting-insertion.ts`. Shared action permissions and path checks remain authoritative.
  The profile adapter refuses switching settings over a dirty synced draft, requires `content.edit` for synced
  appearance edits, exposes up to 50 `syncedProfiles` names and separates background from setting-owned `profile.assets`.
- Runtime topic `characters`, event `characters.changed`, refreshes affected library/profile queries through
  `features/runtime-events/use-runtime-event-query-bridge.ts`.

See the [user guide](../docs/GUIDE/CHARACTER_LIBRARY.md) and [backend/code map](../DEVELOPMENT.md#캐릭터-라이브러리와-외형-재사용).

## i18n
- `useI18n().t(...)` with inline `{ ko, en }` dictionaries, or catalog keys from `src/i18n/resources/<feature>.ts`.
- Route catalogs register lazily with the page (`loadRouteModuleWithCatalog`). Default language `ko`.
- Korean UI copy uses casual 반말.

## Design system
See [DESIGN_PRESET.md](DESIGN_PRESET.md) ("The Silent Curator", flat page, spacing and hairline rows, button variants, tokens) and the
live catalog at `/#/dev/ui`. Use `components/ui`; the `[ds/*]` lint guards in `eslint.config.js` flag bypasses.

Touch (pointer: coarse), both done once in the shared components: `Button` sizes under 40px get an invisible 40x40 hit area (`TOUCH_TARGET` in
`components/ui/button.tsx`, an `::after`; keys that are absolute/fixed/sticky keep their own position), and `Tip` shows its tooltip after a
~0.5s hold, drops the click that follows the lift and hides again ~1.5s later (`lib/touch-hold.ts`, test `test:touch-hold`).

Generation page below sm (640px): the engine status (`#generation-toolbar-status`, panels portal into it via `useToolbarStatusTarget`) and the
layout preset picker/editor entry move into the Generate bar's "…" menu (`components/generation-phone-menu.ts`, `GenerationLayoutMenuItems`);
layout editing keeps its controls in the toolbar. Prompt rows (`TextSegmentSpreadsheetInput` over `WildcardInlinePickerField`) put `@`, preview,
preset and delete in one 40px strip under the text area below sm.

### Generation area

`features/image-generation/generation-area.ts` is the one source of the six screens (생성 · 예약 작업 · 캐릭터 · 스타일 · 프롬프트 · 와일드카드)
and of `resolveGenerationScreen(pathname, searchParams)`: `/generation` is 생성 with any engine tab, the module graph
(`tab=workflows`) included; `tab=reservations` is 예약 작업. `/characters` with `view=styles` or `view=refmods` is 스타일, any other
view is 캐릭터; `CharacterViewSwitch` shows only the open tab's views.
`generation-area-layout.tsx` is the layout route around `/generation`, `/characters`, `/prompts` and `/wildcards`; it renders the shared
`AreaTabLayout` (`components/common/area-tab-layout.tsx`, also the chat workspace's row) for the screens the account may open (hidden
below two). The row's height is `--page-top-offset`: sticky on the three pages (PageWithSidebar and PageToolbar stick below it), scrolling
with the page on `/generation`, whose fixed-height layouts subtract it. The generation page's toolbar on 생성 is one row of engine icons with the
name in the tooltip (NAI · Codex · API · ComfyUI · 모듈 그래프); 예약 작업 has its own PageToolbar instead. `image-generation-tabs.ts` remembers the last engine
tab and its ComfyUI workflow in this browser (`rememberGenerationTab`, `lastGenerationPath`; NAI when none); 생성에 쓰기 and 생성에 넣기 open it. The header's 생성 link also lights on an area page that is not pinned (`alsoActiveOn`,
`isNavLinkCurrent`). Tests: `npm run test:generation-area`.

### Item tools

`features/item-tools/` gives a library item and a file-store file (파일함) the same tools on every screen. Add a tool there, not on one screen.

- `useItemMenu({ onLeave, onDeleted })` returns `(item, slots) => ActionMenuEntry[]`, the one ordered ⋯ list. Call the hook once per
  screen and pass what only the screen can do as `ItemMenuSlots`. An image list passes `useTileMenu(access, onDeleted)` as `getItemMenu`.
- `useOpenPage(onLeave)` goes to another page from a menu and closes the viewer, sheet or phone chat over it only after the address
  changed. `useShowPage` closes them without navigating.
- `useItemTransfer()` saves items to the library or the file store, asks for the folder and opens the copy that is already there. It is null
  on public pages and the wallpaper: leave the entry out there. `useBulkSave` runs the same saves over a selection.
- `LibrarySelectionActions` / `FileSelectionActions` are the selection bar buttons. `useStartMediaTagJob` starts the `media-batch-tag` job;
  its card outlives the selection and the page, and `MediaTagJobResume` in the shell brings it back after a reload.
- `useChatReferenceEntry` (`features/codex-chat/chat-reference.tsx`) is the one 채팅에 참조 entry outside the chat.
- `usePaletteItem(anchor, entries)` (`components/layout/command-palette-launcher.tsx`) offers the open item's ⋯ list in the Ctrl/⌘+K palette.
  Call it where that list is drawn, never for tiles or rows. Entries need a text label.
- `FilePreview` shows stored pictures and videos in the gallery viewer (`file-media-viewer.tsx`). Calls on a file that may be a chat
  attachment take the entry (`StoredFileRef` in `lib/api-files.ts`), not its id, so they reach the private routes.
- The gallery viewer closes when the pathname changes. `ImageDetailMedia` shows the video edit tools only with `videoTools`.
- The assistant's `page.send_item` runs entries of the same list (`send-item-page-action.tsx`); a new target needs an entry first.

## Assistant integration and performance

- New page features include an assistant path: register bounded fields/data/actions with the page context and reuse
  the native state setters/API. Follow the shared action schema, permission mapping and view/draft/commit tiers.
- Server-side automation uses MCP tools over the same domain services. A navigation entry alone is not full feature support.
- `chat-workspace.tsx` provides 대화 · 프로필 · 자원 · 루틴 · 내 설정 in that order; non-admin accounts see
  대화 and 내 설정 only. `chat-workspace-screens.tsx` switches 프리셋 / 표시 블록 / 로어북 inside 자원 and redirects its
  legacy routines tab to `/chat/routines`; the character page redirects legacy profile links to `/chat/profiles`.
  The shared `chatPagePermission` map gives the management paths `page.settings.view`, `/chat/mine` `page.chat.view`.
- `ChatSettingsRoutines` keeps one 50-row page under the `chat-routines` query prefix. SSE refreshes the visible page. Without SSE, any active routine keeps the 10-second fallback. The connected assistant gets previews and `routinePage` bounds and moves with `settings.routine_page`. Row edits and `?routine=<id>` load a separate snapshot until close. Existing routine actions send the reviewed or auto-approved `nativeRevision` as `If-Match`, including for IDs outside the visible page. Only edits fetch the instruction again and recheck the page before saving.
- `chatPageActionAllowed` allows `profile.*` on `/chat/profiles` (and, as before, `/settings`); `resource.*`, `lorebook.*`, `block.*`
  additionally on `/chat/resources`. `settings.routine` / `settings.automation_switch` also work on `/chat/routines`,
  `settings.user_profile` / `settings.flag` on `/chat/mine`. `settings.judge_filter` and `settings.default_model` / `default_judge` /
  `mcp_server` / `mcp_server_draft` / `usage_period` work on `/settings` only; `/chat/llm` and `/chat/judge` stay valid page links
  (`chatPagePermission`) but only redirect.
  `settings.chat_options` stays on `/settings` for memory, tool use, web search and diagnostics.
  `backend/src/services/codex-chat/chatPageContext.ts` rechecks access and restricts personal settings to account-owned actions.
- The open profile modal retains `useProfileEditorChatPage` / `ProfileAssistContext`, with priority over its mounted
  library adapter. The chat dock remains usable beside it; draft links, synced-look checks and reviewed saves are unchanged.
- The lorebook modal retains `useSettingsEditorChatPage` at priority 20 over the mounted resource list's priority 5;
  `lorebook.entries` and reviewed `resource.save` keep the same draft, revision-conflict and permission boundaries.
- The header's 채팅 설정 sheet covers enabled, lore auto-save/selection count, tool round limit, pi codemode, web engine,
  diagnostics enabled/raw capture/per-chat retention on `/chat`, its management screens and `/chat/mine`. Web model, daily search
  limit and lorebook second-key language stay Settings-only (`shared/src/constants/pageSettings.ts`).
- Chat thread queries/selection live in `features/codex-chat/use-chat-thread-data.ts`; transcript windowing, streaming
  follow and focus restoration live in `use-chat-transcript-window.ts`. Both chat layouts share them.
- The chat view delegates the composer (`chat-composer.tsx`), live turn state (`chat-live-state-provider.tsx`),
  streamed messages (`chat-streaming-surfaces.tsx`) and portraits (`use-chat-portrait.ts`), so typing and streaming
  do not re-render the whole view. Directory events share one coalesced refresh (`chat-query-refresh.ts`); tail-only
  changes refetch active threads' tails after in-flight reads settle; sends and read receipts patch room lists locally.
  The chat gallery uses the shared virtualized media list and polls only pending work. Page registration detects
  content changes without serializing payloads.
- Context settings responses patch the open row with `applyChatThreadUpdate`; an interrupted read is invalidated.
  Chat edit mutations may request `?tail=N` (1–500), returning a bounded transcript with `messagesFrom` when older
  messages remain; reply edits and variant switches also return `changedMessage` and `previousContextRevision`.
  Without `tail` the legacy full response remains. `applyChatThreadDetail` merges the loaded range safely.
- Streaming Markdown is split by `chat-markdown-stream.ts` and parsed block by block; saved messages parse as one
  document. Resolved generation thumbnails use the thread media map; unresolved history is fetched and polled.
  `/chat` shares the sidebar's paged room cache: page-assistant `data.threads` contains loaded rooms only,
  `roomsHaveMore` signals more, and `list_chat_rooms` finds others. An open chat shows loading/error states rather
  than the new-profile picker.
- Group cover requests use `lib/batch-loader.ts` and the group/auto-folder `preview-images?ids=` routes (up to 100
  distinct IDs, same image-view access as individual previews). Group rematch jobs use `useRuntimeJobAction`:
  `resumeKind` follows all-group/rebuild jobs, while `resume: {key, find}` follows the selected group's
  `GET /api/groups/:id/auto-collect`. A readable job may include `viewerCanCancel: false`.
- Post galleries and SNS slides batch image records (`usePostMediaRecords`) and share per-hash `['post-media', hash]`
  records. Group hierarchy-only refreshes skip media queries. Feed-safety caches keep only current items.
- Workflow chat builds graph signatures/snapshots only while a chat is connected. Generation panels share
  `useHistorySettingsLoad`, `useGenerationImageSaveOptions` and `usePortalTargetById`; private and public Comfy
  workflows share `useComfyWorkflowDraft` (account-scoped, debounced, flushed on switch/unmount) and field validation.
  Ticking clocks use `lib/use-now.ts`; result progress ticks inside its own component.
- The Save picker and private/public artifact explorers use server search and 60-item cursor pages over a directory
  snapshot and keep their virtualized grids.
- `requestJson` handles raw responses; `requestApiData` handles envelopes, localized fallbacks and required data while
  preserving `ApiRequestError` status/code/data. Revision-checked settings drafts share `useSettingsDraftSlot`;
  general settings keep per-section saving. Long maintenance work (scan, verify, metadata re-extraction) runs as
  runtime jobs followed with `useRuntimeJob`/`useRuntimeJobAction`.
- Posts share `use-post-comments.ts` between the page assistant and rendered threads. Root/reply cursors load bounded
  server pages; focused comments and quote context do not require downloading the entire discussion. The post editor
  guards unsaved navigation and Cancel; on 409 it keeps all draft fields while the user loads a latest revision, then
  the next save overwrites that revision.
- Preserve the shared virtualized list in `features/images/components/image-list/` (Virtuoso + ViSelect), stable media
  identity, bounded loading and video preview lifecycle. Do not build a separate engine per page.
- Container masonry pagination checks both the request state and viewport distance after each page; filtered-out pages must not permanently lock loading at the same visible item count.
- Library selection uses `components/media/media-library-browser.tsx`: the group tree, server prompt/tag search,
  media/tool filters, sorting and virtualized list share the post attachment layout. `media-library-picker.tsx` adds
  the modal and reference selection for chat, settings, wallpaper and sprites. Posts embed the browser with mixed
  attachment ordering and group insertion; generation inputs embed it in their System tab and retain their existing
  import/conversion flow. Pass media kind, selection limit and initial group as options; do not fork the browser.
  Page assistants keep using each feature's existing hash-based draft/action contracts and domain APIs.
- Keep expensive work out of input/scroll/render paths. Reuse the query cache and runtime event bridge; invalidate
  affected data instead of refetching every list. Keep page snapshots and tool responses bounded.
- React Compiler is configured in `vite.config.ts`. Preserve the default compiler path; use the existing compiler-off
  build only to investigate a demonstrated compatibility issue, not as the default optimization strategy.
  `CodexChatViewContent` and `WallpaperEditorPage` compile again. `shared/package.json` declares `"sideEffects": false`, and
  Rolldown `codeSplitting.groups` keeps stable vendor chunks and puts the rest of the start-up shell (`$initial`) in one `app` chunk.
- The image editor engine (`editor-engine.ts`) sizes its undo history by device memory (128/256/512MB) and releases
  its canvas and history in `dispose()`.

## Checks

Optional extensions live in `features/plugins/`: `/extensions` is the launcher, package management and operation view, and `/ext/:pluginId/:pageId`
hosts an opaque `sandbox="allow-scripts"` iframe. Use the private MessageChannel SDK, never inject plugin code
into the app bundle. Installed plugins use native account permissions; opening a page does not require file access.
Direct app calls execute normally, while assistant changes and explicit save proposals keep host review cards.
File selection is bounded opening context. `useUnsavedSettingsGuard(..., true)` also guards query changes that replace
the selected files. Keep the parent's `frame-src 'self'` policy and the dedicated asset proxy in Vite.
See [plugin contracts](../plugins/README.md).

Unsaved-change guards register through `useUnsavedSettingsGuard` (`features/settings/use-unsaved-settings-guard.ts`).
Its provider in the app shell owns the app's only `useBlocker`, because React Router consults just the last registered
blocker; never call `useBlocker` elsewhere. Pass `true` to also guard query changes, or a stable
`(current, next) => boolean` for a narrower scope (the workflows tab). Page editors use `useEditorPageGuard` (same
file), which wraps it and lets the editor's own navigation after a save or delete through (`allowNavigation`). Sign-out
uses `useConfirmedExit` (same file): it asks before the request and passes only its own move to `/login`. Page editors'
Ctrl/⌘ S goes through `usePageSaveShortcut` (`lib/keyboard-shortcut.ts`).

`npm run typecheck`, `npx eslint .`, `npm run build` (run in `frontend/`).
