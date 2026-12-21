/**
 * prompts.mjs — every text the orchestrator sends to an LLM (moved from the
 * former ait-web chat-service and generalized for multi-task chat sessions).
 *
 * A chat session has ONE fixed system prompt (rules). Task context —
 * discussion background or a verified codegen bundle — is injected as a
 * marked block in front of the next user message, so one session can run
 * several `/ait … create` tasks while keeping its conversation:
 *
 *   [AIT 上下文注入 · <kind>]
 *   …context…
 *   [用户消息]
 *   …user text…
 *
 * History rendering collapses that block (`splitInjected`).
 */
import { DECISIONS_FENCE, EVOLUTION_PROTOCOL } from "../core/evolution.mjs";
import { resolveSkills, skillText } from "../skills/index.mjs";

export const MAX_BODY_BUDGET = 24_000; // chars of chunk bodies injected per discussion
export const MAX_BUNDLE_BUDGET = 200_000; // chars of a codegen bundle injected per session
export const DRAFT_FENCE = "ait-chunk";
export const CODE_FENCE = "code";
export const CONTEXT_MARK = "[AIT 上下文注入";
export const USER_MARK = "[用户消息]";
export const SKILL_MARK = "[AIT skill";
const F4 = "````";
/** ait-core 层门禁识别的对外接口小节标题（validator.ts readIndexedInterface：三级、文字逐字一致）。 */
export const INTERFACE_HEADING = "### 对外接口";

/**
 * plan1 第九版本：skill 注入块（如 ait-fsd-decompose）。
 * 作为讨论上下文块的尾部附在 [用户消息] 之前——模型可见，历史视图仍折叠为一行注入摘要。
 * @param {string[]} names skill 名列表（resolveSkills(intent) 的结果）
 */
export function buildSkillContext(names) {
  const list = Array.isArray(names) ? names : [];
  const blocks = [];
  for (const name of list) {
    const body = skillText(name);
    if (typeof body === "string" && body.trim()) blocks.push(`${SKILL_MARK} · ${name}]\n${body.trim()}`);
  }
  return blocks.join("\n\n");
}

/**
 * Parse core's discussion background (model-manager.ts:1123) into sections:
 *   {preamble, sections: [{kind: "目标"|"关联", id, body}]}
 */
export function parseBackground(background) {
  const text = typeof background === "string" ? background : "";
  const lines = text.split("\n");
  const preamble = [];
  const sections = [];
  let current = null;
  for (const line of lines) {
    const m = /^## (目标|关联): (.+)$/.exec(line.trim());
    if (m) {
      current = { kind: m[1], id: m[2], body: [] };
      sections.push(current);
      continue;
    }
    if (current) current.body.push(line);
    else preamble.push(line);
  }
  for (const s of sections) s.body = s.body.join("\n").replace(/^\n+|\n+$/g, "");
  return { preamble: preamble.join("\n").trim(), sections };
}

/** keep ids/headings full, cut section bodies to the budget */
export function trimBackground(bundle) {
  const trimmed = { ...bundle };
  const { preamble, sections } = parseBackground(bundle.background);
  let budget = MAX_BODY_BUDGET;
  const parts = [];
  if (preamble) parts.push(preamble);
  for (const s of sections) {
    const cap = Math.min(s.body.length, Math.max(0, budget));
    budget -= cap;
    parts.push(`## ${s.kind}: ${s.id}`, s.body.length > cap ? s.body.slice(0, cap) + "\n…（截断）" : s.body);
  }
  trimmed.background = parts.join("\n");
  delete trimmed.context_token; // the token never reaches the model
  return trimmed;
}

export function summarizeBackground(bundle) {
  const { sections } = parseBackground(bundle.background);
  const pick = (s) => ({ id: s.id, kind: s.kind });
  return {
    mode: bundle.mode,
    layer: bundle.layer,
    target: bundle.id,
    anchors: sections.filter((s) => s.kind === "目标").map(pick),
    related: sections.filter((s) => s.kind === "关联").map(pick),
  };
}

