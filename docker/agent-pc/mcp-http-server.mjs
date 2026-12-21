import { createHash, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import {
  deleteWorkspaceFile,
  execWorkspaceCommand,
  guessMimeType,
  listWorkspaceFiles,
  loadAuthToken,
  readImageWithinBudget,
  readWorkspaceFile,
  resolveWorkspacePath,
  runSimpleCommand,
  sanitizeChildEnv,
  writeWorkspaceFile,
} from "./pc-tools.mjs";

const PORT = Number(process.env.AGENT_PC_MCP_PORT || 8080);
const BIND_HOST = process.env.AGENT_PC_BIND_HOST || "0.0.0.0";
const WORKSPACE_ROOT = process.env.AGENT_PC_WORKSPACE || "/data/workspace";
const EGO_CLI_BIN = process.env.EGO_CLI_BIN || "/usr/local/bin/ego-browser";
const EGO_LINUX_MCP_MODULE =
  process.env.EGO_LINUX_MCP_MODULE ||
  "/opt/agenticbrowser/package/ego-linux/src/mcp-server.mjs";
const EGO_GUIDE_PATH =
  process.env.EGO_GUIDE_PATH ||
  "/opt/agenticbrowser/skills/ego-browser/SKILL.md";
const MAX_HTTP_BODY_BYTES = 4 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 50 * 1024 * 1024;

const { token: EXPECTED_TOKEN } = loadAuthToken();
const EXPECTED_TOKEN_DIGEST = EXPECTED_TOKEN
  ? createHash("sha256").update(EXPECTED_TOKEN, "utf8").digest()
  : null;

const { runEgoBrowserScript } = await import(EGO_LINUX_MCP_MODULE);

const QUICK_GUIDE = `# CoNAI Agent PC (EGO Browser + Workspace) Quick Guide

You are controlling an isolated Linux Docker PC equipped with Chromium (agenticbrowser / ego-browser v2) and a persistent workspace at \`/data/workspace\`.

## Core Workflow
1. **Start or resume a browser task** with \`browser_run\` (write a single multi-step JavaScript block to save turns):
   \`\`\`js
   const task = await createTaskSpace("search docs");
   const page = task.page("p1");
   await page.goto("https://duckduckgo.com/?q=playwright+mcp");
   console.log({ taskSpaceId: task.spaceId, url: await page.url(), title: await page.title() });
   console.log(await page.snapshot());
   \`\`\`
2. **Reuse the space** across turns with \`const task = await useTaskSpace(<id>)\` (or \`listTaskSpaces()\` to inspect open spaces).
3. **Interact** using semantic selectors/refs from \`page.snapshot()\`:
   - \`await page.click("@12")\` or \`await page.getByRole("button", { name: "Search" }).click()\`
   - \`await page.fill("@5", "query text")\` / \`await page.keyboard.press("Enter")\`
   - \`await page.screenshot({ path: "/data/workspace/shot.png" })\`
   - Call \`help()\` or \`help("page.click")\` inside \`browser_run\` for live signatures.
4. **Finish cleanly** in a final call when done:
   \`\`\`js
   const task = await useTaskSpace(<id>);
   await task.finish({ keep: [] });
   \`\`\`
   (Use \`keep: ["p1"]\` only if you want to leave a page open for the user on noVNC.)
5. **Inspect visually**: call \`browser_screenshot\` (\`source: "desktop"\`, \`"page"\`, or \`"file"\`) to see what is currently rendered.
6. **Simple PC tasks**: use \`pc_list_files\`, \`pc_read_file\`, \`pc_write_file\`, and \`pc_exec\` inside \`/data/workspace\`.
7. **Web search**: open DuckDuckGo, Google, or target sites directly via \`browser_run\`. Logged-in sessions set up by the user in noVNC persist automatically.

Call \`browser_guide\` with \`detail: "full"\` for the complete ego-browser v2 reference.`;

// Serialize all browser CLI operations across concurrent HTTP MCP requests.
let browserQueue = Promise.resolve();
function enqueueBrowser(work) {
  const next = browserQueue.then(work);
  browserQueue = next.catch(() => {});
  return next;
}

function formatRunOutput(result) {
  if (result.exitCode === 0 && result.terminationReason === "completed") {
    return result.stdout || "ego-browser completed without output";
  }
  return (
    [result.stderr.trim(), result.stdout.trim()].filter(Boolean).join("\n") ||
    `ego-browser failed (${result.terminationReason})`
  );
}

function runEgoScript({ script, timeoutMs = 120_000, signal }) {
  return enqueueBrowser(() =>
    runEgoBrowserScript(
      { script, timeoutMs, signal },
      {
        command: process.execPath,
        args: [EGO_CLI_BIN],
        cwd: WORKSPACE_ROOT,
        env: sanitizeChildEnv(process.env),
      },
    ),
  );
}

async function captureDesktopScreenshot(signal) {
  const tempBase = path.join(
    os.tmpdir(),
    `agent-pc-desktop-${process.pid}-${Date.now()}`,
  );
  const pngPath = `${tempBase}.png`;
  const jpgPath = `${tempBase}.jpg`;
  try {
    const pngRun = await runSimpleCommand("scrot", ["--overwrite", pngPath], {
      timeoutMs: 15_000,
      signal,
    });
    if (pngRun.exitCode !== 0) {
      throw new Error(
        `Desktop capture failed: ${pngRun.stderr.trim() || pngRun.stdout.trim() || `exit ${pngRun.exitCode}`}`,
      );
    }
    try {
      return await readImageWithinBudget(pngPath);
    } catch {
      const jpgRun = await runSimpleCommand(
        "scrot",
        ["--overwrite", "--quality", "82", jpgPath],
        { timeoutMs: 15_000, signal },
      );
      if (jpgRun.exitCode !== 0) {
        throw new Error(
          `JPEG desktop capture failed: ${jpgRun.stderr.trim() || `exit ${jpgRun.exitCode}`}`,
        );
      }
      return await readImageWithinBudget(jpgPath);
    }
  } finally {
    await fsp.rm(pngPath, { force: true }).catch(() => {});
    await fsp.rm(jpgPath, { force: true }).catch(() => {});
  }
}

async function capturePageScreenshot({ taskSpaceId, pageLabel, fullPage }, signal) {
  const tempPng = path.join(
    os.tmpdir(),
    `agent-pc-page-${process.pid}-${Date.now()}.png`,
  );
  const script = [
    `const spaces = await listTaskSpaces();`,
    `const target = ${
      taskSpaceId !== undefined
        ? `spaces.find((s) => s.id === ${JSON.stringify(taskSpaceId)})`
        : `spaces.find((s) => s.ownership === "agent") ?? spaces[0]`
    };`,
    `if (!target) throw new Error("No open task space found. Run browser_run first or use source: 'desktop'.");`,
    `const task = target.ownership === "user" ? await claimTaskSpace(target.id) : await useTaskSpace(target.id);`,
    `const pages = await task.pages();`,
    `const page = ${
      pageLabel
        ? `pages.find((p) => p.label === ${JSON.stringify(pageLabel)})`
        : `pages[0]`
    };`,
    `if (!page) throw new Error("Requested page label was not found in task space " + target.id);`,
    `await page.screenshot({ path: ${JSON.stringify(tempPng)}, fullPage: ${Boolean(fullPage)} });`,
    `console.log(JSON.stringify({ taskSpaceId: target.id, pageLabel: page.label, url: await page.url() }));`,
  ].join("\n");

  try {
    const result = await runEgoScript({ script, timeoutMs: 30_000, signal });
    if (result.exitCode !== 0 || result.terminationReason !== "completed") {
      throw new Error(formatRunOutput(result));
    }
    const image = await readImageWithinBudget(tempPng);
    return { image, meta: result.stdout.trim() };
  } finally {
    await fsp.rm(tempPng, { force: true }).catch(() => {});
  }
}

function createAgentPcMcpServer() {
  const server = new McpServer({
    name: "conai-agent-pc",
    version: "1.0.0",
  });

  server.registerTool(
    "browser_guide",
    {
      title: "EGO Browser Guide",
      description:
        "Read the ego-browser v2 JavaScript API guide and Agent PC conventions before writing browser_run scripts.",
      inputSchema: z.object({
        detail: z
          .enum(["quick", "full"])
          .optional()
          .describe('"quick" (default) returns the concise cheat sheet; "full" returns the full Linux SKILL.md.'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ detail = "quick" }) => {
      if (detail === "quick") {
        return { content: [{ type: "text", text: QUICK_GUIDE }] };
      }
      try {
        const full = await fsp.readFile(EGO_GUIDE_PATH, "utf8");
        const combined = `${QUICK_GUIDE}\n\n---\n\n${full}`.slice(0, 46_000);
        return { content: [{ type: "text", text: combined }] };
      } catch (error) {
        return {
          content: [
            {
              type: "text",
              text: `${QUICK_GUIDE}\n\n(Full guide unavailable: ${error?.message || error})`,
            },
          ],
        };
      }
    },
  );

  server.registerTool(
    "browser_run",
    {
      title: "Run EGO Browser Script",
      description:
        "Run one multi-step ego-browser v2 JavaScript block in the isolated Chromium PC (`const task = await createTaskSpace(name); const page = task.page('p1'); await page.goto(...); console.log(await page.snapshot())`). Call browser_guide if you need API syntax.",
      inputSchema: z.object({
        script: z
          .string()
          .max(500_000)
          .refine((value) => value.trim().length > 0, "script must not be empty")
          .describe("JavaScript source executed with ego-browser v2 helpers preloaded."),
        timeoutMs: z
          .number()
          .int()
          .min(1_000)
          .max(540_000)
          .optional()
          .describe("Execution timeout in milliseconds (default 120000, max 540000)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ script, timeoutMs }, ctx) => {
      const result = await runEgoScript({
        script,
        timeoutMs: timeoutMs ?? 120_000,
        signal: ctx.mcpReq.signal,
      });
      const isError =
        result.exitCode !== 0 || result.terminationReason !== "completed";
      return {
        content: [{ type: "text", text: formatRunOutput(result) }],
        ...(isError ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "browser_status",
    {
      title: "Browser Status & Control",
      description:
        "Inspect the managed Chromium status and open task spaces, or open/stop the browser window on the virtual display.",
      inputSchema: z.object({
        action: z
          .enum(["status", "open", "spaces", "stop"])
          .optional()
          .describe('"status" (default), "open" to launch/raise the browser window, "spaces" to open the EGO Spaces panel, or "stop" to shut Chromium down cleanly.'),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ action = "status" }, ctx) => {
      const flag =
        action === "open"
          ? "--open"
          : action === "spaces"
            ? "--spaces"
            : action === "stop"
              ? "--stop"
              : "--status";
      const result = await enqueueBrowser(() =>
        runSimpleCommand(process.execPath, [EGO_CLI_BIN, flag], {
          timeoutMs: 30_000,
          signal: ctx.mcpReq.signal,
        }),
      );
      let taskSpacesSummary = "";
      if (action !== "stop") {
        const stateFile = path.join(
          process.env.XDG_STATE_HOME || "/data/xdg-state",
          "ego-lite-linux",
          "task-spaces.json",
        );
        try {
          taskSpacesSummary = await fsp.readFile(stateFile, "utf8");
        } catch {
          taskSpacesSummary = "(no task-spaces.json yet)";
        }
      }
      const text = [
        `action: ${action} (exit ${result.exitCode})`,
        result.stdout.trim(),
        result.stderr.trim() ? `stderr:\n${result.stderr.trim()}` : "",
        taskSpacesSummary ? `taskSpaces:\n${taskSpacesSummary.slice(0, 8000)}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
      return {
        content: [{ type: "text", text }],
        ...(result.exitCode !== 0 ? { isError: true } : {}),
      };
    },
  );

  server.registerTool(
    "browser_screenshot",
    {
      title: "Capture Agent PC Screenshot",
      description:
        "Return a screenshot image from the Agent PC virtual screen (source='desktop'), an active EGO page (source='page'), or an image file saved inside /data/workspace (source='file').",
      inputSchema: z.object({
        source: z
          .enum(["desktop", "page", "file"])
          .optional()
          .describe('"desktop" (default, live noVNC display), "page" (EGO CDP page), or "file" (/data/workspace image).'),
        taskSpaceId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Task space ID when source="page". Omit to capture the active agent space.'),
        pageLabel: z
          .string()
          .max(64)
          .optional()
          .describe('Page label such as "p1" when source="page".'),
        fullPage: z
          .boolean()
          .optional()
          .describe('Capture full scrollable page when source="page" (default false).'),
        path: z
          .string()
          .max(500)
          .optional()
          .describe('Relative path inside /data/workspace when source="file".'),
        saveTo: z
          .string()
          .max(500)
          .optional()
          .describe('Optional relative path inside /data/workspace (e.g. "shots/page.png") to also save the captured image so CoNAI can pull it into the file store or library.'),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ source = "desktop", taskSpaceId, pageLabel, fullPage, path: relPath, saveTo }, ctx) => {
      const maybeSaveCopy = async (image) => {
        if (!saveTo || !saveTo.trim()) return null;
        const target = await resolveWorkspacePath(WORKSPACE_ROOT, saveTo);
        await fsp.mkdir(path.dirname(target.absolutePath), { recursive: true });
        await resolveWorkspacePath(WORKSPACE_ROOT, saveTo);
        const buf = Buffer.from(image.data, "base64");
        const tmp = `${target.absolutePath}.tmp-${process.pid}-${Date.now()}`;
        await fsp.writeFile(tmp, buf);
        await fsp.rename(tmp, target.absolutePath);
        return target.relativePath;
      };
      try {
        if (source === "file") {
          if (!relPath) throw new Error('path is required when source="file".');
          const resolved = await resolveWorkspacePath(WORKSPACE_ROOT, relPath);
          const image = await readImageWithinBudget(resolved.absolutePath);
          const savedPath = await maybeSaveCopy(image);
          return {
            content: [
              { type: "image", data: image.data, mimeType: image.mimeType },
              {
                type: "text",
                text: `Workspace image ${resolved.relativePath} (${image.bytes} bytes, ${image.mimeType})${savedPath ? `; saved copy: ${savedPath}` : ""}`,
              },
            ],
          };
        }
        if (source === "page") {
          const { image, meta } = await capturePageScreenshot(
            { taskSpaceId, pageLabel, fullPage },
            ctx.mcpReq.signal,
          );
          const savedPath = await maybeSaveCopy(image);
          return {
            content: [
              { type: "image", data: image.data, mimeType: image.mimeType },
              {
                type: "text",
                text: `Page screenshot (${image.bytes} bytes): ${meta}${savedPath ? `; saved_path: ${savedPath}` : ""}`,
              },
            ],
          };
        }
        const image = await captureDesktopScreenshot(ctx.mcpReq.signal);
        const savedPath = await maybeSaveCopy(image);
        return {
          content: [
            { type: "image", data: image.data, mimeType: image.mimeType },
            {
              type: "text",
              text: `Desktop screenshot (${image.bytes} bytes, ${image.mimeType})${savedPath ? `; saved_path: ${savedPath}` : ""}`,
            },
          ],
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "pc_list_files",
    {
      title: "List Workspace Files",
      description:
        "List files and folders inside the Agent PC persistent workspace (/data/workspace).",
      inputSchema: z.object({
        path: z
          .string()
          .max(500)
          .optional()
          .describe("Relative directory path inside /data/workspace (default root)."),
        depth: z.number().int().min(1).max(6).optional().describe("Traversal depth (default 2, max 6)."),
        limit: z.number().int().min(1).max(500).optional().describe("Maximum entries returned (default 100)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path: relativePath, depth, limit }) => {
      try {
        const result = await listWorkspaceFiles(WORKSPACE_ROOT, {
          relativePath,
          depth,
          limit,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "pc_read_file",
    {
      title: "Read Workspace File",
      description:
        "Read a UTF-8 text file inside /data/workspace with offset and length pagination.",
      inputSchema: z.object({
        path: z.string().min(1).max(500).describe("Relative file path inside /data/workspace."),
        offset: z.number().int().min(0).optional().describe("Character offset (default 0)."),
        maxChars: z.number().int().min(1).max(45_000).optional().describe("Maximum characters to read (default 24000)."),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ path: relativePath, offset, maxChars }) => {
      try {
        const result = await readWorkspaceFile(WORKSPACE_ROOT, {
          relativePath,
          offset,
          maxChars,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "pc_write_file",
    {
      title: "Write Workspace File",
      description:
        "Create, overwrite, or append to a UTF-8 text file inside /data/workspace.",
      inputSchema: z.object({
        path: z.string().min(1).max(500).describe("Relative file path inside /data/workspace."),
        content: z.string().describe("UTF-8 content to write (max 2 MiB per call)."),
        append: z.boolean().optional().describe("Append instead of overwriting (default false)."),
      }),
      annotations: { readOnlyHint: false },
    },
    async ({ path: relativePath, content, append }) => {
      try {
        const result = await writeWorkspaceFile(WORKSPACE_ROOT, {
          relativePath,
          content,
          append,
        });
        return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  server.registerTool(
    "pc_exec",
    {
      title: "Run Command on Agent PC",
      description:
        "Run a bash command inside the isolated Agent PC container (working directory defaults to /data/workspace). Useful for processing downloaded files, running Python/Node snippets, or organizing outputs.",
      inputSchema: z.object({
        command: z
          .string()
          .min(1)
          .max(16_000)
          .describe("Bash command string to execute via bash -lc."),
        cwd: z
          .string()
          .max(500)
          .optional()
          .describe("Optional relative subdirectory inside /data/workspace."),
        timeoutMs: z
          .number()
          .int()
          .min(1_000)
          .max(120_000)
          .optional()
          .describe("Timeout in milliseconds (default 30000, max 120000)."),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
    async ({ command, cwd, timeoutMs }, ctx) => {
      try {
        const result = await execWorkspaceCommand(WORKSPACE_ROOT, {
          command,
          cwd,
          timeoutMs,
          signal: ctx.mcpReq.signal,
        });
        const isError =
          result.exitCode !== 0 || result.timedOut || result.cancelled;
        return {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          ...(isError ? { isError: true } : {}),
        };
      } catch (error) {
        return {
          content: [{ type: "text", text: error?.message || String(error) }],
          isError: true,
        };
      }
    },
  );

  return server;
}

function isAuthorized(req) {
  if (!EXPECTED_TOKEN_DIGEST) return true;
  const header = req.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
  const provided = header.slice("Bearer ".length).trim();
  if (!provided) return false;
  const providedDigest = createHash("sha256").update(provided, "utf8").digest();
  return timingSafeEqual(providedDigest, EXPECTED_TOKEN_DIGEST);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let failed = false;

    req.on("data", (chunk) => {
      if (failed) return;
      bytes += chunk.length;
      if (bytes > MAX_HTTP_BODY_BYTES) {
        failed = true;
        reject(Object.assign(new Error("Request body too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (failed) return;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { status: 400 }));
      }
    });

    req.on("error", (error) => {
      if (!failed) reject(error);
    });
  });
}

function sendJson(res, status, payload) {
  if (res.headersSent) return;
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function contentDispositionAttachment(filename) {
  const safeAscii = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(filename);
  return `attachment; filename="${safeAscii}"; filename*=UTF-8''${encoded}`;
}

async function handleFilesRoute(req, res, url) {
  if (!isAuthorized(req)) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="conai-agent-pc"');
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  try {
    if (url.pathname === "/files/list" && req.method === "GET") {
      const relativePath = url.searchParams.get("path") || "";
      const depth = Number(url.searchParams.get("depth") || 3);
      const limit = Number(url.searchParams.get("limit") || 200);
      const result = await listWorkspaceFiles(WORKSPACE_ROOT, {
        relativePath,
        depth: Number.isFinite(depth) ? depth : 3,
        limit: Number.isFinite(limit) ? limit : 200,
      });
      sendJson(res, 200, result);
      return;
    }

    if (url.pathname === "/files/download" && req.method === "GET") {
      const rel = url.searchParams.get("path") || "";
      if (!rel.trim()) {
        sendJson(res, 400, { error: "path query parameter is required" });
        return;
      }
      const target = await resolveWorkspacePath(WORKSPACE_ROOT, rel);
      const stat = await fsp.stat(target.absolutePath).catch((e) => {
        if (e?.code === "ENOENT") return null;
        throw e;
      });
      if (!stat || !stat.isFile()) {
        sendJson(res, 404, { error: `File not found: ${target.relativePath}` });
        return;
      }
      if (stat.size > MAX_TRANSFER_BYTES) {
        sendJson(res, 413, {
          error: `File exceeds transfer limit (${MAX_TRANSFER_BYTES} bytes).`,
        });
        return;
      }
      const filename = path.basename(target.absolutePath);
      res.writeHead(200, {
        "Content-Type": guessMimeType(target.absolutePath),
        "Content-Length": String(stat.size),
        "Content-Disposition": contentDispositionAttachment(filename),
        "X-Agent-PC-Path": encodeURIComponent(target.relativePath),
      });
      const stream = fs.createReadStream(target.absolutePath);
      stream.on("error", () => {
        if (!res.writableEnded) res.end();
      });
      res.on("close", () => stream.destroy());
      stream.pipe(res);
      return;
    }

    if (url.pathname === "/files/upload" && (req.method === "PUT" || req.method === "POST")) {
      const rel = (url.searchParams.get("path") || "").trim();
      if (!rel || rel === ".") {
        sendJson(res, 400, { error: "path query parameter is required" });
        return;
      }
      const contentLen = Number(req.headers["content-length"] || 0);
      if (Number.isFinite(contentLen) && contentLen > MAX_TRANSFER_BYTES) {
        sendJson(res, 413, {
          error: `Upload exceeds transfer limit (${MAX_TRANSFER_BYTES} bytes).`,
        });
        return;
      }
      const target = await resolveWorkspacePath(WORKSPACE_ROOT, rel);
      if (target.relativePath === ".") {
        sendJson(res, 400, { error: "Invalid file path" });
        return;
      }
      await fsp.mkdir(path.dirname(target.absolutePath), { recursive: true });
      await resolveWorkspacePath(WORKSPACE_ROOT, rel);

      const tempPath = `${target.absolutePath}.tmp-${process.pid}-${Date.now()}`;
      const writeStream = fs.createWriteStream(tempPath);
      let bytes = 0;
      let aborted = false;

      await new Promise((resolve, reject) => {
        const fail = async (err) => {
          if (aborted) return;
          aborted = true;
          writeStream.destroy();
          await fsp.rm(tempPath, { force: true }).catch(() => {});
          reject(err);
        };
        req.on("data", (chunk) => {
          if (aborted) return;
          bytes += chunk.length;
          if (bytes > MAX_TRANSFER_BYTES) {
            req.pause();
            void fail(
              Object.assign(
                new Error(`Upload exceeds transfer limit (${MAX_TRANSFER_BYTES} bytes).`),
                { status: 413 },
              ),
            );
            return;
          }
          if (!writeStream.write(chunk)) {
            req.pause();
            writeStream.once("drain", () => {
              if (!aborted) req.resume();
            });
          }
        });
        req.on("end", () => {
          if (!aborted) writeStream.end();
        });
        req.on("error", (err) => void fail(err));
        writeStream.on("error", (err) => void fail(err));
        writeStream.on("finish", () => {
          if (!aborted) resolve();
        });
      });

      await fsp.rename(tempPath, target.absolutePath);
      sendJson(res, 200, {
        path: target.relativePath,
        size: bytes,
        mimeType: guessMimeType(target.absolutePath),
      });
      return;
    }

    if (url.pathname === "/files" && req.method === "DELETE") {
      const rel = url.searchParams.get("path") || "";
      const result = await deleteWorkspaceFile(WORKSPACE_ROOT, rel);
      sendJson(res, 200, result);
      return;
    }

    sendJson(res, 405, { error: "Method not allowed" });
  } catch (error) {
    const status = error?.status || (error?.code === "ENOENT" ? 404 : 400);
    sendJson(res, status, { error: error?.message || String(error) });
  }
}

fs.mkdirSync(WORKSPACE_ROOT, { recursive: true });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (url.pathname === "/health" && req.method === "GET") {
    sendJson(res, 200, {
      status: "ok",
      service: "conai-agent-pc",
      workspace: WORKSPACE_ROOT,
      authEnabled: Boolean(EXPECTED_TOKEN_DIGEST),
    });
    return;
  }

  if (url.pathname === "/files" || url.pathname.startsWith("/files/")) {
    await handleFilesRoute(req, res, url);
    return;
  }

  if (url.pathname !== "/mcp") {
    sendJson(res, 404, { error: "Not found" });
    return;
  }

  if (!isAuthorized(req)) {
    res.setHeader("WWW-Authenticate", 'Bearer realm="conai-agent-pc"');
    sendJson(res, 401, {
      jsonrpc: "2.0",
      error: { code: -32001, message: "Unauthorized" },
      id: null,
    });
    return;
  }

  if (req.method !== "POST") {
    sendJson(res, 405, {
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Method not allowed. Use POST /mcp for Streamable HTTP.",
      },
      id: null,
    });
    return;
  }

  res.socket?.setTimeout(0);

  let parsedBody;
  try {
    parsedBody = await readJsonBody(req);
  } catch (error) {
    sendJson(res, error?.status || 400, {
      jsonrpc: "2.0",
      error: { code: -32700, message: error?.message || "Invalid request body" },
      id: null,
    });
    return;
  }

  const handler = createMcpHandler(() => createAgentPcMcpServer(), {
    onerror: (error) => {
      console.error("[agent-pc-mcp] Request error:", error?.message || error);
    },
  });
  res.on("close", () => {
    void handler.close();
  });

  try {
    await toNodeHandler(handler)(req, res, parsedBody);
  } catch (error) {
    console.error("[agent-pc-mcp] Fatal handler error:", error);
    sendJson(res, 500, {
      jsonrpc: "2.0",
      error: { code: -32603, message: "Internal server error" },
      id: null,
    });
  }
});

server.listen(PORT, BIND_HOST, () => {
  console.log(
    `[agent-pc-mcp] listening on http://${BIND_HOST}:${PORT}/mcp (auth=${Boolean(EXPECTED_TOKEN_DIGEST)}, workspace=${WORKSPACE_ROOT})`,
  );
});

let shuttingDown = false;
async function shutdown(signalName) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[agent-pc-mcp] shutting down (${signalName})...`);
  server.close();
  await runSimpleCommand(process.execPath, [EGO_CLI_BIN, "--stop"], {
    timeoutMs: 8_000,
  }).catch(() => {});
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
