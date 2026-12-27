import test from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  ensureSafeDir,
  isWithinRoot,
  openSafeDir,
  readSafeFile,
  unlinkSafeFile,
  writeSafeFileAtomic
} from "../src/util/safe-fs.js";

async function withTempDir(fn) {
  const dir = await mkdtemp(join(tmpdir(), "dsh-acp-safefs-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 30 }).catch(() => {});
  }
}

test("openSafeDir creates nested directories, reads/writes safely, and rejects traversal segments", async () => {
  await withTempDir(async (root) => {
    const missing = await openSafeDir(root, [".agents", "agents"], { create: false });
    assert.equal(missing, undefined);

    const created = await openSafeDir(root, [".agents", "agents"], { create: true });
    assert.ok(created);
    assert.equal(isWithinRoot(created.root, created.path), true);
    try {
      const target = join(created.path, "dsh-fast.md");
      await writeSafeFileAtomic(target, "hello world", { exclusive: false });
      const read1 = await readSafeFile(target, { rootDir: created.root, maxBytes: 1024 });
      assert.equal(read1.text, "hello world");

      await writeSafeFileAtomic(target, "updated content", { exclusive: false });
      const read2 = await readSafeFile(target, { rootDir: created.root, maxBytes: 1024 });
      assert.equal(read2.text, "updated content");

      await assert.rejects(
        () => readSafeFile(target, { rootDir: created.root, maxBytes: 4 }),
        (err) => err && err.code === "EFBIG"
      );

      await unlinkSafeFile(target);
      await assert.rejects(() => readSafeFile(target), (err) => err && err.code === "ENOENT");
    } finally {
      await created.close();
    }

    await assert.rejects(() => openSafeDir(root, [".."], { create: false }), /非法目录段/);
  });
});

test("writeSafeFileAtomic with exclusive:true rejects duplicate creation (idempotent receipt semantics)", async () => {
  await withTempDir(async (root) => {
    const dir = await ensureSafeDir(join(root, "continuations"), { create: true });
    const receiptPath = join(dir, "abc123.json");
    await writeSafeFileAtomic(receiptPath, JSON.stringify({ ok: 1 }), { exclusive: true });
    const read = await readSafeFile(receiptPath);
    assert.deepEqual(JSON.parse(read.text), { ok: 1 });

    await assert.rejects(
      () => writeSafeFileAtomic(receiptPath, JSON.stringify({ ok: 2 }), { exclusive: true }),
      (err) => err && err.code === "EEXIST"
    );
  });
});

test("readSafeFile rejects symlinks when OS permits symlink creation", async () => {
  await withTempDir(async (root) => {
    const real = join(root, "real.txt");
    const link = join(root, "link.txt");
    await writeFile(real, "secret", "utf8");
    let createdLink = false;
    try {
      await symlink(real, link);
      createdLink = true;
    } catch {
      // Windows without Developer Mode / admin privileges may reject symlink creation.
    }
    if (createdLink) {
      await assert.rejects(
        () => readSafeFile(link),
        (err) => err && err.code === "ELOOP"
      );
    }
  });
});

test("POSIX mode checks allow umask 0002 (0664) by default, reject world-writable (0666), and enforce 0600 under strictMode", async (t) => {
  if (process.platform === "win32") {
    t.skip("POSIX file permission mode bits do not apply on Windows");
    return;
  }
  await withTempDir(async (root) => {
    const cfg = join(root, "subagents.yaml");
    await writeFile(cfg, "version: 1\n", "utf8");
    await chmod(cfg, 0o664);
    const ok = await readSafeFile(cfg);
    assert.equal(ok.text, "version: 1\n");

    await assert.rejects(() => readSafeFile(cfg, { strictMode: true }), (err) => err && err.code === "EACCES");

    await chmod(cfg, 0o666);
    await assert.rejects(() => readSafeFile(cfg), (err) => err && err.code === "EACCES");
  });
});
