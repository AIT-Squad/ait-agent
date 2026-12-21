/**
 * gateway-fake — CoreGateway in-memory implementation that follows ait-core's
 * REAL result conventions (docs/dto-mapping.md), replacing the retired
 * Python-convention fake CLI. Used by tests and ait-web's e2e smoke suite.
 * It is deliberately tiny: only the shapes the agent/web actually consume.
 *
 * Differences from gateway-node by design:
 *  - no filesystem, no worker, no timeouts (calls resolve immediately);
 *  - prd.create with content "STALE" once returns CONTEXT_TOKEN_STALE so the
 *    orchestrator's re-prepare loop can be exercised;
 *  - the state below mimics: baseline v1.0 (merged) + dev version v2.0 in
 *    phase "prd-creating";
 *  - `{evolution: true}` makes it a spec-evolution/1 project: `<layer>.create`
 *    only accepts `evolution` (analyze is read-only, apply writes decisions),
 *    a legacy call is refused with EVOLUTION_REQUIRED like the real core.
 */
import crypto from "node:crypto";

import { CORE_OPS, isWriteOp } from "./gateway.mjs";

/** @typedef {import("./gateway.mjs").CoreGateway} CoreGateway */

const now = () => new Date().toISOString();

/**
 * @param {{projectRoot?: string, phase?: string, evolution?: boolean}} [opts] `phase` sets the
 *        active version's starting phase (tests for the 10-state gates);
 *        `evolution` turns the project into a spec-evolution/1 one
 * @returns {CoreGateway & {exportWebGraph(version?: string): Promise<any>}}
 */
