/**
 * CoreGateway contract: the SAME assertions run against BOTH implementations
 * — gateway-node (real ait-core, temp project) and gateway-fake (in-memory).
 * The fake is what tests and the web e2e run against; if it ever drifts from
 * the real return shapes, this suite fails first.
 *
 * A future gateway (or a replaced core) only has to pass this file.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { createFakeGateway } from "../src/core/gateway-fake.mjs";
import { createNodeGateway, resolveCore } from "../src/core/gateway-node.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CWD = process.cwd();

let nodeAvailable = true;
try {
  resolveCore();
} catch {
  nodeAvailable = false;
}

/** @type {Array<{id: string, make: () => Promise<{gateway: any, cleanup: () => void}>}>} */
const impls = [
  {
    id: "fake",
    make: async () => {
      const gateway = createFakeGateway({ projectRoot: "/fake/project" });
      return { gateway, cleanup: () => {} };
    },
  },
  ...(nodeAvailable
    ? [
        {
          id: "node",
          make: async () => {
            const projectRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ait-gw-contract-")));
            const gateway = createNodeGateway({ projectRoot });
            assert.equal((await gateway.call("project.init", { name: "contract-project" })).ok, true);
            assert.equal((await gateway.call("version.create", { version: "v1.0" })).ok, true);
            return { gateway, cleanup: () => {
              process.chdir(CWD);
              fs.rmSync(projectRoot, { recursive: true, force: true });
            } };
          },
        },
      ]
    : []),
];

const contract = (name, fn) => {
  for (const impl of impls) {
    test(`${name} [${impl.id}]`, async () => {
      const { gateway, cleanup } = await impl.make();
      try {
        await fn(gateway);
      } finally {
        cleanup();
      }
    });
  }
};

contract("probe reports ok + version", async (gateway) => {
  const probe = await gateway.probe();
  assert.equal(probe.ok, true, probe.reason);
  assert.ok(typeof probe.version === "string" && probe.version.length > 0);
});

contract("unknown ops and bad inputs are BAD_ARGS", async (gateway) => {
  assert.equal((await gateway.call("nope.nothing")).code, "BAD_ARGS");
  assert.equal((await gateway.call("session.get", 42)).code, "BAD_ARGS");
  assert.equal((await gateway.call("session.get", [1])).code, "BAD_ARGS");
});

contract("session.get / version.list agree on the active dev version", async (gateway) => {
  const sess = await gateway.call("session.get");
  assert.equal(sess.ok, true, sess.error);
  assert.equal(typeof sess.data.project_root, "string");
  assert.equal(sess.data.active_version, "v1.0");
  assert.ok(sess.data.layers && typeof sess.data.layers.prd === "object");
  const listed = await gateway.call("version.list");
  assert.equal(listed.ok, true);
  assert.ok(Array.isArray(listed.data.versions));
  assert.ok(listed.data.versions.some((v) => v.version === "v1.0" && v.merged === false));
});

contract("state.get returns the StatePanel shape", async (gateway) => {
  const r = await gateway.call("state.get");
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.version, "v1.0");
  assert.ok(typeof r.data.phase === "string");
  assert.ok(Array.isArray(r.data.working) && Array.isArray(r.data.staged) && Array.isArray(r.data.committed));
  assert.ok(r.data.counts && typeof r.data.counts.prd === "number");
});

const emptyGraph = () => ({ nodes: { set: [], remove: [] }, add: [], remove: [], artifacts: { set: [], remove: [] }, tests: { set: [], remove: [] }, interfaces: { set: [], remove: [] }, uses: { set: [], remove: [] } });

