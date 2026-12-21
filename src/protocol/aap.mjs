/**
 * aap.mjs — AAP v1 (AIT Agent Protocol) constants: the single contract
 * source between ait-web (pure forwarder) and any ait-agent implementation.
 * See ../../PROTOCOL.md for the human-readable spec.
 *
 * ait-web only imports this file from its tests (contract checks); at run
 * time it relies on the wire format alone, so an agent written in another
 * language/SDK only has to speak this protocol.
 */

export const PROTOCOL_VERSION = "aap/1";
export const API_PREFIX = "/aap/v1";
export const SECRET_HEADER = "x-aap-secret";
/** One JSON line the agent prints on stdout once it listens. */
export const READY_LINE_KEY = "ready";
export const SSE_HEARTBEAT_MS = 15_000;

/**
 * SSE event types (agent → web → browser). Fields are only ever ADDED
 * (AAP is backward compatible):
 *   text_delta  {text, turnId?, offset?} — incremental text of one LLM turn;
 *               turnId identifies the turn, offset is the byte-ish start
 *               offset of this fragment inside the turn's full text, so a
 *               reconnecting client can dedupe/merge after an afterSeq replay
 *   done        {text, aborted?} — end of a turn (aborted:true when stopped)
 *   ready       {lastSeq} — first event of an events subscription: the seq
 *               the client is caught up to; replay (afterSeq) + live stream
 *               are established atomically before it, removing the race
 *               between subscribing and sending
 *   progress    {op, message?} — core write progress (gateway onProgress)
 *   draft_missing {kind?, text} — a discussion/codegen turn ended without a
 *               parseable ````ait-chunk / ````code fence (wrong backtick
 *               count, unclosed fence, or the model only asked questions);
 *               the console offers a one-click regenerate
 *   closed      {reason} — the session was released; the SSE stream ends
 */
export const EVENT_TYPES = Object.freeze([
  "ready",
  "text_delta",
  "tool_use",
  "tool_denied",
  "draft",
  "draft_missing",
  "done",
  "error",
  "command_started",
  "command_result",
  "background",
  "confirm_required",
  "needs_input",
  // v2.0: delivery + subscription model (B mode, shared sessions)
  "user_input",
  "busy",
  "confirm_resolved",
  "progress",
  "closed",
]);

/** getInfo (POST /info) whitelist — the only query types accepted. */
export const INFO_TYPES = Object.freeze([
  "state",
  "versions",
  "version",
  "graph",
  "relations",
  "deps",
  "impact",
  "search",
  "summary",
  "validate",
]);

/** One-shot confirm tokens carried by confirm_required / --confirm-token. */
export const CONFIRM_TOKEN_RE = /^[\w-]{16,128}$/;

/** Error code → default HTTP status (anything unlisted is answered with 200 + ok:false). */
export const ERROR_STATUS = Object.freeze({
  BAD_ARGS: 400,
  BAD_JSON: 400,
  BODY_TOO_LARGE: 413,
  UNSUPPORTED_MEDIA_TYPE: 415,
  FORBIDDEN: 403,
  FORBIDDEN_HOST: 403,
  FORBIDDEN_ORIGIN: 403,
  NOT_FOUND: 404,
  SESSION_NOT_FOUND: 404,
  CONFIRM_REQUIRED: 409,
  WRITE_BUSY: 409,
  VERSION_NOT_WRITABLE: 409,
  TURN_IN_PROGRESS: 409,
  ADAPTER_UNAVAILABLE: 503,
  // core gateway codes (passed through by spec-service / orchestrator)
  CORE_UNAVAILABLE: 503,
  CORE_TIMEOUT: 504,
  CORE_STILL_RUNNING: 202,
  INTERNAL: 500,
});

export function statusFor(code, fallback = 200) {
  return (code && ERROR_STATUS[code]) || fallback;
}

/** Session ids are opaque to clients but must stay path/URL safe. */
export const SESSION_ID_RE = /^[\w-]{1,128}$/;
