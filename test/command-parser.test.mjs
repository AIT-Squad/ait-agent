import assert from "node:assert/strict";
import { test } from "node:test";

import { parseInput, toIntent, tokenize } from "../src/orchestrator/command-parser.mjs";
import { classifyArgs, listCommands, withDefaultVersion } from "../src/orchestrator/commands.mjs";

const intentOf = (text) => {
  const p = parseInput(text);
  assert.equal(p.type, "command", JSON.stringify(p));
  return toIntent(p.tokens);
};

test("plain text is not a command; /ait prefix must be a whole word", () => {
  assert.deepEqual(parseInput("  hello  "), { type: "text", text: "hello" });
  assert.equal(parseInput("/aitx prd").type, "text");
  assert.equal(parseInput("").type, "error");
  // v2.1: the message budget is 1.5M chars (long pastes ride along)
  assert.equal(parseInput("x".repeat(1_500_001)).code, "BAD_ARGS");
  assert.equal(parseInput("x".repeat(1_500_000)).type, "text");
});

test("tokenizer: double/single/CJK quotes and escapes", () => {
  assert.deepEqual(tokenize(`prd create "我要 做" 'a b' “中 文” "q\\"x"`).tokens, ["prd", "create", "我要 做", "a b", "中 文", 'q"x']);
  assert.equal(tokenize(`"unclosed`).ok, false);
  assert.deepEqual(tokenize(`a "" b`).tokens, ["a", "", "b"]);
});

test("/ait prd create with only an intent leaves the target to inference", () => {
  assert.deepEqual(intentOf('/ait prd create "我要做一个新的需求"'), {
    type: "discussion",
    layer: "prd",
    chunkId: null,
    parent: null,
    action: null,
    version: null,
    text: "我要做一个新的需求",
  });
});

test("create with id, parent, action and version", () => {
  const i = intentOf('/ait fsd create [FSD]-svc --parent [PRD]-loan --action add --version v2.0 "派生功能树"');
  assert.equal(i.chunkId, "[FSD]-svc");
  assert.equal(i.parent, "[PRD]-loan");
  assert.equal(i.action, "add");
  assert.equal(i.version, "v2.0");
  assert.equal(i.text, "派生功能树");
});

test("decompose and codegen shapes", () => {
  const d = intentOf('/ait fsd decompose [FSD]-svc:quota [FSD]-quota "拆分"');
  assert.deepEqual([d.layer, d.parent, d.chunkId, d.text], ["fsd", "[FSD]-svc:quota", "[FSD]-quota", "拆分"]);
  assert.deepEqual(intentOf("/ait codegen [TDD]-a"), { type: "codegen", tdd: "[TDD]-a", version: null, text: "" });
  assert.equal(intentOf("/ait codegen prepare [TDD]-a --version v1.0").version, "v1.0");
});

test("invalid shapes are rejected before reaching the CLI", () => {
  for (const bad of [
    "/ait prd create [FSD]-wrong-layer",
    "/ait prd create [PRD]-x:split",
    "/ait prd create --content-file /etc/passwd",
    "/ait prd create --action delete",
    "/ait prd create --parent ../../etc",
    "/ait fsd decompose nope [FSD]-x",
    "/ait codegen prepare [PRD]-x",
  ]) {
    assert.equal(intentOf(bad).type, "error", bad);
  }
});

test("other commands become exec intents validated by the whitelist", () => {
  const i = intentOf("/ait prd confirm");
  assert.deepEqual(i, { type: "exec", args: ["prd", "confirm"] });
  const filled = withDefaultVersion(i.args, "v1.0");
  assert.deepEqual(filled, ["prd", "confirm", "--version", "v1.0"]);
  assert.equal(classifyArgs(filled).kind, "dangerous");
  assert.deepEqual(withDefaultVersion(["version", "merge"], "v1.0"), ["version", "merge", "v1.0"]);
  assert.deepEqual(withDefaultVersion(["version", "merge", "v0.0"], "v1.0"), ["version", "merge", "v0.0"]);
  // v2.1: 空白项目初始化已注册为合法写命令（只建骨架，不创建版本）
  assert.equal(classifyArgs(intentOf("/ait init").args).kind, "write");
  assert.equal(classifyArgs(intentOf("/ait init --name my_project").args).kind, "write");
  assert.equal(classifyArgs(intentOf("/ait init --name ../escape").args).kind, "invalid");
  assert.equal(classifyArgs(intentOf("/ait acceptance set 'rm -rf /'").args).kind, "invalid");
  assert.equal(intentOf("/ait").type, "help");
});

test("command catalogue marks dangerous commands", () => {
  const cmds = listCommands();
  assert.ok(cmds.find((c) => c.name === "prd create" && c.kind === "discussion"));
  assert.equal(cmds.find((c) => c.name === "version merge").needsConfirm, true);
  assert.equal(cmds.find((c) => c.name === "state").needsConfirm, false);
});

// ── v2.0: control intents + confirm tokens ──────────────────────────────────

test("v2.0 /ait abort parses as a control intent; other abort shapes fall to exec", () => {
  assert.deepEqual(toIntent(["abort"]), { type: "control", command: "abort" });
  // stray arguments after abort are not control: the whitelist rejects them
  const v = classifyArgs(["abort", "now"]);
  assert.equal(v.kind, "invalid");
});

test("v2.0 --confirm-token is whitelisted only on needsConfirm commands", () => {
  const ok = classifyArgs(["prd", "confirm", "--version", "v1.0", "--confirm-token", "a".repeat(32)]);
  assert.equal(ok.kind, "dangerous");
  assert.equal(ok.spec.needsConfirm, true);
  const bad = classifyArgs(["state", "--confirm-token", "a".repeat(32)]);
  assert.equal(bad.kind, "invalid");
  const short = classifyArgs(["prd", "confirm", "--version", "v1.0", "--confirm-token", "short"]);
  assert.equal(short.kind, "invalid");
});

test("v2.0 registry: commit / write / resume / abort / acceptance run", () => {
  const names = listCommands().map((c) => c.name);
  for (const n of ["commit", "write", "resume", "abort", "acceptance run"]) assert.ok(names.includes(n), n);
  const w = classifyArgs(["write", "prd", "[PRD]-demo", "--version", "v1.0", "--action", "modify", "--content", "x"]);
  assert.equal(w.kind, "dangerous");
  assert.equal(w.spec.needsConfirm, true);
  // missing required flags / bad shapes
  for (const args of [
    ["write", "prd", "[PRD]-demo", "--version", "v1.0", "--action", "modify"],
    ["write", "prd", "[PRD]-demo", "--version", "v1.0", "--content", "x"],
    ["write", "prd", "[PRD]-demo", "--action", "modify", "--content", "x"],
    ["write", "not-a-root", "--version", "v1.0", "--action", "modify", "--content", "x"],
    ["write", "spec", "[PRD]-demo", "--version", "v1.0", "--action", "add", "--content", "x"],
  ]) {
    assert.equal(classifyArgs(args).kind, "invalid", JSON.stringify(args));
  }
  assert.equal(classifyArgs(["commit", "x"]).kind, "invalid");
  assert.equal(classifyArgs(["resume", "x"]).kind, "invalid");
  assert.equal(classifyArgs(["acceptance", "run", "x"]).kind, "invalid");
});
