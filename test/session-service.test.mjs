import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeAdapter } from "../src/adapters/fake.mjs";
import { createFakeGateway } from "../src/core/gateway-fake.mjs";
import { createSpecService } from "../src/core/spec-service.mjs";
import { createSessionService } from "../src/orchestrator/session-service.mjs";
import { CONTEXT_MARK } from "../src/orchestrator/prompts.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ait-sess-proj-"));
const KNOBS = ["FAKE_GATEWAY_TOKEN", "FAKE_GATEWAY_DELIVERY_FAIL"];
const disposers = [];

afterEach(async () => {
  for (const k of KNOBS) delete process.env[k];
  while (disposers.length) await disposers.pop()();
});

function setup({ adapter = createFakeAdapter(), gateway = {}, ...extra } = {}) {
  const gw = createFakeGateway({ projectRoot, ...gateway });
  const spec = createSpecService({ gateway: gw, projectRoot, cacheTtlMs: 0 });
  const svc = createSessionService({ spec, adapter, projectRoot, ...extra });
  disposers.push(() => svc.disposeAll());
  return { spec, svc, adapter, gateway: gw };
}

const meta = () => ({});
const discussion = { type: "discussion", layer: "prd", rootChunkId: "[PRD]-demo", version: "v1.0", action: "modify" };

function logOf(svc, id) {
  return svc.getSession(id).eventLog;
}

