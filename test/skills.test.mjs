import assert from "node:assert/strict";
import { test } from "node:test";

import { SKILLS, resolveSkills, skillText } from "../src/skills/index.mjs";
import { parseInput, toIntent } from "../src/orchestrator/command-parser.mjs";
import { CONTEXT_MARK, buildChatSystemPrompt, buildDiscussionContext, buildEvolutionContext, buildSkillContext, splitInjected } from "../src/orchestrator/prompts.mjs";

/** 与 session-service.activateDiscussion 相同的 operation 推导（唯一的 skill 判定依据）。 */
function intentOf(raw) {
  const parsed = parseInput(raw);
  assert.equal(parsed.type, "command");
  const it = toIntent(parsed.tokens);
  assert.equal(it.type, "discussion");
  return { ...it, operation: it.layer === "fsd" && typeof it.parent === "string" && it.parent.startsWith("[FSD]") ? "decompose" : "create" };
}

test("ait-fsd-decompose：按 intent.operation 注入，手输与主图表单装配命中同一注入点", () => {
  const typed = intentOf('/ait fsd decompose [FSD]-borrow:lending [FSD]-lending-team "组织：借阅组"');
  assert.deepEqual(resolveSkills(typed), ["ait-fsd-decompose"]);
  // 主图表单装配出的文本（服务端模板 + --version）与手输同形：解析出相同 layer/parent/chunkId/text
  const gui = intentOf('/ait fsd decompose [FSD]-borrow:lending [FSD]-lending-team --version v0.4 "组织：借阅组"');
  assert.deepEqual([gui.layer, gui.parent, gui.chunkId, gui.text], [typed.layer, typed.parent, typed.chunkId, typed.text]);
  assert.deepEqual(resolveSkills(gui), ["ait-fsd-decompose"]);

  // 其它讨论不注入（fsd create 带 PRD parent 是派生物，不是 decompose）
  assert.deepEqual(resolveSkills(intentOf('/ait fsd create [FSD]-x --parent [PRD]-y "设计"')), []);
  assert.deepEqual(resolveSkills(intentOf('/ait tdd create [TDD]-x --parent [FSD]-y "设计"')), []);
  assert.deepEqual(resolveSkills(intentOf('/ait prd create [PRD]-x "需求"')), []);
  assert.deepEqual(resolveSkills(null), []);
  assert.deepEqual(resolveSkills({ operation: "create" }), []);
});

test("skill 正文：组织架构拆分与 FSD tree 指引；注入块带标记且不含 context_token", () => {
  assert.equal(SKILLS["ait-fsd-decompose"], "fsd-decompose.md");
  const text = skillText("ait-fsd-decompose");
  assert.ok(text && text.length > 200, "skill 正文可读");
  for (const needle of [/组织架构/, /团队 \/ 小组/, /职责边界/, /FSD tree|对照表/, /child_tests/, /ait-chunk/]) {
    assert.match(text, needle);
  }
  assert.equal(skillText("not-a-skill"), null);

  const block = buildSkillContext(["ait-fsd-decompose"]);
  assert.match(block, /^\[AIT skill · ait-fsd-decompose\]/);
  assert.doesNotMatch(block, /context_token/);
  assert.equal(buildSkillContext([]), "");
  assert.equal(buildSkillContext(["not-a-skill"]), "");

  // 系统提示声明 skill 块优先级（模型能识别注入块）
  assert.match(buildChatSystemPrompt(), /\[AIT skill/);

  // 与 ait-core 层门禁一致：FSD 每个 chunk 须含 "### 对外接口"，该要求只注入 FSD 讨论
  assert.match(buildChatSystemPrompt(), /### 对外接口/);
  const evolutionContext = (layer) => buildEvolutionContext({ version: "v1.0", layer, target: `[${layer.toUpperCase()}]-x`, action: "add", parent: "[PRD]-y", bundle: { evolution: {} } });
  assert.match(evolutionContext("fsd"), /### 对外接口/);
  assert.doesNotMatch(evolutionContext("prd"), /### 对外接口/);
  assert.doesNotMatch(evolutionContext("tdd"), /### 对外接口/);

  // 讨论上下文块尾部附 skill 块，整体仍以 CONTEXT_MARK 开头 → 历史视图折叠为一行注入摘要
  const ctx = buildDiscussionContext({ version: "v1.0", phase: "fsd-creating", layer: "fsd", target: "[FSD]-lending-team", action: "add", parent: "[FSD]-borrow:lending", background: {} });
  assert.ok(ctx.startsWith(CONTEXT_MARK));
  const merged = `${ctx}\n\n${block}`;
  const split = splitInjected(`${merged}\n\n[用户消息]\n按借阅组拆分`);
  assert.equal(split.text, "按借阅组拆分");
  assert.match(split.injected, /^\[AIT 上下文注入/);
  assert.doesNotMatch(split.injected, /context_token/);
});
