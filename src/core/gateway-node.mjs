/**
 * gateway-node — CoreGateway implementation on top of ait-core's in-process
 * Node API (`createCoreApi`). ait-core is never modified:
 *
 *  - every `call()` op maps 1:1 onto a public CoreApi method (worker-thread
 *    isolated per invocation, same-cwd writes serialized by core itself);
 *  - the web graph DTO (`exportWebGraph`) additionally loads two INTERNAL
 *    dist modules by file URL (package `exports` only governs package-name
 *    specifiers) to reuse the authoritative combinedView + chunk parsing —
 *    see docs/dto-mapping.md §4. Those imports live ONLY in this file.
 *
 * Timeouts (core exposes no abort):
 *  - reads: after the budget the caller gets CORE_TIMEOUT and stops waiting;
 *    the underlying worker finishes and exits on its own (result ignored).
 *  - writes: never abandoned from the bookkeeping side — CORE_STILL_RUNNING
 *    is returned to the caller but the promise stays in the write set until
 *    it truly settles, so writeIdle()/inflight() keep the WriteLock busy and
 *    other writers keep getting WRITE_BUSY (CLI_STILL_RUNNING semantics).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { CORE_OPS, isWriteOp } from "./gateway.mjs";
import { TIMEOUTS } from "./guard.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

/** @typedef {import("./gateway.mjs").CoreGateway} CoreGateway */

// ── ait-core resolution ────────────────────────────────────────────────────

/**
 * Resolve the ait-core package entry (dist/src/index.js) and its package root.
 * Priority: AIT_CORE_PATH env > "ait-core" package specifier (file: dep) >
 * sibling checkout <repo>/ait-core/dist/src/index.js.
 *
 * @returns {{pkgRoot: string, entry: string, version: string|null}}
 * @throws {Error} code CORE_UNAVAILABLE with an actionable message
 */
export function resolveCore() {
  const candidates = [];

  const envPath = process.env.AIT_CORE_PATH;
  if (envPath) {
    const p = path.resolve(envPath);
    const entry = fs.existsSync(path.join(p, "dist", "src", "index.js"))
      ? path.join(p, "dist", "src", "index.js")
      : p; // allow pointing directly at the entry (or a dist root)
    candidates.push(entry);
  }
  try {
    candidates.push(fileURLToPath(import.meta.resolve("ait-core")));
  } catch {
    // no file: dependency installed — fall through
  }
  candidates.push(path.resolve(HERE, "..", "..", "..", "ait-core", "dist", "src", "index.js"));

  for (const entry of candidates) {
    if (!entry.endsWith(path.join("dist", "src", "index.js")) || !fs.existsSync(entry)) continue;
    const pkgRoot = path.dirname(path.dirname(path.dirname(entry)));
    let version = null;
    try {
      version = JSON.parse(fs.readFileSync(path.join(pkgRoot, "package.json"), "utf-8")).version ?? null;
    } catch {
      // version is informational only
    }
    return { pkgRoot, entry, version };
  }
  throw Object.assign(
    new Error("ait-core 构建产物不可用：请在 ait-core/ 下执行 `npm ci && npm run build`，或设置 AIT_CORE_PATH 指向已构建的 ait-core"),
    { code: "CORE_UNAVAILABLE" },
  );
}

/** Internal dist module loaded by file URL (bypasses package `exports`). */
function coreModuleUrl(pkgRoot, rel) {
  return pathToFileURL(path.join(pkgRoot, "dist", "src", ...rel.split("/"))).href;
}

// ── audit arg summary (never content bodies) ──────────────────────────────

function argSummary(op, input) {
  if (typeof input !== "object" || input === null) return [];
  const picks = ["version", "id", "parent", "parentSplit", "childRootId", "action", "tddRootId", "generationToken", "target", "direction", "query", "scope", "command"];
  const args = [];
  for (const key of picks) {
    if (input[key] !== undefined) args.push(`${key}=${String(input[key]).slice(0, 64)}`);
  }
  return args.length ? [op, ...args] : [op];
}

// ── factory ────────────────────────────────────────────────────────────────

/**
 * @param {{projectRoot: string, audit?: {append(entry: object): Promise<void>}, debug?: {log(src: string, kind: string, data?: object): void}}} opts
 * @returns {CoreGateway & {exportWebGraph(version?: string): Promise<{ok: boolean, version?: string, files?: any[], edges?: any[], code?: string, error?: string}>}}
 */
