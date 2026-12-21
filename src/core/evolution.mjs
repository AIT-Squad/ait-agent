/**
 * evolution.mjs — spec-evolution/1 适配：把一份讨论草稿装配成 ait-core
 * `evolution.kind="apply"` 的提交体。纯函数、零依赖；spec-service（手填写入）
 * 与编排层（讨论草稿落盘）共用。
 *
 * 新门禁下 `<layer>.create` 不再接受顶层 `content`，而是要求：
 *   analyze（只读）  → {id, parent?, evolution:{protocol, kind:"analyze", userRequest?}}
 *   apply  （写入）  → {id, parent?, contextToken, evolution:{protocol, kind:"apply",
 *                      userRequest?, decisions:[…], graph:{…全部数组}}}
 * 宿主必须把"改了哪些 chunk、放在哪、图怎么变"说完整；未提及的 chunk 继承现行正文。
 *
 * 模型的产出仍是 familiar 的两段围栏：
 *   ````ait-chunk   本次新增/修改 chunk 的完整 Markdown（`<!-- @id:X -->` 开头）
 *   ````ait-decisions  可选的 JSON 结构说明：
 *     {"decisions":[{"id","reason","after_chunk"?,"containing_chunk"?,"role"?}],
 *      "graph":{…ait-core GraphChanges…}}
 * 装配规则（确定性，不猜语义）：
 *   - 只有 ait-decisions、没有正文的草稿 = 不带正文变化的提交：graph 有差异是「仅图变化」，
 *     graph 全空是「完整空差异」（新版本里重新确认存量设计）
 *   - id 在本次 required_decisions 中 → modify；否则 → add
 *   - 与现行正文逐字相同的块视为未改，直接省略（同文 modify 会被 ait-core 整批拒绝）
 *   - add 必须有 placement 与图节点：优先取 ait-decisions，缺省依次为
 *     草稿里的前一个 chunk → 目标文件现有末块 → 文件头（after_chunk:null）
 *   - 目标文件为新建且给了 parent → 沿用旧接口会自动建立的结构边
 *     （fsd←prd: derives / tdd←fsd: details / fsd 子根←父 split: decomposes）
 *   - ait-decisions 存在但不是合法 JSON，或指向围栏里没有的 chunk → 整份拒收，
 *     交给重试轮修正，不静默降级
 */
import { extractFence } from "./fence.mjs";

export const EVOLUTION_PROTOCOL = "spec-evolution/1";
export const DECISIONS_FENCE = "ait-decisions";

