/**
 * gateway-node against the REAL ait-core build (dist/src/index.js):
 * a temp project is initialized on disk and driven through the same op
 * sequence the agent uses — project.init → version.create → prd two-phase
 * create → confirm → graph.export → search — plus the gateway's own
 * semantics (op whitelist, durationMs, write accounting, audit).
 *
 * Requires ait-core to be built (npm --prefix ../ait-core run build); the
 * suite skips itself when the dist entry cannot be resolved.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createNodeGateway, resolveCore } from "../src/core/gateway-node.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();

let coreAvailable = true;
let reason = "";
try {
  resolveCore();
} catch (err) {
  coreAvailable = false;
  reason = err.message;
}

const skip = !coreAvailable ? { skip: `ait-core dist unavailable: ${reason} (run: npm --prefix ../ait-core run build)` } : {};

/** GraphChanges 的全部数组（core 的 schema 是 strict 的，缺数组报 USAGE_ERROR）。 */
const emptyGraph = () => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });

let projectRoot;
let gateway;
const auditEntries = [];

before(() => {
  projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-gw-node-")));
  gateway = createNodeGateway({ projectRoot, audit: { append: (e) => (auditEntries.push(e), Promise.resolve()) } });
});

after(() => {
  // createCoreApi clients bind process.cwd(); the gateway chdir'd into the
  // temp project — restore so other suites in this process stay sane
  process.chdir(CWD);
  fs.rmSync(projectRoot, { recursive: true, force: true });
});

test("probe resolves the real build", {...skip, async fn() {
  const probe = await gateway.probe();
  assert.equal(probe.ok, true, probe.reason);
  assert.ok(typeof probe.version === "string" && probe.version.length > 0);
}});

test("op whitelist: unknown ops are BAD_ARGS without touching core", {...skip, async fn() {
  const r = await gateway.call("definitely.not-real");
  assert.equal(r.ok, false);
  assert.equal(r.code, "BAD_ARGS");
  const r2 = await gateway.call("session.get", "not-an-object");
  assert.equal(r2.code, "BAD_ARGS");
}});

test("full flow: init → version → prd analyze/apply → confirm → graph → search", {...skip, async fn() {
  // 1. init (a WRITE: it must land in the write accounting)
  const init = await gateway.call("project.init", { name: "gateway-node-test" });
  assert.equal(init.ok, true, init.error);
  assert.ok(init.durationMs >= 0);

  // 2. version.create → session.get sees the active version
  const created = await gateway.call("version.create", { version: "v1.0" });
  assert.equal(created.ok, true, created.error);
  assert.equal(created.data.version, "v1.0");
  const sess = await gateway.call("session.get");
  assert.equal(sess.ok, true);
  assert.equal(sess.data.active_version, "v1.0");
  assert.ok(typeof sess.data.layers === "object");
  const listed = await gateway.call("version.list");
  assert.ok(listed.data.versions.some((v) => v.version === "v1.0" && v.merged === false));

  // 3. prd create 走 spec-evolution/1（新建项目的默认）：旧两阶段调用被门禁拒绝，
  //    analyze 取讨论上下文 + 令牌，apply 提交 decisions / graph 写入
  const file = "prd/[PRD]-gw-demo.md";
  const root = "[PRD]-gw-demo";
  const refused = await gateway.call("prd.create", { id: root, action: "add" });
  assert.deepEqual([refused.ok, refused.code], [false, "EVOLUTION_REQUIRED"]);
  const ctx = await gateway.call("prd.create", { id: root, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "网关契约验证" } });
  assert.equal(ctx.ok, true, ctx.error);
  assert.equal(ctx.data.mode, "discussion-context");
  assert.equal(ctx.data.layer, "prd");
  assert.equal(ctx.data.id, root);
  assert.equal(ctx.data.evolution.original_request, "网关契约验证", "PRD 的原始诉求原样带回");
  assert.ok(typeof ctx.data.background === "string" && ctx.data.background.length >= 0);
  assert.ok(typeof ctx.data.context_token === "string" && ctx.data.context_token.length > 0);

  // a write with a WRONG token is refused
  const bad = await gateway.call("prd.create", { id: root, contextToken: "forged", evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: "网关契约验证", decisions: [], graph: emptyGraph() } });
  assert.equal(bad.ok, false);
  assert.equal(bad.code, "CONTEXT_TOKEN_INVALID");

  // apply: 同一意图 + 令牌 → written
  const content = ["<!-- @id:[PRD]-gw-demo -->", "## gateway 测试需求", "", "### 概述", "网关契约验证。", ""].join("\n");
  const written = await gateway.call("prd.create", { id: root, contextToken: ctx.data.context_token, evolution: {
    protocol: "spec-evolution/1", kind: "apply", userRequest: "网关契约验证",
    decisions: [{ id: root, action: "add", reason: "契约验证", content, placement: { file, after_chunk: null } }],
    graph: { nodes: { set: [{ id: root, file, layer: "prd", containing_chunk: null, role: "root" }], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } },
  } });
  assert.equal(written.ok, true, written.error);
  assert.equal(written.data.mode, "written");
  assert.ok(Array.isArray(written.data.chunks) && written.data.chunks.length > 0);

  // 4. layer confirm → phase advances
  const confirmed = await gateway.call("prd.confirm", {});
  assert.equal(confirmed.ok, true, confirmed.error);

  // 5. graph.export (the version's storage graph) + search. 锁层只把 chunk 提交到
  //    版本工作区；baseline 要到 version merge 才更新。
  const graph = await gateway.call("graph.export", { version: "v1.0" });
  assert.equal(graph.ok, true, graph.error);
  assert.ok(Array.isArray(graph.data.specs) && graph.data.specs.some((spec) => spec.chunk_id === "[PRD]-gw-demo"), "written PRD is in the version graph after confirm");
  assert.ok(Array.isArray(graph.data.edges));
  const hit = await gateway.call("search.query", { query: "gateway 测试需求", scope: "all" });
  assert.equal(hit.ok, true, hit.error);
  assert.ok(hit.data.count >= 1, "search (all) finds the written PRD");

  // 6. state panel reflects the version
  const state = await gateway.call("state.get", {});
  assert.equal(state.ok, true);
  assert.equal(state.data.version, "v1.0");
}});

