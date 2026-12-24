import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const MAX_LIST_DEPTH = 6;
const DEFAULT_READ_CHARS = 24_000;
const MAX_READ_CHARS = 45_000;
const MAX_WRITE_BYTES = 2 * 1024 * 1024;
const DEFAULT_EXEC_TIMEOUT_MS = 30_000;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const MAX_EXEC_OUTPUT_CHARS = 40_000;
const MAX_IMAGE_BASE64_CHARS = 3_900_000;
const FORCE_KILL_DELAY_MS = 1_000;
/** How long output may still arrive after bash itself has exited. */
const EXIT_DRAIN_MS = 300;

const SECRET_ENV_KEYS = new Set([
  "AGENT_PC_MCP_TOKEN",
  "AGENT_PC_VNC_PASSWORD",
  "AGENT_PC_TOKEN_FD",
]);

const IMAGE_MIME_BY_EXT = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const MIME_BY_EXT = new Map([
  ...IMAGE_MIME_BY_EXT,
  [".svg", "image/svg+xml"],
  [".bmp", "image/bmp"],
  [".avif", "image/avif"],
  [".mp4", "video/mp4"],
  [".webm", "video/webm"],
  [".mov", "video/quicktime"],
  [".mp3", "audio/mpeg"],
  [".wav", "audio/wav"],
  [".ogg", "audio/ogg"],
  [".flac", "audio/flac"],
  [".m4a", "audio/mp4"],
  [".pdf", "application/pdf"],
  [".zip", "application/zip"],
  [".json", "application/json; charset=utf-8"],
  [".txt", "text/plain; charset=utf-8"],
  [".md", "text/markdown; charset=utf-8"],
  [".csv", "text/csv; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".xml", "application/xml; charset=utf-8"],
]);

export function guessMimeType(filePath) {
  return MIME_BY_EXT.get(path.extname(filePath).toLowerCase()) || "application/octet-stream";
}

/**
 * Resolve an entry itself: its folder is followed, the entry is not, so a symlink is moved or
 * deleted instead of what it points to. The workspace root is never an entry.
 */
async function resolveWorkspaceEntry(workspaceRoot, relativePath) {
  const raw = typeof relativePath === "string" ? relativePath.replace(/\/+$/, "") : "";
  const name = path.basename(raw);
  if (!name || name === "." || name === "..") {
    throw new Error("The path of a file or folder inside the workspace is required.");
  }
  const parent = await resolveWorkspacePath(workspaceRoot, path.dirname(raw));
  const absolutePath = path.join(parent.absolutePath, name);
  return { absolutePath, relativePath: path.relative(parent.rootReal, absolutePath) };
}

const conflict = (stat, relativePath) =>
  Object.assign(
    new Error(`A ${stat.isDirectory() ? "folder" : "file"} already exists: ${relativePath}`),
    { status: 409 },
  );

const lstatOrNull = (target) =>
  fsp.lstat(target).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });

export async function deleteWorkspaceEntry(workspaceRoot, relativePath, { recursive = false } = {}) {
  const target = await resolveWorkspaceEntry(workspaceRoot, relativePath);
  const stat = await fsp.lstat(target.absolutePath);
  if (stat.isDirectory()) {
    if (!recursive) throw new Error(`Deleting a folder needs recursive=1: ${target.relativePath}`);
    await fsp.rm(target.absolutePath, { recursive: true });
  } else {
    await fsp.unlink(target.absolutePath);
  }
  return { deleted: true, path: target.relativePath };
}

export async function createWorkspaceFolder(workspaceRoot, relativePath) {
  const target = await resolveWorkspaceEntry(workspaceRoot, relativePath);
  const existing = await lstatOrNull(target.absolutePath);
  if (existing) throw conflict(existing, target.relativePath);
  await fsp.mkdir(target.absolutePath);
  return { path: target.relativePath };
}

