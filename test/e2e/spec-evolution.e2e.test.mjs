/**
 * spec-evolution/1 端到端（真实 ait-core + mock LLM）：从开版一路跑到 merge。
 *
 * 这条链覆盖新门禁的每一步，断言的是「core 接受了」，而不是 mock 的自说自话：
 *   version → PRD（首条消息=原始诉求）→ prd confirm → FSD → fsd confirm（接口评审）
 *   → 每个叶子功能块一份 TDD（含上层模块 TEST 覆盖记录的更新）→ tdd confirm
 *   → codegen（TDD 根 + 单测 TEST + 模块 TEST，各带写入回执）
 *   → acceptance set（自动计划）→ acceptance run → version confirm → version merge
 *
 * 依赖本机 ait-core 的构建产物（与 gateway-node.test.mjs 相同的解析方式）。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { createFakeAdapter } from "../../src/adapters/fake.mjs";
import { createNodeGateway } from "../../src/core/gateway-node.mjs";
import { createSpecService } from "../../src/core/spec-service.mjs";
import { createSessionService } from "../../src/orchestrator/session-service.mjs";

const VERSION = "v1.1";
const PRD_ROOT = "[PRD]-library";
const FSD_ROOT = "[FSD]-library";

test("spec-evolution/1: version → PRD → FSD(评审) → TDD → codegen → 验收 → confirm → merge", { timeout: 180_000 }, async () => {
  const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-gw-evo-")));
  process.chdir(projectRoot);
  // version confirm / commit 需要宿主仓
  for (const args of [["init", "-q"], ["config", "user.email", "ait@example.com"], ["config", "user.name", "ait-e2e"]]) {
    execFileSync("git", args, { cwd: projectRoot });
  }
  const gw = createNodeGateway({ projectRoot });
  const spec = createSpecService({ gateway: gw, projectRoot, cacheTtlMs: 0 });
  const svc = createSessionService({ spec, adapter: createFakeAdapter(), projectRoot });
  try {
    const settle = async (id, afterSeq) => {
      for (let i = 0; i < 3000; i++) {
        const s = svc.getSession(id);
        if (s && !s.turnActive && s.eventLog.some((e) => e.type === "done" && e.seq > afterSeq)) return s.eventLog.filter((e) => e.seq > afterSeq);
        await new Promise((r) => setTimeout(r, 20));
      }
      throw new Error("turn did not settle");
    };
    const turn = async (id, text) => {
      const r = await svc.deliver(id, { text });
      assert.equal(r.status, 202, JSON.stringify(r.body));
      return settle(id, r.body.seq);
    };
    const summary = (events) => events.map((e) => `${e.type}${e.code ? `:${e.code}` : ""}${e.message ? ` ${e.message}` : ""}`).join(", ");
    /** 命令会话（dangerous 命令自动完成 confirm-token 往返）→ 最后一条 command_result */
    const command = async (text) => {
      const { sessionId } = (await svc.open({}, {})).body;
      try {
        let events = await turn(sessionId, text);
        const required = events.find((e) => e.type === "confirm_required");
        if (required) events = await turn(sessionId, `${text} --confirm-token ${required.confirmToken}`);
        return events.filter((e) => e.type === "command_result").at(-1);
      } finally {
        await svc.close(sessionId, {});
      }
    };
    /** 开一个讨论会话、投递 ask、等 draft_written */
    const discuss = async (task, ask) => {
      const open = (await svc.open({ task }, {})).body;
      assert.equal(open.ok, true, open.error);
      try {
        const events = await turn(open.sessionId, ask);
        const written = events.find((e) => e.type === "draft_written");
        assert.ok(written, summary(events));
        return written.data;
      } finally {
        await svc.close(open.sessionId, {});
      }
    };
    const phase = async () => (await gw.call("session.get")).data.phase;

    assert.equal((await gw.call("project.init", { name: "e2e" })).data.project_model, "spec-evolution/1");
    assert.equal((await gw.call("version.create", { version: VERSION })).ok, true);

    // PRD：首条消息即本版本的原始诉求
    const prd = await discuss({ type: "discussion", layer: "prd", rootChunkId: PRD_ROOT, version: VERSION, action: "add" }, "图书馆管理系统：图书管理、借阅管理、读者管理");
    assert.deepEqual(prd.chunks, [PRD_ROOT, `${PRD_ROOT}:book_management`, `${PRD_ROOT}:borrow_management`, `${PRD_ROOT}:reader_management`]);
    let res = await command(`/ait prd confirm --version ${VERSION}`);
    assert.equal(res.ok, true, res.error);

    // FSD：一个 PRD 根对应一个顶层 FSD；锁定时 agent 附上 mock 接口评审
    const fsd = await discuss({ type: "discussion", layer: "fsd", rootChunkId: FSD_ROOT, version: VERSION, action: "add", parent: PRD_ROOT },
      `为 ${PRD_ROOT}:book_management ${PRD_ROOT}:borrow_management ${PRD_ROOT}:reader_management 设计模块`);
    assert.ok(fsd.chunks.includes(`${FSD_ROOT}:TEST`), "FSD 文件带模块 TEST");
    res = await command(`/ait fsd confirm --version ${VERSION}`);
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data.interface_review.state, "valid");

    // TDD：每个没有 details 出边的功能块一份
    const graph = await gw.exportWebGraph(VERSION);
    assert.equal(graph.graph_schema, "ait-specgraph/2");
    const detailed = new Set(graph.edges.filter((e) => e.type === "details").map((e) => e.from));
    const leaves = graph.files.filter((f) => f.layer === "fsd").flatMap((f) => f.chunks.filter((c) => c.kind === "feature").map((c) => c.id)).filter((id) => !detailed.has(id));
    assert.equal(leaves.length, 4);
    for (const leaf of leaves) {
      const tddRoot = `[TDD]-${leaf.split(":")[1]}`;
      const data = await discuss({ type: "discussion", layer: "tdd", rootChunkId: tddRoot, version: VERSION, action: "add", parent: leaf }, `为 ${leaf} 设计实现蓝图`);
      assert.ok(data.chunks.includes(`${tddRoot}:TEST`), `${tddRoot} 带单测 TEST`);
    }
    res = await command(`/ait tdd confirm --version ${VERSION}`);
    assert.equal(res.ok, true, res.error);

    // codegen：TDD 根 + 单测 TEST + 模块 TEST 三类属主，各自带写入回执
    const view = await gw.exportWebGraph(VERSION);
    const chunks = (layer, kind) => view.files.filter((f) => f.layer === layer).flatMap((f) => f.chunks.filter((c) => c.kind === kind).map((c) => c.id));
    const owners = [...chunks("tdd", "tdd"), ...chunks("tdd", "test"), ...chunks("fsd", "test")];
    assert.equal(owners.length, 9, "4 个 TDD 根 + 4 个单测 TEST + 1 个模块 TEST");
    const generated = new Set();
    for (const owner of owners) {
      const open = (await svc.open({ task: { type: "codegen", tddRootChunkId: owner, version: VERSION } }, {})).body;
      assert.equal(open.ok, true, `${owner}: ${open.error}`);
      try {
        const events = await turn(open.sessionId, `生成 ${owner} 的文件`);
        const written = events.find((e) => e.type === "code_written");
        assert.ok(written, `${owner}: ${summary(events)}`);
        assert.equal(written.receipt?.ok, true, `${owner} 的写入回执被 core 接受`);
        assert.ok(fs.existsSync(path.join(projectRoot, written.targetFile)), `${owner} 的目标文件已落盘`);
        generated.add(written.targetFile);
      } finally {
        await svc.close(open.sessionId, {});
      }
    }
    assert.equal(generated.size, 9, "每个属主映射到不同的目标文件");

    // 验收：agent 按 required_runs 自动登记计划 → 真实执行 → 版本确认 → 合并
    res = await command("/ait acceptance set");
    assert.equal(res.ok, true, res.error);
    assert.equal(res.data.layered.required_runs.length, 8, "5 个模块 run + 3 个单测 run… 以 core 的 required_runs 为准");
    res = await command("/ait acceptance run");
    assert.equal(res.ok, true, res.error);
    res = await command(`/ait version confirm ${VERSION}`);
    assert.equal(res.ok, true, res.error);
    res = await command(`/ait version merge ${VERSION}`);
    assert.equal(res.ok, true, res.error);
    assert.equal(await phase(), null, "合并后没有活动版本");
  } finally {
    await svc.disposeAll();
    await gw.dispose();
    fs.rmSync(projectRoot, { recursive: true, force: true });
  }
});