async function settle(svc, id, afterSeq = 0, timeoutMs = 5000) {
  const t0 = Date.now();
  for (;;) {
    const s = svc.getSession(id);
    if (s && !s.turnActive && s.eventLog.some((e) => e.type === "done" && e.seq > afterSeq)) return s;
    if (Date.now() - t0 > timeoutMs) throw new Error(`timeout settling ${id}: ${s ? logOf(svc, id).map((e) => e.type).join(",") : "gone"}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** deliver + wait for the turn to finish → ONLY this turn's events */
async function turn(svc, id, text, refs) {
  const r = await svc.deliver(id, { text, refs: refs ?? [] });
  assert.equal(r.status, 202, JSON.stringify(r.body));
  await settle(svc, id, r.body.seq);
  return logOf(svc, id).filter((e) => e.seq > r.body.seq);
}

/** deliver a needsConfirm command and return the one-shot token */
async function confirmToken(svc, id, text) {
  const log = await turn(svc, id, text);
  const cr = log.filter((e) => e.type === "confirm_required").at(-1);
  assert.ok(cr, `expected confirm_required in ${log.map((e) => e.type).join(",")}`);
  return cr.confirmToken;
}

test("open with a discussion task → direct-land → token drift voids the draft → re-discuss lands again", async () => {
  process.env.FAKE_GATEWAY_TOKEN = "tok-1";
  const { svc, adapter } = setup();
  const open = (await svc.open({ task: discussion }, meta())).body;
  assert.equal(open.ok, true, open.error);
  assert.equal(open.agentStarted, true);
  assert.equal(open.kind, "spec");
  assert.match(open.cmd, /ait prd create \[PRD\]-demo --action modify/);

  // v3 第 5 条：草稿直写版本工作区（draft 回显 + draft_written 落盘回执）
  const events = await turn(svc, open.sessionId, "DRAFT please");
  const draft = events.find((e) => e.type === "draft");
  assert.equal(draft.kind, "chunk");
  assert.ok(draft.markdown.includes("target_file: src/demo.py"), "nested yaml kept");
  const written = events.find((e) => e.type === "draft_written");
  assert.ok(written, `expected draft_written in ${events.map((e) => e.type).join(",")}`);
  assert.equal(written.kind, "chunk");
  assert.deepEqual([written.layer, written.version, written.target], ["prd", "v1.0", "[PRD]-demo"]);
  assert.equal(written.data?.file, "prd/[PRD]-demo", "core create receipt forwarded");
  assert.equal(events.at(-1).type, "done");
  assert.equal(svc.getSession(open.sessionId).task.status, "committed");
  assert.equal(svc.getSession(open.sessionId).task.draft, null);
  assert.ok(adapter.prompts[0].text.startsWith(CONTEXT_MARK), "background injected before the first turn");
  assert.ok(!adapter.prompts[0].text.includes("tok-1"), "context token never reaches the model");

  // 草稿已直写：/ait commit 无草稿可采纳
  const cr = await confirmToken(svc, open.sessionId, "/ait commit");
  const c1 = await turn(svc, open.sessionId, `/ait commit --confirm-token ${cr}`);
  assert.equal(c1.filter((e) => e.type === "command_result" && e.command === "commit").at(-1).code, "NO_DRAFT");

  // 背景漂移：下一份草稿直写时 re-prepare 比对失败，草稿作废转 discussing
  process.env.FAKE_GATEWAY_TOKEN = "tok-2";
  const stale = await turn(svc, open.sessionId, "DRAFT again");
  const staleErr = stale.filter((e) => e.type === "error").at(-1);
  assert.equal(staleErr.code, "CONTEXT_TOKEN_STALE");
  assert.ok(!stale.some((e) => e.type === "draft"), "voided draft is not re-shown");
  assert.equal(svc.getSession(open.sessionId).task.draft, null);
  assert.equal(svc.getSession(open.sessionId).task.status, "discussing");

  // token 已刷新对齐：再一轮草稿正常直写（刷新后的背景注入本轮）
  const okEvents = await turn(svc, open.sessionId, "DRAFT once more");
  assert.ok(adapter.prompts[2].text.startsWith(CONTEXT_MARK), "refreshed background re-injected");
  assert.ok(okEvents.some((e) => e.type === "draft_written"), "re-landed after drift");
  assert.equal(svc.getSession(open.sessionId).task.status, "committed");
});

test("a task whose prepare fails never opens an adapter session (no empty history)", async () => {
  process.env.FAKE_GATEWAY_DELIVERY_FAIL = "1";
  const { svc, adapter } = setup();
  const bad = (await svc.open({ task: { type: "codegen", tddRootChunkId: "[TDD]-demo", version: "v1.0" } }, meta())).body;
  assert.equal(bad.code, "DELIVERY_FAILED");
  assert.equal(svc.size, 0, "no session registered");
  assert.equal((await adapter.listSessions({ limit: 100 })).length, 0, "adapter.openSession never called");
});

test("/ait prd create infers the only PRD root, prepares, then discusses", async () => {
  const { svc, adapter } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const events = await turn(svc, sessionId, '/ait prd create "我要做一个新的需求"');
  const types = events.map((e) => e.type);
  assert.deepEqual(types.slice(0, 2), ["command_started", "background"]);
  assert.equal(types.at(-1), "done");
  assert.equal(events.find((e) => e.type === "command_result" && e.command === "prd create")?.ok, true, "prepare closes the command card");
  assert.ok(!events[0].display.includes("--content"), "stage 1 does not claim a content write");
  const bg = events[1];
  assert.deepEqual([bg.task.type, bg.task.target, bg.task.action, bg.task.version], ["discussion", "[PRD]-demo", "modify", "v1.0"]);
  const prompt = adapter.prompts.at(-1).text;
  assert.ok(prompt.startsWith(CONTEXT_MARK) && prompt.endsWith("我要做一个新的需求"));
  assert.equal(svc.getSession(sessionId).meta.kind, "discussion");
});

test("slash commands: read executes, dangerous asks for confirmation, unknown is refused", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;

  const state = await turn(svc, sessionId, "/ait state");
  const r = state.find((e) => e.type === "command_result");
  assert.equal(r.ok, true);
  assert.equal(r.data.version, "v1.0");

  const confirm = await turn(svc, sessionId, "/ait prd confirm");
  const c = confirm.find((e) => e.type === "confirm_required");
  assert.deepEqual(c.args, ["prd", "confirm", "--version", "v1.0"]);
  assert.ok(c.impact.length > 0);

  const old = await turn(svc, sessionId, "/ait prd confirm --version v0.0");
  assert.equal(old.find((e) => e.type === "command_result").code, "VERSION_NOT_WRITABLE");

  // v2.1 起 /ait init 是合法命令；用未注册命令验证白名单拒绝
  const unknown = await turn(svc, sessionId, "/ait acceptance set 'rm -rf /'");
  assert.equal(unknown[0].code, "UNKNOWN_COMMAND");

  const needs = await turn(svc, sessionId, '/ait fsd create "派生"');
  assert.equal(needs[0].type, "needs_input");
  assert.equal(needs[0].field, "chunkId");

  const help = await turn(svc, sessionId, "/ait help");
  assert.ok(help[0].data.commands.length > 5);
});

test("codegen task: 代码直接写入 target_file（project-docs 同级），无需复制", async () => {
  const { svc } = setup();
  const good = (await svc.open({ task: { type: "codegen", tddRootChunkId: "[TDD]-demo", version: "v1.0" } }, meta())).body;
  assert.equal(good.ok, true, good.error);
  assert.match(good.sha256, /^[0-9a-f]{64}$/);
  assert.equal(good.kind, "codegen");
  assert.equal(good.targetFile, "src/[TDD]-demo.py");

  const events = await turn(svc, good.sessionId, "CODE please");
  const written = events.find((e) => e.type === "code_written");
  assert.ok(written, `expected code_written in ${events.map((e) => e.type).join(",")}`);
  assert.equal(written.targetFile, "src/[TDD]-demo.py");
  assert.equal(written.file, path.join(projectRoot, "src/[TDD]-demo.py"));
  assert.equal(fs.readFileSync(written.file, "utf8"), "print('hello')\n");
  assert.match(written.sha256, /^[0-9a-f]{64}$/);
  assert.equal(svc.getSession(good.sessionId).task.status, "committed");

  // /ait commit 退化为幂等重写：不再是 CODEGEN_NOT_WRITABLE
  const token = await confirmToken(svc, good.sessionId, "/ait commit");
  const log = await turn(svc, good.sessionId, `/ait commit --confirm-token ${token}`);
  const res = log.filter((e) => e.type === "command_result" && e.command === "commit").at(-1);
  assert.equal(res.ok, true, res.error);
  assert.equal(res.data.targetFile, "src/[TDD]-demo.py");

  process.env.FAKE_GATEWAY_DELIVERY_FAIL = "1";
  const bad = (await svc.open({ task: { type: "codegen", tddRootChunkId: "[TDD]-demo", version: "v1.0" } }, meta())).body;
  assert.equal(bad.code, "DELIVERY_FAILED");
  assert.equal(svc.size, 1, "failed activation leaves no session behind");
});

test("codegen 落盘拒绝越界 target_file 与 project-docs 内的路径", async () => {
  const spec = createSpecService({ gateway: createFakeGateway({ projectRoot }), projectRoot, cacheTtlMs: 0 });
  const escape = await spec.writeCode({ version: "v1.0", targetFile: "../escape.py", content: "x" });
  assert.equal(escape.code, "TARGET_FILE_INVALID");
  const absolute = await spec.writeCode({ version: "v1.0", targetFile: path.join(os.tmpdir(), "abs.py"), content: "x" });
  assert.equal(absolute.code, "TARGET_FILE_INVALID");
  const docs = await spec.writeCode({ version: "v1.0", targetFile: "project-docs/docs/prd/[PRD]-x.md", content: "x" });
  assert.equal(docs.code, "TARGET_FILE_INVALID");

  const ok = await spec.writeCode({ version: "v1.0", targetFile: "src/plain.py", content: "print(1)" });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(fs.readFileSync(path.join(projectRoot, "src/plain.py"), "utf8"), "print(1)\n");
  assert.equal(ok.file, path.join(projectRoot, "src/plain.py"));
});

test("chat codegen prepare advances tdd-confirm → codegen and reports the phase", async () => {
  // chat 侧 codegen 走的是 intent 分支（不是 generic registry 分支）：
  // 漏推进相位会让前端 STEP 9/10 永久 locked（TEST-REPORT P6）
  const { svc } = setup({ gateway: { phase: "tdd-confirm" } });
  const { sessionId } = (await svc.open({}, meta())).body;
  const events = await turn(svc, sessionId, "/ait codegen prepare [TDD]-demo-api --version v1.0");
  const cr = events.filter((e) => e.type === "command_result" && e.command === "codegen prepare").at(-1);
  assert.equal(cr.ok, true, cr.error);
  assert.equal(cr.phase, "codegen");
});

test("version confirm refuses when the project root sits inside a foreign git repo", async () => {
  // 项目根嵌在别的仓里时，confirm 会把改动提交到外层仓（TEST-REPORT P10）：
  // 给出可读错误，而不是让 core 去提交外层仓再被它的 hook 拒绝
  const nested = fs.mkdtempSync(path.join(os.tmpdir(), "ait-outer-"));
  const root = path.join(nested, "proj");
  fs.mkdirSync(root);
  execFileSync("git", ["init", "-q"], { cwd: nested });
  const spec = createSpecService({ gateway: createFakeGateway({ projectRoot: root }), projectRoot: root, cacheTtlMs: 0 });
  const svc = createSessionService({ spec, adapter: createFakeAdapter(), projectRoot: root });
  disposers.push(() => svc.disposeAll());
  const { sessionId } = (await svc.open({}, meta())).body;
  const token = await confirmToken(svc, sessionId, "/ait version confirm v1.0");
  const log = await turn(svc, sessionId, `/ait version confirm v1.0 --confirm-token ${token}`);
  const cr = log.filter((e) => e.type === "command_result" && e.command === "version confirm").at(-1);
  assert.equal(cr.ok, false);
  assert.equal(cr.code, "PROJECT_INSIDE_FOREIGN_REPO");
});

test("one turn per session; abort stops the stream", async () => {
  const { svc } = setup({ adapter: createFakeAdapter({ delayMs: 150 }) });
  const { sessionId } = (await svc.open({}, meta())).body;
  const first = await svc.deliver(sessionId, { text: "one" });
  assert.equal(first.status, 202);
  await new Promise((r) => setTimeout(r, 20));
  const second = await svc.deliver(sessionId, { text: "two" });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "TURN_IN_PROGRESS");
  assert.equal(svc.abortTurn(sessionId), true);
  // abortTurn produces no done event — wait for the turn to wind down instead
  const t0 = Date.now();
  while (svc.getSession(sessionId).turnActive && Date.now() - t0 < 5000) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const log = logOf(svc, sessionId);
  assert.ok(!log.some((e) => e.type === "done" && !e.aborted), "aborted turn does not complete");
  const third = await turn(svc, sessionId, "three");
  assert.equal(third.at(-1).type, "done");
});

test("sessions are capped (LRU) and released after the idle TTL — history survives", async () => {
  const { svc } = setup({ maxSessions: 2, ttlMs: 50 });
  const a = (await svc.open({}, meta())).body.sessionId;
  await turn(svc, a, "hello a");
  const b = (await svc.open({}, meta())).body.sessionId;
  svc.getSession(b).lastActiveAt = Date.now() + 10;
  await svc.open({}, meta());
  assert.equal(svc.size, 2);
  assert.equal(svc.getSession(a), null, "least recently used released");
  svc.sweep(Date.now() + 1000);
  assert.equal(svc.size, 0);

  const list = (await svc.list({}, meta())).body.sessions;
  assert.ok(list.some((s) => s.id === a && s.live === false), "released session still listed from history");
  const msgs = (await svc.messages(a, meta())).body.messages;
  assert.deepEqual(msgs.map((m) => m.role), ["user", "assistant"]);
});

test("history collapses injected context; resume re-fetches the discussion background", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({ task: discussion }, meta())).body;
  await turn(svc, sessionId, "讨论一下");
  await svc.close(sessionId, meta());
  const msgs = (await svc.messages(sessionId, meta())).body.messages;
  assert.equal(msgs[0].text, "讨论一下");
  assert.match(msgs[0].injected, /PRD 讨论/);

  const resumed = (await svc.resume(sessionId, meta())).body;
  assert.equal(resumed.ok, true);
  assert.equal(resumed.reactivated, true);
  assert.equal(resumed.background.task.target, "[PRD]-demo");
  assert.equal(svc.getSession(sessionId).task.type, "discussion");
  assert.equal((await svc.resume("nope", meta())).status, 404);
});

test("without an adapter: commands still work, LLM turns are degraded", async () => {
  const { svc } = setup({ adapter: null });
  const open = (await svc.open({}, meta())).body;
  assert.equal(open.agentStarted, false);
  const text = await turn(svc, open.sessionId, "hi");
  assert.equal(text[0].code, "ADAPTER_UNAVAILABLE");
  const state = await turn(svc, open.sessionId, "/ait state");
  assert.equal(state.find((e) => e.type === "command_result").ok, true);
  assert.equal((await svc.messages(open.sessionId, meta())).status, 503);
});

// ── v2.0: delivery + subscription + session commands ───────────────────────

test("v2.0 delivery: receipt, multi-end broadcast, monotonic seq, afterSeq", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const a = [];
  const b = [];
  assert.equal((await svc.subscribe(sessionId, { write: (l) => a.push(l) })).body.ok, true);
  assert.equal((await svc.subscribe(sessionId, { write: (l) => b.push(l) })).body.ok, true);
  assert.equal((await svc.subscribe("nope", { write: () => {} })).status, 404);
  // unsubscribe only drops that end
  assert.equal((await svc.unsubscribe("nope", { write: () => {} })).status, 404);

  const r = await svc.deliver(sessionId, { text: "DRAFT please", refs: ["[PRD]-demo"] });
  assert.equal(r.status, 202);
  assert.equal(r.body.accepted, true);
  assert.ok(Number.isInteger(r.body.seq));
  assert.equal(r.body.seq, logOf(svc, sessionId).find((e) => e.type === "user_input").seq, "receipt carries the user_input seq");
  await settle(svc, sessionId);

  const log = logOf(svc, sessionId);
  assert.deepEqual(a, b, "both ends receive identical lines");
  // live lines are a superset of the memoized log: adjacent text_delta of one
  // turn merge into a single eventLog entry (turnId + offset), the wire keeps
  // them separate for real-time streaming
  const liveEvents = a.map((l) => JSON.parse(l.slice(6, -2)));
  assert.ok(liveEvents.length >= log.length);
  const logSeqs = log.map((e) => e.seq);
  for (let i = 1; i < logSeqs.length; i++) assert.ok(logSeqs[i] > logSeqs[i - 1], "eventLog seq strictly increases");
  assert.equal(log[0].type, "user_input");
  assert.deepEqual(log[0].refs, ["[PRD]-demo"]);
  assert.equal(log.at(-1).type, "done");
  const merged = log.filter((e) => e.type === "text_delta");
  assert.ok(merged.length >= 1);
  const liveDelta = liveEvents.filter((e) => e.type === "text_delta");
  assert.ok(liveDelta.length >= merged.length, "wire delta count ≥ merged log entries");
  // the merged entry carries the turn's full text from its offset
  const fullText = liveDelta.map((e) => e.text).join("");
  for (const m of merged) assert.equal(fullText.slice(m.offset, m.offset + m.text.length), m.text);
  assert.equal(merged[0].offset, 0);
  assert.equal(merged[0].turnId, log[0].turnId, "user_input and its text share the turn");

  const backlog = (await svc.messages(sessionId, meta(), String(log[0].seq))).body;
  assert.ok(backlog.events.every((e) => e.seq > log[0].seq), "afterSeq returns only newer events");
  assert.ok(backlog.events.some((e) => e.type === "text_delta"));
  assert.ok(backlog.events.some((e) => e.type === "done"));
  assert.equal(backlog.nextSeq, log.at(-1).seq);

  assert.equal((await svc.messages(sessionId, meta())).body.messages.length, 2, "history still works without a cursor");
});

test("v2.0 busy conflict: 409 receipt + busy broadcast; the first turn completes", async () => {
  const { svc } = setup({ adapter: createFakeAdapter({ delayMs: 150 }) });
  const { sessionId } = (await svc.open({}, meta())).body;
  const a = [];
  svc.subscribe(sessionId, { write: (l) => a.push(l) });

  const first = await svc.deliver(sessionId, { text: "one" });
  assert.equal(first.status, 202);
  const second = await svc.deliver(sessionId, { text: "too soon" });
  assert.equal(second.status, 409);
  assert.equal(second.body.code, "TURN_IN_PROGRESS");

  await settle(svc, sessionId);
  const log = logOf(svc, sessionId);
  const busy = log.find((e) => e.type === "busy");
  assert.equal(busy.code, "TURN_IN_PROGRESS");
  assert.ok(a.some((l) => l.includes('"busy"')), "the busy event reached the subscriber");
  assert.ok(log.some((e) => e.type === "done"), "the first turn still completed");
  assert.ok(!log.some((e) => e.type === "user_input" && e.text === "too soon"), "the rejected message never entered history");
});

test("v2.0 confirmToken: one-shot, bound to the command's args, TTL", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const a = [];
  const b = [];
  svc.subscribe(sessionId, { write: (l) => a.push(l) });
  svc.subscribe(sessionId, { write: (l) => b.push(l) });

  // first pass without a token → confirm_required
  const first = await svc.deliver(sessionId, { text: "/ait version confirm" });
  assert.equal(first.status, 202);
  await settle(svc, sessionId, first.body.seq);
  let log = logOf(svc, sessionId);
  const cr = log.find((e) => e.type === "confirm_required");
  assert.equal(cr.command, "version confirm");
  assert.ok(cr.confirmToken, "one-shot token attached");
  assert.ok(!log.some((e) => e.type === "command_result" && e.command === "version confirm"));

  // a wrong token burns the card for every end
  const wrong = await svc.deliver(sessionId, { text: `/ait version confirm --confirm-token ${"x".repeat(32)}` });
  assert.equal(wrong.status, 202);
  await settle(svc, sessionId, wrong.body.seq);
  log = logOf(svc, sessionId);
  assert.equal(log.filter((e) => e.type === "error" && e.code === "BAD_ARGS").length, 1);

  // the burnt card cannot be reused by the right token either
  const replay = await svc.deliver(sessionId, { text: `/ait version confirm --confirm-token ${cr.confirmToken}` });
  assert.equal(replay.status, 202);
  await settle(svc, sessionId, replay.body.seq);
  log = logOf(svc, sessionId);
  assert.equal(log.filter((e) => e.type === "error" && e.code === "BAD_ARGS").length, 2);

  // re-issue → fresh token → confirm_resolved + execution
  const again = await svc.deliver(sessionId, { text: "/ait version confirm" });
  assert.equal(again.status, 202);
  await settle(svc, sessionId, again.body.seq);
  log = logOf(svc, sessionId);
  const cr2 = log.filter((e) => e.type === "confirm_required").at(-1);
  assert.notEqual(cr2.confirmToken, cr.confirmToken);
  const okr = await svc.deliver(sessionId, { text: `/ait version confirm --confirm-token ${cr2.confirmToken}` });
  assert.equal(okr.status, 202);
  await settle(svc, sessionId, okr.body.seq);
  log = logOf(svc, sessionId);
  assert.ok(log.some((e) => e.type === "confirm_resolved" && e.token === cr2.confirmToken));
  assert.ok(b.some((l) => l.includes("confirm_resolved")), "the other end saw the resolution");
  const res = log.find((e) => e.type === "command_result" && e.command === "version confirm");
  assert.equal(res.ok, true, res.error);
});

test("v2.0 confirmToken binds the exact args — it cannot be replayed on another shape", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;

  // card issued for a write with content A …
  const token = await confirmToken(svc, sessionId, '/ait write prd [PRD]-demo --version v1.0 --action modify --content "手填内容"');
  // … replayed on the same command with DIFFERENT content → BAD_ARGS
  const hijack = await turn(svc, sessionId, `/ait write prd [PRD]-demo --version v1.0 --action modify --content "篡改内容" --confirm-token ${token}`);
  const hijackRes = hijack.filter((e) => e.type === "command_result" && e.command === "write").at(-1);
  assert.ok(!hijackRes || hijackRes.ok !== true, "the token must not write different content");

  // … replayed on another command entirely → BAD_ARGS
  const token2 = await confirmToken(svc, sessionId, "/ait prd confirm --version v1.0");
  const cross = await turn(svc, sessionId, `/ait version confirm v1.0 --confirm-token ${token2}`);
  assert.ok(cross.some((e) => e.type === "error" && e.code === "BAD_ARGS"), "a prd-confirm card cannot confirm a version");
});

test("v2.0 /ait abort: jumps the queue, never enters history, stops the turn", async () => {
  const { svc, adapter } = setup({ adapter: createFakeAdapter({ delayMs: 150 }) });
  const { sessionId } = (await svc.open({}, meta())).body;
  const a = [];
  svc.subscribe(sessionId, { write: (l) => a.push(l) });

  const first = await svc.deliver(sessionId, { text: "one" });
  assert.equal(first.status, 202);
  await new Promise((r) => setTimeout(r, 30)); // mid-turn
  const ctl = await svc.deliver(sessionId, { text: "/ait abort" });
  assert.equal(ctl.status, 202);
  assert.equal(ctl.body.control, "abort");

  await settle(svc, sessionId);
  const log = logOf(svc, sessionId);
  assert.ok(!log.some((e) => e.type === "user_input" && e.text === "/ait abort"), "control never enters history");
  assert.equal(log.find((e) => e.type === "done").aborted, true);
  assert.ok(!adapter.prompts.some((p) => p.text.includes("/ait abort")), "control is never sent to the model");

  const next = await svc.deliver(sessionId, { text: "three" });
  assert.equal(next.status, 202);
  await settle(svc, sessionId, next.body.seq);
  assert.ok(logOf(svc, sessionId).some((e) => e.type === "done" && !e.aborted));
});

test("v2.0 dispatch: commit / write / acceptance run / resume", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({ task: discussion }, meta())).body;

  // v3：草稿直写（不再有待采纳草稿）；/ait commit 保留为显式重试/幂等路径
  const t1 = await svc.deliver(sessionId, { text: "DRAFT please" });
  assert.equal(t1.status, 202);
  await settle(svc, sessionId);
  assert.equal(svc.getSession(sessionId).task.status, "committed", "draft direct-landed");
  assert.equal(svc.getSession(sessionId).task.draft, null);

  // commit without a pending draft → NO_DRAFT
  const cr2 = await confirmToken(svc, sessionId, "/ait commit");
  const c4 = await turn(svc, sessionId, `/ait commit --confirm-token ${cr2}`);
  assert.equal(c4.filter((e) => e.type === "command_result" && e.command === "commit").at(-1).code, "NO_DRAFT");

  // manual chunk content via /ait write
  const wcr = await confirmToken(svc, sessionId, '/ait write prd [PRD]-demo --version v1.0 --action modify --content "手填内容"');
  const w2 = await turn(svc, sessionId, `/ait write prd [PRD]-demo --version v1.0 --action modify --content "手填内容" --confirm-token ${wcr}`);
  const written = w2.find((e) => e.type === "command_result" && e.command === "write");
  assert.equal(written.ok, true, written.error);

  // acceptance run
  const ac = await turn(svc, sessionId, "/ait acceptance run");
  const acc = ac.find((e) => e.type === "command_result" && e.command === "acceptance run");
  assert.equal(acc.ok, true, acc.error);

  // resume a history session through open({resumeOf})
  await svc.close(sessionId, meta());
  const reopened = (await svc.open({ resumeOf: sessionId }, meta())).body;
  assert.equal(reopened.ok, true);
  assert.equal(reopened.reactivated, true);
  assert.equal(reopened.background.task.target, "[PRD]-demo");
  assert.equal(svc.getSession(sessionId).task.type, "discussion");

  // /ait resume on the live session re-fetches the background
  const rv = await turn(svc, sessionId, "/ait resume");
  const rres = rv.find((e) => e.type === "command_result" && e.command === "resume");
  assert.equal(rres.ok, true, rres.error);
});

// ── v2.1: subscription replay, release semantics ────────────────────────────

/** a subscriber end that records lines and end-of-stream */
function capture() {
  const lines = [];
  const state = { lines, ended: false, write: (l) => lines.push(l), end: () => (state.ended = true) };
  return state;
}

const parseLines = (lines) => lines.map((l) => JSON.parse(l.slice(6, -2)));

test("v2.1 subscribe: ready{lastSeq} first, afterSeq replay atomically merged", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const live = capture();
  svc.subscribe(sessionId, live);
  await turn(svc, sessionId, "DRAFT please");

  // reconnect with a cursor at the user_input: the client must see exactly
  // the merged turn text — no loss, no duplication
  const log = logOf(svc, sessionId);
  const cursor = log.find((e) => e.type === "user_input").seq;
  const replay = capture();
  const sub = await svc.subscribe(sessionId, replay, String(cursor));
  assert.ok(sub.body.ok);
  const events = parseLines(replay.lines);
  assert.equal(events[0].type, "ready", "ready comes first");
  assert.equal(events[0].lastSeq, log.at(-1).seq);
  assert.ok(events.every((e) => e.type === "ready" || e.seq > cursor), "replay only carries events after the cursor");
  const replayedDelta = events.find((e) => e.type === "text_delta");
  const liveDelta = parseLines(live.lines).filter((e) => e.type === "text_delta");
  const fullText = liveDelta.map((e) => e.text).join("");
  assert.ok(replayedDelta.text.length > 0);
  assert.equal(replayedDelta.offset + replayedDelta.text.length, fullText.length, "the merged entry completes the turn text");
  assert.ok(events.some((e) => e.type === "done"), "the turn's done event is replayed");

  // no cursor → ready only, no replay
  const fresh = capture();
  await svc.subscribe(sessionId, fresh);
  const freshEvents = parseLines(fresh.lines);
  assert.equal(freshEvents.length, 1);
  assert.equal(freshEvents[0].type, "ready");
});

test("v2.1 release: every subscriber end gets closed and the stream ends", async () => {
  const { svc } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const a = capture();
  const b = capture();
  svc.subscribe(sessionId, a);
  svc.subscribe(sessionId, b);
  await svc.close(sessionId, meta());

  for (const end of [a, b]) {
    assert.ok(end.ended, "the stream is ended");
    const last = parseLines(end.lines).at(-1);
    assert.equal(last.type, "closed");
    assert.equal(last.reason, "released");
  }
  assert.equal((await svc.subscribe(sessionId, capture())).status, 404);
});

test("v2.1 sweep defers sessions with live subscribers", async () => {
  const { svc } = setup({ ttlMs: 30 });
  const { sessionId } = (await svc.open({}, meta())).body;
  const end = capture();
  svc.subscribe(sessionId, end);
  svc.sweep(Date.now() + 1000);
  assert.equal(svc.size, 1, "a session with a live subscriber is not reaped");
  // once the end goes away the TTL applies again
  await svc.unsubscribe(sessionId, end);
  svc.sweep(Date.now() + 1000);
  assert.equal(svc.size, 0);
});

// ── 草稿抽取兜底（"没有出现草稿卡"的回归用例） ─────────────────────────────

test("a discussion turn without a fence emits draft_missing instead of failing silently", async () => {
  const adapter = createFakeAdapter({ reply: () => "我需要先确认：这个设计要覆盖哪些模块？" });
  const { svc } = setup({ adapter });
  const open = (await svc.open({ task: discussion }, meta())).body;
  assert.equal(open.ok, true, open.error);
  const events = await turn(svc, open.sessionId, "先别急着给草稿");
  assert.equal(events.find((e) => e.type === "draft"), undefined);
  const miss = events.find((e) => e.type === "draft_missing");
  assert.ok(miss, `expected draft_missing in ${events.map((e) => e.type).join(",")}`);
  assert.equal(miss.kind, "chunk");
  assert.match(miss.text, /ait-chunk/);
  assert.equal(svc.getSession(open.sessionId).task.draft, null);
  assert.equal(events.at(-1).type, "done");
});

test("the draft is recovered from the streamed text when done.text is only the last message", async () => {
  const base = createFakeAdapter();
  const adapter = {
    ...base,
    // 一轮两条 assistant 消息：草稿在前一条，done.text 只带后一条的结语
    async *prompt() {
      yield { type: "text_delta", text: "````ait-chunk\n<!-- @id:[PRD]-demo -->\n# demo\n````\n" };
      yield { type: "text_delta", text: "以上就是草稿，请确认。" };
      yield { type: "done", text: "以上就是草稿，请确认。" };
    },
  };
  const { svc } = setup({ adapter });
  const open = (await svc.open({ task: discussion }, meta())).body;
  assert.equal(open.ok, true, open.error);
  const events = await turn(svc, open.sessionId, "DRAFT");
  const draft = events.find((e) => e.type === "draft");
  assert.ok(draft, `expected draft in ${events.map((e) => e.type).join(",")}`);
  assert.ok(draft.markdown.includes("@id:[PRD]-demo"));
  assert.equal(events.find((e) => e.type === "draft_missing"), undefined);
});

test("a fence closed on a line with trailing prose still yields the draft", async () => {
  const adapter = createFakeAdapter({ reply: () => "````ait-chunk\n<!-- @id:[PRD]-demo -->\n# demo\n```` 以上是草稿" });
  const { svc } = setup({ adapter });
  const open = (await svc.open({ task: discussion }, meta())).body;
  const events = await turn(svc, open.sessionId, "DRAFT");
  assert.ok(events.find((e) => e.type === "draft"), `expected draft in ${events.map((e) => e.type).join(",")}`);
});

// ── spec-evolution/1：新门禁项目的讨论链路 ──────────────────────────────────

/** 模型按新协议回草稿：ait-chunk 正文 + 紧随的 ait-decisions 结构说明 */
const evoReply = (markdown, decisions) => (text) =>
  text.includes(CONTEXT_MARK)
    ? `说明\n\`\`\`\`ait-chunk\n${markdown}\n\`\`\`\`\n\`\`\`\`ait-decisions\n${JSON.stringify({ decisions, graph: {} })}\n\`\`\`\`\n`
    : "收到";
const LOGIN_CHUNK = "<!-- @id:[PRD]-demo:login -->\n### 登录\n\n**用户故事:** 作为用户，我希望登录，以便使用系统。\n\n#### 验收标准\n\n- WHEN 用户提交账号密码 THEN 系统 SHALL 校验并建立会话";
const LOGIN_NOTE = { id: "[PRD]-demo:login", reason: "新增登录", after_chunk: "[PRD]-demo", containing_chunk: "[PRD]-demo", role: "responsibility" };
const analyzes = (gw) => gw._evo.calls.filter((c) => c.input.evolution?.kind === "analyze");
const applies = (gw) => gw._evo.calls.filter((c) => c.input.evolution?.kind === "apply");
const typesOf = (events) => events.map((e) => `${e.type}${e.code ? `:${e.code}` : ""}`).join(",");

test("spec-evolution/1：PRD 讨论等用户的第一条消息作为原始诉求，草稿按 decisions 落盘", async () => {
  const { svc, adapter, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply: evoReply(LOGIN_CHUNK, [LOGIN_NOTE]) }) });
  const open = (await svc.open({ task: discussion }, meta())).body;
  assert.equal(open.ok, true, open.error);
  assert.equal(open.awaitingRequest, true, "原始诉求尚未记录：不取背景");
  assert.deepEqual(gateway._evo.calls, [], "没有诉求就没有 analyze");
  assert.equal(adapter.prompts.length, 0);

  const events = await turn(svc, open.sessionId, "支持账号登录");
  assert.ok(events.some((e) => e.type === "draft_written"), typesOf(events));
  // 激活 analyze 一次、落盘前重新 analyze 比对令牌一次、写入成功后刷新一次：都带用户原话，顶层没有 action
  const analyzeInput = { id: "[PRD]-demo", evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "支持账号登录" } };
  assert.deepEqual(analyzes(gateway).map((c) => c.input), [analyzeInput, analyzeInput, analyzeInput]);
  const [apply] = applies(gateway);
  assert.equal(apply.op, "prd.create");
  assert.deepEqual(Object.keys(apply.input).sort(), ["contextToken", "evolution", "id"], "不带顶层 content / action");
  assert.deepEqual(apply.input.evolution.decisions, [{
    id: "[PRD]-demo:login", action: "add", reason: "新增登录", content: `${LOGIN_CHUNK}\n`,
    placement: { file: "prd/[PRD]-demo.md", after_chunk: "[PRD]-demo" },
  }]);
  assert.deepEqual(apply.input.evolution.graph.nodes.set, [
    { id: "[PRD]-demo:login", file: "prd/[PRD]-demo.md", layer: "prd", containing_chunk: "[PRD]-demo", role: "responsibility" },
  ]);
  assert.equal(apply.input.evolution.userRequest, "支持账号登录");
  assert.deepEqual(gateway._state.written.at(-1), { layer: "prd", id: "[PRD]-demo:login", action: "add" });
  // 注入块：协议、原始诉求、可修改的既有 chunk、两段围栏的产出格式；令牌不进提示
  const prompt = adapter.prompts[0].text;
  for (const needle of ["提交协议: spec-evolution/1", "支持账号登录", '["[PRD]-demo"]', "ait-decisions", "ait-chunk"]) {
    assert.ok(prompt.includes(needle), needle);
  }
  assert.ok(!prompt.includes(apply.input.contextToken));
  assert.equal(svc.getSession(open.sessionId).meta.userRequest, "支持账号登录", "诉求随会话 meta 持久化，resume 时原样带回");
  assert.equal(gateway._evo.originalRequest, "支持账号登录");
});