/** Move or rename. Only a file may replace a file, and only with `overwrite`; folders are never merged. */
export async function moveWorkspaceEntry(workspaceRoot, from, to, { overwrite = false } = {}) {
  const source = await resolveWorkspaceEntry(workspaceRoot, from);
  const target = await resolveWorkspaceEntry(workspaceRoot, to);
  const stat = await fsp.lstat(source.absolutePath);
  if (source.absolutePath === target.absolutePath) return { path: target.relativePath };
  if (target.absolutePath.startsWith(source.absolutePath + path.sep)) {
    throw new Error("Cannot move a folder into itself.");
  }
  const existing = await lstatOrNull(target.absolutePath);
  if (existing && (!overwrite || existing.isDirectory() || stat.isDirectory())) {
    throw conflict(existing, target.relativePath);
  }
  await fsp.rename(source.absolutePath, target.absolutePath);
  return { path: target.relativePath };
}

/** Strip auth secrets before launching browser or workspace shell children. */
export function sanitizeChildEnv(baseEnv = process.env) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (SECRET_ENV_KEYS.has(key)) continue;
    clean[key] = value;
  }
  return clean;
}

/**
 * Resolve a relative path strictly inside `workspaceRoot`, rejecting `..` escapes
 * and symlink hops that point outside the workspace even when the leaf does not exist yet.
 * The path is taken as it is: "a " and "a" are two different files here.
 */
export async function resolveWorkspacePath(workspaceRoot, relativePath = "") {
  const rootReal = await fsp.realpath(workspaceRoot);
  const raw = typeof relativePath === "string" ? relativePath : "";
  if (raw.includes("\0")) {
    throw new Error("Path must not contain null bytes.");
  }
  if (path.isAbsolute(raw)) {
    throw new Error("Path must be relative to /data/workspace.");
  }

  const candidate = path.resolve(rootReal, raw || ".");
  assertInsideRoot(rootReal, candidate);

  // Walk up until an existing path is found, then confirm its realpath stays inside rootReal.
  let probe = candidate;
  const missingTail = [];
  while (true) {
    try {
      const realProbe = await fsp.realpath(probe);
      assertInsideRoot(rootReal, realProbe);
      const finalPath = missingTail.length
        ? path.resolve(realProbe, ...missingTail.reverse())
        : realProbe;
      assertInsideRoot(rootReal, finalPath);
      return {
        rootReal,
        absolutePath: finalPath,
        relativePath: path.relative(rootReal, finalPath) || ".",
      };
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
      const parent = path.dirname(probe);
      if (parent === probe) throw error;
      missingTail.push(path.basename(probe));
      probe = parent;
    }
  }
}

function assertInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error("Path escapes the agent workspace boundary.");
  }
}

export async function listWorkspaceFiles(
  workspaceRoot,
  { relativePath = "", depth = 2, limit = DEFAULT_LIST_LIMIT } = {},
) {
  const target = await resolveWorkspacePath(workspaceRoot, relativePath);
  const maxDepth = Math.max(1, Math.min(MAX_LIST_DEPTH, Math.trunc(depth)));
  const maxEntries = Math.max(1, Math.min(MAX_LIST_LIMIT, Math.trunc(limit)));

  const stat = await fsp.stat(target.absolutePath);
  if (!stat.isDirectory()) {
    return {
      root: target.relativePath,
      entries: [
        {
          path: target.relativePath,
          type: "file",
          size: stat.size,
          modifiedAt: stat.mtime.toISOString(),
        },
      ],
      truncated: false,
    };
  }

  const entries = [];
  let truncated = false;

  async function walk(dirPath, currentDepth) {
    if (truncated) return;
    const dirents = await fsp.readdir(dirPath, { withFileTypes: true });
    dirents.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirents) {
      if (entries.length >= maxEntries) {
        truncated = true;
        return;
      }
      const abs = path.join(dirPath, dirent.name);
      const rel = path.relative(target.rootReal, abs);
      let entryType = "other";
      let size = null;
      let modifiedAt = null;
      try {
        const entryStat = await fsp.lstat(abs);
        modifiedAt = entryStat.mtime.toISOString();
        if (entryStat.isDirectory()) entryType = "dir";
        else if (entryStat.isFile()) {
          entryType = "file";
          size = entryStat.size;
        } else if (entryStat.isSymbolicLink()) {
          entryType = "symlink";
        }
      } catch {
        continue;
      }

      entries.push({ path: rel, type: entryType, size, modifiedAt });

      if (entryType === "dir" && currentDepth < maxDepth) {
        await walk(abs, currentDepth + 1);
      }
    }
  }

  await walk(target.absolutePath, 1);
  return { root: target.relativePath, entries, truncated };
}

