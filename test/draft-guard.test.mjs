import assert from "node:assert/strict";
import { test } from "node:test";

import { extractChunkIds, guardDraftContent } from "../src/orchestrator/draft-guard.mjs";

const ROOT_MD = [
  "<!-- @id:[FSD]-v3test -->",
  "## v3test FSD",
  "",
  "<!-- @id:[FSD]-v3test:auth -->",
  "### 认证",
  "",
  "```yaml",
  "derives: [\"[PRD]-v3test:login\"]",
  "```",
].join("\n");

test("根 + 内部 split 的草稿通过", () => {
  assert.deepEqual(guardDraftContent("[FSD]-v3test", ROOT_MD), { ok: true });
});

test("夹带其它文件 chunk 的草稿被拦截（fail-late 防御）", () => {
  const md = ROOT_MD + "\n<!-- @id:[FSD]-other:thing -->\nstray\n";
  const r = guardDraftContent("[FSD]-v3test", md);
  assert.equal(r.ok, false);
  assert.equal(r.code, "FOREIGN_CHUNK_ID");
  assert.match(r.error, /\[FSD\]-other:thing/);
  assert.match(r.hint, /specgraph/);
});

test("缺根 chunk / 无 @id 被拦截（ROOT_MISSING）", () => {
  assert.equal(guardDraftContent("[FSD]-v3test", "<!-- @id:[FSD]-v3test:only -->\n").code, "ROOT_MISSING");
  assert.equal(guardDraftContent("[FSD]-v3test", "no markers").code, "ROOT_MISSING");
  assert.equal(guardDraftContent("", "x").code, "BAD_TARGET");
  assert.equal(guardDraftContent(undefined, "x").code, "BAD_TARGET");
});

test("代码围栏内的 @id 不参与扫描；TDD 草稿同规则", () => {
  const md = ["<!-- @id:[TDD]-password -->", "```", "<!-- @id:[TDD]-fenced:fake -->", "```"].join("\n");
  assert.deepEqual(guardDraftContent("[TDD]-password", md), { ok: true });
  const md2 = md + "\n<!-- @id:[TDD]-password:detail -->\n";
  assert.deepEqual(guardDraftContent("[TDD]-password", md2), { ok: true });
});

test("extractChunkIds：围栏逐行翻转，~~~ 生效", () => {
  const md = "<!-- @id:a -->\n~~~\n<!-- @id:b -->\n~~~\n<!-- @id:c -->";
  assert.deepEqual(extractChunkIds(md), ["a", "c"]);
  assert.deepEqual(extractChunkIds(""), []);
  assert.deepEqual(extractChunkIds(null), []);
});
