/**
 * session-service — chat sessions, task orchestration and the draft commit
 * loop (successor of ait-web/server/chat-service.mjs).
 *
 * Session = one chat dialog opened by the console (openSession). Its id is
 * the adapter's session id, so live sessions and history share one id space.
 * A session may carry an active task:
 *   discussion — two-phase create (no content) → background + context_token
 *                → LLM discussion → ````ait-chunk draft → v3 direct-land into
 *                the version workspace (draft-guard pre-scan, then the same
 *                locked write path as /ait commit; failure falls back to the
 *                draft awaiting /ait commit or a rewrite — see landChunkDraft)
 *   codegen    — codegen prepare → realpath + sha256 verified bundle → LLM
 *                → ````code draft written straight to the delivery's target_file
 *                (the project root, sibling of project-docs). The model stays
 *                read-only: this layer owns the single write path.
 * Starting another task in the same session replaces the task but keeps the
 * conversation. The task context is injected in front of the next user turn.
 *
 * sendMessage routes the input:
 *   plain text          → one LLM turn
 *   /ait <read|write>   → executed via the command registry → command_result
 *   /ait <dangerous>    → confirm_required (the console re-posts exec with
 *                         confirm:true after the user confirms — stateless)
 *   /ait <layer> create → resolve target (needs_input when ambiguous) →
 *                         activate discussion → LLM turn
 *   /ait codegen …      → activate codegen → LLM turn
 *
 * Commit hard rules (unchanged): intent 原样回填 (token bound) / draft temp
 * files only under os.tmpdir() / re-prepare and compare the token before
 * writing (CONTEXT_TOKEN_STALE voids the draft); validation failures count
 * retries (max 3 → MANUAL_TAKEOVER).
 *
 * Lifecycle: idle sessions are released after TTL (60s sweep), at most
 * MAX_SESSIONS live (LRU). Releasing only frees runtime state — history
 * stays in the adapter's store.
 */
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { extractFence } from "../core/fence.mjs";
import { CHUNK_ID_RE, CODEGEN_OWNER_RE, ROOT_ID_RE, VERSION_RE, displayCommand } from "../core/guard.mjs";
import { analyzeInput, buildApply, readDecisions } from "../core/evolution.mjs";
import { displayCreateCommand } from "../core/spec-service.mjs";
import { SESSION_ID_RE } from "../protocol/aap.mjs";
import { parseInput, toIntent } from "./command-parser.mjs";
import { classifyArgs, execTargetVersion, listCommands, withDefaultVersion } from "./commands.mjs";
import { guardDraftContent } from "./draft-guard.mjs";
import { resolveSkills } from "../skills/index.mjs";
import {
  CODE_FENCE,
  DEFAULT_CODEGEN_ASK,
  DEFAULT_DISCUSSION_ASK,
  DRAFT_FENCE,
  MAX_BUNDLE_BUDGET,
  buildChatSystemPrompt,
  buildCodegenContext,
  buildDiscussionContext,
  buildEvolutionContext,
  buildSkillContext,
  composeTurn,
  splitInjected,
  summarizeBackground,
  trimBackground,
} from "./prompts.mjs";

export const SESSION_TTL_MS = 30 * 60_000;
export const MAX_SESSIONS = 8;
const MAX_RETRIES = 3;
const SWEEP_MS = 60_000;
/** A confirm card lives at most 10 minutes, whatever happens to the UI. */
const CONFIRM_TTL_MS = 10 * 60_000;
const LAYERS = new Set(["prd", "fsd", "tdd"]);
const ACTIONS = new Set(["add", "modify"]);

const reply = (status, body) => ({ status, body });
const notFound = (id) => reply(404, { ok: false, code: "SESSION_NOT_FOUND", error: `unknown chat session ${id}` });

function titleOf(meta) {
  if (meta.kind === "discussion") return `${meta.layer.toUpperCase()} · ${meta.target} · ${meta.version}`;
  if (meta.kind === "codegen") return `CODEGEN · ${meta.target} · ${meta.version}`;
  return "对话";
}

/**
 * 项目根必须是**独立** git 仓：version confirm / merge 会把宿主仓的未提交改动提交
 * 为该版本的制品绑定。项目目录嵌在另一个仓里时，这次提交落在外层仓上（还可能被
 * 外层仓的 hook 拒绝），而报错信息指向的是外层仓，用户极容易误判成 AIT 坏了。
 * 返回 null = 可以继续（独立仓或根本不是 git 仓，后者 core 记 git unavailable）。
 */
async function foreignRepoOf(projectRoot) {
  const git = (args) => new Promise((resolve) => {
    execFile("git", args, { cwd: projectRoot, timeout: 5000 }, (err, stdout) => {
      resolve(err ? "" : String(stdout).trim());
    });
  });
  const top = await git(["rev-parse", "--show-toplevel"]);
  if (!top) return null;
  const [repo, root] = await Promise.all([
    realpath(top).catch(() => top),
    realpath(projectRoot).catch(() => projectRoot),
  ]);
  return repo === root ? null : top;
}

/** 草稿抽取的多级兜底（真实模型偏差都在这三条里）：
 * ① done.text = 最后一条 assistant 消息；② 一轮里有多条 assistant 消息时，
 * 草稿可能在更早的一条 → 用本轮全部流式文本再抽一次；
 * ③ 围栏没写 info（```…<!-- @id:…-->```）→ 允许按 chunk 标记认领。 */
function findDraft(finalText, streamed, fence) {
  for (const text of [finalText, streamed]) {
    if (!text) continue;
    const hit = extractFence(text, fence);
    if (hit) return hit;
  }
  for (const text of [finalText, streamed]) {
    if (!text) continue;
    const hit = extractFence(text, fence, { untagged: true });
    if (hit) return hit;
  }
  return null;
}

/**
 * @param {{spec: ReturnType<import("../core/spec-service.mjs").createSpecService>,
 *          adapter: import("../adapters/adapter.mjs").LlmAdapter|null,
 *          adapterStatus?: () => {id: string|null, ok: boolean, reason?: string|null},
 *          projectRoot: string, ttlMs?: number, maxSessions?: number, debug?: {log(src: string, kind: string, data?: object): void}}} deps
 */
