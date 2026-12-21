/**
 * fake adapter — deterministic in-memory LlmAdapter for tests and local
 * wiring without any LLM. History lives only in this process.
 *
 * Reply script (per turn): two text deltas + done. A turn whose user text
 * contains "DRAFT" answers with a 4-backtick ait-chunk fence (nested ```yaml);
 * "CODE" answers with a code fence. A turn that carries an injected AIT task
 * context ("[AIT 上下文注入 · …]") but no keyword answers with a draft that
 * matches that task (PRD/FSD/TDD discussion or codegen) — see workflowReply.
 * PRD discussions and FSD discussions anchored on a PRD answer with the
 * library-management mock scenario (LIBRARY); TDD, Decompose children and
 * FSD turns that name no PRD requirement keep the generic skeleton.
 * spec-evolution/1 projects (the injected block carries "提交协议"): the same
 * mock scenarios are emitted in the new protocol's shape — chunk bodies WITHOUT
 * derives/target_file yaml (those live in the graph) followed by an
 * ````ait-decisions fence carrying the GraphChanges (artifact bindings, module /
 * unit TEST coverage, including the parent module TEST a new TDD must re-cover).
 * Env knobs: FAKE_ADAPTER_DELAY_MS (pause between deltas),
 * FAKE_ADAPTER_PROBE_FAIL=1.
 */
import crypto from "node:crypto";

import { sessionNotFound } from "./adapter.mjs";

const USER_MARK = "[用户消息]\n";
/** Same literal as orchestrator/prompts.mjs CONTEXT_MARK — adapters must not
 * import the orchestrator (layering), so the block is re-read here. */
const CONTEXT_MARK = "[AIT 上下文注入";

function userPart(text) {
  const i = text.lastIndexOf(USER_MARK);
  return i >= 0 ? text.slice(i + USER_MARK.length) : text;
}

/**
 * Parse the task context injected in front of the user turn:
 *
 *   [AIT 上下文注入 · PRD 讨论]
 *   版本: v1 (empty)
 *   目标: [PRD]-demo（add，parent …）→ docs/prd/…
 *
 *   [AIT 上下文注入 · codegen]
 *   版本: v1
 *   TDD: [TDD]-demo → target_file: src/a.py
 *
 * @returns {null | {task: "discussion"|"codegen", layer: string, version: string|null,
 *                   target?: string, action?: string, parent?: string|null, targetFile?: string}}
 */
export function parseContext(text) {
  const s = typeof text === "string" ? text : "";
  const at = s.lastIndexOf(CONTEXT_MARK);
  if (at < 0) return null;
  const end = s.indexOf(`\n${USER_MARK}`, at);
  const block = s.slice(at, end < 0 ? undefined : end);
  const header = block.split("\n", 1)[0] ?? "";
  const version = /^版本:\s*(\S+)/m.exec(block)?.[1] ?? null;
  if (/·\s*codegen\b/i.test(header)) {
    const m = /^TDD:\s*([^\s→]+)\s*→\s*target_file:\s*(\S+)/m.exec(block);
    return m ? { task: "codegen", layer: "codegen", version, target: m[1], targetFile: m[2] } : null;
  }
  const layer = /·\s*(PRD|FSD|TDD)\s*讨论/i.exec(header)?.[1]?.toLowerCase();
  if (!layer) return null;
  const m = /^目标:\s*([^\s（]+)（(add|modify)(?:，parent ([^\s）]+))?/m.exec(block);
  if (!m) return null;
  const protocol = /^提交协议:\s*(\S+)/m.exec(block)?.[1] ?? null;
  return { task: "discussion", layer, version, target: m[1], action: m[2], parent: m[3] ?? null, protocol, block };
}

/** PRD requirement ids named by the turn (the FSD launcher's ask lists them) —
 * only `root:split` ids, never the PRD root. Root ids may be hyphenated
 * (`[PRD]-blank-test-mock`), split names use `[A-Za-z0-9_]` only. */
function prdRequirementsIn(text) {
  const ids = new Set();
  for (const m of String(text).matchAll(/\[PRD\]-[a-z0-9_]+(?:-[a-z0-9_]+)*(?::[A-Za-z0-9_]+)?/gi)) {
    if (m[0].includes(":")) ids.add(m[0]);
  }
  return [...ids];
}