export async function readWorkspaceFile(
  workspaceRoot,
  { relativePath, offset = 0, maxChars = DEFAULT_READ_CHARS },
) {
  const target = await resolveWorkspacePath(workspaceRoot, relativePath);
  const stat = await fsp.stat(target.absolutePath);
  if (!stat.isFile()) {
    throw new Error(`Not a regular file: ${target.relativePath}`);
  }
  if (stat.size > 10 * 1024 * 1024) {
    throw new Error(
      `File is too large for text reading (${stat.size} bytes). Use pc_exec for large files.`,
    );
  }

  const buffer = await fsp.readFile(target.absolutePath);
  const sample = buffer.subarray(0, Math.min(buffer.length, 4096));
  if (sample.includes(0)) {
    throw new Error(
      `Binary file cannot be read as UTF-8 text: ${target.relativePath}`,
    );
  }

  const fullText = buffer.toString("utf8");
  const start = Math.max(0, Math.trunc(offset));
  const limit = Math.max(1, Math.min(MAX_READ_CHARS, Math.trunc(maxChars)));
  const slice = fullText.slice(start, start + limit);
  const hasMore = start + slice.length < fullText.length;

  return {
    path: target.relativePath,
    totalChars: fullText.length,
    offset: start,
    returnedChars: slice.length,
    hasMore,
    nextOffset: hasMore ? start + slice.length : null,
    content: slice,
  };
}

