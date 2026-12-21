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
- Use the Agent PC MCP tools (`x_<pc_id>_*`) **only** when the user asks to perform an actual browser or `/data/workspace` task.
- If the expected `x_<pc_id>_*` tools are missing or fail to connect, do **not** search or invoke unrelated MCP servers; tell the user directly to check the Agent PC connection.

## 1. EGO Browser Workflow (`browser_*`)

- **Tools**:
  - `browser_guide`: Read the exact EGO v2 JavaScript API reference whenever syntax is uncertain.
  - `browser_run`: Execute a JavaScript block inside EGO. Batch multiple steps (navigate, wait, extract text/links) into one block to minimize round trips.
  - `browser_screenshot`: Capture the current page as an image returned directly to you for visual inspection.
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
- `pc_list_files`, `pc_read_file`, `pc_write_file`: Read and write notes, CSVs, scripts, and extracted outputs.
- `pc_exec`: Run short commands for data processing, HTTP checks, or small Node/Python scripts (never start long-running daemons).

## 3. Reporting & Boundaries

- Report only facts, URLs, numbers, and output paths actually observed from tool results.
- Never attempt to bypass logins, CAPTCHAs, or anti-bot walls; pause and ask the user to handle interactive checks directly on the Agent PC display.
