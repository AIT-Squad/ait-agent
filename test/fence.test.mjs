import assert from "node:assert/strict";
import { test } from "node:test";

import { extractFence } from "../src/core/fence.mjs";

test("4-backtick outer fence keeps a nested ```yaml block intact", () => {
  const text = [
    "说明",
    "````ait-chunk",
    "<!-- @id:[TDD]-demo -->",
    "# demo",
    "```yaml",
    "target_file: src/demo.py",
    "```",
    "tail line",
    "````",
    "结尾",
  ].join("\n");
  const body = extractFence(text, "ait-chunk");
  assert.ok(body.includes("target_file: src/demo.py"));
  assert.ok(body.endsWith("tail line"));
  assert.ok(body.includes("```yaml"));
});

test("tilde fences and longer closers are supported", () => {
  assert.equal(extractFence("~~~code\nprint(1)\n~~~", "code"), "print(1)");
  assert.equal(extractFence("```code\nx\n`````", "code"), "x");
  // shorter or other-char closers do not close
  assert.equal(extractFence("````code\na\n```\nb\n````", "code"), "a\n```\nb");
  assert.equal(extractFence("~~~code\na\n```\nb\n~~~", "code"), "a\n```\nb");
});

test("unclosed fence is invalid", () => {
  assert.equal(extractFence("```ait-chunk\nhalf a draft", "ait-chunk"), null);
  assert.equal(extractFence("````ait-chunk\na\n```\n", "ait-chunk"), null);
});

test("info must match exactly; the longest of several wins", () => {
  assert.equal(extractFence("```ait-chunkx\na\n```", "ait-chunk"), null);
  assert.equal(extractFence("```python\na\n```", "code"), null);
  const text = "```code\nshort\n```\n\n```code\nmuch longer body\n```";
  assert.equal(extractFence(text, "code"), "much longer body");
  assert.equal(extractFence("", "code"), null);
  assert.equal(extractFence("```code\n\n```", "code"), null);
});

test("CRLF input", () => {
  assert.equal(extractFence("```code\r\nline1\r\nline2\r\n```\r\n", "code"), "line1\nline2");
});

test("closing line with trailing prose still closes (real-model drift)", () => {
  assert.equal(extractFence("````ait-chunk\na\n```` 以上是草稿", "ait-chunk"), "a");
  assert.equal(extractFence("```code\nx\n``` done", "code"), "x");
  // strict closing still wins when both are present
  const text = "````ait-chunk\na\n```\nb\n````\n````ait-chunk\nc\n```` tail";
  assert.ok(extractFence(text, "ait-chunk").includes("```"));
});

test("info compare ignores case and _ / - differences", () => {
  assert.equal(extractFence("````AIT-CHUNK\nx\n````", "ait-chunk"), "x");
  assert.equal(extractFence("```ait_chunk\nx\n```", "ait-chunk"), "x");
  assert.equal(extractFence("```ait-chunkx\nx\n```", "ait-chunk"), null);
});

test("untagged fallback only claims fences that carry chunk markers", () => {
  const tagged = "```\n<!-- @id:[FSD]-a -->\n## a\n```";
  assert.equal(extractFence(tagged, "ait-chunk"), null);
  assert.ok(extractFence(tagged, "ait-chunk", { untagged: true }).includes("@id"));
  assert.equal(extractFence("```python\nprint(1)\n```", "code", { untagged: true }), null);
  assert.equal(extractFence("```\nplain text\n```", "ait-chunk", { untagged: true }), null);
});