test("spec-evolution/1：FSD 讨论立即 analyze（不传 userRequest），新建文件根自动补 derives", async () => {
  const markdown = "<!-- @id:[FSD]-shop -->\n## 功能域\n\n### 对外接口\n\n<!-- @id:[FSD]-shop:login -->\n## 登录\n\n### 对外接口\n\nexport interface Login {}\n";
  const { svc, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply: evoReply(markdown, []) }) });
  const open = (await svc.open({ task: { type: "discussion", layer: "fsd", rootChunkId: "[FSD]-shop", version: "v1.0", action: "add", parent: "[PRD]-demo" } }, meta())).body;
  assert.equal(open.ok, true, open.error);
  assert.deepEqual(analyzes(gateway).map((c) => c.input), [{ id: "[FSD]-shop", parent: "[PRD]-demo", evolution: { protocol: "spec-evolution/1", kind: "analyze" } }]);
  const events = await turn(svc, open.sessionId, "设计登录");
  assert.ok(events.some((e) => e.type === "draft_written"), typesOf(events));
  const { input } = applies(gateway)[0];
  assert.equal("userRequest" in input.evolution, false, "FSD 继承 PRD 的诉求");
  assert.deepEqual(input.evolution.decisions.map((d) => [d.id, d.action, d.placement.after_chunk]), [["[FSD]-shop", "add", null], ["[FSD]-shop:login", "add", "[FSD]-shop"]]);
  assert.deepEqual(input.evolution.graph.add, [{ src: "[PRD]-demo", dst: "[FSD]-shop", rel: "derives" }]);
  assert.deepEqual(input.evolution.graph.nodes.set.map((n) => [n.id, n.containing_chunk, n.role]), [["[FSD]-shop", null, "root"], ["[FSD]-shop:login", "[FSD]-shop", "responsibility"]]);
});

