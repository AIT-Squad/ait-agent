/**
 * server.mjs — the AAP v1 HTTP/SSE surface of ait-agent.
 *
 * Who may call: only the ait-web server process (or tests). Defenses, all
 * required for every request:
 *   1. bound to 127.0.0.1 (bin/ait-agent.mjs);
 *   2. Host must be this listener (127.0.0.1:<port> / localhost:<port>) —
 *      defeats DNS rebinding;
 *   3. any request carrying an Origin header is refused — a browser must
 *      never talk to the agent directly (ait-web strips browser headers);
 *   4. x-aap-secret must equal the launcher-provided secret (constant time);
 *   5. mutating requests must be application/json.
 *
 * Handlers live in spec-service / session-service; they return
 * `{status, body}` (JSON) or, for chat turns, an async iterable of events
 * that is written as SSE (`data: <json>\n\n`, `: ping` heartbeat every 15s).
 */
import crypto from "node:crypto";

import { API_PREFIX, PROTOCOL_VERSION, SECRET_HEADER, SESSION_ID_RE, SSE_HEARTBEAT_MS, statusFor } from "../protocol/aap.mjs";

const MAX_BODY_BYTES = 2 * 1024 * 1024;

export class HttpError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function secretMatches(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string" || !expected) return false;
  const a = Buffer.from(provided, "utf-8");
  const b = Buffer.from(expected, "utf-8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** @returns {null | {status: number, code: string, error: string}} */
export function checkAgentRequest(req, secret) {
  const port = req.socket?.localPort;
  const host = String(req.headers.host ?? "").toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
    return { status: 403, code: "FORBIDDEN_HOST", error: `Forbidden: unexpected Host ${host || "(none)"}` };
  }
  if (req.headers.origin !== undefined || req.headers["sec-fetch-site"] !== undefined) {
    return { status: 403, code: "FORBIDDEN_ORIGIN", error: "Forbidden: browsers may not call ait-agent directly" };
  }
  if (!secretMatches(req.headers[SECRET_HEADER], secret)) {
    return { status: 403, code: "FORBIDDEN", error: "Forbidden: missing or invalid agent secret" };
  }
  const method = req.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    const ct = String(req.headers["content-type"] ?? "").split(";")[0].trim().toLowerCase();
    if (ct !== "application/json") {
      return { status: 415, code: "UNSUPPORTED_MEDIA_TYPE", error: "Content-Type must be application/json" };
    }
  }
  return null;
}

