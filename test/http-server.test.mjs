/**
 * Real ait-agent process (fake adapter + fake ait): ready handshake, request
 * gate, AAP endpoints, SSE turn + heartbeat + client abort, graceful exit.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, "..", "bin", "ait-agent.mjs");
const SECRET = "s".repeat(32);

let proc;
let port;
let auditDir;

before(async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-proj-"));
  fs.mkdirSync(path.join(project, "project-docs"));
  auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-agent-audit-"));
  proc = spawn(process.execPath, [BIN, project, "--adapter", "fake", "--core", "fake"], {
    env: { ...process.env, AIT_AGENT_SECRET: SECRET, AIT_AGENT_AUDIT_DIR: auditDir, AIT_AGENT_SSE_PING_MS: "50", FAKE_ADAPTER_DELAY_MS: "120" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", () => {});
  const ready = await new Promise((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error(`agent did not start: ${out}`)), 15000);
    proc.stdout.on("data", (b) => {
      out += b;
      const line = out.split("\n").find((l) => l.startsWith("{"));
      if (line) {
        clearTimeout(t);
        resolve(JSON.parse(line));
      }
    });
  });
  assert.equal(ready.ready, true);
  assert.equal(ready.protocol, "aap/1");
  assert.equal(ready.adapter.id, "fake");
  port = ready.port;
});

after(() => {
  if (proc && proc.exitCode === null) proc.kill("SIGKILL");
});

/** raw http.request so we control Host/Origin precisely */
function call(p, { method = "GET", body, headers = {}, secret = SECRET } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: `/aap/v1${p}`,
        method,
        headers: {
          ...(secret ? { "x-aap-secret": secret } : {}),
          ...(data ? { "content-type": "application/json", "content-length": Buffer.byteLength(data) } : {}),
          ...headers,
        },
      },
      (res) => {
        let text = "";
        res.setEncoding("utf-8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, text, json: () => JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    if (data) req.write(data);
    req.end();
  });
}

test("gate: secret, Host, Origin, content-type", async () => {
  assert.equal((await call("/health", { secret: null })).status, 403);
  assert.equal((await call("/health", { secret: "x".repeat(32) })).status, 403);
  const host = await call("/health", { headers: { host: "evil.example" } });
  assert.equal(host.json().code, "FORBIDDEN_HOST");
  const origin = await call("/health", { headers: { origin: `http://127.0.0.1:${port}` } });
  assert.equal(origin.json().code, "FORBIDDEN_ORIGIN");
  const plain = await call("/commands/exec", { method: "POST", body: { args: ["state"] }, headers: { "content-type": "text/plain" } });
  assert.equal(plain.status, 415);
  assert.equal((await call("/nope")).status, 404);
});

test("health, boot, info, commands", async () => {
  const h = (await call("/health")).json();
  assert.equal(h.protocol, "aap/1");
  assert.equal(h.adapter.ok, true);
  const boot = (await call("/boot")).json();
  assert.equal(boot.devVersion, "v1.0");
  assert.equal(boot.agentProvider.id, "fake");
  assert.ok(boot.auditFile.startsWith(auditDir));
  const g = (await call("/info", { method: "POST", body: { type: "graph", params: { version: "v1.0" } } })).json();
  assert.equal(g.files[0].id, "[PRD]-demo");
  assert.equal((await call("/info", { method: "POST", body: { type: "graph", params: { version: "../x" } } })).status, 400);
  assert.ok((await call("/commands")).json().commands.length > 5);
});

