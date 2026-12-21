/**
 * spec-service — every spec/chunk data access and core-backed operation of
 * ait-agent, now on top of the CoreGateway (in-process ait-core Node API)
 * instead of the retired Python CLI spawn bridge.
 *
 *   boot        session.get + version.list (short-TTL cached)
 *   info        the 10-type read surface (POST /info) → gateway ops
 *   graph DTO   gateway.exportWebGraph (combined view + parsed bodies)
 *   exec        whitelisted command args → gateway op (reads direct, writes
 *               under the WriteLock, dangerous ones need {confirm:true})
 *   writeChunk  two-phase create with a fresh context token (editor modal)
 *   acceptance  acceptance.run (serialized with writes)
 *
 * spec-evolution/1 projects (usesEvolution, PROTOCOL.md §4): the document
 * calls carry `evolution` — analyze for the background, apply (decisions +
 * graph, assembled by evolution.mjs) for the write — instead of top-level
 * content; legacy projects keep the original two-phase shape.
 *
 * Invariants kept from the CLI era:
 *   - mutating calls only target the current dev version (VERSION_NOT_WRITABLE)
 *   - one write at a time (WRITE_BUSY); the lock stays busy while the gateway
 *     has a write in flight (CORE_STILL_RUNNING) — caches re-invalidated then
 *   - every response keeps the AAP envelope {ok, data?, code?, error?, cmd, durationMs}
 *
 * Core ops take NO --version (ait-core works on the active version); the
 * version parameter survives only as the agent-side writability check.
 * See docs/dto-mapping.md for the field-by-field contract.
 */
import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { CHUNK_ID_RE, ROOT_ID_RE, SEARCH_RE, TIMEOUTS, VERSION_RE, WriteLock, displayCommand } from "./guard.mjs";
import { EVOLUTION_PROTOCOL, analyzeInput, buildApply } from "./evolution.mjs";
import { buildMockReview } from "./review.mjs";
import { assertArgsArray, classifyArgs, execTargetVersion } from "../orchestrator/commands.mjs";
import { INFO_TYPES } from "../protocol/aap.mjs";

const CACHE_TTL_MS = 2_000;
const LAYERS = new Set(["prd", "fsd", "tdd"]);
const ACTIONS = new Set(["add", "modify"]);
/** project-docs 的同级目录（= 项目根）是 codegen 制品的唯一落盘区；docs 仓归 ait-core。 */
const PROJECT_DOCS_DIR = "project-docs";
/** 单个生成制品的大小上限：超了说明围栏里混进了无关内容。 */
const MAX_CODE_BYTES = 2 * 1024 * 1024;
/** mock 阶段的默认验收命令：项目未配置、用户也未给出时用它逐 run 登记（恒通过）。 */
export const DEFAULT_ACCEPTANCE_COMMAND = 'node -e "process.exit(0)"';

/** short-TTL cache with in-flight de-duplication; failures are never pinned */
export function createCache(ttlMs) {
  /** @type {Map<string, {at: number, pending: boolean, promise: Promise<any>}>} */
  const map = new Map();
  return {
    get(key, fn) {
      const hit = map.get(key);
      if (hit && (hit.pending || Date.now() - hit.at < ttlMs)) return hit.promise;
      const entry = { at: 0, pending: true, promise: null };
      const drop = () => {
        if (map.get(key) === entry) map.delete(key);
      };
      entry.promise = fn().then(
        (v) => {
          entry.pending = false;
          entry.at = Date.now();
          if (v && v.ok === false) drop();
          return v;
        },
        (e) => {
          drop();
          throw e;
        },
      );
      map.set(key, entry);
      return entry.promise;
    },
    invalidate() {
      map.clear();
    },
  };
}

const ok200 = (body) => ({ status: 200, body });

/**
 * Two-phase create routing (the former cli-args.mjs, now op-based):
 *   tdd + parent            → tdd.create {id, parent}
 *   fsd + parent [FSD]-…    → fsd.decompose {parentSplit, childRootId}
 *   fsd + parent (PRD root) → fsd.create {id, parent}
 *   otherwise               → <layer>.create {id}
 * `evolution` given → spec-evolution/1 项目：action 与顶层正文互斥，由 evolution
 * 的 analyze/apply 表达（ait-core 对这类项目拒绝不带 evolution 的旧调用）。
 */