export function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (buf) => {
      size += buf.length;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "BODY_TOO_LARGE", `request body exceeds ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
    req.on("error", reject);
  });
}

export async function readJson(req) {
  const text = await readBody(req);
  if (!text.trim()) return {};
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    throw new HttpError(400, "BAD_JSON", "request body is not valid JSON");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new HttpError(400, "BAD_JSON", "request body must be a JSON object");
  }
  return value;
}

/**
 * @param {{secret: string, spec: any, sessions: any, commands: () => object, health: () => object, audit: any, debug?: {log(src: string, kind: string, data?: object): void}}} deps
 */
export function createAgentHandler({ secret, spec, sessions, commands, health, audit, debug }) {
  async function route(req, res, url, meta) {
    const { method } = req;
    const p = url.pathname.slice(API_PREFIX.length);
    // every JSON reply leaves through send() / json(): the debug log records what
    // the caller (ait-web) sent and what it got back — see core/debug-log.mjs
    const send = (status, payload) => {
      meta.response = payload;
      sendJson(res, status, payload);
    };
    const json = async () => (meta.body = await readJson(req));
    const reply = (r) => send(r.status ?? statusFor(r.body?.code), r.body);

    // debug-log intake (ait-web's own entries + the browser's forwarded ones); these
    // two are neither logged nor audited themselves
    if (method === "POST" && (p === "/debug/log" || p === "/debug/log/web")) {
      meta.silent = true;
      const body = await json();
      const list = Array.isArray(body?.entries) ? body.entries.slice(0, 50) : [body?.entry];
      let accepted = 0;
      for (const entry of list) {
        if (!entry || typeof entry !== "object" || typeof entry.kind !== "string" || !entry.kind) continue;
        accepted += 1;
        const web = p.endsWith("/web");
        debug?.log(web ? "web" : "browser", entry.kind.slice(0, 64), entry.data ?? {}, web && Number.isInteger(body?.pid) ? body.pid : undefined);
      }
      return send(200, { ok: true, accepted });
    }

    if (p === "/health" && method === "GET") return send(200, { ok: true, protocol: PROTOCOL_VERSION, ...health() });
    if (p === "/boot" && method === "GET") return reply(await spec.boot(meta)); // deprecated: kept for the launcher handshake
    if (p === "/info" && method === "POST") return reply(await spec.info(await json(), meta));
    if (p === "/commands" && method === "GET") return send(200, { ok: true, ...commands() });
    if (p === "/sessions" && method === "POST") {
      meta.kind = "chat";
      return reply(await sessions.open(await json(), meta));
    }
    if (p === "/sessions" && method === "GET") {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      return reply(await sessions.list({ limit: Number.isFinite(limit) ? limit : 50 }, meta));
    }

    const m = p.match(/^\/sessions\/([^/]+)(?:\/(messages|events|close))?$/);
    if (m) {
      const [, id, action] = m;
      if (!SESSION_ID_RE.test(id)) return send(400, { ok: false, code: "BAD_ARGS", error: "invalid session id" });
      meta.kind = "chat";
      if (!action && method === "GET") return reply(await sessions.info(id, meta));
      if (action === "messages" && method === "GET") {
        return reply(await sessions.messages(id, meta, url.searchParams.get("afterSeq")));
      }
      if (action === "messages" && method === "POST") {
        const body = await json();
        // 审计只记斜杠命令的开头，用于核对「页面提交的命令」与「实际执行的命令」是否一致；普通对话正文不落审计
        if (typeof body?.text === "string" && body.text.startsWith("/")) meta.args = [body.text.trim().slice(0, 200)];
        const pre = sessions.checkTurn(id, body);
        if (pre) { meta.ok = false; meta.code = pre.body?.code ?? null; return reply(pre); }
        meta.ok = true;
        return reply(await sessions.deliver(id, body));
      }
      if (action === "events" && method === "GET") {
        meta.ok = true;
        // headers first, then subscribe: subscribe() is synchronous, so the
        // ready event + afterSeq replay + live registration are atomic and
        // no event can be lost or duplicated between reconnect ends
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Content-Type-Options": "nosniff",
        });
        res.flushHeaders?.();
        if (!sessions.getSession(id)) {
          res.write(`data: ${JSON.stringify({ type: "error", code: "SESSION_NOT_FOUND", message: `unknown chat session ${id}` })}\n\n`);
          res.end();
          return;
        }
        const afterSeq = url.searchParams.get("afterSeq");
        debug?.log("agent", "sse.open", { session: id, afterSeq });
        const writer = {
          write: (line) => {
            if (!res.writableEnded) res.write(line);
          },
          // the session-service ends every subscriber stream on release (closed)
          end: () => {
            if (!res.writableEnded) res.end();
          },
        };
        sessions.subscribe(id, writer, afterSeq);
        let closed = false;
        res.on("close", () => {
          if (closed) return;
          closed = true;
          debug?.log("agent", "sse.close", { session: id });
          // a gone subscriber only drops its own end — never aborts the turn
          sessions.unsubscribe(id, writer);
        });
        const ping = setInterval(() => {
          if (!closed && !res.writableEnded) res.write(": ping\n\n");
        }, Number(process.env.AIT_AGENT_SSE_PING_MS) || SSE_HEARTBEAT_MS);
        ping.unref?.();
        return;
      }
      if (action === "close" && method === "POST") {
        // no request body is read (or required) for close
        return reply(await sessions.close(id, meta));
      }
    }
    send(404, { ok: false, code: "NOT_FOUND", error: `unknown endpoint ${method} ${url.pathname}` });
  }

  return async function handle(req, res) {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const started = Date.now();
    const meta = { kind: req.method === "GET" ? "read" : "write", cmd: `${req.method} ${url.pathname}`, args: [], ok: null, code: null };
    const denied = checkAgentRequest(req, secret);
    if (denied) {
      audit?.append({ ...meta, kind: "denied", ok: false, code: denied.code, durationMs: 0 });
      debug?.log("agent", "http.denied", { method: req.method, path: url.pathname, code: denied.code });
      sendJson(res, denied.status, { ok: false, code: denied.code, error: denied.error });
      return;
    }
    if (!url.pathname.startsWith(API_PREFIX + "/")) {
      sendJson(res, 404, { ok: false, code: "NOT_FOUND", error: `unknown endpoint ${url.pathname}` });
      return;
    }
    try {
      await route(req, res, url, meta);
    } catch (err) {
      meta.ok = false;
      meta.code = err instanceof HttpError ? err.code : "INTERNAL";
      if (res.headersSent) {
        res.end();
      } else if (err instanceof HttpError) {
        sendJson(res, err.status, { ok: false, code: err.code, error: err.message });
        meta.response = { ok: false, code: err.code, error: err.message };
      } else {
        console.error("[ait-agent] route error:", err);
        sendJson(res, 500, { ok: false, code: "INTERNAL", error: err.message });
        meta.response = { ok: false, code: "INTERNAL", error: err.message };
      }
    } finally {
      if (meta.ok === null) meta.ok = res.statusCode < 400;
      if (!meta.silent) {
        audit?.append({ ...meta, durationMs: Date.now() - started });
        debug?.log("agent", "http", { method: req.method, path: url.pathname + url.search, body: meta.body, status: res.statusCode, ms: Date.now() - started, response: meta.response });
      }
    }
  };
}