test("info: 10-type whitelist, strict params, no spawn outside it", async () => {
  const types = ["state", "versions", "version", "graph", "relations", "deps", "impact", "search", "summary", "validate"];
  for (const type of types) {
    const params =
      type === "version" ? { version: "v1.0" } :
      type === "relations" || type === "deps" || type === "impact" ? { chunk: "[PRD]-demo" } :
      type === "search" ? { query: "demo" } :
      type === "graph" ? { version: "v1.0" } : {};
    const r = await call("/info", { method: "POST", body: { type, params } });
    assert.equal(r.status, 200, `${type}: ${r.text}`);
    assert.equal(r.json().ok, true, `${type}: ${r.text}`);
  }
  // whitelist + params rejected before any spawn
  assert.equal((await call("/info", { method: "POST", body: { type: "nope" } })).status, 400);
  assert.equal((await call("/info", { method: "POST", body: { type: "version", params: { version: "../x" } } })).status, 400);
  assert.equal((await call("/info", { method: "POST", body: { type: "deps", params: { chunk: "not-a-chunk" } } })).status, 400);
  assert.equal((await call("/info", { method: "POST", body: { type: "search", params: { query: "--help" } } })).status, 400);
});

test("removed bypass routes are gone (404)", async () => {
  for (const p of [
    "/commands/exec",
    "/chunks/write",
    "/acceptance/run",
    "/spec/graph",
    "/spec/impact",
  ]) {
    assert.equal((await call(p, { method: "POST", body: {} })).status, 404, p);
    assert.equal((await call(p)).status, 404, p);
  }
  const sid = (await call("/sessions", { method: "POST", body: {} })).json().sessionId;
  for (const p of [`/sessions/${sid}/commit`, `/sessions/${sid}/resume`, `/sessions/${sid}/abort`]) {
    assert.equal((await call(p, { method: "POST", body: {} })).status, 404, p);
  }
  await call(`/sessions/${sid}/close`, { method: "POST", body: {} });
});

/** open one SSE subscription end on /aap/v1/<path> (default: sessions/:id/events) */
function openEvents(sidOrPath) {
  const target = sidOrPath.startsWith("/sessions/") ? sidOrPath : `/sessions/${sidOrPath}/events`;
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: `/aap/v1${target}`, method: "GET", headers: { "x-aap-secret": SECRET } },
      (res) => {
        if (res.statusCode !== 200) return reject(new Error(`events: HTTP ${res.statusCode}`));
        res.setEncoding("utf-8");
        const events = [];
        let raw = "";
        let sawPing = false;
        res.on("data", (c) => {
          raw += c;
          if (raw.includes(": ping")) sawPing = true;
          let i;
          while ((i = raw.indexOf("\n\n")) >= 0) {
            const block = raw.slice(0, i);
            raw = raw.slice(i + 2);
            const line = block.split("\n").find((l) => l.startsWith("data: "));
            if (line) events.push(JSON.parse(line.slice(6)));
          }
        });
        resolve({
          req,
          res,
          events,
          raw: "",
          sawPing: () => sawPing || raw.includes(": ping"),
          close: () => req.destroy(),
          waitUntil: (pred, timeoutMs = 8000) =>
            new Promise((res2, rej2) => {
              const started = Date.now();
              const t = setInterval(() => {
                const hit = events.find(pred);
                if (hit) {
                  clearInterval(t);
                  res2(hit);
                } else if (Date.now() - started > timeoutMs) {
                  clearInterval(t);
                  rej2(new Error(`timeout waiting events: ${events.map((e) => e.type).join(",")}`));
                }
              }, 10);
            }),
        });
      },
    );
    req.on("error", () => {});
    req.end();
  });
}