contract("document create follows the project's core protocol", async (gateway) => {
  // 新建项目在真实 ait-core 上是 spec-evolution/1；fake 默认模拟旧协议项目
  const evolution = (await gateway.call("project.init", { check: true })).data?.project_model === "spec-evolution/1";
  const id = "[PRD]-gwdoc";
  if (evolution) {
    const refused = await gateway.call("prd.create", { id, action: "add" });
    assert.deepEqual([refused.ok, refused.code], [false, "EVOLUTION_REQUIRED"], "旧两阶段调用被门禁拒绝");
  }
  // stage 1 — discussion context (read-shaped), issues a token
  const ctx = await gateway.call("prd.create", evolution
    ? { id, evolution: { protocol: "spec-evolution/1", kind: "analyze", userRequest: "契约验证" } }
    : { id, action: "add" });
  assert.equal(ctx.ok, true, ctx.error);
  assert.equal(ctx.data.mode, "discussion-context");
  assert.equal(ctx.data.layer, "prd");
  assert.equal(ctx.data.id, "[PRD]-gwdoc");
  assert.equal(ctx.data.version, "v1.0");
  assert.equal(typeof ctx.data.background, "string"); // 首个 PRD 分析时还没有现行正文
  assert.ok(typeof ctx.data.context_token === "string" && ctx.data.context_token.length > 0);

  // a forged token never writes
  const forged = await gateway.call("prd.create", evolution
    ? { id, contextToken: "forged", evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: "契约验证", decisions: [], graph: emptyGraph() } }
    : { id, action: "add", content: "x", contextToken: "forged" });
  assert.equal(forged.ok, false);
  assert.equal(forged.code, "CONTEXT_TOKEN_INVALID");

  // stage 2 — same intent + content + token: written
  const file = "prd/[PRD]-gwdoc.md";
  const content = "<!-- @id:[PRD]-gwdoc -->\n## contract 需求\n";
  const written = await gateway.call("prd.create", evolution
    ? { id, contextToken: ctx.data.context_token, evolution: { protocol: "spec-evolution/1", kind: "apply", userRequest: "契约验证",
        decisions: [{ id, action: "add", reason: "契约验证", content, placement: { file, after_chunk: null } }],
        graph: { ...emptyGraph(), nodes: { set: [{ id, file, layer: "prd", containing_chunk: null, role: "root" }], remove: [] } } } }
    : { id, action: "add", content, contextToken: ctx.data.context_token });
  assert.equal(written.ok, true, written.error);
  assert.equal(written.data.mode, "written");
  assert.equal(written.data.layer, "prd");
  assert.ok(Array.isArray(written.data.chunks));
});

contract("graph.query answers with found/direction/edges", async (gateway) => {
  const r = await gateway.call("graph.query", { target: "[PRD]-gwdoc", direction: "both" });
  assert.equal(r.ok, true, r.error);
  assert.equal(typeof r.data.found, "boolean");
  assert.equal(r.data.direction, "both");
  assert.ok(Array.isArray(r.data.edges));
});

contract("graph.impact answers with impacted/count", async (gateway) => {
  const r = await gateway.call("graph.impact", { target: "[PRD]-gwdoc" });
  assert.equal(r.ok, true, r.error);
  assert.equal(typeof r.data.found, "boolean");
  assert.ok(Array.isArray(r.data.impacted));
  assert.equal(typeof r.data.count, "number");
});

contract("search.baselineStats returns docs/chunks/edges counts", async (gateway) => {
  const r = await gateway.call("search.baselineStats");
  assert.equal(r.ok, true, r.error);
  assert.ok(r.data.docs && typeof r.data.docs.prd === "number");
  assert.equal(typeof r.data.chunks, "number");
  assert.ok(r.data.edges && typeof r.data.edges.derives === "number");
});

contract("guard answers allow/block decisions", async (gateway) => {
  await gateway.probe();
  const r = gateway.guard("write", { path: "project-docs/docs/prd/x.md" });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.data.decision, "block");
});

contract("every result carries durationMs; writes stay accounted", async (gateway) => {
  const r = await gateway.call("session.get");
  assert.equal(typeof r.durationMs, "number");
  const w = await gateway.call("version.create", { version: "v1.0" }); // duplicate of the active version
  assert.equal(w.ok, false);
  assert.equal(w.code, "MUTATION_CONFLICT"); // 同号重复开版：ait-core 与 fake 同码
  assert.equal(typeof w.durationMs, "number");
  await gateway.writeIdle();
  assert.equal(gateway.inflight(), 0);
});

// the impl listing itself is part of the contract
test("both implementations are exercised (node skipped only when ait-core is unbuilt)", () => {
  assert.equal(impls.length, nodeAvailable ? 2 : 1);
});
