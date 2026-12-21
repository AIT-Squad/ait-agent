#!/usr/bin/env node
/**
 * ait-agent — AAP v1 service: orchestrates ait-core (via the CoreGateway,
 * in-process Node API) and LLM sessions for ait-web. Runtime-agnostic: the
 * only built-in adapter is `fake`; real runtimes (pi, deepseek …) are
 * registered by shell packages (ait-pi, a future ait-ds) via
 * AIT_AGENT_ADAPTER_MODULES.
 *
 * Usage:
 *   AIT_AGENT_SECRET=<random> node bin/ait-agent.mjs [project-dir]
 *       [--port <n>] [--adapter <name>] [--core node|fake] [--model <provider/id>]
 *
 * project-dir is the HOST project root (contains project-docs/); default cwd.
 * --port 0 (default) picks a free port. Once listening, ONE JSON line is
 * printed on stdout: {"ready":true,"port":N,"protocol":"aap/1","adapter":{…},"core":{…}}
 * (the launcher reads it; everything else goes to stderr).
 *
 * Env: AIT_AGENT_SECRET (required, ≥16 chars — never via argv),
 *      AIT_AGENT_ADAPTER, AIT_AGENT_ADAPTER_MODULES (adapter module paths
 *      registered by shell packages, path-delimiter separated),
 *      AIT_AGENT_CORE, AIT_AGENT_MODEL, AIT_CORE_PATH (built ait-core when
 *      not resolvable), AIT_AGENT_AUDIT_DIR, AIT_AGENT_SESSIONS_DIR,
 *      AIT_PARENT_PID (exit when that pid is gone). Adapter-specific env
 *      passes straight through (e.g. AIT_PI_SDK for the pi adapter).
 *
 * Shutdown (SIGINT/SIGTERM): stop accepting → release sessions → wait for a
 * gateway write in flight (max 900s, never killed — see core/gateway-node)
 * → dispose gateway → flush audit → exit. Second signal: now.
 */
import { createServer } from "node:http";
import fs from "node:fs";
import path from "node:path";

import { loadAdapter } from "../src/adapters/adapter.mjs";
import { DebugLog } from "../src/core/debug-log.mjs";
import { loadGateway } from "../src/core/gateway.mjs";
import { AuditLog, TIMEOUTS } from "../src/core/guard.mjs";
import { createSpecService } from "../src/core/spec-service.mjs";
import { createAgentHandler } from "../src/http/server.mjs";
import { listCommands } from "../src/orchestrator/commands.mjs";
import { createSessionService } from "../src/orchestrator/session-service.mjs";
import { PROTOCOL_VERSION } from "../src/protocol/aap.mjs";

const argv = process.argv.slice(2);
let projectRoot = process.cwd();
let port = 0;
let adapterName = process.env.AIT_AGENT_ADAPTER || "fake";
let coreName = process.env.AIT_AGENT_CORE || "node";
let model = process.env.AIT_AGENT_MODEL || null;

function die(msg) {
  console.error(`[ait-agent] error: ${msg}`);
  process.exit(1);
}

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--port") {
    port = Number(argv[++i]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) die("--port must be an integer between 0 and 65535");
  } else if (a === "--adapter") {
    adapterName = String(argv[++i]);
  } else if (a === "--core") {
    coreName = String(argv[++i]);
  } else if (a === "--model") {
    model = String(argv[++i]);
  } else if (a === "--project") {
    projectRoot = path.resolve(String(argv[++i]));
  } else if (a === "--help" || a === "-h") {
    console.error("Usage: AIT_AGENT_SECRET=… node bin/ait-agent.mjs [project-dir] [--port <n>] [--adapter <name>] [--core node|fake] [--model <provider/id>]");
    process.exit(0);
  } else if (!a.startsWith("-")) {
    projectRoot = path.resolve(a);
  } else {
    die(`unknown option ${a}`);
  }
}

const secret = process.env.AIT_AGENT_SECRET ?? "";
if (secret.length < 16) die("AIT_AGENT_SECRET must be set (≥16 chars); it is passed by the launcher via env, never argv");
if (!fs.existsSync(projectRoot)) die(`project directory not found: ${projectRoot}`);
projectRoot = fs.realpathSync(projectRoot);
if (!fs.existsSync(path.join(projectRoot, "project-docs"))) {
  console.error(`[ait-agent] warning: no project-docs/ under ${projectRoot} — ait-core ops will fail with NOT_AT_PROJECT_ROOT`);
}

const audit = new AuditLog(projectRoot);
// debug trace (on by default; AIT_DEBUG_LOG=0 turns it off) — see src/core/debug-log.mjs
const debug = new DebugLog(projectRoot);