test("spec-evolution/1：/ait prd create 不带意图时不替用户编诉求，等下一条消息", async () => {
  const { svc, adapter, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply: evoReply(LOGIN_CHUNK, []) }) });
  const { sessionId } = (await svc.open({}, meta())).body;
  const events = await turn(svc, sessionId, "/ait prd create [PRD]-demo");
  const result = events.find((e) => e.type === "command_result");
  assert.deepEqual([result?.ok, result?.data.awaitingRequest], [true, true]);
  assert.ok(!events.some((e) => e.type === "background"), "尚无讨论背景");
  assert.equal(adapter.prompts.length, 0, "这一轮不调模型");
  assert.deepEqual(gateway._evo.calls, []);
  const landed = await turn(svc, sessionId, "支持账号登录");
  assert.ok(landed[0].type === "background" && landed.some((e) => e.type === "draft_written"), typesOf(landed));
  assert.equal(gateway._evo.originalRequest, "支持账号登录");
});

test("spec-evolution/1：ait-decisions 非法时整份拒收，草稿保留、不落盘", async () => {
  const reply = (text) => (text.includes(CONTEXT_MARK) ? `\`\`\`\`ait-chunk\n${LOGIN_CHUNK}\n\`\`\`\`\n\`\`\`\`ait-decisions\n{"decisions":[\n\`\`\`\`\n` : "收到");
  const { svc, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply }) });
  const open = (await svc.open({ task: discussion }, meta())).body;
  const events = await turn(svc, open.sessionId, "支持账号登录");
  assert.equal(events.find((e) => e.type === "error")?.code, "DECISIONS_INVALID", typesOf(events));
  assert.deepEqual(applies(gateway), []);
  assert.ok(svc.getSession(open.sessionId).task.draft, "草稿留给重试轮");
});