export async function writeWorkspaceFile(
  workspaceRoot,
  { relativePath, content, append = false },
) {
  const target = await resolveWorkspacePath(workspaceRoot, relativePath);
  const bytes = Buffer.byteLength(content, "utf8");
  if (bytes > MAX_WRITE_BYTES) {
    throw new Error(
      `Content exceeds maximum single write size (${MAX_WRITE_BYTES} bytes).`,
    );
  }

  await fsp.mkdir(path.dirname(target.absolutePath), { recursive: true });
  // Re-verify after parent creation in case an existing symlink was traversed.
  await resolveWorkspacePath(workspaceRoot, relativePath);

  if (append) {
    await fsp.appendFile(target.absolutePath, content, "utf8");
  } else {
    const tempPath = `${target.absolutePath}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tempPath, content, "utf8");
    await fsp.rename(tempPath, target.absolutePath);
  }

  const stat = await fsp.stat(target.absolutePath);
  return {
    path: target.relativePath,
    bytesWritten: bytes,
    totalSize: stat.size,
    mode: append ? "append" : "overwrite",
  };
}

export async function execWorkspaceCommand(
  workspaceRoot,
  {
    command,
    cwd = "",
    timeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    signal,
    env = process.env,
  },
) {
  const workingDir = await resolveWorkspacePath(workspaceRoot, cwd);
  const stat = await fsp.stat(workingDir.absolutePath);
  if (!stat.isDirectory()) {
    throw new Error(`Working directory is not a directory: ${workingDir.relativePath}`);
  }

  const clampedTimeout = Math.max(
    1_000,
    Math.min(MAX_EXEC_TIMEOUT_MS, Math.trunc(timeoutMs)),
  );
  const startedAt = Date.now();

  if (signal?.aborted) {
    return {
      cwd: workingDir.relativePath,
      exitCode: null,
      timedOut: false,
      cancelled: true,
      truncated: false,
      durationMs: 0,
      stdout: "",
      stderr: "Command cancelled before start.",
    };
  }

  return new Promise((resolve) => {
    const child = spawn("bash", ["-lc", command], {
      cwd: workingDir.absolutePath,
      env: sanitizeChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });

    let stdout = "";
    let stderr = "";
    let totalChars = 0;
    let truncated = false;
    let timedOut = false;
    let cancelled = false;
    let forceKillTimer = null;

    const killGroup = (sig) => {
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          // already exited
        }
      }
    };

    const stopChild = () => {
      killGroup("SIGTERM");
      if (!forceKillTimer) {
        forceKillTimer = setTimeout(() => killGroup("SIGKILL"), FORCE_KILL_DELAY_MS);
        forceKillTimer.unref?.();
      }
    };

    const appendChunk = (target, chunk) => {
      const text = chunk.toString("utf8");
      const remaining = MAX_EXEC_OUTPUT_CHARS - totalChars;
      if (remaining <= 0) {
        truncated = true;
        return target;
      }
      if (text.length > remaining) {
        truncated = true;
        totalChars += remaining;
        return target + text.slice(0, remaining);
      }
      totalChars += text.length;
      return target + text;
    };

    child.stdout.on("data", (chunk) => {
      stdout = appendChunk(stdout, chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = appendChunk(stderr, chunk);
    });

    const onAbort = () => {
      cancelled = true;
      stopChild();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      timedOut = true;
      stopChild();
    }, clampedTimeout);
    timer.unref?.();

    child.once("error", (error) => {
      clearTimeout(timer);
      if (forceKillTimer) clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        cwd: workingDir.relativePath,
        exitCode: null,
        timedOut: false,
        cancelled: false,
        truncated: false,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr: `${stderr}${stderr ? "\n" : ""}${error.message}`,
      });
    });

    // "close" waits for every holder of the pipes, so a program started with `&` would hold the call until its timeout.
    // The pipes stay open and read (output dropped), so that program keeps running.
    child.once("exit", (code) => {
      clearTimeout(timer);
      setTimeout(() => finish(code, true), EXIT_DRAIN_MS);
    });
    child.once("close", (code) => finish(code, false));

    let finished = false;
    const finish = (code, background) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (forceKillTimer && !background) clearTimeout(forceKillTimer);
      signal?.removeEventListener("abort", onAbort);
      resolve({
        cwd: workingDir.relativePath,
        exitCode: code,
        timedOut,
        cancelled,
        truncated,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
        ...(background && !timedOut && !cancelled ? { backgroundRunning: true } : {}),
      });
    };
  });
}

export async function readImageWithinBudget(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const mimeType = IMAGE_MIME_BY_EXT.get(ext);
  if (!mimeType) {
    throw new Error(
      `Unsupported image extension "${ext}". Supported: png, jpg, jpeg, webp, gif.`,
    );
  }
  const buffer = await fsp.readFile(filePath);
  const base64 = buffer.toString("base64");
  if (base64.length > MAX_IMAGE_BASE64_CHARS) {
    throw new Error(
      `Image exceeds MCP transfer budget (${buffer.length} bytes raw). Capture as JPEG or crop smaller.`,
    );
  }
  return { data: base64, mimeType, bytes: buffer.length };
}

export function runSimpleCommand(command, args, { env = process.env, timeoutMs = 20_000, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      env: sanitizeChildEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const out = [];
    const err = [];
    let finished = false;

    const done = (fn, value) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn(value);
    };

    const onAbort = () => {
      child.kill("SIGTERM");
      done(reject, new Error(`${command} cancelled`));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      done(reject, new Error(`${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk) => out.push(chunk));
    child.stderr.on("data", (chunk) => err.push(chunk));
    child.once("error", (error) => done(reject, error));
    child.once("close", (code) => {
      done(resolve, {
        exitCode: code,
        stdout: Buffer.concat(out).toString("utf8"),
        stderr: Buffer.concat(err).toString("utf8"),
      });
    });
  });
}

/** Read MCP token from an inherited FD (closed immediately) or env var, then clear env. */
export function loadAuthToken() {
  const allowNoAuth = process.env.AGENT_PC_ALLOW_NO_AUTH === "true";
  let token = "";

  const fdRaw = process.env.AGENT_PC_TOKEN_FD;
  if (fdRaw && /^\d+$/.test(fdRaw)) {
    const fd = Number(fdRaw);
    try {
      token = fs.readFileSync(fd, "utf8").trim();
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // already closed
      }
    }
  } else if (typeof process.env.AGENT_PC_MCP_TOKEN === "string") {
    token = process.env.AGENT_PC_MCP_TOKEN.trim();
  }

  for (const key of SECRET_ENV_KEYS) {
    delete process.env[key];
  }

  if (!token && !allowNoAuth) {
    throw new Error(
      "MCP auth token is missing. Set AGENT_PC_MCP_TOKEN (or AGENT_PC_ALLOW_NO_AUTH=true for local loopback only).",
    );
  }
  return { token: token || null, allowNoAuth };
}
