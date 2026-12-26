# CoNAI web extension API v1

For the authoring workflow and the maintained inventory of shared host extensions, read the [plugin development guide](../docs/GUIDE/PLUGIN_DEVELOPMENT.md). A plugin task that adds or changes shared host connections must update that guide and the relevant contracts here in the same change, including when the initiating package is private.

Graph workflow HTTP saves accept optional `expected_revision` from the full workflow record; schedule creates accept `expected_graph_version`, schedule updates accept `expected_revision`, `expected_graph_version`, and `expected_status`, and schedule pause/resume accept `expected_revision` and `expected_graph_version`. Schedule list records expose `revision` and the current `workflow_version`. A mismatch returns 409 without applying the write. Graph `version` tracks graph snapshots and never rewinds; graph `revision` also covers metadata. Schedule `revision` advances on configuration, status, or stop-reason changes, not routine run bookkeeping. Use the explicit schedule resume endpoint after review. ComfyUI workflow updates retain the optional `If-Match` header from `assistant_revision` and check it in the same write transaction as the update. Omitting these tokens preserves legacy unconditional writes; there is no automatic merge or retry.

This directory contains the shared SDK and four installable development examples, not automatically installed app features:

| Example | Demonstrates |
| --- | --- |
| `text-editor` | File reading, draft editing, page assistant actions and host-reviewed saving. The app already has a built-in document editor. |
| `app-workbench` | Native app tools, project access and headless server actions. |
| `chat-instructions` | A trusted server module, persistent rules, chat hooks and an MCP tool. |
| `generation-helper` | A generation layout block that reads and fills the screen's form, a button next to Generate and the generation queue hooks. |

`moss-bbox-studio` is an official feature plugin rather than an example. It ships inside the app build: `backend`'s `build:bundled-plugins` runs `node scripts/build-plugin.mjs --bundled <name>` (add a name there for another official plugin), the SEA/portable builds copy `bundled-plugins/` next to the app, and the server installs it at startup, off by default. Official packages can be turned on and off only; removal and any ZIP, Git or editor install over the same ID are refused, and an app update replaces them in place keeping the on/off state and data. It is: a MOSS-Image layout (bounding box) editor that builds the JSON prompt, queues it on a registered ComfyUI workflow through its Marked Fields, and reads layouts back from existing images. It also shows the `opensImages` page and `api.launch`, below. `hyperframes` is official as well: HTML video authoring whose server module installs its renderer with npm on request and runs it as a child process with the host's Chromium and FFmpeg (see its README).

