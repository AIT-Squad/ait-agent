/**
 * gateway.mjs — the CoreGateway seam inside ait-agent. The orchestrator and
 * spec-service only talk to this contract; swapping how ait-core is reached
 * (in-process Node API today, anything else tomorrow) means one new file in
 * this directory + one line in GATEWAYS. LLM adapters never import ait-core
 * and never learn about this module's existence beyond `guard()`.
 *
 * ait-core itself is NEVER modified: the "node" gateway consumes its public
 * `createCoreApi` plus (for the web graph DTO only) two internal dist modules
 * loaded by file URL — see docs/dto-mapping.md §4.
 *
 * Error codes (surfaced over AAP as-is):
 *   CORE_UNAVAILABLE   the ait-core package/dist could not be resolved or imported
 *   CORE_TIMEOUT       a read op outlived its budget (abandoned, not killed)
 *   CORE_STILL_RUNNING a write op outlived its budget — never killed; the write
 *                      stays "in flight" (writeIdle()/inflight()) until the
 *                      underlying promise settles, mirroring CLI_STILL_RUNNING
 *                      semantics (other writers keep getting WRITE_BUSY).
 *
 * @typedef {{ok: true, data: object}|{ok: false, code: string, error: string}} CoreApiResult
 *
 * @typedef {Object} CoreGateway
 * @property {string} id                                    // "node" | "fake"
 * @property {() => Promise<{ok: boolean, reason?: string, version?: string}>} probe
 *           Resolve + import ait-core. Does NOT require a project-docs/ root.
 * @property {(op: string, input?: object, opts?: {timeoutMs?: number, onProgress?: (e: object) => void}) => Promise<{ok: boolean, data?: object, code?: string, error?: string, durationMs: number, stillRunning?: boolean}>} call
 *           `op` must be in CORE_OPS ("prd.create", "graph.export", …) and maps
 *           1:1 onto a createCoreApi method. {ok:false,code,error} from core is
 *           passed through verbatim (NO_ACTIVE_VERSION, CONTEXT_TOKEN_STALE, …).
 * @property {(toolName: string, input: unknown) => {ok: boolean, data?: {decision: "allow"|"block", reason: string|null}, code?: string, error?: string}} guard
 *           Synchronous write-guard (core guard.evaluate). Cheap, no worker.
 * @property {() => number} inflight                        // writes not yet settled
 * @property {() => Promise<void>} writeIdle                // resolves when inflight() === 0
 * @property {() => Promise<void>} dispose
 */

/**
 * The ops the agent is allowed to invoke — the subset of ait-core's CoreApi
 * (src/api/types.ts:416-530) that the orchestrator/spec-service actually use.
 * Anything outside this list is BAD_ARGS, mirroring core's own dispatcher.
 */
export const CORE_OPS = Object.freeze([
  // project / session
  "project.init",
  "project.documentVersion",
  "session.get",
  // versions
  "version.create",
  "version.commit",
  "version.status",
  "version.confirm",
  "version.merge",
  "version.revert",
  "version.advancePhase",
  "version.list",
  "version.inspect",
  // three-layer documents
  "prd.create", "prd.confirm", "prd.revert",
  "fsd.create", "fsd.confirm", "fsd.revert", "fsd.decompose",
  "tdd.create", "tdd.confirm", "tdd.revert",
  // graph
  "graph.export",
  "graph.query",
  "graph.impact",
  "graph.validateNewModel",
  "graph.sync",
  // search / state
  "search.query",
  "search.baselineSummary",
  "search.baselineStats",
  "state.get",
  // codegen delivery
  "delivery.prepare",
  "generation.registerReceipt",
  "generation.status",
  // acceptance
  "acceptance.set",
  "acceptance.show",
  "acceptance.run",
  // index
  "index.rebuild",
]);

/** Always-write operations (ait-core src/api/core.ts:94-100 — mirrored, keep in sync). */
const WRITE_OPS = new Set([
  "project.clone", "project.setRepositories",
  "version.create", "version.commit", "version.confirm", "version.merge", "version.revert", "version.backfillTags",
  "version.advancePhase",
  "prd.confirm", "prd.revert", "fsd.confirm", "fsd.revert", "tdd.confirm", "tdd.revert",
  "delivery.prepare", "graph.sync", "state.save", "index.rebuild",
  "acceptance.set", "acceptance.run", "generation.registerReceipt",
]);
const CONTENT_OPS = new Set(["prd.create", "fsd.create", "tdd.create", "fsd.decompose"]);

/**
 * Mirror of core's own isWrite() classification (core.ts:103-111). The gateway
 * uses it for timeout semantics and in-flight accounting; core enforces the
 * same rule inside its per-cwd write queue, so the two can never disagree on
 * ordering for the same op+input.
 *
 * @param {string} op
 * @param {unknown} input
 * @returns {boolean}
 */
export function isWriteOp(op, input) {
  if (op === "project.init") {
    return !(typeof input === "object" && input !== null && input.check === true);
  }
  if (CONTENT_OPS.has(op)) {
    if (typeof input !== "object" || input === null) return false;
    // 旧协议以顶层 content 判写入；spec-evolution/1 的 apply 不带 content
    return input.content !== undefined || input.evolution?.kind === "apply";
  }
  return WRITE_OPS.has(op);
}

const GATEWAYS = {
  node: () => import("./gateway-node.mjs").then((m) => m.createNodeGateway),
  fake: () => import("./gateway-fake.mjs").then((m) => m.createFakeGateway),
};

export const GATEWAY_NAMES = Object.keys(GATEWAYS);

/**
 * @param {string} name
 * @param {{projectRoot: string, audit?: {append(entry: object): Promise<void>}, debug?: {log(src: string, kind: string, data?: object): void}}} opts
 * @returns {Promise<import("./gateway-node.mjs").CoreGateway>}
 */
export async function loadGateway(name, opts) {
  const load = GATEWAYS[name];
  if (!load) {
    const err = new Error(`unknown core gateway "${name}" (available: ${GATEWAY_NAMES.join(", ")})`);
    err.code = "GATEWAY_UNAVAILABLE";
    throw err;
  }
  const factory = await load();
  return factory(opts);
}