export function createFakeGateway(opts = {}) {
  const projectRoot = opts.projectRoot ?? "/fake/project";
  const startPhase = opts.phase ?? "prd-creating";
  const evolution = opts.evolution === true;

  const state = {
    // mirrors ait-core: the phase lives on the active version's meta
    phase: startPhase,
    versions: [
      { version: "v1.0", title: "开发中", phase: startPhase, merged: false, created_at: now(), merged_at: null, based_on: null },
    ],
    tokens: new Map(), // token → {op, id, parent, action}
    written: [],       // {layer, id, action}
    staleOnce: new Set(),
  };
  /** spec-evolution/1 only: 现行文件 → chunk 顺序、本版本 PRD 的原始诉求、收到的 create 调用 */
  const evo = {
    files: new Map([["prd/[PRD]-demo.md", ["[PRD]-demo"]]]),
    originalRequest: null,
    revision: 0,
    calls: [],
    /** test_chunk → 最近一次提交的覆盖记录（required_runs 的来源） */
    /** `${file}\u0000${chunkId}` → 已写入的正文（analyze 原样回放，与真实 core 一致） */
    bodies: new Map(),
    coverage: new Map(),
    /** 已登记的验收计划（null = 未登记） */
    plan: null,
    /** 交付过的属主 id（TDD 根 / 模块 TEST / 单测 TEST） */
    deliveries: [],
  };
  const CRITERIA = ["D19.01", "D19.02", "D19.03", "D19.04", "D19.05", "D19.06", "D19.07", "D19.08", "D19.09", "D19.10", "D19.11", "D19.12"];
  const sha = (text) => crypto.createHash("sha256").update(String(text), "utf8").digest("hex");

  /** 已写入的 FSD 功能块（root / :TEST 之外）= 接口评审的 target。 */
  const reviewTargets = () => [...evo.files.entries()]
    .filter(([file]) => file.startsWith("fsd/"))
    .flatMap(([file, ids]) => ids.map((id) => ({ file, id })))
    .filter(({ id }) => id.includes(":") && !id.endsWith(":TEST"));

  const reviewContext = () => {
    const targets = reviewTargets();
    return {
      protocol: "interface-review/1",
      version: activeVersion(),
      rule_version: "D19/1",
      request_fingerprint: sha(`review-${evo.revision}-${targets.map((t) => t.id).join(",")}`),
      targets: targets.map((t) => ({ target_chunk: t.id, source_fingerprint: sha(t.id), criteria: [...CRITERIA], required_scenario_kinds: ["success", "invalid_input"] })),
      sources: targets.map((t, i) => ({ source_id: `src-${i}`, chunk_id: t.id, file: t.file, hash: sha(t.id), content: `export interface Api {\n  /** 接口 */\n  call(input: string): Promise<string>;\n}\n` })),
    };
  };

  /** spec-evolution/1 的 fsd.confirm：必须带覆盖全部 target 的评审记录。 */
  function evolvedFsdConfirm(input) {
    evo.calls.push({ op: "fsd.confirm", input });
    if (input?.reviewContext === true) return reviewContext();
    const review = input?.review;
    const targets = reviewTargets();
    if (!review || review.protocol !== "interface-review/1" || review.requestFingerprint !== reviewContext().request_fingerprint ||
        !Array.isArray(review.items) || targets.some((t) => {
          const item = review.items.find((it) => it?.targetChunk === t.id);
          return !item || !Array.isArray(item.checks) || item.checks.length !== CRITERIA.length ||
            !Array.isArray(item.scenarios) || item.scenarios.length < 2;
        })) {
      return refuse("INTERFACE_REVIEW_REQUIRED", "Layer fsd governance is incomplete");
    }
    if (state.phase === "fsd-creating") state.phase = "fsd-confirm";
    evo.review = review;
    return {
      version: activeVersion(),
      confirmed: targets.map((t) => t.id),
      phase: "fsd-confirm",
      interface_review: { protocol: "interface-review/1", state: "valid", request_fingerprint: review.requestFingerprint, required_targets: targets.map((t) => t.id), valid_targets: targets.map((t) => t.id), issues: [] },
    };
  }

  const requiredRuns = () => [...evo.coverage.values()].flatMap((rec) => (rec.runs ?? []).map((run) => ({ id: run.id, test_chunk: rec.test_chunk, scenario_chunk: run.scenario_chunk ?? null })));
  const layered = () => ({
    protocol: "spec-evolution/1",
    version: activeVersion(),
    plan_fingerprint: evo.plan ? sha(JSON.stringify(evo.plan)) : null,
    required_targets: [...evo.coverage.keys()],
    required_runs: requiredRuns(),
    uncovered_runs: evo.plan ? [] : requiredRuns().map((r) => r.id),
    plan: evo.plan,
    evidence: [],
    complete: false,
  });

  const activeVersion = () => state.versions.find((v) => !v.merged)?.version ?? null;

  const SPECS = [
    { uri: "spec:prd:baseline:[PRD]-demo", title: "演示需求", type: "prd", version: "baseline", chunk_id: "[PRD]-demo", file: "prd/[PRD]-demo", metadata: {} },
    { uri: "spec:fsd:baseline:[FSD]-demo-api", title: "演示服务", type: "fsd", version: "baseline", chunk_id: "[FSD]-demo-api", file: "fsd/[FSD]-demo-api", metadata: {} },
    { uri: "spec:tdd:baseline:[TDD]-demo-api", title: "演示服务 TDD", type: "tdd", version: "baseline", chunk_id: "[TDD]-demo-api", file: "tdd/[TDD]-demo-api", metadata: {} },
  ];
  const EDGES = [
    { src: "spec:fsd:baseline:[FSD]-demo-api", dst: "spec:prd:baseline:[PRD]-demo", rel: "derives", weight: 1, metadata: {} },
    { src: "spec:tdd:baseline:[TDD]-demo-api", dst: "spec:fsd:baseline:[FSD]-demo-api", rel: "details", weight: 1, metadata: {} },
  ];

  function sessionGet() {
    return {
      project_root: projectRoot,
      active_version: activeVersion(),
      phase: activeVersion() ? state.phase : null,
      layers: {
        prd: { working: 0, staged: 0, committed: 1 },
        fsd: { working: 0, staged: 0, committed: 1 },
        tdd: { working: 0, staged: 0, committed: 1 },
      },
      baseline_empty: false,
      text: "fake session context",
    };
  }

  function statePanel() {
    return {
      version: activeVersion() ?? "baseline",
      title: "开发中",
      phase: state.phase,
      prd_locked: false,
      impl_locked: false,
      merged: false,
      working: state.written.filter((w) => w.layer === "prd").map((w) => w.id),
      staged: [],
      committed: ["[PRD]-demo"],
      by_action: Object.fromEntries(state.written.map((w) => [w.action, (state.written.filter((x) => x.action === w.action).length)])),
      prd_chunks: ["[PRD]-demo"],
      fsd_chunks: ["[FSD]-demo-api"],
      tdd_chunks: ["[TDD]-demo-api"],
      counts: { working: state.written.length, staged: 0, committed: 3, prd: 1, fsd: 1, tdd: 1 },
    };
  }

  /** Discussion background in core's real format (model-manager.ts:1028-1125). */
  function background(id) {
    return `## 目标: ${id}\n当前版本处于 prd-creating 阶段，需明确目标与验收。\n\n## 关联: [PRD]-demo\n基线 PRD 演示需求。`;
  }

  const fileOf = (layer, id) => `${layer}/${id.split(":", 1)[0]}.md`;

  /** Always throws: the fake mirrors core's `{ok:false, code, error}` rejection. */
  const refuse = (code, error) => {
    throw Object.assign(new Error(error), { code });
  };

  /** spec-evolution/1 的 `<layer>.create`：旧调用被拒，analyze 只读，apply 写 decisions。 */
  function evolvedCreate(op, input) {
    evo.calls.push({ op, input });
    const layer = op.split(".")[0];
    const id = op === "fsd.decompose" ? input.childRootId : input.id;
    const parent = op === "fsd.decompose" ? input.parentSplit : input.parent ?? null;
    const e = input.evolution;
    if (!e) return refuse("EVOLUTION_REQUIRED", "This project requires complete evolution decisions");
    const file = fileOf(layer, id);
    if (e.kind === "analyze") {
      if (layer === "prd" && typeof e.userRequest !== "string") return refuse("USAGE_ERROR", "userRequest仅PRD分析与提交必填");
      if (layer === "prd" && evo.originalRequest !== null && evo.originalRequest !== e.userRequest) {
        return refuse("STALE_INPUT", "Discussion must preserve this version's complete original request");
      }
      const request = layer === "prd" ? e.userRequest : null;
      // 与真实 core 一致：令牌绑定来源版本——目标文档每写入一次就变
      const token = `tok-ev-${layer}-${id}-${parent ?? "root"}-${request ?? ""}-r${evo.revision}`;
      const current = evo.files.get(file) ?? [];
      state.tokens.set(token, { op, id, parent, request });
      return {
        mode: "discussion-context",
        version: activeVersion(),
        layer,
        id,
        parent,
        background: background(id),
        context_token: token,
        evolution: {
          protocol: "spec-evolution/1",
          original_request: request ?? "PRD 的原始诉求",
          source_revision: `rev-${evo.revision}`,
          scope: { root_id: id, file, layer },
          required_decisions: current.map((chunkId) => ({ id: chunkId, before_hash: "f".repeat(64) })),
          sources: current.length
            ? [{ id, file, view: "current", projection: "document", roles: ["target"], content: current.map((chunkId) => evo.bodies.get(`${file}\u0000${chunkId}`) ?? `<!-- @id:${chunkId} -->\n## ${chunkId}\n`).join("") }]
            : [],
          relations: [],
          before_relations: [],
          pending: [],
          bindings: { artifacts: [], tests: [] },
          before_bindings: { artifacts: [], tests: [] },
          interfaces: [],
          dependency_uses: [],
          before_interfaces: [],
          before_dependency_uses: [],
          required_test_targets: [],
          allowed_new_root: id,
        },
      };
    }
    const recorded = input.contextToken ? state.tokens.get(input.contextToken) : null;
    const request = layer === "prd" ? e.userRequest ?? null : null;
    if (!recorded || recorded.id !== id || (recorded.parent ?? null) !== (parent ?? null) || recorded.request !== request) {
      return refuse("CONTEXT_TOKEN_INVALID", "context token 无效或已过期（目标/parent/userRequest 与签发时不一致）");
    }
    const current = evo.files.get(file) ?? [];
    if (e.decisions.some((d) => d.action === "modify" && !current.includes(d.id))) {
      return refuse("SPEC_INVALID", `Decision is outside discussion target ${file}`);
    }
    if (layer === "prd") evo.originalRequest ??= request;
    for (const rec of e.graph?.tests?.set ?? []) evo.coverage.set(rec.test_chunk, rec);
    for (const d of e.decisions) {
      state.written.push({ layer, id: d.id, action: d.action });
      if (typeof d.content === "string") evo.bodies.set(`${file}\u0000${d.id}`, d.content);
    }
    evo.files.set(file, [...current, ...e.decisions.filter((d) => d.action === "add").map((d) => d.id)]);
    evo.revision += 1;
    // 写入推进 phase（与 core 的 create 副作用对齐）
    if (state.phase === "empty" && layer === "prd") state.phase = "prd-creating";
    if (state.phase === "prd-confirm" && layer === "fsd") state.phase = "fsd-creating";
    if (state.phase === "fsd-confirm" && layer === "tdd") state.phase = "tdd-creating";
    return {
      mode: "written",
      layer,
      id,
      file,
      chunks: e.decisions.map((d) => d.id),
      edges: e.graph.add,
      phase: layer === "prd" ? "prd-confirm" : `${layer}-confirm`,
      evolution: {
        protocol: "spec-evolution/1",
        revision: `rev-${evo.revision}`,
        decisions: e.decisions.map(({ id: decisionId, action }) => ({ id: decisionId, action })),
        pending: [],
        staged_deletions: [],
      },
    };
  }

  function handle(op, input = {}) {
    switch (op) {
      case "project.init":
        if (input.check !== true) return refuse("BAD_ARGS", `fake gateway: op ${op} 未实现`);
        return { ok: true, missing: [], project_model: evolution ? "spec-evolution/1" : "legacy-v019", specification_state: "populated" };
      case "version.inspect":
        return {
          version: input.version,
          phase: state.phase,
          ...(evolution ? { evolution: { protocol: "spec-evolution/1", original_request: evo.originalRequest } } : {}),
        };
      case "project.documentVersion":
        return { version: state.versions[0].version };
      case "session.get":
        return sessionGet();
      case "version.list":
        return { versions: state.versions.map(({ version, title, phase, merged, created_at, merged_at, based_on }) => ({ version, title, phase, merged, created_at, merged_at, based_on })) };
      case "version.status":
        return { version: input.version, phase: state.phase, working: [], staged: [], committed: [], by_action: {} };
      case "version.create":
        if (state.versions.some((v) => v.version === input.version)) {
          throw Object.assign(new Error(`版本已存在：${input.version}`), { code: "MUTATION_CONFLICT" }); // 与 ait-core 同码
        }
        if (activeVersion()) {
          throw Object.assign(new Error(`已有开发中的活动版本：${activeVersion()}`), { code: "ACTIVE_VERSION_EXISTS" });
        }
        state.versions.push({ version: input.version, title: null, phase: "empty", merged: false, created_at: now(), merged_at: null, based_on: null });
        state.phase = "empty"; // 新版本从 empty 起（discard 重放依赖此语义）
        return { version: input.version, created_at: now(), based_on: null };
      case "version.revert":
        if (!state.versions.some((v) => v.version === input.version && !v.merged)) {
          throw Object.assign(new Error(`版本不存在或已合入：${input.version}`), { code: "VERSION_NOT_FOUND" });
        }
        state.versions = state.versions.filter((v) => v.version !== input.version);
        state.written = []; // 版本工作区物理清空
        state.phase = "empty";
        return { version: input.version, reset: true };
      case "version.confirm":
      case "version.merge":
        return { version: input.version, passed: true, warnings: [] };
      case "version.advancePhase":
        // order validation lives in ait-core (doc-model/phase.ts); the fake only
        // records the transition so the orchestrator's gate is observable
        if (state.versions.some((v) => v.version === input.version)) state.phase = input.phase;
        return { version: input.version, phase: input.phase };
      case "state.get":
        return statePanel();
      case "graph.export":
        return { version: 1, updated: now(), specs: SPECS, edges: EDGES };
      case "graph.query":
        return { found: true, target: input.target, direction: input.direction ?? "both", edges: [] };
      case "graph.impact":
        return { found: SPECS.some((s) => s.chunk_id === input.target), impacted: input.target === "[PRD]-demo" ? ["[FSD]-demo-api", "[TDD]-demo-api"] : [], count: input.target === "[PRD]-demo" ? 2 : 0 };
      case "graph.validateNewModel":
        return { version: activeVersion() ?? "baseline", passed: true, violations: [], policy_violations: [], warnings: [], target_file_missing: [], derives_residue: [] };
      case "search.query":
        return { query: input.query, count: 0, hits: [] };
      case "search.baselineSummary":
        return { scope: input.scope ?? "all", items: [{ id: "[PRD]-demo", heading: "演示需求", summary: "fake" }] };
      case "search.baselineStats":
        return { docs: { prd: 1, fsd: 1, tdd: 1 }, chunks: 3, edges: { derives: 1, decomposes: 0, details: 1, depends_on: 0 }, versions: state.versions.map((v) => v.version) };
      case "prd.create":
      case "fsd.create":
      case "tdd.create": {
        if (evolution) return evolvedCreate(op, input);
        const layer = op.split(".")[0];
        const id = input.id;
        if (input.content === undefined) {
          // tests control the token via FAKE_GATEWAY_TOKEN (drift scenarios);
          // the default is deterministic so re-prepare compares equal
          const token = process.env.FAKE_GATEWAY_TOKEN ?? `tok-${layer}-${id}-${input.action ?? "add"}-${input.parent ?? "root"}`;
          state.tokens.set(token, { op, id, parent: input.parent ?? null, action: input.action ?? "add" });
          return {
            mode: "discussion-context",
            version: activeVersion(),
            layer,
            id,
            parent: input.parent ?? null,
            background: background(id),
            context_token: token,
          };
        }
        const recorded = input.contextToken ? state.tokens.get(input.contextToken) : null;
        if (!recorded || recorded.id !== id || recorded.action !== (input.action ?? "add") || (recorded.parent ?? null) !== (input.parent ?? null)) {
          throw Object.assign(new Error("context token 无效或已过期（目标/parent/action 与签发时不一致）"), { code: "CONTEXT_TOKEN_INVALID" });
        }
        if (input.content === "STALE" && !state.staleOnce.has(id)) {
          state.staleOnce.add(id);
          throw Object.assign(new Error("背景已漂移，需重新 prepare"), { code: "CONTEXT_TOKEN_STALE" });
        }
        state.written.push({ layer, id, action: recorded.action });
        // 写入推进 phase（与 core 的 create 副作用对齐，discard 重放依赖）
        if (state.phase === "empty" && layer === "prd") state.phase = "prd-creating";
        if (state.phase === "prd-confirm" && layer === "fsd") state.phase = "fsd-creating";
        if (state.phase === "fsd-confirm" && layer === "tdd") state.phase = "tdd-creating";
        return {
          mode: "written",
          layer,
          id,
          file: `${layer}/${id}`,
          chunks: [id],
          edges: [],
          phase: layer === "prd" ? "prd-confirm" : `${layer}-confirm`,
        };
      }
      case "fsd.decompose": {
        if (evolution) return evolvedCreate(op, input);
        const id = input.childRootId;
        if (input.content === undefined) {
          const token = process.env.FAKE_GATEWAY_TOKEN ?? `tok-fsd-${id}-${input.parentSplit}`;
          state.tokens.set(token, { op, id, parent: input.parentSplit, action: "add" });
          return {
            mode: "discussion-context",
            version: activeVersion(),
            layer: "fsd",
            id,
            parent: input.parentSplit,
            background: background(id),
            context_token: token,
          };
        }
        return { mode: "written", layer: "fsd", id, file: `fsd/${id}`, chunks: [id], edges: [], phase: "fsd-confirm" };
      }
      case "fsd.confirm":
        if (evolution) return evolvedFsdConfirm(input);
        // fall through: 旧协议项目的层锁定
      case "prd.confirm":
      case "tdd.confirm":
        // 锁定后 phase → <layer>-confirm（保持既有返回值不变，仅推进内部状态）
        if (state.phase === `${op.split(".")[0]}-creating`) {
          state.phase = `${op.split(".")[0]}-confirm`;
        }
        return { confirmed: [], phase: "fsd-creating" };
      case "prd.revert":
      case "fsd.revert":
      case "tdd.revert":
        return { reverted: [], phase: "prd-creating" };
      case "delivery.prepare":
        if (process.env.FAKE_GATEWAY_DELIVERY_FAIL) {
          throw Object.assign(new Error("交付准备失败（测试钩子）"), { code: "DELIVERY_FAILED" });
        }
        if (evolution) evo.calls.push({ op: "delivery.prepare", input });
        if (evolution && input.ownerChunkId) {
          // TEST 属主：模块验收文件（FSD）或单测文件（TDD）
          const [root] = input.ownerChunkId.split(":");
          const isUnit = root.startsWith("[TDD]-");
          evo.deliveries.push(input.ownerChunkId);
          return {
            output: "memory", content: "```python\n# fake test bundle\n```", sha256: "e".repeat(64), bytes: 31, version: activeVersion(),
            owner_chunk_id: input.ownerChunkId, owner_kind: isUnit ? "tdd-test" : "fsd-test", tdd_root: root,
            target_file: `tests/test_${root.replace(/^\[(TDD|FSD)\]-/, "")}${isUnit ? "_unit" : ""}.py`,
            source_file: `${isUnit ? "tdd" : "fsd"}/${root}.md`, generation_token: `gen-${input.ownerChunkId}`, target_state: "loaded",
          };
        }
        if (evolution) evo.deliveries.push(input.tddRootId);
        return {
          output: "memory",
          content: "```python\n# fake codegen bundle\n```",
          sha256: "f".repeat(64),
          bytes: 32,
          version: activeVersion(),
          target_file: `src/${input.tddRootId}.py`,
          tdd_root: input.tddRootId,
          source_file: `tdd/${input.tddRootId}.md`,
          generation_token: `gen-${input.tddRootId}`,
          target_state: "loaded",
        };
      case "generation.registerReceipt":
        return { generation_token: input.generationToken, accepted: true };
      case "generation.status":
        return { version: activeVersion() ?? "baseline", enforcement: "report", items: [] };
      case "acceptance.show":
        return evolution ? { command: evo.command, layered: layered() } : { command: null };
      case "acceptance.set":
        if (evolution) evo.calls.push({ op: "acceptance.set", input });
        if (!evolution) return { command: input.command };
        // 新协议：必须登记覆盖全部 required_runs 的计划
        if (!input.plan) return refuse("ACCEPTANCE_PLAN_REQUIRED", "Required run commands must be configured for the current TEST graph");
        const ids = requiredRuns().map((r) => r.id);
        if (ids.some((id) => !input.plan.runs?.some((run) => run.id === id && run.testChunkId === requiredRuns().find((r) => r.id === id).test_chunk))) {
          return refuse("ACCEPTANCE_PLAN_INVALID", "Acceptance plan does not cover every required run");
        }
        evo.command = input.command;
        evo.plan = input.plan;
        return { command: input.command, layered: layered() };
      case "acceptance.run":
        if (evolution && !evo.plan) return refuse("ACCEPTANCE_PLAN_REQUIRED", "No acceptance plan is configured");
        if (evolution) return { ran: true, passed: true, exitCode: 0, layered: { ...layered(), evidence: [] } };
        return { passed: true, command: "true", durationMs: 0, output: "" };
      default:
        throw Object.assign(new Error(`fake gateway: op ${op} 未实现`), { code: "BAD_ARGS" });
    }
  }

  async function call(op, input = undefined, opts = {}) {
    const started = Date.now();
    // same gate as gateway-node: op whitelist + plain-object input
    if (!CORE_OPS.includes(op)) {
      return { ok: false, code: "BAD_ARGS", error: `未知操作：${op}`, durationMs: Date.now() - started };
    }
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      return { ok: false, code: "BAD_ARGS", error: "input 须为普通对象", durationMs: Date.now() - started };
    }
    try {
      const data = handle(op, input ?? {});
      return { ok: true, data, durationMs: Date.now() - started };
    } catch (err) {
      return { ok: false, code: err.code ?? "INTERNAL_ERROR", error: err.message, durationMs: Date.now() - started };
    }
  }

  function exportWebGraph(version) {
    const overlay = version && version !== "baseline";
    const files = [
      {
        id: "[PRD]-demo",
        layer: "prd",
        path: "prd/[PRD]-demo.md",
        chunks: [{ id: "[PRD]-demo", kind: "root", title: "演示需求", state: "confirmed", body: "<!-- @id:[PRD]-demo -->\n# 演示需求\nfake body" }],
      },
      {
        id: "[FSD]-demo-api",
        layer: "fsd",
        path: "fsd/[FSD]-demo-api.md",
        chunks: [{ id: "[FSD]-demo-api", kind: "root", title: "演示服务", state: "confirmed", body: "<!-- @id:[FSD]-demo-api -->\n# 演示服务\nfake body" }],
      },
      {
        id: "[TDD]-demo-api",
        layer: "tdd",
        path: "tdd/[TDD]-demo-api.md",
        target: "src/demo_api.py",
        chunks: [{ id: "[TDD]-demo-api", kind: "tdd", title: "演示服务 TDD", state: "confirmed", body: "<!-- @id:[TDD]-demo-api -->\n# 演示服务 TDD\n```yaml\ntarget_file: src/demo_api.py\n```" }],
      },
    ];
    const edges = EDGES.map((e) => ({
      type: e.rel,
      from: e.src.replace(/^spec:[a-z]+:baseline:/, ""),
      to: e.dst.replace(/^spec:[a-z]+:baseline:/, ""),
    }));
    if (overlay && state.written.length) {
      for (const w of state.written) {
        const entry = {
          id: w.id,
          layer: w.layer,
          path: `${w.layer}/${w.id}.md`,
          diff: "changed",
          chunks: [{ id: w.id, kind: "root", title: w.id, state: "working", body: "fake working chunk", diff: "changed" }],
        };
        const idx = files.findIndex((f) => f.id === w.id && f.layer === w.layer);
        if (idx >= 0) files[idx] = entry;
        else files.push(entry);
      }
    }
    return Promise.resolve({ ok: true, version: version ?? "baseline", files, edges });
  }

  return {
    id: "fake",
    probe: () => Promise.resolve({ ok: true, version: "fake" }),
    call,
    // mirrors core's guard.evaluate: write/edit paths (and shell redirects)
    // inside project-docs are blocked; everything else is allowed
    guard: (toolName, input) => {
      if (toolName !== "write" && toolName !== "edit" && toolName !== "shell") {
        return { ok: true, data: { decision: "allow", reason: null } };
      }
      const target = typeof input === "object" && input !== null ? String(input.path ?? input.file_path ?? input.target_file ?? input.command ?? input.cmd ?? "") : "";
      const blocked = target.includes("project-docs/docs") || target.includes("project-docs/versions") || target.includes("project-docs/.meta");
      return { ok: true, data: { decision: blocked ? "block" : "allow", reason: blocked ? "project-docs 受 ait-core 保护" : null } };
    },
    inflight: () => 0,
    writeIdle: () => Promise.resolve(),
    dispose: () => Promise.resolve(),
    exportWebGraph,
    // test hooks
    _state: state,
    _evo: evo,
    _isWriteOp: isWriteOp,
  };
}
