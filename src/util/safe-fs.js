/**
 * Cross-platform safe filesystem primitives.
 *
 * Replaces Linux-only `/proc/self/fd/<fd>`, hard `O_NOFOLLOW`/`O_NONBLOCK`,
 * and POSIX-only `process.getuid()` / `mode & 0o022` assumptions so workspace
 * config, YAML subagent policies, and continuation receipts work identically
 * on Windows, Linux, and macOS while preserving symlink/ownership hardening.
 */

import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdir, open, realpath, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";

const IS_WIN = process.platform === "win32";
const O_NOFOLLOW = !IS_WIN && typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
const O_NONBLOCK = !IS_WIN && typeof fsConstants.O_NONBLOCK === "number" ? fsConstants.O_NONBLOCK : 0;
const O_DIRECTORY = !IS_WIN && typeof fsConstants.O_DIRECTORY === "number" ? fsConstants.O_DIRECTORY : 0;

function normalizeForPrefix(p) {
  const resolved = resolve(p);
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

export function isWithinRoot(rootPath, candidatePath) {
  const root = normalizeForPrefix(rootPath);
  const target = normalizeForPrefix(candidatePath);
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
}

function assertPosixOwnershipAndMode(info, label = "路径", { strictMode = false } = {}) {
  if (IS_WIN) return;
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
    throw Object.assign(new Error(`${label}必须由当前用户持有`), { code: "EACCES" });
  }
  const forbiddenMask = strictMode ? 0o022 : 0o002;
  if ((info.mode & forbiddenMask) !== 0) {
    throw Object.assign(
      new Error(strictMode ? `${label}权限不安全（不允许同组或其他用户写入）` : `${label}权限不安全（不允许其他用户写入）`),
      { code: "EACCES" }
    );
  }
}

async function assertNotSymlinkOnWindows(targetPath, label = "路径") {
  const info = await lstat(targetPath);
  if (info.isSymbolicLink()) {
    throw Object.assign(new Error(`拒绝访问符号链接${label}`), { code: "ELOOP" });
  }
  return info;
}

async function renameWithRetry(src, dest, maxRetries = 6) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(src, dest);
      return;
    } catch (error) {
      const retryable = IS_WIN && error && (error.code === "EPERM" || error.code === "EBUSY" || error.code === "EACCES");
      if (!retryable || attempt >= maxRetries) throw error;
      await new Promise((r) => setTimeout(r, 20 * (attempt + 1)));
    }
  }
}

/**
 * Ensure a standalone directory exists (optionally creating it) and passes
 * symlink & POSIX ownership/mode checks.
 */
export async function ensureSafeDir(dirPath, { create = true, mode = 0o700, label = "目录", strictMode = false } = {}) {
  if (typeof dirPath !== "string" || !isAbsolute(dirPath)) {
    throw new Error(`${label}路径必须为绝对路径`);
  }
  if (create) {
    await mkdir(dirPath, { recursive: true, mode });
  }
  const info = await lstat(dirPath);
  if (info.isSymbolicLink()) {
    throw Object.assign(new Error(`拒绝使用符号链接${label}`), { code: "ELOOP" });
  }
  if (!info.isDirectory()) {
    throw Object.assign(new Error(`${label}不是有效目录`), { code: "ENOTDIR" });
  }
  assertPosixOwnershipAndMode(info, label, { strictMode });
  return realpath(dirPath);
}

/**
 * Safely traverse nested subdirectory `segments` under `rootDir` without
 * following symlinks or escaping `rootDir`. Works on Windows, Linux, and macOS.
 */