test("core error codes pass through verbatim", {...skip, async fn() {
  const r = await gateway.call("version.create", { version: "v1.0" });
  assert.equal(r.ok, false);
  assert.equal(r.code, "MUTATION_CONFLICT", "core's {ok:false,code,error} arrives untouched");
}});

test("write accounting + audit trail", {...skip, async fn() {
  await gateway.writeIdle();
  assert.equal(gateway.inflight(), 0);
  const writes = auditEntries.filter((e) => e.kind === "core-write");
  const reads = auditEntries.filter((e) => e.kind === "core-read");
  assert.ok(writes.length >= 3, "init/version.create/prd.create(2nd stage) audited as writes");
  assert.ok(reads.length >= 3, "reads audited");
  for (const e of [...writes, ...reads]) {
    assert.ok(typeof e.cmd === "string");
    assert.ok(typeof e.durationMs === "number");
    // the audit summary must never carry content bodies
    assert.ok(!JSON.stringify(e).includes("### 概述"));
  }
}});

test("web graph DTO reads the ait-specgraph/2 storage written by project.init", {...skip, async fn() {
  // init writes the ait-specgraph/2 envelope, which the legacy combinedView file
  // reader rejects (GRAPH_UNREADABLE); exportWebGraph must fall back to graph.export
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-gw-web-")));
  try {
    const gw = createNodeGateway({ projectRoot: root });
    const init = await gw.call("project.init", { name: "web-dto" });
    assert.equal(init.ok, true, init.error);
    assert.match(fs.readFileSync(path.join(root, "project-docs", ".meta", "specgraph.yaml"), "utf8"), /"schema":\s*"ait-specgraph\/2"/);
    for (const version of ["baseline", "v0.1"]) {
      const web = await gw.exportWebGraph(version);
      assert.equal(web.ok, true, `${version}: ${web.code} ${web.error}`);
      assert.equal(web.version, version);
      assert.deepEqual(web.files, []);
      assert.deepEqual(web.edges, []);
    }
  } finally {
    process.chdir(CWD);
    fs.rmSync(root, { recursive: true, force: true });
  }
}});

test("guard evaluates the core write guard", {...skip, async fn() {
  await gateway.probe(); // guard decisions load during probe
  const blocked = gateway.guard("write", { path: "project-docs/docs/prd/x.md" });
  assert.equal(blocked.ok, true);
  assert.equal(blocked.data.decision, "block", "project-docs/docs is protected");
  const allowed = gateway.guard("write", { path: "src/app.ts" });
  assert.ok(["allow", "block"].includes(allowed.data.decision));
}});