test("delivery + subscription: receipt, multi-end broadcast, busy, afterSeq", async () => {
  const sid = (await call("/sessions", { method: "POST", body: {} })).json().sessionId;
  const a = await openEvents(sid);
  const b = await openEvents(sid);
  await a.waitUntil((e) => e.type === "busy" || e.seq !== undefined ? true : false).catch(() => {});

  // 1. delivery → receipt 202 with seq
  const r = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "DRAFT please", refs: [] } });
  assert.equal(r.status, 202);
  const receipt = r.json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.accepted, true);
  const input = await a.waitUntil((e) => e.type === "user_input");
  assert.equal(input.seq, receipt.seq, "the receipt carries the user_input seq");
  await a.waitUntil((e) => e.type === "done");
  await b.waitUntil((e) => e.type === "done");
  assert.deepEqual(a.events, b.events, "every end sees the very same events");
  assert.ok(a.events.some((e) => e.type === "text_delta"));
  assert.ok(!a.events.some((e) => e.type === "draft"), "no task → no draft extraction");
  // v2.1: the subscription opens with ready{lastSeq}, then seq strictly increases
  assert.equal(a.events[0].type, "ready");
  assert.ok(Number.isInteger(a.events[0].lastSeq));
  const numbered = a.events.filter((e) => e.seq !== undefined);
  for (let i = 1; i < numbered.length; i++) assert.ok(numbered[i].seq > numbered[i - 1].seq);

  // 2. busy while a turn is running → 409 receipt + busy broadcast
  const long = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "again" } });
  assert.equal(long.status, 202);
  const conflict = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "too soon" } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.json().code, "TURN_IN_PROGRESS");
  const busy = await a.waitUntil((e) => e.type === "busy");
  assert.equal(busy.code, "TURN_IN_PROGRESS");
  await b.waitUntil((e) => e.type === "busy");
  await a.waitUntil((e) => e.type === "done" && e.seq > busy.seq);
  await b.waitUntil((e) => e.type === "done" && e.seq > busy.seq);

  // 3. heartbeat comments reach the subscriber
  assert.ok(a.sawPing() || b.sawPing(), "SSE heartbeat comments");

  // 4. afterSeq backlog
  const cursor = a.events.find((e) => e.type === "user_input" && e.text === "again").seq;
  const missed = (await call(`/sessions/${sid}/messages?afterSeq=${cursor}`)).json();
  assert.ok(missed.ok);
  const missedText = missed.events.map((e) => e.type).join(",");
  assert.match(missedText, /text_delta/);
  assert.ok(missed.events.every((e) => e.seq > cursor));
  assert.ok(missed.events.some((e) => e.type === "done"));

  // 4b. v2.1: reconnect via events?afterSeq → ready first, then the merged
  // per-turn replay — the client recovers the turn text without loss or dup
  const recon = await openEvents(`/sessions/${sid}/events?afterSeq=${cursor}`);
  await recon.waitUntil((e) => e.type === "done");
  assert.equal(recon.events[0].type, "ready");
  assert.ok(recon.events.slice(1).every((e) => e.seq === undefined || e.seq > cursor));
  const liveText = a.events.filter((e) => e.type === "text_delta" && e.seq > cursor).map((e) => e.text).join("");
  const replayText = recon.events.filter((e) => e.type === "text_delta").map((e) => e.text).join("");
  assert.ok(replayText.length > 0);
  assert.equal(replayText, liveText, "replay reconstructs the live turn text exactly");
  const replayDelta = recon.events.find((e) => e.type === "text_delta");
  assert.ok(Number.isInteger(replayDelta.turnId) && Number.isInteger(replayDelta.offset), "deltas carry turnId + offset");
  recon.close();

  // 5. history still works without a cursor
  const msgs = (await call(`/sessions/${sid}/messages`)).json();
  assert.equal(msgs.messages.length, 4);
  const list = (await call("/sessions")).json();
  assert.ok(list.sessions.some((s) => s.id === sid));
  assert.equal((await call(`/sessions/${sid}/close`, { method: "POST", body: {} })).json().closed, true);
  assert.equal((await call(`/sessions/${sid}`)).status, 404);
  assert.equal((await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "x" } })).status, 404);
  assert.equal((await call(`/sessions/bad.id/messages`)).status, 400);
  a.close();
  b.close();
});

test("a gone subscriber only drops its own end; the turn keeps running", async () => {
  const sid = (await call("/sessions", { method: "POST", body: {} })).json().sessionId;
  const a = await openEvents(sid);
  const b = await openEvents(sid);
  const r = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "DRAFT please" } });
  assert.equal(r.status, 202);
  await a.waitUntil((e) => e.type === "text_delta");
  a.close(); // subscriber A goes away mid-turn
  await b.waitUntil((e) => e.type === "done");
  // the session accepts the next turn (A's disappearance never aborted it)
  const next = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "again" } });
  assert.equal(next.status, 202);
  await b.waitUntil((e) => e.type === "done" && e.text.includes("again"));
  b.close();
  await call(`/sessions/${sid}/close`, { method: "POST", body: {} });
});