export async function openSafeDir(rootDir, segments = [], { create = false, mode = 0o700, label = "配置目录", strictMode = false } = {}) {
  if (typeof rootDir !== "string" || !isAbsolute(rootDir)) {
    throw new Error("Workspace unavailable");
  }
  const rootReal = await realpath(rootDir);
  const rootInfo = await stat(rootReal);
  if (!rootInfo.isDirectory()) {
    throw Object.assign(new Error("Workspace root is not a directory"), { code: "ENOTDIR" });
  }

  let currentPath = rootReal;
  const handles = [];
  try {
    for (const seg of segments) {
      if (typeof seg !== "string" || seg === "" || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
        throw new Error(`非法目录段: ${String(seg)}`);
      }
      const target = join(currentPath, seg);
      if (create) {
        try {
          await mkdir(target, { mode });
        } catch (err) {
          if (err?.code !== "EEXIST") throw err;
        }
      }
      if (!IS_WIN) {
        let fd;
        try {
          fd = await open(target, fsConstants.O_RDONLY | O_DIRECTORY | O_NOFOLLOW);
        } catch (err) {
          if (!create && err?.code === "ENOENT") {
            await Promise.all(handles.map((h) => h.close().catch(() => {})));
            return undefined;
          }
          throw err;
        }
        const info = await fd.stat();
        handles.push(fd);
        if (!info.isDirectory()) {
          throw Object.assign(new Error(`${label}不是有效目录`), { code: "ENOTDIR" });
        }
        assertPosixOwnershipAndMode(info, label, { strictMode });
        const resolved = await realpath(target);
        if (!isWithinRoot(rootReal, resolved)) {
          throw Object.assign(new Error(`${label}越界`), { code: "ELOOP" });
        }
        currentPath = resolved;
      } else {
        let info;
        try {
          info = await assertNotSymlinkOnWindows(target, label);
        } catch (err) {
          if (!create && err?.code === "ENOENT") return undefined;
          throw err;
        }
        if (!info.isDirectory()) {
          throw Object.assign(new Error(`${label}不是有效目录`), { code: "ENOTDIR" });
        }
        const resolved = await realpath(target);
        if (!isWithinRoot(rootReal, resolved)) {
          throw Object.assign(new Error(`${label}越界`), { code: "ELOOP" });
        }
        currentPath = resolved;
      }
    }
    return {
      root: rootReal,
      path: currentPath,
      close: async () => {
        await Promise.all(handles.map((h) => h.close().catch(() => {})));
      }
    };
  } catch (err) {
    await Promise.all(handles.map((h) => h.close().catch(() => {})));
    throw err;
  }
}

/**
 * Safely read a UTF-8 file, rejecting symlinks, non-regular files, hard links,
 * oversized files, and (on POSIX) unsafe ownership/permissions.
 */
export async function readSafeFile(filePath, {
  maxBytes = 64 * 1024,
  requireSingleLink = true,
  checkOwner = true,
  strictMode = false,
  rootDir = undefined,
  label = "文件"
} = {}) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) {
    throw new Error(`${label}路径必须为绝对路径`);
  }
  if (IS_WIN) {
    await assertNotSymlinkOnWindows(filePath, label);
  }
  if (rootDir !== undefined) {
    const [rootReal, fileReal] = await Promise.all([realpath(rootDir), realpath(filePath)]);
    if (!isWithinRoot(rootReal, fileReal)) {
      throw Object.assign(new Error(`${label}超出允许目录`), { code: "ELOOP" });
    }
  }
  const fd = await open(filePath, fsConstants.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile()) {
      throw Object.assign(new Error(`${label}必须是普通文件`), { code: "EINVAL" });
    }
    if (requireSingleLink && info.nlink !== 1) {
      throw Object.assign(new Error(`${label}不能有硬链接`), { code: "EINVAL" });
    }
    if (checkOwner) {
      assertPosixOwnershipAndMode(info, label, { strictMode });
    }
    if (info.size > maxBytes) {
      throw Object.assign(new Error(`${label}超过大小上限 (${maxBytes} bytes)`), { code: "EFBIG" });
    }
    const text = await fd.readFile("utf8");
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw Object.assign(new Error(`${label}超过大小上限 (${maxBytes} bytes)`), { code: "EFBIG" });
    }
    return { text, info };
  } finally {
    await fd.close();
  }
}

/**
 * Write a UTF-8 file safely:
 * - `exclusive: true`: create exclusively with `O_CREAT | O_EXCL` (idempotent receipts).
 * - `exclusive: false`: write temp file in same dir, fsync, and atomically rename.
 */
export async function writeSafeFileAtomic(filePath, text, {
  exclusive = false,
  mode = 0o600,
  ensureParent = false,
  tempPrefix = ".dsh-tmp-"
} = {}) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) {
    throw new Error("目标文件路径必须为绝对路径");
  }
  const dir = dirname(filePath);
  if (ensureParent) {
    await ensureSafeDir(dir, { create: true });
  }
  if (exclusive) {
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
    const fd = await open(filePath, flags, mode);
    try {
      await fd.writeFile(text, "utf8");
      await fd.sync();
    } finally {
      await fd.close();
    }
    return;
  }

  const tempPath = join(dir, `${tempPrefix}${randomUUID()}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | O_NOFOLLOW;
  let wroteTemp = false;
  try {
    const fd = await open(tempPath, flags, mode);
    wroteTemp = true;
    try {
      await fd.writeFile(text, "utf8");
      await fd.sync();
    } finally {
      await fd.close();
    }
    await renameWithRetry(tempPath, filePath);
    wroteTemp = false;
  } finally {
    if (wroteTemp) {
      await unlink(tempPath).catch(() => {});
    }
  }
}

export async function unlinkSafeFile(filePath) {
  await unlink(filePath);
}