export function documentOp(layer, rootChunkId, parent, action, evolution) {
  let op;
  let input;
  if (layer === "tdd" && parent) {
    op = "tdd.create";
    input = { id: rootChunkId, parent, action };
  } else if (layer === "fsd" && parent) {
    if (parent.startsWith("[FSD]")) {
      op = "fsd.decompose";
      input = { parentSplit: parent, childRootId: rootChunkId, action };
    } else {
      op = "fsd.create";
      input = { id: rootChunkId, parent, action };
    }
  } else {
    op = `${layer}.create`;
    input = { id: rootChunkId, action };
    if (parent) input.parent = parent;
  }
  if (!evolution) return { op, input };
  const evolved = { ...input };
  delete evolved.action;
  return { op, input: { ...evolved, evolution } };
}

/** Human-readable create command for confirm modals / audit (content elided). */
export function displayCreateCommand({ layer, rootChunkId, action, parent }) {
  const { op, input } = documentOp(layer, rootChunkId, parent, action);
  const parts = [`ait ${op.replace(".", " ")}`];
  if (input.parentSplit) parts.push(input.parentSplit);
  parts.push(input.id ?? input.childRootId);
  if (input.parent) parts.push("--parent", input.parent);
  parts.push("--action", action, "--content …");
  return parts.join(" ");
}

/**
 * Translate a whitelisted command args array (commands.mjs registry shape)
 * onto a gateway op. Returns {op, input, write, prepare?} or {error}.
 * `prepare`（可选）：执行前的只读准备，把 input 换成最终提交体。
 * @param {string[]} args
 * @param {{acceptancePlan?: (command?: string) => Promise<object>}} [hooks]
 */
function argsToCore(args, hooks = {}) {
  const flag = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const [a, b] = args;
  if (a === "init") {
    // 空白项目初始化：只建 project-docs 骨架，不创建任何版本。
    return { op: "project.init", input: flag("--name") ? { name: flag("--name") } : {}, write: true };
  }
  if (a === "state") return { op: "state.get", input: {}, write: false };
  if (a === "search") return { op: "search.query", input: { query: args[1] }, write: false };
  if (a === "deps") {
    return { op: "graph.query", input: { target: args[1], ...(flag("--direction") ? { direction: flag("--direction") } : {}) }, write: false };
  }
  if (a === "version" && b === "create") return { op: "version.create", input: { version: args[2] }, write: true };
  if (a === "version" && (b === "confirm" || b === "merge")) {
    return { op: `version.${b}`, input: { version: args[2] }, write: true };
  }
  if (a === "version" && b === "revert") {
    // chat 层的 confirm-token 往返已是人工门禁；op 侧 confirm:true 满足
    // core VersionRevertInput 的显式确认要求
    return { op: "version.revert", input: { version: args[2], confirm: true }, write: true };
  }
  if (LAYERS.has(a) && (b === "confirm" || b === "revert")) {
    // core layer confirm/revert take no arguments (active version implied)
    return { op: `${a}.${b}`, input: {}, write: true };
  }
  if (a === "codegen" && b === "prepare") {
    // delivery.prepare registers the delivery and issues a generation_token —
    // a WRITE regardless of the registry's read label. `:TEST` 块（模块验收 /
    // 单测文件）按 ownerChunkId 交付，普通 TDD 根沿用 tddRootId
    const owner = args[2];
    return {
      op: "delivery.prepare",
      input: { [owner.endsWith(":TEST") ? "ownerChunkId" : "tddRootId"]: owner, output: "memory", ...(flag("--version") ? { version: flag("--version") } : {}) },
      write: true,
    };
  }
  if (a === "acceptance" && b === "set") return { op: "acceptance.set", input: {}, write: true, prepare: () => hooks.acceptancePlan() };
  if (a === "acceptance" && b === "run") return { op: "acceptance.run", input: {}, write: true };
  return { error: `命令无法映射到 ait-core 操作: ${args.slice(0, 2).join(" ")}` };
}

/**
 * @param {{gateway: import("./gateway.mjs").CoreGateway, projectRoot: string, audit?: {file: string},
 *          adapterStatus?: () => {id: string|null, ok: boolean}, cacheTtlMs?: number}} deps
 */
