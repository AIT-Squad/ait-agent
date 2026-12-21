/**
 * review.mjs — spec-evolution/1 的 FSD 接口评审（`interface-review/1`）。
 *
 * 新门禁下 `fsd.confirm` 必须带一份与当前设计指纹匹配的评审记录，否则
 * INTERFACE_REVIEW_REQUIRED。ait-core 的设计（docs/node-api.md `core.fsd.confirm`）：
 *   ① `fsd.confirm({reviewContext:true})` 只读取评审上下文：每个声明了对外接口的
 *      FSD 功能块是一个 target，带 12 条判据（D19.01–D19.12）与必须覆盖的场景种类；
 *   ② 审阅者逐 target 给出判据结论（定位到真实来源的行）与完整调用样例；
 *   ③ `fsd.confirm({review})` 提交，评审与冻结 FSD 同次保存。
 * reviewer.kind 允许 "human" | "model"——ait-core 自己的测试即以 model 身份构造
 * 合法评审；core 只校验结构（覆盖、类型、定位、指纹、必要样例），不证明语义。
 *
 * 当前宿主没有接入评审者，这里给一份**确定性 mock**：全部判据 supported、
 * 按 required_scenario_kinds 各给一个样例，锚点落在接口所在行。它足以让流程在
 * mock 阶段走通；接入真实评审（人工或 LLM）时只需替换 buildMockReview 的调用方。
 */
export const REVIEW_PROTOCOL = "interface-review/1";

/** mock 评审者身份：如实标成 model + mock，不冒充人工。 */
export const MOCK_REVIEWER = Object.freeze({ kind: "model", identity: "ait-mock-reviewer" });

/**
 * @param {object} context `fsd.confirm({reviewContext:true})` 的 data
 * @param {{kind: "human"|"model", identity: string}} [reviewer]
 * @returns {object} InterfaceReviewSubmission
 */
export function buildMockReview(context, reviewer = MOCK_REVIEWER) {
  const targets = Array.isArray(context?.targets) ? context.targets : [];
  const sources = Array.isArray(context?.sources) ? context.sources : [];
  return {
    protocol: REVIEW_PROTOCOL,
    mutationId: `mock-review-${Date.now().toString(36)}`,
    requestFingerprint: context?.request_fingerprint ?? "",
    reviewer: { ...reviewer },
    items: targets.map((target) => reviewItem(target, sources)),
  };
}

function reviewItem(target, sources) {
  const own = sources.filter((s) => s?.chunk_id === target.target_chunk);
  const source = own.find((s) => String(s.content ?? "").trim()) ?? own[0];
  const content = String(source?.content ?? "");
  const lines = content.split("\n");
  // 接口名取来源里第一个 `name(` 调用形状；取不到就锚到首个非空行
  const api = /([A-Za-z_]\w*)\s*\(/.exec(content)?.[1] ?? null;
  const line = lines.findIndex((l) => (api ? l.includes(api) : l.trim() !== ""));
  const index = line >= 0 ? line : 0;
  const anchor = source ? [{ sourceId: source.source_id, startLine: index + 1, endLine: index + 1 }] : [];
  const name = api ?? target.target_chunk;
  return {
    targetChunk: target.target_chunk,
    sourceFingerprint: target.source_fingerprint,
    checks: (target.criteria ?? []).map((criterion) => ({
      criterion,
      verdict: "supported",
      rationale: `mock：${name} 的契约可在交付来源中定位（${criterion}）。`,
      anchors: anchor.map((a) => ({ ...a })),
    })),
    scenarios: (target.required_scenario_kinds ?? []).map((kind, i) => ({
      id: `${kind}_${i + 1}`,
      kind,
      api: name,
      inputJson: JSON.stringify({ scenario: kind }),
      expectedResultJson: JSON.stringify({ ok: kind === "success", branch: kind }),
      continuation: "调用方按该分支处理，不读取提供方内部状态。",
      basis: anchor.map((a) => ({ ...a })),
    })),
  };
}
