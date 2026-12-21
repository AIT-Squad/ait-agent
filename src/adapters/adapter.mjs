/**
 * adapter.mjs — the LlmAdapter seam inside ait-agent. The orchestrator only
 * talks to this contract; an LLM runtime (pi, Claude, deepseek …) ships as an
 * adapter module: the deterministic fake is built in here, real runtimes are
 * registered by shell packages (ait-pi, a future ait-ds …) via
 * AIT_AGENT_ADAPTER_MODULES — ait-web never changes.
 *
 * @typedef {{kind: "chat"|"discussion"|"codegen", layer?: string, target?: string,
 *            version?: string, action?: string, parent?: string|null, targetFile?: string|null,
 *            title?: string}} SessionMeta
 * @typedef {{id: string, title: string, meta: SessionMeta, createdAt: string|null,
 *            updatedAt: string|null, messageCount: number|null}} SessionSummary
 * @typedef {{role: "user"|"assistant"|"tool", text: string, ts: string|null, name?: string}} HistoryMessage
 *
 * AgentEvent (yielded by prompt):
 *   {type:"text_delta", text} | {type:"tool_use", name, input?} | {type:"tool_denied", name, reason?}
 *   {type:"done", text, aborted?, isError?} | {type:"error", message, code?}
 *   `done.aborted` marks a turn stopped via abort() (distinct from errors).
 *
 * Checklist for a NEW adapter (test/adapter-contract.test.mjs must pass
 * unchanged): id/probe/openSession/resumeSession/prompt/abort/close/
 * listSessions/getMessages/dispose, session-id jail, SESSION_NOT_FOUND with
 * that exact code, one turn at a time, consumer-stops-early ⇒ abort,
 * read-only tools confined to cwd, and every turn ends with done.
 *
 * Adapter MODULE registration (AIT_AGENT_ADAPTER_MODULES, path-delimiter
 * separated): each entry is an absolute path (or import specifier) to a module
 * exporting `ADAPTER_ID` (e.g. "pi") and `createAdapter(opts) → LlmAdapter`.
 *
 * @typedef {Object} LlmAdapter
 * @property {string} id
 * @property {() => Promise<{ok: boolean, reason?: string}>} probe
 * @property {(opts: {cwd: string, systemPrompt: string, meta: SessionMeta}) => Promise<{sessionId: string}>} openSession
 *           Session ids must match /^[\w-]{1,128}$/. The runtime must be READ-ONLY and
 *           confined to `cwd` (no write/exec/network tools).
 * @property {(sessionId: string, opts?: {systemPrompt?: string}) => Promise<{sessionId: string, meta: SessionMeta|null}>} resumeSession
 *           Re-open a stored session; throws {code:"SESSION_NOT_FOUND"} when unknown.
 * @property {(sessionId: string, text: string) => AsyncIterable<any>} prompt
 *           One turn. If the consumer stops early the adapter must abort the run.
 * @property {(sessionId: string) => Promise<void>} abort
 * @property {(sessionId: string) => boolean} [isTurnActive]
 * @property {(sessionId: string, meta: SessionMeta) => Promise<void>} [updateMeta]
 * @property {(opts?: {limit?: number}) => Promise<SessionSummary[]>} listSessions
 * @property {(sessionId: string) => Promise<HistoryMessage[]>} getMessages
 *           Throws {code:"SESSION_NOT_FOUND"} when unknown.
 * @property {(sessionId: string) => Promise<void>} close   release runtime only, never delete history
 * @property {() => Promise<void>} dispose
 */
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ADAPTERS = {
  fake: () => import("./fake.mjs").then((m) => m.createFakeAdapter),
};

let extrasLoaded = false;
async function loadExtraAdapters() {
  if (extrasLoaded) return;
  extrasLoaded = true;
  const specs = (process.env.AIT_AGENT_ADAPTER_MODULES ?? "")
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean);
  for (const spec of specs) {
    const url = fs.existsSync(spec) ? pathToFileURL(spec).href : spec;
    const m = await import(url);
    const id = m.ADAPTER_ID ?? m.id;
    const factory = m.createAdapter ?? m.default;
    if (typeof id !== "string" || !id || typeof factory !== "function") {
      throw new Error(`adapter module ${spec} must export ADAPTER_ID and createAdapter`);
    }
    if (ADAPTERS[id]) throw new Error(`adapter "${id}" is already registered (module: ${spec})`);
    ADAPTERS[id] = () => factory;
  }
}

export function sessionNotFound(id) {
  const err = new Error(`unknown session ${id}`);
  err.code = "SESSION_NOT_FOUND";
  return err;
}

/** @returns {Promise<LlmAdapter>} */
export async function loadAdapter(name, opts) {
  await loadExtraAdapters();
  const load = ADAPTERS[name];
  if (!load) {
    const err = new Error(`unknown adapter "${name}" (available: ${Object.keys(ADAPTERS).join(", ")})`);
    err.code = "ADAPTER_UNAVAILABLE";
    throw err;
  }
  const factory = await load();
  return factory(opts);
}