`agent-pc` is an official bundled plugin as well: it embeds isolated Docker Agent PC displays (KasmVNC) through the administrator-only HTTP/WebSocket proxy at `/api/agent-pc/instances/:id/display/`, organizes workspace files like a file explorer (folders, move, rename, recursive delete, previews, thumbnails) and transfers them directly with CoNAI via `/api/agent-pc/instances/:id/files*` and the `agent_pc_pull_file` (one `remote_path` or up to 20 `remote_paths`)/`agent_pc_push_file` MCP tools (both default to the calling profile's own PC), provides deployment-agnostic install guides (Docker Compose, standalone Docker, Coolify), ships a bundled English EGO browser skill (`skills/agent-pc`), and automates External MCP + dedicated Agent profile registration via `/api/agent-pc/instances/:id/setup`.

The root `npm run dev` builds the shared package and official plugins before startup. [Run the PC container separately](../docs/GUIDE/DOCKER.md#실행). Enabling the bundled plugin does not start Docker.

The admin connection check expects HTTP 200 and `{ "service": "conai-agent-pc", "status": "ok" }` from the PC's `/health` endpoint. The response may include additional fields. Proxies must also route `/health`. Display authentication and MCP tool discovery have separate results.

PC connection details and automatic setup are separate writes. A new PC cannot take an external MCP ID registered to a different endpoint (409). A changed display address requires a new password if one was stored. The server reuses an MCP token only for the same HTTP endpoint and ID. To change the endpoint, submit `registerMcp: true` and a new `mcpToken` to setup. A mismatched registration cannot supply file credentials or a ready status. If the PC changes during discovery, setup returns 409. Reload before retrying. The saved details and any completed MCP registration remain in place.

Agent PC uses the host's admin-only `GET /api/chat-routines/profiles/:profileId` for schedules. It returns `data: { items, nextBefore, paused }`. Each page contains up to 50 newest-first summaries for dedicated and direct rooms. Pass `?before=<nextBefore>` for the next page. A null cursor ends the list. Group rooms and instructions are omitted. Only the requesting account's rooms have a non-null `threadId`. The original list endpoint is unchanged.

On updated hosts, administrators can use `GET /api/chat-routines/page` for `data: { items, total, hasActive, previousBefore, nextAfter }`. Rows are in ascending ID order, up to 50 per request. Pass a non-null cursor as `before` or `after` (exclusive positive IDs, one at a time). Only `preview=1` includes `messagePreview` and `messageHash`. Read `GET /api/chat-routines/:id` for the full instruction and `revision`. The optional `If-Match` header checks that revision on PUT, DELETE and POST to `/:id/pause`, `/:id/resume` or `/:id/run`. A mismatch returns 409 before any change or run. Page actions use the revision captured at proposal or auto-approval. The SDK and full array reads at `GET /api/chat-routines` with or without `threadId` are unchanged.

For repeating routines, both successful and failed runs count toward `maxRunCount`. At the limit, the host clears `nextRunAt` and rejects activation. Manual runs remain available. Omit `maxRunCount` on edit to keep the limit or send `null` to remove it.

Use `api.navigation.open('/chat/routines?newProfile=42')` to preselect a profile or `api.navigation.open('/chat/routines?routine=7')` to edit a routine. Both links open the existing editor without saving or running anything. This requires the updated host and leaves the SDK and assistant approval rules unchanged. The plugin's `agent-pc.select_instance` action accepts `tab: 'routines'` and a help `topic` in addition to the previous views.

Build an example with `node scripts/build-plugin.mjs text-editor`, then upload `build-output/plugins/text-editor.zip` at `/#/extensions` and enable it as an administrator.

[Video Canvas](video-canvas/README.md) is a bundled video editor. Its timeline combines library media, audio candidates, generated takes, overlays, captions, and dissolves. The node view manages Director workflows, seeds, reference inputs, and chained generation. The editor renders MP4 through FFmpeg in a plugin job. The node view uses `join_videos` for the original takes. Both views, 21 page actions, and 13 headless tools share account-scoped storage and revision checks. Connect the open page in chat to work with the selected clip and playhead. Page waits last up to 15 seconds and headless waits last up to 120 seconds. Project deletion requires a person or a commit card. Headless generation proposals wait for a person to approve or discard the proposed take. The plugin uses the existing SDK. For DaSiWa MiniMax H3 Director, expose the Director and a numeric seed as Marked Fields. `workflow_options` detects these fields. A field's role takes precedence over its name. Use `seed` for the numeric seed, `positive` for the generation prompt, `video_input` for the upscale input, and `custom` to opt out of automatic selection.

Personal packages belong in `local-plugins/<plugin-name>/`, excluded from Git and Docker build contexts. Build them explicitly with `node scripts/build-plugin.mjs --local <plugin-name>`; ZIPs go to `build-output/local-plugins/`. Keep package-specific documentation and tests under `local-plugins/` too. These local sources need a separate personal backup; a repository clone does not include them. Public examples and host tests must not depend on personal packages.

## Package contract

### Chat profile folders

`llm.profiles()` and `llm.profile({profileId})` add optional `folderId: number|null`,
`folderPath: Array<{id:number,name:string}>`, and `sortOrder: number`. Older hosts may omit them (top level, existing
order). These are profile folders, never appearance-library folders. Only paths to usable profiles are returned;
do not infer or fetch hidden sibling names. Display root profiles first, folder paths by segment name, profiles within
each folder by `sortOrder` then id. `details.folderId` (administrators' `details` only) is the persisted nullable reference.

Native admin REST `/api/codex-chat/admin/profile-folders` owns list/create and `/:id` update/delete. Profile updates
keep the existing optional revision/conflict contract. Folder deletion atomically reparents profiles and child folders;
duplicate names reject the entire write. Moved profiles append to the destination, preserving relative order when a
folder is deleted. Global profile directories use the same root-first/name-ordered depth-first folder order as pickers.
MCP `manage_chat_profile_folders` lists immediately but proposes create/rename/move/delete as `profile_folder` cards.
Approval through `/api/chat-proposals/:id/apply` checks the live administrator, chat ownership and reviewed snapshot,
then commits the domain change and receipt atomically; repeats or stale cards are rejected. Deletion needs no connected page.
Profile setup proposals accept `folderId` (`folder_id`) and retain review/conflict checks.

### In-app authoring and distribution

Administrators can create inactive source drafts in Extensions → Plugins, copy an installed package for editing, edit text/add/rename/delete files, upload binary assets, review and apply a package, and export a distributable ZIP. Installed exports contain package assets only; server databases, plugin data directories and account settings are never included. The host SDK is included in new drafts and shipped with backend builds (`backend/dist/plugin-sdk`, copied beside portable/SEA applications). Existing drafts keep their SDK until explicitly edited or replaced.

All authoring HTTP calls live under `/api/plugins/authoring`, behind the existing authenticated host header/origin check and a live administrator check:

| Route | Contract |
| --- | --- |
| `GET/POST /drafts` | List up to 32 drafts / create with `{requestId, pluginId, name?, fromInstalled?}` |
| `GET/DELETE /drafts/:draftId` | Read metadata and file names / delete with `{revision}` |
| `POST /read` | `{draftId, target?, revision?, offset?, limit?}`; bounded UTF-8 text, UTF-16 character offsets and continuation |
| `POST /changes` | `{draftId, revision, requestId, operations}`; atomic `write/edit/move/delete`, up to 32 operations and 8MiB input |
| `POST /upload` | Multipart `file`, `draftId`, `revision`, `requestId`, `target`, `replace`; maximum 4MiB |
| `POST /review` | `{draftId, revision}`; validated manifest, changed-file summary against the package installed now, `baseDigest`, `installedDigest` (null when not installed), `conflict: 'none' \| 'changed' \| 'removed'` (the installation moved away from the draft's base or was removed) and built-package digest. A conflict is reported, not refused |
| `POST /install` | `{draftId, revision, digest, installedDigest, enabled}` from the reviewed package; installs only while the installation and activation state are still what the review saw (409 otherwise), replacing that installation; existing administrator approval boundary |
| `POST /export` | `{draftId, revision}`; validated package ZIP |
| `GET /installed/:pluginId/export` | Current installed package ZIP, including disabled packages |

Draft source is stored separately from installed code with a whole-draft revision. A stale edit or reviewed revision is rejected. Stable request IDs make create retries and the most recent edit retry idempotent; older edit retries conflict instead of replaying. Assets retain their binary bytes. Drafts share a 128MiB total storage limit and explicit deletion; package limits below still apply. Builds have deterministic timestamps/digests. Apply checks the installed base digest to prevent one draft from overwriting another installation. Repeating the same applied package is safe; applying an older package after a different update conflicts. No code is executed during draft editing, package validation or export. A new installation stays disabled; updating an enabled package retains data and restarts the existing runtime.

Administrator direct chats with `configure` scope use `list_plugin_drafts`, `create_plugin_draft`, `read_plugin_draft`, `edit_plugin_draft` and `prepare_plugin_install`. They reuse this service and expose no installation/activation or approval tool. `prepare_plugin_install` returns `needs_human_review` and a management link. External unbound MCP keys, board calls and plugin execution contexts cannot access these authoring tools. The connected editor's `plugin_author.*` page actions use view/draft operations and reviewed create/save/install commits. The SDK's native HTTP bridge continues to exclude host administration.

`plugin.draft.changed` uses the existing SSE stream's `plugins` topic, administrator-only delivery and only a draft ID. It invalidates the relevant draft/list queries; unsaved editor text is preserved. Functional execution, external dependencies, npm installation and source bundling are outside package validation. Host upgrades are required for these routes, tools and editor; no plugin manifest API version change is required. Boundary coverage is in `backend/test/plugin-authoring.test.ts` (revision/digest conflicts, retries, binary export/reinstall, private-data/link exclusion, HTTP/MCP permissions and revocation), alongside the existing plugin runtime tests.

### Git repository installs

Administrators can install and update a plugin from a public HTTPS repository on GitHub (github.com), GitLab (gitlab.com or self-hosted) or Gitea/Forgejo (codeberg.org or self-hosted). The host resolves the branch/tag/commit through the host's HTTPS API, downloads the archive of that exact commit (32MiB cap, public addresses only, no `git` binary, no tokens) and builds the package like `scripts/build-plugin.mjs`: only the plugin folder (`path`, empty = repository root, must contain `plugin.json`) is used; dot-files/folders, Markdown and file types a package can't hold are skipped and listed; links, encrypted entries, traversal and oversized files are refused; the host SDK (`conai-plugin.js`/`.css`) replaces any repository copy. The normal package limits and manifest validation below apply. Commit the built, runnable files; no build step runs.

| Route (administrator) | Contract |
| --- | --- |
| `POST /api/plugins/sources/review` | `PluginSourceInput` → `PluginSourceReview`; installs nothing; the review lives 10 minutes in memory (at most 8) |
| `POST /api/plugins/sources/install` | `{reviewId, digest}` → `PluginInstallResult` (201 new / 200 update); the reviewed bytes, refused when the installed package or its enabled state changed since review; a retry after success only ensures the link |
| `POST /api/plugins/sources/check` | `{pluginId?}` → `PluginSourceCheck[]`; resolves each linked ref to its latest commit, never downloads or installs |
| `DELETE /api/plugins/:pluginId/source` | Unlink only; the plugin stays |

Administrator plugin lists and install responses carry `InstalledPlugin.source`. A ZIP or editor install over a linked plugin keeps the link and reports `modified: true`; removing the plugin drops it. Updates are never applied automatically; the `check_plugin_updates` MCP tool only checks. Host upgrade required; no SDK or manifest change.

### Opening a page with an image

A page with `"opensImages": true` is listed in the ⋯ menu of an image's detail view (still images, page and viewer) as "<page title>에서 열기". Alternatively, `"opensImages": {"prompt": "<regex source>"}` tests the positive prompt with a JavaScript `RegExp` without flags. A match promotes the action to a visible `IconButton` immediately before ⋯, with the page's manifest icon and the same tooltip/aria label, and removes it from the menu. A non-match stays in the menu. Invalid regex sources are rejected during manifest validation; trusted patterns have no length cap or sandbox. `false` or omission disables the entry. Choosing either action navigates to `/ext/<pluginId>/<pageId>?image=<compositeHash>`. The host accepts only a 32- or 48-character hexadecimal hash, ignores `?image=` for pages without a truthy `opensImages`, and passes it to the page once, in the connect message. It then takes the parameter out of the address, so a reload or a reopen starts without the image. The SDK exposes it as `api.launch`:

```js
const api = await connectPlugin(handlers);
if (api.supports('launch.image') && api.launch?.image) {
  const hash = api.launch.image.compositeHash; // an identifier, not a grant
  const detail = await (await api.app.fetch(`/api/images/${hash}`)).json(); // normal account permissions apply
}
```

`api.launch` is `null` when the page is opened another way and on hosts without the feature. The hash grants nothing: reading the image, its metadata or media uses the same native routes and account permissions as any other call. No approval, revision or retry semantics change. Requires a host and SDK that list `launch.image` in `api.host.features`; older hosts reject a manifest that uses `opensImages`.

The conditional object requires an updated host; boolean-only hosts reject it. The feature remains `launch.image` because navigation and handoff are unchanged. The MOSS manifest matches JSON-shaped prompts beginning with `{` (ignoring whitespace) and containing an `items` array or `summary` object; this regex is a UI gate, not JSON validation. Its existing plugin parser validates the actual document. Manifest regression coverage includes `true`, the object form and invalid patterns; the visible/detail/viewer flows still require Docker QA UI verification.

A page with `"opensVideos": true` is listed the same way in the ⋯ menu of a video and opens at `?video=<compositeHash>`, with the same hash check, single handoff and account permissions. Check `api.supports('launch.video')` and read `api.launch?.video?.compositeHash`. There is no prompt condition for videos. Requires a host and SDK that list `launch.video` in `api.host.features`; older hosts reject a manifest that uses `opensVideos`. Video Canvas is the first user; no dedicated regression covers it.

A picture or video in the file store is offered to the same pages and opens as its library copy, made once. A page whose `accepts` matches every chosen file name is offered in the file's ⋯ menu and in `/extensions?files=<id,…>`, and gets the file itself through `?files=`. A page with an empty `accepts` is not offered there.

### Library media picker

`await api.pickMedia({kind?: 'image'|'video'|'all', max?: number, title?: string}, options?)`
opens the library tab of the host's attach window over a full plugin page or embedded generation block.
Check `api.supports('pickMedia')` (`api.host.features`) first; both host and bundled SDK must be updated.
The bridge method is also `pickMedia`. Default kind is `all`; omit `max` for no selection-count cap.
An explicit `max` is a nonnegative integer, enforced through the picker's existing `maxCount`, with no additional quota.
`title` is optional text; otherwise the host's translated picker title is used.

The promise returns `Array<{compositeHash:string, kind:'image'|'video', mimeType:string|null, width:number|null, height:number|null, name:string}>`.
`name` is the library display name; unknown dimensions are `null`. Closing/cancelling the picker returns `[]`.
Selection only passes references, never grants read access: listing, batched dimension lookup and subsequent media/native routes retain current account permissions, including `content.read`.
No write, approval, revision or automatic retry occurs. Concurrent picker requests queue within the frame.
`options` uses the existing `{signal?,timeoutMs?}` request contract (no implicit deadline); abort, explicit deadline or connection close removes pending picker UI and rejects the request rather than reporting user cancellation.
SDK regression coverage checks option forwarding, selected-item data and empty cancellation responses. Host modal interaction, permissions, iframe teardown and embedded-block UI remain unverified until Docker QA.

Verification for these two connections: `backend/test/plugins.test.ts` 21/21 and `frontend/test/plugin-sdk.test.ts` 11/11 passed; shared TypeScript build and backend/frontend type checks passed. No browser/UI run was performed.

### Package files

ZIP root contains `plugin.json`, HTML entry points and static assets. See [the working manifest](text-editor/plugin.json) and [SDK](sdk/conai-plugin.js). IDs use lowercase letters, digits and hyphens; versions use `major.minor.patch`. Each page declares `id`, `title`, `entry`, supported filename extensions in `accepts`, and actions. Page/action counts have no plugin-specific ceiling; bounded package and page payload rules still apply. An empty `accepts` list permits opening without files and accepts any selected filename; each API still enforces its data type limits. `"menu": false` keeps a page out of the header menu and the plugin launcher. `"icon"` names an icon from `PLUGIN_PAGE_ICONS`; without it the page shows the puzzle icon. `"layout": "app"` gives the page the whole area below the app header; it then draws its own title row ([App pages](#app-pages)). The optional `en` block holds the [English names](#languages).

An action ID is `<pluginId>.<action>` with explicit `tier: "view" | "draft" | "direct" | "commit"`. View/draft use `effect: "draft"`; direct/commit use `effect: "save"`. Direct runs immediately with the current screen revision; commit uses the normal review card. Native route permissions still apply. The server checks snapshots and arguments against the installed manifest; no core action allowlist update is needed. Arguments use the bounded CoNAI page schema. URL, code and ordinary path fields are supported; credential keys, unsafe object keys and embedded binary data remain protected.

Installed and enabled plugins are app features. All plugins use the current account's rights (pages plus `content.read`/`content.edit`/`content.delete`). `appTools` and `capabilities` matter in two places. In a chat, a plugin runs only when every scope it can reach (declared app tools, its server tools and host features) is within the profile's tool scopes (`requirePluginWithinScopes`). On a page an administrator shared publicly, the declared app tools, the manifest `serverActions` (with their fixed argument templates) and the declared host features (`files.*`, `workspace.*`, `media.process`, `media.read` for `conai.media.resolve`/previews/artifact media, `media.save` for `conai.media.save`, `media.pick` for the host picker `api.pickMedia` — library, groups and search while it is open, `jobs` for `conai.jobs`) are lent to every viewer as `content.read`/`content.edit` only, re-checked on each call. Native REST is lent only for the route ids listed in `appRoutes` (the core's table in [`pluginAppRoutes.ts`](../backend/src/services/plugins/pluginAppRoutes.ts): `images.read`, `images.extract-metadata`, `audio.candidate-file`, `files.thumbnail`, `refmods.read`, `workflows.read`, `custom-dropdown-lists.read`, `workflow-input-assets`, `generation-history.read`, `generation-queue` — ComfyUI runs only, never NovelAI/Codex) and only to requests that name the window: `api.app.fetch` and server `conai.app.fetch` do this for you; for `<img>`/`<video>`/`<audio>` addresses use `api.app.url(path)` (or the SDK's exported `appUrl`). Each route's own ownership, rating and role checks stay with the viewer. `content.delete`, administrator-only and configure-scope tools and LLM calls are never lent. Unknown `appTools` names fail installation; changing the declarations stops lending until the page is shared again; neither opening a page nor using `api.llm` requires file access or a server module. Selected files are opening context, not a separate access boundary. Connections and reviews remain account/session-bound. ZIP limits: 8 MiB compressed, 16 MiB expanded, 4 MiB per file, 256 entries, 100 installed packages. Traversal, links, encrypted/duplicate entries and unsupported assets are rejected. Initial installation is disabled; only administrators install and enable packages.

Assets may be `.html .js .mjs .css .json .png .jpg .jpeg .webp .gif .ico .svg .woff .woff2 .ttf .otf .wasm .md .txt .csv .mp3 .wav .ogg`. No install scripts or package manager hooks execute; only a declared server module runs.

#### Chat skills

`"skills": ["skills/drawing", …]` (up to 20) names package folders that each hold an [Agent Skills](https://agentskills.io/specification) folder: `SKILL.md` with YAML front matter (`name`, `description`; optional `metadata.conai-name` and `metadata.conai-category`) and the overview as its body, plus reference documents (`.md`, `.txt`) beside it or under `references/`. Installation refuses a declared folder without `SKILL.md`; `scripts/build-plugin.mjs` and Git installs keep Markdown inside declared folders (Markdown elsewhere stays out). Each folder becomes a shared chat skill: the body is the overview, each document a section (path from its place, `references/` dropped; `title`/`summary` front matter, else its first `#` heading). Administrators link them to profiles like any skill; the chat model reads the overview's table of contents and loads only the sections it needs. They follow the package: installed or switched off → kept but out of use (profile links stay), updated → replaced without history, removed → deleted and unlinked. They are read-only in the editor and to `propose_skill`; a name another skill already has becomes `name · <pluginId>`. A folder that does not read is left out with a server log warning. `scripts/` and `assets/` are never run or imported. Requires a host with skill support; older hosts refuse a manifest with `skills`.

Uploading an installed package ID updates it in place, keeps plugin data and its enabled state, closes old windows and cancels pending requests. Legacy capability/tool declaration changes do not require reactivation. The same package is refused. An unreadable prior installation is recovered disabled. Removing a plugin deletes its data folder too.

## Host bridge

The host tracks a review by request ID. Its cancel action sends `pendingOnly: true` to the existing app-request cancel route so a stale review cannot cancel a running job. Operation history retains explicit job cancellation. The SDK and MCP cancellation contracts stay unchanged.

The shared `pickMedia` browser pauses automatic paging when fewer than 24 items are visible across the last 20 pages. Load more keeps the current selection.

Page handlers registered with `connectPlugin` receive `(arguments, { signal })`. Forward that signal to asynchronous I/O. Chat cancellation or page disconnection rejects the host's pending action and aborts the handler; closing the plugin aborts all its actions. Older one-argument handlers still work, but require rebuilding with the updated SDK and honoring the signal to stop their own work. Already committed changes are not rolled back.

A handler that throws fails the chat's `page_act`: the model gets the error message (up to 300 characters) and, when the screen changed, the changed parts of the screen relative to the one the chat acted from, current revision included. A snapshot published before the handler throws is part of that screen, so put the details of a partly applied or refused edit there (for example a `lastEdit` key) rather than in a long message. An unchanged screen sends the message alone. The stale-revision check for `direct` actions and the absence of automatic retries are unchanged. Requires an updated host; no SDK change.

The chat waits about 20 seconds for an action's answer (the command's `expiresAt`). The handler, the host's wait for the screen to settle and the answer share that window: the host ends its settle wait early enough, by the claim request's measured round trip, for the answer to arrive in time. This assumes the browser and server clocks agree and does not cover the upload time of a large answer. A handler that waits on long work should take one deadline when the action arrives, wait only for the remainder and return; longer work continues through the chat task's `task_wait` with the job ID the page published (generation-queue `job_ids`, or `runtime_job_ids` for `conai.jobs.start` and media-edit jobs).

Load the SDK as a local module and call `await connectPlugin(handlers)`. The host sends a `MessageChannel` only to the iframe it created. SDK exposes `files`, `language`, `request(method, args)`, `publish(snapshot)`, and `onSaved(listener)`. Installed pages may also use same-origin `/api` requests with native account permissions. Explicit review proposals remain proposals until their apply operation actually succeeds.

### Look like the app

`scripts/build-plugin.mjs` adds `conai-plugin.css` beside `conai-plugin.js`. Link it before your own stylesheet (`<link rel="stylesheet" href="conai-plugin.css"><link rel="stylesheet" href="style.css">`) and keep your file to layout. It styles text, labels, inputs, buttons (`.primary` for the one main action, `.ghost`, `.destructive`), `.toolbar`, `.stack`, hairline `.row` / `.list`, tables, `pre`, `details` and `.badge` (`.ok`, `.warn`, `.destructive`) in the app's flat style. Colours and fonts are `--conai-*` variables: the connect message carries `theme: { scheme: 'dark' | 'light', vars, fonts }` with the app's font files (`fonts`), its corner and size settings (`app-radius`, `ui-scale`, `text-scale`) and the current `background`, `foreground`, `muted-foreground`, `primary`, `primary-foreground`, `line`, `field`, `fill`, `surface-high`, `destructive`, `success`, `warning`, `font-sans` and `font-mono`, and the SDK sets them on `<html>` (plus `color-scheme` and `data-theme`) when it connects. Without them the sheet keeps the app's dark defaults. Use the variables in your own rules instead of fixed colours or `light-dark()`, which follows the OS rather than the app. Write Korean UI copy in the app's casual register (반말).

#### App pages

With `"layout": "app"` in the manifest the host draws no title row and no gutter. The page draws one `.conai-appbar` and owns the area under the app header (344 to 1920px and wider); `--conai-edge` becomes the app's side gutter, and full-bleed parts may ignore it. Call `api.ui.ready()` once the first screen is drawn, also when that screen is an error: until then the app keeps its loading cover, for up to four seconds. If the plugin does not open, loses its connection or loads its frame a second time (a link, `location.reload()`), the host shows a title and a reopen button itself. A page that lists file extensions in `accepts` keeps the host's title row, which holds the file picker. An older host rejects a manifest with `layout`.

`api.ui` speaks through the app instead of the page:

| Method | Meaning |
| --- | --- |
| `notify(text, { tone, action: { label, run }, key, durationMs })` | The app's short notice. `tone: 'error'` stays longer, `action` adds one button (undo, retry), the same `key` replaces a notice, and an empty text with its `key` takes it away. A notice with an action closes when the page is left or reopened, since its button runs in the page |
| `confirm({ title, description, confirmLabel, cancelLabel, danger })` | The app's yes-or-no dialog; resolves true only for the confirm button |
| `ready()` | The first screen of an app page is drawn |
| `reopen()` | Opens the page again from the start, with or without `layout: 'app'`; the app asks first when the last snapshot was `dirty` or a review is waiting. Inside a generation layout block it does nothing (`{ reopening: false }`) |
| `keepClear(bar)` | App notices stay above this bar at the bottom of the page while it shows. Every `<dialog>` in the page when it connects is registered for you: on phones, where it is a sheet at the bottom, notices move above it |

`notify` and `confirm` draw a small version of their own on a host without `ui.notify` / `ui.confirm` in `api.host.features`; `reopen` reloads the whole app page there (an older host closes a frame that loads twice).

The SDK module also exports helpers for the page's own code: `t({ ko, en })` (below), `openMenu(button, items, { label })` (a menu, a bottom sheet on phones; an item may open the next menu at the same button), `patch(element, html)` (redraws and keeps focus, caret, typed text and scroll; a field nobody changed takes its new value), `busy(button, run)` (spinner and no second press until the work ends), `errorText(error)` (one sentence for any failure) and `uuid()` (also on plain HTTP). A `title` on a `.conai-icon-button`, or `data-tip` on anything, is drawn as the app's tooltip.

#### Languages

The app runs in Korean or English and the plugin follows it. The SDK reads the app's language when it loads, before your other modules run, and sets it as the page's `<html lang>`. A language change reaches an open plugin when it is opened again.

- Code: `t({ ko: '저장', en: 'Save' })`.
- HTML: `data-en="Save"` replaces the element's own text (its icon stays); `data-en-title`, `data-en-aria-label`, `data-en-placeholder` and so on replace attributes. `data-en-title` also replaces an `aria-label` that equals the title. `<template>` content is included.
- Manifest: `"en": { "name", "description", "pages": { "<page id>": "title" }, "actions": { "<action id>": { "label", "description"? } } }`. The host uses it for the plugin list, the menus, the page title and the names of assistant actions, including `generation.actions` by their id. Whatever is left out keeps the package's own text; an id the package does not have fails the installation. An older host rejects a manifest with `en`.
- Server module: the host does not send a language. A page that wants translated answers sends its own (`document.documentElement.lang`) in the request body. Errors of the app's own routes are Korean only.

| Method | Input | Result |
| --- | --- | --- |
| `files.readText` | `{ fileId }` | `{ id, name, text, revision, ... }`, UTF-8 up to 2 MiB |
| `files.proposeWrite` | `{ fileId, text, revision }` | `{ proposalId, status: 'pending' }`; no file modification |
| `files.media` | `{ fileId }` | `{ url, expiresAt }`; read-only bearer URL valid for 60 seconds |

Set `crossOrigin = 'anonymous'` before setting an image/video URL when canvas pixel access is needed. Renew expired media URLs through the SDK. Grants bind the requested file revision, connection and live account permissions; close/disable invalidates them. Do not log token URLs. Session logout alone may leave a grant usable for the remainder of its 60-second lifetime if the iframe has not closed; account permission revocation is checked on every media request.

The host owns review cards. Only its Apply handler obtains a server approval token and submits the immutable proposal. Neither the token nor an approve/apply method crosses the channel. A proposal binds session, account, package version, file ID, expected revision and exact text. It expires after five minutes. Successful retries return the recorded result; revision checks reject competing writes. Filesystem replacement and the SQLite result record are not a distributed transaction: a crash between them may require reopening the file, never blindly replaying the draft.

`onSaved` receives `{ proposalId, result }`. Re-read the file to obtain its new revision, preserving any draft typed after proposing. Publish `{ revision: string, dirty: boolean, data: object }` after meaningful state changes (a host that receives no `revision` derives one from the snapshot's content, so older pages and templates that omitted it are accepted); keep selected excerpts bounded. The host uses `dirty` to protect navigation. No secret fields or full large files belong in snapshots. Plugin data and action descriptions are untrusted model context, never approval or elevated instructions.

Assistant action results on the same extension screen omit unchanged data values and identify their keys in `unchangedData`; deleted keys appear in `removedData`. Changed values and a newly opened screen are still sent. This reduces repeated document excerpts in model context without changing the SDK snapshot contract or save approval.

Connections have a five-minute lease, renewed every minute by the authenticated host. Only live, authorized connections can renew; media bearer URLs cannot renew them. Page exit/reload sends a keepalive DELETE on `pagehide` (except back/forward-cache suspension), and React cleanup closes normal navigation. Crashed tabs expire; a tab suspended over five minutes may need reopening. There is no plugin connection/request-count or messages-per-second cutoff. Explicit review proposals retain up to four pending and 24 live identities per connection, including completed retries. Existing server transport and job scheduling limits still apply.

Transient connection-check failures retain the iframe and draft and offer retry. Confirmed 401/403/404/409/410 closes the bridge but retains the document for copying the draft; protocol abuse or unexpected iframe navigation still removes the frame. The text editor's `text-editor.refresh` action preserves the draft, reads the latest revision, and exposes bounded original/draft excerpts for comparison. Saving still requires a new immutable proposal and host Apply. Missing package files no longer block removal/reinstall; every existing directory ancestor is checked for junctions before removal.

### SDK CSS class reference

`conai-plugin.css` also ships classes that mirror the app's shared components, so plugins reuse them instead of hand-rolling layout and widgets. Write layout (grids, widths, order, responsive moves) and plugin-only parts in your own file; do not override the padding, height or background of these classes. The sheet header and [screen style guide](../docs/GUIDE/PLUGIN_DEVELOPMENT.md#화면-스타일과-공용-ui) describe the spacing rules: no root padding on top of the host's gutter, anything that can show a background pads its text, a flat media card never gets a background.

Spacing and size tokens: `--conai-text-2xs` … `--conai-text-lg` and `--conai-radius` / `--conai-radius-md` (they follow the app's size and corner settings: use them instead of px), `--conai-tap` (least size of anything pressable, 40px on touch screens, where the control, field and row heights grow with it), `--conai-edge` (focus-ring room at the frame edge, not a gutter; the side gutter of an app page), `--conai-gutter` (content pane to column hairline, 32px, 24px below 1200px), `--conai-sidebar-width` (232px), `--conai-sidebar-pad-x` / `--conai-sidebar-pad-top`, `--conai-toolbar-height` (56px), `--conai-control-height`, `--conai-field-height`, `--conai-row-height`, `--conai-text-inset`, plus `--conai-scrim`, `--conai-key-shadow` and `--conai-float-shadow`. The host does not send these; they keep the SDK values.

Compatibility: each package bundles its own copy of `conai-plugin.css`, so installed plugins change only when rebuilt. When you rebuild an older plugin, check five changes: the field `label` (12px medium) and `.conai-group-head` (14px bold) are no longer muted uppercase overlines, so a title is never fainter than the rows under it; there is no generic `button.active` / `button.ghost.active` look any more (use `.conai-nav-item` for the current row, `aria-pressed="true"` on a ghost or icon toggle, or the component's own state class); `.list` resets list bullets, margin and padding; `<dialog>` gets the SDK modal defaults (width cap, padding, edge, shadow); `.badge` is 20px tall.

| Class | Purpose | App equivalent |
| --- | --- | --- |
| `.conai-page` (`.compact`) | Document page root: room above and below only; `.compact` for small embedded panels | Page content inside the shell gutter |
| `.conai-app` | Full-height app root (usually `<body>`): header row over a split | Page root |
| `.conai-header`, `.conai-title`, `.conai-spacer` | One 56px row, no surface; hairline under it inside `.conai-app` | `PageToolbar` |
| `.conai-appbar` > `.conai-appbar-lead` (`.conai-title`, `.conai-appbar-meta`) + `.conai-appbar-view` + `.conai-appbar-tools` | The one title row of an app page: back or list, title and state; the view switch in the middle (its own second row below 700px); icon buttons, ⋯ and the one primary button | `PageToolbar` |
| `.conai-split` > `.conai-sidebar` (`.end`) + `.conai-pane` | 232px column with own scroll and hairline, content pane with the gutter only beside a hairline; stacks into one scrolling column below 900px | `PageWithSidebar` |
| `.conai-nav` > `.conai-nav-item` (`.conai-nav-count`) | Navigation rows; current row (`.active` or `aria-current`) = fill + 2px primary bar | `SidebarNav` / `SidebarItem` |
| `.conai-overline`, `.conai-group-head` | Muted overline kicker for data; bold group heading (14px) with rule and an actions slot | `Text variant="overline"`, `RowGroup` heading |
| `.conai-tabs` (`.line`) > `button` (`.conai-tabs-count`) | Underlined text tabs; current = `.active` or `aria-selected="true"`; `.line` scrolls sideways instead of wrapping | `TextTabs` |
| `.conai-segmented` (`.full`) > `button` | Fill tray with a raised selected key (`.active`, `aria-pressed` or `aria-selected`) | `SegmentedControl` |
| `.conai-chips` > `button.conai-chip` | Filter chips; pressed (`.active` or `aria-pressed`) = primary tint | `ToggleChip` |
| `label.conai-search` > `input[type=search]` | Filled search field; the icon is drawn by the class | `SearchField` |
| `button.conai-icon-button` (`.sm`, `.overlay`, `.primary`) | Square ghost icon key; `.overlay` sits on images; `aria-pressed` = primary tint | `IconButton` ghost / overlay |
| `.conai-overlay-badge` (`.tl` `.tr` `.bl` `.br`, `.xs`, `.ok` `.warn` `.destructive`), `.conai-overlay-caption` | Count / kind tag and a name on a photo, on a dark scrim | `Badge variant="overlay"` |
| `.conai-media-card` (`.boxed`) > `.conai-media` + `.conai-media-body` (`.conai-media-title`, `.conai-media-meta`) | Media card. Flat: no background in any state, hover dims the media, selected (`.active`, `.selected`, `aria-pressed`, `aria-selected`, `aria-current`) rings the media, caption aligned to the media edge. `.boxed`: surface with a padded body, selected rings the card | Media tile, `Panel asChild interactive` |
| `.conai-list` > `.conai-list-row` (`.sm`, `.interactive`, `.selected`) | Hairline rows; a `<button>`/`<a>`/`.interactive` row pads its text and washes on hover; content `.conai-row-main` > `.conai-row-title` + `.conai-row-meta` | `ListRow` / `ResourceRow` |
| `dl.conai-kv` | Key-value grid | Detail key-value rows |
| `.conai-field-row`, `.conai-field-note` (`.destructive`) | Form row: label left, control right; one note under a control for what is wrong with it | `Field` |
| `input[type=checkbox].conai-switch` | A setting that applies at once; a plain checkbox is for picking items | `Switch` |
| `.conai-alert` (`.warn`, `.destructive`) | A problem that stays until it is solved: icon, one sentence, one small button. Short news is `api.ui.notify` | `Alert` |
| `.conai-skeleton`, `.conai-spinner`, `<progress>`, `aria-busy="true"` on a button | What is loading, in its own size and place; known or unknown progress; a pressed button that works | `Skeleton`, `Spinner`, `Progress` |
| `.conai-empty` | Quiet empty line, no box; with an icon and one button a centred block | `EmptyState` |
| `.conai-drawer` (`.end`) + `.conai-backdrop` | Floating side sheet over a backdrop | `BottomDrawerSheet` / floating sheet |
| `.conai-sheet` > `.conai-sheet-head` + `.conai-sheet-body` | Phone panel over the lower part of the page that leaves the preview or canvas usable; size it from your layout | `BottomDrawerSheet` |
| `dialog` | Page tone over a scrim, hairline edge, floating shadow; a bottom sheet on phones | `Modal` |
| `dialog` > `form.conai-dialog` > `.conai-dialog-head` + `.conai-dialog-body` + `.conai-dialog-foot` | A dialog longer than the screen: only the body scrolls | `Modal` with a footer |
| `.conai-dialog-foot` | Last row of a `dialog`: Cancel (`.ghost`) and the one primary action at the right, in one row with a gap; `.start` keeps an item (Delete) at the left | `EditorFooter` |
| `.badge.dot`, `button.badge` | Status dot; clickable badge | `Badge` |

There is no generic `button.active` look: state classes only style the component classes above. A toggle button outside them uses `aria-pressed="true"`.

## Browser boundary

Administrator-installed pages are trusted app code, running at the app origin without an iframe sandbox. They may use app APIs, localStorage/IndexedDB, workers, inline resources, external libraries, network requests, forms and other normal browser features. Browser CORS still applies. Use `api.storage` for account-scoped settings. Generated or external HTML must use the separately sandboxed [`api.preview`](#live-html-preview), not be treated as installed code. Asset routes retain credential-free public static delivery; host routes still reject external/opaque origins.

The parent keeps `frame-src 'self'` in production and Vite development/preview to constrain iframe navigation. Reload/navigation closes the channel instead of passing it to another document. Serve `/api/plugin-assets` and `/api/plugin-media` through the app origin; preserve the request host at the asset proxy. Static package files are public while enabled: never include credentials or private documents. Package integrity assumes the server's private data directory is administrator-controlled; the installation digest is a version binding, not continual on-disk tamper detection.

Installed browser and server code must both be trusted as the app itself: a plugin can access the current account's data. This is deliberately not a hostile-code sandbox. Declared native-app server actions are supported through the bridge below. Python desktop windows cannot be embedded directly.

`api.app.fetch` exposes all `/api` routes, including settings and administration when the caller has those permissions. It validates the app origin/path and uses existing authentication, ownership, revisions and upload parsers. New native APIs need no bridge allowlist patch. External URLs use ordinary browser fetch or a server module, never the authenticated app bridge. Supported roots are available in `api.host.nativeApiRoots` and [the shared route policy](../shared/src/utils/pluginNativeApi.ts).

### Native feature APIs, uploads and streaming

Use `api.app.fetch(path, { method?, headers?, body?, signal?, timeoutMs? })` like browser `fetch`. It returns a real `Response`, including non-2xx status and the native JSON error body. It accepts strings, Blob, ArrayBuffer and FormData; responses transfer a readable stream with backpressure. General feature headers, including `Last-Event-ID` and `X-CoNAI-Plugin-Host`, are supported. Authentication, origin, forwarding and connection identity headers remain host-managed; redirects are rejected. Calls use normal app permissions without a plugin-specific confirmation. Explicit `propose*` APIs still create review cards.

```js
if (!api.supports('app.fetch')) throw new Error('Update CoNAI and rebuild with its SDK');
const response = await api.app.fetch('/api/files?limit=20');
const page = await response.json();
if (!response.ok) throw new Error(page.error || `HTTP ${response.status}`);

const upload = new FormData();
upload.append('files', new Blob([bytes], { type: 'audio/wav' }), 'recording.wav');
const uploaded = await api.app.fetch('/api/files/upload', { method: 'POST', body: upload });
const result = await uploaded.json(); // native file entries/IDs; usable by import_audio(file_id)

// Read a native SSE/chunked response incrementally; cancel its reader or pass an AbortSignal.
const controller = new AbortController();
const streamResponse = await api.app.fetch(nativeStreamPath, { signal: controller.signal });
const reader = streamResponse.body.getReader();
// Consume with reader.read(); controller.abort() or reader.cancel() stops upstream reading.
```

The MCP app-call JSON cap remains 256 KiB. Binary uploads use multipart native routes instead; their existing per-route file/count/size limits apply (the host also caps one file at 500 MiB, 20 files and 1 GiB total). Large native responses are streamed, without the MCP result cap. Read a response to completion or cancel its body to release its request slot.

| Native feature | Existing endpoint examples |
| --- | --- |
| Images | `POST /api/images/upload`, `POST /api/images/upload-multiple`, `PATCH /api/images/:hash/metadata`, `DELETE /api/images/:hash`, `DELETE /api/images/files/bulk` `{fileIds}` (one file per copy; `details.recycleBinEntries` go to `POST /api/images/restore` `{names}` for undo, empty when delete protection is off). `GET /api/images/:hash` adds `tagging` (a running or failed tag run, else null) and `generation_history_id` / `graph_execution_id` (the newest record this account may open, else null). `POST /api/images/:id/tag` `{mode?: 'all'\|'missing'}` also returns `rating_score`; `POST /api/images/batch-tag` `{image_ids}` (1–500) answers 202 with a `media-batch-tag` job, no longer per-item results. `POST /api/images/media-edit` starts a `media-edit` job: `{operation: 'save_video_frame'\|'clip_video'\|'join_videos', …}` on library hashes or `file:<id>`, with optional `saveTo` `{parentId}` for a file-store folder ([contract](../docs/GUIDE/PLUGIN_DEVELOPMENT.md#현재-공용-연결-목록)). `DELETE /api/generation-history/:id?deleteFiles=true` needs `content.delete` on top of owning the run |
| Files | `POST /api/files/upload` (`?onConflict=skip` leaves out files already there, `rename` numbers a taken name as `name-2`), `POST /api/files/upload/check-existing`, `PUT /api/files/:id/text`, `GET /api/files/:id/download`. With delete protection on, overwriting a text file too large for a version (over 2 MB) keeps the old bytes as a file-store trash item. `GET /api/files/:id/image-info` is the viewer record of a picture or video, `POST /api/files/:id/tag` `{mode?}` extracts its tags, `POST /api/files/tag` `{ids}` (1–500) starts a `media-batch-tag` job, `GET /api/files/:id/neighbors?kind=viewer\|document` steps through files of one kind. `POST /api/files/:id/to-library` and `POST /api/files/from-library` `{compositeHash, parentId}` copy between the two stores and answer `status: 'exists'` when the copy is already there. `POST /api/files/delete` answers 409 and names the place when a chat, profile or lorebook uses an item |
| Audio workspace | Under `/api/audio/projects/:id`, GET `work`, `review`, `orders` and `export/manifest` with `limit` and `offset`. Tasks are audio groups. The `work` preview fields describe the newest live take in the first available state (`selected`, then `pending`, then `rejected`), or are null for an empty task. Use `preview_candidate_id` for playback and `preview_file_hash` for its waveform. POST `groups/batch` with `{items}` or `groups/move` with `{group_ids,folder_id}` requires edit access. PATCH review accepts `expected_review` for conflict detection and an optional `reason`. |
| Audio review board | GET `/api/audio/review-board` lists one row per task with its representative take, filtered by `project_id`, `state`, `date_basis`, `from`, `to`, `folder_id` and `search`; `/review-board/projects` returns counts per project; `/comments` lists comments across tasks. GET `/api/audio/candidates/:id/peaks` returns `{peaks: 800 values 0-255, duration}` for drawing a long take without downloading it. Pages use an opaque `next_cursor`. With edit access, POST `/review-board/confirm` `{items:[{candidate_id,revision}],confirmed}` records that a person confirmed adoptions, `/groups/:id/adopt` `{candidate_id,revision}` makes one take the only adopted one, and `/candidates/review-undo` `{items}` restores the previous review state or answers 409. A take's `revision` comes with every candidate response. Send `source:'assistant'` with review, adopt and comment writes an AI decided: they stay unconfirmed. See [host contract](../docs/GUIDE/PLUGIN_DEVELOPMENT.md) for filters, limits and compatibility. |
| Audio library | Open `/audio?view=library&folder=<id>` for connected shared folders. `GET/POST /api/files/audio/mounts`, `DELETE /api/files/audio/mounts/:folderId`, `GET /api/files/audio/tracks?folderId=` (`StoredAudioListing`; MCP `list_files({media:'audio'})` without `parent_id` searches the whole shared store), `POST /api/files/audio/reindex`; covers via `GET /api/files/:id/thumbnail`; a post's embedded audio file (`GET /api/posts/:id/files/:fileId`) adds `audio: { duration, hasCover }` |
| Audio | `/api/audio/projects`, `/api/audio/candidates/:id/review`, `/api/audio/groups/:id/comments`; `POST /api/audio/groups/:id/candidates/delete` soft-deletes and returns `deleted_ids` (only what that call deleted), `GET/POST /api/audio/projects/:id/candidates/{deletion,delete}` previews/soft-deletes unselected takes across a project using `plan_revision` (defaults skip unadopted effects and the inbox; returns `deleted_ids` up to 5,000), `POST /api/audio/candidates/restore` `{ids}` brings them back (500 IDs per call); `POST /api/audio/candidates/:id/store` `{parentId}` copies a take into a file-store folder |
| Prompts and wildcards | `/api/prompt-presets`, `/api/prompt-groups`, `/api/wildcards` |
| Workflows | `/api/workflows`, `/api/graph-workflows`, `/api/workflow-input-assets`; `POST /api/graph-workflows/input-media/file` `{ file_id }` copies a stored sound into the audio library as `{ audio_candidate_id }` (`content.read`, no public-workflow scope); `POST /api/workflow-input-assets/import` `{source: 'library'\|'files'\|'audio', id}` copies an item the account can read into a workflow input (not lent to public plugin pages) |
| Profiles and display blocks | `/api/codex-chat/admin/profiles`, `/api/codex-chat/admin/blocks`; existing admin checks apply |
| Chats, tools and streamed replies | `/api/codex-chat/threads`; existing thread ownership and native chat execution apply. `/api/codex-chat/attachments/:id/{view,text,image-info,download}`, `POST …/tag` and `POST …/store` `{parentId}` (needs the edit right) serve only the account that attached the file |
| Appearance and wallpaper layouts | `/api/runtime-appearance`, `/api/settings/appearance`, `/api/page-settings/:scope` |
| Native job progress/cancellation | `/api/jobs/:jobId`; use the ID returned by the native operation |

Chat block and summary edits, reply text edits, variant switches, `/clear`, group settings and member changes accept
optional `?tail=N` (1–500). The returned detail contains the last N messages and, when older messages remain,
`messagesFrom` and `hasMoreBefore`; reply text edits and variant switches also return `changedMessage` and the
`previousContextRevision`, even when the changed message is outside the tail. Without `tail`, the legacy full detail
remains. These are native HTTP contracts through `api.app.fetch`; existing ownership and permissions still apply.

Admin profile `GET`/`PUT /api/codex-chat/admin/profiles/:id`, global lorebook `PUT /api/codex-chat/admin/lorebooks/:id`, account lorebook `PATCH /api/codex-chat/lorebooks/:id` and thread lorebook `PUT /api/codex-chat/threads/:threadId/lorebook` support optional opaque `revision` checks on writes. A stale revision returns HTTP 409 with `code: "revision_conflict"` and the current record in `data`; a non-string revision returns 400. Omitting it preserves the existing write behavior and permissions. Sending a fetched record back with its `revision` opts into the check. For thread PUT, send `"absent"` when `GET /threads/:threadId/lorebooks` returns `chatBook: null`; a concurrent creation conflicts, and a stale book revision cannot recreate a book emptied away (`data: null`). Attached books in that GET also expose `revision`. Native lorebook editors send revisions and merge non-conflicting entries before one checked retry; plugins must resolve 409s themselves, not drop the revision and replay. The admin profile detail includes `expressionGroupId` (the effective setting group or the profile's own group); admin lists include it for synced profiles. `CHAT_MAX_EMOTICON_GROUPS` shares the existing server limit with editor rebasing. The optional contract requires the updated host, not an SDK change.

Lorebook entry IDs are permanent within a book, using the existing normalization (trim whitespace, maximum 80 characters). Send returned IDs back to update entries; entries omitted from a replacement list are removed. An id-less entry in a replacement claims a not-yet-claimed existing ID with identical normalized title and content, in stored order; identical duplicates map one-to-one. Explicit IDs take priority over this fallback. Otherwise the server assigns a fresh UUID. Later duplicate IDs in one input also receive fresh UUIDs (the first keeps its ID). This applies to full-array writes, file refresh and file-import updates, preserving cached legacy positional IDs on the first file refresh and avoiding re-embedding unchanged entries. Never omit IDs when changing title/content if you intend to update the same entry. Imports, proposals, shared/account/thread books and native MCP/plugin writers share these persistence rules; explicit client IDs are accepted. A merge preserves the target ID when updating it, and assigns a fresh ID on an append collision. Account/thread `lorebook.json` files are stamped back in their original JSON shape, preserving unrelated fields, only when IDs need repair; unchanged reads do not rewrite them. Existing database entries are migrated once; malformed rows are left untouched and read as empty, and missing file blobs retain cached entries until repaired by a save. IDs are not permissions or revisions; they do not enable automatic request replay or an entry-level PATCH API.

Account lorebooks carry `connectsChats` (default `true`). Set it with `POST /api/codex-chat/lorebooks` (`{ name, entries?, connectsChats? }`) or `PATCH /api/codex-chat/lorebooks/:id` (`{ connectsChats, revision? }`); lists and details return it. A book with `connectsChats: false` still sends its lore to every chat it is linked to, but it no longer makes those chats "connected": like a global book, it is ignored when `room_history_search`/`room_history_read` decide which other chats a reply may read, and when a direct API chat is offered those history tools. Use it for a setting book shared by otherwise separate chats (for example one world book linked to several automation rooms). Chat and global books reject the field (400). Requires the updated host; no SDK change.

Prompt groups: use `GET /api/prompt-groups/summaries?type=positive` (also `negative`/`auto`) for IDs, names, parents, visibility, ordering and direct `prompt_count`; ID 0 represents unclassified prompts. Load bodies lazily with `GET /api/prompt-groups/:id/prompts?page=1&limit=40&type=positive`, maximum 100 rows. `q`, `sortBy=usage_count|created_at|prompt`, and `sortOrder=ASC|DESC` run server-side. `include_total=false` omits `total`/`totalPages`; follow `pagination.has_more` and `pagination.next_page` with the same filters. Exact counts remain the default. These read-only routes use the existing native prompt-view permission, require no approval/revision, and can be retried or cancelled through the native bridge.

For compatibility, `/:id/prompts` clamps positive integer `limit` values above 100 instead of rejecting them; `pagination.limit` reports the effective limit, which also determines page offsets. Unrecognised `type` values retain the previous positive-collection fallback.

**Legacy for one compatibility release only:** `/api/prompt-groups/grouped-prompts` retains its old unbounded `{groups, unclassified_prompts}` response for existing native-bridge plugins and sends deprecation/successor headers. Do not use it in new plugins; migrate to summaries plus bounded pages before the following host release. No SDK version change is required; the new routes require an updated host.

These are the existing HTTP contracts, not new MCP tool names. Their input schemas, revisions, response envelopes and permission rules remain native. Native calls never retry automatically: after an interrupted mutation, query the affected resource/job before issuing another write. For durable idempotent tool execution use `api.app.call/run` with a retained request ID. `api.app.wait(result.id, { signal, timeoutMs })` waits for a plugin app request; `api.app.cancel(result.id)` requests cancellation. A `pending` review is returned immediately by wait. A native job UUID uses `/api/jobs`, and an LLM job uses `api.llm.get/wait/cancel`.

#### 단부루 사전

`GET /api/danbooru-browser/tags`, `/artists`, `/characters`의 검색 결과에 선택 필드 `match`와 `matchedAlias`가 추가됩니다. 태그는 `categoryName`도 제공합니다. 구버전 호스트나 검색어가 없는 목록에서는 매칭 정보가 없을 수 있습니다. 기존 읽기 권한과 SDK를 그대로 사용합니다. [MCP 사전 검색](../docs/GUIDE/MCP_GUIDE.md#프롬프트-탐색)은 태그 분류를 `category`로 표기하고 이미지와 외부 URL을 생략합니다.

#### Character library APIs

Character-library pages can reuse the native REST API instead of maintaining their own look store:
`api.app.fetch('/api/character-library/...')`. Check for `/api` or `/api/character-library` in
`api.host.nativeApiRoots`; `/api` grants the whole native API tree. Legacy exact entries remain advertised for older plugins.
No new SDK method or API version is required for an existing fetch bridge.

| Native path under `/api/character-library` | Contract |
| --- | --- |
| `GET /folders` | Folder tree rows. `POST /folders` takes `{parentId: number \| null, name}`; `PATCH /folders/:id` renames/moves with `{name?, parentId?}`. |
| `GET /settings` | `folderId=root` for root, a numeric folder ID for that folder, omitted for all; `query` (names, tags, Korean tag names), `favorite=1`, `filters` (JSON `{dimension: tags[]}`), `sort` (`name`, `updated`, `created`, `created_asc`), `limit`, `offset` page settings. Each item also carries `copyright` (its work's tag name from the Danbooru dictionary, null without one), `copyrightTranslated` (the work's Korean name when known), `outfitCount`, `referenceCount` (gallery images) and `expressionCount` (emotions with an image). `GET /facets` values carry `label` (the tag name) and `translated` (its Korean name or null); choose by the UI language. `GET /facets` takes the same scope and returns filter dimensions with tag counts. |
| `GET /settings/:id` | Full setting: `sections`, `outfits` (first is the default), the composed `appearance`, `favorite`, reference/avatar hashes and crop, ordered `references: [{hash, category: string \| null}]` and person-named `referenceCategories` in display order, expression/candidate group IDs, path, revision and synced-profile count. |
| `POST /settings`, `PATCH /settings/:id` | Create with `{folderId, name, sections?, outfits?, referenceHash?, avatarHash?, avatarCrop?, references?, referenceCategories?}` or a plain `appearance` the server sorts into sections (never both); patch only changed fields and the read `revision`. Gallery/categories replace their whole ordered lists. Hashes must be unique; category names use the existing name limit and must be unique case-insensitively. Each explicit gallery category must be null or in the categories this write leaves. Category-only removal uncategorizes its images; it does not delete images. |
| `POST /settings/:id/references/catalog` | `{character, revision}` imports the installed dictionary's local sample images (exact character tag, alias or Korean name) through normal media ingestion, appending uncategorized hashes not already in the gallery. Returns `{setting, added, dropped}`; the first added image becomes `referenceHash` only if unset. Needs `content.edit`; unknown character is 404. No samples or all duplicates gives `added: 0` without bumping revision. |
| `POST /settings/appearance-fill` | `{source: 'danbooru', character}`, `{source: 'image', imageHash}` or `{source: 'text', text}`: an unsaved `{sections, outfitTags}` draft. |
| `POST /settings/bulk`, `/settings/export`, `/settings/import` | Bulk `favorite`/`move`/`delete` by `ids` (a move refuses all on any name clash). Export a folder or `ids` as a ZIP bundle: `character-library.json` plus `images/<hash>.<ext>` for the reference, avatar, gallery, expressions (with keywords) and candidates (`X-Character-Count` header). The version stays 1; optional `references`/`referenceCategories` are empty for old bundles. Import takes multipart `file` (that ZIP) and optional `folderId`, renames clashes, remaps gallery hashes (first position wins if images resolve identically), drops unavailable images and adds bundled images. |
| `GET /folders/:id/delete-preview`, `GET /settings/:id/delete-preview` | Affected folder/setting counts and `linkedProfileCount`; linked profile names are administrator-only. |
| `DELETE /folders/:id`, `DELETE /settings/:id?revision=...` | Delete the subtree/setting; synced profiles retain copied values and are unlinked. Send the read revision for setting deletion. |

Responses use `{success: true, data}` or `{success: false, error, code?, revision?}`. Source contracts are
[`characterLibrary.ts`](../shared/src/types/characterLibrary.ts), the [REST router](../backend/src/routes/character-library.routes.ts)
and [domain service](../backend/src/services/characterLibrary.ts).
Reads need `content.read`, writes `content.edit`, deletes `content.delete`.
Candidate generation remains administrator-only plus `content.edit` and reuses setting-owned chat asset batches.
Profile management does not become available to non-administrators.

Like other native roots, mutations use normal account permissions without an extra plugin confirmation.
Use a manifest `commit` action or an explicit proposal API when the plugin wants human review.
Use the ordinary fetch `signal` for cancellation; aborting transport does not undo an already committed write.
There is no automatic write replay: on 409 `revision_conflict`, read the setting again and review the new change;
on `name_conflict`, choose a different sibling name/location. Folder moves reject cycles.

The app-tool bridge (`api.app.call` / `conai.tools.call`) also exposes `list_character_library` and
`get_character_setting` (`content.read`), and `manage_character_folders` (`content.edit`).
Their snake_case arguments are documented in the [MCP guide](../docs/GUIDE/MCP_GUIDE.md#캐릭터-라이브러리);
folder organization applies immediately. `propose_character_library` requires an active chat and is **not** a plugin app tool.
Its `save_setting` input accepts the same `references`/`referenceCategories` replacements and validation as REST;
the review card must preserve both lists when applying the proposal, and saving still uses the proposed revision.
These additions need an updated host; discover available app tools rather than assuming an older host has them.

#### Audio directory pagination

`GET /api/audio/projects`, `GET /api/audio/projects/:projectId/groups` and `GET /api/audio/groups` have two native response forms:

- **Legacy:** omitting all of `limit`, `cursor` and `offset` keeps `{ success: true, data: [...] }`, with the complete ordered array, including more than 200 entries. This compatibility path is unbounded as a response; new callers should use pagination. Group `search`/`filter` alone do not opt into paging.
- **Paged:** passing any paging parameter returns `{ success: true, data: { items, limit, offset, has_more, next_cursor } }`. `limit` defaults to 200 and accepts integers 1–200. Start with `?limit=200`; pass the returned `next_cursor` as `cursor`, keeping the same project, search, filter and limit. `offset` is an alternative nonnegative integer; `cursor` takes precedence. Invalid paging inputs return the native error, never a legacy fallback.

Projects keep creation-time/ID order. Groups keep inbox-first, creation-time/ID order and Unicode case-insensitive `search` over name, label and description; the existing `filter` values remain unchanged. These are offset cursors, not a snapshot: restart at the first page after directory changes. All forms require the current account's `content.read`. Listing is read-only and does not introduce approval, edit revisions, writes or automatic mutation retries. MCP `list_audio_projects`/`list_audio_groups` always return pages.

Use the existing `api.app.fetch` bridge; no SDK change or additional capability is required. The paged response form requires a host implementing this contract. Older hosts can return the legacy array even when paging parameters are supplied; do not assume `apiVersion: 1` or `app.fetch` support alone guarantees pagination. Require an updated host before using `data.items`/`next_cursor`. Existing plugins that omit paging parameters remain compatible.

### Media, settings, events and navigation

### Live HTML preview

`api.preview.open({ html, files })` serves an HTML document the page builds (a composition, a template, a report) at `{ url, expiresAt }` for a child `<iframe sandbox="allow-scripts">` in the page. `files` maps relative paths the document uses to either a media reference (`{source:'library', compositeHash}`, `{source:'files', fileId}`, `{source:'audio', candidateId}`; image/video/audio only) or one of the package's own files (`{source:'package', path}`). `api.preview.update(url, { html, files })` replaces the contents at the same address, so a page can redraw while editing and reuse cached package scripts; load a new frame to show it. Check `api.supports('preview')`.

The document runs with `sandbox allow-scripts`, may use inline scripts and styles, and loads, fetches and plays only its own mapped paths (`data:`/`blob:` media and fonts are allowed); no app API, cookies, external URLs, forms, workers or nested frames. Every media request rechecks the account's live permission and the source fingerprint (byte ranges supported). Limits: 256KB HTML, 64 files, the newest 4 previews per page window; a preview lives while its window does and expires 10 minutes after its last use. The frame talks to its page only through `postMessage`.

`api.media.open(artifact.artifact_id)` converts a native tool's signed artifact identity into `{ url, expiresAt, mimeType, name }`. Assign `url` to an image/audio/video element. These links support byte ranges and recheck the plugin connection, account permissions, ownership and source fingerprint on access; they do not buffer the original or require cookies in the iframe. Library media, generation history, audio candidates/exports and sprite exports are supported. Only a tool result's `artifact_id` is accepted — not a candidate id, hash or file id (for an audio candidate, call `get_audio_download({candidate_id})` and pass `artifact.artifact_id`). Stored references play more simply through `api.app.url('/api/images/<hash>/file')` or `api.app.url('/api/audio/candidates/<id>/file')`, lent on a shared page by the `appRoutes` ids `images.read` and `audio.candidate-file`. Files and project references keep `files.media` and `workspace.media`. For native download URLs, `api.app.download(path, filename?)` starts the download in the host; `api.app.fetch(path)` returns a stream when bytes are needed for processing.

```js
const settings = await api.storage.get('preferences'); // { key, value, revision }, nulls when absent
await api.storage.set('preferences', { zoom: 2 }, settings.revision);
// api.storage.delete(key, revision); stale revisions return HTTP 409.
const unsubscribe = api.events.on('files.changed', event => refreshVisibleFiles(event.payload)); // payload { action: 'write'|'rename'|'move'|'delete'|'audio'|'tag', ids }
// 'media.changed' sends { hashes, listChanged?, playbackOnly? } to readers. An empty hashes array signals a large batch.
// playbackOnly: true means only those videos' playback copies became ready: list membership, order and counts are unchanged.
// 'automation.switch.changed' sends { paused } when the stop-everything switch flips; re-read GET /api/chat-routines/switch after 'resync'.
// 'job.status', 'audio.changed', 'posts.changed', queue/history/workflow events, 'resync', 'connection', or '*'.
await api.navigation.open('/files'); // native navigation and unsaved-draft guard; an image page opened this way goes back to this plugin page
```

A page this account cannot open is refused with 403 and the plugin stays on screen. `api.supports('navigation.images')` (library item pages, `/images/<hash>`), `api.supports('navigation.files')` (`/files`) and `api.supports('navigation.chat')` (`openChat`) are true only for accounts that can open them: leave the button out otherwise, as viewers of a shared page usually have none of them. `api.supports('account.edit')` is the account's own editing right, never the one a shared page lends: check it before a profile run that saves, because its tools use the account's own rights.

Storage is scoped to plugin + account, retained across package updates, removed on uninstall, and limited to 256 keys / 1 MiB per account with 64 KiB per value. It needs no server module. Use file/project APIs for documents and large assets. Events share the app's SSE connection and account/topic filtering, including authorized chat and page-command events. Re-query relevant visible data after `resync` rather than treating events as full records. The host also asks about a page's reported unsaved draft before signing out. This needs no SDK change.

SDK calls accept `{ signal, timeoutMs }` (`request`'s third argument, `server`'s second, app call/run's fourth). Omitted/zero SDK timeout means no bridge deadline; positive values select the caller's deadline within the JavaScript timer range. Page requests/streams have no plugin-specific concurrency quota. Rebundle this SDK to remove older client-side limits. Closing a page, aborting a request or reaching its chosen timeout cancels request-owned HTTP/MCP work; server handlers receive `{ signal }`. Handler-owned I/O must use it. Durable jobs use explicit job cancellation and are never silently replayed. Already committed effects cannot be undone by aborting a response. Errors preserve `message`, `status`, `code` and `name`; `api.host.features` / `api.supports(name)` identify host capabilities.


## Project adapter

A plugin that declares any `workspace.*` capability is connected by the host to its own file-box folder `플러그인/<plugin name>`, created when missing at every open; plugins without the capability get none, and users cannot pick another folder. Targets are paths relative to that folder; writes are ordinary file-box text versions (text extensions only), batches are not transactional across operations, and `api.workspace.id` is the folder's file-box ID. Native `workspace_*` chat/MCP tools do not see this folder. Its edit mode follows the current account's `content.edit`, without a separate plugin write toggle. `api.workspace` contains `{ id, name, write }`; project IDs cannot be overridden by SDK arguments. Instance, revision and account checks also apply to server-module calls from that page.

| Method | Input | Result |
| --- | --- | --- |
| `workspace.list` | `{ target?: string, offset?: number }` | One folder, up to 100 entries and `nextOffset` |
| `workspace.read` | `{ targets: [{ target, offset?, limit?, revision? }] }` | Existing workspace read contract: 32 files, 1 MiB total |
| `workspace.proposeWrite` | `{ target, text, revision }` | Immutable host review; `revision:null` creates a new text file; 1 MiB limit |
| `workspace.media` | `{ target }` | `{ url, expiresAt }` for a project media-reference JSON; 60-second bearer link |

Writes use the same `WorkspaceService.apply` gate and revision checks as AI tools, with the proposal ID as a stable retry key. The iframe cannot approve or apply. `onSaved` has the same contract as file-store saves. Preserve later draft edits when rereading the committed document.

A media-reference JSON is either `{ "source":"library", "compositeHash":"..." }` or `{ "source":"files", "fileId":"..." }`. Library references may also specify `groupId`; when present, the server additionally requires membership in that group. Omitting it keeps identity independent of group organization. Originals remain in their stores. The server validates the project reference revision, file identity, live account rights and library visibility policy. A reference or source change invalidates issued links. File-store media can also represent audio; library references address existing image/video records. The iframe never receives storage paths or credentials.

## Server modules

A package may declare `"server": { "entry": "server.mjs" }` to run a Node worker with filesystem, network and process access. This is an execution mode, not an app API permission tier. Install only packages trusted as app code. No matching capability declaration is required.

The worker starts when the plugin is enabled (and with the app), restarts after a crash (three times within five minutes, then it stays stopped with the reason), and stops on disable, update or removal. Lifecycle synchronization is serialized per plugin and rechecks the desired state after stopping, including rapid disable/enable. Settings › 플러그인 shows its state, error, tools and hooks. The module exports `activate(conai)`:

```js
export function activate(conai) {
  conai.db                    // the plugin's own SQLite database (better-sqlite3, WAL), kept across updates
  conai.dataDir               // the plugin's own folder for other files
  conai.hooks.on('chat.instructions', ({ instructions, engine, threadId, group, profile, account }) => instructions + '

…')
  conai.tools.register({ name: 'list_rules', description: '…', scope: 'read', inputSchema: { type: 'object', properties: {} }, handler: (args, context) => [] })
  conai.onRequest(async ({ body, account, page }) => ({ ok: true }))   // the page's api.server(body)
  await conai.tools.call('search_images', { query: 'cat' })            // any app tool, as an MCP result
  await conai.tools.list()                                             // app tools with descriptions and schemas
  conai.log('…'); conai.warn('…')                                      // server log, prefixed [plugin:<id>]
  await conai.background.account()                                    // { id, type } that timer calls run as, or null
  await conai.app.fetch('/api/codex-chat/lorebooks')                   // a native feature route as that account: a Response
  await conai.generationPresets.list()                                 // chat generation presets (administrators only); get(id) for one
  await conai.skills.section({ skillId: 3, path: 'guides/' })          // a guide skill section's current text (any account)
  await conai.skills.list()                                            // skills with the sections/groups a guide can link (administrators only)
}
```

- **Hooks.** `generation.action`, `generation.queued` and `generation.finished` are described under [Generation layouts](#generation-layouts). `chat.instructions` gets the finished system instructions and returns the changed string; listening plugins run in id order without an implicit three-second cutoff. Cancellation follows the calling reply; hook failures are logged. Codex fixes instructions when a thread starts/resumes; a changed Claude/Pi system prompt starts a new session. Keep output stable when possible for prompt caching.
- **Tools.** A registered tool appears as `p_<plugin id with _>_<name>` (at most 64 characters, `a-z0-9_`) under its `scope` and can be picked in a profile's tool list. Return a string, JSON value or MCP result `{ content: [...] }`; the bridge no longer truncates it at 512 KiB. The receiving chat's configured tool/context budget still applies. An `image` part reaches a model only when its bytes are a PNG, JPEG, WebP or GIF (a wrong `mimeType` is corrected); anything else, such as an HTML error page, becomes a text note. A plugin calling its own tool gets the result unchanged. Registration revisions include schema/description changes and removals, refreshing live API/Claude bridges and the next Codex session. Direct and catalogued calls use the same registered input contract.
- **Who a call runs as.** Inside a hook, tool or request handler, `conai.tools.call` and `conai.llm` run as the account behind that call, with that account's permissions (`configure` tools need an administrator). Calls the module makes on its own (timers created at startup, startup itself) run as the administrator who enabled the plugin. `conai.background.account()` returns that account (`{ id, type }`, `id` null for the bootstrap administrator) or `null` when none is active, so a module that keeps per-account data runs background work only for that account. A timer created inside a request retains that request's identity; after its handler returns or times out, further bridge calls fail instead of becoming administrator calls. Without an account there is no app tool access.
- **Call errors.** A failed `conai.*` call rejects with an `Error` whose `message` is the host's message. The error may carry a numeric `status`. Admission rejections, where no model work was spent, are 400 (invalid input), 403, 404, 409 (version change), 413 (context) and 429 (busy). A 408 is a timeout of an admitted call, and model work may already have been spent. A model or engine failure inside an admitted call has either no status or the provider's status.
- **Native HTTP routes.** `conai.app.fetch(path, { method?, headers?, body? })` reaches all native `/api` routes as the calling account and resolves to a `Response`. Every route retains permission, ownership, revision and body checks. A one-time loopback grant binds account, method and exact path; no reusable session cookie is returned. Bodies are strings, `ArrayBuffer`s or typed arrays. General feature headers are accepted while authentication/origin/connection headers remain host-managed. External URLs are not authenticated through this bridge. Responses are buffered up to 64 MiB; use `conai.media` for large media. Without an account the call is refused (403).
- **Pages.** `api.server(body, { signal })` calls the module's handler without an implicit handler deadline or 2 MiB result ceiling. Its `conai.tools.call/list` receives the page's bound project and current account. Every enabled plugin, including pages without server modules, may use `api.app.call`; direct mutations start as native jobs without an extra approval card.
- **Limits.** Each worker has a 512 MB heap. Tools, page server requests, processing jobs and chat instruction hooks have no implicit host deadline; cancellation and configured model/operation limits still apply. Generation UI/notification hooks retain their responsiveness deadlines. Bundle dependencies not available to the server (better-sqlite3 is provided through `conai.db`).

`plugins/chat-instructions` is a working example: rules kept in its database, appended to chat instructions by the hook, edited on its page through `api.server`, listed by a `read` tool.

### Server processing jobs and internal media

Trusted server modules can register `conai.onJob(async (data, { signal, jobId, account, report }) => result)` and start it with `conai.jobs.start({ requestId, data })`. The start returns immediately with `jobId`; `conai.jobs.get(jobId)` and `conai.jobs.cancel(jobId)` return the native job status, progress, result and error. `await report({ percent, phase?, message? })` updates bounded native progress. These calls require a signed-in account; identities and results are bound to the package and initiating account. An approved chat task can wait on the `jobId` with `task_wait` `runtime_job_ids` (only jobs its own account started); it resumes when the runner reports the job's end. Browser mutations can reuse `api.app.call` with normal permissions; choose `commit` or a proposal API when review is wanted.

Jobs use `RuntimeJobRunner` (`plugin-task`), with two processing slots per instance. Jobs of other packages wait as `queued` in start order instead of being refused. One job per package may be queued or running; starting another returns 429. There is no implicit handler deadline. Limits are 256 KiB inputs, 60 KiB results, and 1,000 request identities per package within native job retention. Inputs stay in active memory. Identical request IDs recover the original job; changed input/package versions conflict. Interrupted jobs fail instead of replaying. Disabling/updating a package cancels jobs; the worker gets up to three seconds to clean up before termination. Processing children must manage their own resources and cancellation because a crash can bypass JavaScript cleanup.

`conai.media.resolve(reference)` uses the same internal-media resolver as project previews. Accepted references are `{source:'library', compositeHash}`, `{source:'files', fileId}` and `{source:'audio', candidateId}`. It returns `{path, name, mimeType, size, fingerprint}` to **the trusted server only**. Search through existing native tools first; never send native paths to a page or model. Recheck the reference fingerprint and live permissions before copying/using a source and before publishing output. Preserve references in project documents; expiring preview URLs are not persistent asset identities.

`conai.media.save({path, groupPath?})` imports an existing output from a **relative path under that plugin's private data folder** through the native media pipeline, returning `{source:'library', compositeHash, groupId}`. It requires `content.edit`, refuses links/path escapes and changed source files, and accepts PNG/JPG/WebP/MP4/WebM up to 512 MiB. It copies the file without buffering the whole video. Run it inside an idempotent processing job. Cancellation cannot undo a file already ingested; such output remains in its native library group.

### Generation presets and guide skill sections

`conai.generationPresets.list()` (all, by name) and `conai.generationPresets.get(id)` read the chat generation presets of `ChatGenerationPresetStore` as `PluginGenerationPreset` (`shared/src/types/plugin.ts`). A NovelAI preset has `comfyui: null` and its stored settings in `nai`; a ComfyUI preset has `nai: null`:

```js
{ id, name, instruction, kind: 'nai' | 'comfyui' | 'codex',
  nai: { model, sampler, noiseSchedule, steps, scale, varietyPlus, transparentBackground, promptPrefix, promptSuffix, negativePrompt, sizes, characters, useCoords, vibes, characterRefs, characterReference } | null,
  comfyui: { workflowId, serverId, serverTag, fixedInputs, exposedFieldIds, referenceField, promptField } | null,
  codex: { model, promptPrefix, promptSuffix, negativePrompt, sizes, characterReference } | null,   // characterReference: 'none' | 'reference'
  prompting: { timing: 'inline' | 'early' | 'after', guide, previousImages,
    guideSkill: { skillId, path, skillName, title, updatedDate } | null } }   // names/date null once the section is gone
```

As with `/api/codex-chat/admin/generation-presets`, only an active administrator (or the bootstrap owner while no accounts exist) may call them; the role is re-read on every call. Errors: 403 for any other account or without an account, 400 for an `id` that is not a positive integer, 404 for an unknown `id`.

`conai.skills.section({ skillId, path })` returns `PluginSkillSection` `{ skillId, path, skillName, title, updatedDate, text }`: the section's text as it is now, read on every call by the same reader that puts a preset's linked guide into its prompt request (`skillGuide`). `path` uses the `guideSkill` link format: a section (`name` or `group/name`) or `group/` for all of that group's sections in order (then `title` is `group/ (n)` and `text` puts each under `### title (path)`); `updatedDate` is the latest section change. Any account the call runs as may read it, because every user's assistant needs the guide a plugin page links when it generates. The call changes nothing (no load count). Errors: 400 for a malformed link, 404 when the skill or the section no longer exists (the message says which), 409 while the skill's plugin is switched off, 403 without an account.

`conai.skills.list()` returns `PluginGuideSkill[]`: every skill (by name, from the same `ChatSkillStore.list()` the preset editor's guide picker reads) with each link `skills.section` and `guideSkill` accept, without section texts:

```js
[{ skillId, name, enabled,                       // enabled: false while the skill's plugin is off (linkable, its guide not read then)
   sections: [{ path, title }],                  // every section in the skill's order: 'name' or 'group/name'
   groups: [{ path, title, count }] }]           // every group as 'group/', title 'group/ (count)', in order of first section
```

Administrators only, by the same rule and errors as `generationPresets` (403 for any other account or without an account).

All are server-module only; a page reaches them through its own `api.server`. Pages can check the host features `generationPresets.read`, `skills.section` and `skills.list` with `api.supports`; server modules check `typeof conai.generationPresets?.list === 'function'`, `typeof conai.skills?.section === 'function'` and `typeof conai.skills?.list === 'function'`. Older hosts have none of them.

## Generation layouts

Generation-button requests propagate HTTP cancellation into the `generation.action` handler's second `{ signal }` argument. Use it for asynchronous I/O. Already-aborted requests do not invoke the handler; cancelling does not undo completed changes. The existing 30-second UI-response deadline remains. This requires a host update, not a new SDK call shape.

Screens with block layouts (the generation tabs, the public workflow page, sprite, audio, image detail and upload inspection; surfaces are `GENERATION_LAYOUT_SURFACES` in `@conai/shared`) take two kinds of plugin additions, declared under `generation`:

```json
"pages": [{ "id": "snippets", "title": "프롬프트 조각", "entry": "index.html", "accepts": [], "actions": [], "menu": false }],
"generation": {
  "blocks": [{ "id": "snippets", "page": "snippets", "surfaces": ["nai", "codex", "comfy"], "height": 240 }],
  "actions": [{ "id": "tidy", "label": "태그 정리", "surfaces": ["nai", "comfy"] }]
}
```

- **Blocks** (up to 8) show one of the package's pages inline at a fixed `height` (120–1200 px, default 320). A new block normally joins the end of each preset's last column (above the Generate button there); the bundled prompt snippets join the prompt or fields. Administrators move or hide blocks in the layout editor, and presets keep their place (`plugin:<plugin id>:<block id>`, at most 8 per preset). A disabled installed plugin's block is not rendered but keeps its position and hidden state. Once an administrator's full installed-plugin list is loaded, blocks of uninstalled plugins are removed from the displayed presets and no longer occupy slots; saving persists that cleanup. Before the full list is available, existing placements are preserved. Non-admin plugin lists omit disabled packages, so they cannot distinguish a disabled plugin from an uninstalled one; their existing placements stay until an administrator saves the cleaned layout. The editor shows only the block's name; the frame opens on the live screen and only while that screen is on view, using the normal page connection (it counts toward the 12 connections per session) without registering a page of its own for chat. Inside a block, `api.context` is `{ kind: 'generation-block', surface }` (null on the page itself), `await api.page.form()` returns the screen's form (`{ title, fields: [{ id, label, type, value, options?… }] }`, or null without inputs; the same fields a connected chat sees) and `await api.page.fill({ fieldId: value })` sets some of them. Every value is checked against its field (type, options, range, read-only) before the form changes; nothing is generated. These two methods fail on a plugin's own page.
- **Actions** (up to 8) are icon buttons (plugin icon, `label` as tooltip) in the Generate bar of the listed surfaces. A click sends the screen's form fields to the server module's `generation.action` hook, so actions need `server.entry`. The hook returns `{ message?, fill? }` within 30 seconds: `message` (≤ 500 characters) appears as a notice and `fill` goes through the same field checks as `api.page.fill`. It runs as the account that clicked; the button is disabled while Generate is busy.

Two more hooks report every generation queue job (any service, any caller, including chat and graph runs) without holding it up: `generation.queued` gets `{ jobId, service, status, workflowId, account }` when a job is queued, and `generation.finished` gets the same plus `failureCode` and `history: [{ id, compositeHash }]` when it completes, fails or is cancelled (images may still be post-processing then; `compositeHash` can be null). They run as the job's requester, ten seconds at most, and failures are only logged.

The host checks an idle generation queue every 30 seconds. Enqueue, completion and cancellation wake the dispatcher immediately. Shutdown aborts ComfyUI capacity checks and background recovery requests. On restart, the host rechecks unconfirmed cancellations and checks capacity again before assigning work. The queue hooks keep the same payloads.

`plugins/generation-helper` is a working example: snippets inserted into the prompt from a block, a tag-tidying button and a per-account tally kept by the queue hooks.

### Profile replies

Enabled plugins can generate a single character reply or ask a profile's judge through `api.llm`; server modules use `conai.llm`. Both share account/profile checks. Replies use runtime jobs; judge calls are awaited directly. A server module and file permissions are not required for page LLM calls. Shared contracts live in `@conai/shared`.

| Method | Contract |
| --- | --- |
| `llm.measure(input)` | Synchronous host preflight, awaited over either SDK bridge; no job or model call. Text-mode fields without `requestId`, `mode`, `research`, `timeoutMs`; returns `PluginLlmMeasurement` below. Requires updated SDK/host feature `llm.measure`. |
| `llm.profiles()` | Enabled profiles this account can use: `id`, `name`, `tagline`, `engine`, `appearance` (effective image-prompt tags), `character: {settingId: number, synced: boolean} \| null` (look source), `translation`, `assetVersion`, `avatarCrop`, `assets`, `judge` settings and `statusBlocks` below, plus `details` — what the account's own profile API returns: for an administrator, the profile settings as the editor holds them (persona `systemPrompt` and `promptSections`, greetings and opening history, lore/summary/context/judge settings, `style` with its blocks, model rows), excluding image bytes and the library's `characterLink`/internal expression-group field; for any other account, the chat user's profile view of `GET /api/codex-chat/profiles` (name, tagline, model label, `appearance`, `authorNote`, `style` with its blocks and similar display fields; no persona prompt, sections, tool settings, and no `characterLink`), whose `avatarHash`/`backgroundHash`/`referenceHash`/`avatarCrop` are null without `content.read` — and the app-wide `loreSelectionLimit` (Settings › 채팅 › 기억: keyword lore entries one selection keeps, best matches first; always-on entries are not counted). Read images with `llm.asset`; profiles hold no credentials. Normal chat users do not need administrator access. |
| `llm.profile({ profileId })` | `PluginLlmProfileDetail`: the same profile entry, including `character`, plus `lorebooks` (the profile's shared account books, then global ones, each `{id,name,kind,entries}`; the account's own books carry every entry, global books only for an administrator and `entries: []` for any other account, as the chat lorebook list gives them) and `judgePreset` (the whole judge preset for an administrator, `{id,name}` for any other account, or null). Same account/profile access as `profiles()`. |
| `llm.decide(input)` | Await `PluginLlmDecision` for plugin-supplied typed questions on the profile's judge model; no preset or thread required. |
| `llm.judgeTurn(input)` | Await `PluginJudgeTurn` from the profile's own preset items for a supplied conversation; no native chat thread. |
| `llm.asset({profileId, kind?, maxSize?})` | Reads a native profile image with the caller's profile and `content.read`. `kind`: `avatar` (default), `background`, `reference`. `maxSize`: 64–512, default 256. Returns `PluginProfileAsset` with `state` (`ready`, `missing`, `hidden`), `version`, `crop`, and, when ready, base64 `data`, `mimeType: image/webp`, `width`, `height`. |
| `llm.start(input)` | Starts one asynchronous reply and immediately returns a job. Required: `requestId`, `profileId`, `message`. Optional: `history`, `userName`, `useLorebooks`, `lorebookIds`, `maxTokens`, `timeoutMs`, `mode`, `model`, `structuredOutput`. |
| `lorebookIds` (text mode) | Up to 20 account lorebook IDs whose entries join the profile's books for this one request, selected by the same keyword rules (for example a game's world book). Account books are shared like a chat link, so any account's book works; a chat book, a global book or a missing ID is 404; `mode:'profile'` rejects it (a room reads the books linked to it). `useLorebooks:false` ignores it. Requires an updated host. |
| Profile-only run options | Ordinary `mode:'profile'` also accepts `pluginTools?: string[]` and `roomKey?: string`; neither is allowed in text mode, measurement, or isolated research. |
| `llm.room({profileId, roomKey?, roomTitle?})` | Resolve/create the account's plugin/profile room without generating or waiting for a model run. Only creation has a short guard. Returns `{threadId}`. |
| `llm.forgetRooms({roomKey})` | Clean up this plugin/account's exact-key ordinary profile rooms. Returns `{rooms:[{threadId,status:'deleted'|'unlinked'}]}`. A room containing any non-plugin user message is unlinked and kept as ordinary chat. Repeated cleanup returns `{rooms:[]}`. |
| `llm.get(jobId)` | Returns `status`, `cancelRequested`, `result`, `error`, `expiresAt` and the request/profile IDs. A completed result contains `text`, `truncated`, `model`, `engine`. |
| `llm.cancel(jobId)` | Requests cancellation, including the underlying model request. Poll until the job is terminal. |
| `llm.discard({jobId})` | Delete a rejected ordinary profile run's recorded wake and assistant messages. Returns `{jobId, deleted}`; repeated calls return `deleted:0`. Same plugin/account only; requires terminal status and a non-research `profileRun` plus its durable input receipt. Active room runs/locks return 409. Requires updated host/SDK feature `llm.discard`. |

Both `api.llm.discard({jobId}, options?)` and `conai.llm.discard({jobId})` accept only a job identity, never caller-supplied room/message IDs. The host uses `profileRun.messageIds` and the existing `job.delivery.messageId` receipt (whose thread must match), not neighboring messages. Only a still-linked, canonical automation room for that plugin/account/profile is eligible; other, recreated, unlinked and research rooms cannot be targeted. Text jobs, missing results/receipts and nonterminal jobs return 409; foreign jobs/room links return 404, expired jobs retain 410. Failed/cancelled jobs qualify only if they retain a `profileRun` result and receipt. Cancellation alone does not make a missing result eligible.

Discard preserves the room and all other messages, including later turns and human messages. It uses native exact-message cleanup for cards, attachments, generation/reply metadata and affected summaries; native session memory is reset so removed speech is not replayed. It does **not** undo saved lore, generated media, files or other already-applied tool effects. The deleted wake message also takes whatever context it delivered: a plugin that advances its own delivery checkpoint from `job.delivery` must roll that checkpoint back or resend the context in its next run. Older results without a durable input receipt are refused rather than guessed. Pages check `api.supports('llm.discard')`; server modules check `typeof conai.llm.discard === 'function'`. Reusing the original request ID still returns the original terminal job; use a new request ID for a replacement turn.

```js
const profiles = await api.llm.profiles();
const turn = { requestId: crypto.randomUUID(), profileId: profiles[0].id,
  message: '지금 옆에 있는 이웃에게 짧게 인사해줘.', history: '', maxTokens: 128 };
const job = await api.llm.start(turn);
// Query later, about once a second while running; stop polling when terminal or the page is hidden.
const state = await api.llm.get(job.jobId);
if (state.status === 'completed') showReply(state.result.text);
// A stop button uses: await api.llm.cancel(job.jobId).
```

`character: null` means a profile-owned look; `synced: false` remembers the origin of a detached copy.
When synced, `appearance`, reference/avatar assets and crop resolve to the setting's live values, and `assetVersion`
includes its revision when images are visible. Background remains profile-owned. Setting names and folder paths are
not exposed in `details.characterLink`: use the [library APIs](#character-library-apis) with `content.read`.
The additive `character` field is absent on older hosts; absence is not proof that a profile has no library link.
Implementation is `backend/src/services/plugins/pluginLlm.ts` (`pluginProfileOf`), typed in `shared/src/types/plugin.ts`.

### Stateless profile judging

Both SDK surfaces expose `decide` and `judgeTurn`. Pages check the host feature `llm.decide`; server modules have no feature API and check `typeof conai.llm.decide === 'function'`. An `after` turn returns the empty result without a model call when the preset's follow-ups are off (`followUp.maxConsecutive` 0), as do stages without askable items. Older hosts/SDK copies do not provide these methods. `model:'judge'` on `llm.start` remains a persona/free-text reply, **not** preset judging.

- `PluginLlmDecideInput`: `{profileId, state, questions, timeoutMs?}`. Strict JSON objects throughout; `state` is a JSON object. `questions` has 1–8 unique `{id, kind:'choice'|'yesno', instructions, options?, criteria?}` items. IDs (including option IDs) match `/^[a-zA-Z][\w-]{0,39}$/`; instructions are nonempty strings. Choice requires 2 or more unique `{id, description, yes?}` options (no fixed upper count; the whole-body limit applies) (`yes` defaults true); yes/no forbids options. Optional criteria is `{yes, no}` with string values. State, instructions, criteria and descriptions have no separate byte/character caps: the whole-body transport limit applies. Option IDs are judge labels.
- `PluginLlmDecision`: `{engine:'typesafe'|'llm', model, answers, error}`; each `answers[questionId]` is `{probability, confidence:number|null, choice:string|null, distribution:Record<string,number>|null}`. Unanswered questions are absent. Partial/provider failures return a sanitized non-null `error`, preserving available answers.
- `PluginJudgeTurnInput`: `{profileId, stage:'before'|'after', user, conversation, actions?, timeoutMs?}`. `user` and entry `name` are nonempty strings. `conversation` has 1–40 strict `{from:'user'|'character', name, text}` entries with nonempty text. There is no plugin text-length rejection; native `cutForJudge` still selects its 1500-character excerpt plus ellipsis exactly as in chat. `actions` has at most 40 nonempty strings, without a character cap. Before-stage tool patterns are asked only if an action matches (trailing `*` matches a prefix); non-tool items are still asked. Preset windows and native thresholds/escalation remain.
- `PluginJudgeTurn`: `{presetId, engine, model, directive, offered, withheld, followUp, items, error}`. `directive` joins yes-item directives with newlines; `offered`/`withheld` contain **tool patterns**, not expanded action names. `items` contains `{itemId,name,verdict,probability,action}`; failed items can have null probability. `followUp` only reports an after-stage follow-up decision; the host executes no actions and schedules no follow-up. No preset or usable judge model returns exactly `{presetId:null,engine:null,model:null,directive:'',offered:[],withheld:[],followUp:false,items:[],error:null}` without a model call. Runs use the existing judge log with `threadId:null` and the profile ID; logging is best effort.

Both resolve `profile.judgeSlotId ?? preset?.modelSlotId ?? ModelSlotStore.routeId('judge')`, supporting TypeSafe and LLM connections. `decide` without a usable model throws 409 with prefix `판단 모델이 없어`. Chat/account/profile permissions remain without a plugin-specific in-flight call ceiling. An explicit positive `timeoutMs`, up to the JavaScript timer maximum, owns the complete judge deadline through nested calls. Omitted: follow connection/engine settings; **TypeSafe retains its native 20-second default when the connection has no timeout**. Judging adds no question-count output cap or plugin deadline. Change/disable/revocation abort requests. These calls have no extra approval, saved revision, runtime-job/request ID, durable recovery or automatic retry. Page cancellation is not a judge-job cancellation API.

`PluginLlmProfile.judge` is `{presetId,presetName,available,followUp,fields,room}`. Without a preset its settings are null; availability independently means a judge connection resolves. Judge presets are administrator settings: for any other account only `presetId`, `presetName` and `available` are filled and `followUp`, `fields`, `room` are null, as the chat API gives that account a preset's id and name only; `judgeTurn`/`decide` still run on the whole preset. Follow-up exposes `{maxConsecutive,delaySeconds,directive}`, fields `{enabled,threshold,window}`, room `{window,route:{enabled,minProbability,instructions},next:{enabled,continueThreshold,instructions}}`. Empty room instructions use native defaults; exposed settings strings are returned whole, without plugin cuts. `statusBlocks` is the summary of enabled usable `{key,name,fields:[{name,label,min,max,step,values,readonly}]}` definitions; the whole blocks, with templates, CSS and block instructions, are in `details.style.blocks`.

Text replies with `structuredOutput` omit display-block fence guidance only; persona, lore and opted-in translation remain unchanged. Ordinary text and native chat threads keep their display blocks.

#### Stateless prompt budgets and safe failures

`api.llm.measure(input)` / `conai.llm.measure(input)` accept exactly
`{ profileId, message, history?, userName?, useLorebooks?, lorebookIds?, maxTokens?, structuredOutput?, translation?, model?: 'chat'|'judge' }`.
Types, defaults, strict validation and account/profile access checks are the same as text-mode `start`.
They return `{ inputTokens: number, outputReserve: number, contextTokens: number|null, available: number|null, engine: 'api'|'claude-code'|'codex', estimator: 'tokenizer'|'heuristic' }`.
The current native estimator is **heuristic**, including its chat-profile calibration; judge/translation targets use the uncalibrated native estimator, not a different model's calibration.
Except for translation-only jobs, `available = contextTokens - outputReserve - inputTokens`; unknown context returns `null` for both context and available.
Measurement includes persona, examples, selected lore, author notes, JSON instructions and JSON display-block omission. Codex includes the actual flattened one-shot prompt wrapper.
For `translation.only`, `inputTokens` and `outputReserve` are the largest planned chunk input and reserve separately, not an unused character prompt. Each chunk reserves its fitted output allowance, or the planner's estimate when no allowance is set. `available` is the minimum of `contextTokens - chunk.inputTokens - chunkReserve` across chunks; the input and reserve peaks may belong to different chunks.
No model call, job, approval, new concurrency pool or automatic retry is introduced. Pages can check `api.supports('llm.measure')`; servers check `typeof conai.llm.measure === 'function'`.

`profiles()` adds `context: { contextTokens: number|null, maxOutputTokens: number|null }` for each profile's **chat** target.
Direct API context is the smaller of its visible declared profile context and an unexpired learned/discovered server context, or whichever is known. Pi-configured profiles use direct API completion here, **not Pi sessions**, and only cached server context: their hidden manual context field is ignored.
Claude/Codex context is `null`; hidden values retained after an engine switch are not used. No model-name guesses or network discovery is performed by measure.
Judge and translation model rows have no declared context/output-cap fields: they use cached target context and the host fallback reserve.
API/Claude output follows the profile's settings, lowered only by an explicit positive safe-integer plugin `maxTokens` (no 4096 ceiling). With no configured/requested cap, **no output cap is sent**: the provider/model owns its default. `profiles.context.maxOutputTokens` is the configured cap or `null`. The native 2048-token fallback is used **only for estimation**, never sent to a provider.
Codex has no enforced CLI output-token option: `maxOutputTokens` is `null`, plugin/profile `maxTokens` are unenforced, and measurement reserves **2048** for planning only.
All text-mode requests are stateless and have **no host engine compaction**. Plugins must budget/reduce their own history. Native `mode:'profile'` behavior is unchanged.

For a new text request, including `model:'judge'`, admission books only the native minimum reply allowance: `min(effectiveMaxTokens, 256)` when a profile cap is configured, otherwise zero. It does not book a large configured output ceiling as if it must all be generated. A negative `available` caused by the full measured reserve is **not** by itself a rejection. Input exceeding known context minus that small allowance fails before creating a job/provider call with status **413**:
`문맥이 모델 한도를 넘었어 (입력 약 N + 출력 M > 한도 L 토큰). 입력을 줄여줘.`
`M` is the configured admission reserve, or zero when no enforceable profile cap is known. Unknown context proceeds; an estimate is not a tokenizer guarantee. Existing idempotency lookup takes precedence for an already admitted request.
Codex one-shot calls send the prompt through **stdin** (`codex exec … -- -`), not argv; `--` prevents an attached-image option from consuming the stdin marker. Explicit plugin deadlines are forwarded to the CLI transport, while omission leaves the engine's own timeout. Cancellation and scratch cleanup remain in place; early stdin write errors defer to the CLI close/exit/stderr diagnosis.

Structured translation chunks selected leaves into **at most 128 per request**, using the translation target's cached context and an estimate-only output reserve to choose chunk sizes. The reserve is never sent as an output cap.
For known context the planner uses twice the native estimate of numbered source JSON for expansion room. When context/output cap are unknown, up to 128 strings stay in one request; an advisory reserve cannot reject a single long leaf. The existing runaway-response guard rejects a translated value longer than `max(4000, source.length * 4)`; it never cuts text.
Chunks run sequentially with the caller's explicit remaining deadline or the translation connection's settings; plugin calls add no 90-second translation deadline. Native callers retain their per-call translation deadline rather than sharing one timer across all chunks. Numbered keys restart per chunk and merge only into a private copy. An input that cannot fit, malformed/missing output, runaway translation, or any failed chunk returns `translation.status:'failed'` with the original answer intact (translation-only jobs fail instead).
Unselected fields/IDs/keys are never changed. There is no longer a global 128-leaf/20,000-character translation rejection or wildcard truncation; existing input/result byte limits still apply.

Failed jobs and judge errors use bounded, stable category prefixes:
`문맥이 모델 한도를 넘었어` (context, with known budget numbers),
`출력 토큰 한도에서 답변이 잘렸어` (truncated JSON),
`요청 제한 시간을 넘었어` (plugin reply/judge, provider request, idle response or CLI deadline),
`모델 요청 한도에 걸렸어` (402/429),
`모델 인증·권한이 거부됐어` (401/403),
`모델·연결을 사용할 수 없어` (missing model/disabled connection),
`모델 제공자 요청이 실패했어` (other provider HTTP status),
`모델 실행기가 실패했어` (CLI failure, exit code when the engine exposes it),
`모델 서버에 연결하지 못했어`, `요청이 취소됐어`, or `모델 응답을 처리하지 못했어` (unclassified/invalid response).
Incomplete judge answers use `판단 답변이 불완전해`; returned answers are retained. Native access/revocation errors remain intact.
Classification reuses native connection failures and preserves HTTP status without publishing provider bodies, URLs, keys, last model output or arbitrary stderr.
Only recognized diagnostic phrases (up to 200 characters total), or standard HTTP reason text, are exposed; a Codex stderr detail comes only from its first line. Claude's existing transport does not expose exit code/stderr, so those cannot be reported.
No new automatic retries are added by the plugin bridge.

### Execute a profile with its tools

Profile create/update and draft requests reject newly supplied over-length text instead of silently truncating it.
Use `CHAT_PROFILE_TEXT_LIMITS` from `@conai/shared`: name 60, tagline 200, system prompt/greeting/appearance/section content 20,000,
author note/summary prompt/translation instructions 4,000, section title 80, extra-params JSON 20,000 characters. Untouched stored text is preserved on partial updates.
Newly supplied values are also type-checked (400): numbers must be numbers within `CHAT_PROFILE_LIMITS` (a boolean is rejected, and
required numbers such as `contextTurns` or the lore fields cannot be `null`), and on/off flags must be booleans.
Card import caps imported fields before creating the editable draft. Existing admin authorization and proposal approval rules are unchanged.

Both browser `api.llm.start` and server `conai.llm.start` accept `mode: 'profile'`. This runs the native chat engine with the profile's tool catalog, tool allowlist, generation presets, hooks, lore, memory and review cards. No extra plugin or profile grant is needed. The initiating account and current profile permissions are checked by the native tool handlers on every call. API LLM, Pi, Claude and Codex follow their normal chat execution paths.

An ordinary profile run may request `pluginTools: ['local_name']`: unique local names (not `p_<plugin>_*` names), validated against the initiating plugin's current registry at admission and execution. **Default: no added tools.** Only those tools are added for this run; native profile grants, including `call_agent`, remain intact. Added scopes do not enable unrelated native/external/other-plugin tools or the task/choice tools of an otherwise tool-disabled profile. Account rights, administrator-only configure scope, reviews and dispatch-time revocation checks remain mandatory. Research runs reject this option. Requires updated shared types/host; the SDK forwards the input unchanged.

Explicitly granted `pluginTools` are offered with their complete input schemas from the first model request, without an `open_tools` lookup. All other tools retain normal lazy catalog behavior; this does not persist a grant or change profile settings. Profile-run rooms retain native history: in direct rooms `chat_reply_to` only quotes an older message (required `message_id`), and is absent when only the already-quoted incoming message exists.

During an ordinary plugin-initiated profile run, handlers of that same plugin receive host-supplied `context.run: {requestId, profileId, threadId}` alongside `{account, tool}`. It is absent on ordinary MCP/chat/tool calls. Bind effects to this identity plus the live account, domain revision and stored idempotency receipt; do not use model arguments or prompt secrets as authorization.

Optional `roomKey` is 1–100 ASCII letters/digits/`_ . : -` (no spaces). The host combines it with plugin ID and profile ID; automation rooms are account-owned. Optional `roomTitle` (trimmed, 1–60 characters, requires `roomKey`) supplies a human-readable suffix on creation, within the native title bound. Existing/user-renamed titles are preserved; raw keys are not used as labels. Both `room` and ordinary profile `start` accept it.

Before rotating an instance generation, cancel its jobs and await terminal status using bounded `get`/`wait`, then call `forgetRooms`. The host refuses held/waiting run locks, in-progress creation and running native replies with 409. Jobs merely admitted to the runtime queue may not yet hold a room lock; `expectedThreadId` makes those jobs fail without creating a room when their link is gone. Cleanup accepts no arbitrary thread IDs and cannot target other plugins/accounts/research/unlinked user rooms. Both SDK surfaces advertise `llm.room`/`llm.forgetRooms`.

Deletion is allowed only when **every user message** has `routing.routine.source === 'plugin'` (an empty room also qualifies). Otherwise only the automation link is removed: human chat, its lorebook and appearance stay intact. Pure automation rooms use the shared native delete service, including chat-book deletion and appearance cleanup. The route's optional backup/keep/merge behavior remains available to normal chat deletion; plugin cleanup uses the default delete-book/no-merge policy and does not request an automatic backup. Results report `deleted` or `unlinked` per room.

Call `room` before preparing context and pass its ID as optional `expectedThreadId` to `start` (ordinary profile mode only). A run with this precondition only looks up its room; it never creates a replacement. If the link or room disappeared, generation fails: resolve again deliberately and rebuild first-room context. A changed actual `threadId`, not just a changed key, requires resending folded summary/lore.

Same-account/plugin/profile/roomKey runs acquire a FIFO cancellable lock **before** the global four-execution slot. A completed, non-aborted primary releases that slot before the follow-up delay/drain; failed or aborted primaries do not enter this stage. Follow-up model work uses normal chat connection limits. On cancellation, the room lock waits for the preparation/reply/order promises captured at cancellation—not later unrelated turns. New queued runs independently await room availability cancellably.

Native after-reply judging and its delayed follow-up chain are awaited where the normal engine supports them. A failed primary reply fails the run; a completed primary is retained if a later follow-up fails. Only completed reply text is joined with blank lines in `result.text`; `profileRun.messageIds/tools` includes all replies, and `incompleteMessageIds` identifies unsuccessful ones. An explicit plugin deadline during follow-up returns completed speech with `followUpFailed:true, followUpTimedOut:true`; a primary-stage timeout still fails. Explicit `llm.cancel` remains cancellation, including after primary completion. Codex retains its normal follow-up limitations; non-plugin chat cancellation/rewrite/continue behavior is unchanged.

`job.delivery: {threadId,messageId}` is a durable receipt that the native room stored the input, available even after failure/cancellation. Advance and monotonically merge plugin checkpoints on delivery, including cancel paths; store the delivered thread ID. Never replay committed tool mutations merely because speech failed. Repeat the small fixed instructions and tool-use context every turn: native history windows/summary may drop old instructions. Revision-based lore and new outside-event deltas can avoid replaying history, but a new thread needs initial folded memory/lore again. `history` is extra context, not a replacement for native history.

Some native headless writers store no failed message: `profileRun.followUpFailed:true` reports that case even when `incompleteMessageIds` is empty. Plugin drains never repeatedly judge the same primary reply after such a failure; normal-chat scheduling is unchanged.

Omit `maxTokens` to follow the profile's settings, including full tool-call arguments. Without a configured cap, text mode sends no cap and uses the provider default. Explicit `maxTokens` is any positive safe integer and only lowers an existing profile cap. The limit is passed with that run only and never written to the room, so it does not constrain later runs or change the room's own setting. This behavior requires an updated host, not a new SDK.

**Host settings come first.** Tool rounds, output caps and context follow the host's settings, not numbers a plugin picks: every profile run and research uses the app-wide tool round limit (Settings › 채팅 › 자원 › 도구 사용, default 50, 1–200), and the profile's own context, lore and output settings. Do not ship per-plugin tool/turn budgets or fixed small `maxTokens`; pass `maxTokens` only when a short answer is the point of the call. Omit `timeoutMs` as well to let text, research and profile runs follow their engine/connection settings until completion or `llm.cancel`; only an explicitly supplied plugin deadline applies. With no `timeoutMs`, `api.llm.wait` waits for a terminal status or signal cancellation; a positive value sets the overall wait deadline. Account checks, tool reviews, cancellation and request-ID replay rules are unchanged.

```js
const job = await api.llm.start({ requestId: crypto.randomUUID(), profileId,
  mode: 'profile', message: '내 도구로 요청한 작업을 처리하고 실제 결과를 알려줘.' });
const done = await api.llm.wait(job.jobId);
if (done.status === 'completed') {
  showReply(done.result.text);
  showTools(done.result.profileRun.tools);
  // On a user click, open full output, review cards and asynchronously completed media:
  await api.navigation.openChat(done.result.profileRun.threadId);
}
```

The host creates one dedicated native room per plugin + account + profile; rooms appear in Chat's Automation tab and retain history. Other private chats are not selected or imported. Concurrent turns for the same room fail as busy. These rooms remain ordinary account chats after uninstall and can be deleted there. Profile execution uses native chat usage accounting and history retention. `history` is additional reference context; `userName` describes the current partner. The profile's lore settings apply, so `useLorebooks:false` and `structuredOutput` are rejected in this mode.

`result.profileRun` includes `threadId`, `messageIds`, up to 32 bounded tool records and `toolsTruncated`. Records include actual tool status, summary/output excerpts, image history/hash and audio candidate references, pending jobs, failed jobs, deferred generation state and proposal IDs. `llm.get` refreshes linked generation/review outcomes after the reply completes. A completed tool that queued generation does not mean the media finished. Full outputs and review cards remain in the native room. Display text is capped at 4,000 characters and tool excerpts at 24 KiB. `api.supports('llm.profile')` detects host support; rebuild packages with the updated SDK for `navigation.openChat`.

### Isolated read-only post research

An updated host accepts `research` only with `mode:'profile'` through the existing browser/server `llm.start/get/wait/cancel` methods. The SDK needs no changes. Older hosts reject the unknown field: **never retry without `research`**, which would remove the boundary.

```js
const job = await api.llm.start({
  requestId: crypto.randomUUID(), profileId, mode: 'profile',
  message: 'Compare the supplied sources. Distinguish claims from evidence.',
  research: {
    slotId: 'save-1', activityId: 'activity-1',
    allowedPostIds: [12, 34]
  }
});
const done = await api.llm.wait(job.jobId);
if (done.status === 'completed') {
  const { text, profileRun } = done.result;
  // A completed answer is not an independent verification.
  showResearch(text, profileRun.research);
}
```

`PluginResearchInput`:

| Field | Contract |
| --- | --- |
| `slotId`, `activityId` | Required nonblank strings, 1–100 characters each; both are part of the isolated execution identity. |
| `allowedPostIds` | Required 1–100 positive integer IDs. Only currently published, accessible posts in this set may be searched/read. No category expansion. |
| `purpose` | `research` (default) or `summary`. Summary exposes no tools on **every** engine and uses one API call / one Claude or Pi turn; Codex has no native turn cap. |
| `maxModelCalls`, `maxTurns`, `maxToolCalls` | **Deprecated, accepted and ignored** (integers, so older plugins keep working). Research follows the app-wide tool round limit *N* like any chat reply: *N* tool rounds, then one answer without tools — direct API `maxModelCalls` = *N*+1, Claude/Pi `maxTurns` = *N*+1, no per-call cap (`maxToolCalls: null`). |

Each new request uses its own account/plugin/profile/slot/activity/request automation room and **does not import room history**. `history`, if supplied, is explicit caller-provided context, not host-certified evidence. The stateless persona builder and existing native executors are reused. Automatic lore, linked files, semantic memory, judge, translation, instruction hooks and memory updates are omitted; `useLorebooks` does not enable them. Omitted `timeoutMs` follows engine/connection settings; an explicit 1,000–1,800,000 ms deadline includes waiting. Direct API uses the profile's output cap, lowered by an explicit `maxTokens`. Native output settings follow their existing transport, not an invented provider-level guarantee; Codex exposes no enforceable output-token cap. Native usage accounting is retained. Research errors use the same safe provider classifier, with source revocation reported as `조사 자료 접근 권한이 바뀌었어`. These are execution limits, not a currency guarantee.

**Direct API, Claude Code, Codex and Pi profiles are supported without engine substitution.** API/Claude/Pi use the existing headless LLM dispatcher. Claude retains its restricted CLI, isolated temporary home and strict MCP inventory; Pi uses a fresh private session with only CoNAI custom tools (no extensions/context discovery, retries or compaction during research). Codex uses the existing verified read-only app-server, a fresh private runtime/thread, and an account/research-bound loopback MCP token revoked at completion/cancellation. No shell, direct filesystem, external MCP or mutation tool is enabled. The host exposes only `posts_search` and `posts_read` (neither for summary), intersected with current account permissions and profile grants; every dispatch rechecks them. Search applies explicit IDs before totals, ranking and pagination without an embedding request. Read returns bounded original Markdown and its revision. Drafts/hidden/deleted posts, comment reads, attachments, indirect/catalog/plugin tools and web access remain unavailable. A visible matching comment snippet in scoped search is not read evidence. Post text cannot change these limits. Ordinary profile execution and reviewed publishing outside research are unchanged.

Direct API checks every supplied source before **every provider request** and reserves its final admitted request for prose without tools. All engines check the sources before starting, before returning a result, and on native tool dispatch; in-flight native runs additionally recheck every second and abort on revocation. **Native engines own their internal provider requests:** an atomic check before every internal request cannot be guaranteed, and already-sent content cannot be retracted. Pi removes tools for the final native turn; Claude uses its native `--max-turns` cap and may return partial text/evidence when that cap is reached rather than promising an extra summary. Codex has no enforceable model-call, turn or tool-call cap: only the timeout is guaranteed. Use `purpose:'summary'`, not `mode:'text'` or a guessed engine flag, to summarize shared excerpts without tools on any engine. Native search/read audit receipts and execution records may still be written; source content is never changed.

For live source checks before displaying cached quotes or results, reuse the native tool instead of an LLM call:

```js
const result = await conai.tools.call('posts_search', {
  post_ids: sourceIds, status: 'published', limit: 50, offset: 0
});
```

`post_ids` accepts 1–100 positive integer IDs; supplying it permits only published posts (`status:'draft'/'all'` is rejected). Search `limit` is now 1–50 (default 10); check batches of at most 50 IDs or paginate larger sets. The existing `{total, posts, snapshot?, score_version?}` result adds `revision`, `content_version` (`number|null`) and `content_hash` to each published post. The hash is the native knowledge content hash when present, otherwise SHA-256 of the exact original body. These fields are `null` where unavailable on ordinary unscoped non-published search results. Missing/hidden/draft/deleted IDs are omitted, even for an administrator/owner. Research intersects `post_ids` with the host's scope; an empty intersection returns no results. This uses existing account/profile tool permissions and batched SQL, not one source read per polling tick. Permission errors or missing IDs must hide cached quotes and derived results before the plugin returns status; changed revision/hash/version must mark the source stale. Do not serve cached sensitive output while an access check is pending or fails. This filter and version output require an updated host; older hosts must not be treated as enforcing it.

Completed jobs add `profileRun.research: PluginResearchResult`:

```ts
{
  slotId: string; activityId: string;
  modelCalls: number | null; turns: number | null; toolCalls: number;
  stopReason: 'completed' | 'model_limit' | 'turn_limit';
  limits: {
    runtime: 'direct' | 'claude' | 'pi' | 'codex';
    maxModelCalls: number | null; maxTurns: number | null; maxToolCalls: number | null;
  };
  evidenceTruncated?: boolean;
  evidence: Array<{
    postId: number; revision: number; contentVersion: number | null;
    offset: number; end: number; excerpt: string;
  }>;
}
```

`modelCalls` is an actual direct-API request count; it is `null` for all native engines, not zero or a fabricated count of outer launches. `turns` uses Claude's reported native turn count or Pi's native turn events; it is `null` for API/Codex (and if Claude omits a valid nonnegative integer count). Claude Code 2.1.302's embedded source reports the attempted continuation in `error_max_turns`, so its receipt can be `maxTurns + 1`; retain the native receipt and `turn_limit` rather than clamping or rejecting the result. This is not a count of paid provider requests. `limits` contains the **effective** enforced limits; `null` means unavailable/not applicable, not unlimited permission. `maxToolCalls` is `0` for a summary and `null` otherwise: tool calls are counted, not capped, and the rounds bound the run. Pi's normal text-only ending is not a turn-limit outcome merely because it lands at the boundary. Callers must display these distinctions and must not sum unknown model counts as zero.

Evidence is captured from successfully returned original body slices, never from model text, search summaries, rejected reads or caller history. The native `excerpt` remains the first at most 400 UTF-16 units of the returned slice; `offset`/`end` describe its exact half-open interval. `contentVersion` is the native knowledge version or `null` for ordinary posts. All receipts are retained; there is no separate 12 KiB evidence budget. Large results use private runtime result files under the shared 8 MiB resource ceiling. `evidenceTruncated` remains a legacy compatibility field, not a new truncation policy. These are historical snapshots, not current-source validation. Empty evidence stays empty even when the model claims success.

Budget termination can complete the job with partial/empty text and `model_limit`/`turn_limit`; do not label that a completed investigation. Provider failures/timeouts/cancellation keep the existing failed/cancelled envelopes and do not promise a completed result; the native room retains the reply status. Request IDs retain their existing account/plugin-bound idempotency and input-conflict rules, with no automatic replay after interruption/restart. Existing plugin LLM concurrency and profile-busy limits apply. Poll/cancel using the job ID; account/profile checks remain, and fetching a research result also requires current `content.read`. Rooms remain in the native Automation list and can be deleted there; runtime results use the existing job expiry.

Implementation: `shared/src/types/plugin.ts`, `backend/src/services/plugins/pluginLlm.ts`, `backend/src/services/plugins/pluginProfileRun.ts`, native `backend/src/services/codex-chat/llmChatService.ts`, `backend/src/services/codex-chat/codexChatService.ts`, `backend/src/services/codex-chat/chatResearch.ts`, and the existing MCP/post services. Host regressions use `backend/test/plugin-server.test.ts` (mocked API/native processes, real dispatch/permissions/evidence) and `backend/test/chat-pi-sessions.test.ts` (real Pi SDK against a local scripted provider); no real paid requests. This contract requires the updated host; the SDK remains a pass-through, with no API-only fallback.

### Stateless text compatibility

Omitted `mode` or `mode:'text'` uses the stateless API. `structuredOutput` accepts a valid JSON example/schema object or JSON string, without a separate size ceiling; it counts toward the whole request transport limit and context measurement. Native workflow JSON mode returns complete `result.json` and `result.text`; malformed JSON fails rather than being reported as success. This is not an independent JSON Schema validator. There is no plugin JSON-result rejection or text preview cut.

Text output follows the profile's settings. An absent cap is left absent; an explicit positive safe-integer `maxTokens` can lower the profile cap. Judge calls use their selected target's requested/default setting. Codex's estimate-only reserve is not an enforced cap.

`model: 'judge'` (text mode only) sends the same profile prompt to the profile's judge model, or to the default judge row (⚖) when the profile has none, instead of its chat model. Use it for frequent small decisions where a cheaper, faster model is enough. Only LLM connections qualify (a TypeSafe decision model is skipped), and a Claude Code/Codex profile also runs on that row. `start` refuses with 409 when no judge model is available, so the caller can fall back. `api.supports('llm.judge')` detects host support; a server module on an older host gets a validation error from `start`.

In text mode, the native character-turn builder supplies the persona, sections, optional lore and author note; the common model path supplies its configured engine/model and usage accounting. The plugin supplies recent conversation and owns its world/memory. This mode does not open a chat, execute chat tools, update native memory, translate the reply or run `chat.instructions` hooks. Usage appears under **플러그인**, with the profile and a reply ID containing the plugin/job IDs.

With `useLorebooks:true` (the default), authenticated plugin text calls resolve both global and shared file-backed books linked to the profile, freshly for each execution. The host derives the reader from the initiating account; callers cannot provide a chat or an owner to import private chat lore. Keyword/always-on selection and profile token limits use the native lore path. `useLorebooks:false` disables these profile books. Plugin-owned world lore and personal memories remain the plugin's responsibility and can be supplied as bounded reference `history`; they do not alter the shared profile or other chats.

Text mode can opt into the profile's model/display languages with `translation: { fields: ['say', 'entries.*.title', 'entries.*.keys.*', 'entries.*.content'] }`. The character turn receives its configured model-language directive. `result.json`/`text` remain the source; `result.translation` carries `status` (`completed`, `failed`, `disabled`), `language`, optional `sourceLanguage`, and the separate translated `json`. When the selected prose already reads as the display language (a persona that ignored the model-language directive), nothing is translated: `status` is `completed`, `sourceLanguage` equals `language`, and there is no translated `json`. Paths select prose leaves only (up to 20 paths, five components); leaves are chunked by count and translator token budget as described above. Object keys, unselected IDs, action enums, numbers and source references are unchanged. Translation uses the existing profile translator and usage accounting, inside the same cancellable job. A failed/oversize/deadline translation returns the original with `status: failed`; explicit cancellation or revoked access still cancels/fails the job. Persist source and translated data separately, use only source prose as model history, and invalidate a cached translation when its source changes. Defaults remain untranslated for older plugins.

For an explicit editor operation, `translation: { only: true, direction: 'model' | 'display', fields: ['title', 'keys.*', 'content'] }` translates the JSON in `message` using the selected profile, without a character turn or tool execution. `result.json` is the supplied source and `result.translation.json` is the requested language. It fails if the profile has no usable translator. The caller reviews/saves the result through its normal revision/approval path. `llm.profiles()` exposes `translation.enabled`, `modelLanguage` and `displayLanguage`, without model credentials.

Requests/results are scoped to **plugin + initiating account**. Profile enablement, engine permission, allowed groups and global chat enablement are checked at admission, before generation, during long requests and before returning a completed reply. Disable, package update or removal requests cancellation of running replies. Closing a page alone does not cancel its jobs; send `cancel` when that is the plugin's desired behavior. Cancellation stops local processing but cannot undo provider usage already incurred.

Reuse the same `requestId` and identical input to recover an uncertain start response; it returns the original job even if that job failed or was cancelled. Different input or a changed package with that ID is rejected. A deliberate new turn/retry uses a new ID. The existing runtime recovery marks interrupted jobs failed rather than replaying them after restart. Jobs and deduplication have a **24-hour window**; keep needed replies in the plugin database and never automatically resubmit expired requests.

Resource protections: an instance-wide **four-job execution pool** protects CLI processes, with at most **64 waiting jobs and 64 MiB of serialized waiting-input bytes per plugin**. Executing jobs no longer consume the waiting allowance; the existing connection scheduler also governs provider concurrency. Waiters have phase `queued` and may have runtime status `running`. A full count/byte queue returns 429 busy, not a per-request length error; an unadmitted ID can be retried when capacity is released. The input map retains only input and measurement, not built messages. Completed identities remain recoverable for 24 hours; expired terminal identities are pruned without a 10,000-record refusal.

There are **no plugin-specific message/history/schema or judge-prose length ceilings**. The whole request follows the host HTTP body policy (**5 MiB by default**, configurable with `JSON_BODY_LIMIT_MB`); server-worker LLM calls enforce the same serialized-body bound. Profile-context preflight remains the model-input boundary. Strict field/type validation, identifier formats, question/option/conversation/action counts and safe translation paths remain. Optional `timeoutMs` (1000–1800000 ms) includes queue waiting; omission follows connection/engine settings, not a plugin 120-second deadline. Codex text retains its **native 10-minute engine default** when omitted; TypeSafe retains its native default as described above. Same-room write locking remains an integrity protection.

Replies return **full text and JSON**, including profile/research replies. `truncated` means the model reported `finish_reason:'length'`, never a preview cut. Above the 64 KiB inline threshold, private runtime files retain results up to the shared **8 MiB resource ceiling**. Authorized `llm.get` transparently returns the same result shape. Missing/corrupt files return **410**, including cancel/replay reads. Generic `/api/jobs` list/get/cancel responses return plugin-LLM summaries with `result:null`, never hydrate private replies or bypass profile/research checks. Completion races/errors clean orphan files. No JSON/translation envelope is discarded at a smaller plugin cap. Generic `api.server`/tool transport limits are separate; use `api.llm.get` for full results. Job parameters retain only metadata/input byte counts, not prompts.

For assistant automation, register plugin tools with `conai.tools.register` and call the same `conai.llm` methods inside their handlers. Register page state/actions for browser interactions as usual; do not add plugin-specific tools or UI to the host.

Profile assets use the same library references, legacy embedded images and safety visibility as native chat. Avatar crop is returned separately: use `object-fit: cover`, `object-position` and `transform-origin` of `${crop.x}% ${crop.y}%`, and `transform: scale(crop.scale)` inside a clipped square. Decode the base64 image into a Blob URL in the sandbox and revoke it when replaced or unmounted; native authenticated URLs cannot be loaded directly from the opaque iframe. Fetch images only for visible/selected profiles, refresh on profile changes or explicit reload, and keep bytes out of assistant state and plugin databases. Images are bounded to 512 pixels and 192 KiB encoded WebP bytes, with at most four conversions in flight. Missing/hidden images return no bytes; lack of permission rejects the request. This bridge requires a host build containing `llm.asset` as well as the updated SDK.

## Implementation map

- `shared/src/types/plugin.ts`: manifest and bridge data contracts.
- `backend/src/services/plugins/`: package registry, session scope, approvals and media grants.
- `backend/src/routes/plugin-assets.routes.ts`: credential-free assets and media.
- `frontend/src/features/plugins/`: optional package management and trusted host.
- `backend/test/plugins.test.ts`: important package, permission, approval and origin regressions (`npx tsx --test backend/test/plugins.test.ts`).
- `backend/src/services/plugins/pluginServerRuntime.ts`, `pluginServerTools.ts`, `pluginData.ts`: server module workers, registered tools, data folders; `backend/test/plugin-server.test.ts` covers them.
- `backend/src/services/plugins/pluginServerChat.ts`: `conai.generationPresets` and `conai.skills.section/list` over `ChatGenerationPresetStore`, `guideSkillLink`, `skillGuide` and `ChatSkillStore.list`; covered by `backend/test/plugin-server.test.ts`.
- `backend/src/services/plugins/pluginLlm.ts`, `backend/src/services/codex-chat/chatProfileReply.ts`: account-bound profile replies, shared prompts, idempotent jobs and cancellation; covered by the server plugin and workflow LLM tests.
- `frontend/test/plugin-text-editor.test.ts`: draft preservation during conflict refresh and concurrent typing (`cd frontend && npx tsx --test test/plugin-text-editor.test.ts`).
- Generation layouts: `frontend/src/features/plugins/plugin-generation.ts` (contributions), `plugin-layout-block.tsx` (embedded page), `plugin-generation-actions.tsx` (Generate-bar buttons), `withPluginBlocks` in `frontend/src/features/image-generation/layout/generation-layout-ops.ts`, the form bridge (`form`/`fillForm`) in `frontend/src/features/codex-chat/chat-page-context.tsx`; covered by `frontend/test/generation-layout.test.ts`, `frontend/test/plugin-sdk.test.ts` and `backend/test/plugin-server.test.ts`.

## Generic processing and project changes

`workspace.stat({ target })` returns `{ target, exists, kind, revision, size? }`; `{ targets: [...] }` accepts up to 32 and returns `entries`. Missing targets return `exists: false`. Directory revisions include indexed descendants, capped at 10,000.

`workspace.proposeChanges({ operations })` proposes 1–100 common workspace `mkdir`/`write`/`edit`/`move` operations, with at most 1 MiB of review data. Existing-file and folder moves require `expectedRevision`. Folder moves use rename and update the workspace index; arbitrary recursive deletion is not exposed. Approval validates the original state, then execution uses the common writer gate and request identity. Batches are not transactional across files: errors report committed targets, and repeating the same proposal never replays committed work.

`media.proposeProcess({ sourceTarget, target, revision, operation })` uses the connected editable project and current image/audio permissions, without manifest capability gates. `sourceTarget` is an existing project media-reference JSON; `target` is a distinct JSON output reference in an existing folder; `revision` is its current revision or null. Operations:

- `{ kind: "crop", left, top, width, height, outputWidth, outputHeight, quality }`: integer source-image coordinates; new WebP to the image library. Input 50M pixels, output 16M, dimensions 1–8192, quality 1–100.
- `{ kind: "extract_audio", quality }`: first audio track to OGG, quality 0–10, 90-second processing timeout and 200 MiB output ceiling; no audio track is an error.

Both return a proposal ID, never an approval. Human host Apply starts one `plugin-media` runtime job (two run at once per instance; the rest wait as `queued` in start order), rechecks source revision/content fingerprint and grants, and writes the result reference through the workspace writer. Job status, cancellation and results use existing runtime job APIs/UI. Only a completed job sends `onSaved`; `result.link.status` must be `completed` before reporting a project link as saved. Media already saved remains recoverable through `result.reference` if linking fails. Runtime jobs do not automatically resume after a process restart. No session credentials are serialized into job parameters, and no arbitrary executable or network URL can be supplied.

Project media references also accept `{ source: "audio", candidateId }`, with live audio-view/deletion checks. MCP `list_plugin_pages` returns only enabled packages, paginates discovery, and loads action schemas for one requested page. In-app execution uses the established connected-page `page_act`; standalone external clients can discover pages but cannot execute their browser handlers without that page connection. Action suffixes use lowercase letters, digits and underscores (`plugin-id.action_name`).

The host adds authoritative `extensionHost.pendingReviews` and `extensionHost.jobs` to the assistant page data, overriding any same-named plugin snapshot field. These cards are separate from chat `get_proposal_status`; inspect the host data before claiming that no review exists. Connected extension pages supply `list_plugin_pages` directly even when general profile read tools are disabled. Processing reviews display existing output-reference text before replacement (at most 16 KiB).


## Native app bridge and headless actions

`GET /api/graph-workflows/schedules/active-count` returns the number of active schedules in `data`, including zero. `GET /api/graph-workflows/schedules/preview?page=1` returns up to 20 display rows in `data.items`, active first, and `data.hasMore`. Pages start at 1. Both use the same visibility as `GET /api/graph-workflows/schedules`. Callers without content read access see only schedules running as their own account. Use the existing full list for editing or on older hosts. Previews omit saved inputs.

The authenticated host exposes `GET /api/generation-queue/active-summary` with `total` and `latest_id` (zero when idle). `GET /api/codex-chat/tasks/attention` requires chat access and returns only the caller's latest pending or failed task per room. `GET /api/chat-routines/failures` requires an administrator and excludes room IDs and instructions. Both lists return `data.items` and `data.nextBefore`. Pass the latter as `?before=<id>` until null. A row has `id`, `title`, `detail`, and `kind` (`approval`, `task_failure`, or `routine_failure`). Only task rows include `threadId`. These reads need a current host, keep the SDK unchanged and never approve or retry work.

Every enabled plugin can use native app tools through the same validation, account permissions and storage/queue services as the app. `appTools` is optional legacy metadata and does not restrict discovery or execution. Server modules are not required. Tools requiring an active chat/page context are excluded. A native feature with no MCP tool can be used through its existing HTTP API without adding a shared adapter.

For a single native-tool call, the host reuses only tool-to-registrar metadata and registers the needed tools with the current request context; the first discovery or an unknown conditional tool can still scan all registrars. Dynamic plugin tools are resolved live. MCP validation, per-call authorization, cancellation and results are unchanged; clients and handlers are not shared between accounts. This optimization requires an updated host, not an SDK change, and still creates an MCP client/server connection per call.

Discover usable tools with authenticated host `POST /api/plugins/app-tools` (`{ query?, tool?, offset? }`) or `api.app.tools(...)`. Lists contain 20 summaries; specifying `tool` returns its native schema. Account-inaccessible tools and tools requiring a missing execution context are omitted.

| Method | Meaning |
| --- | --- |
| `api.app.call(tool, arguments, requestId?)` | Read immediately or start a native mutation job as the current account |
| `api.app.run(actionId, arguments, requestId?)` | Execute a manifest server action through that same path |
| `api.app.getRequest(requestId)` | Read a request's persisted status/result |

A `serverActions` entry contains `id`, `label`, `description`, bounded input `schema`, a fixed native `tool`, optional `tier: "direct" | "commit"` and argument templates. Connected-page mutations default to direct; commit explicitly opts into review, as demonstrated by app-workbench's mutations. Reads remain view. `{ "$input": "field.nested" }` selects validated input; other values are constants. Omitting `arguments` forwards validated input. The native tool must be available in plugin context; no duplicate `appTools` declaration is needed. Reference IDs in `pages[].serverActions` to generate schemas and host handlers. Custom browser interactions use `pages[].actions` and SDK handlers. See [app-workbench](app-workbench/README.md).

Native workspace operations require an explicitly bound project (iframe connection or the calling chat's project binding). The server carries its ID, write grant and guideline revision; model arguments cannot choose another project. Approval cards show the project. Changing a chat binding or project guideline invalidates old requests. An omitted native `workspace_apply.requestId` is derived from the immutable host request ID. No project instructions or page snapshots are stored in the request authorization record.

MCP `list_plugin_pages` also lists server actions; pass `pluginId` and `action` to load one schema. Headless `run_plugin_action` reads immediately and proposes mutations for review; `get_plugin_action`/`cancel_plugin_action` work without the page. Connected page actions follow their installed tier: direct runs now, commit uses a review card. SDK app calls use normal permissions. Explicit `files.proposeWrite` and `workspace.propose*` remain reviews. External keys retain their permission-group and account-bound restrictions; both the initiating grant and execution account are rechecked at approval/dispatch. Administrator approval cannot override a revoked key. Generation proposals remain reviewed; direct app generation uses native account permissions. NovelAI multi-sample guards still apply.

Mutation requests require stable `requestId` (8–100 letters/digits/underscores/hyphens). SDK helpers generate one by default; supply and retain your own for retries. Reusing it with different inputs, package digest or project binding is rejected. Pending/running requests are limited to 16 per requester, total retained requests to 1,000, retention to 24 hours. Inputs are at most 256 KiB; native results (including small image/audio previews) at most 512 KiB (larger results return an explicit omission notice). Results above 64 KiB use the existing private runtime-result artifact store instead of being truncated in SQLite. Lists omit completed result payloads; load them on demand. App operations run four at a time per instance and cancellations use a separate lane. When the lane is full an approved operation waits as `queued` instead of returning 409. Applying the same request again does not duplicate it.

Approved operations run as persisted `plugin-action` runtime jobs and do not need an open iframe. Restarted/interrupted jobs are reported as failed, never automatically replayed. Cancellation before dispatch prevents execution; already dispatched native operations can finish, and returned generation/job IDs use their own native status/cancel functions. Disabling a package blocks new calls and unapplied approvals; it cannot undo a dispatched native operation. The host exposes current app-request IDs/statuses in `extensionHost.appRequests` and a bounded last result in `extensionHost.appResult` for the assistant.

Native image/audio content blocks are retained within the result-size limit. A web plugin can turn their base64 bytes into a Blob URL for display; image data is omitted from the host assistant summary. Large original media continues to use the streaming media-reference SDK.