export function createSpecService({ gateway, projectRoot, audit, adapterStatus = () => ({ id: null, ok: false }), cacheTtlMs = CACHE_TTL_MS }) {
  const cache = createCache(cacheTtlMs);
  const lock = new WriteLock({ idle: () => gateway.writeIdle() });
  /** project_model 探测结果（进程内不变）；undefined = 尚未探测 */
  let projectModel;

  /**
   * 项目是否走 spec-evolution/1。新协议项目的 `<layer>.create` 必须带 evolution
   * （否则 core 报 EVOLUTION_REQUIRED）；旧项目保持原两阶段调用。路由真源在
   * ait-core，这里只读它公开的 project_model，不自己判断存储格式。
   */
  async function usesEvolution() {
    if (projectModel === undefined) {
      const r = await gateway.call("project.init", { check: true }, { timeoutMs: TIMEOUTS.read });
      projectModel = r.ok && typeof r.data?.project_model === "string" ? r.data.project_model : "legacy-v019";
    }
    return projectModel === EVOLUTION_PROTOCOL;
  }

  /** 本版本 PRD 已记录的完整原始诉求；尚未记录（或读不到）→ undefined。 */
  async function prdOriginalRequest(version) {
    const r = await gateway.call("version.inspect", { version }, { timeoutMs: TIMEOUTS.read });
    return r.ok && typeof r.data?.evolution?.original_request === "string" ? r.data.evolution.original_request : undefined;
  }

  /**
   * `fsd.confirm` 的提交体。spec-evolution/1 项目冻结 FSD 必须带接口评审：先只读取
   * 评审上下文，再附一份 mock 评审提交（见 review.mjs）。取不到上下文（阶段不对、
   * 层未就绪等）就不带 review 原样提交，让 core 给出权威错误；旧协议项目为 {}。
   */
  async function fsdConfirmInput() {
    if (!(await usesEvolution())) return {};
    const ctx = await gateway.call("fsd.confirm", { reviewContext: true }, { timeoutMs: TIMEOUTS.read });
    return ctx.ok ? { review: buildMockReview(ctx.data) } : {};
  }

  /**
   * `/ait acceptance set` 的提交体。新协议下验收必须是一份覆盖当前 TEST 图全部
   * required_runs 的计划（只存命令报 ACCEPTANCE_PLAN_REQUIRED）：从 acceptance.show
   * 读出 run 清单逐条绑定命令。命令来自项目已有配置；未配置时用 mock 默认命令
   * （命令面不接受自定义命令——见 commands.mjs）。旧协议项目只保存命令。
   */
  async function acceptancePlan(command) {
    const shown = await gateway.call("acceptance.show", {}, { timeoutMs: TIMEOUTS.read });
    if (!shown.ok) return shown;
    const layered = shown.data?.layered;
    if (!layered) return { ok: true, input: { command: command ?? shown.data?.command ?? DEFAULT_ACCEPTANCE_COMMAND } };
    const cmd = command ?? layered.command ?? DEFAULT_ACCEPTANCE_COMMAND;
    const runs = (layered.required_runs ?? []).map((run) => ({ id: run.id, testChunkId: run.test_chunk, command: cmd }));
    return { ok: true, input: { command: cmd, ...(runs.length ? { plan: { protocol: "spec-evolution/1", version: "current", runs } } : {}) } };
  }

  // ── boot ─────────────────────────────────────────────────────────────────

  function loadBoot() {
    return cache.get("boot", async () => {
      const [sess, versions] = await Promise.all([
        gateway.call("session.get"),
        gateway.call("version.list"),
      ]);
      if (!sess.ok) {
        return { ok: false, code: "CORE_UNAVAILABLE", cause: sess.code, error: sess.error, state: { ok: false, code: sess.code, error: sess.error } };
      }
      if (!versions.ok) {
        return { ok: false, code: "CORE_UNAVAILABLE", cause: versions.code, error: versions.error, state: { ok: true, version: sess.data.active_version, phase: sess.data.phase } };
      }
      // session.get is authoritative for the developing version
      const realDev = sess.data.active_version ?? null;
      let list = versions.data.versions ?? [];
      if (realDev && !list.some((v) => v.version === realDev)) {
        list = [{ version: realDev, title: null, phase: sess.data.phase ?? "empty", merged: false, created_at: null, merged_at: null, based_on: null }, ...list];
      }
      const devVersion = realDev ?? list.find((v) => !v.merged)?.version ?? null;
      return {
        ok: true,
        versions: list.map((v) => ({
          version: v.version,
          status: v.merged ? "merged" : (v.phase ?? "developing"),
          created_at: v.created_at ?? null,
          merged_at: v.merged_at ?? null,
          based_on: v.based_on ?? null,
        })),
        state: { ok: true, version: realDev, phase: sess.data.phase ?? null },
        phase: sess.data.phase ?? null,
        devVersion,
      };
    });
  }

  async function getPhase() {
    const b = await loadBoot();
    return b.ok ? b.phase : null;
  }

  /**
   * 编排层显式推进版本 phase。10 态顺序与跳步校验由 ait-core 的 PHASE_ORDER
   * 单点把关；此处只做参数收口与回执规范化，不复制顺序表。
   * @param {{version: string, phase: string}} body
   */
  async function advancePhase(body) {
    const version = body?.version;
    const phase = body?.phase;
    if (typeof version !== "string" || version.length === 0
      || typeof phase !== "string" || phase.length === 0) {
      return { ok: false, code: "BAD_ARGS", error: "version 与 phase 必填" };
    }
    const result = await gateway.call("version.advancePhase", { version, phase });
    if (!result.ok) {
      return { ok: false, code: result.code ?? "PHASE_TRANSITION_INVALID", error: result.error ?? "相位推进失败" };
    }
    return { ok: true, phase: result.data?.phase ?? phase };
  }

  /** Web graph DTO ({files, edges}) for a version — cached; orchestrator target resolution uses files[]. */
  function loadSpecgraph(version) {
    return cache.get(`specgraph:${version}`, () => gateway.exportWebGraph(version));
  }

  async function getDevVersion() {
    const b = await loadBoot();
    return b.ok ? b.devVersion : null;
  }

  /** null when `version` is the current dev version, else an error payload. */
  async function checkWritable(version) {
    const boot = await loadBoot();
    if (!boot.ok) return { ok: false, code: boot.code, error: boot.error ?? "ait-core 不可用" };
    if (!boot.devVersion || version !== boot.devVersion) {
      return {
        ok: false,
        code: "VERSION_NOT_WRITABLE",
        error: `版本 ${version} 不是当前开发版本（${boot.devVersion ?? "无开发中版本"}），只读`,
      };
    }
    return null;
  }

  /**
   * Run a mutating operation under the global write lock. Resolves to
   * `{busy: true}` when another write holds it; caches are invalidated
   * afterwards (also once a CORE_STILL_RUNNING write really settles).
   */
  async function underWriteLock(fn) {
    if (lock.busy) return { busy: true };
    try {
      return { busy: false, result: await lock.run(fn) };
    } finally {
      cache.invalidate();
      gateway.writeIdle().then(() => cache.invalidate()).catch(() => {});
    }
  }

  const busyReply = (meta) => {
    Object.assign(meta, { ok: false, code: "WRITE_BUSY" });
    return { status: 409, body: { ok: false, code: "WRITE_BUSY", error: "有写操作进行中，请等待其完成后重试" } };
  };

  async function boot(meta) {
    const b = await loadBoot();
    meta.ok = b.ok;
    meta.code = b.ok ? null : b.code;
    const adapter = adapterStatus();
    const common = {
      project: path.basename(projectRoot),
      projectRoot,
      aitBin: { bin: "ait-core", how: gateway.id },
      auditFile: audit?.file ?? null,
      agentProvider: { id: adapter.id ?? null, ok: !!adapter.ok },
    };
    if (!b.ok) {
      return ok200({
        ok: false,
        code: b.code,
        cause: b.cause ?? null,
        error: b.error ?? "ait-core 不可用",
        ...common,
        versions: { versions: [] },
        state: b.state,
        phase: null,
        devVersion: null,
      });
    }
    return ok200({
      ok: true,
      ...common,
      versions: { versions: b.versions },
      state: b.state,
      phase: b.phase,
      devVersion: b.devVersion,
      writeBusy: lock.busy || gateway.inflight() > 0,
    });
  }

  // ── info: the 10-type read surface (dto-mapping.md §2) ──────────────────

  const SCOPE_RE = /^(prd|fsd|tdd|baseline|all)$/;
  const DIRECTION_RE = /^(in|out|both)$/;

  async function info(body, meta) {
    const params = (body && typeof body.params === "object" && !Array.isArray(body.params)) ? body.params : {};
    const type = body?.type;
    const bad = (error) => ({ status: 400, body: { ok: false, code: "BAD_ARGS", error } });
    if (typeof type !== "string" || !INFO_TYPES.includes(type)) {
      return bad(`type 必须是 ${INFO_TYPES.join(" | ")} 之一`);
    }
    const versionParam = () => {
      const v = params.version;
      if (typeof v !== "string" || (v !== "baseline" && !VERSION_RE.test(v))) return undefined;
      return v;
    };
    /** @type {{op: string, input: object}|null} */
    let call = null; // graph handled separately
    switch (type) {
      case "state": {
        if (params.version !== undefined && versionParam() === undefined) return bad("params.version 须为 vX.Y 或 baseline");
        const v = versionParam();
        call = { op: "state.get", input: v && v !== "baseline" ? { version: v } : {} };
        break;
      }
      case "versions": {
        call = { op: "version.list", input: {} };
        break;
      }
      case "version": {
        const v = params.version;
        if (typeof v !== "string" || !VERSION_RE.test(v)) return bad("params.version 必填（如 v2.0）");
        call = { op: "version.status", input: { version: v } };
        break;
      }
      case "graph": {
        const v = params.version ?? "baseline";
        if (v !== "baseline" && !VERSION_RE.test(v)) return bad("params.version 须为 vX.Y 或 baseline");
        meta.args = [v];
        const data = await cache.get(`specgraph:${v}`, () => gateway.exportWebGraph(v));
        meta.ok = data.ok;
        meta.code = data.code ?? null;
        if (!data.ok) {
          return ok200({ ok: false, type, version: v, code: data.code, error: data.error, cmd: "core graph export" });
        }
        // graph_schema（ait-specgraph/2）透传给上层编排：覆盖分析等规则随图格式而异
        return ok200({ ok: true, type, version: v, files: data.files, edges: data.edges, ...(data.graph_schema ? { graph_schema: data.graph_schema } : {}),
          ...(data.version_confirmed === undefined ? {} : { version_confirmed: data.version_confirmed }),
          ...(data.pending === undefined ? {} : { pending: data.pending }),
          cmd: "core graph export" });
      }
      case "relations": {
        const chunk = params.chunk;
        if (typeof chunk !== "string" || !CHUNK_ID_RE.test(chunk)) return bad("params.chunk 必填（chunk id）");
        call = { op: "graph.query", input: { target: chunk, direction: "both" } };
        break;
      }
      case "deps": {
        const chunk = params.chunk;
        if (typeof chunk !== "string" || !CHUNK_ID_RE.test(chunk)) return bad("params.chunk 必填（chunk id）");
        const dir = params.direction ?? "both";
        if (!DIRECTION_RE.test(dir)) return bad("params.direction 须为 in|out|both");
        call = { op: "graph.query", input: { target: chunk, direction: dir } };
        break;
      }
      case "impact": {
        const chunk = params.chunk;
        if (typeof chunk !== "string" || !CHUNK_ID_RE.test(chunk)) return bad("params.chunk 必填（chunk id）");
        call = { op: "graph.impact", input: { target: chunk } };
        break;
      }
      case "search": {
        const q = params.query;
        if (typeof q !== "string" || !SEARCH_RE.test(q)) return bad("params.query 必填（无前导横线、无控制字符）");
        const scope = params.scope;
        if (scope !== undefined && !SCOPE_RE.test(scope)) return bad("params.scope 须为 baseline|all");
        call = {
          op: "search.query",
          input: { query: q, ...(scope && scope !== "all" ? { scope: scope === "prd" ? "baseline" : scope } : {}) },
        };
        break;
      }
      case "summary": {
        const scope = params.scope ?? "all";
        if (!SCOPE_RE.test(scope)) return bad("params.scope 须为 prd|fsd|tdd|all");
        call = { op: "search.baselineSummary", input: scope === "all" ? {} : { scope } };
        break;
      }
      case "validate": {
        if (params.version !== undefined && versionParam() === undefined) return bad("params.version 须为 vX.Y 或 baseline");
        const v = versionParam();
        call = { op: "graph.validateNewModel", input: v && v !== "baseline" ? { version: v } : {} };
        break;
      }
    }
    const cmd = `core ${call.op}`;
    meta.args = [call.op];
    const result = await gateway.call(call.op, call.input, { timeoutMs: TIMEOUTS.read });
    Object.assign(meta, { ok: result.ok, code: result.ok ? null : result.code ?? null });
    if (type === "impact" && result.ok) {
      return ok200({ ok: true, type, target: params.chunk, ...result.data, cmd, durationMs: result.durationMs });
    }
    return ok200({
      ok: result.ok,
      type,
      ...(result.ok ? { data: result.data } : { code: result.code, error: result.error }),
      cmd,
      durationMs: result.durationMs,
    });
  }

  // ── exec: whitelisted command args → gateway op ─────────────────────────

  /**
   * Whitelisted exec. Returns the same envelope for GUI and chat callers:
   * CONFIRM_REQUIRED (409) carries {dangerous, cmd, args, reason, impact}.
   */
  async function exec(body, meta) {
    const { args } = body ?? {};
    const invalid = assertArgsArray(args);
    if (invalid) return { status: 400, body: { ok: false, error: invalid, code: "BAD_ARGS" } };
    const verdict = classifyArgs(args);
    meta.args = args;
    meta.kind = verdict.kind;
    if (verdict.kind === "invalid" || verdict.kind === "discussion" || verdict.kind === "codegen") {
      return { status: 400, body: { ok: false, error: verdict.reason, code: "BAD_ARGS" } };
    }
    const mapped = argsToCore(args, { acceptancePlan });
    if (mapped.error) {
      return { status: 400, body: { ok: false, error: mapped.error, code: "BAD_ARGS" } };
    }
    const cmd = displayCommand(args);
    if (!mapped.write) {
      const result = await gateway.call(mapped.op, mapped.input, { timeoutMs: verdict.timeoutMs });
      Object.assign(meta, { ok: result.ok, code: result.ok ? null : result.code ?? null });
      return ok200({ ...result, cmd });
    }
    const target = execTargetVersion(args);
    if (target !== null) {
      const denied = await checkWritable(target);
      if (denied) {
        Object.assign(meta, denied);
        return { status: 409, body: { ...denied, cmd } };
      }
    }
    if (verdict.kind === "dangerous" && body.confirm !== true) {
      Object.assign(meta, { ok: false, code: "CONFIRM_REQUIRED" });
      return {
        status: 409,
        body: { ok: false, error: verdict.reason, code: "CONFIRM_REQUIRED", dangerous: true, cmd, args, reason: verdict.reason, impact: verdict.impact },
      };
    }
    // 只读准备（FSD 接口评审、验收计划）：人工门禁通过后、拿写锁之前完成
    if (mapped.op === "fsd.confirm") mapped.input = await fsdConfirmInput();
    if (mapped.prepare) {
      const prepared = await mapped.prepare();
      if (!prepared.ok) return ok200({ ...prepared, cmd });
      mapped.input = prepared.input;
    }
    const locked = await underWriteLock(() => gateway.call(mapped.op, mapped.input, { timeoutMs: verdict.timeoutMs }));
    if (locked.busy) return busyReply(meta);
    Object.assign(meta, { ok: locked.result.ok, code: locked.result.ok ? null : locked.result.code ?? null });
    return ok200({ ...locked.result, cmd });
  }

  // ── two-phase document write (editor modal + chat commit) ───────────────

  async function writeChunk(body, meta) {
    const { layer, rootChunkId, version, action = "add", content, parent } = body ?? {};
    meta.kind = "write";
    const bad = (error) => ({ status: 400, body: { ok: false, error, code: "BAD_ARGS" } });
    if (!LAYERS.has(layer)) return bad("layer must be prd|fsd|tdd");
    if (!ACTIONS.has(action)) return bad("action must be add|modify");
    if (typeof rootChunkId !== "string" || !ROOT_ID_RE.test(rootChunkId)) return bad("rootChunkId must look like [PRD]-name");
    if (typeof version !== "string" || !VERSION_RE.test(version)) return bad("version is required (e.g. v2.96)");
    if (typeof content !== "string" || !content.trim()) return bad("content is required");
    if (parent !== undefined && parent !== null && (typeof parent !== "string" || !CHUNK_ID_RE.test(parent))) {
      return bad("parent must be a chunk id like [FSD]-name:split");
    }
    meta.cmd = `${layer} create`;
    meta.args = [rootChunkId, "--action", action, ...(parent ? ["--parent", parent] : [])];
    const cmd = displayCreateCommand({ layer, rootChunkId, action, parent });
    const denied = await checkWritable(version);
    if (denied) {
      Object.assign(meta, denied);
      return { status: 409, body: { ...denied, cmd } };
    }
    if (body.confirm !== true) {
      Object.assign(meta, { ok: false, code: "CONFIRM_REQUIRED" });
      return { status: 409, body: { ok: false, error: "chunk 落盘为写操作，需在确认弹窗中执行", code: "CONFIRM_REQUIRED", dangerous: true, cmd } };
    }
    // stage 1: prepare (no content — read-only in core) harvests a fresh token.
    // spec-evolution/1 项目改走 analyze：手填正文同样要先分析再按 decisions 提交
    // （core 对这类项目拒绝跳过分析的旧写入）；PRD 的原始诉求须已记录。
    const evolution = await usesEvolution();
    const userRequest = evolution && layer === "prd" ? await prdOriginalRequest(version) : undefined;
    if (evolution && layer === "prd" && userRequest === undefined) {
      return ok200({
        ok: false, code: "PRD_REQUEST_REQUIRED", stage: "prepare", cmd,
        error: "新协议项目的 PRD 首次写入必须先记录本版本的原始诉求：请在对话里发起 PRD 讨论并说明诉求",
      });
    }
    const { op, input } = documentOp(layer, rootChunkId, parent || undefined, action, evolution ? analyzeInput(userRequest) : undefined);
    const prepare = await gateway.call(op, input, { timeoutMs: TIMEOUTS.read });
    if (!prepare.ok) return ok200({ ...prepare, stage: "prepare", cmd });
    const token = prepare.data?.context_token;
    const apply = evolution
      ? buildApply({ markdown: content, meta: null, evolution: prepare.data?.evolution, layer, rootChunkId, parent: parent || undefined, userRequest })
      : null;
    if (apply && !apply.ok) return ok200({ ...apply, stage: "prepare", cmd });
    // stage 2: write under the lock with the token
    const locked = await underWriteLock(() =>
      gateway.call(op, apply
        ? { ...input, contextToken: token, evolution: apply.evolution }
        : { ...input, content, ...(token ? { contextToken: token } : { skipContext: true }) }),
    );
    if (locked.busy) return busyReply(meta);
    Object.assign(meta, { ok: locked.result.ok, code: locked.result.ok ? null : locked.result.code ?? null });
    return ok200({ ...locked.result, stage: "write", cmd });
  }

  /** Not a version mutation but serialized with writes so it never observes
   * a half-written version. */
  async function acceptanceRun(meta) {
    meta.args = ["acceptance", "run"];
    const locked = await underWriteLock(() => gateway.call("acceptance.run", {}, { timeoutMs: TIMEOUTS.acceptance }));
    if (locked.busy) return busyReply(meta);
    Object.assign(meta, { ok: locked.result.ok, code: locked.result.ok ? null : locked.result.code ?? null });
    return ok200({ ...locked.result, cmd: "ait acceptance run" });
  }

  // ── orchestrator entry points (discussion/codegen tasks) ───────────────

  /**
   * Discussion prepare: two-phase create stage 1 (no content) → DiscussionResult.
   * `evolution` = analyze 入参（spec-evolution/1 项目）；省略即旧协议的 prepare。
   */
  function prepareDiscussion({ layer, rootChunkId, parent, action, evolution }) {
    const { op, input } = documentOp(layer, rootChunkId, parent ?? undefined, action, evolution);
    return gateway.call(op, input, { timeoutMs: TIMEOUTS.read });
  }

  /** Codegen prepare: delivery.prepare in memory mode → MemoryDelivery. */
  function prepareCodegen({ tddRootId, version }) {
    // `:TEST` 块（模块验收 / 单测文件）按 ownerChunkId 交付；普通 TDD 根沿用 tddRootId
    const owner = { [tddRootId.endsWith(":TEST") ? "ownerChunkId" : "tddRootId"]: tddRootId };
    return gateway.call("delivery.prepare", { ...owner, output: "memory", ...(version ? { version } : {}) }, { timeoutMs: TIMEOUTS.codegen });
  }

  /**
   * Two-phase create stage 2 with an externally verified token (chat commit).
   * `evolution` = apply 入参（spec-evolution/1 项目）：此时不传顶层 content。
   */
  function writeProvidedToken({ layer, rootChunkId, parent, action, content, token, evolution }) {
    const { op, input } = documentOp(layer, rootChunkId, parent ?? undefined, action, evolution);
    return gateway.call(
      op,
      evolution
        ? { ...input, contextToken: token }
        : { ...input, content, ...(token ? { contextToken: token } : { skipContext: true }) },
      { timeoutMs: TIMEOUTS.write },
    );
  }

  // ── codegen 制品落盘（模型只读，写盘由本层确定性代码完成）───────────────

  /**
   * target_file 收口：只允许项目根（project-docs 的同级）内的相对路径，且
   * 不得落进 project-docs/（那是 ait-core 的独占写域）。
   * @param {unknown} targetFile
   * @returns {{file: string}|{code: string, error: string}}
   */
  function resolveCodePath(targetFile) {
    if (typeof targetFile !== "string" || targetFile.trim() === "") {
      return { code: "TARGET_FILE_REQUIRED", error: "交付未声明 target_file，无法落盘" };
    }
    if (path.isAbsolute(targetFile)) {
      return { code: "TARGET_FILE_INVALID", error: `target_file 必须是项目根内的相对路径：${targetFile}` };
    }
    const base = path.resolve(projectRoot);
    const file = path.resolve(base, targetFile);
    const rel = path.relative(base, file);
    if (rel === "" || path.isAbsolute(rel) || rel === ".." || rel.startsWith(`..${path.sep}`)) {
      return { code: "TARGET_FILE_INVALID", error: `target_file 越出项目根：${targetFile}` };
    }
    const docsRel = path.relative(path.join(base, PROJECT_DOCS_DIR), file);
    if (docsRel === "" || (!path.isAbsolute(docsRel) && docsRel !== ".." && !docsRel.startsWith(`..${path.sep}`))) {
      return { code: "TARGET_FILE_INVALID", error: `target_file 不能落在 ${PROJECT_DOCS_DIR}/ 内：${targetFile}` };
    }
    return { file };
  }

  /**
   * 把 codegen 草案写进交付声明的 target_file（项目根 = project-docs 的同级），
   * 随后用 delivery.prepare 签发的 generation_token 登记生成回执。
   * 只有这一条确定性写路径：路径由交付决定，内容由围栏决定。
   * @param {{version: string, targetFile: string|null, content: string, token?: string|null}} input
   */
  async function writeCode({ version, targetFile, content, token }) {
    if (typeof version !== "string" || !VERSION_RE.test(version)) {
      return { ok: false, code: "BAD_ARGS", error: "version is required (e.g. v2.96)" };
    }
    if (typeof content !== "string" || content.trim() === "") {
      return { ok: false, code: "NO_CODE_DRAFT", error: "没有可落盘的代码草稿" };
    }
    // 围栏正文已被裁掉首尾空白；补一个结尾换行，避免落盘文件末尾缺行
    const body = content.endsWith("\n") ? content : `${content}\n`;
    const bytes = Buffer.byteLength(body, "utf8");
    if (bytes > MAX_CODE_BYTES) {
      return { ok: false, code: "CODE_TOO_LARGE", error: `代码草案 ${bytes} 字节，超过 ${MAX_CODE_BYTES} 上限` };
    }
    const denied = await checkWritable(version);
    if (denied) return { ok: false, ...denied };
    const resolved = resolveCodePath(targetFile);
    if (resolved.error) return { ok: false, code: resolved.code, error: resolved.error };

    const locked = await underWriteLock(async () => {
      const temp = `${resolved.file}.ait-tmp-${process.pid}-${Date.now()}`;
      try {
        await fsp.mkdir(path.dirname(resolved.file), { recursive: true });
        await fsp.writeFile(temp, body, "utf8");
        await fsp.rename(temp, resolved.file);
      } catch (err) {
        await fsp.rm(temp, { force: true }).catch(() => {});
        return { ok: false, code: "CODE_WRITE_FAILED", error: `写入 ${targetFile} 失败：${err.message}` };
      }
      const sha256 = crypto.createHash("sha256").update(Buffer.from(body, "utf8")).digest("hex");
      let receipt = null;
      if (typeof token === "string" && token !== "") {
        const r = await gateway.call("generation.registerReceipt", { generationToken: token }, { timeoutMs: TIMEOUTS.write });
        receipt = r.ok ? { ok: true, ...r.data } : { ok: false, code: r.code ?? "RECEIPT_FAILED", error: r.error ?? null };
      }
      return { ok: true, targetFile, file: resolved.file, sha256, bytes, receipt };
    });
    if (locked.busy) return { ok: false, code: "WRITE_BUSY", error: "有写操作进行中，请等待其完成后重试" };
    return locked.result;
  }

  return {
    gateway,
    projectRoot,
    lock,
    boot,
    info,
    exec,
    writeChunk,
    acceptanceRun,
    loadBoot,
    loadSpecgraph,
    getPhase,
    advancePhase,
    getDevVersion,
    checkWritable,
    usesEvolution,
    prdOriginalRequest,
    underWriteLock,
    prepareDiscussion,
    prepareCodegen,
    writeProvidedToken,
    writeCode,
    invalidate: () => cache.invalidate(),
  };
}
