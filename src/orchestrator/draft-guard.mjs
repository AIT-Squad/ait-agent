/**
 * draft-guard.mjs — 讨论草稿落盘前的内容预扫描（fail-late 防御第 3 层，plan1 v3）。
 *
 * 背景：AIT CLI 写时门禁不校验"正文里的 chunk id 是否属于目标文件"——
 * LLM 草稿若夹带其它文件的 `<!-- @id:… -->`，写时放行，要到 version confirm
 * 的六不变式才暴露。讨论草稿直写（v3 第 5 条）后更需要在落盘前拦截，让
 * 重试发生在当轮（3 次回灌上限内），而不是阶段末。
 *
 * 规则与 ait-web/server/workflow-guard.mjs 的 scanDraftContent 同源（镜像
 * core validator `_is_root_chunk`/`_is_internal_split` 的归属语义）：写入
 * 文件 <rootChunkId> 的草稿里，每个 @id 必须是根 chunk 或 <根>:<split> 内部
 * 块；文件是 chunk 归属的所有权边界，跨文件关系只存在于 specgraph 边。
 *
 * 纯函数、零依赖；由 session-service 在 landChunkDraft 前调用。
 */

/** 围栏感知的 `<!-- @id:xxx -->` 提取（代码围栏内的标记不算文档结构）。 */
export function extractChunkIds(markdown) {
  const ids = [];
  if (typeof markdown !== "string" || !markdown) return ids;
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const m = line.match(/<!--\s*@id:\s*([^\s>]+?)\s*-->/);
    if (m) ids.push(m[1]);
  }
  return ids;
}

const parentOf = (chunkId) => chunkId.split(":", 1)[0];

/**
 * @param {string} rootChunkId 目标文件的根 chunk id（= 文件 stem）
 * @param {string} markdown 草稿正文
 * @returns {{ok: true}|{ok: false, code: string, error: string, hint?: string}}
 */
export function guardDraftContent(rootChunkId, markdown) {
  if (typeof rootChunkId !== "string" || !rootChunkId.includes("-")) {
    return { ok: false, code: "BAD_TARGET", error: `草稿预检缺少合法目标根 id（得到 ${rootChunkId}）` };
  }
  const ids = extractChunkIds(markdown);
  if (!ids.length) {
    return {
      ok: false,
      code: "ROOT_MISSING",
      error: `草稿里没有任何 @id 标记；必须逐字包含根 chunk ${rootChunkId}（ROOT_CHUNK_REQUIRED）`,
      hint: "请让模型按模板重写：根 chunk 带自身正文 + 本次新增/变化的 split。",
    };
  }
  if (!ids.includes(rootChunkId)) {
    return {
      ok: false,
      code: "ROOT_MISSING",
      error: `草稿缺少目标根 chunk ${rootChunkId}（首个标记是 ${ids[0]}）`,
      hint: "ROOT_CHUNK_REQUIRED：--content 必须逐字带根 chunk 自身正文。",
    };
  }
  const foreign = ids.filter((id) => id !== rootChunkId && parentOf(id) !== rootChunkId);
  if (foreign.length) {
    return {
      ok: false,
      code: "FOREIGN_CHUNK_ID",
      error: `草稿包含不属于本文件的 chunk：${foreign.join(", ")}`,
      hint: `文件 ${rootChunkId} 只能包含根 chunk 与 ${rootChunkId}:<split> 内部块；跨文件关系走 specgraph 边（derives/depends_on 申报）。`,
    };
  }
  return { ok: true };
}
