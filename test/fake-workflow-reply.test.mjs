/**
 * fake adapter — context-aware replies (the `{"model":"mock"}` path used by
 * ait-pi). A discussion turn must yield a draft that satisfies the new-model
 * writing contracts; a codegen turn must yield code for the TDD's target_file.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { defaultReply, parseContext, workflowReply } from "../src/adapters/fake.mjs";
import { extractFence } from "../src/core/fence.mjs";

const USER = "[用户消息]";

function turn(context, userText = "请基于讨论背景概述现状，并列出需要我澄清的问题。") {
  return `${context}\n\n${USER}\n${userText}`;
}

/** 讨论上下文块（agent 的 buildDiscussionContext 形状）；background 是 core 返回的背景文本 */
function context(layer, version, target, background = "") {
  return [
    `[AIT 上下文注入 · ${layer.toUpperCase()} 讨论]`,
    `版本: ${version}`,
    `目标: ${target}→ docs/${layer}/…`,
    `讨论背景（prepare_discussion，正文可能截断）:`,
    JSON.stringify({ background }),
  ].join("\n");
}

const draft = (text) => extractFence(workflowReply(text), "ait-chunk");
const ids = (body) => [...body.matchAll(/<!-- @id:([^\s]+) -->/g)].map(([, id]) => id);
/** 项目目录名带连字符时 PRD 根 id 也带连字符（页面的默认根 id 取项目名） */
const LIBRARY_PRD = "[PRD]-library-system";
const LIBRARY_REQS = ["book_management", "borrow_management", "reader_management"];
/** core 的讨论背景：目标 + PRD 根下全部需求 split，各带一行正文 */
const LIBRARY_BACKGROUND = [
  "## 目标: [FSD]-library-book_management",
  ...LIBRARY_REQS.flatMap((s) => [`## 关联: ${LIBRARY_PRD}:${s}`, "需求正文。"]),
].join("\n\n");

const prdContext = [
  "[AIT 上下文注入 · PRD 讨论]",
  "版本: v1.0 (empty)",
  "目标: [PRD]-demo（add）→ docs/prd/…",
  "讨论背景（prepare_discussion，正文可能截断）:",
  '{"mode":"discussion"}',
].join("\n");

test("parseContext reads the PRD discussion anchors", () => {
  const ctx = parseContext(turn(prdContext));
  assert.equal(ctx.task, "discussion");
  assert.equal(ctx.layer, "prd");
  assert.equal(ctx.version, "v1.0");
  assert.equal(ctx.target, "[PRD]-demo");
  assert.equal(ctx.action, "add");
  assert.equal(ctx.parent, null);
});

test("parseContext reads an FSD parent anchor", () => {
  const ctx = parseContext(
    turn(["[AIT 上下文注入 · FSD 讨论]", "版本: v1.0 (prd-confirm)", "目标: [FSD]-demo（add，parent [PRD]-demo:requirement-1）→ docs/fsd/…"].join("\n")),
  );
  assert.equal(ctx.layer, "fsd");
  assert.equal(ctx.parent, "[PRD]-demo:requirement-1");
});

