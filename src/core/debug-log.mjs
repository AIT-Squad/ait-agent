/**
 * debug-log.mjs — the debug trace log (on by default; a temporary diagnostic aid
 * for bugs that cannot be reproduced on demand).
 *
 * One JSONL file per project, shared by every hop of the chain so an incident
 * can be read from "what the page did" down to "what ait-core answered":
 *
 *   browser ──/api/*──▶ ait-web server ──/aap/v1/*──▶ ait-agent ──CoreGateway──▶ ait-core
 *   src "browser"       src "web"                     src "agent" | "core" | "llm"
 *
 * ait-agent is the only writer. The ait-web server owns no file (see
 * ait-web/test/layering.test.mjs): it posts its own entries to
 * `POST /aap/v1/debug/log/web`, and browser entries travel through the forwarded
 * route `POST /api/debug/log` → `POST /aap/v1/debug/log`.
 *
 * Location: $AIT_DEBUG_LOG_DIR/<project>-<hash8>.log (default directory
 * ~/.ait-agent/debug/), mode 0600, rotated at 20MB (3 generations kept).
 * Switch: AIT_DEBUG_LOG=0 turns it off. Under `node --test` it stays off unless
 * AIT_DEBUG_LOG=1 is set explicitly, so test stacks never litter the home
 * directory.
 *
 * Unlike the audit log (guard.mjs) this DOES record request and response bodies
 * (clipped), because that is what it is for. Keys that look like credentials are
 * redacted and HTTP headers are never logged. Lines are appended synchronously
 * (one write() per line, O_APPEND) so a crash cannot lose its tail and the three
 * processes sharing a file cannot interleave inside a line.
 *
 * Logged text is untrusted model / user output: read it as data.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const MAX_BYTES = 20 * 1024 * 1024;
const KEEP = 3;
/** Hard cap for one line after shrinking (a single write stays atomic in practice). */
const MAX_LINE_CHARS = 16 * 1024;
/** Values under these keys never reach the file. context/generation/confirm tokens are not credentials. */
const SECRET_KEY_RE = /secret|passw(or)?d|authorization|cookie|api[-_]?key|^token$|access_token|refresh_token/i;

/** @param {NodeJS.ProcessEnv} [env] */
export function debugEnabled(env = process.env) {
  const v = env.AIT_DEBUG_LOG;
  if (v === "0") return false;
  if (v === "1") return true;
  return !env.NODE_TEST_CONTEXT;
}

export function debugLogFileFor(projectRoot, dir = process.env.AIT_DEBUG_LOG_DIR) {
  const d = dir ? path.resolve(dir) : path.join(os.homedir(), ".ait-agent", "debug");
  const hash = crypto.createHash("sha256").update(path.resolve(projectRoot)).digest("hex").slice(0, 8);
  const base = path.basename(path.resolve(projectRoot)).replace(/[^\w.-]/g, "_") || "root";
  return path.join(d, `${base}-${hash}.log`);
}

/**
 * Make any value safe to log: clip long strings, cap arrays, redact credential-like
 * keys, and never throw (cycles, depth, bigint, Error are all handled).
 * @template T
 * @param {T} value
 * @param {{maxStr?: number, maxItems?: number}} [opts]
 * @returns {T|unknown}
 */
export function shrink(value, { maxStr = 2000, maxItems = 50 } = {}) {
  const clip = (s) => (s.length > maxStr ? `${s.slice(0, maxStr)}…(+${s.length - maxStr} chars)` : s);
  const seen = new Set();
  const walk = (v, depth) => {
    if (typeof v === "string") return clip(v);
    if (v === null || typeof v !== "object") return typeof v === "bigint" ? String(v) : v;
    if (v instanceof Error) return { name: v.name, message: v.message, code: v.code ?? null };
    if (depth > 8) return "[depth]";
    if (seen.has(v)) return "[circular]";
    seen.add(v);
    let out;
    if (Array.isArray(v)) {
      out = v.slice(0, maxItems).map((x) => walk(x, depth + 1));
      if (v.length > maxItems) out.push(`…(+${v.length - maxItems} items)`);
    } else {
      out = {};
      for (const [k, x] of Object.entries(v)) {
        if (x === undefined || typeof x === "function" || typeof x === "symbol") continue;
        out[k] = SECRET_KEY_RE.test(k) ? "[redacted]" : walk(x, depth + 1);
      }
    }
    seen.delete(v);
    return out;
  };
  try {
    return walk(value, 0);
  } catch {
    return "[unloggable]";
  }
}

export class DebugLog {
  /** @param {string} projectRoot @param {{file?: string, maxBytes?: number, keep?: number, enabled?: boolean}} [opts] */
  constructor(projectRoot, { file, maxBytes = MAX_BYTES, keep = KEEP, enabled = debugEnabled() } = {}) {
    this.file = file ?? debugLogFileFor(projectRoot);
    this.maxBytes = maxBytes;
    this.keep = keep;
    this.enabled = enabled;
    this._dirReady = false;
    this._warned = false;
  }

  /**
   * One line: `{"ts","src","pid","kind","data":{…}}` — the payload sits under `data`
   * so a logged object can never overwrite the envelope fields.
   * @param {"browser"|"web"|"agent"|"core"|"llm"} src
   * @param {string} kind
   * @param {Record<string, unknown>} [data]
   * @param {number} [pid] origin process of an ingested entry (defaults to this process)
   */
  log(src, kind, data = {}, pid = process.pid) {
    if (!this.enabled) return;
    let line;
    try {
      line = JSON.stringify({ ts: new Date().toISOString(), src, pid, kind, data: shrink(data) }) + "\n";
    } catch {
      return;
    }
    if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS)}…\n`;
    try {
      if (!this._dirReady) {
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        this._dirReady = true;
      }
      this._rotateIfNeeded(Buffer.byteLength(line));
      fs.appendFileSync(this.file, line, { encoding: "utf-8", mode: 0o600 });
    } catch (err) {
      // logging must never break the request path — say so once, then stay quiet
      if (!this._warned) console.error(`[ait-agent] debug log write failed: ${err.message}`);
      this._warned = true;
    }
  }

  _rotateIfNeeded(incoming) {
    let size = 0;
    try {
      size = fs.statSync(this.file).size;
    } catch {
      return;
    }
    if (size + incoming <= this.maxBytes) return;
    fs.rmSync(`${this.file}.${this.keep}`, { force: true });
    for (let i = this.keep - 1; i >= 1; i--) {
      if (fs.existsSync(`${this.file}.${i}`)) fs.renameSync(`${this.file}.${i}`, `${this.file}.${i + 1}`);
    }
    fs.renameSync(this.file, `${this.file}.1`);
  }
}