test("confirm round-trip via session command (one-shot token)", async () => {
  const sid = (await call("/sessions", { method: "POST", body: {} })).json().sessionId;
  const a = await openEvents(sid);
  // 1st pass: needsConfirm without token → confirm_required (with token)
  const first = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "/ait prd confirm --version v1.0" } });
  assert.equal(first.status, 202);
  const cr = await a.waitUntil((e) => e.type === "confirm_required");
  assert.equal(cr.command, "prd confirm");
  assert.ok(cr.confirmToken, "one-shot confirmToken attached");
  assert.ok(cr.impact.length > 0);
  assert.ok(!a.events.some((e) => e.type === "command_result" && e.command === "prd confirm" && e.seq > cr.seq));
  // replay the token from another end (B): first match wins
  const b = await openEvents(sid);
  const b2 = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: `/ait prd confirm --version v1.0 --confirm-token ${cr.confirmToken}` } });
  assert.equal(b2.status, 202);
  await a.waitUntil((e) => e.type === "confirm_resolved");
  await a.waitUntil((e) => e.type === "command_result" && e.command === "prd confirm" && e.ok === true);
  await b.waitUntil((e) => e.type === "confirm_resolved");
  // the same token cannot be consumed twice
  const replay = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: `/ait prd confirm --version v1.0 --confirm-token ${cr.confirmToken}` } });
  assert.equal(replay.status, 202);
  const dup = await a.waitUntil((e) => e.type === "error" && e.code === "BAD_ARGS");
  assert.ok(dup, "a replayed token is BAD_ARGS");
  // wrong token is rejected too
  const bad = await call(`/sessions/${sid}/messages`, { method: "POST", body: { text: "/ait prd confirm --version v1.0 --confirm-token 0123456789abcdef" } });
  assert.equal(bad.status, 202);
  a.close();
  b.close();
  await call(`/sessions/${sid}/close`, { method: "POST", body: {} });
});

test("PROTOCOL.md documents the v2.0 surface", async () => {
  const doc = fs.readFileSync(path.join(HERE, "..", "PROTOCOL.md"), "utf-8");
  for (const needle of [
    "/info",
    "getInfo",
    "/sessions/:id/events",
    "subscribe",
    "accepted",
    "confirmToken",
    "confirm_resolved",
    "user_input",
    "busy",
    "afterSeq",
    "/ait commit",
    "/ait write",
    "/ait abort",
    "/ait resume",
    "/ait acceptance run",
    "deprecated",
  ]) {
    assert.ok(doc.includes(needle), `PROTOCOL.md must document ${needle}`);
  }
  const { INFO_TYPES } = await import("../src/protocol/aap.mjs");
  assert.equal(INFO_TYPES.length, 10);
  for (const t of INFO_TYPES) assert.ok(doc.includes(t), `PROTOCOL.md /info whitelist must list ${t}`);
  for (const gone of ["`/commands/exec` {args, confirm?}"]) {
    assert.ok(!doc.includes(gone), `PROTOCOL.md must not document ${gone} as an endpoint`);
  }
});

test("SIGTERM exits cleanly and the audit never contains the secret", async () => {
  proc.kill("SIGTERM");
  const code = await new Promise((r) => proc.once("exit", r));
  assert.equal(code, 0);
  const files = fs.readdirSync(auditDir);
  assert.equal(files.length, 1);
  const text = fs.readFileSync(path.join(auditDir, files[0]), "utf-8");
  const lines = text.trim().split("\n").map((l) => JSON.parse(l));
  assert.ok(lines.some((l) => l.kind === "denied"));
  assert.ok(lines.some((l) => l.cmd === "POST /aap/v1/info" && l.ok === true));
  assert.ok(lines.some((l) => l.cmd?.startsWith("POST /aap/v1/sessions/") && l.cmd.endsWith("/messages") && l.ok === true));
  assert.ok(!text.includes(SECRET));
});