test("a PRD discussion turn returns a draft that passes the PRD contract", () => {
  const reply = defaultReply(turn(prdContext));
  const body = extractFence(reply, "ait-chunk");
  assert.ok(body, "ait-chunk fence extractable");
  assert.ok(body.includes("<!-- @id:[PRD]-demo -->"), "root chunk present");
  assert.ok(body.includes("<!-- @id:[PRD]-demo:book_management -->"), "requirement split present");
  assert.match(body, /^[ \t]*\*\*用户故事[:：]\*\*/m);
  assert.match(body, /^(#{2,6})[ \t]*验收标准[ \t]*$/m);
  assert.match(body, /^\s*\d+[a-z]?\.\s+\S/m);
});

test("init 流程：PRD 草稿 = 根 + 3 个需求 chunk（图书馆管理系统）", () => {
  const body = draft(turn(context("prd", "v1.0 (empty)", `${LIBRARY_PRD}（add）`), "做一个图书馆管理系统"));
  assert.deepEqual(ids(body), [LIBRARY_PRD, ...LIBRARY_REQS.map((s) => `${LIBRARY_PRD}:${s}`)]);
  assert.match(body, /## 图书管理\n[\s\S]*## 借阅管理\n[\s\S]*## 读者管理/);
  // 每个需求 chunk 都满足 core 的 PRD 契约
  assert.equal(body.match(/^\*\*用户故事:\*\*/gm)?.length, 3);
  assert.equal(body.match(/^#### 验收标准$/gm)?.length, 3);
});

test("init 流程：FSD 草稿 = 根 + 4 个功能 chunk + 恰 1 个 :TEST", () => {
  const body = draft(
    turn(
      context("fsd", "v1.0 (prd-confirm)", "[FSD]-library-book_management（add，parent [PRD]-library）", LIBRARY_BACKGROUND),
      `为 PRD 需求 ${LIBRARY_PRD}:book_management（图书管理）设计 FSD，新建文件 [FSD]-library-book_management：`,
    ),
  );
  const root = "[FSD]-library-book_management";
  assert.deepEqual(ids(body), [root, ...[...LIBRARY_REQS, "catalog_search"].map((s) => `${root}:${s}`), `${root}:TEST`]);
  // 3 个需求各由一个功能承接，第 4 个功能「目录检索」承接图书管理
  for (const [from, to] of [...LIBRARY_REQS.map((s) => [s, s]), ["catalog_search", "book_management"]]) {
    assert.ok(body.includes(`<!-- @id:${root}:${from} -->\n## `) && body.includes(`derives: ["${LIBRARY_PRD}:${to}"]`), `${from} → ${to}`);
  }
});

test("baseline 新版本：每轮迭代 PRD 新增 1 个、修改 1 个需求 chunk，同一版本结果稳定", () => {
  const prdModify = (version) => draft(turn(context("prd", `${version} (prd-creating)`, `${LIBRARY_PRD}（modify）`), "本次迭代的需求"));
  const v2 = prdModify("v2.0");
  assert.deepEqual(ids(v2), [LIBRARY_PRD, `${LIBRARY_PRD}:reserve_borrowing`, `${LIBRARY_PRD}:borrow_management`]);
  // 被修改的需求带上本次迭代追加的验收标准
  assert.match(v2.slice(v2.indexOf(`@id:${LIBRARY_PRD}:borrow_management`)), /可借上限/);
  assert.equal(prdModify("v2.0"), v2);
  assert.deepEqual(ids(prdModify("v3.0")).slice(1), [`${LIBRARY_PRD}:overdue_fine`, `${LIBRARY_PRD}:reader_management`]);
  // 扩展需求用完一轮后 id 加序号，不与已合入基线的 chunk 撞 id
  assert.ok(ids(prdModify("v6.0")).includes(`${LIBRARY_PRD}:reserve_borrowing_2`));
});

test("baseline 新版本：FSD 同步新增 1 个、修改 1 个功能 chunk", () => {
  const ctx = context("fsd", "v2.0 (prd-confirm)", "[FSD]-library-book_management（modify）", LIBRARY_BACKGROUND);
  const root = "[FSD]-library-book_management";
  // 点名的是本轮迭代新增的需求：同轮给出它对应的新功能 + 被修改需求的功能
  const added = draft(turn(ctx, `为 PRD 需求 ${LIBRARY_PRD}:reserve_borrowing（预约借阅）设计，写入既有 FSD 文件 ${root}：`));
  assert.deepEqual(ids(added), [root, `${root}:reserve_borrowing`, `${root}:borrow_management`]);
  assert.ok(added.includes(`derives: ["${LIBRARY_PRD}:reserve_borrowing"]`));
  assert.match(added.slice(added.indexOf(":borrow_management -->")), /功能描述：.+（本次迭代：新增可借数量上限校验）/);
  // 只点名既有需求（受波及的重设计）：只重写它对应的那一个
  const redesigned = draft(
    turn(ctx, `FSD split ${root}:borrow_management（借阅管理）受本版本上游改动（${LIBRARY_PRD}:borrow_management）波及，请在既有 FSD 文件 ${root} 中重新设计它：`),
  );
  assert.deepEqual(ids(redesigned), [root, `${root}:borrow_management`]);
  assert.equal((redesigned.match(/<!-- @id:[^\s]+:TEST -->/g) ?? []).length, 0, "modify 不重复输出 :TEST");
});

test("迭代轮次跟随基线：目标 PRD 已有本轮扩展需求时顺延到下一轮，FSD 与之同源", () => {
  const prdBlock = (version, existingSplits) =>
    [
      "[AIT 上下文注入 · PRD 讨论]",
      `版本: ${version} (prd-creating)`,
      `目标: ${LIBRARY_PRD}（modify）→ prd/${LIBRARY_PRD}.md`,
      "提交协议: spec-evolution/1",
      `可修改的既有 chunk（required_decisions；这些 id 提交为 modify，其余为 add）: ${JSON.stringify([LIBRARY_PRD, ...existingSplits.map((s) => `${LIBRARY_PRD}:${s}`)])}`,
    ].join("\n");
  const EXT = ["reserve_borrowing", "overdue_fine", "book_recommendation", "reader_blacklist"];

  // v0.x 的小版本号推出的都是第 0 轮：v0.2 合入 reserve_borrowing 之后的 v0.3 若再出第 0 轮，草稿与基线零差异
  const third = draft(turn(prdBlock("v0.3", [...LIBRARY_REQS, EXT[0]]), "本次迭代的需求"));
  assert.deepEqual(ids(third), [LIBRARY_PRD, `${LIBRARY_PRD}:overdue_fine`, `${LIBRARY_PRD}:reader_management`]);

  // 扩展需求全部用过一轮：下一轮沿用第 0 轮的内容，id 带序号
  const next = draft(turn(prdBlock("v0.6", [...LIBRARY_REQS, ...EXT]), "本次迭代的需求"));
  assert.deepEqual(ids(next).slice(1), [`${LIBRARY_PRD}:reserve_borrowing_2`, `${LIBRARY_PRD}:borrow_management`]);

  // 基线里还没有本轮内容：行为不变（版本号推轮次）
  const second = draft(turn(prdBlock("v0.2", LIBRARY_REQS), "本次迭代的需求"));
  assert.deepEqual(ids(second).slice(1), [`${LIBRARY_PRD}:reserve_borrowing`, `${LIBRARY_PRD}:borrow_management`]);

  // FSD 的轮次取自提问点名的需求（即 PRD 本轮新增 / 修改的那两条），不再按版本号另算
  const root = "[FSD]-library-book_management";
  const ctx = context("fsd", "v0.3 (prd-confirm)", `${root}（modify）`, LIBRARY_BACKGROUND);
  const fsd = draft(turn(ctx, `为 PRD 需求 ${LIBRARY_PRD}:overdue_fine（逾期罚款）、${LIBRARY_PRD}:reader_management（读者管理）设计，写入既有 FSD 文件 ${root}：`));
  assert.deepEqual(ids(fsd), [root, `${root}:overdue_fine`, `${root}:reader_management`]);
  assert.ok(fsd.includes(`derives: ["${LIBRARY_PRD}:overdue_fine"]`) && fsd.includes(`derives: ["${LIBRARY_PRD}:reader_management"]`));
});

/** spec-evolution/1 的注入块里，模型判断模块是否已拆分所依据的两项事实 */
function evolutionFacts(root, { decomposed }) {
  const existing = [root, `${root}:borrow_management`, `${root}:book_management`, `${root}:TEST`];
  const coverage = {
    test_chunk: `${root}:TEST`, kind: "module", subjects: existing.slice(1, 3),
    child_tests: decomposed ? ["[FSD]-library-book_management-borrow:TEST"] : [], unit_targets: [], runs: [],
  };
  return [
    `可修改的既有 chunk（required_decisions；这些 id 提交为 modify，其余为 add）: ${JSON.stringify(existing)}`,
    `绑定 bindings: ${JSON.stringify([coverage], null, 1)}`,
  ].join("\n");
}

test("spec-evolution/1：已拆分的模块上新需求并入既有功能块，不新增功能块", () => {
  const root = "[FSD]-library-book_management";
  const header = [
    "[AIT 上下文注入 · FSD 讨论]",
    "版本: v2.0 (prd-confirm)",
    `目标: ${root}（modify）→ fsd/${root}.md`,
    "提交协议: spec-evolution/1",
  ].join("\n");
  const ask = `为 PRD 需求 ${LIBRARY_PRD}:reserve_borrowing（预约借阅）设计，写入既有 FSD 文件 ${root}：`;
  const coverageOf = (reply) => JSON.parse(extractFence(reply, "ait-decisions")).graph.tests.set[0];

  // 模块 TEST 已覆盖子模块 → 新需求写进被点名的既有功能块
  const folded = workflowReply(turn(`${header}\n${evolutionFacts(root, { decomposed: true })}`, ask));
  const body = extractFence(folded, "ait-chunk");
  assert.deepEqual(ids(body), [root, `${root}:borrow_management`, `${root}:TEST`]);
  assert.match(body, /功能描述：处理借阅、归还与借期规则。（本次迭代并入：登记预约，并在图书归还时通知排在首位的预约读者。）/);
  assert.deepEqual(coverageOf(folded).subjects, [`${root}:borrow_management`, `${root}:book_management`]);
  assert.deepEqual(coverageOf(folded).child_tests, ["[FSD]-library-book_management-borrow:TEST"]);

  // 没拆分过的模块照常新增功能块
  const added = workflowReply(turn(`${header}\n${evolutionFacts(root, { decomposed: false })}`, ask));
  assert.deepEqual(ids(extractFence(added, "ait-chunk")), [root, `${root}:reserve_borrowing`, `${root}:borrow_management`, `${root}:TEST`]);
  assert.ok(coverageOf(added).subjects.includes(`${root}:reserve_borrowing`));
});

test("spec-evolution/1：顶层 FSD 写入后继续讨论，只回显 core 圈定的 chunk 与新增 chunk", () => {
  const root = "[FSD]-library-book_management";
  const facts = (selected) =>
    [
      "[AIT 上下文注入 · FSD 讨论]",
      "版本: v1.0 (fsd-creating)",
      `目标: ${root}（add，parent ${LIBRARY_PRD}）→ fsd/${root}.md`,
      "提交协议: spec-evolution/1",
      `可修改的既有 chunk（required_decisions；这些 id 提交为 modify，其余为 add）: ${JSON.stringify(selected)}`,
      `绑定 bindings: ${JSON.stringify([{
        test_chunk: `${root}:TEST`, kind: "module", child_tests: [], unit_targets: [],
        subjects: [...LIBRARY_REQS.map((s) => `${root}:${s}`)],
        runs: LIBRARY_REQS.map((s) => ({ id: `run_${s}`, scenario_chunk: `${root}:${s}` })),
      }], null, 1)}`,
    ].join("\n");
  const ask = `为 PRD 需求 ${LIBRARY_PRD}:reserve_borrowing（预约借阅）设计，写入既有 FSD 文件 ${root}：`;

  // 文件已写入、core 只圈定了模块 TEST：既有功能块不回显（会被判 not selected），新增的那一块照常输出
  assert.deepEqual(ids(extractFence(workflowReply(turn(facts([`${root}:TEST`]), ask)), "ait-chunk")), [`${root}:reserve_borrowing`, `${root}:TEST`]);
  // 圈定了既有功能块：回显它 + 新增的那一块 + TEST
  const askBoth = `为 PRD 需求 ${LIBRARY_PRD}:reserve_borrowing（预约借阅）、${LIBRARY_PRD}:book_management（图书管理）设计，写入既有 FSD 文件 ${root}：`;
  assert.deepEqual(
    ids(extractFence(workflowReply(turn(facts([`${root}:TEST`, `${root}:book_management`]), askBoth)), "ait-chunk")),
    [`${root}:reserve_borrowing`, `${root}:book_management`, `${root}:TEST`],
  );
});

test("chunk ids use only [A-Za-z0-9_] split names (core ID_PATTERN rejects '-')", () => {
  const root = "[PRD]-ait_project";
  for (const layer of ["prd", "fsd", "tdd"]) {
    const body = extractFence(workflowReply(turn([`[AIT 上下文注入 · ${layer.toUpperCase()} 讨论]`, "版本: v1", `目标: ${root}（add）→ docs/${layer}/…`].join("\n"))), "ait-chunk");
    for (const [, id] of body.matchAll(/<!-- @id:([^\s]+) -->/g)) {
      assert.match(id, /^\[(PRD|FSD|TDD)\]-[a-z0-9_]+(-[a-z0-9_]+)*(:[A-Za-z0-9_]+)?$/, `${layer}: ${id}`);
    }
  }
});

test("a commit rejection (no context injected) still yields a corrected draft", () => {
  const feedback = "[AIT 校验失败 · CHUNK_PARSE_ERROR] 非法 chunk id: [PRD]-ait_project:requirement-1\n请根据上述错误修正草稿，并重新输出完整草稿。";
  const body = extractFence(workflowReply(feedback), "ait-chunk");
  assert.ok(body, "recovered draft");
  assert.ok(body.includes("<!-- @id:[PRD]-ait_project -->"));
  assert.ok(body.includes(":borrow_management -->"));
});

test("an FSD turn whose ask names a PRD requirement designs one feature deriving from it", () => {
  const ask = "为 PRD 需求 [PRD]-demo:requirement_one（需求一）设计，写入既有 FSD 文件 [FSD]-demo";
  const body = draft(turn(context("fsd", "v1.0 (prd-confirm)", "[FSD]-demo（modify）", "## 关联: [PRD]-demo:audit"), ask));
  // 只设计提问点名的需求；背景里点到的其它需求不动
  assert.deepEqual(ids(body), ["[FSD]-demo", "[FSD]-demo:requirement_one"]);
  assert.match(body, /```yaml\nderives: \["\[PRD\]-demo:requirement_one"\]\n```/);
  // the declaration belongs to the feature split, not the root
  assert.ok(body.indexOf("derives:") > body.indexOf(":requirement_one -->"));
});

test("a Decompose child FSD keeps the generic skeleton", () => {
  const body = extractFence(
    workflowReply(turn(["[AIT 上下文注入 · FSD 讨论]", "版本: v1.0 (fsd-creating)", "目标: [FSD]-library-book（add，parent [FSD]-library-book_management:book_management）→ docs/fsd/…"].join("\n"))),
    "ait-chunk",
  );
  assert.ok(body.includes("<!-- @id:[FSD]-library-book:feature_one -->"));
  assert.equal(body.match(/<!-- @id:[^\s]+:TEST -->/g)?.length, 1);
});

test("a TDD discussion turn declares a target_file derived from its root id", () => {
  const reply = workflowReply(turn(["[AIT 上下文注入 · TDD 讨论]", "版本: v1.0 (fsd-confirm)", "目标: [TDD]-demo（add，parent [FSD]-demo:feature-one）→ docs/tdd/…"].join("\n")));
  const body = extractFence(reply, "ait-chunk");
  assert.match(body, /```yaml\ntarget_file: src\/generated\/demo\.py\n```/);
  assert.ok(body.includes("<!-- @id:[TDD]-demo -->"));
});

test("two TDD roots never share a target_file", () => {
  const one = extractFence(workflowReply(turn(["[AIT 上下文注入 · TDD 讨论]", "版本: v1", "目标: [TDD]-alpha（add）→ docs/tdd/…"].join("\n"))), "ait-chunk");
  const two = extractFence(workflowReply(turn(["[AIT 上下文注入 · TDD 讨论]", "版本: v1", "目标: [TDD]-beta（add）→ docs/tdd/…"].join("\n"))), "ait-chunk");
  const file = (body) => /target_file:\s*(\S+)/.exec(body)?.[1];
  assert.ok(file(one) && file(two));
  assert.notEqual(file(one), file(two));
});

test("a codegen turn returns a code fence for the target_file", () => {
  const reply = workflowReply(
    turn(["[AIT 上下文注入 · codegen]", "版本: v1", "TDD: [TDD]-demo → target_file: src/generated/demo.py", "", "<bundle sha256 已校验通过，完整注入>"].join("\n")),
  );
  const code = extractFence(reply, "code");
  assert.ok(code && code.includes("def main()"), "python target gets python code");
});

test("no context keeps the legacy 收到 reply; DRAFT still wins over context", () => {
  assert.match(defaultReply("你好"), /^收到：你好/);
  const reply = defaultReply(turn(prdContext, "DRAFT please"));
  assert.ok(extractFence(reply, "ait-chunk").includes("[PRD]-demo"), "DRAFT branch unchanged");
});
