/**
 * Static layering: ait-agent is the runtime-agnostic service — NO LLM host
 * package anywhere under src/ (the pi adapter lives in the ait-pi shell and is
 * injected via AIT_AGENT_ADAPTER_MODULES). core + orchestrator + http stay
 * host-agnostic, and core never imports the orchestrator's session layer.
 *
 * v2.1 gateway seams:
 *   - only src/core/gateway-*.mjs may touch the ait-core package (import,
 *     specifier resolution or dist file URLs) — everything else goes through
 *     the CoreGateway contract in gateway.mjs;
 *   - LLM adapters never import the core gateway / spec-service / orchestrator;
 *   - nothing under src/ spawns processes (the Python CLI bridge is gone).
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
const HOST_PKG = /from\s+["'](@earendil-works\/|@anthropic-ai\/|@mariozechner\/|openai)|import\(\s*["'](@earendil-works\/|@anthropic-ai\/)/;
const AIT_CORE = /from\s+["']ait-core["']|import\.meta\.resolve\(\s*["']ait-core["']|ait-core[\/\\]dist/;

function files(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? files(path.join(dir, d.name)) : [path.join(dir, d.name)]));
}

const allSrc = files(SRC);

test("no LLM host package anywhere in src (runtimes live in shell packages)", () => {
  for (const f of allSrc) {
    assert.doesNotMatch(fs.readFileSync(f, "utf-8"), HOST_PKG, path.relative(SRC, f));
  }
});

test("orchestrator/core never import a concrete adapter", () => {
  for (const f of allSrc) {
    if (f.includes(`${path.sep}adapters${path.sep}`)) continue;
    assert.doesNotMatch(fs.readFileSync(f, "utf-8"), /adapters\/(pi|fake|claude)/, path.relative(SRC, f));
  }
});

test("core does not depend on sessions", () => {
  for (const f of files(path.join(SRC, "core"))) {
    assert.doesNotMatch(fs.readFileSync(f, "utf-8"), /session-service|adapters\//, path.relative(SRC, f));
  }
});

test("only gateway implementations may touch the ait-core package", () => {
  for (const f of allSrc) {
    const rel = path.relative(SRC, f);
    if (/^core[\/\\]gateway-(node|fake)\.mjs$/.test(rel)) continue;
    assert.doesNotMatch(fs.readFileSync(f, "utf-8"), AIT_CORE, rel);
  }
});

test("adapters stay off the core gateway and the orchestrator", () => {
  for (const f of files(path.join(SRC, "adapters"))) {
    assert.doesNotMatch(fs.readFileSync(f, "utf-8"), /from\s+["']\.\.\/(core|orchestrator)\//, path.relative(SRC, f));
  }
});

test("nothing under src spawns the ait CLI (the bridge is gone)", () => {
  for (const f of allSrc) {
    assert.doesNotMatch(
      fs.readFileSync(f, "utf-8"),
      /spawn\w*\(\s*["']ait["']|execFile\w*\(\s*["']ait["']|spawn\w*\(\s*\w+,\s*\[\s*["']ait["']/,
      path.relative(SRC, f),
    );
  }
});