export function buildChatSystemPrompt() {
  return `你是 AIT（chunk 级规格版本控制）流水线的协作助手，运行在 ait-agent 中。

规则:
- 你只有只读工具（读取 / 搜索 / 列目录），不得写任何文件、不得执行命令，且只能读取当前项目目录内的文件（项目外路径一律禁止）。所有写入都由系统在门禁后执行：chunk 写入由用户在控制台确认，codegen 代码由系统直接写入交付声明的 target_file。
- 用户消息前可能附带 "${CONTEXT_MARK} · …]" 块：那是系统为当前任务注入的讨论背景或 codegen bundle，以最近一次注入为准。
- 注入块尾部若出现 "${SKILL_MARK} · <name>]" 块：该 skill 的规则在本轮优先于通用讨论要点执行（例如 ait-fsd-decompose：先提示用户按组织架构拆分，再给出「组织结构 → FSD tree」对照表）。
- chunk 格式（new-model-format）: 每个块以 <!-- @id:... --> 注释开头。
- PRD 需求 chunk 必须含 "**用户故事:** 作为…我希望…以便…" 与 "#### 验收标准" 小节（至少一条 WHEN/IF … THEN 系统 SHALL …）；PRD 根 chunk 写概述/范围（含+不含）/目标。新诉求优先作为既有需求 chunk 的新验收标准（modify），确需新增时说明理由。
- FSD 文件 = root + N 功能 split + 恰 1 个 :TEST；功能 split 含能力契约（provide-only，只写对外提供什么）。
- FSD 文件里的每个 chunk（root、每个功能 split、:TEST）都必须恰好含一个 "${INTERFACE_HEADING}" 小节：三级标题、标题文字逐字为"对外接口"（"对外提供的接口"等变体无效）、位于代码围栏之外、标题下有非空正文（命令/函数签名、输入、输出、稳定错误码、副作用）。任一 chunk 缺失，ait-core 会以 INTERFACE_MISSING 拒绝整份草稿。
- :TEST 正文须含可验证的验收条目（编号或 "- " 列表，带 WHEN/THEN/SHALL 等字样），否则被 TEST_INVALID 拒绝。
- TDD 根 chunk 含 \`\`\`yaml target_file: …\`\`\` 块。
- 两个 doc root：基线在 project-docs/docs/，开发版本工作副本在 project-docs/versions/<version>/ ——判断 chunk 是否已存在必须看两处。
- 讨论任务必须收敛：本轮最多用 6 次只读工具核查现状，核查后必须在同一轮用中文给出结论——要么列出需要用户澄清的问题，要么产出 ait-chunk 草稿。发现规格冲突、信息不足或需求过于简略时，立即在回复里说明并停下来提问，禁止反复查文件、禁止只输出工具调用。
- 全程用中文回复（chunk id、路径、代码、yaml 等专有内容保持原文）。
- 讨论任务收敛、产出 chunk 草稿时：把完整 chunk markdown 放入唯一一个外层 4 反引号围栏 ${F4}${DRAFT_FENCE} … ${F4}（内部可含普通 3 反引号代码块；可含多个 chunk，按文件内顺序；根 chunk 只带自身正文，其余只放本次新增或变化的 chunk），围栏外只写简短说明。
- codegen 任务：依据 bundle 内的 TDD 规格与现状代码，把 target_file 的**完整最终文件内容**放入唯一一个外层 4 反引号围栏 ${F4}${CODE_FENCE} … ${F4}，围栏外只写简短修改说明。围栏内容会被系统原样写入 target_file（项目根下、project-docs 的同级）：所以必须给出可直接覆盖落盘的整份文件，不要写 diff、不要省略未改动部分、不要在围栏里放说明文字。
- 冻结/合入（confirm / merge / revert）是用户在控制台确认后执行的操作，你只能建议，不能代为执行。`;
}