test("spec-evolution/1：/ait write 先 analyze 再按 decisions 提交；PRD 原始诉求未记录时拒绝", async () => {
  const { svc, gateway } = setup({ gateway: { evolution: true } });
  const { sessionId } = (await svc.open({}, meta())).body;
  const write = async (content) => {
    const line = `/ait write prd [PRD]-demo --version v1.0 --action modify --content "${content}"`;
    const token = await confirmToken(svc, sessionId, line);
    const events = await turn(svc, sessionId, `${line} --confirm-token ${token}`);
    return events.find((e) => e.type === "command_result" && e.command === "write");
  };

  const refused = await write("<!-- @id:[PRD]-demo -->\n手填概述");
  assert.equal(refused.code, "PRD_REQUEST_REQUIRED", refused.error);
  assert.deepEqual(gateway._evo.calls, []);

  gateway._evo.originalRequest = "支持账号登录"; // 本版本已记录原始诉求（如同此前的 PRD 讨论已落盘）
  const written = await write("<!-- @id:[PRD]-demo -->\n手填概述");
  assert.equal(written.ok, true, written.error);
  assert.deepEqual(analyzes(gateway).map((c) => c.input.evolution.userRequest), ["支持账号登录"]);
  const { input } = applies(gateway)[0];
  assert.deepEqual(input.evolution.decisions, [{
    id: "[PRD]-demo", action: "modify", reason: "讨论草稿落盘（未提供 reason）", content: "<!-- @id:[PRD]-demo -->\n手填概述\n",
  }]);
  assert.equal(input.evolution.userRequest, "支持账号登录");
});

