---
name: ego-agent-pc
description: Use ONLY when the user explicitly requests real web search, website navigation, page screenshots, or file/command execution inside /data/workspace on the isolated Docker Agent PC. NEVER call this skill for greetings, small talk, or general questions about capabilities.
metadata:
  conai-name: EGO Agent PC
  conai-category: 자동화
---

# EGO Agent PC Operating Guide

## 0. When to Use Tools

- For greetings, casual chat, or questions about what you can do, do **not** call any tools; reply briefly and naturally in the user's language.
- Use the Agent PC MCP tools (`x_<pc_id>_*`, `agent_pc_pull_file`, `agent_pc_push_file`) **only** when the user asks to perform an actual browser, workspace, or file-transfer task.
- If the expected `x_<pc_id>_*` tools are missing or fail to connect, do **not** search or invoke unrelated MCP servers; tell the user directly to check the Agent PC connection.

## 1. EGO Browser Workflow (`browser_*`)

- **Tools**:
  - `browser_guide`: Read the exact EGO v2 JavaScript API reference whenever syntax is uncertain.
  - `browser_run`: Execute a JavaScript block inside EGO. Batch multiple steps (navigate, wait, extract text/links) into one block to minimize round trips.
  - `browser_screenshot`: Capture the current page or virtual desktop as an image returned directly to you. Pass `saveTo` (e.g. `"shots/page.png"`) to also save the screenshot into `/data/workspace` so you can deliver it to the user with `agent_pc_pull_file`.
  - `browser_status`: Check active task spaces and open tabs.
- **Core Rules**:
  - Open pages with:
    `const task = await createTaskSpace('task-name'); const page = task.page('p1'); await page.goto(url);`
  - To continue in a subsequent round, reopen the same space with `useTaskSpace('task-name')`.
  - `page.goto(url)` waits for `load` by default (do not call `page.waitForLoad()`, which does not exist).
  - Cookies, sessions, and logins persist in `/data/profile`, so previously signed-in sites can be reused.
  - Always clean up in a final round with `await task.finish({ keep: [] })` when finished. Only pass labels in `keep` (e.g., `keep: ['p1']`) when the user explicitly asks to keep a tab open on screen.

## 2. Isolated Workspace Tools (`pc_*`)

- All file operations and commands are confined to `/data/workspace` inside the container.
- `pc_list_files`, `pc_read_file`, `pc_write_file`: Read and write UTF-8 text notes, CSVs, scripts, and extracted outputs.
- `pc_exec`: Run commands for data processing, file downloads (`curl`), or Node/Python scripts. Start a server or other long-running program with `&`; the call returns while it keeps running. `pip install` and `npm install -g` persist; `apt` is not available, so tell the user when a missing program needs the image rebuilt.
- `pc_desktop`: Use any GUI program on the screen, including other browsers: `launch` it, read the returned screenshot, then `click`, `type`, `key` or `scroll`. Only for programs without a command line; web pages in the built-in browser go through `browser_run`.

## 3. Delivering & Receiving Images and Files (`agent_pc_pull_file` / `agent_pc_push_file`)

- **Delivering images or files to the user (Agent PC -> CoNAI)**:
  - Never give only a raw external URL when the user asks for an actual image, screenshot, or downloadable file.
  - Save the file inside `/data/workspace` first (using `browser_screenshot` with `saveTo`, `page.fetch(url, { saveAs: '/data/workspace/...' })`, `download.saveAs('/data/workspace/...')`, or `pc_exec`).
  - Call `agent_pc_pull_file({ remote_path, import_to_library })`, or once with `remote_paths: [...]` for several files:
    - Set `import_to_library: true` for images/videos the user wants to view inline in chat (they are saved to both the shared file store and the CoNAI library and automatically shown in the reply).
    - For documents, archives, CSVs, audio, or any file the user should preview/download, include a `card` block in your reply containing `files: <file_id>` using the returned `file_id`.
- **Sending CoNAI files into the Agent PC (CoNAI -> Agent PC)**:
  - When the user attaches a file in chat or specifies a CoNAI file (`file_id`) or library image (`composite_hash`) to upload or process on the Agent PC, call `agent_pc_push_file` first.
  - The file is placed inside `/data/workspace/<returned path>` (default `inbox/<filename>`), ready for `page.setInputFiles(selector, ['/data/workspace/...'])` or `pc_exec`.

## 4. Reporting & Boundaries

- Report only facts, URLs, numbers, and output paths actually observed from tool results.
- Never attempt to bypass logins, CAPTCHAs, or anti-bot walls; pause and ask the user to handle interactive checks directly on the Agent PC display.
