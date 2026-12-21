import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

import { AuditLog, TIMEOUTS, WriteLock, auditFileFor } from "../src/core/guard.mjs";
import { classifyArgs } from "../src/orchestrator/commands.mjs";

test("whitelist accepts every shape the console issues", () => {
  const cases = [
    [["version", "create", "v2.97"], "write"],
    [["version", "confirm", "v2.97"], "dangerous"],
    [["version", "merge", "v2.97"], "dangerous"],
    [["prd", "confirm", "--version", "v1.0"], "dangerous"],
    [["fsd", "revert", "--version", "v1.0"], "dangerous"],
    [["tdd", "confirm", "--version", "v1.0"], "dangerous"],
    [["codegen", "prepare", "[TDD]-demo", "--version", "v1.0"], "read"],
    [["codegen", "prepare", "[TDD]-demo"], "read"],
    [["deps", "[FSD]-svc:quota-check", "--direction", "both"], "read"],
    [["search", "[PRD]-loan"], "read"],
    [["state", "--format", "json"], "read"],
  ];
  for (const [args, kind] of cases) {
    const v = classifyArgs(args);
    assert.equal(v.kind, kind, `${args.join(" ")} → ${v.reason}`);
    assert.equal(
      v.timeoutMs,
      args[0] === "codegen" ? TIMEOUTS.codegen : kind === "read" ? TIMEOUTS.read : TIMEOUTS.write,
      `${args.join(" ")} timeout class`,
    );
  }
});

test("whitelist rejects configuration, injection and unknown shapes", () => {
  const rejected = [
    ["acceptance", "set", "rm -rf /"],
    // v2.0: ["acceptance","run"] and the other bypass commands are whitelisted
    // chat commands now — no longer on the reject list
    // v2.1: ["init"] 是合法的空白项目初始化命令
    ["init", "--name", "../evil"],
    ["prd", "create", "[PRD]-x", "--version", "v1.0", "--content-file", "/etc/passwd"],
    ["prd", "confirm", "--version", "v1.0", "--skip-context"],
    ["prd", "confirm"],
    ["prd", "confirm", "--version", "v1.0", "--version", "v2.0"],
    ["version", "create", "--based-on"],
    ["version", "create", "-rf"],
    ["version", "create", "../evil"],
    ["codegen", "prepare", "[PRD]-not-tdd"],
    ["deps", "not-a-chunk"],
    ["deps", "[PRD]-x", "--direction", "sideways"],
    ["search", "--help"],
    ["search", "a", "b"],
    ["state", "--format", "yaml"],
    ["write", "prd", "[PRD]-x", "--version", "v1.0", "--action", "add"], // missing --content
    ["commit", "extra"], // commit takes no positionals
    ["state", "--confirm-token", "abcdefghijklmnop"], // non-confirm command rejects the flag
    [],
    [1, 2],
  ];
  for (const args of rejected) {
    assert.equal(classifyArgs(args).kind, "invalid", JSON.stringify(args));
  }
});

test("WriteLock serializes writers and holds until idle resolves", async () => {
  let releaseIdle;
  let idle = Promise.resolve();
  const lock = new WriteLock({ idle: () => idle });
  let inside = 0;
  const first = lock.run(async () => {
    inside += 1;
    await new Promise((r) => setTimeout(r, 30));
    return "one";
  });
  await assert.rejects(lock.run(async () => "two"), (e) => e.code === "WRITE_BUSY");
  assert.equal(await first, "one");
  assert.equal(inside, 1);
  await lock.whenIdle();
  assert.equal(lock.busy, false);

  // a still-running child keeps the lock after fn returned
  idle = new Promise((r) => {
    releaseIdle = r;
  });
  await lock.run(async () => "three");
  assert.equal(lock.busy, true);
  await assert.rejects(lock.run(async () => "four"), (e) => e.code === "WRITE_BUSY");
  releaseIdle();
  await lock.whenIdle();
  assert.equal(lock.busy, false);
  assert.equal(await lock.run(async () => "five"), "five");
});

test("audit file lives outside the workspace and rotates", async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "ait-proj-"));
  const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), "ait-audit-"));
  const file = auditFileFor(project, auditDir);
  assert.ok(file.startsWith(auditDir + path.sep));
  assert.ok(!file.startsWith(project));
  assert.ok(auditFileFor(project, undefined).startsWith(path.join(os.homedir(), ".ait-agent", "audit")));

  const log = new AuditLog(project, { file, maxBytes: 300, keep: 2 });
  for (let i = 0; i < 12; i++) log.append({ kind: "read", cmd: "GET /api/boot", args: [String(i)], ok: true });
  await log.flush();
  assert.ok(fs.existsSync(file));
  assert.ok(fs.existsSync(`${file}.1`));
  assert.ok(fs.existsSync(`${file}.2`));
  assert.ok(!fs.existsSync(`${file}.3`));
  const line = JSON.parse(fs.readFileSync(file, "utf-8").trim().split("\n").pop());
  assert.equal(line.kind, "read");
  assert.equal(line.cmd, "GET /api/boot");
  assert.ok(fs.statSync(file).size <= 300);
});