// ── core gateway ───────────────────────────────────────────────────────────
let gateway = null;
let coreStatus = { id: coreName, ok: false, reason: null, version: null };
try {
  gateway = await loadGateway(coreName, { projectRoot, audit, debug });
  const probe = await gateway.probe();
  coreStatus = { id: gateway.id, ok: probe.ok, reason: probe.reason ?? null, version: probe.version ?? null };
  if (!probe.ok) console.error(`[ait-agent] core gateway ${gateway.id} not usable: ${probe.reason} — spec queries degraded`);
} catch (err) {
  coreStatus = { id: coreName, ok: false, reason: err.message, version: null };
  console.error(`[ait-agent] core gateway ${coreName} failed to load: ${err.message} — spec queries degraded`);
  gateway = null;
}
if (!gateway) {
  // keep the process (and read-only sessions) alive; spec data shows CORE_UNAVAILABLE
  gateway = await loadGateway("fake", { projectRoot, audit });
  console.error("[ait-agent] running with the fake core gateway as a placeholder — do NOT write specs in this state");
}

// ── LLM adapter ────────────────────────────────────────────────────────────
let adapter = null;
let adapterStatus = { id: adapterName, ok: false, reason: null };
try {
  adapter = await loadAdapter(adapterName, { cwd: projectRoot, model });
  const probe = await adapter.probe();
  adapterStatus = { id: adapter.id, ok: probe.ok, reason: probe.reason ?? null };
  if (!probe.ok) console.error(`[ait-agent] adapter ${adapter.id} not usable: ${probe.reason} — chat degraded`);
} catch (err) {
  adapterStatus = { id: adapterName, ok: false, reason: err.message, code: err.code ?? "ADAPTER_UNAVAILABLE" };
  console.error(`[ait-agent] adapter ${adapterName} failed to load: ${err.message} — chat degraded`);
  adapter = null;
}

const spec = createSpecService({
  gateway,
  projectRoot,
  audit,
  adapterStatus: () => adapterStatus,
});
const sessions = createSessionService({
  spec,
  adapter: adapterStatus.ok ? adapter : null,
  adapterStatus: () => adapterStatus,
  projectRoot,
  debug,
});

const handler = createAgentHandler({
  secret,
  spec,
  sessions,
  audit,
  debug,
  commands: () => ({ commands: listCommands() }),
  health: () => ({
    adapter: adapterStatus,
    core: coreStatus,
    project: path.basename(projectRoot),
    projectRoot,
    aitBin: { bin: "ait-core", how: coreStatus.ok ? gateway.id : "unavailable" },
    pid: process.pid,
  }),
});

const server = createServer((req, res) => {
  handler(req, res).catch((err) => {
    console.error("[ait-agent] unhandled route error:", err);
    if (!res.headersSent) res.statusCode = 500;
    res.end(JSON.stringify({ ok: false, error: "internal error", code: "INTERNAL" }));
  });
});
server.keepAliveTimeout = 65_000;
// SSE turns and long writes are bounded by the services, not the socket
server.requestTimeout = 0;
server.headersTimeout = 30_000;

server.once("error", (err) => die(`could not bind 127.0.0.1:${port} — ${err.message}`));
server.listen(port, "127.0.0.1", () => {
  const address = server.address();
  const bound = typeof address === "object" && address ? address.port : port;
  process.stdout.write(JSON.stringify({ ready: true, port: bound, protocol: PROTOCOL_VERSION, adapter: adapterStatus, core: coreStatus, pid: process.pid }) + "\n");
  console.error(`[ait-agent] ${PROTOCOL_VERSION} on 127.0.0.1:${bound} · project ${projectRoot} · core ${coreStatus.id}${coreStatus.ok ? ` v${coreStatus.version}` : " (degraded)"} · adapter ${adapterStatus.id}${adapterStatus.ok ? "" : " (degraded)"} · audit ${audit.file} · debug log ${debug.enabled ? debug.file : "off (AIT_DEBUG_LOG=0)"}`);
});

// ── graceful shutdown ──────────────────────────────────────────────────────

let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) {
    console.error(`[ait-agent] ${reason} again — exiting now`);
    process.exit(130);
  }
  shuttingDown = true;
  console.error(`[ait-agent] ${reason} — shutting down`);
  server.close();
  server.closeIdleConnections?.();
  server.closeAllConnections?.();
  await sessions.disposeAll().catch(() => {});
  if (spec.lock.busy || gateway.inflight() > 0) {
    console.error(`[ait-agent] waiting for the running core write to finish (max ${TIMEOUTS.write / 1000}s; signal again to force)…`);
    await Promise.race([gateway.writeIdle(), new Promise((r) => setTimeout(r, TIMEOUTS.write).unref())]);
  }
  await gateway.dispose().catch(() => {});
  await audit.flush();
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));

const parentPid = Number(process.env.AIT_PARENT_PID);
if (Number.isInteger(parentPid) && parentPid > 1) {
  const watch = setInterval(() => {
    try {
      process.kill(parentPid, 0);
    } catch {
      clearInterval(watch);
      void shutdown(`parent ${parentPid} gone`);
    }
  }, 5_000);
  watch.unref();
}
