/**
 * core/evolution.mjs — spec-evolution/1 的提交体装配：草稿正文 + ait-decisions
 * 结构说明 → decisions / graph；以及网关对这些调用的读写判定。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { analyzeInput, buildApply, emptyGraph, hasGraphChanges, readDecisions, splitChunkBodies } from "../src/core/evolution.mjs";
import { isWriteOp } from "../src/core/gateway.mjs";
import { documentOp } from "../src/core/spec-service.mjs";

const PRD_FILE = "prd/[PRD]-shop.md";
const context = (extra = {}) => ({
  scope: { root_id: "[PRD]-shop", file: PRD_FILE, layer: "prd" },
  required_decisions: [{ id: "[PRD]-shop", before_hash: "a".repeat(64) }],
  ...extra,
});
const chunk = (id, body = `## ${id}\n正文`) => `<!-- @id:${id} -->\n${body}\n\n`;
const note = (fields) => ({ ok: true, decisions: [{ id: "[PRD]-shop:login", ...fields }], graph: {} });
const build = (markdown, meta = null, evolution = context(), extra = {}) =>
  buildApply({ markdown, meta, evolution, layer: "prd", rootChunkId: "[PRD]-shop", ...extra });

test("splitChunkBodies：按标记切块、忽略围栏内标记、去尾部空行并补换行", () => {
  const split = splitChunkBodies(`前言说明\n${chunk("[PRD]-shop:login")}${chunk("[PRD]-shop:audit", "## audit\n\n\`\`\`md\n<!-- @id:[PRD]-fake -->\n\`\`\`")}`);
  assert.equal(split.ok, true);
  assert.deepEqual(split.chunks, [
    { id: "[PRD]-shop:login", content: "<!-- @id:[PRD]-shop:login -->\n## [PRD]-shop:login\n正文\n" },
    { id: "[PRD]-shop:audit", content: "<!-- @id:[PRD]-shop:audit -->\n## audit\n\n```md\n<!-- @id:[PRD]-fake -->\n```\n" },
  ]);
});

test("splitChunkBodies：没有标记（含 @id: 后带空格）与重复 id 都拒收", () => {
  const none = splitChunkBodies("<!-- @id: [PRD]-shop -->\n## 带空格的标记\n");
  assert.equal(none.ok, false);
  assert.equal(none.code, "NO_CHUNK");
  const dup = splitChunkBodies(chunk("[PRD]-shop:login") + chunk("[PRD]-shop:login"));
  assert.equal(dup.code, "DUPLICATE_CHUNK_ID");
});

test("readDecisions：没有围栏 → null；有则解析；非法 JSON / 字段类型 / 未知 role → 拒收", () => {
  const fence = (body) => `说明\n\`\`\`\`ait-decisions\n${body}\n\`\`\`\`\n`;
  assert.equal(readDecisions("只有正文 ````ait-chunk\nx\n````", ""), null);
  assert.deepEqual(readDecisions(fence('{"decisions":[{"id":"a","reason":"r"}],"graph":{"add":[]}}'), ""), { ok: true, decisions: [{ id: "a", reason: "r" }], graph: { add: [] } });
  assert.equal(readDecisions(fence("{decisions: "), "").code, "DECISIONS_INVALID");
  assert.equal(readDecisions(fence('{"decisions":[{"id":"a","role":"owner"}]}'), "").ok, false);
  assert.equal(readDecisions(fence('{"decisions":[{"id":"a","after_chunk":7}]}'), "").ok, false);
  assert.equal(readDecisions("", fence('{"decisions":[]}')).ok, true, "流式文本里也找得到");
});

test("buildApply：既有 chunk → modify；新增 chunk → add（placement + 自动登记图节点）", () => {
  const meta = note({ reason: "新增登录需求", after_chunk: "[PRD]-shop", containing_chunk: "[PRD]-shop", role: "responsibility" });
  const r = build(`${chunk("[PRD]-shop", "## 概述\n改过的概述")}${chunk("[PRD]-shop:login")}`, meta, context(), { userRequest: "支持登录" });
  assert.ok(r.ok, r.error);
  const e = r.evolution;
  assert.deepEqual([e.protocol, e.kind, e.userRequest], ["spec-evolution/1", "apply", "支持登录"]);
  assert.deepEqual(e.decisions, [
    { id: "[PRD]-shop", action: "modify", reason: "讨论草稿落盘（未提供 reason）", content: "<!-- @id:[PRD]-shop -->\n## 概述\n改过的概述\n" },
    {
      id: "[PRD]-shop:login",
      action: "add",
      reason: "新增登录需求",
      content: "<!-- @id:[PRD]-shop:login -->\n## [PRD]-shop:login\n正文\n",
      placement: { file: PRD_FILE, after_chunk: "[PRD]-shop" },
    },
  ]);
  assert.deepEqual(e.graph.nodes, {
    set: [{ id: "[PRD]-shop:login", file: PRD_FILE, layer: "prd", containing_chunk: "[PRD]-shop", role: "responsibility" }],
    remove: [],
  });
  assert.deepEqual({ ...e.graph, nodes: undefined }, { ...emptyGraph(), nodes: undefined }, "graph 的每个数组都在，无差异给 []");
});

test("buildApply：缺省锚点 —— 草稿里的前一个块 → 目标文件现有末块 → 文件头", () => {
  const doc = chunk("[PRD]-shop") + chunk("[PRD]-shop:billing");
  const sources = [{ id: "[PRD]-shop", file: PRD_FILE, view: "current", projection: "document", content: doc }];
  const evolution = context({ required_decisions: [{ id: "[PRD]-shop" }, { id: "[PRD]-shop:billing" }], sources });
  const r = build(`${chunk("[PRD]-shop:login")}${chunk("[PRD]-shop:audit")}`, null, evolution);
  const [login, audit] = r.evolution.decisions;
  assert.deepEqual([login.placement.after_chunk, audit.placement.after_chunk], ["[PRD]-shop:billing", "[PRD]-shop:login"]);
  assert.deepEqual(r.evolution.graph.nodes.set.map((n) => [n.containing_chunk, n.role]), [["[PRD]-shop", "responsibility"], ["[PRD]-shop", "responsibility"]]);

  // 目标文件尚未创建：根块在文件头、containing_chunk 为 null、role 为 root
  const fresh = build(chunk("[PRD]-shop"), null, context({ required_decisions: [], sources: [] }));
  assert.deepEqual(fresh.evolution.decisions[0].placement, { file: PRD_FILE, after_chunk: null });
  assert.deepEqual(fresh.evolution.graph.nodes.set, [{ id: "[PRD]-shop", file: PRD_FILE, layer: "prd", containing_chunk: null, role: "root" }]);
});

test("buildApply：与现行正文逐字相同的既有块视为未改而省略（同文 modify 会被 core 整批拒绝）", () => {
  const doc = chunk("[PRD]-shop");
  const evolution = context({ sources: [{ id: "[PRD]-shop", file: PRD_FILE, view: "current", projection: "document", content: doc }] });
  // 原样带回根块（尾部空行多少不算差异）+ 新增一个需求
  const same = build(`${chunk("[PRD]-shop")}\n\n${chunk("[PRD]-shop:login")}`, null, evolution);
  assert.deepEqual(same.evolution.decisions.map((d) => [d.id, d.action]), [["[PRD]-shop:login", "add"]]);
  const changed = build(chunk("[PRD]-shop", "## 概述\n改过的概述"), null, evolution);
  assert.deepEqual(changed.evolution.decisions.map((d) => [d.id, d.action]), [["[PRD]-shop", "modify"]]);
});

test("buildApply：core 投影进 TEST / TDD 正文的 target_file 块不算内容差异，提交时也不带", () => {
  const body = "<!-- @id:[PRD]-shop -->\n## 实现\n";
  const stored = "<!-- @id:[PRD]-shop -->\n\n```yaml\ntarget_file: \"src/shop.py\"\n```\n\n## 实现\n";
  const evolution = context({ required_decisions: [{ id: "[PRD]-shop" }], sources: [{ id: "[PRD]-shop", file: "prd/[PRD]-shop.md", view: "current", projection: "document", content: stored }] });
  // 模型原样带回（甚至照抄了投影块）→ 视为未改，省略
  const same = build(stored, null, evolution);
  assert.deepEqual(same.evolution.decisions, []);
  // 真的改了：提交的正文不带投影块
  const changed = build(stored.replace("## 实现", "## 实现（改）"), null, evolution);
  assert.equal(changed.evolution.decisions[0].content, "<!-- @id:[PRD]-shop -->\n## 实现（改）\n");
});

test("buildApply：没有正文、只有 ait-decisions 的草稿 = 仅图变化（有差异）或完整空差异（全空）", () => {
  const meta = { ok: true, decisions: [], graph: { ...emptyGraph(), tests: { set: [{ test_chunk: "[PRD]-shop:TEST", kind: "module", subjects: [], child_tests: [], unit_targets: [], test_tdd_roots: [], runs: [] }], remove: [] } } };
  const graphOnly = build("", meta);
  assert.ok(graphOnly.ok, graphOnly.error);
  assert.deepEqual([graphOnly.evolution.decisions, graphOnly.evolution.graph.tests.set.length], [[], 1]);
  const empty = build("", { ok: true, decisions: [], graph: emptyGraph() });
  assert.ok(empty.ok, empty.error);
  assert.deepEqual([empty.evolution.decisions, empty.evolution.graph], [[], emptyGraph()], "完整空差异：decisions 为空、graph 各数组为空");
  const invalid = build("", { ok: false, code: "DECISIONS_INVALID", error: "bad json" });
  assert.equal(invalid.code, "DECISIONS_INVALID");
  assert.equal(hasGraphChanges({ nodes: { set: [1], remove: [] } }), true);
  assert.equal(hasGraphChanges(emptyGraph()), false);
});

test("buildApply：新建目标文件且带 parent → 沿用旧接口的结构边；模型自己声明的节点/边不重复", () => {
  const fsd = buildApply({
    markdown: chunk("[FSD]-shop") + chunk("[FSD]-shop:TEST"),
    meta: { ok: true, decisions: [], graph: { nodes: { set: [{ id: "[FSD]-shop", file: "fsd/[FSD]-shop.md", layer: "fsd", containing_chunk: null, role: "root" }] }, artifacts: { set: [{ owner_chunk: "[FSD]-shop:TEST", target_file: "tests/shop.py" }] } } },
    evolution: { scope: { root_id: "[FSD]-shop", file: "fsd/[FSD]-shop.md", layer: "fsd" }, required_decisions: [] },
    layer: "fsd",
    rootChunkId: "[FSD]-shop",
    parent: "[PRD]-shop",
  });
  assert.ok(fsd.ok, fsd.error);
  assert.deepEqual(fsd.evolution.graph.add, [{ src: "[PRD]-shop", dst: "[FSD]-shop", rel: "derives" }]);
  assert.deepEqual(fsd.evolution.graph.nodes.set, [
    { id: "[FSD]-shop", file: "fsd/[FSD]-shop.md", layer: "fsd", containing_chunk: null, role: "root" },
    { id: "[FSD]-shop:TEST", file: "fsd/[FSD]-shop.md", layer: "fsd", containing_chunk: "[FSD]-shop", role: "test" },
  ]);
  assert.deepEqual(fsd.evolution.graph.artifacts.set, [{ owner_chunk: "[FSD]-shop:TEST", target_file: "tests/shop.py" }], "模型的图差异原样透传");

  const tdd = buildApply({ markdown: chunk("[TDD]-shop"), meta: null, evolution: { scope: { file: "tdd/[TDD]-shop.md" } }, layer: "tdd", rootChunkId: "[TDD]-shop", parent: "[FSD]-shop:login" });
  assert.deepEqual(tdd.evolution.graph.add, [{ src: "[FSD]-shop:login", dst: "[TDD]-shop", rel: "details" }]);
  const child = buildApply({ markdown: chunk("[FSD]-pay"), meta: null, evolution: { scope: { file: "fsd/[FSD]-pay.md" } }, layer: "fsd", rootChunkId: "[FSD]-pay", parent: "[FSD]-shop:pay" });
  assert.deepEqual(child.evolution.graph.add, [{ src: "[FSD]-shop:pay", dst: "[FSD]-pay", rel: "decomposes" }]);
  // 目标文件已存在：不补结构边
  const existing = buildApply({ markdown: chunk("[FSD]-shop:TEST"), meta: null, evolution: { scope: { file: "fsd/[FSD]-shop.md" }, required_decisions: [{ id: "[FSD]-shop" }] }, layer: "fsd", rootChunkId: "[FSD]-shop", parent: "[PRD]-shop" });
  assert.deepEqual(existing.evolution.graph.add, []);
});

test("buildApply：拒收 —— 跨文件 chunk、非法结构说明、指向缺失正文的条目、缺上下文", () => {
  const foreign = build(chunk("[PRD]-other:login"));
  assert.deepEqual([foreign.ok, foreign.code], [false, "FOREIGN_CHUNK_ID"]);
  const broken = build(chunk("[PRD]-shop:login"), { ok: false, code: "DECISIONS_INVALID", error: "ait-decisions 围栏不是合法 JSON" });
  assert.equal(broken.code, "DECISIONS_INVALID");
  const orphan = build(chunk("[PRD]-shop:login"), note({ id: "[PRD]-shop:ghost" }));
  assert.match(orphan.error, /\[PRD\]-shop:ghost/);
  const missing = buildApply({ markdown: chunk("[PRD]-shop"), meta: null, evolution: undefined, layer: "prd", rootChunkId: "[PRD]-shop" });
  assert.equal(missing.code, "EVOLUTION_CONTEXT_MISSING");
});

test("analyzeInput / documentOp / isWriteOp：旧 action 与 evolution 互斥，apply 才是写", () => {
  assert.deepEqual(analyzeInput(undefined), { protocol: "spec-evolution/1", kind: "analyze" });
  assert.deepEqual(analyzeInput("支持登录"), { protocol: "spec-evolution/1", kind: "analyze", userRequest: "支持登录" });
  const { op, input } = documentOp("prd", "[PRD]-shop", undefined, "add", analyzeInput("支持登录"));
  assert.equal(op, "prd.create");
  assert.deepEqual(input, { id: "[PRD]-shop", evolution: analyzeInput("支持登录") });
  assert.equal(documentOp("fsd", "[FSD]-pay", "[FSD]-shop:pay", "add", analyzeInput()).op, "fsd.decompose");
  assert.deepEqual(documentOp("prd", "[PRD]-shop", undefined, "add").input, { id: "[PRD]-shop", action: "add" }, "旧协议调用不变");

  assert.equal(isWriteOp("prd.create", { id: "x", evolution: analyzeInput() }), false, "analyze 只读");
  assert.equal(isWriteOp("prd.create", { id: "x", contextToken: "t", evolution: { kind: "apply", decisions: [], graph: {} } }), true, "apply 是写");
  assert.equal(isWriteOp("prd.create", { id: "x", action: "add" }), false);
  assert.equal(isWriteOp("prd.create", { id: "x", content: "正文" }), true);
});