test("spec-evolution/1：/ait fsd confirm 先取评审上下文，再附确定性 mock 评审提交", async () => {
  const fsdMarkdown = "<!-- @id:[FSD]-shop -->\n## 功能域\n\n### 对外接口\n<!-- @id:[FSD]-shop:login -->\n## 登录\n\n### 对外接口\n<!-- @id:[FSD]-shop:audit -->\n## 审计\n\n### 对外接口\n";
  const { svc, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply: evoReply(fsdMarkdown, []) }) });
  const fsd = (await svc.open({ task: { type: "discussion", layer: "fsd", rootChunkId: "[FSD]-shop", version: "v1.0", action: "add", parent: "[PRD]-demo" } }, meta())).body;
  assert.ok((await turn(svc, fsd.sessionId, "设计")).some((e) => e.type === "draft_written"), "FSD 草稿先落盘");
  const { sessionId } = (await svc.open({}, meta())).body;
  const line = "/ait fsd confirm --version v1.0";
  const token = await confirmToken(svc, sessionId, line);
  const events = await turn(svc, sessionId, `${line} --confirm-token ${token}`);
  const result = events.find((e) => e.type === "command_result" && e.command === "fsd confirm");
  assert.equal(result.ok, true, result.error);
  const calls = gateway._evo.calls.filter((c) => c.op === "fsd.confirm").map((c) => c.input);
  assert.deepEqual(calls.map((c) => (c.reviewContext === true ? "context" : "review")), ["context", "review"], "先只读取上下文，再带评审提交");
  const review = calls[1].review;
  assert.deepEqual([review.protocol, review.reviewer.kind, review.reviewer.identity], ["interface-review/1", "model", "ait-mock-reviewer"]);
  assert.equal(review.items.length, 2, "每个 FSD 功能块一个 target");
  for (const item of review.items) {
    assert.equal(item.checks.length, 12, "D19.01–D19.12 各一次");
    assert.deepEqual(item.scenarios.map((s) => s.kind), ["success", "invalid_input"]);
    assert.deepEqual(Object.keys(item.checks[0].anchors[0]).sort(), ["endLine", "sourceId", "startLine"]);
  }
  assert.equal(result.data.phase, "fsd-confirm");
  assert.equal(result.data.interface_review.state, "valid");
});

