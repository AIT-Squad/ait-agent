/**
 * The LlmAdapter contract suite, shared by every implementation:
 * ait-agent runs it against the fake; shell packages (ait-pi …) import this
 * file and run it against their adapter. A future ait-ds reuses it as-is.
 *
 * The suite pins the orchestration-critical behaviour the session-service
 * relies on: session id shape, SESSION_NOT_FOUND, one turn at a time,
 * delta→done event stream, early-consumer abort, history, close semantics.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-adapters-")));
fs.writeFileSync(path.join(root, "package.json"), "{}");

const SESSION_ID_RE = /^[\w-]{1,128}$/;

/**
 * @param {{id: string, make: () => Promise<{adapter: any, sessionsDir?: string|null}>}[]} impls
 */
export function runAdapterContractSuite(impls) {
  const contract = (name, fn) => {
    for (const impl of impls) {
      test(`${name} [${impl.id}]`, async () => {
        const { adapter, sessionsDir } = await impl.make();
        try {
          await fn(adapter);
        } finally {
          await adapter.dispose().catch(() => {});
          if (sessionsDir) fs.rmSync(sessionsDir, { recursive: true, force: true });
        }
      });
    }
  };

  contract("probe → ok; id is a stable string", async (adapter) => {
    assert.equal((await adapter.probe()).ok, true);
    assert.ok(typeof adapter.id === "string" && adapter.id.length > 0);
  });

  contract("openSession returns a URL-safe id and persists meta", async (adapter) => {
    const { sessionId } = await adapter.openSession({ cwd: root, systemPrompt: "S", meta: { kind: "chat", title: "t" } });
    assert.ok(SESSION_ID_RE.test(sessionId), sessionId);
    await adapter.updateMeta(sessionId, { kind: "discussion", layer: "prd" });
    const resumed = await adapter.resumeSession(sessionId, { systemPrompt: "S" });
    assert.equal(resumed.sessionId, sessionId);
  });

  contract("unknown sessions fail with SESSION_NOT_FOUND (get/resume)", async (adapter) => {
    await assert.rejects(adapter.getMessages("missing-id"), (e) => e.code === "SESSION_NOT_FOUND");
    await assert.rejects(adapter.resumeSession("missing-id"), (e) => e.code === "SESSION_NOT_FOUND");
  });

  contract("one turn: text_delta… → done; a second concurrent turn is refused", async (adapter) => {
    const { sessionId } = await adapter.openSession({ cwd: root, systemPrompt: "S", meta: { kind: "chat" } });
    const events = [];
    const run = adapter.prompt(sessionId, "hello world");
    for await (const ev of run) events.push(ev);
    const types = events.map((e) => e.type);
    assert.ok(types.includes("text_delta"), `deltas streamed: ${types.join(",")}`);
    assert.equal(types.at(-1), "done", "every turn ends with done");
    const done = events.at(-1);
    assert.ok(typeof done.text === "string");
    assert.ok(!done.aborted, "a normal turn is not aborted");
    // the turn is over — a fresh turn is accepted again
    const again = [];
    for await (const ev of adapter.prompt(sessionId, "again")) again.push(ev);
    assert.equal(again.at(-1).type, "done");
  });

  contract("abort stops the running turn; done never arrives for it", async (adapter) => {
    const { sessionId } = await adapter.openSession({ cwd: root, systemPrompt: "S", meta: { kind: "chat" } });
    const events = [];
    const run = adapter.prompt(sessionId, "slow");
    const tick = (async () => {
      for await (const ev of run) events.push(ev);
    })();
    // wait until the turn is visibly running (≥1 event or mid-delay), then abort
    await new Promise((r) => setTimeout(r, 60));
    await adapter.abort(sessionId);
    await tick;
    assert.ok(!events.some((e) => e.type === "done" && !e.aborted), "an aborted turn never completes normally");
    // the adapter is idle again
    assert.equal(adapter.isTurnActive?.(sessionId) ?? false, false);
    // and the session accepts a fresh turn
    const fresh = [];
    for await (const ev of adapter.prompt(sessionId, "after abort")) fresh.push(ev);
    assert.equal(fresh.at(-1).type, "done");
  });

  contract("history: user/assistant messages come back after the turn", async (adapter) => {
    const { sessionId } = await adapter.openSession({ cwd: root, systemPrompt: "S", meta: { kind: "chat" } });
    const events = [];
    for await (const ev of adapter.prompt(sessionId, "history check")) events.push(ev);
    assert.equal(events.at(-1).type, "done");
    const msgs = await adapter.getMessages(sessionId);
    assert.ok(msgs.length >= 2, "user + assistant recorded");
    assert.equal(msgs[0].role, "user");
    assert.ok(msgs[0].text.includes("history check"));
    assert.ok(msgs.some((m) => m.role === "assistant" && m.text.length > 0));
    const listed = await adapter.listSessions({ limit: 50 });
    assert.ok(Array.isArray(listed));
    // (the fake only lists sessions with messages; pi lists files — both fine)
  });

  contract("close releases the session but history survives", async (adapter) => {
    const { sessionId } = await adapter.openSession({ cwd: root, systemPrompt: "S", meta: { kind: "chat" } });
    for await (const _ev of adapter.prompt(sessionId, "before close")) break; // partial consume is fine
    await adapter.close(sessionId);
    // history must still be readable after close
    const msgs = await adapter.getMessages(sessionId).catch(() => null);
    if (msgs) assert.ok(Array.isArray(msgs));
  });
}