export function buildDiscussionContext({ version, phase, layer, target, action, parent, background }) {
  return `${CONTEXT_MARK} · ${layer.toUpperCase()} 讨论]
版本: ${version} (${phase ?? "—"})
目标: ${target}（${action}${parent ? `，parent ${parent}` : ""}）→ docs/${layer}/…
讨论背景（prepare_discussion，正文可能截断）:
${JSON.stringify(background)}`;
}

export function buildCodegenContext({ version, tdd, targetFile, bundle, truncatedAt }) {
  const integrity = truncatedAt
    ? `<bundle sha256 已校验通过；注入时截断至 ${truncatedAt} 字符，超出部分需要时用读取工具查看 target_file 与相关文件>`
    : "<bundle sha256 已校验通过，完整注入>";
  return `${CONTEXT_MARK} · codegen]
版本: ${version}
TDD: ${tdd} → target_file: ${targetFile}

以下是 \`ait codegen prepare\` 生成的 bundle（含 TDD 规格、上溯 PRD/FSD 上下文与 target_file 当前代码）：

${integrity}
${bundle}
</bundle>`;
}

/** Default first turn after a slash-started discussion without intent text. */
export const DEFAULT_DISCUSSION_ASK = "请基于讨论背景概述现状，并列出需要我澄清的问题。";
export const DEFAULT_CODEGEN_ASK = "请先说明你计划做的修改点与依据的 TDD 条目，再给出完整代码草稿（code 围栏）。";

/** 把 [{head, body}] 依次拼接；正文共用 MAX_BODY_BUDGET，超出的正文截断。 */
function cutBodies(parts) {
  let budget = MAX_BODY_BUDGET;
  const out = [];
  for (const part of parts) {
    const cap = Math.min(part.body.length, Math.max(0, budget));
    budget -= cap;
    out.push(part.head, part.body.length > cap ? `${part.body.slice(0, cap)}\n…（截断）` : part.body);
  }
  return out.join("\n");
}

/** 空数组 / undefined 不渲染，避免给模型一堆无信息量的 `[]`。 */
const jsonOrEmpty = (value) => (value === undefined || (Array.isArray(value) && value.length === 0) ? "" : JSON.stringify(value, null, 1));

/**
 * spec-evolution/1 讨论的注入块。analyze 返回的 `background` 是各来源正文的
 * 无标注拼接，这里改用 `evolution.sources` 逐来源带标注呈现（同一批正文），
 * 再附上做决定所需的事实与本协议的产出格式——两段围栏的装配规则见
 * core/evolution.mjs。
 */
