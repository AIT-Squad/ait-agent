/**
 * v2.1 工作流契约：10 态 phase 相关命令面与网关白名单。
 * 只断言注册与分类，不依赖真实 ait-core 项目（顺序表由 ait-core 单点把关）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyArgs, listCommands } from "../src/orchestrator/commands.mjs";
import { CORE_OPS, isWriteOp } from "../src/core/gateway.mjs";

test("空白项目 init 已注册为合法写命令，且 --name 受严格正则约束", () => {
  assert.equal(classifyArgs(["init"]).kind, "write");
  assert.equal(classifyArgs(["init", "--name", "my_project"]).kind, "write");
  assert.equal(classifyArgs(["init", "--name", "../escape"]).kind, "invalid");
  assert.equal(classifyArgs(["init", "--check"]).kind, "invalid");
  assert.ok(listCommands().some((c) => c.name === "init" && c.kind === "write"));
});

test("version.advancePhase 在网关白名单内且按写操作分类", () => {
  assert.ok(CORE_OPS.includes("version.advancePhase"));
  assert.equal(isWriteOp("version.advancePhase", { version: "v1.0", phase: "codegen" }), true);
});

test("写命令仍只允许 add|modify，不伪造 chunk delete 后端能力", () => {
  assert.equal(
    classifyArgs(["write", "prd", "[PRD]-demo", "--version", "v1.0", "--action", "delete", "--content", "x"]).kind,
    "invalid",
  );
  assert.equal(
    classifyArgs(["write", "prd", "[PRD]-demo", "--version", "v1.0", "--action", "add", "--content", "x"]).kind,
    "dangerous",
  );
});

test("10 态 phase 命令顺序在文档中有单一真源描述", async () => {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const here = path.dirname(fileURLToPath(import.meta.url));
  const protocol = await fs.readFile(path.join(here, "..", "PROTOCOL.md"), "utf8");
  assert.match(protocol, /tdd-confirm → codegen → version-confirm → merged/);
  assert.match(protocol, /command_result.*phase/);
});
