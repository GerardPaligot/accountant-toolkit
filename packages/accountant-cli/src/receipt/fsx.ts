/**
 * File-system primitives of the receipt store: atomic writes (temp file in the target directory,
 * fsync, rename), sha256 of a file, and the store lock (receipts/.lock, stale after 10 minutes or when its
 * same-host process is gone).
 */
import { closeSync, copyFileSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

const tmpPath = (path: string) => join(dirname(path), `.${basename(path)}.tmp-${process.pid}`);

function fsyncDir(dir: string): void {
  try {
    const fd = openSync(dir, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch {
    // Directory fsync is not supported everywhere (e.g. some network file systems); the rename stands.
  }
}

/** Write `data` to `path` atomically: readers see the old file or the new one, never a partial one. */
export function atomicWrite(path: string, data: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tmpPath(path);
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, typeof data === "string" ? Buffer.from(data, "utf8") : data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/** Copy `src` to `dest` atomically (temp copy, fsync, rename). */
export function atomicCopy(src: string, dest: string): void {
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = tmpPath(dest);
  copyFileSync(src, tmp);
  const fd = openSync(tmp, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, dest);
  fsyncDir(dirname(dest));
}

export const sha256Of = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
export const sha256File = (path: string): string => sha256Of(readFileSync(path));

export const LOCK_FILE = ".lock";
export const LOCK_STALE_MS = 10 * 60 * 1000;

export class LockError extends Error {}

export interface LockInfo {
  pid: number;
  at: string;
  command: string;
  /** Host that took the lock: pid liveness is only checked on the same host. */
  host?: string;
  /** Random token identifying this acquisition (release and takeover compare it). */
  token?: string;
}

export interface LockOptions {
  /** A lock older than this is taken over (default 10 minutes, design Q10). */
  staleMs?: number;
  /** How long to wait for a live lock before giving up (default 30 s). */
  waitMs?: number;
  command?: string;
  now?: () => number;
}

const sleep = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const rand = () => randomBytes(6).toString("hex");

function readLock(path: string): LockInfo | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return v && typeof v === "object" && typeof v.pid === "number" && typeof v.at === "string" ? (v as LockInfo) : null;
  } catch {
    return null;
  }
}

/** Snapshot of a lock file as inspected: identity (inode, mtime) plus raw content. */
interface Seen {
  ino: number;
  mtimeMs: number;
  raw: string;
}

function inspect(path: string): Seen | null {
  try {
    const st = lstatSync(path);
    return { ino: st.ino, mtimeMs: st.mtimeMs, raw: readFileSync(path, "utf8") };
  } catch {
    return null;
  }
}

const sameFile = (a: Seen, b: Seen) => a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.raw === b.raw;

/** Same-host pid that no longer exists (ESRCH). EPERM means the process exists. */
function deadOnThisHost(info: LockInfo): boolean {
  if (info.host !== hostname() || info.pid === process.pid || !Number.isInteger(info.pid) || info.pid <= 0) return false;
  try {
    process.kill(info.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
}

/**
 * Create the lock atomically: write a complete temp file, then link() it to the lock path. link fails
 * with EEXIST when the lock is held, and the lock file is never visible empty or half-written.
 */
function tryCreate(path: string, info: LockInfo): boolean {
  const tmp = `${path}.tmp-${process.pid}-${rand()}`;
  const fd = openSync(tmp, "wx");
  try {
    writeSync(fd, JSON.stringify(info));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try {
      unlinkSync(tmp);
    } catch {
      // Already gone.
    }
  }
}

/**
 * Why `seen` is stale, or null when it is live. A readable lock ages from its `at` date (mtime when
 * `at` is not a date); an unreadable one ages from its mtime only, so a lock being written is never
 * mistaken for a stale one. A same-host lock whose pid is gone is stale at once.
 */
function staleReason(seen: Seen, nowMs: number, staleMs: number): string | null {
  let info: LockInfo | null = null;
  try {
    const v = JSON.parse(seen.raw);
    if (v && typeof v === "object" && typeof v.pid === "number" && typeof v.at === "string") info = v as LockInfo;
  } catch {
    // Unreadable: mtime decides.
  }
  if (!info) return nowMs - seen.mtimeMs > staleMs ? "unreadable lock file" : null;
  const at = Date.parse(info.at);
  const age = nowMs - (Number.isNaN(at) ? seen.mtimeMs : at);
  const who = `pid ${info.pid}, ${info.command}, since ${info.at}`;
  if (age > staleMs) return who;
  if (deadOnThisHost(info)) return `${who}, process gone`;
  return null;
}

/**
 * Take over a stale lock without racing another taker: rename it to a unique grave name, then check the
 * grave is still the file judged stale. If another process replaced the lock in between, the renamed
 * file is a live lock: it is linked back (when the path is free) and the takeover is abandoned.
 */
function takeOver(path: string, seen: Seen): boolean {
  const grave = `${path}.stale-${process.pid}-${rand()}`;
  try {
    renameSync(path, grave);
  } catch {
    return false; // Someone else moved it first.
  }
  const now = inspect(grave);
  const ok = now !== null && sameFile(now, seen);
  if (!ok) {
    try {
      linkSync(grave, path);
    } catch {
      // The path was re-created meanwhile: that holder owns the lock; the moved one was superseded.
    }
  }
  try {
    unlinkSync(grave);
  } catch {
    // Already gone.
  }
  return ok;
}

/**
 * Run `fn` holding receipts/.lock. The lock is created atomically (temp file + link); a live lock is
 * waited on for `waitMs`, then a LockError is thrown. A stale lock (see staleReason) is taken over
 * through takeOver, and the takeover is reported through `warnings`.
 */
export function withLock<T>(receiptsDir: string, fn: () => T, warnings: string[], o: LockOptions = {}): T {
  const staleMs = o.staleMs ?? LOCK_STALE_MS;
  const waitMs = o.waitMs ?? 30_000;
  const now = o.now ?? Date.now;
  mkdirSync(receiptsDir, { recursive: true });
  const path = join(receiptsDir, LOCK_FILE);
  const mine: LockInfo = { pid: process.pid, at: new Date(now()).toISOString(), command: o.command ?? "receipt", host: hostname(), token: rand() };
  const started = now();
  for (;;) {
    if (tryCreate(path, mine)) break;
    const seen = inspect(path);
    if (!seen) continue; // Released between link and inspect.
    const reason = staleReason(seen, now(), staleMs);
    if (reason) {
      if (takeOver(path, seen)) warnings.push(`warning: took over a stale store lock (${reason})`);
      continue;
    }
    if (now() - started >= waitMs) {
      const held = readLock(path);
      throw new LockError(`the receipt store is locked by pid ${held?.pid ?? "?"} (${held?.command ?? "?"}, since ${held?.at ?? "?"}); retry later, or remove ${path} if that process is gone`);
    }
    sleep(20 + Math.floor(Math.random() * 30));
  }
  try {
    return fn();
  } finally {
    const held = readLock(path);
    if (held && held.token === mine.token) {
      try {
        unlinkSync(path);
      } catch {
        // Already gone.
      }
    }
  }
}