const ROLES = new Set(["root", "responsibility", "test"]);
/** chunk 标记行；冒号后不能有空格（core 的 ID_COMMENT_PATTERN 不接受）。 */
const ID_LINE = /^\s*<!--\s*@id:([^\s>]+?)\s*-->\s*$/;
const FENCE_LINE = /^\s*(```|~~~)/;
const DEFAULT_REASON = "讨论草稿落盘（未提供 reason）";

/** analyze 入参；`userRequest` 仅 PRD 需要（本版本 PRD 的完整原始诉求）。 */
export function analyzeInput(userRequest) {
  return { protocol: EVOLUTION_PROTOCOL, kind: "analyze", ...(userRequest === undefined ? {} : { userRequest }) };
}

/** apply 入参；`userRequest` 必须与 analyze 时逐字相同。 */
export function applyInput({ userRequest, decisions, graph }) {
  return { protocol: EVOLUTION_PROTOCOL, kind: "apply", ...(userRequest === undefined ? {} : { userRequest }), decisions, graph };
}

/** 模型给的 graph 里是否有任何非空数组（「仅图变化」的草稿没有 chunk 正文）。 */
export function hasGraphChanges(graph) {
  const sections = [
    [graph?.nodes?.set, graph?.nodes?.remove], [graph?.add, graph?.remove],
    [graph?.artifacts?.set, graph?.artifacts?.remove], [graph?.tests?.set, graph?.tests?.remove],
    [graph?.interfaces?.set, graph?.interfaces?.remove], [graph?.uses?.set, graph?.uses?.remove],
  ];
  return sections.flat().some((list) => Array.isArray(list) && list.length > 0);
}

/** GraphChanges 的全部数组；无差异的数组必须给 `[]`，不能省略。 */
export function emptyGraph() {
  return {
    nodes: { set: [], remove: [] },
    add: [],
    remove: [],
    artifacts: { set: [], remove: [] },
    tests: { set: [], remove: [] },
    interfaces: { set: [], remove: [] },
    uses: { set: [], remove: [] },
  };
}

/**
 * 按 `<!-- @id:… -->` 标记把一份 Markdown 切成 chunk（围栏内的标记不算结构）。
 * 每个 chunk 的正文 = 标记行到下一个标记行之前，去掉尾部空行并补一个换行。
 * @param {string} markdown
 * @returns {{chunks: {id: string, content: string}[]}|{ok: false, code: string, error: string, hint?: string}}
 */
export function splitChunkBodies(markdown) {
  const chunks = [];
  let inFence = false;
  let current = null;
  for (const line of String(markdown ?? "").split(/\r?\n/)) {
    if (FENCE_LINE.test(line)) inFence = !inFence;
    const m = inFence ? null : ID_LINE.exec(line);
    if (m) {
      if (current) chunks.push(current);
      current = { id: m[1], lines: [line.trim()] };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) chunks.push(current);
  const bodies = chunks.map((chunk) => {
    while (chunk.lines.length > 1 && chunk.lines.at(-1).trim() === "") chunk.lines.pop();
    return { id: chunk.id, content: `${chunk.lines.join("\n")}\n` };
  });
  if (!bodies.length) {
    return {
      ok: false,
      code: "NO_CHUNK",
      error: "草稿里没有任何 @id 标记；每个 chunk 必须以 `<!-- @id:[PRD]-xxx -->` 这样的标记行开头（@id: 冒号后不能有空格）",
    };
  }
  const dup = bodies.map((c) => c.id).find((id, i, all) => all.indexOf(id) !== i);
  if (dup) return { ok: false, code: "DUPLICATE_CHUNK_ID", error: `草稿里 chunk ${dup} 出现了多次` };
  return { ok: true, chunks: bodies };
}

/**
 * 读取本轮回复里的 `ait-decisions` 围栏。
 * @param {string} finalText done 事件里的最后一条 assistant 消息
 * @param {string} streamed 本轮全部流式文本
 * @returns {null|{ok: true, decisions: object[], graph: object}|{ok: false, code: string, error: string}}
 *   null = 模型没有给结构说明（走缺省装配）
 */
export function readDecisions(finalText, streamed) {
  for (const text of [finalText, streamed]) {
    const body = extractFence(text, DECISIONS_FENCE);
    if (body === null) continue;
    return shapeDecisions(body);
  }
  return null;
}

function shapeDecisions(body) {
  const invalid = (error) => ({ ok: false, code: "DECISIONS_INVALID", error });
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch (err) {
    return invalid(`ait-decisions 围栏不是合法 JSON：${err.message}`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return invalid("ait-decisions 须是一个 JSON 对象");
  if (parsed.decisions !== undefined && !Array.isArray(parsed.decisions)) return invalid("ait-decisions.decisions 须为数组");
  if (parsed.graph !== undefined && (typeof parsed.graph !== "object" || parsed.graph === null || Array.isArray(parsed.graph))) {
    return invalid("ait-decisions.graph 须为对象");
  }
  const decisions = [];
  for (const entry of parsed.decisions ?? []) {
    if (typeof entry !== "object" || entry === null || typeof entry.id !== "string" || !entry.id) {
      return invalid("ait-decisions.decisions 的每一项须为带字符串 id 的对象");
    }
    for (const key of ["after_chunk", "containing_chunk"]) {
      if (entry[key] !== undefined && entry[key] !== null && typeof entry[key] !== "string") {
        return invalid(`ait-decisions：${entry.id} 的 ${key} 须为 chunk id 字符串或 null`);
      }
    }
    if (entry.role !== undefined && !ROLES.has(entry.role)) {
      return invalid(`ait-decisions：${entry.id} 的 role 须为 ${[...ROLES].join("|")}`);
    }
    if (entry.reason !== undefined && typeof entry.reason !== "string") return invalid(`ait-decisions：${entry.id} 的 reason 须为字符串`);
    decisions.push(entry);
  }
  return { ok: true, decisions, graph: parsed.graph ?? {} };
}

/** 只保留 GraphChanges 已声明的数组；模型给的其它键一律丢弃（core 的 schema 是 strict 的）。 */
function normalizeGraph(model) {
  const graph = emptyGraph();
  const copy = (target, source) => {
    if (Array.isArray(source)) target.push(...source);
  };
  copy(graph.nodes.set, model?.nodes?.set);
  copy(graph.nodes.remove, model?.nodes?.remove);
  copy(graph.add, model?.add);
  copy(graph.remove, model?.remove);
  copy(graph.artifacts.set, model?.artifacts?.set);
  copy(graph.artifacts.remove, model?.artifacts?.remove);
  copy(graph.tests.set, model?.tests?.set);
  copy(graph.tests.remove, model?.tests?.remove);
  copy(graph.interfaces.set, model?.interfaces?.set);
  copy(graph.interfaces.remove, model?.interfaces?.remove);
  copy(graph.uses.set, model?.uses?.set);
  copy(graph.uses.remove, model?.uses?.remove);
  return graph;
}

/**
 * core 落盘时把图里的 target_file 投影成 ```yaml 块写进属主正文（模块 / 单测 TEST、TDD 根），
 * analyze 给模型的现行文档就带着它；而 target_file 归图所有，不该出现在提交的正文里。
 * 比对「块是否未改」与提交正文前都先去掉这个投影。
 */
function withoutProjectedTarget(content) {
  return content.replace(/\n+```yaml\ntarget_file: [^\n]*\n```\n*/g, "\n");
}

/** 目标文件现行文档（analyze 来源里的 current 全文）切成 chunk；没有现行文档 → 空表。 */
function currentDocument(evolution, file) {
  const sources = Array.isArray(evolution?.sources) ? evolution.sources : [];
  const documents = sources.filter((s) => s?.file === file && s.projection === "document");
  const doc = documents.find((s) => s.view === "current") ?? documents[0];
  const split = splitChunkBodies(doc?.content);
  return split.ok ? split.chunks.map((chunk) => ({ id: chunk.id, content: withoutProjectedTarget(chunk.content) })) : [];
}

/**
 * 把讨论草稿装配成 `evolution.kind="apply"` 的提交体。
 * @param {{markdown: string, meta: ReturnType<typeof readDecisions>, evolution: object,
 *          layer: "prd"|"fsd"|"tdd", rootChunkId: string, parent?: string,
 *          userRequest?: string}} p
 *     meta        — readDecisions 的结果（null = 没有结构说明）
 *     evolution   — 同一令牌 analyze 返回的 `evolution` 上下文
 * @returns {{ok: true, evolution: object}|{ok: false, code: string, error: string, hint?: string}}
 */
export function buildApply({ markdown, meta, evolution, layer, rootChunkId, parent, userRequest }) {
  const file = evolution?.scope?.file;
  if (typeof file !== "string") {
    return { ok: false, code: "EVOLUTION_CONTEXT_MISSING", error: "缺少本次讨论的 evolution 上下文（scope.file），无法装配 spec-evolution/1 提交" };
  }
  if (meta && !meta.ok) return meta;
  const split = splitChunkBodies(markdown);
  // 不带正文变化的提交（仅图变化 / 完整空差异）：没有 chunk 正文，但必须有合法的 ait-decisions
  if (!split.ok && !(split.code === "NO_CHUNK" && meta?.ok)) return split;
  const chunks = split.ok ? split.chunks : [];
  const foreign = chunks.map((c) => c.id).filter((id) => id !== rootChunkId && !id.startsWith(`${rootChunkId}:`));
  if (foreign.length) {
    return {
      ok: false,
      code: "FOREIGN_CHUNK_ID",
      error: `草稿包含不属于本文件的 chunk：${foreign.join(", ")}`,
      hint: `文件 ${rootChunkId} 只能包含根 chunk 与 ${rootChunkId}:<split> 内部块；跨文件关系走 specgraph 边。`,
    };
  }

  const existing = new Set((evolution.required_decisions ?? []).map((d) => d.id));
  const notes = new Map();
  for (const entry of meta?.decisions ?? []) if (!notes.has(entry.id)) notes.set(entry.id, entry);
  const orphan = [...notes.keys()].filter((id) => !chunks.some((c) => c.id === id));
  if (orphan.length) {
    return { ok: false, code: "DECISIONS_INVALID", error: `ait-decisions 里的 ${orphan.join(", ")} 在 ait-chunk 围栏中没有对应正文` };
  }

  const current = currentDocument(evolution, file);
  const fileEnd = current.at(-1)?.id ?? null;
  const anchorOf = (index) => (index > 0 ? chunks[index - 1].id : fileEnd);
  const reasonOf = (note) => (typeof note.reason === "string" && note.reason.trim() ? note.reason : DEFAULT_REASON);

  const decisions = chunks.flatMap((chunk, index) => {
    const note = notes.get(chunk.id) ?? {};
    const content = withoutProjectedTarget(chunk.content);
    if (existing.has(chunk.id)) {
      // 与现行正文逐字相同的 modify 会被 ait-core 整批拒绝；未改的块按协议省略即可
      if (current.some((c) => c.id === chunk.id && c.content === content)) return [];
      return [{ id: chunk.id, action: "modify", reason: reasonOf(note), content }];
    }
    return [{
      id: chunk.id,
      action: "add",
      reason: reasonOf(note),
      content,
      placement: { file, after_chunk: "after_chunk" in note ? note.after_chunk : anchorOf(index) },
    }];
  });

  const graph = normalizeGraph(meta?.graph);
  // 新增 chunk 的图节点：模型声明过的沿用，其余按缺省结构登记
  const declared = new Set(graph.nodes.set.map((n) => n?.id));
  decisions.forEach((decision, index) => {
    if (decision.action !== "add" || declared.has(decision.id)) return;
    const note = notes.get(decision.id) ?? {};
    const isRoot = decision.id === rootChunkId;
    graph.nodes.set.push({
      id: decision.id,
      file,
      layer,
      containing_chunk: note.containing_chunk ?? (isRoot ? null : rootChunkId),
      role: note.role ?? (isRoot ? "root" : decision.id.endsWith(":TEST") ? "test" : "responsibility"),
    });
  });
  // 新建目标文件根且给了 parent：沿用旧接口写入时会自动建立的结构边
  const rel = layer === "fsd" ? (parent?.startsWith("[FSD]") ? "decomposes" : "derives") : layer === "tdd" ? "details" : null;
  const newRoot = decisions.find((d) => d.id === rootChunkId && d.action === "add");
  if (rel && parent && newRoot && !graph.add.some((e) => e.src === parent && e.dst === rootChunkId && e.rel === rel)) {
    graph.add.push({ src: parent, dst: rootChunkId, rel });
  }
  return { ok: true, evolution: applyInput({ userRequest, decisions, graph }) };
}
