/**
 * guard.mjs — shared argument patterns, the global WriteLock and the JSONL
 * audit log (moved from ait-web/server/guard.mjs). The exec whitelist
 * itself now lives in ../orchestrator/commands.mjs — the single command
 * registry shared by GUI exec and chat slash commands.
 *
 * Every AAP call (read or write) is appended as one JSON line
 * {ts, kind, cmd, args, ok, code, durationMs} to the audit file OUTSIDE the
 * host workspace: $AIT_AGENT_AUDIT_DIR or ~/.ait-agent/audit/<basename>-<hash8>.jsonl,
 * rotated at 5MB (3 generations kept). Never content bodies, tokens, secrets or prompts.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

/** Hard budgets per command class ("写命令超时不强杀"). */
export const TIMEOUTS = {
  read: 120_000,
  // writes may run core's own acceptance pipeline; on expiry the call is
  // NOT abandoned bookkeeping-wise — CORE_STILL_RUNNING keeps the write lock
  // busy until the underlying worker truly settles (clean rollback preserved).
  write: 900_000,
  // delivery.prepare / generation.registerReceipt (memory-mode codegen)
  codegen: 600_000,
  acceptance: 600_000,
};

/** Version name — the same rule as ait-core (`versionName` in api/operations.ts):
 *  `vMAJOR.MINOR`, no leading zeros. Rejected here, before the core call. */
export const VERSION_RE = /^v(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)$/;
/** Any chunk id, split suffix allowed: [FSD]-loan-service:quota-check */
export const CHUNK_ID_RE = /^\[(PRD|FSD|TDD)\]-[\w.:[\]-]{1,200}$/;
/** Root chunk id (= file name), no split suffix. */
export const ROOT_ID_RE = /^\[(PRD|FSD|TDD)\]-[\w.-]{1,200}$/;
export const TDD_ROOT_RE = /^\[TDD\]-[\w.-]{1,200}$/;
/** codegen 属主：普通 TDD 根，或直接拥有测试文件的模块 / 单测 TEST 块。 */
export const CODEGEN_OWNER_RE = /^\[(?:TDD|FSD)\]-[\w.-]{1,200}(?::TEST)?$/;
/** Free-text search term: no leading dash (option injection), no control chars. */
export const SEARCH_RE = /^[^\s-][^\x00-\x1f\x7f]{0,199}$/;

export function displayCommand(args) {
  return ["ait", ...args].join(" ");
}

/**
 * Global write mutex: at most one mutating core operation at a time.
 * Non-blocking — a second writer gets WRITE_BUSY instead of queueing, so the
 * UI can say "有写操作进行中". After `fn` settles the lock is held until
 * `idle()` resolves (the gateway's "no live write" promise): a write that
 * outlived its HTTP budget (CORE_STILL_RUNNING) keeps the lock until the
 * underlying core call really settles.
 */
export class WriteLock {
  /** @param {{idle?: () => Promise<void>}} [opts] */
  constructor({ idle } = {}) {
    this.idle = idle ?? (() => Promise.resolve());
    this._busy = false;
    /** @type {Promise<void>} */
    this._released = Promise.resolve();
  }

  get busy() {
    return this._busy;
  }

  /** Resolves once the lock is free (used by graceful shutdown). */
  whenIdle() {
    return this._released;
  }

  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  async run(fn) {
    if (this._busy) {
      const err = new Error("有写操作进行中，请等待其完成后重试");
      err.code = "WRITE_BUSY";
      throw err;
    }
    this._busy = true;
    let release;
    this._released = new Promise((r) => {
      release = r;
    });
    try {
      return await fn();
    } finally {
      this.idle()
        .catch(() => {})
        .then(() => {
          this._busy = false;
          release();
        });
    }
  }
}

const AUDIT_MAX_BYTES = 5 * 1024 * 1024;
const AUDIT_KEEP = 3;

export function auditFileFor(projectRoot, auditDir = process.env.AIT_AGENT_AUDIT_DIR) {
  const dir = auditDir ? path.resolve(auditDir) : path.join(os.homedir(), ".ait-agent", "audit");
  const hash = crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 8);
  const base = path.basename(path.resolve(projectRoot)).replace(/[^\w.-]/g, "_") || "root";
  return path.join(dir, `${base}-${hash}.jsonl`);
}

export class AuditLog {
  /** @param {string} projectRoot @param {{file?: string, maxBytes?: number, keep?: number}} [opts] */
  constructor(projectRoot, { file, maxBytes = AUDIT_MAX_BYTES, keep = AUDIT_KEEP } = {}) {
    this.file = file ?? auditFileFor(projectRoot);
    this.maxBytes = maxBytes;
    this.keep = keep;
    this.count = 0;
    /** async append queue — never blocks the event loop */
    this._chain = Promise.resolve();
    this._dirReady = false;
  }

  append(entry) {
    const line =
      JSON.stringify({
        ts: new Date().toISOString(),
        kind: entry.kind ?? null,
        cmd: entry.cmd,
        args: entry.args ?? [],
        ok: entry.ok ?? null,
        code: entry.code ?? null,
        durationMs: entry.durationMs ?? null,
      }) + "\n";
    this._chain = this._chain.then(() => this._write(line));
    return this._chain;
  }

  /** Resolves when every queued line has been written. */
  flush() {
    return this._chain;
  }

  async _write(line) {
    try {
      if (!this._dirReady) {
        await fsp.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
        this._dirReady = true;
      }
      await this._rotateIfNeeded(Buffer.byteLength(line));
      await fsp.appendFile(this.file, line, { encoding: "utf-8", mode: 0o600 });
      this.count += 1;
    } catch (err) {
      console.error(`[ait-agent] audit write failed: ${err.message}`);
    }
  }

  async _rotateIfNeeded(incoming) {
    let size = 0;
    try {
      size = (await fsp.stat(this.file)).size;
    } catch {
      return;
    }
    if (size + incoming <= this.maxBytes) return;
    // file.jsonl → file.jsonl.1 → … → file.jsonl.<keep> (oldest dropped)
    await fsp.rm(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) await fsp.rename(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    await fsp.rename(this.file, `${this.file}.1`);
  }
}