export function buildEvolutionContext({ version, phase, layer, target, action, parent, bundle }) {
  const evolution = bundle?.evolution ?? {};
  const file = evolution.scope?.file ?? `${layer}/${target}.md`;
  const sources = Array.isArray(evolution.sources) ? evolution.sources : [];
  const upstream = Array.isArray(evolution.upstream_changes) ? evolution.upstream_changes : [];
  // background 里不属于 sources 的补充段（TDD 的现行测试文件、迁移版本的原制品来源）
  const background = typeof bundle?.background === "string" ? bundle.background : "";
  const extras = [...background.matchAll(/\n\n## (?:现行测试文件|原制品来源)\n/g)].map((m) => m.index + 2);
  const supplement = extras.length ? background.slice(Math.min(...extras)) : "";

  const bodies = cutBodies([
    ...sources.map((s) => ({
      head: `### ${s.id} · ${s.file} · ${s.view ?? "-"} · ${(s.roles ?? []).join(",")}`,
      body: String(s.content ?? ""),
    })),
    ...upstream.map((c) => ({
      head: `### 已确认变更 · 来源 ${c.source_id}（影响 [${(c.target_ids ?? []).join(", ")}]；${(c.reasons ?? []).join("；")}）`,
      body: `变更前:\n${c.before ?? "（无）"}\n\n变更后:\n${c.after ?? "（无）"}`,
    })),
    ...(supplement ? [{ head: "### 补充来源", body: supplement }] : []),
  ]);
  const required = (evolution.required_decisions ?? []).map((d) => d.id);
  const request = typeof evolution.original_request === "string" ? evolution.original_request : "";
  const artifacts = evolution.bindings?.artifacts;
  const tests = evolution.bindings?.tests;
  const bindings = [artifacts, tests].filter((v) => Array.isArray(v) && v.length).flat();

  return `${CONTEXT_MARK} · ${layer.toUpperCase()} 讨论]
版本: ${version} (${phase ?? "—"})
目标: ${target}（${action}${parent ? `，parent ${parent}` : ""}）→ ${file}
提交协议: ${EVOLUTION_PROTOCOL}

${layer === "prd" ? "本版本 PRD 的原始诉求（完整原话，apply 时逐字回传）" : "本轮诉求（继承自已确认的 PRD）"}:
${request}

讨论来源（analyze 的完整正文，过长截断）:
${bodies}

可修改的既有 chunk（required_decisions；这些 id 提交为 modify，其余为 add）: ${required.length ? JSON.stringify(required) : "（无——目标文件尚未创建）"}
现行关系 relations: ${jsonOrEmpty(evolution.relations) || "无"}
待办 pending: ${jsonOrEmpty(evolution.pending) || "无"}
绑定 bindings: ${jsonOrEmpty(bindings) || "无"}
对外接口 interfaces: ${jsonOrEmpty(evolution.interfaces) || "无"}
依赖声明 dependency_uses: ${jsonOrEmpty(evolution.dependency_uses) || "无"}
本次必须更新的上层 TEST（required_test_targets）: ${jsonOrEmpty(evolution.required_test_targets) || "无"}
source_revision: ${evolution.source_revision ?? "-"}

产出格式（本协议的写入规则，覆盖系统提示里"根 chunk 只带自身正文"与"TDD 根 chunk 手写 target_file"两条）:
- 只产出本次新增或修改的 chunk，未改的 chunk 一律省略（AIT 继承其现行正文）；确认无需变更时只给结论，不给围栏。
- 先给一个 ${F4}${DRAFT_FENCE} 围栏：这些 chunk 的完整 Markdown，按文件内顺序；每个 chunk 以 <!-- @id:<id> --> 标记行开头（@id: 后不要空格），子块 id 形如 <根>:<名>，<名>只用字母数字下划线；content 里不写 derives / target_file 等关系，它们由 graph 提交。
${layer === "fsd" ? `- FSD 层硬性要求：文件里每个 chunk（根、每个功能块、:TEST）都必须恰好含一个 \`${INTERFACE_HEADING}\` 小节——三级标题、标题文字逐字一致（"对外提供的接口"等变体无效）、在代码围栏之外、标题下写非空契约（签名 / 输入 / 输出 / 错误码 / 副作用）。任一块缺失，ait-core 会以 INTERFACE_MISSING 拒绝整份草稿。graph.interfaces.set 声明的导出符号必须出现在所属块的该小节里。
- FSD 落盘阶段出现 severity 为 warning 的 SPEC_PENDING（功能块尚无 TDD）属正常，留待后续 tdd create 补齐，不要为此改动。` : ""}
- 紧随其后给一个 ${F4}${DECISIONS_FENCE} 围栏（JSON）：{"decisions":[…],"graph":{…}}。
  decisions 每项 {"id","reason"}；新增块再加 "after_chunk"（同文件中紧邻其前的 chunk id，文件首位为 null）、"containing_chunk"（所在外层 chunk，文件根为 null）、"role"（root | responsibility | test，:TEST 块为 test）。
  graph 按 ait-core GraphChanges 提交真实图差异，无差异的数组给 []：{"nodes":{"set":[],"remove":[]},"add":[],"remove":[],"artifacts":{"set":[],"remove":[]},"tests":{"set":[],"remove":[]},"interfaces":{"set":[],"remove":[]},"uses":{"set":[],"remove":[]}}。
  - 结构边：新建目标文件且本任务带 parent 时，系统自动补 <PRD 根>→<FSD 根> 的 derives / <FSD 叶子功能块>→<TDD 根> 的 details / <FSD split>→<子 FSD 根> 的 decomposes，无需重复提交。
  - 模块 TEST（FSD 文件的 :TEST 块）：artifacts.set 提交 {owner_chunk:<TEST id>, target_file}；tests.set 提交 {test_chunk:<TEST id>, kind:"module", subjects:[本文件全部 responsibility 块的 id], child_tests:[], unit_targets:[], test_tdd_roots:[], runs:[{id, scenario_chunk:<本文件某个 responsibility 块 id>}]}（runs 至少一条）。
  - 「绑定 bindings」里本模块 TEST 的覆盖记录 child_tests 非空，说明该模块已拆出子模块：这类模块不得新增功能块（ait-core 会拒绝没有子模块的新功能块），新需求并入既有功能块，只提交 modify；随后用 fsd decompose 逐个重新确认受波及的子模块。
  - TDD 根与单测：普通根与 role 为 test 的单测块各自以 artifacts.set 的 {owner_chunk, target_file} 绑定不同的目标文件；tests.set 提交 {test_chunk:<单测块 id>, kind:"unit", subjects:[<TDD 根 id>], child_tests:[], unit_targets:[], test_tdd_roots:[], runs:[{id, scenario_chunk:null}]}。
  - run 的 id 在整个项目内必须唯一（全局查重），建议带上所属 chunk 的名字；scenario_chunk 是同文件里的块或 null。
  - 新增 TDD 或拆出子 FSD 都会改变上层模块 TEST 的覆盖：上层模块 TEST 即父块所在文件的 :TEST 块（「本次必须更新的上层 TEST」会列出它）。从「绑定 bindings」取它现行的覆盖记录，只把其中一个集合换成「现有值 + 本次新增的 TEST 块 id」后提交到 tests.set——新增 TDD 改 unit_targets，拆出子 FSD 改 child_tests；不加会被 TEST_COVERAGE_INVALID 拒绝。
  - 该集合里已经包含本次的 TEST 块时（重新确认存量设计、覆盖记录无需变化），不要重提这条记录——原样重提会被判为超出本次讨论范围；此时 graph 给全空数组即可。
  - 不需要改正文时可以不输出 ait-chunk 围栏，只给 ait-decisions：graph 带真实差异是「仅图变化」提交；decisions 为空且 graph 各数组为空是「完整空差异」提交（用于完成一次确认，例如在新版本里重新确认存量设计）。
- 围栏外只写简短说明；提交被 ait-core 拒绝时，系统会把 issues 原样回给你，按 issues 修正后重出这两段围栏。`;
}

export function composeTurn(contextBlock, text, refs = []) {
  const refBlock = Array.isArray(refs) && refs.length
    ? `\n\n[本轮携带引用]\n${refs.filter((r) => typeof r === "string").map((r) => `- ${r}`).join("\n")}`
    : "";
  const body = `${text}${refBlock}`;
  return contextBlock ? `${contextBlock}\n\n${USER_MARK}\n${body}` : body;
}

/** History view: collapse an injected context block to its header line. */
export function splitInjected(text) {
  if (typeof text !== "string" || !text.startsWith(CONTEXT_MARK)) return { injected: null, text };
  const header = text.slice(0, text.indexOf("\n") >= 0 ? text.indexOf("\n") : text.length);
  const i = text.indexOf(`\n${USER_MARK}\n`);
  return { injected: header, text: i >= 0 ? text.slice(i + USER_MARK.length + 2) : "" };
}