test("spec-evolution/1：/ait acceptance set 按 required_runs 登记计划，命令只来自项目配置", async () => {
  const { svc, gateway } = setup({ gateway: { evolution: true } });
  const { sessionId } = (await svc.open({}, meta())).body;
  gateway._evo.coverage.set("[FSD]-demo:TEST", { test_chunk: "[FSD]-demo:TEST", runs: [{ id: "login-flow", scenario_chunk: "[FSD]-demo:login" }] });
  gateway._evo.coverage.set("[TDD]-demo:TEST", { test_chunk: "[TDD]-demo:TEST", runs: [{ id: "login-unit", scenario_chunk: null }] });
  const events = await turn(svc, sessionId, "/ait acceptance set");
  const result = events.find((e) => e.type === "command_result" && e.command === "acceptance set");
  assert.equal(result.ok, true, result.error);
  const [{ input }] = gateway._evo.calls.filter((c) => c.op === "acceptance.set");
  assert.equal(input.command, 'node -e "process.exit(0)"', "项目未配置命令 → mock 默认命令");
  assert.deepEqual(input.plan.runs.map((r) => [r.id, r.testChunkId, r.command]), [
    ["login-flow", "[FSD]-demo:TEST", input.command],
    ["login-unit", "[TDD]-demo:TEST", input.command],
  ]);
  assert.equal(input.plan.version, "current");
  const run = (await turn(svc, sessionId, "/ait acceptance run")).find((e) => e.type === "command_result" && e.command === "acceptance run");
  assert.equal(run.ok, true, run.error);
  // 命令面不接受自定义命令：验收命令会被 core 真实执行，属于项目配置
  const refused = await turn(svc, sessionId, "/ait acceptance set 'rm -rf /'");
  assert.equal(refused[0].code, "UNKNOWN_COMMAND");
});

test("spec-evolution/1：codegen 属主可为模块 / 单测 TEST（ownerChunkId），TDD 根沿用 tddRootId", async () => {
  const { svc, gateway } = setup({ gateway: { evolution: true } });
  const { sessionId } = (await svc.open({}, meta())).body;
  for (const [owner, kind] of [["[FSD]-demo:TEST", "fsd-test"], ["[TDD]-demo:TEST", "tdd-test"]]) {
    const events = await turn(svc, sessionId, `/ait codegen prepare ${owner} --version v1.0`);
    const written = events.find((e) => e.type === "code_written");
    assert.ok(written, `expected code_written for ${owner}: ${typesOf(events)}`);
    assert.equal(written.targetFile, owner.startsWith("[TDD]") ? "tests/test_demo_unit.py" : "tests/test_demo.py");
    const call = gateway._evo.calls.filter((c) => c.op === "delivery.prepare").at(-1);
    assert.deepEqual([call.input.ownerChunkId, call.input.tddRootId], [owner, undefined]);
  }
  const rootEvents = await turn(svc, sessionId, "/ait codegen prepare [TDD]-demo --version v1.0");
  assert.ok(rootEvents.some((e) => e.type === "code_written"), typesOf(rootEvents));
  const rootCall = gateway._evo.calls.filter((c) => c.op === "delivery.prepare").at(-1);
  assert.deepEqual([rootCall.input.tddRootId, rootCall.input.ownerChunkId], ["[TDD]-demo", undefined]);
});

test("legacy project: fsd confirm / acceptance set keep the argument-less core calls", async () => {
  const { svc, gateway } = setup();
  const { sessionId } = (await svc.open({}, meta())).body;
  const line = "/ait fsd confirm --version v1.0";
  const token = await confirmToken(svc, sessionId, line);
  const events = await turn(svc, sessionId, `${line} --confirm-token ${token}`);
  assert.equal(events.find((e) => e.type === "command_result" && e.command === "fsd confirm").ok, true);
  assert.deepEqual(gateway._evo.calls, []);
  const set = (await turn(svc, sessionId, "/ait acceptance set")).find((e) => e.type === "command_result" && e.command === "acceptance set");
  assert.equal(set.ok, true, set.error);
});

test("legacy project: the protocol probe keeps the old two-phase create untouched", async () => {
  const { svc, gateway } = setup();
  const open = (await svc.open({ task: discussion }, meta())).body;
  assert.equal(open.ok, true, open.error);
  assert.equal(open.awaitingRequest, false);
  assert.deepEqual(gateway._evo.calls, [], "旧协议项目不走 evolution");
  assert.ok(gateway._state.tokens.size > 0, "旧 prepare 签发了令牌");
});

test("spec-evolution/1：草稿落盘后继续对话——下一轮带现行正文，且不会因令牌过期被误判成背景漂移", async () => {
  const WECHAT = "<!-- @id:[PRD]-demo:wechatlogin -->\n### 微信登录\n\n支持扫码登录。";
  // 有状态的模型：第 1 轮给登录，第 2 轮在它后面加微信登录
  let round = 0;
  const reply = (text) => (text.includes(CONTEXT_MARK) ? evoReply([LOGIN_CHUNK, `${LOGIN_CHUNK}\n\n${WECHAT}`][round++], [])(text) : "收到");
  const { svc, adapter, gateway } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply }) });
  const open = (await svc.open({ task: discussion }, meta())).body;
  const first = await turn(svc, open.sessionId, "支持账号登录");
  assert.ok(first.some((e) => e.type === "draft_written"), typesOf(first));
  const [firstApply] = applies(gateway);
  // 令牌绑定来源版本：第 1 次写入后，激活时签发的令牌已经过期——不刷新的话这一轮会被判「背景漂移」
  const second = await turn(svc, open.sessionId, "再加上微信登录");
  assert.ok(!second.some((e) => e.type === "error"), typesOf(second));
  assert.ok(second.some((e) => e.type === "draft_written"), typesOf(second));
  assert.deepEqual(applies(gateway).map((c) => c.input.evolution.decisions.map((d) => d.id)), [["[PRD]-demo:login"], ["[PRD]-demo:wechatlogin"]]);
  // 第 2 轮的提示带上了第 1 轮落盘的正文；第 2 次提交用的是写入后刷新的令牌
  assert.ok(!adapter.prompts[0].text.includes("@id:[PRD]-demo:login -->"), "第 1 轮时文档还不存在");
  assert.ok(adapter.prompts[1].text.includes("@id:[PRD]-demo:login -->"), "第 2 轮注入块带上了第 1 轮落盘的正文");
  assert.notEqual(applies(gateway)[1].input.contextToken, firstApply.input.contextToken);
});

