/**
 * debug-log.mjs — switch, shrink (clip / cap / redact / never throw), the JSONL
 * file (mode, rotation) and the intake endpoints of a real agent process.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { DebugLog, debugEnabled, debugLogFileFor, shrink } from "../src/core/debug-log.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "ait-agent.mjs");
const SECRET = "s".repeat(32);

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "ait-debug-"));
}

test("switch: on by default, AIT_DEBUG_LOG wins, off under the test runner", () => {
  assert.equal(debugEnabled({}), true);
  assert.equal(debugEnabled({ AIT_DEBUG_LOG: "0" }), false);
  assert.equal(debugEnabled({ AIT_DEBUG_LOG: "1" }), true);
  assert.equal(debugEnabled({ NODE_TEST_CONTEXT: "child-v8" }), false);
  assert.equal(debugEnabled({ NODE_TEST_CONTEXT: "child-v8", AIT_DEBUG_LOG: "1" }), true);
});

test("file: <project>-<hash8>.log under $AIT_DEBUG_LOG_DIR, or ~/.ait-agent/debug", () => {
  const dir = tmp();
  const file = debugLogFileFor("/tmp/proj", dir);
  assert.equal(path.dirname(file), dir);
  assert.match(path.basename(file), /^proj-[0-9a-f]{8}\.log$/);
  // the same project always maps to the same file
  assert.equal(debugLogFileFor("/tmp/proj", dir), file);
  assert.equal(path.dirname(debugLogFileFor("/tmp/proj", "")), path.join(os.homedir(), ".ait-agent", "debug"));
});

test("shrink clips strings, caps arrays, redacts credential-like keys and never throws", () => {
  const out = shrink({
    long: "x".repeat(5000),
    list: Array.from({ length: 80 }, (_, i) => i),
    keep: "v",
    password: "p",
    nested: { apiKey: "k", access_token: "t", context_token: "kept", confirmToken: "kept" },
    err: Object.assign(new Error("boom"), { code: "E_X" }),
    big: 10n,
    skip: undefined,
    fn: () => {},
  });
  assert.equal(out.long, `${"x".repeat(2000)}…(+3000 chars)`);
  assert.equal(out.list.length, 51);
  assert.equal(out.list[50], "…(+30 items)");
  assert.equal(out.keep, "v");
  assert.deepEqual(out.nested, { apiKey: "[redacted]", access_token: "[redacted]", context_token: "kept", confirmToken: "kept" });
  assert.equal(out.password, "[redacted]");
  assert.deepEqual(out.err, { name: "Error", message: "boom", code: "E_X" });
  assert.equal(out.big, "10");
  assert.ok(!("skip" in out) && !("fn" in out));
  const cyc = { a: 1 };
  cyc.self = cyc;
  assert.deepEqual(shrink(cyc), { a: 1, self: "[circular]" });
  assert.doesNotThrow(() => JSON.stringify(shrink({ x: Symbol("s"), y: cyc })));
});

test("shrink honours per-call limits", () => {
  assert.equal(shrink("abcdef", { maxStr: 3 }), "abc…(+3 chars)");
  assert.deepEqual(shrink([1, 2, 3], { maxItems: 1 }), [1, "…(+2 items)"]);
});

test("log writes one JSON line per entry (0600), adds ts/pid, and is a no-op when disabled", () => {
  const dir = tmp();
  const project = fs.mkdtempSync(path.join(dir, "p-"));
  // enabled: true — the test runner keeps the debug log off unless asked for
  const on = new DebugLog(project, { file: path.join(dir, "debug.log"), enabled: true });
  on.log("core", "call", { op: "graph.export", ok: true, data: { big: "y".repeat(3000) } });
  on.log("browser", "menu-click", { fid: "[FSD]-a" });
  // a payload field named like an envelope field must not overwrite it
  on.log("agent", "event.draft", { kind: "chunk", ts: "yesterday", src: "spoof", pid: 0, type: "draft" });
  const lines = fs.readFileSync(on.file, "utf-8").split("\n").filter(Boolean);
  assert.equal(lines.length, 3);
  const first = JSON.parse(lines[0]);
  assert.match(first.ts, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(first.pid, process.pid);
  assert.equal(first.src, "core");
  assert.equal(first.kind, "call");
  assert.equal(first.data.op, "graph.export");
  assert.ok(first.data.data.big.endsWith("…(+1000 chars)"));
  assert.equal(JSON.parse(lines[1]).kind, "menu-click");
  const third = JSON.parse(lines[2]);
  assert.equal(third.kind, "event.draft");
  assert.equal(third.src, "agent");
  assert.equal(third.pid, process.pid);
  assert.equal(third.data.kind, "chunk");
  if (process.platform !== "win32") assert.equal(fs.statSync(on.file).mode & 0o777, 0o600);

  const off = new DebugLog(project, { file: path.join(dir, "off.log"), enabled: false });
  off.log("core", "call", { op: "x" });
  assert.equal(fs.existsSync(off.file), false);
});

test("log rotates at maxBytes and keeps the configured generations", () => {
  const dir = tmp();
  const file = path.join(dir, "debug.log");
  const dbg = new DebugLog(dir, { file, maxBytes: 400, keep: 2, enabled: true });
  for (let i = 0; i < 12; i++) dbg.log("web", "request", { i, pad: "z".repeat(50) });
  assert.ok(fs.existsSync(file) && fs.existsSync(`${file}.1`) && fs.existsSync(`${file}.2`), "file + 2 generations");
  assert.equal(fs.existsSync(`${file}.3`), false, "oldest generation dropped");
  for (const f of [file, `${file}.1`, `${file}.2`]) {
    assert.ok(fs.statSync(f).size <= 400, `${f} within maxBytes`);
    for (const line of fs.readFileSync(f, "utf-8").split("\n").filter(Boolean)) assert.equal(JSON.parse(line).src, "web");
  }
  // rotation only ever drops the OLDEST lines: what survives is a contiguous suffix
  const all = [file, `${file}.1`, `${file}.2`].flatMap((f) => fs.readFileSync(f, "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l).data.i)).sort((a, b) => a - b);
  assert.equal(all.at(-1), 11);
  assert.ok(all.length >= 6 && all.every((v, i) => i === 0 || v === all[i - 1] + 1), `contiguous suffix, got ${all}`);
});

// ── a real agent process: intake endpoints + what ends up in the file ──────

let proc;
let port;
let debugDir;
let auditDir;

/** raw http.request so we control Host / secret precisely */
function call(p, { method = "GET", body } = {}) {
  const data = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: "127.0.0.1", port, path: `/aap/v1${p}`, method, headers: { "x-aap-secret": SECRET, ...(data ? { "content-type": "application/json" } : {}) } },
      (res) => {
        let text = "";
        res.setEncoding("utf-8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(text) }));
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

before(async () => {
  const work = tmp();
  const project = fs.mkdtempSync(path.join(work, "project-"));
  fs.mkdirSync(path.join(project, "project-docs"));
  debugDir = path.join(work, "debug");
  auditDir = path.join(work, "audit");
  proc = spawn(process.execPath, [BIN, project, "--adapter", "fake", "--core", "fake"], {
    // the test runner keeps the log off by default — this test asks for it explicitly
    env: { ...process.env, AIT_AGENT_SECRET: SECRET, AIT_DEBUG_LOG: "1", AIT_DEBUG_LOG_DIR: debugDir, AIT_AGENT_AUDIT_DIR: auditDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr.on("data", () => {});
  const ready = await new Promise((resolve, reject) => {
    let out = "";
    const t = setTimeout(() => reject(new Error("agent did not start within 15s")), 15000);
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
  port = ready.port;
});

after(() => {
  if (proc && proc.exitCode === null) proc.kill("SIGKILL");
});

test("intake: browser and web entries land in the file; the intake calls themselves are neither logged nor audited", async () => {
  assert.equal((await call("/health")).status, 200);
  const browser = await call("/debug/log", { method: "POST", body: { entries: [{ kind: "menu-click", data: { fid: "[FSD]-a", password: "x" } }, { kind: "http", data: { path: "/api/boot" } }, { nope: 1 }, null] } });
  assert.deepEqual(browser.json, { ok: true, accepted: 2 });
  const web = await call("/debug/log/web", { method: "POST", body: { entry: { kind: "request", data: { path: "/api/info" } } } });
  assert.equal(web.json.ok, true);

  const [file] = fs.readdirSync(debugDir);
  const entries = fs.readFileSync(path.join(debugDir, file), "utf-8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(
    entries.map((e) => [e.src, e.kind]),
    [["agent", "http"], ["browser", "menu-click"], ["browser", "http"], ["web", "request"]],
  );
  assert.equal(entries[0].data.path, "/aap/v1/health");
  assert.equal(entries[0].data.response.ok, true);
  // credential-like keys in an intake payload are redacted like everywhere else
  assert.deepEqual(entries[1].data, { fid: "[FSD]-a", password: "[redacted]" });
  const audit = fs.existsSync(auditDir) ? fs.readdirSync(auditDir).flatMap((f) => fs.readFileSync(path.join(auditDir, f), "utf-8").split("\n").filter(Boolean)) : [];
  assert.equal(audit.filter((l) => l.includes("/debug/log")).length, 0);
});