export function createSessionService({
  spec,
  adapter,
  adapterStatus = () => ({ id: adapter?.id ?? null, ok: !!adapter }),
  projectRoot,
  ttlMs = SESSION_TTL_MS,
  maxSessions = MAX_SESSIONS,
  debug,
}) {
  /** @type {Map<string, any>} */
  const sessions = new Map();
  const systemPrompt = buildChatSystemPrompt();

  // ── lifecycle ────────────────────────────────────────────────────────────

  function release(id) {
    const s = sessions.get(id);
    if (!s) return false;
    sessions.delete(id);
    // every subscriber end gets a final `closed` event, then its stream ends
    const line = `data: ${JSON.stringify({ type: "closed", sessionId: id, reason: "released" })}\n\n`;
    for (const w of s.subscribers) {
      try {
        w.write(line);
        w.end?.();
      } catch {
        // a broken subscriber never blocks the release
      }
    }
    s.subscribers.clear();
    if (s.adapterBound) Promise.resolve(adapter?.close(id)).catch(() => {});
    return true;
  }

  function sweep(now = Date.now()) {
    for (const [id, s] of sessions) {
      if (s.turnActive || s.subscribers.size > 0) continue; // defer: an end is still listening
      if (now - s.lastActiveAt > ttlMs) release(id);
    }
  }

  function makeRoom() {
    while (sessions.size >= maxSessions) {
      let victim = null;
      for (const s of sessions.values()) {
        if (s.turnActive || s.subscribers.size > 0) continue; // defer while an end listens
        if (!victim || s.lastActiveAt < victim.lastActiveAt) victim = s;
      }
      if (!victim) victim = [...sessions.values()].sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
      release(victim.id);
    }
  }

  const sweeper = setInterval(() => sweep(), SWEEP_MS);
  sweeper.unref?.();

  async function disposeAll() {
    clearInterval(sweeper);
    for (const id of [...sessions.keys()]) release(id);
    await adapter?.dispose?.();
  }

  function register(id, { meta, adapterBound }) {
    makeRoom();
    const now = Date.now();
    const s = {
      id,
      meta,
      adapterBound,
      task: null,
      pendingContext: null,
      contextGen: 0,
      createdAt: now,
      lastActiveAt: now,
      turnActive: false,
      abortRequested: false,
      status: adapterBound ? "idle" : "degraded",
      // v2.0 delivery + subscription state
      seq: 0,
      subscribers: new Set(),
      eventLog: [],
      turnId: 0,
      turnLen: 0,
      pendingConfirm: null,
    };
    sessions.set(id, s);
    return s;
  }

  function infoOf(s) {
    const t = s.task;
    return {
      id: s.id,
      live: true,
      title: titleOf(s.meta),
      meta: s.meta,
      kind: t?.type ?? "chat",
      layer: t?.type === "discussion" ? t.layer : t?.type === "codegen" ? "codegen" : null,
      version: t?.version ?? null,
      intent: t?.intent ?? null,
      status: t?.status ?? s.status,
      hasDraft: !!t?.draft,
      retries: t?.retries ?? 0,
      turnActive: s.turnActive,
      agentStarted: s.adapterBound,
    };
  }

  function persistMeta(s, meta) {
    s.meta = meta;
    if (s.adapterBound) Promise.resolve(adapter.updateMeta?.(s.id, { ...meta, title: titleOf(meta) })).catch(() => {});
  }

  // ── task activation ──────────────────────────────────────────────────────

  /**
   * 旧图项目的相位推进（tdd-confirm → codegen → version-confirm 由 agent 显式推进）。
   * ait-specgraph/2 没有这一步：core 在 version confirm 成功时自行推进，且没有
   * advancePhase 操作——生成是否完成以 generation 的回执为准（见图 DTO 的 generated）。
   */
  const canAdvancePhase = async () => typeof spec.advancePhase === "function" && !(await spec.usesEvolution());

  /** 讨论背景 → 注入下一次 LLM 调用的上下文块（旧协议 / spec-evolution/1 各自呈现）。
   *  第九版本：按 task.intent 选 skill（如 decompose → ait-fsd-decompose），作为块尾附在
   *  [用户消息] 之前——手输与主图表单装配命中同一注入点。 */
  function contextBlock(t, phase, bundle) {
    const scope = { version: t.version, phase, layer: t.layer, target: t.intent.target, action: t.intent.action, parent: t.intent.parent ?? undefined };
    const base = t.evolution ? buildEvolutionContext({ ...scope, bundle }) : buildDiscussionContext({ ...scope, background: trimBackground(bundle) });
    const skill = buildSkillContext(resolveSkills(t.intent));
    return skill ? `${base}\n\n${skill}` : base;
  }

  /**
   * 设置下一轮要注入的上下文。llmTurn 收尾按「本轮开始后未被重新设置过」判定已消费
   * （contextGen 比较），不能按内容比较：落盘后重新 prepare 的背景可能与本轮注入的
   * 一字不差（内容相同、令牌不同），按内容比较会把刚刷新的背景误当成已消费而清掉。
   */
  function setPendingContext(s, block) {
    s.contextGen += 1;
    s.pendingContext = block;
  }

  async function activateDiscussion(s, { layer, rootChunkId, version, action, parent, userRequest }) {
    if (!LAYERS.has(layer)) return { ok: false, error: "layer must be prd|fsd|tdd", code: "BAD_ARGS" };
    if (!ACTIONS.has(action)) return { ok: false, error: "action must be add|modify", code: "BAD_ARGS" };
    if (typeof rootChunkId !== "string" || !ROOT_ID_RE.test(rootChunkId)) {
      return { ok: false, error: "rootChunkId must look like [PRD]-name", code: "BAD_ARGS" };
    }
    if (typeof version !== "string" || !VERSION_RE.test(version)) {
      return { ok: false, error: "version is required (e.g. v2.96)", code: "BAD_ARGS" };
    }
    if (parent !== undefined && parent !== null && (typeof parent !== "string" || !CHUNK_ID_RE.test(parent))) {
      return { ok: false, error: "parent must be a chunk id like [FSD]-name:split", code: "BAD_ARGS" };
    }
    const cmd = displayCreateCommand({ layer, rootChunkId, action, parent });
    // stage 1: discussion prepare via the gateway (core works on the active
    // version; the agent-side writability check below already pinned `version`)
    const denied = await spec.checkWritable(version);
    if (denied) return { ok: false, stage: "prepare", ...denied, cmd };
    // spec-evolution/1 项目：PRD 以用户原话为本版本的原始诉求（首次 apply 后冻结，
    // 之后 analyze 必须逐字相同）。尚未记录时没有可 analyze 的诉求——不取背景，
    // 等用户的第一条消息到来再 analyze（见 llmTurn）。
    const evolution = await spec.usesEvolution();
    const request = userRequest ?? (evolution && layer === "prd" ? await spec.prdOriginalRequest(version) : undefined);
    const awaitingRequest = evolution && layer === "prd" && request === undefined;
    const prepare = awaitingRequest
      ? { ok: true, data: {} }
      : await spec.prepareDiscussion({ layer, rootChunkId, parent: parent ?? undefined, action, evolution: evolution ? analyzeInput(request) : undefined });
    if (!prepare.ok) return { ok: false, stage: "prepare", ...prepare, cmd };
    const bundle = prepare.data ?? {};
    if (!awaitingRequest && !bundle.context_token) {
      return { ok: false, stage: "prepare", error: "prepare_discussion missing context_token", code: "NO_TOKEN", cmd };
    }
    const phase = await spec.getPhase();
    s.task = {
      type: "discussion",
      layer,
      version,
      // decompose 判定与 spec-service.documentOp 对齐：只有 FSD 层且 parent 是 FSD split
      // 才是 fsd.decompose；parent=[PRD]-… 是派生物（fsd.create），不能误注入 decompose skill。
      intent: { target: rootChunkId, parent: parent ?? null, action, operation: layer === "fsd" && typeof parent === "string" && parent.startsWith("[FSD]") ? "decompose" : "create" },
      token: bundle.context_token ?? null,
      background: evolution ? null : trimBackground(bundle),
      evolution,
      userRequest: request ?? null,
      awaitRequest: awaitingRequest,
      draft: null,
      retries: 0,
      status: "discussing",
    };
    setPendingContext(s, awaitingRequest ? null : contextBlock(s.task, phase, bundle));
    persistMeta(s, {
      kind: "discussion", layer, target: rootChunkId, version, action, parent: parent ?? null,
      ...(request === undefined ? {} : { userRequest: request }),
    });
    return { ok: true, awaitingRequest, summary: awaitingRequest ? null : summarizeBackground(bundle), cmd };
  }

  async function activateCodegen(s, { tddRootChunkId, version }) {
    if (typeof tddRootChunkId !== "string" || !CODEGEN_OWNER_RE.test(tddRootChunkId)) {
      return { ok: false, error: "tddRootChunkId must look like [TDD]-name", code: "BAD_ARGS" };
    }
    if (typeof version !== "string" || !VERSION_RE.test(version)) {
      return { ok: false, error: "version is required (e.g. v2.96)", code: "BAD_ARGS" };
    }
    const cmd = displayCommand(["codegen", "prepare", tddRootChunkId, "--version", version]);
    const denied = await spec.checkWritable(version);
    if (denied) return { ok: false, stage: "prepare", ...denied, cmd };
    // delivery.prepare (memory mode) registers the delivery and issues a
    // generation_token — a core write, hence under the lock
    const locked = await spec.underWriteLock(() => spec.prepareCodegen({ tddRootId: tddRootChunkId, version }));
    if (locked.busy) return { ok: false, stage: "prepare", code: "WRITE_BUSY", error: "有写操作进行中，请等待其完成后重试", cmd };
    const prepare = locked.result;
    if (!prepare.ok) return { ok: false, stage: "prepare", ...prepare, cmd };
    const meta = prepare.data ?? {};
    if (typeof meta.content !== "string") {
      return { ok: false, stage: "prepare", error: "delivery.prepare missing content (memory mode)", code: "NO_BUNDLE", cmd };
    }
    let bundle = meta.content;
    let truncatedAt = null;
    if (bundle.length > MAX_BUNDLE_BUDGET) {
      bundle = bundle.slice(0, MAX_BUNDLE_BUDGET) + "\n…（注入截断）";
      truncatedAt = MAX_BUNDLE_BUDGET;
    }
    const targetFile = meta.target_file ?? null;
    s.task = {
      type: "codegen",
      layer: "codegen",
      version,
      intent: { target: tddRootChunkId, target_file: targetFile, sha256: meta.sha256 ?? null, generation_token: meta.generation_token ?? null },
      draft: null,
      retries: 0,
      status: "discussing",
    };
    setPendingContext(s, buildCodegenContext({ version, tdd: tddRootChunkId, targetFile: targetFile ?? "?", bundle, truncatedAt }));
    persistMeta(s, { kind: "codegen", target: tddRootChunkId, version, targetFile });
    return { ok: true, targetFile, sha256: meta.sha256 ?? null, bytes: meta.bytes ?? null, truncatedAt, cmd };
  }

  function activate(s, task) {
    if (task?.type === "discussion") return activateDiscussion(s, task);
    if (task?.type === "codegen") return activateCodegen(s, task);
    return Promise.resolve({ ok: false, code: "BAD_ARGS", error: "task.type must be discussion|codegen" });
  }

  /**
   * codegen 草案落盘：写进交付声明的 target_file（项目根，project-docs 的同级）。
   * 路径只来自 bundle 的 target_file，内容只来自 code 围栏——模型全程只读。
   */
  function landCodeDraft(task) {
    return spec.writeCode({
      version: task.version,
      targetFile: task.intent.target_file,
      content: task.draft?.markdown ?? "",
      token: task.intent.generation_token ?? null,
    });
  }

  /**
   * 讨论草稿直写版本工作区（v3 第 5 条，plan1）：落盘链与 `/ait commit`
   * 完全同一条（写锁 + re-prepare token 比对），只是不再等待用户点采纳。
   * 落盘前先过内容预扫描（fail-late 防御第 3 层，见 draft-guard.mjs）；
   * CONTEXT_TOKEN_STALE 等失败语义与手动 commit 一致（草稿作废转 discussing）。
   * @returns {Promise<{ok: boolean, code?: string, error?: string, data?: object, stage?: string}>}
   */
  async function landChunkDraft(s) {
    const t = s.task;
    // spec-evolution/1 只提交实际增改的 chunk，草稿可以不带根 chunk；归属检查在 buildApply 里做
    const scan = t.evolution ? { ok: true } : guardDraftContent(t.intent.target, t.draft?.markdown ?? "");
    if (!scan.ok) return scan;
    const locked = await spec.underWriteLock(() => commitDraft(s));
    if (locked.busy) {
      return { ok: false, code: "WRITE_BUSY", error: "有写操作进行中，请等待其完成后重试" };
    }
    return locked.result;
  }

  function taskEventOf(s, result) {
    const t = s.task;
    return {
      type: "background",
      task: {
        type: t.type,
        layer: t.layer,
        version: t.version,
        target: t.intent.target,
        ...(t.type === "discussion" ? { action: t.intent.action, parent: t.intent.parent } : {}),
        ...(t.type === "codegen" ? { targetFile: result.targetFile, sha256: result.sha256, bytes: result.bytes, truncatedAt: result.truncatedAt } : {}),
      },
      summary: result.summary ?? null,
      cmd: result.cmd,
    };
  }

  // ── open / list / info / history / resume ────────────────────────────────

  async function newSession(meta) {
    if (adapter) {
      try {
        const { sessionId } = await adapter.openSession({ cwd: projectRoot, systemPrompt, meta: { ...meta, title: titleOf(meta) } });
        if (SESSION_ID_RE.test(sessionId)) return register(sessionId, { meta, adapterBound: true });
        console.error(`[ait-agent] adapter returned an unsafe session id — degraded`);
      } catch (err) {
        console.error(`[ait-agent] adapter openSession failed: ${err.message}`);
      }
    }
    return register(`local-${crypto.randomBytes(8).toString("hex")}`, { meta, adapterBound: false });
  }

  /** POST /sessions {task?} — every console dialog opens a fresh session. */
  async function open(body, meta) {
    // v2.0: {resumeOf: id} continues a history session (replaces POST /:id/resume)
    if (body?.resumeOf !== undefined) {
      const resumeOf = String(body.resumeOf);
      if (!SESSION_ID_RE.test(resumeOf)) return reply(400, { ok: false, code: "BAD_ARGS", error: "invalid session id" });
      meta.kind = "chat";
      return resume(resumeOf, meta);
    }
    const task = body?.task ?? null;
    if (task !== null && (typeof task !== "object" || !["discussion", "codegen"].includes(task.type))) {
      return reply(400, { ok: false, code: "BAD_ARGS", error: "task.type must be discussion|codegen" });
    }
    // activate BEFORE adapter.openSession: a failed prepare must not leave an
    // empty JSONL history behind. The holder is a detached session record;
    // activate() only fills task/pendingContext/meta on it.
    const holder = { task: null, pendingContext: null, contextGen: 0, meta: { kind: "chat" } };
    let activated = null;
    if (task) {
      meta.args = [task.layer ?? "codegen", task.rootChunkId ?? task.tddRootChunkId, "--version", task.version].filter((a) => typeof a === "string");
      activated = await activate(holder, task);
      if (!activated.ok) {
        Object.assign(meta, { ok: false, code: activated.code });
        return reply(200, activated);
      }
    }
    const s = await newSession(holder.meta);
    if (holder.task) {
      s.task = holder.task;
      s.pendingContext = holder.pendingContext;
    }
    meta.ok = true;
    const status = adapterStatus();
    return reply(200, {
      ok: true,
      sessionId: s.id,
      provider: status.id,
      agentStarted: s.adapterBound,
      session: infoOf(s),
      ...(activated ? { ...activated, kind: s.task.type === "codegen" ? "codegen" : "spec" } : {}),
    });
  }

  async function list({ limit = 50 } = {}, meta) {
    const live = [...sessions.values()].map(infoOf);
    let history = [];
    if (adapter) {
      try {
        history = await adapter.listSessions({ limit: Math.max(1, Math.min(200, limit)) });
      } catch (err) {
        console.error(`[ait-agent] listSessions failed: ${err.message}`);
      }
    }
    const liveIds = new Set(live.map((s) => s.id));
    const sessionsOut = [
      ...live.map((s) => ({ id: s.id, title: s.title, meta: s.meta, live: true, createdAt: null, updatedAt: null, messageCount: null })),
      ...history.filter((h) => !liveIds.has(h.id)).map((h) => ({ ...h, live: false })),
    ];
    meta.ok = true;
    return reply(200, { ok: true, sessions: sessionsOut });
  }

  async function info(id) {
    const s = sessions.get(id);
    if (s) return reply(200, { ok: true, session: infoOf(s) });
    return notFound(id);
  }

  async function messages(id, meta, afterSeq) {
    // v2.0: afterSeq cursor → in-memory event backlog of a live session
    if (afterSeq !== undefined && afterSeq !== null && afterSeq !== "") {
      const s = sessions.get(id);
      const n = Number(afterSeq);
      if (s && Number.isInteger(n) && n >= 0) {
        const events = s.eventLog.filter((e) => (e.seq ?? 0) > n);
        meta.ok = true;
        return reply(200, { ok: true, sessionId: id, live: true, afterSeq: n, nextSeq: s.seq, events });
      }
    }
    if (!adapter) return reply(503, { ok: false, code: "ADAPTER_UNAVAILABLE", error: "LLM adapter 不可用，无历史会话" });
    let raw;
    try {
      raw = await adapter.getMessages(id);
    } catch (err) {
      if (err.code === "SESSION_NOT_FOUND") return notFound(id);
      throw err;
    }
    const out = raw.map((m) => {
      if (m.role !== "user") return m;
      const { injected, text } = splitInjected(m.text);
      return injected ? { ...m, text, injected } : m;
    });
    meta.ok = true;
    return reply(200, { ok: true, sessionId: id, live: sessions.has(id), messages: out });
  }

  /** Continue a history session; a discussion task re-fetches its background (old token is stale). */
  async function resume(id, meta) {
    const existing = sessions.get(id);
    if (existing) {
      // v2.0: resuming a live session re-fetches its task background (old token is void)
      let reactivated = null;
      let warning = null;
      const t = existing.task;
      if (t?.type === "discussion") {
        const res = await activateDiscussion(existing, {
          layer: t.layer,
          rootChunkId: t.intent.target,
          version: t.version,
          action: t.intent.action,
          parent: t.intent.parent ?? undefined,
          userRequest: t.userRequest ?? undefined,
        });
        if (res.ok) reactivated = res;
        else warning = `讨论背景重新获取失败（${res.code}）：${res.error ?? ""}`;
      } else if (t?.type === "codegen") {
        const res = await activateCodegen(existing, { tddRootChunkId: t.intent.target, version: t.version });
        if (res.ok) reactivated = res;
        else warning = `codegen bundle 重新获取失败（${res.code}）：${res.error ?? ""}`;
      }
      return reply(200, {
        ok: true,
        sessionId: id,
        session: infoOf(existing),
        reactivated: !!(reactivated?.ok),
        ...(reactivated?.ok ? { background: taskEventOf(existing, reactivated) } : {}),
        ...(warning ? { warning } : {}),
      });
    }
    if (!adapter) return reply(503, { ok: false, code: "ADAPTER_UNAVAILABLE", error: "LLM adapter 不可用，无法继续历史会话" });
    let resumed;
    try {
      resumed = await adapter.resumeSession(id, { systemPrompt });
    } catch (err) {
      if (err.code === "SESSION_NOT_FOUND") return notFound(id);
      throw err;
    }
    const histMeta = resumed.meta ?? { kind: "chat" };
    const s = register(id, { meta: { kind: "chat" }, adapterBound: true });
    let activated = null;
    let warning = null;
    const dev = await spec.getDevVersion();
    if (histMeta.kind === "discussion" && histMeta.version === dev) {
      activated = await activateDiscussion(s, {
        layer: histMeta.layer,
        rootChunkId: histMeta.target,
        version: histMeta.version,
        action: histMeta.action ?? "modify",
        parent: histMeta.parent ?? undefined,
        userRequest: typeof histMeta.userRequest === "string" ? histMeta.userRequest : undefined,
      });
      if (!activated.ok) warning = `讨论背景重新获取失败（${activated.code}）：${activated.error ?? ""}`;
    } else if (histMeta.kind === "codegen" && histMeta.version === dev) {
      activated = await activateCodegen(s, { tddRootChunkId: histMeta.target, version: histMeta.version });
      if (!activated.ok) warning = `codegen bundle 重新获取失败（${activated.code}）：${activated.error ?? ""}`;
    } else if (histMeta.kind !== "chat") {
      warning = `历史任务所属版本 ${histMeta.version ?? "?"} 不是当前开发版本，已作为普通对话继续`;
    }
    if (!s.task) persistMeta(s, histMeta.kind === "chat" || warning ? { kind: "chat" } : histMeta);
    meta.ok = true;
    return reply(200, {
      ok: true,
      sessionId: id,
      session: infoOf(s),
      reactivated: !!(activated && activated.ok),
      ...(activated?.ok ? { background: taskEventOf(s, activated) } : {}),
      ...(warning ? { warning } : {}),
    });
  }

  // ── one turn ─────────────────────────────────────────────────────────────

  /** Pre-SSE validation: answered as plain JSON before the stream opens. */
  function checkTurn(id, body) {
    const { text, refs } = body ?? {};
    if (typeof text !== "string" || !text.trim()) return reply(400, { ok: false, code: "BAD_ARGS", error: "text is required" });
    if (refs !== undefined && (!Array.isArray(refs) || refs.length > 16)) {
      return reply(400, { ok: false, code: "BAD_ARGS", error: "refs must be an array (max 16)" });
    }
    if (!sessions.has(id)) return notFound(id);
    return null;
  }

  function abortTurn(id) {
    const s = sessions.get(id);
    if (!s?.turnActive) return false;
    s.abortRequested = true;
    if (s.adapterBound) Promise.resolve(adapter.abort(id)).catch(() => {});
    return true;
  }




  // eventLog budgets: by TURNS (not event count — a turn is one LLM reply)
  // plus a byte ceiling so a runaway turn cannot grow memory without bound.
  const EVENT_LOG_MAX_TURNS = 200;
  const EVENT_LOG_MAX_BYTES = 4 * 1024 * 1024;

  const entryBytes = (e) => (typeof e.text === "string" ? e.text.length + 64 : 128);

  /** Drop head entries beyond the turn / byte budgets (never the running turn). */
  function trimEventLog(s) {
    const log = s.eventLog;
    let drop = 0;
    const minTurn = s.turnId - EVENT_LOG_MAX_TURNS + 1;
    while (drop < log.length && (log[drop].turnId ?? 0) < minTurn) drop++;
    if (drop >= log.length) {
      log.splice(0, drop);
      return;
    }
    let bytes = 0;
    for (const e of log) bytes += entryBytes(e);
    while (drop < log.length - 1 && bytes > EVENT_LOG_MAX_BYTES && (log[drop].turnId ?? 0) < s.turnId) {
      bytes -= entryBytes(log[drop]);
      drop++;
    }
    if (drop > 0) log.splice(0, drop);
  }

  /**
   * Live: every event goes to subscribers as its own SSE line. Memoized in
   * eventLog: adjacent text_delta of the SAME turn merge into one entry
   * {type:"text_delta", turnId, offset, text} — its seq stays the seq it was
   * created with, so an afterSeq replay hands the client the turn's full
   * text from `offset` on and the client dedupes by (turnId, offset). Any
   * non-delta event (tool_use, done, …) naturally closes the merge window.
   */
  function broadcast(s, ev) {
    const event =
      ev.type === "text_delta" && typeof ev.text === "string"
        ? { ...ev, turnId: s.turnId, offset: s.turnLen, seq: ++s.seq }
        : { ...ev, seq: ++s.seq };
    if (event.type === "text_delta") s.turnLen += event.text.length;
    const line = `data: ${JSON.stringify(event)}\n\n`;
    // debug trace: every structured event a subscriber receives (deltas and heartbeats are skipped)
    if (event.type !== "text_delta" && event.type !== "progress") debug?.log("agent", `event.${event.type}`, { session: s.id, turn: s.turnId, ...event });
    for (const w of s.subscribers) {
      try {
        w.write(line);
      } catch {
        // a broken subscriber never blocks the others (nor the turn)
      }
    }
    if (event.type === "text_delta") {
      const last = s.eventLog[s.eventLog.length - 1];
      if (last && last.type === "text_delta" && last.turnId === event.turnId) last.text += event.text;
      else s.eventLog.push(event);
    } else {
      s.eventLog.push({ ...event, turnId: s.turnId });
    }
    trimEventLog(s);
    return event;
  }

  /**
   * GET /sessions/:id/events — register one SSE subscriber end. Synchronous
   * (single JS turn): the `ready{lastSeq}` event, the afterSeq backlog
   * replay and the live registration happen atomically — no event can slip
   * between them.
   */
  function subscribe(id, writer, afterSeq) {
    const s = sessions.get(id);
    if (!s) return notFound(id);
    s.lastActiveAt = Date.now();
    const write = (ev) => writer.write(`data: ${JSON.stringify(ev)}\n\n`);
    write({ type: "ready", lastSeq: s.seq });
    if (afterSeq !== undefined && afterSeq !== null && afterSeq !== "") {
      const n = Number(afterSeq);
      if (Number.isInteger(n) && n >= 0) {
        for (const e of s.eventLog) {
          if ((e.seq ?? 0) > n) write(e);
        }
      }
    }
    s.subscribers.add(writer);
    return reply(200, { ok: true, sessionId: id, subscribers: s.subscribers.size, lastSeq: s.seq });
  }

  /** Subscriber went away: only that end is removed — never aborts a turn. */
  function unsubscribe(id, writer) {
    const s = sessions.get(id);
    if (s) {
      s.subscribers.delete(writer);
      return reply(200, { ok: true, sessionId: id, subscribers: s.subscribers.size });
    }
    return notFound(id);
  }

  function tokensEqual(a, b) {
    if (typeof a !== "string" || typeof b !== "string") return false;
    const x = Buffer.from(a, "utf-8");
    const y = Buffer.from(b, "utf-8");
    return x.length === y.length && crypto.timingSafeEqual(x, y);
  }

  /**
   * POST /sessions/:id/messages — delivery only (v2.0).
   * Receipt: 202 {ok, accepted, seq} / 409 TURN_IN_PROGRESS (+ busy broadcast).
   * Execution events go to every subscriber via broadcast.
   */
  function deliver(id, body) {
    const s = sessions.get(id);
    if (!s) return notFound(id);
    const { text, refs } = body ?? {};
    if (typeof text !== "string" || !text.trim()) return reply(400, { ok: false, code: "BAD_ARGS", error: "text is required" });
    if (refs !== undefined && (!Array.isArray(refs) || refs.length > 16)) {
      return reply(400, { ok: false, code: "BAD_ARGS", error: "refs must be an array (max 16)" });
    }

    // control command (abort): jumps the queue, never enters history
    const parsed = parseInput(text);
    if (parsed.type === "command" && parsed.tokens[0] === "abort") {
      const aborted = s.turnActive || (s.adapterBound && !!adapter.isTurnActive?.(id));
      if (aborted) abortTurn(id);
      broadcast(s, { type: "done", text: "", aborted: !!aborted });
      return reply(202, { ok: true, accepted: true, control: "abort", seq: s.seq });
    }

    if (s.turnActive || (s.adapterBound && adapter.isTurnActive?.(id))) {
      broadcast(s, { type: "busy", code: "TURN_IN_PROGRESS", message: "上一轮对话仍在进行或收尾中，请稍后再发" });
      return reply(409, { ok: false, code: "TURN_IN_PROGRESS", error: "上一轮对话仍在进行或收尾中，请稍后再发" });
    }

    s.turnActive = true;
    s.abortRequested = false;
    s.lastActiveAt = Date.now();
    // debug trace: the exact text this turn was started with (command or chat)
    debug?.log("agent", "deliver", { session: id, turn: s.turnId + 1, text, refs: refs ?? [] });
    s.turnId += 1; // a fresh turn: its text_delta merge window starts empty
    s.turnLen = 0;
    broadcast(s, { type: "user_input", text, refs: refs ?? [] });
    // the receipt is flushed by the HTTP layer in this same tick; the turn
    // starts on the next microtask so first-round events can never race it
    const seqAtReceipt = s.seq;
    queueMicrotask(() => {
      runTurn(s, text, refs ?? []).catch((err) => {
        broadcast(s, { type: "error", code: "AGENT_ERROR", message: `turn failed: ${err.message}` });
        s.turnActive = false;
        s.lastActiveAt = Date.now();
      });
    });
    return reply(202, { ok: true, accepted: true, seq: seqAtReceipt });
  }

  /** One accepted turn: every produced event is broadcast (v2.0). */
  async function runTurn(s, text, refs) {
    let sawDone = false;
    try {
      const parsed = parseInput(text);
      let events;
      if (parsed.type === "error") {
        events = [{ type: "error", code: parsed.code, message: parsed.message }];
      } else if (parsed.type === "text") {
        events = llmTurn(s, parsed.text, refs);
      } else {
        const intent = toIntent(parsed.tokens);
        events = intent.type === "error" ? [{ type: "error", code: intent.code, message: intent.message }] : runCommand(s, intent, refs);
      }
      for await (const ev of events) {
        if (s.abortRequested) return;
        if (ev.type === "done") sawDone = true;
        broadcast(s, ev);
      }
      if (!sawDone && !s.abortRequested) broadcast(s, { type: "done", text: "" });
    } finally {
      s.turnActive = false;
      s.abortRequested = false;
      s.lastActiveAt = Date.now();
    }
  }

  async function* llmTurn(s, text, refs) {
    if (!s.adapterBound) {
      const st = adapterStatus();
      yield { type: "error", code: "ADAPTER_UNAVAILABLE", message: `LLM adapter ${st.id ?? ""} 不可用${st.reason ? `（${st.reason}）` : ""}，对话降级：/ait 命令仍可执行。` };
      return;
    }
    // spec-evolution/1 的 PRD：用户的第一条消息就是本版本的原始诉求，带着它 analyze
    if (s.task?.type === "discussion" && s.task.awaitRequest) {
      const t = s.task;
      const res = await activateDiscussion(s, {
        layer: t.layer,
        rootChunkId: t.intent.target,
        version: t.version,
        action: t.intent.action,
        parent: t.intent.parent ?? undefined,
        userRequest: text,
      });
      if (!res.ok) {
        yield { type: "error", code: res.code ?? "PREPARE_FAILED", message: `讨论背景获取失败（${res.code ?? ""}）：${res.error ?? ""}` };
        return;
      }
      yield taskEventOf(s, res);
    }
    s.autoCorrections = 0;
    yield* llmAttempt(s, text, refs);
  }

  /** Automatic correction calls per turn: one more chance for a fixable draft, then the real error goes to the user. */
  const MAX_AUTO_CORRECTIONS = 1;

  /** These failures say nothing about the draft's content: retrying with the same background cannot fix them. */
  const NOT_CORRECTABLE = new Set([
    "WRITE_BUSY",
    "CONTEXT_TOKEN_STALE",
    "CORE_TIMEOUT",
    "CORE_UNAVAILABLE",
    "CORE_STILL_RUNNING",
    "NO_DRAFT",
    "MANUAL_TAKEOVER",
    "VERSION_NOT_WRITABLE",
    "CONFIRM_REQUIRED",
  ]);

  /**
   * One model call + the landing of its draft. A draft the ait-core gate rejects for a content
   * reason (scope, contract, coverage…) gets one correction call in the same turn, with the
   * issues verbatim — the old flow relied on the user noticing the error and resending.
   */
  async function* llmAttempt(s, text, refs) {
    const context = s.pendingContext;
    const contextGen = s.contextGen;
    const prompt = composeTurn(context, text, refs);
    // debug trace: the full prompt handed to the LLM (injected background + user text)
    debug?.log("llm", "prompt", { session: s.id, turn: s.turnId, injectedContext: !!context, prompt });
    const task = s.task;
    if (task) task.status = task.draft ? "drafting" : "discussing";
    let delivered = false;
    /** 落盘失败且草稿保留时置位：本轮的讨论背景留给纠错重试轮（见 finally） */
    let keepContext = false;
    /** 落盘被 ait-core 内容类拒绝时置位：本次 adapter 轮次收尾后发起的纠错提示 */
    let correction = null;
    /** 本轮流式文本：done.text 只带最后一条 assistant 消息，多消息轮次会漏掉草稿 */
    let streamed = "";
    try {
      for await (const ev of adapter.prompt(s.id, prompt)) {
        s.lastActiveAt = Date.now();
        if (s.abortRequested) return;
        if (ev.type === "text_delta" && typeof ev.text === "string") streamed += ev.text;
        if (ev.type === "done") {
          delivered = true;
          if (task) {
            const fence = task.type === "codegen" ? CODE_FENCE : DRAFT_FENCE;
            let draft = findDraft(ev.text ?? "", streamed, fence);
            // spec-evolution/1 另读 ait-decisions 结构说明（可缺省），落盘时与正文一起装配；
            // 没有正文围栏但带了合法 ait-decisions = 不带正文变化的草稿（仅图变化 / 完整空差异）
            const meta = task.evolution ? readDecisions(ev.text ?? "", streamed) : null;
            if (draft === null && task.type === "discussion" && meta?.ok) draft = "";
            if (draft !== null) {
              task.draft = { markdown: draft, meta };
              if (task.type === "codegen") {
                // 代码直接落到 target_file（project-docs 同级），不需要用户复制/采纳
                const landed = await landCodeDraft(task);
                if (landed.ok) {
                  task.status = "committed";
                  yield {
                    type: "code_written",
                    kind: "code",
                    targetFile: landed.targetFile,
                    file: landed.file,
                    sha256: landed.sha256,
                    bytes: landed.bytes,
                    receipt: landed.receipt ?? null,
                  };
                } else {
                  task.status = "drafting";
                  yield { type: "draft", kind: "code", markdown: draft };
                  yield {
                    type: "error",
                    code: landed.code ?? "CODE_WRITE_FAILED",
                    message: `代码落盘失败，已退回草稿：${landed.error ?? ""}`,
                  };
                }
              } else {
                // v3 第 5 条：讨论草稿直写版本工作区（对齐 codegen 直落盘模式）。
                // 失败一律退回草稿等 /ait commit / 下一轮重写，不丢内容。
                const landed = await landChunkDraft(s);
                if (landed.ok) {
                  // 先回显草稿正文（对话可见；仅图变化时没有正文），再宣告已落盘与落盘后的 phase
                  if (draft) yield { type: "draft", kind: "chunk", markdown: draft };
                  yield {
                    type: "draft_written",
                    kind: "chunk",
                    layer: task.layer,
                    version: task.version,
                    target: task.intent.target,
                    data: landed.data ?? null,
                    phase: (await spec.getPhase()) ?? null,
                  };
                } else {
                  // CONTEXT_TOKEN_STALE 时 commitDraft 已清草稿转 discussing——
                  // 此时不再回显已被作废的草稿；其余失败保留草稿供重试。
                  if (task.draft) {
                    task.status = "drafting";
                    if (draft) yield { type: "draft", kind: "chunk", markdown: draft };
                    // 背景同样保留：没有提交协议与讨论来源，重试轮产出的草稿无法通过层门禁
                    keepContext = true;
                  }
                  // 内容类拒绝（范围 / 契约 / 覆盖…）：issues 原样回灌，同一轮内自动纠错一次；
                  // 纠错后仍被拒、或属于背景类错误，才带着真实原因作为错误结束本轮。
                  // 纠错调用要等本次 adapter 轮次收尾后才能发起（见循环之后）。
                  if (!landed.stillRunning && landed.code && !NOT_CORRECTABLE.has(landed.code) && (s.autoCorrections ?? 0) < MAX_AUTO_CORRECTIONS) {
                    correction = { code: landed.code };
                    correction.text = [
                      `[AIT 校验失败 · ${landed.code}] ${landed.error ?? ""}`,
                      task.evolution
                        ? "请严格按上述 issues 修正（只改被点名的部分），然后重新输出完整的 ait-chunk 与 ait-decisions 两段围栏；不要解释。"
                        : `请根据上述错误修正草稿，并重新输出完整的 \`${DRAFT_FENCE}\` 围栏草稿（外层 4 反引号）。`,
                    ].join("\n");
                  } else {
                    yield {
                      type: "error",
                      code: landed.code ?? "DRAFT_WRITE_FAILED",
                      message: `草稿落盘失败：${landed.error ?? ""}`,
                    };
                  }
                }
              }
            } else if (!ev.aborted && !ev.isError) {
              // 讨论轮结束却没有围栏：让控制台能给出可操作的提示，而不是静默失败
              yield {
                type: "draft_missing",
                kind: task.type === "codegen" ? "code" : "chunk",
                text: streamed.trim()
                  ? `本轮回复里没有找到 \`\`\`\`${fence} 围栏（可能用了 3 个反引号、围栏未闭合，或本轮只是澄清提问）`
                  : "本轮模型没有输出任何内容",
              };
            }
          }
        }
        // 还有纠错轮时，本次 adapter 的 done 不是本轮的结束：不外发，避免前端提前收尾
        if (!(correction && ev.type === "done")) yield ev;
        if (correction) break;
      }
    } catch (err) {
      correction = null;
      yield { type: "error", code: err.code ?? "AGENT_ERROR", message: `agent turn failed: ${err.message}` };
    } finally {
      // the context reached the model only when the turn completed（落盘失败的重试轮沿用同一背景）
      if (delivered && s.contextGen === contextGen && !keepContext) s.pendingContext = null;
    }
    if (correction) {
      s.autoCorrections = (s.autoCorrections ?? 0) + 1;
      yield {
        type: "progress",
        op: "correct",
        message: `草稿被 ait-core 拒绝（${correction.code}），带着 issues 自动纠错重试…`,
      };
      yield* llmAttempt(s, correction.text, refs);
    }
  }

  async function resolveDiscussionTarget(intent) {
    const dev = await spec.getDevVersion();
    const version = intent.version ?? dev;
    if (!version) {
      return { error: { type: "error", code: "VERSION_NOT_WRITABLE", message: "当前没有开发中版本：先执行 /ait version create <vX.Y>" } };
    }
    const graph = await spec.loadSpecgraph(version);
    const files = graph.ok ? graph.files : [];
    const layerRoots = files.filter((f) => f.layer === intent.layer).map((f) => f.id);
    let chunkId = intent.chunkId;
    if (!chunkId) {
      if (intent.layer === "prd" && layerRoots.length === 1) {
        chunkId = layerRoots[0];
      } else {
        const L = intent.layer.toUpperCase();
        return {
          error: {
            type: "needs_input",
            field: "chunkId",
            options: layerRoots,
            message: layerRoots.length
              ? `请指定目标 ${L} 根 chunk：/ait ${intent.layer} create <[${L}]-id> "<意图>"（候选见 options；新文档请给新 id）`
              : `当前没有 ${L} 文档：请给出新文档的根 id，如 /ait ${intent.layer} create [${L}]-my-feature${intent.layer === "prd" ? "" : " --parent <上层 chunk>"} "<意图>"`,
            usage: `/ait ${intent.layer} create <[${L}]-id> "${intent.text || "<意图>"}"`,
          },
        };
      }
    }
    const exists = files.some((f) => f.id === chunkId);
    return { target: { layer: intent.layer, rootChunkId: chunkId, version, action: intent.action ?? (exists ? "modify" : "add"), parent: intent.parent ?? undefined } };
  }

  async function* runCommand(s, intent, refs) {
    if (intent.type === "help") {
      yield { type: "command_result", command: "help", ok: true, data: { commands: listCommands() } };
      return;
    }
    if (intent.type === "discussion") {
      const resolved = await resolveDiscussionTarget(intent);
      if (resolved.error) {
        yield resolved.error;
        return;
      }
      const t = resolved.target;
      // debug trace: the target the agent resolved the create command to (the command text is in the deliver entry)
      debug?.log("agent", "discussion.target", { session: s.id, layer: t.layer, target: t.rootChunkId, parent: t.parent ?? null, action: t.action, version: t.version });
      yield { type: "command_started", command: `${t.layer} create`, display: displayCreateCommand(t).replace(" --content …", "") };
      // 命令里的"意图"即 PRD 的原始诉求；FSD/TDD 继承 PRD 的诉求，不另传
      const res = await activateDiscussion(s, { ...t, userRequest: t.layer === "prd" ? intent.text || undefined : undefined });
      if (!res.ok) {
        yield { type: "command_result", command: `${t.layer} create`, ok: false, code: res.code, error: res.error, stage: res.stage, cmd: res.cmd };
        return;
      }
      if (!res.awaitingRequest) yield taskEventOf(s, res);
      // Stage 1 (prepare_discussion) is complete here; the LLM discussion
      // follows. Without a result the command card stays "执行中…" all turn.
      yield {
        type: "command_result",
        command: `${t.layer} create`,
        ok: true,
        data: {
          prepare: "discussion",
          anchors: res.summary?.anchors?.length ?? 0,
          related: res.summary?.related?.length ?? 0,
          ...(res.awaitingRequest ? { awaitingRequest: true } : {}),
        },
      };
      // PRD 原始诉求尚未给出：不替用户编诉求，等下一条消息（它将成为 userRequest）
      if (!res.awaitingRequest) yield* llmTurn(s, intent.text || DEFAULT_DISCUSSION_ASK, refs);
      return;
    }
    if (intent.type === "codegen") {
      const version = intent.version ?? (await spec.getDevVersion());
      if (!version) {
        yield { type: "error", code: "VERSION_NOT_WRITABLE", message: "当前没有开发中版本，无法 codegen" };
        return;
      }
      yield { type: "command_started", command: "codegen prepare", display: displayCommand(["codegen", "prepare", intent.tdd, "--version", version]) };
      const res = await activateCodegen(s, { tddRootChunkId: intent.tdd, version });
      if (!res.ok) {
        yield { type: "command_result", command: "codegen prepare", ok: false, code: res.code, error: res.error, stage: res.stage, cmd: res.cmd };
        return;
      }
      yield taskEventOf(s, res);
      // codegen prepare 在 ait-core 是纯读（零副作用），相位由编排层在成功后推进：
      // 只走 generic 分支的话，chat 里的 codegen 永远停在 tdd-confirm，前端 STEP 9/10
      // 会永久 locked（报告 P6）。先清缓存，避免拿 2s TTL 的旧 phase 判空。
      spec.invalidate?.();
      let phase = await spec.getPhase();
      if (phase === "tdd-confirm" && await canAdvancePhase()) {
        const advanced = await spec.advancePhase({ version, phase: "codegen" });
        if (!advanced.ok) {
          yield {
            type: "command_result", command: "codegen prepare", ok: false, code: advanced.code,
            error: `相位推进失败：${advanced.error}`, cmd: res.cmd,
          };
          return;
        }
        spec.invalidate?.();
        phase = await spec.getPhase();
      }
      yield { type: "command_result", command: "codegen prepare", ok: true, data: { prepare: "codegen", bytes: res.bytes ?? null }, phase };
      yield* llmTurn(s, intent.text || DEFAULT_CODEGEN_ASK, refs);
      return;
    }
    // exec-able command
    const dev = await spec.getDevVersion();
    const args = withDefaultVersion(intent.args, dev);
    const verdict = classifyArgs(args);
    if (verdict.kind === "invalid") {
      yield { type: "error", code: "UNKNOWN_COMMAND", message: `${verdict.reason}（/ait help 查看可用命令）` };
      return;
    }
    const command = verdict.spec.path.join(" ");
    const display = displayCommand(args);
    yield { type: "command_started", command, display };
    if (verdict.kind === "control") {
      // abort reached the generic path (normally handled at delivery)
      abortTurn(s.id);
      yield { type: "done", text: "", aborted: true };
      return;
    }

    const needsConfirm = !!verdict.spec.needsConfirm || verdict.kind === "dangerous";
    if (needsConfirm) {
      const tokenIdx = args.indexOf("--confirm-token");
      const token = tokenIdx >= 0 ? args[tokenIdx + 1] : undefined;
      const target = execTargetVersion(args);
      const denied = target !== null ? await spec.checkWritable(target) : null;
      if (denied) {
        yield { type: "command_result", command, ok: false, code: denied.code, error: denied.error, cmd: display };
        return;
      }
      if (token === undefined) {
        // one-shot token, first come first served; bound to THIS command with
        // THESE normalized args (content included) — never reusable elsewhere
        const confirmToken = crypto.randomUUID().replaceAll("-", "");
        s.pendingConfirm = { token: confirmToken, command, args, issuedAt: Date.now() };
        yield { type: "confirm_required", command, args, display, reason: verdict.reason, impact: verdict.impact, confirmToken };
        return;
      }
      const pc = s.pendingConfirm;
      s.pendingConfirm = null;
      // strip the (varying) --confirm-token pair before comparing the binding
      const normalized = (a) => {
        const i = a.indexOf("--confirm-token");
        return i >= 0 ? a.toSpliced(i, 2) : a;
      };
      const boundArgs = pc ? normalized(pc.args) : null;
      const currentArgs = normalized(args);
      const bound =
        !!pc &&
        pc.command === command &&
        boundArgs.length === currentArgs.length &&
        boundArgs.every((a, i) => a === currentArgs[i]) &&
        Date.now() - pc.issuedAt <= CONFIRM_TTL_MS;
      if (!bound || !tokensEqual(pc?.token, token)) {
        yield { type: "error", code: "BAD_ARGS", message: "确认令牌无效、已过期或与当前命令不匹配（confirmToken 一次性且与命令参数绑定）" };
        return;
      }
      yield { type: "confirm_resolved", command, token };
    }

    // v2.0 command dispatch (former bypass endpoints)
    if (command === "commit") {
      const t = s.task;
      if (!t) {
        yield { type: "command_result", command, ok: false, code: "NO_DRAFT", error: "当前会话没有讨论任务，无草稿可落盘", cmd: display };
        return;
      }
      if (t.type === "codegen") {
        if (!t.draft) {
          yield { type: "command_result", command, ok: false, code: "NO_DRAFT", error: "当前 codegen 会话没有代码草稿", cmd: display };
          return;
        }
        // 自动落盘之外的显式重试路径：同一 target_file、同一 generation_token
        const landed = await landCodeDraft(t);
        if (landed.ok) t.status = "committed";
        yield {
          type: "command_result",
          command,
          ok: !!landed.ok,
          data: landed.ok
            ? { targetFile: landed.targetFile, file: landed.file, sha256: landed.sha256, bytes: landed.bytes, receipt: landed.receipt ?? null }
            : undefined,
          code: landed.code,
          error: landed.error,
          cmd: display,
          phase: landed.ok ? await spec.getPhase() : null,
        };
        return;
      }
      const locked = await spec.underWriteLock(() => commitDraft(s));
      if (locked.busy) {
        yield { type: "command_result", command, ok: false, code: "WRITE_BUSY", error: "有写操作进行中，请等待其完成后重试", cmd: display };
        return;
      }
      const r = locked.result;
      // 落盘失败且草稿保留：重新注入讨论背景，随后的纠错消息才带着提交协议与讨论来源
      if (!r.ok && r.code !== "CONTEXT_TOKEN_STALE") await reinjectContext(s);
      yield {
        type: "command_result",
        command,
        ok: !!r.ok,
        data: r.data,
        code: r.code,
        error: r.error,
        stage: r.stage,
        cmd: r.cmd ?? display,
        durationMs: r.durationMs,
        // 落盘会推进相位：回执带 phase，前端进度不必靠「猜 + 定时刷新」
        phase: r.ok ? await spec.getPhase() : null,
      };
      return;
    }
    if (command === "write") {
      const layer = args[1];
      const rootChunkId = args[2];
      const flag = (name) => {
        const i = args.indexOf(name);
        return i >= 0 ? args[i + 1] : undefined;
      };
      const r = await spec.writeChunk(
        {
          layer,
          rootChunkId,
          version: flag("--version"),
          action: flag("--action"),
          parent: flag("--parent"),
          content: flag("--content"),
          confirm: true,
        },
        { args },
      );
      const b = r.body;
      yield {
        type: "command_result", command, ok: !!b.ok, data: b.data, code: b.code, error: b.error,
        cmd: b.cmd ?? display, durationMs: b.durationMs,
        phase: b.ok ? await spec.getPhase() : null,
      };
      return;
    }
    if (command === "resume") {
      const r = await resume(s.id, { args, kind: "read" });
      const b = r.body;
      yield { type: "command_result", command, ok: !!b.ok, data: b.ok ? b : undefined, code: b.code, error: b.error, cmd: display };
      return;
    }
    if (command === "acceptance run") {
      const r = await spec.acceptanceRun({ args });
      const b = r.body;
      yield { type: "command_result", command, ok: !!b.ok, data: b.data, code: b.code, error: b.error, cmd: b.cmd ?? display, durationMs: b.durationMs };
      return;
    }

    // ── 10 态相位门禁（编排层把关，顺序表单一真源在 ait-core）──────────────
    // - version confirm 必须在执行「前」推进到 version-confirm：confirm/merge
    //   会把 meta.phase 纳入 confirmed_plan 指纹，执行后再改会误判 stale。
    // - codegen prepare 在 ait-core 是纯读，成功后才推进到 codegen。
    // - 仅当 ait-core 报告当前 phase 为 codegen 时启用严格门禁，历史/兼容链路
    //   （empty / tdd-confirm 直接 confirm）保持既有行为，不破坏 CLI 契约。
    const gateVersion = execTargetVersion(args) ?? dev;
    if (command === "version confirm" && gateVersion && await canAdvancePhase()) {
      spec.invalidate?.(); // 同上：门禁判定必须基于真实 phase
      const currentPhase = await spec.getPhase();
      if (currentPhase === "codegen") {
        const advanced = await spec.advancePhase({ version: gateVersion, phase: "version-confirm" });
        if (!advanced.ok) {
          yield {
            type: "command_result", command, ok: false, code: advanced.code,
            error: `相位门禁：${advanced.error}（请先完成 codegen 阶段）`, cmd: display,
          };
          return;
        }
        spec.invalidate?.();
      }
    }

    // confirm/merge 会把宿主仓改动提交为版本制品：项目根嵌在别的 git 仓里时，
    // 先给出可读错误，而不是让 core 去提交外层仓并被它的 hook 拒绝。
    if (command === "version confirm" || command === "version merge") {
      const foreign = await foreignRepoOf(projectRoot);
      if (foreign) {
        yield {
          type: "command_result", command, ok: false, code: "PROJECT_INSIDE_FOREIGN_REPO",
          error: `项目根 ${projectRoot} 位于另一个 git 仓 ${foreign} 内：该命令会把改动提交到外层仓（可能被其 hook 拒绝）。请先在项目根执行 git init 使其成为独立仓。`,
          cmd: display,
        };
        return;
      }
    }

    // generic registry command (needsConfirm ones execute with confirm semantics)
    const meta = { args };
    const r = await spec.exec({ args, ...(needsConfirm ? { confirm: true } : {}) }, meta);
    const b = r.body;

    if (b.ok && command === "codegen prepare" && gateVersion && await canAdvancePhase()) {
      const currentPhase = await spec.getPhase();
      if (currentPhase === "tdd-confirm") {
        await spec.advancePhase({ version: gateVersion, phase: "codegen" });
        spec.invalidate?.();
      }
    }
    const phase = typeof spec.getPhase === "function" ? await spec.getPhase() : null;
    // core 的 issues（code / message / chunk_id）原样带出：新协议的层门禁靠它点名待处理对象
    const details = Array.isArray(b.details?.issues) ? b.details.issues : undefined;
    yield {
      type: "command_result", command, ok: !!b.ok, data: b.data, code: b.code, error: b.error,
      ...(details ? { issues: details.map(({ code: issueCode, message, chunk_id }) => ({ code: issueCode, message, chunk_id })) } : {}),
      cmd: b.cmd ?? display, durationMs: b.durationMs, phase,
    };
  }

  // ── commit ───────────────────────────────────────────────────────────────

  /**
   * 落盘失败后把讨论背景重新注入下一轮：纠错重试要带着提交协议与讨论来源，
   * 否则模型（含 mock）只能凭报错文本重写，产出的是不符合本协议的草稿。
   */
  async function reinjectContext(s) {
    const t = s.task;
    if (!t?.draft) return;
    const fresh = await spec.prepareDiscussion({
      layer: t.layer,
      rootChunkId: t.intent.target,
      parent: t.intent.parent ?? undefined,
      action: t.intent.action,
      evolution: t.evolution ? analyzeInput(t.userRequest ?? undefined) : undefined,
    });
    // 令牌已漂移时不注入过期背景：下一次落盘会按 CONTEXT_TOKEN_STALE 刷新
    if (fresh.ok && fresh.data?.context_token === t.token) {
      setPendingContext(s, contextBlock(t, await spec.getPhase(), fresh.data ?? {}));
    }
  }

  async function commitDraft(s) {
    const t = s.task;
    if (!t.draft) return { ok: false, error: "no draft to commit", code: "NO_DRAFT" };
    if (t.retries >= MAX_RETRIES) {
      t.status = "failed";
      return { ok: false, error: `回灌已达上限（${MAX_RETRIES} 次），转人工处理`, code: "MANUAL_TAKEOVER" };
    }
    // re-prepare and compare — `version status` cannot detect background drift
    const scope = {
      layer: t.layer,
      rootChunkId: t.intent.target,
      parent: t.intent.parent ?? undefined,
      action: t.intent.action,
    };
    const fresh = await spec.prepareDiscussion({
      ...scope,
      // spec-evolution/1 重新 analyze（同一 userRequest → 同一令牌）；旧协议不带 evolution
      evolution: t.evolution ? analyzeInput(t.userRequest ?? undefined) : undefined,
    });
    if (!fresh.ok) return { ok: false, stage: "re-prepare", ...fresh };
    const freshToken = fresh.data?.context_token;
    if (freshToken && freshToken !== t.token) {
      t.token = freshToken;
      t.background = t.evolution ? null : trimBackground(fresh.data ?? {});
      t.draft = null;
      t.status = "discussing";
      setPendingContext(s, contextBlock(t, await spec.getPhase(), fresh.data ?? {}));
      return {
        ok: false,
        code: "CONTEXT_TOKEN_STALE",
        error: "讨论背景已漂移：背景已刷新、草稿已作废，请让 AI 基于新背景重新生成草稿后再落盘。",
      };
    }
    // spec-evolution/1：按本次讨论的 evolution 上下文，把草稿正文与结构说明装配成 apply 提交体
    const apply = t.evolution
      ? buildApply({
        markdown: t.draft.markdown,
        meta: t.draft.meta,
        evolution: fresh.data?.evolution,
        layer: t.layer,
        rootChunkId: t.intent.target,
        parent: t.intent.parent ?? undefined,
        userRequest: t.userRequest ?? undefined,
      })
      : null;
    if (apply && !apply.ok) {
      t.retries += 1;
      t.status = "drafting";
      return { ...apply, stage: "build" };
    }
    let result = await spec.writeProvidedToken({
      ...scope,
      content: t.draft.markdown,
      token: freshToken ?? t.token,
      evolution: apply?.evolution,
    });
    // spec-evolution/1 的层门禁按 issues 逐条说明哪里不合法：原样带回错误信息，
    // 模型下一轮才能对症修正（只回一句总括错误它无从改起）
    const issues = result.details?.issues;
    if (!result.ok && Array.isArray(issues) && issues.length) {
      result = { ...result, error: [result.error ?? result.code, ...issues.map((i) => `- ${i.code}: ${i.message}${i.chunk_id ? ` [${i.chunk_id}]` : ""}`)].join("\n") };
    }
    if (result.ok) {
      t.status = "committed";
      t.draft = null;
      t.retries = 0;
      // 写入后目标文档变了，令牌与注入块都是写入前的。两种协议都立刻重新 prepare 刷新
      // （spec-evolution/1 走 analyze）——否则下一轮既看不到现行正文，落盘时还会因令牌
      // 不一致被误判成「背景漂移」。
      const fresh = await spec.prepareDiscussion({
        ...scope,
        evolution: t.evolution ? analyzeInput(t.userRequest ?? undefined) : undefined,
      });
      if (fresh.ok && fresh.data?.context_token) {
        t.token = fresh.data.context_token;
        setPendingContext(s, contextBlock(t, await spec.getPhase(), fresh.data ?? {}));
      }
    } else if (!result.stillRunning) {
      t.retries += 1;
      t.status = "drafting";
    }
    return result;
  }

  async function close(id, meta) {
    meta.ok = true;
    return reply(200, { ok: true, closed: release(id) });
  }

  return {
    open,
    list,
    info,
    messages,
    resume,
    checkTurn,
    deliver,
    subscribe,
    unsubscribe,
    abortTurn,
    close,
    disposeAll,
    sweep,
    getSession: (id) => sessions.get(id) ?? null,
    get size() {
      return sessions.size;
    },
  };
}