test("spec-evolution/1：草稿被 ait-core 拒绝后同一轮内带 issues 自动纠错；背景类失败保留讨论背景给下一轮", async () => {
  let failNextWrite = true;
  let failCode = "SPEC_INVALID";
  let writes = 0;
  const reply = (text) => (text.includes("问：") ? "这是对报错的解释" : evoReply(LOGIN_CHUNK, [LOGIN_NOTE])(text));
  const { svc, adapter, spec } = setup({ gateway: { evolution: true }, adapter: createFakeAdapter({ reply }) });
  const baseWrite = spec.writeProvidedToken;
  spec.writeProvidedToken = async (input) => {
    writes += 1;
    if (!failNextWrite) return baseWrite(input);
    failNextWrite = false;
    return { ok: false, code: failCode, error: "Specification decision failed its layer gate" };
  };
  const { sessionId } = (await svc.open({ task: discussion }, meta())).body;

  // 内容类拒绝（范围 / 契约 / 覆盖…）：不作为错误结束本轮，而是把 issues 原样回灌、同一轮内再提交一次
  const first = await turn(svc, sessionId, "支持账号登录");
  assert.ok(!first.some((e) => e.type === "error"), typesOf(first));
  assert.ok(first.some((e) => e.type === "progress" && e.op === "correct"), typesOf(first));
  assert.ok(first.some((e) => e.type === "draft_written"), typesOf(first));
  assert.ok(adapter.prompts[1].text.startsWith(CONTEXT_MARK), "自动纠错轮仍带讨论背景");
  assert.ok(adapter.prompts[1].text.includes("[AIT 校验失败 · SPEC_INVALID] Specification decision failed its layer gate"), "issues 原样回灌");
  assert.equal(writes, 2, "拒绝一次后第 2 次提交落盘");
  assert.equal(first.filter((e) => e.type === "done").length, 1, "纠错轮并入同一轮：整轮只有一个 done");
  assert.equal(first.at(-1).type, "done");
  assert.equal(svc.getSession(sessionId).task.status, "committed");

  // 背景类拒绝（写锁占用）：与草稿内容无关，原样报错；草稿与讨论背景留给下一轮
  failNextWrite = true;
  failCode = "WRITE_BUSY";
  const busy = await turn(svc, sessionId, "再改一版");
  assert.equal(busy.find((e) => e.type === "error")?.code, "WRITE_BUSY", typesOf(busy));
  assert.ok(!busy.some((e) => e.type === "progress" && e.op === "correct"), "背景类失败不自动纠错");
  const retry = await turn(svc, sessionId, "[AIT 校验失败 · WRITE_BUSY] 有写操作进行中\n请修正草稿");
  assert.ok(adapter.prompts.at(-1).text.startsWith(CONTEXT_MARK), "纠错重试轮带上了讨论背景");
  assert.ok(retry.some((e) => e.type === "draft_written"), typesOf(retry));
  assert.equal(writes, 4, "再失败一次后第 4 次提交落盘");
});

test("legacy project：草稿落盘后继续对话——下一轮带刷新后的背景直接落盘，不因令牌过期被判成背景漂移", async () => {
  const adapter = createFakeAdapter();
  const gateway = createFakeGateway({ projectRoot });
  const spec = createSpecService({ gateway, projectRoot, cacheTtlMs: 0 });
  // 有状态的令牌：对齐 core 的 decisionMutationRevision——绑定文档修订，每次写入后变化。
  // 假网关默认的令牌是确定性的，测不出「写入后令牌过期」。
  let revision = 0;
  const basePrepare = spec.prepareDiscussion;
  const baseWrite = spec.writeProvidedToken;
  spec.prepareDiscussion = async (input) => {
    const r = await basePrepare(input);
    if (r.ok && r.data?.context_token) {
      const token = `${r.data.context_token}#rev-${revision}`;
      gateway._state.tokens.set(token, gateway._state.tokens.get(r.data.context_token));
      r.data = { ...r.data, context_token: token };
    }
    return r;
  };
  spec.writeProvidedToken = async (input) => {
    const r = await baseWrite(input);
    if (r.ok) revision += 1;
    return r;
  };
  const svc = createSessionService({ spec, adapter, projectRoot });
  disposers.push(() => svc.disposeAll());

  const open = (await svc.open({ task: discussion }, meta())).body;
  const first = await turn(svc, open.sessionId, "DRAFT please");
  assert.ok(first.some((e) => e.type === "draft_written"), typesOf(first));

  const second = await turn(svc, open.sessionId, "DRAFT again");
  assert.ok(!second.some((e) => e.type === "error"), typesOf(second));
  assert.ok(second.some((e) => e.type === "draft_written"), typesOf(second));
  assert.equal(gateway._state.written.length, 2, "two drafts landed");
  // 第 2 轮的提示带写入后刷新的背景，不是无上下文的裸对话
  assert.ok(adapter.prompts[1].text.startsWith(CONTEXT_MARK), "refreshed background re-injected");
  assert.equal(svc.getSession(open.sessionId).task.status, "committed");
});

test("第九版本：fsd decompose 讨论注入 ait-fsd-decompose skill；普通讨论不注入", async () => {
  const { svc, adapter } = setup();
  // 讨论任务形态（agent 内部设计阶段用）：layer=fsd + parent=[FSD]-split → operation=decompose
  const open = (await svc.open({ task: { type: "discussion", layer: "fsd", rootChunkId: "[FSD]-lending-team", version: "v1.0", action: "add", parent: "[FSD]-demo:auth" } }, meta())).body;
  assert.equal(open.ok, true, open.error);
  await turn(svc, open.sessionId, "按组织架构拆分");
  const prompt = adapter.prompts[0].text;
  assert.ok(prompt.startsWith(CONTEXT_MARK), "上下文块仍在前");
  assert.match(prompt, /\[AIT skill · ait-fsd-decompose\]/);
  assert.match(prompt, /组织架构/);
  assert.ok(!prompt.includes("tok-"), "context_token 不外泄");

  // 手输命令形态（/ait fsd decompose）：同一注入点
  const { svc: svc2, adapter: adapter2 } = setup();
  const chat = (await svc2.open({}, meta())).body;
  const log = await turn(svc2, chat.sessionId, '/ait fsd decompose [FSD]-demo:auth [FSD]-lending-team "按借阅组拆分"');
  assert.ok(!log.some((e) => e.type === "error"), JSON.stringify(log.filter((e) => e.type === "error")));
  assert.match(adapter2.prompts[0].text, /\[AIT skill · ait-fsd-decompose\]/);

  // 普通 fsd create 讨论（含 parent=[PRD]-… 的顶层 FSD 派生物）不注入 skill
  const { svc: svc3, adapter: adapter3 } = setup();
  const open3 = (await svc3.open({ task: { type: "discussion", layer: "fsd", rootChunkId: "[FSD]-top", version: "v1.0", action: "add", parent: "[PRD]-demo" } }, meta())).body;
  assert.equal(open3.ok, true, open3.error);
  await turn(svc3, open3.sessionId, "设计顶层 FSD");
  assert.doesNotMatch(adapter3.prompts[0].text, /AIT skill/);
});