/** file slug derived from a chunk id (unique per root, so target_file is too) */
function slugOf(chunkId) {
  return (
    String(chunkId)
      .replace(/^\[(PRD|FSD|TDD)\]-/i, "")
      .replace(/[^a-z0-9]+/gi, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase() || "item"
  );
}

// ── 图书馆管理系统 mock 场景（plan1「mock 测试」）────────────────────────────
// 两个场景由讨论上下文的 action 区分，都以图书馆管理系统为例：
//   init 流程（add）                PRD 草稿 = 根 + 3 个需求 chunk；
//                                   FSD 草稿 = 根 + 4 个功能 chunk + 恰 1 个 :TEST
//   基于 baseline 的新版本（modify）  每轮迭代 PRD 新增 1 个、修改 1 个需求 chunk，
//                                   FSD 同步新增 1 个、修改 1 个功能 chunk
// 第 n 轮迭代用哪条扩展需求由版本号决定（v2 为第 1 轮），同一版本内重出草稿结果稳定。
// FSD 只承接讨论轮里点名的 PRD 需求：add 时讨论背景会列出整份 PRD 的需求（init 因此
// 得到 3 + 1 个功能）；modify 时只设计提问点名的需求——编排器按「未覆盖 → 新增」
// 「受波及 → 修改」逐条发令，每条命令对应恰好一个 FSD chunk。点名的是本轮迭代新增的
// 需求时，同轮带上被修改需求的功能（一次讨论给齐新增 1 个 + 修改 1 个）。

const LIBRARY = {
  /** init 的 3 个需求 chunk；每个需求恰由一个同名 FSD 功能 chunk 承接 */
  base: [
    {
      id: "book_management",
      title: "图书管理",
      story: "作为图书管理员，我希望维护书目与馆藏副本，以便读者能查到可借的图书。",
      accept: [
        "WHEN 管理员录入一本新书 THEN 系统 SHALL 生成唯一馆藏号并登记入库。",
        "IF 书目缺少书名或 ISBN THEN 系统 SHALL 拒绝入库并提示缺失字段。",
      ],
      fsd: { desc: "维护书目、馆藏副本与在馆状态。", provide: "书目与馆藏的增删改查。", api: "addBook / updateBook / listCopies", reverse: "不负责借阅规则（归属 borrow_management）。" },
    },
    {
      id: "borrow_management",
      title: "借阅管理",
      story: "作为读者，我希望借阅和归还馆藏图书，以便按期使用图书。",
      accept: [
        "WHEN 读者借阅一本在馆图书 THEN 系统 SHALL 登记借阅记录并把馆藏状态置为借出。",
        "WHEN 读者归还图书 THEN 系统 SHALL 结清借阅记录并把馆藏状态置为在馆。",
      ],
      fsd: { desc: "处理借阅、归还与借期规则。", provide: "发起借阅、归还并计算逾期天数。", api: "checkout / returnBook", reverse: "不负责读者档案（归属 reader_management）。" },
      /** 迭代中修改该需求的落点：PRD 追加一条验收标准，FSD 功能描述追加说明 */
      update: { prd: "WHEN 借阅数量达到读者可借上限 THEN 系统 SHALL 拒绝借阅并提示上限。", fsd: "新增可借数量上限校验" },
    },
    {
      id: "reader_management",
      title: "读者管理",
      story: "作为图书管理员，我希望维护读者档案，以便控制借阅资格。",
      accept: [
        "WHEN 管理员登记一名新读者 THEN 系统 SHALL 生成唯一读者号并保存联系信息。",
        "IF 读者有未结清罚款 THEN 系统 SHALL 拒绝其新增借阅。",
      ],
      fsd: { desc: "维护读者档案与借阅资格。", provide: "登记读者、冻结与恢复借阅资格。", api: "registerReader / setEligibility", reverse: "不负责借阅记录（归属 borrow_management）。" },
      update: { prd: "WHEN 读者被注销 THEN 系统 SHALL 归档其档案并保留借阅历史。", fsd: "支持注销归档" },
    },
  ],
  /** 第 4 个 FSD chunk：目录检索，承接「图书管理」 */
  search: { id: "catalog_search", title: "目录检索", fsd: { desc: "按书名、作者、ISBN 检索在馆图书。", provide: "关键词检索与结果排序。", api: "searchCatalog", reverse: "不负责书目维护（归属 book_management）。" } },
  /** 每轮迭代新增的需求，按轮次顺位取用 */
  extensions: [
    {
      id: "reserve_borrowing",
      title: "预约借阅",
      story: "作为读者，我希望预约已借出的图书，以便归还后优先借到。",
      accept: [
        "WHEN 读者预约一本借出中的图书 THEN 系统 SHALL 登记预约并按先后顺序排队。",
        "IF 被预约的图书已全部在馆 THEN 系统 SHALL 提示读者直接借阅。",
      ],
      fsd: { desc: "登记预约，并在图书归还时通知排在首位的预约读者。", provide: "创建、取消预约与到书通知。", api: "reserve / cancelReservation", reverse: "不负责借还登记（归属 borrow_management）。" },
    },
    {
      id: "overdue_fine",
      title: "逾期罚款",
      story: "作为图书管理员，我希望系统自动计算逾期罚款，以便读者结清欠款。",
      accept: [
        "WHEN 归还时已超过借期 THEN 系统 SHALL 按逾期天数计算罚款。",
        "IF 读者有未结清罚款 THEN 系统 SHALL 冻结其借阅资格。",
      ],
      fsd: { desc: "计算、登记与结算逾期罚款。", provide: "罚款计算与结算记录。", api: "calcFine / settleFine", reverse: "不负责借还登记（归属 borrow_management）。" },
    },
    {
      id: "book_recommendation",
      title: "图书推荐",
      story: "作为读者，我希望看到基于借阅历史的图书推荐，以便发现感兴趣的图书。",
      accept: [
        "WHEN 读者查看首页 THEN 系统 SHALL 依据其借阅历史给出推荐。",
        "IF 读者没有借阅历史 THEN 系统 SHALL 给出新书推荐。",
      ],
      fsd: { desc: "基于借阅历史生成个性化推荐。", provide: "推荐列表。", api: "recommend", reverse: "不负责目录检索（归属 catalog_search）。" },
    },
    {
      id: "reader_blacklist",
      title: "读者黑名单",
      story: "作为图书管理员，我希望把违规读者加入黑名单，以便阻止其继续借阅。",
      accept: [
        "WHEN 读者被加入黑名单 THEN 系统 SHALL 拒绝其借阅请求。",
        "IF 黑名单已到期 THEN 系统 SHALL 自动恢复其借阅资格。",
      ],
      fsd: { desc: "维护黑名单，并在到期后自动恢复借阅资格。", provide: "加入、移出黑名单与到期恢复。", api: "blockReader / unblockReader", reverse: "不负责读者档案（归属 reader_management）。" },
    },
  ],
  /** 每轮迭代轮流修改的需求：不含 catalog_search 承接的 book_management，
   *  这样每轮恰好只有 1 个 FSD chunk 受波及 */
  modified: ["borrow_management", "reader_management"],
};

/** 迭代轮次（从 0 起）：主版本号减 2（v2 / v2.0 → 第 0 轮）；没有数字的版本按第 0 轮 */
function iterationOf(version) {
  const major = /^v(\d+)(?:\.|$|\s)/.exec(String(version ?? "").trim())?.[1];
  return major ? Math.max(0, Number(major) - 2) : 0;
}

/** 第 idx 轮迭代：新增哪条扩展需求、修改哪条既有需求。扩展用完一轮后 id 加序号，避免与已合入基线的 chunk 撞 id */
function iteration(idx) {
  const round = Math.floor(idx / LIBRARY.extensions.length);
  const ext = LIBRARY.extensions[idx % LIBRARY.extensions.length];
  const mod = LIBRARY.base.find((r) => r.id === LIBRARY.modified[idx % LIBRARY.modified.length]);
  return { ext: round ? { ...ext, id: `${ext.id}_${round + 1}` } : ext, mod };
}

const baseSuffix = (s) => String(s).replace(/_\d+$/, "");

/** 注入块「可修改的既有 chunk」（spec-evolution/1 的 required_decisions）里属于目标文件的 split 后缀；
 *  没有这一行（旧协议 / 纠错重试轮）→ [] */
function existingSuffixes(ctx) {
  const prefix = `${ctx.target}:`;
  if (typeof ctx?.block !== "string") return [];
  return (jsonAfter(ctx.block, "可修改的既有 chunk") ?? [])
    .filter((id) => typeof id === "string" && id.startsWith(prefix))
    .map((id) => id.slice(prefix.length));
}

/** PRD 迭代草稿用哪一轮：从版本号推出的轮次起，跳过目标 PRD 里已经有本轮扩展需求的轮次——
 *  那一轮的内容已合入基线，再出一次就是零差异（v0.2 / v0.3 这类主版本号不变的小版本都会推出
 *  同一轮）。全部扩展都用过时停在下一轮（id 带序号）。 */
function nextIteration(ctx) {
  const used = new Set(existingSuffixes(ctx).map(baseSuffix));
  let idx = iterationOf(ctx.version);
  for (let n = 0; n < LIBRARY.extensions.length && used.has(baseSuffix(iteration(idx).ext.id)); n++) idx++;
  return iteration(idx);
}

const prdRootChunk = (rootId) => `<!-- @id:${rootId} -->
## 概述

范围：图书馆管理系统（mock 示例）——图书管理、借阅管理、读者管理。
不含：财务结算与供应链采购（归属其它系统）。
目标与度量：读者可自助完成借阅与归还；图书与读者信息可维护、可检索。`;

const prdChunk = (rootId, req, extraAccept = []) => `<!-- @id:${rootId}:${req.id} -->
## ${req.title}

**用户故事:** ${req.story}

#### 验收标准
${[...req.accept, ...extraAccept].map((a, i) => `${i + 1}. ${a}`).join("\n")}`;

/** 需求 split 后缀 → 图书馆数据里的条目（扩展轮回后的 `xxx_2` 取回 `xxx`）；不是本例的需求则 null */
const libraryEntry = (suffix) => [...LIBRARY.base, ...LIBRARY.extensions, LIBRARY.search].find((r) => r.id === suffix.replace(/_\d+$/, "")) ?? null;

/** FSD 功能 chunk（正文 + 能力契约 + derives）；别的 PRD 的需求给通用正文 */
function libraryItem(suffix, prdRoot, derivesFrom = suffix) {
  const known = libraryEntry(suffix);
  return {
    id: suffix,
    title: known?.title ?? suffix,
    ...(known?.fsd ?? { desc: "为 mock 工作流提供一个可被 TDD 细化的能力单元。", provide: "由下游 TDD 声明的目标文件实现。", api: "无外部依赖，只接收内部调用。", reverse: "不负责持久化与权限（归属其他功能域）。" }),
    ...(known?.update ? { update: known.update } : {}),
    derives: [`${prdRoot}:${derivesFrom}`],
  };
}

/** FSD 文件：根（功能域 + 分解视图）+ 功能 split + 可选的 :TEST；annotate 时带迭代落点的功能写上本次迭代的说明 */
function fsdFile(fsdRoot, prdRoot, { features, listing = features, withTest = false, annotate = false }) {
  const split = (f) => `<!-- @id:${fsdRoot}:${f.id} -->
## ${f.title}

功能描述：${f.desc}${annotate && f.update ? `（本次迭代：${f.update.fsd}）` : ""}
能力契约（provide-only）：
提供方式：${f.provide}
接口：${f.api}
反向要求：${f.reverse}

\`\`\`yaml
derives: [${f.derives.map((d) => `"${d}"`).join(", ")}]
\`\`\``;
  return [
    `<!-- @id:${fsdRoot} -->
## 功能域

职责边界：承接 ${prdRoot} 声明的需求；不负责实现细节（归属 TDD 层）。
分解视图：
${listing.map((f) => `- :${f.id} ${f.title}`).join("\n")}${withTest ? "\n- :TEST 集成验收" : ""}`,
    ...features.map(split),
    ...(withTest ? [`<!-- @id:${fsdRoot}:TEST -->\n## 集成验收\n\nWHEN 下游目标文件实现该能力 THEN 集成用例 SHALL 通过。`] : []),
  ].join("\n\n");
}

/**
 * 图书馆 mock 草稿（PRD 讨论，以及点名了 PRD 需求的 FSD 讨论）。
 * @param {{layer: string, target: string, action: string, parent?: string|null, version?: string|null}} ctx
 * @returns {null|{note: string, markdown: string}} null → 该讨论走通用骨架
 */
function libraryDraft(ctx, text) {
  if (ctx.layer === "prd") {
    if (ctx.action === "modify") {
      const { ext, mod } = nextIteration(ctx);
      return {
        note: `图书馆管理系统 · 本次迭代新增 1 个需求 chunk「${ext.title}」、修改 1 个「${mod.title}」`,
        markdown: [prdRootChunk(ctx.target), prdChunk(ctx.target, ext), prdChunk(ctx.target, mod, [mod.update.prd])].join("\n\n"),
      };
    }
    return {
      note: `图书馆管理系统 · ${LIBRARY.base.length} 个需求 chunk`,
      markdown: [prdRootChunk(ctx.target), ...LIBRARY.base.map((r) => prdChunk(ctx.target, r))].join("\n\n"),
    };
  }
  // Decompose 子 FSD（parent 是 FSD split）走通用骨架
  if (ctx.layer !== "fsd" || /^\[FSD\]/.test(ctx.parent ?? "")) return null;
  // add：背景列出整份 PRD 的需求；modify：只设计提问点名的那一条
  const reqIds = prdRequirementsIn(ctx.action === "modify" ? userPart(text) : text);
  const prdRoot = reqIds[0]?.split(":", 1)[0];
  if (!prdRoot) return null;
  const items = [...new Set(reqIds.map((id) => id.slice(prdRoot.length + 1)))].map((suffix) => libraryItem(suffix, prdRoot));
  if (ctx.action === "modify") {
    // 轮次与 PRD 草稿同源：点名了本轮新增的扩展需求（或被修改的需求）就是那一轮；都没点名按版本号
    const named = items.map((i) => baseSuffix(i.id));
    const extIdx = LIBRARY.extensions.findIndex((r) => named.includes(r.id));
    const modIdx = LIBRARY.modified.findIndex((r) => named.includes(r));
    const { ext, mod } = iteration(extIdx >= 0 ? extIdx : modIdx >= 0 ? modIdx : iterationOf(ctx.version));
    // 分解视图列出整份 FSD，正文只重写提问点名的功能
    const features = [...items];
    // 点名的是本轮迭代新增的需求（扩展条目）时，同轮把被修改的那条需求对应的功能一并重设计
    if (items.some((i) => LIBRARY.extensions.includes(libraryEntry(i.id))) && !items.some((i) => i.id === mod.id)) {
      features.push(libraryItem(mod.id, prdRoot));
    }
    const listing = [...LIBRARY.base.map((r) => r.id), LIBRARY.search.id, ext.id].map((suffix) => libraryItem(suffix, prdRoot));
    return { note: `图书馆管理系统 · 重设计 ${features.map((i) => i.title).join("、")}`, markdown: fsdFile(ctx.target, prdRoot, { features, listing, annotate: true }) };
  }
  // init 的 PRD 点全了 3 个需求 → 补上第 4 个功能 chunk「目录检索」（承接图书管理）
  const features = LIBRARY.base.every((r) => reqIds.includes(`${prdRoot}:${r.id}`))
    ? [...items, libraryItem(LIBRARY.search.id, prdRoot, LIBRARY.base[0].id)]
    : items;
  return { note: `图书馆管理系统 · ${features.length} 个功能 chunk`, markdown: fsdFile(ctx.target, prdRoot, { features, withTest: true }) };
}

/** FSD / TDD skeleton — mirrors ait-web logic/templates.ts chunkTemplate
 * so the draft already satisfies the new-model writing contracts.
 * `derivesFrom` (FSD only): PRD requirement ids the feature split carries —
 * declared in-body, because `fsd create --parent` only links the roots. */
function chunkDraft(layer, rootId, derivesFrom = []) {
  if (layer === "fsd") {
    return `<!-- @id:${rootId} -->
## 功能域

职责边界：承接 ${rootId} 声明的能力；不负责实现细节（归属 TDD 层）。
分解视图：
- :feature_one 示例功能
- :TEST 集成验收

<!-- @id:${rootId}:feature_one -->
## 功能一

功能描述：为 mock 工作流提供一个可被 TDD 细化的能力单元。
能力契约（provide-only）：
提供方式：由下游 TDD 声明的目标文件实现。
接口：无外部依赖，只接收内部调用。
反向要求：不负责持久化与权限（归属其他功能域）。
${derivesFrom.length ? `\n\`\`\`yaml\nderives: [${derivesFrom.map((d) => `"${d}"`).join(", ")}]\n\`\`\`\n` : ""}
<!-- @id:${rootId}:TEST -->
## 集成验收

WHEN 下游目标文件实现该能力 THEN 集成用例 SHALL 通过。`;
  }
  const slug = slugOf(rootId);
  return `<!-- @id:${rootId} -->
## ${rootId}

\`\`\`yaml
target_file: src/generated/${slug}.py
\`\`\`

技术栈：Python 3（mock 工作流的最小可运行目标文件）。

文件职责：负责 ${slug} 能力的实现；不负责编排与持久化（反向要求）。

核心实现逻辑：
1. 暴露一个纯函数入口，返回该能力的稳定结果。
2. 不读写文件、不访问网络，便于单测。

单元测试要求：断言入口函数返回预期结果，且不产生副作用。`;
}

/** Minimal runnable code for a codegen target_file (never written by AIT). */
function codeDraft(targetFile) {
  const file = String(targetFile ?? "");
  if (/\.(ts|tsx|js|mjs|cjs)$/i.test(file)) {
    return `export function main(): string {\n  return "mock";\n}\n`;
  }
  if (/\.(py)$/i.test(file)) {
    return `def main() -> str:\n    """mock 目标文件的最小实现。"""\n    return "mock"\n`;
  }
  return `// mock 目标文件的最小实现\n`;
}

/**
 * A commit rejection carries the offending chunk id and no task context is
 * injected for that turn — re-emit a corrected draft so the two-phase loop
 * (draft → commit → validation feedback) can converge instead of stalling.
 */
const VALIDATION_MARK = "AIT 校验失败";
function recoveryContext(text) {
  const s = typeof text === "string" ? text : "";
  if (!s.includes(VALIDATION_MARK)) return null;
  const m = /\[(PRD|FSD|TDD)\]-([a-z0-9_-]+)/.exec(s);
  if (!m) return null;
  return { task: "discussion", layer: m[1].toLowerCase(), version: null, target: `[${m[1]}]-${m[2]}`, action: "modify", parent: null };
}

// ── spec-evolution/1：新协议形状的 mock 草稿 ────────────────────────────────

/** 读注入块里 `<label>: [json]` 的数组（agent 用 JSON.stringify(…, null, 1) 渲染）。 */
function jsonAfter(block, label) {
  const at = block.indexOf(label);
  if (at < 0) return null;
  const start = block.indexOf("[", at);
  if (start < 0 || block.slice(at, start).includes("\n")) return null;
  let depth = 0;
  for (let i = start; i < block.length; i++) {
    const ch = block[i];
    if (ch === '"') i = block.indexOf('"', i + 1);
    else if (ch === "[") depth++;
    else if (ch === "]" && --depth === 0) {
      try {
        return JSON.parse(block.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}

const runOf = (scenario) => ({ id: `run_${scenario.replace(/[^A-Za-z0-9]/g, "_").slice(0, 48)}`, scenario_chunk: scenario });
const coverage = (record) => ({
  test_chunk: record.test_chunk, kind: record.kind, subjects: [...(record.subjects ?? [])], child_tests: [...(record.child_tests ?? [])],
  unit_targets: [...(record.unit_targets ?? [])], test_tdd_roots: [...(record.test_tdd_roots ?? [])],
  runs: (record.runs ?? []).map((r) => ({ id: r.id, scenario_chunk: r.scenario_chunk ?? null })),
});
const moduleCoverageOf = (test, subjects) => ({ test_chunk: test, kind: "module", subjects, child_tests: [], unit_targets: [], test_tdd_roots: [], runs: subjects.map(runOf) });
const chunkOf = (id, body) => `<!-- @id:${id} -->\n${body}\n`;
const chunkIdsIn = (text) => [...text.matchAll(/<!-- @id:([^\s>]+?)\s*-->/g)].map((m) => m[1]);
const INTERFACE = (name, method) => `\n\`\`\`ts\nexport interface ${name} {\n  /** ${method} */\n  ${method}(input: string): Promise<string>;\n}\n\`\`\`\n`;
const TEST_BODY = (title) => `## ${title} TEST\n\n- WHEN 调用本模块对外接口 THEN 系统 SHALL 返回契约约定的结果\n\n### 对外接口\n`;
const EMPTY_INTERFACE = "### 对外接口\n";

/**
 * 父块所属模块的 TEST 覆盖记录：结构上就是「父块所在文件的根 + :TEST」。集合 key 里还没有
 * 本次的 TEST 块时才重提（新增 TDD → unit_targets，拆出子 FSD → child_tests）；已经包含时
 * 不动——原样重提会被 core 判为超出讨论范围（重新确认存量设计就是这种情形）。
 */
function recoverUpper(ctx, records, test, key) {
  const prior = records.find((r) => r.test_chunk === `${String(ctx.parent ?? "").split(":", 1)[0]}:TEST`);
  return prior?.kind === "module" && !(prior[key] ?? []).includes(test)
    ? [{ ...coverage(prior), [key]: [...(prior[key] ?? []), test] }]
    : [];
}

/**
 * 新协议草稿：ait-chunk 正文（每个 chunk 带 `### 对外接口`，不写 derives / target_file）
 * + ait-decisions（GraphChanges：制品绑定、模块 / 单测 TEST 的覆盖记录）。
 * @param {object} ctx parseContext 的结果（带 protocol / block）
 * @param {{markdown: string}|null} library 图书馆场景的旧协议草稿（PRD / 顶层 FSD）
 */
function evolutionReply(ctx, library) {
  const root = ctx.target;
  // FAKE_ADAPTER_DEBUG=1：把注入块打到 stderr，便于在真实 core 上诊断 mock 的产出
  if (process.env.FAKE_ADAPTER_DEBUG) process.stderr.write(`\n[fake adapter] ${ctx.layer} ${root} parent=${ctx.parent}\n${ctx.block}\n`);
  const slug = slugOf(root);
  const records = jsonAfter(ctx.block, "绑定 bindings") ?? [];
  const graph = { nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } };
  let chunks;
  if (ctx.layer === "prd") {
    chunks = [library.markdown];
  } else if (ctx.layer === "fsd" && library) {
    // 顶层 FSD：根 + 功能块；模块 TEST 已有则不重发正文，只更新它的覆盖记录
    const ids = chunkIdsIn(library.markdown).filter((id) => !id.endsWith(":TEST"));
    const prdRoot = ids[0] === root ? (ctx.parent ?? root) : root;
    const features = ids.slice(1).map((id) => ({ id, entry: libraryEntry(id.slice(root.length + 1)) }));
    const test = `${root}:TEST`;
    const prior = records.find((r) => r.test_chunk === test);
    // 已拆分的模块（模块 TEST 的覆盖记录带 child_tests）：ait-core 的层门禁不允许再往里
    // 新增功能块——非叶子文件的每个功能块都必须有子模块，而一次提交只能写一个文件。
    // 这类模块的新需求并入既有功能块，不新开一块；未拆分的模块照常新增
    const existing = new Set(jsonAfter(ctx.block, "可修改的既有 chunk") ?? []);
    if (prior?.child_tests?.length) {
      const kept = features.filter((feature) => existing.has(feature.id));
      for (const feature of features) {
        if (existing.has(feature.id)) continue;
        // 并入本轮点名的第一个既有功能块；没点名既有块时并入文件里的第一个既有功能块
        let host = kept[0];
        if (!host) {
          const id = [...existing].find((candidate) => candidate.startsWith(`${root}:`) && candidate !== test);
          if (id) {
            host = { id, entry: libraryEntry(id.slice(root.length + 1)) };
            kept.push(host);
          }
        }
        if (host) host.folded = [...(host.folded ?? []), feature.entry?.fsd?.desc ?? "新需求"];
        else kept.push(feature);
      }
      features.length = 0;
      features.push(...kept);
    }
    // 写入之后继续讨论（任务仍是当初的 add + parent）：文件已存在，core 只圈定「可修改的既有 chunk」。
    // 没入选的既有 chunk（文件根、其余功能块）由 AIT 原样继承——再输出它们的正文会被判
    // "Target … was not selected for this discussion"，之后每一轮都落不了盘
    const alreadyWritten = new Set([...(prior?.subjects ?? []), ...(prior?.child_tests ?? []), ...(prior?.unit_targets ?? []), ...(prior ? [root] : [])]);
    const inScope = (id) => existing.has(id) || !alreadyWritten.has(id);
    const kept = features.filter((f) => inScope(f.id));
    chunks = [
      ...(inScope(root) ? [chunkOf(root, `## 功能域\n\n职责边界：承接 ${prdRoot} 声明的需求；不负责实现细节（归属 TDD 层）。\n分解视图：\n${kept.map((f) => `- :${f.id.slice(root.length + 1)} ${f.entry?.title ?? f.id}`).join("\n")}\n- :TEST 模块验收\n\n${EMPTY_INTERFACE}`)] : []),
      ...kept.map((f) => {
        const suffix = f.id.slice(root.length + 1);
        const fsd = f.entry?.fsd ?? { desc: "提供一个可被 TDD 细化的能力单元。", provide: "由下游 TDD 声明的目标文件实现。", api: "run", reverse: "不负责持久化与权限。" };
        const method = fsd.api.split("/")[0].trim();
        return chunkOf(f.id, `## ${f.entry?.title ?? suffix}\n\n功能描述：${fsd.desc}${f.folded ? `（本次迭代并入：${f.folded.join("；")}）` : ""}\n能力契约（provide-only）：${fsd.provide}\n反向要求：${fsd.reverse}\n\n${EMPTY_INTERFACE}${INTERFACE(`${suffix}Api`, method)}`);
      }),
      chunkOf(test, TEST_BODY(root.replace("[FSD]-", ""))),
    ];
    const record = prior ? coverage(prior) : moduleCoverageOf(test, []);
    record.subjects = [...new Set([...record.subjects, ...kept.map((f) => f.id)])];
    record.runs = record.subjects.map(runOf);
    graph.artifacts.set.push({ owner_chunk: test, target_file: `tests/test_${slug}.py` });
    graph.tests.set.push(record);
  } else if (ctx.layer === "fsd" && !String(ctx.parent ?? "").startsWith("[FSD]-")) {
    // 顶层模块的重新确认（例如子 FSD 拆出之后）：设计无需再改 → 完整空差异，只有 ait-decisions
    chunks = [];
  } else if (ctx.layer === "fsd") {
    // Decompose 子 FSD：通用骨架
    const feature = `${root}:feature_one`;
    const test = `${root}:TEST`;
    chunks = [
      chunkOf(root, `## 功能域\n\n职责边界：承接父 split 拆出的子模块。\n\n${EMPTY_INTERFACE}`),
      chunkOf(feature, `## 功能一\n\n功能描述：提供一个可被 TDD 细化的能力单元。\n\n${EMPTY_INTERFACE}${INTERFACE("FeatureOneApi", "execute")}`),
      chunkOf(test, TEST_BODY(root.replace("[FSD]-", ""))),
    ];
    // 重新进入既有子模块（迭代版本里受波及后的重新确认）：绑定与覆盖记录已在图里，
    // 原样重提一份新建时的记录会被判为覆盖不符——正文未变时按完整空差异提交
    if (!records.some((r) => r.test_chunk === test)) {
      graph.artifacts.set.push({ owner_chunk: test, target_file: `tests/test_${slug}.py` });
      graph.tests.set.push(moduleCoverageOf(test, [feature]));
      // 拆出子 FSD 同样改变父模块 TEST 的覆盖：child_tests 加上子 FSD 的 :TEST
      graph.tests.set.push(...recoverUpper(ctx, records, test, "child_tests"));
    }
  } else {
    // TDD：根 + 单测 TEST；并把所属模块 TEST 的覆盖记录重提交（unit_targets 加上本单测）
    const unit = `${root}:TEST`;
    chunks = [
      chunkOf(root, `## ${root}\n\n技术栈：Python 3。\n\n文件职责：实现上游 FSD 功能块的对外接口；不负责编排与持久化。\n\n核心实现逻辑：暴露纯函数入口，不读写文件、不访问网络。\n\n单元测试要求：断言入口函数返回预期结果。`),
      chunkOf(unit, `## ${root} 单测\n\n- WHEN 调用入口函数 THEN 系统 SHALL 返回预期结果且无副作用\n\n${EMPTY_INTERFACE}`),
    ];
    graph.artifacts.set.push({ owner_chunk: root, target_file: `src/generated/${slug}.py` }, { owner_chunk: unit, target_file: `tests/test_${slug}_unit.py` });
    graph.tests.set.push({ test_chunk: unit, kind: "unit", subjects: [root], child_tests: [], unit_targets: [], test_tdd_roots: [], runs: [{ id: `${slug}_unit`, scenario_chunk: null }] });
    graph.tests.set.push(...recoverUpper(ctx, records, unit, "unit_targets"));
  }
  const body = chunks.length ? `\`\`\`\`ait-chunk\n${chunks.join("")}\n\`\`\`\`\n` : "";
  return `mock：按 spec-evolution/1 产出 ${ctx.layer.toUpperCase()} 草稿（目标 ${root}）。\n${body}\`\`\`\`ait-decisions\n${JSON.stringify({ decisions: [], graph }, null, 1)}\n\`\`\`\`\n`;
}

/**
 * Context-aware reply: a discussion turn gets a layer-matching ait-chunk
 * draft, a codegen turn gets a code draft for the TDD's target_file.
 * @returns {string|null} null when the text carries no AIT task context
 */
export function workflowReply(text) {
  const ctx = parseContext(text) ?? recoveryContext(text);
  if (!ctx) return null;
  if (ctx.task === "codegen") {
    return `mock：按 ${ctx.target} 的 TDD 生成 ${ctx.targetFile}（系统直接写入 target_file）。\n\`\`\`\`code\n${codeDraft(ctx.targetFile)}\n\`\`\`\`\n`;
  }
  if (ctx.protocol === "spec-evolution/1") return evolutionReply(ctx, libraryDraft(ctx, text));
  const library = libraryDraft(ctx, text);
  if (library) return `mock：${library.note}。\n\`\`\`\`ait-chunk\n${library.markdown}\n\`\`\`\`\n`;
  const derives = ctx.layer === "fsd" ? prdRequirementsIn(text) : [];
  return `mock：按讨论背景生成 ${ctx.layer.toUpperCase()} 草稿（目标 ${ctx.target}）。\n\`\`\`\`ait-chunk\n${chunkDraft(ctx.layer, ctx.target, derives)}\n\`\`\`\`\n`;
}

export function defaultReply(text) {
  const user = userPart(text);
  let reply = `收到：${user.slice(0, 80)}`;
  if (user.includes("DRAFT")) {
    reply += "\n````ait-chunk\n<!-- @id:[PRD]-demo -->\n# demo\n```yaml\ntarget_file: src/demo.py\n```\ntail line\n````\n";
  } else if (user.includes("CODE")) {
    reply += "\n````code\nprint('hello')\n````\n";
  } else {
    // a task context with no keyword: answer the task itself, not a stub
    const workflow = workflowReply(text);
    if (workflow) return workflow;
  }
  return reply;
}

/** @param {{cwd?: string, reply?: (text: string) => string, delayMs?: number}} [opts] */
export function createFakeAdapter({ reply = defaultReply, delayMs = Number(process.env.FAKE_ADAPTER_DELAY_MS ?? 0) } = {}) {
  /** @type {Map<string, {meta: any, messages: any[], createdAt: string, updatedAt: string, open: boolean, active: boolean, aborted: boolean}>} */
  const store = new Map();
  const prompts = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function get(id) {
    const s = store.get(id);
    if (!s) throw sessionNotFound(id);
    return s;
  }

  return {
    id: "fake",
    prompts,
    async probe() {
      return process.env.FAKE_ADAPTER_PROBE_FAIL === "1" ? { ok: false, reason: "FAKE_ADAPTER_PROBE_FAIL" } : { ok: true };
    },
    async openSession({ systemPrompt, meta }) {
      const id = `fake-${crypto.randomBytes(6).toString("hex")}`;
      const now = new Date().toISOString();
      store.set(id, { meta, systemPrompt, messages: [], createdAt: now, updatedAt: now, open: true, active: false, aborted: false });
      return { sessionId: id };
    },
    async resumeSession(id) {
      const s = get(id);
      s.open = true;
      return { sessionId: id, meta: s.meta };
    },
    async updateMeta(id, meta) {
      get(id).meta = meta;
    },
    isTurnActive(id) {
      return !!store.get(id)?.active;
    },
    async *prompt(id, text) {
      const s = get(id);
      if (!s.open) throw sessionNotFound(id);
      // same contract as the pi adapter: one turn per session at a time
      if (s.active) {
        const err = new Error("上一轮对话仍在进行或收尾中，请稍后再发");
        err.code = "TURN_IN_PROGRESS";
        throw err;
      }
      prompts.push({ id, text });
      s.active = true;
      s.aborted = false;
      s.messages.push({ role: "user", text, ts: new Date().toISOString() });
      try {
        const full = reply(text);
        const half = Math.ceil(full.length / 2);
        for (const part of [full.slice(0, half), full.slice(half)]) {
          if (delayMs) await sleep(delayMs);
          if (s.aborted) return;
          yield { type: "text_delta", text: part };
        }
        s.messages.push({ role: "assistant", text: full, ts: new Date().toISOString() });
        s.updatedAt = new Date().toISOString();
        yield { type: "done", text: full };
      } finally {
        s.active = false;
      }
    },
    async abort(id) {
      const s = store.get(id);
      if (s) s.aborted = true;
    },
    async listSessions({ limit = 50 } = {}) {
      return [...store.entries()]
        .filter(([, s]) => s.messages.length > 0)
        .sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt))
        .slice(0, limit)
        .map(([id, s]) => ({
          id,
          title: s.meta?.title ?? "对话",
          meta: s.meta,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
          messageCount: s.messages.length,
        }));
    },
    async getMessages(id) {
      return get(id).messages.map((m) => ({ ...m }));
    },
    async close(id) {
      const s = store.get(id);
      if (s) s.open = false;
    },
    async dispose() {
      for (const s of store.values()) s.open = false;
    },
  };
}