export function createNodeGateway({ projectRoot, audit, debug } = {}) {
  if (!projectRoot) throw new Error("createNodeGateway: projectRoot is required");

  /** @type {Set<Promise<any>>} write promises not yet settled (bookkeeping). */
  const writes = new Set();
  /** @type {any|null} lazily imported ait-core public API module. */
  let coreMod = null;
  /** @type {{gm: any, cp: any, q: any, root: any}|null} lazily imported internal modules. */
  let internals = null;

  async function loadCore() {
    coreMod ??= await import(pathToFileURL(resolveCore().entry).href);
    return coreMod;
  }

  /** Internal modules for the web graph DTO (combinedView / parseText / analyzeImpact / resolveProjectRoot). */
  async function loadInternals() {
    if (internals) return internals;
    const { pkgRoot } = resolveCore();
    const [gm, cp, q, root] = await Promise.all([
      import(coreModuleUrl(pkgRoot, "specgraph/graph-model.js")),
      import(coreModuleUrl(pkgRoot, "doc-model/chunk-parser.js")),
      import(coreModuleUrl(pkgRoot, "specgraph/queries.js")),
      import(coreModuleUrl(pkgRoot, "foundation/root.js")),
    ]);
    internals = { gm, cp, q, root };
    return internals;
  }

  /**
   * createCoreApi binds process.cwd() at creation; create a per-call client
   * (inert — no worker until invoked) so per-call onProgress works. The write
   * queue inside core is module-level and shared by all clients.
   */
  async function invoke(op, input, onProgress) {
    const core = await loadCore();
    if (process.cwd() !== projectRoot) process.chdir(projectRoot);
    const client = core.createCoreApi(onProgress ? { onProgress } : undefined);
    const [group, method] = op.split(".");
    const fn = client[group]?.[method];
    if (typeof fn !== "function") {
      return { ok: false, code: "BAD_ARGS", error: `未知操作：${op}` };
    }
    return fn.call(client[group], input);
  }

  const settle = (p) => {
    p.catch(() => {});
  };

  /**
   * @param {string} op
   * @param {object|undefined} input
   * @param {{timeoutMs?: number, onProgress?: (e: object) => void}} [opts]
   */
  async function call(op, input = undefined, opts = {}) {
    if (!CORE_OPS.includes(op)) {
      return { ok: false, code: "BAD_ARGS", error: `未知操作：${op}`, durationMs: 0 };
    }
    if (input !== undefined && (typeof input !== "object" || input === null || Array.isArray(input))) {
      return { ok: false, code: "BAD_ARGS", error: "input 须为普通对象", durationMs: 0 };
    }
    const write = isWriteOp(op, input);
    const timeoutMs = opts.timeoutMs ?? (write ? TIMEOUTS.write : TIMEOUTS.read);
    const started = Date.now();

    const op0 = (async () => {
      try {
        return await invoke(op, input, opts.onProgress);
      } catch (err) {
        return { ok: false, code: err.code ?? "CORE_UNAVAILABLE", error: err.message };
      }
    })();

    if (write) {
      writes.add(op0);
      settle(op0);
    }

    const finish = (value) => {
      const durationMs = Date.now() - started;
      // debug trace: what the agent handed to ait-core and what came back (bodies clipped)
      debug?.log("core", "call", { op, mode: write ? "apply" : "prepare", input, ok: value.ok, code: value.ok ? null : (value.code ?? null), error: value.error, stillRunning: value.stillRunning ?? false, ms: durationMs, result: value.ok ? value.data : undefined });
      if (audit) {
        void audit.append({ kind: write ? "core-write" : "core-read", cmd: op, args: argSummary(op, input), ok: value.ok, code: value.ok ? null : (value.code ?? null), durationMs });
      }
      return { ...value, durationMs };
    };

    const budget = new Promise((resolve) => {
      const t = setTimeout(() => {
        resolve(write
          ? { ok: false, code: "CORE_STILL_RUNNING", error: `写操作已运行超过 ${Math.round(timeoutMs / 1000)}s，仍在后台执行（为保证版本状态回滚不被破坏，不强制终止）；完成前其它写操作将返回 WRITE_BUSY`, stillRunning: true }
          : { ok: false, code: "CORE_TIMEOUT", error: `读操作超时（${Math.round(timeoutMs / 1000)}s）` });
      }, timeoutMs);
      t.unref?.();
    });

    const winner = await Promise.race([op0, budget]);
    if (write) {
      // keep the lock busy until the underlying write truly settles
      void op0.finally(() => writes.delete(op0));
    }
    return finish(winner);
  }

  // guard.evaluate is synchronous in core but lives in an internal module
  // (orchestration/guard-decisions.js); load it during probe() so guard()
  // stays sync at call time.
  let guardDecisions = null;

  async function probe() {
    try {
      const { version, pkgRoot } = resolveCore();
      const core = await loadCore();
      if (typeof core.createCoreApi !== "function") {
        return { ok: false, reason: "ait-core 入口缺少 createCoreApi 导出" };
      }
      try {
        guardDecisions ??= await import(coreModuleUrl(pkgRoot, "orchestration/guard-decisions.js"));
      } catch (err) {
        return { ok: false, reason: `ait-core 守卫模块不可用：${err.message}` };
      }
      return { ok: true, version };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  function inflight() {
    return writes.size;
  }

  function writeIdle() {
    return Promise.allSettled([...writes]).then(() => undefined);
  }

  async function dispose() {
    await writeIdle();
  }

  // ── web graph DTO (see docs/dto-mapping.md §4) ───────────────────────────

  const WEB_LAYERS = new Set(["prd", "fsd", "tdd"]);

  function webChunkKind(layer, chunkId) {
    if (!chunkId.includes(":")) return layer === "tdd" ? "tdd" : "root";
    if (chunkId.endsWith(":TEST")) return "test";
    return layer === "prd" ? "req" : "feature";
  }

  /**
   * Graph storage outside the legacy {specs, edges} file shape (ait-specgraph/1|2
   * profiles). The public graph.export op reads every storage format and returns the
   * legacy-shaped envelope; the overlay is composed here with combinedView's semantics:
   * the version side overrides baseline by chunk_id, edges collapse to chunk ids,
   * dangling edges are dropped and the first (src, dst, rel) wins.
   * @param {object} mods internals (gm = specgraph/graph-model)
   * @param {string|undefined} overlay
   */
  async function storedView(mods, overlay) {
    const load = async (version) => {
      const res = await call("graph.export", { version });
      if (!res.ok) {
        throw Object.assign(new Error(res.error ?? "graph.export failed"), { code: res.code ?? "GRAPH_UNREADABLE" });
      }
      return res.data;
    };
    const [base, over] = await Promise.all([
      load("baseline"),
      overlay === undefined ? null : load(overlay),
    ]);
    const specs = [...base.specs, ...(over?.specs ?? [])];

    const nodes = new Map();
    for (const spec of specs) {
      const node = {
        chunk_id: spec.chunk_id,
        type: spec.type,
        version: spec.version,
        // spec.file carries the ".md" suffix in ait-specgraph/2; the web DTO's file
        // key keeps the legacy convention (no suffix — path adds it back)
        file: typeof spec.file === "string" ? spec.file.replace(/\.md$/, "") : spec.file,
        title: spec.title,
        uri: spec.uri,
        summary: null,
      };
      // any chunk owning an artifact binding (TDD root, module / unit TEST) carries its target
      const binding = spec.metadata?.artifact_binding;
      if (binding?.owner === spec.chunk_id && typeof binding.target === "string") {
        node.target_file = binding.target;
      }
      nodes.set(node.chunk_id, node);
    }

    const known = new Map(specs.map((spec) => [spec.uri, spec.chunk_id]));
    const endpoint = (uri) => {
      const hit = known.get(uri);
      if (hit !== undefined) return hit;
      const parts = typeof uri === "string" ? uri.split(":") : [];
      return parts.length >= 4 && parts[0] === "spec" ? parts.slice(3).join(":") : null;
    };
    const edges = [];
    const seen = new Set();
    for (const graph of [base, over]) {
      for (const e of graph?.edges ?? []) {
        const src = endpoint(e.src);
        const dst = endpoint(e.dst);
        if (src === null || dst === null || !nodes.has(src) || !nodes.has(dst)) continue;
        const key = `${src}\t${dst}\t${e.rel}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push({ src, dst, rel: e.rel, metadata: { ...e.metadata } });
      }
    }
    return new mods.gm.CombinedView(nodes, edges);
  }

  /**
   * Assemble the {files, edges} payload ait-web consumes — the ADR-02 contract
   * previously produced by the Python CLI's `_export_web_json`. Nodes come
   * from core's combinedView (authoritative overlay/rename/edge semantics);
   * bodies are parsed read-only from the owning docs (version workspace first).
   */
  async function exportWebGraph(version) {
    let mods;
    try {
      mods = await loadInternals();
    } catch (err) {
      return { ok: false, code: err.code ?? "CORE_UNAVAILABLE", error: err.message };
    }
    try {
      const overlay = version && version !== "baseline" ? version : undefined;
      const root = mods.root.resolveProjectRoot(projectRoot);
      let view;
      let graphSchema;
      try {
        view = mods.gm.combinedView(root, overlay);
      } catch (err) {
        // combinedView only reads the legacy graph file shape; newer storage is
        // served by the public graph.export op (any other failure is final)
        if (err.code !== "GRAPH_UNREADABLE") throw err;
        view = await storedView(mods, overlay);
      }
      // chunk lock state + graph schema come from the public version read
      let committedIds = null;
      let workingIds = null;
      let generatedIds = null;
      let versionConfirmed = false;
      let pending;
      if (overlay !== undefined) {
        const status = await call("version.status", { version: overlay });
        if (Array.isArray(status.data?.committed)) committedIds = new Set(status.data.committed);
        if (Array.isArray(status.data?.working)) {
          workingIds = new Set([...status.data.working, ...(Array.isArray(status.data.staged) ? status.data.staged : [])]);
        }
        if (typeof status.data?.graph_schema === "string") graphSchema = status.data.graph_schema;
        if (graphSchema === "ait-specgraph/2") {
          // the phase stays tdd-confirm through codegen; "generated" (a verified write
          // receipt per artifact owner) is what tells the codegen stage from version lock
          const generation = await call("generation.status", { version: overlay });
          if (Array.isArray(generation.data?.items)) {
            generatedIds = new Set(generation.data.items.filter((item) => item.receipt_present).map((item) => item.owner_chunk_id));
          }
          // likewise the final confirmation (version.confirm) keeps the phase; its valid
          // confirmation record is what makes the version ready to merge
          const inspect = await call("version.inspect", { version: overlay });
          versionConfirmed = inspect.data?.confirmation?.state === "valid";
          // the version's real to-do list (what each layer still owes before it can close)
          if (Array.isArray(inspect.data?.evolution?.pending)) pending = inspect.data.evolution.pending;
        }
      }

      // group nodes by owning file (fallback: type-dir pseudo key for entries
      // whose file is unknown — mirrors the Python file grouping)
      /** @type {Map<string, any[]>} */
      const byFile = new Map();
      for (const node of view.nodes.values()) {
        const key = node.file || `${node.type}/${node.chunk_id}`;
        const bucket = byFile.get(key);
        if (bucket) bucket.push(node);
        else byFile.set(key, [node]);
      }

      // "version side" = changed in this version. ait-specgraph/2's version graph carries
      // every effective chunk (inherited baseline included), so node.version says nothing
      // there — the version's own working/committed lists do.
      const byStatus = graphSchema === "ait-specgraph/2" && workingIds !== null;
      const versionSide = (node) => (byStatus
        ? workingIds.has(node.chunk_id) || committedIds?.has(node.chunk_id)
        : overlay !== undefined && node.version !== "baseline");
      const changedIds = new Set();
      for (const node of view.nodes.values()) {
        if (versionSide(node)) changedIds.add(node.chunk_id);
      }
      // "affected" = impacted closure of the changed set, minus the changed set
      const affectedIds = new Set();
      for (const id of changedIds) {
        const res = mods.q.analyzeImpact(view, id);
        for (const hit of res.impacted ?? []) affectedIds.add(hit);
      }
      for (const id of changedIds) affectedIds.delete(id);

      const files = [];
      for (const [fileKey, nodes] of [...byFile.entries()].sort(([a], [b]) => (a < b ? -1 : 1))) {
        let layer = fileKey.includes("/") ? fileKey.split("/", 1)[0] : "";
        if (!WEB_LAYERS.has(layer) && WEB_LAYERS.has(nodes[0].type)) layer = nodes[0].type;
        if (!WEB_LAYERS.has(layer)) continue; // chunks outside the doc tree
        const rootId = fileKey.includes("/") ? fileKey.slice(fileKey.lastIndexOf("/") + 1) : nodes[0].chunk_id;

        // parse the owning doc once for bodies + order: version workspace
        // first when this file has version-side chunks, baseline as fallback
        const parsed = new Map();
        const order = new Map();
        const bases = [];
        if (overlay !== undefined && nodes.some(versionSide)) bases.push(path.join(projectRoot, "project-docs", "versions", overlay));
        bases.push(path.join(projectRoot, "project-docs", "docs"));
        for (const baseDir of bases) {
          const docPath = path.join(baseDir, `${fileKey}.md`);
          let text = null;
          try {
            text = fs.readFileSync(docPath, "utf-8");
          } catch {
            continue;
          }
          for (const chunk of mods.cp.parseText(text, fileKey).chunks) {
            if (!parsed.has(chunk.id)) parsed.set(chunk.id, chunk);
            if (!order.has(chunk.id)) order.set(chunk.id, order.size);
          }
        }

        const ordered = [...nodes].sort((a, b) => {
          const ra = a.chunk_id === rootId ? 0 : 1;
          const rb = b.chunk_id === rootId ? 0 : 1;
          if (ra !== rb) return ra - rb;
          const oa = order.get(a.chunk_id) ?? order.size;
          const ob = order.get(b.chunk_id) ?? order.size;
          if (oa !== ob) return oa - ob;
          return a.chunk_id < b.chunk_id ? -1 : 1;
        });

        let target = null;
        const chunks = ordered.map((node) => {
          const body = parsed.get(node.chunk_id)?.content ?? "";
          if (layer === "tdd" && target === null && !node.chunk_id.includes(":")) {
            target = node.target_file ?? mods.gm.extractTargetFile(body) ?? null;
          }
          const entry = {
            id: node.chunk_id,
            kind: webChunkKind(layer, node.chunk_id),
            title: node.title,
            state: committedIds?.has(node.chunk_id) ? "confirmed" : versionSide(node) ? "working" : "confirmed",
            body,
          };
          // a TEST chunk owns its own test file (ait-specgraph/2)
          if (node.chunk_id.includes(":") && node.target_file) entry.target = node.target_file;
          if (node.target_file && generatedIds) entry.generated = generatedIds.has(node.chunk_id);
          if (versionSide(node)) entry.diff = "changed";
          return entry;
        });

        const fileEntry = { id: rootId, layer, path: `${fileKey}.md`, chunks };
        if (target) fileEntry.target = target;
        if (nodes.some(versionSide)) fileEntry.diff = "changed";
        else if (nodes.some((n) => affectedIds.has(n.chunk_id))) fileEntry.diff = "affected";
        files.push(fileEntry);
      }

      // every surviving edge has its src node in the view — collect via edgesFrom
      const edges = [];
      const seen = new Set();
      for (const id of view.nodes.keys()) {
        for (const e of view.edgesFrom(id)) {
          const key = `${e.src}\t${e.dst}\t${e.rel}`;
          if (seen.has(key)) continue;
          seen.add(key);
          edges.push({ type: e.rel, from: e.src, to: e.dst });
        }
      }

      return {
        ok: true,
        version: version ?? "baseline",
        files,
        edges,
        ...(graphSchema ? { graph_schema: graphSchema } : {}),
        ...(graphSchema === "ait-specgraph/2" ? { version_confirmed: versionConfirmed } : {}),
        ...(pending ? { pending } : {}),
      };
    } catch (err) {
      return { ok: false, code: err.code ?? "CORE_ERROR", error: err.message };
    }
  }

  return {
    id: "node",
    probe,
    call,
    guard: (toolName, input) => {
      // synchronous best-effort: the decision module is loaded during probe();
      // before that (or on failure) the caller treats core as unavailable.
      if (!guardDecisions) return { ok: false, code: "CORE_UNAVAILABLE", error: "guard 未加载" };
      try {
        return { ok: true, data: guardDecisions.evaluateWriteGuard({ projectRoot, cwd: projectRoot, toolName, input }) };
      } catch (err) {
        return { ok: false, code: "CORE_ERROR", error: err.message };
      }
    },
    inflight,
    writeIdle,
    dispose,
    exportWebGraph,
  };
}
