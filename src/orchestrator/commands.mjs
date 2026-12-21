/**
 * commands.mjs — THE command registry (single source of truth) shared by
 * chat slash commands (`/ait …`) and the session-service dispatch (v2.0:
 * the former GUI exec/chunk/commit/resume/abort bypass endpoints are gone;
 * everything is a session command). Whitelist shapes, argument patterns,
 * confirmation rules and impact texts are defined only here.
 *
 * kind:
 *   read       — executed directly, killable on timeout
 *   write      — executed under the WriteLock, never killed on timeout
 *   dangerous  — layer/version-level freeze/unlock/merge + manual chunk
 *                writes: requires the confirm round-trip (confirm_required
 *                event + one-shot --confirm-token, v2.0)
 *   control    — jumps the queue, never enters history (abort)
 *   discussion — chat-only: two-phase create → background → LLM discussion
 *   codegen    — chat-only: codegen prepare → verified bundle → LLM session
 *
 * needsConfirm (any kind): first pass without `--confirm-token` is answered
 * with confirm_required (one-shot token); the re-post carrying a valid token
 * executes. Non-confirm commands reject `--confirm-token` outright.
 *
 * The whitelist (`classifyArgs`) only accepts declared shapes; anything
 * undeclared (--content-file, --skip-context, unknown flags …) is invalid.
 * `init` is registered for blank projects (v2.1); `acceptance set` registers
 * the required-run acceptance plan (spec-evolution/1) from the project's
 * configured command — never from chat text.
 */
import { CHUNK_ID_RE, CODEGEN_OWNER_RE, ROOT_ID_RE, SEARCH_RE, TIMEOUTS, VERSION_RE } from "../core/guard.mjs";
import { CONFIRM_TOKEN_RE } from "../protocol/aap.mjs";

/**
 * @typedef {"read"|"write"|"dangerous"|"control"|"discussion"|"codegen"} CmdKind
 * @typedef {{ path: string[], positionals: RegExp[], flags?: Record<string, RegExp>,
 *             required?: string[], kind: CmdKind, timeoutMs?: number, needsConfirm?: boolean,
 *             reason?: string, impact?: string[],
 *             usage: string, description: string }} CommandSpec
 */

const LAYERS = ["prd", "fsd", "tdd"];
const LAYER_IMPACT = {
  confirm: (l) => [`冻结 ${l.toUpperCase()} 层全部 chunk（committed 后再改报锁定错误，需 revert 解锁）`, "在 docs 仓产生该层冻结的 git commit 锚点"],
  revert: (l) => [`解除 ${l.toUpperCase()} 层冻结，可继续修改`, "版本内后续层的状态可能随之回退"],
};

/** @type {CommandSpec[]} */
const COMMAND_SPECS = [
  {
    path: ["init"],
    positionals: [],
    flags: { "--name": /^[a-z0-9_-]{1,64}$/ },
    kind: "write",
    usage: "/ait init [--name <project_name>]",
    description: "初始化空白项目骨架（只建目录，不创建版本）",
  },
  {
    path: ["version", "create"],
    positionals: [VERSION_RE],
    kind: "write",
    usage: "/ait version create <vX.Y>",
    description: "创建新的开发版本",
  },
  {
    path: ["version", "confirm"],
    positionals: [VERSION_RE],
    kind: "dangerous",
    needsConfirm: true,
    reason: "version confirm 作用于整个版本工作区",
    impact: ["对 baseline∪版本全量校验六不变式与验收命令", "宿主仓有未提交变更时自动提交并绑定为本版本制品"],
    usage: "/ait version confirm [<vX.Y>]",
    description: "版本级门禁确认（需二次确认）",
  },
  {
    path: ["version", "merge"],
    positionals: [VERSION_RE],
    kind: "dangerous",
    needsConfirm: true,
    reason: "version merge 作用于整个版本工作区",
    impact: ["把版本工作区合入 baseline（全有或全无）", "提交 docs 仓并记录 docs_commit / code_base 绑定"],
    usage: "/ait version merge [<vX.Y>]",
    description: "合入版本到基线（需二次确认）",
  },
  {
    // v3 discard：整版逃生口（CLI 本有此命令；注册到 agent 命令面供编排层
    // discard 重放原语与用户命令行使用，保证「agent 可走完整流程」含退出路径）
    path: ["version", "revert"],
    positionals: [VERSION_RE],
    kind: "dangerous",
    needsConfirm: true,
    reason: "version revert 整版物理删除（未合入版本的逃生口）",
    impact: ["物理删除该版本工作区的全部内容（baseline 不受影响）", "已 merge 的版本不可 revert；删除后同号可重新 version create"],
    usage: "/ait version revert <vX.Y>",
    description: "整版退出（物理删除，需二次确认）",
  },
  ...LAYERS.flatMap((layer) =>
    ["confirm", "revert"].map((sub) => ({
      path: [layer, sub],
      positionals: [],
      flags: { "--version": VERSION_RE },
      required: ["--version"],
      kind: /** @type {CmdKind} */ ("dangerous"),
      needsConfirm: true,
      reason: `${layer} ${sub} 冻结/解锁整层（层级命令，非单 chunk）`,
      impact: LAYER_IMPACT[sub](layer),
      usage: `/ait ${layer} ${sub} [--version <vX.Y>]`,
      description: `${layer.toUpperCase()} 层${sub === "confirm" ? "冻结确认" : "解锁"}（需二次确认）`,
    })),
  ),
  {
    path: ["codegen", "prepare"],
    positionals: [CODEGEN_OWNER_RE],
    flags: { "--version": VERSION_RE },
    kind: "read",
    // delivery.prepare is a core WRITE (memory-mode delivery registration) —
    // it gets the codegen budget, not the read one
    timeoutMs: TIMEOUTS.codegen,
    usage: "/ait codegen prepare <[TDD]-id | [FSD]-id:TEST | [TDD]-id:TEST> [--version <vX.Y>]",
    description: "交付 codegen bundle（TDD 根 / 模块验收文件 / 单测文件）；在对话中执行时开启只读 codegen 会话",
  },
  {
    // 新协议下验收是一份覆盖全部 required_runs 的计划：读 acceptance.show 的清单逐 run
    // 绑定命令。命令面刻意不接受自定义命令——验收命令会被 core 真实执行，属于项目
    // 配置（CLI / 配置文件），这里只沿用已配置的命令
    path: ["acceptance", "set"],
    positionals: [],
    kind: "write",
    usage: "/ait acceptance set",
    description: "登记验收计划：按当前 TEST 图的 required_runs 逐条绑定已配置的验收命令",
  },
  {
    path: ["deps"],
    positionals: [CHUNK_ID_RE],
    flags: { "--direction": /^(in|out|both)$/ },
    kind: "read",
    usage: "/ait deps <chunk-id> [--direction in|out|both]",
    description: "查询 chunk 依赖关系",
  },
  { path: ["search"], positionals: [SEARCH_RE], kind: "read", usage: "/ait search <关键词>", description: "全文检索 chunk" },
  {
    path: ["state"],
    positionals: [],
    flags: { "--format": /^json$/ },
    kind: "read",
    usage: "/ait state",
    description: "当前版本与阶段",
  },
  {
    // v2.0: adopt the discussion draft (replaces POST /sessions/:id/commit)
    path: ["commit"],
    positionals: [],
    kind: "write",
    needsConfirm: true,
    reason: "把讨论草稿写入版本工作区（两阶段落盘）",
    impact: ["写前重新 prepare 比对 context_token，漂移则作废草稿", "写入 versions/<v>/ 工作副本，merge 前不触碰基线"],
    usage: "/ait commit",
    description: "采纳讨论草稿写入工作区（需二次确认）",
  },
  {
    // v2.0: manual chunk content write (replaces POST /chunks/write)
    path: ["write"],
    positionals: [/^(prd|fsd|tdd)$/, ROOT_ID_RE],
    flags: {
      "--version": VERSION_RE,
      "--action": /^(add|modify)$/,
      "--parent": CHUNK_ID_RE,
      "--content": /^[\s\S]{1,1000000}$/,
    },
    required: ["--version", "--action", "--content"],
    kind: "dangerous",
    needsConfirm: true,
    reason: "手填 chunk 两阶段写入（prepare → content-file 落盘）",
    impact: ["写入 versions/<v>/ 工作副本（独立 docs 仓），merge 前不触碰基线", "由 AIT 校验层收口（PRD 契约/EARS 等）"],
    usage: '/ait write <prd|fsd|tdd> <root-id> --version <v> --action add|modify [--parent <chunk>] --content "<markdown>"',
    description: "手填 chunk 落盘（需二次确认）",
  },
  {
    // v2.0: resume a history session (replaces POST /sessions/:id/resume)
    path: ["resume"],
    positionals: [],
    kind: "read",
    usage: "/ait resume",
    description: "恢复当前会话对应的历史任务（重取讨论背景/codegen bundle）",
  },
  {
    // v2.0: abort the running turn (replaces POST /sessions/:id/abort)
    path: ["abort"],
    positionals: [],
    kind: "control",
    usage: "/ait abort",
    description: "中止当前轮（控制命令：插队、不进历史、不占串行闸门）",
  },
  {
    // v2.0: run the configured acceptance command (replaces POST /acceptance/run)
    path: ["acceptance", "run"],
    positionals: [],
    kind: "read",
    usage: "/ait acceptance run",
    description: "运行制品验收命令（与写操作串行）",
  },
];

/** Chat-only commands (not exec-able): listed for completion/help only. */
const CHAT_COMMANDS = [
  ...LAYERS.map((layer) => ({
    name: `${layer} create`,
    kind: "discussion",
    usage: `/ait ${layer} create [<[${layer.toUpperCase()}]-id>] [--parent <chunk-id>] [--action add|modify] "<意图>"`,
    description: `${layer.toUpperCase()} 层讨论：取讨论背景 → AI 讨论 → 产出 chunk 草稿（确认后写入工作区）`,
  })),
  {
    name: "fsd decompose",
    kind: "discussion",
    usage: '/ait fsd decompose <[FSD]-parent:split> <[FSD]-child> "<意图>"',
    description: "FSD 递归分解讨论（触发 ait-fsd-decompose skill：按组织架构拆分 FSD tree）",
  },
  { name: "help", kind: "read", usage: "/ait help", description: "列出可用命令" },
];

function matchSpec(spec, args) {
  if (args.length < spec.path.length || spec.path.some((p, i) => args[i] !== p)) return null;
  const rest = args.slice(spec.path.length);
  // needsConfirm commands accept --confirm-token; nobody else does
  const flags = { ...(spec.needsConfirm ? { "--confirm-token": CONFIRM_TOKEN_RE } : {}), ...spec.flags };
  const positionals = [];
  const seen = new Set();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a.startsWith("-")) {
      const pattern = flags[a];
      if (!pattern) return `不允许的参数 ${a}`;
      if (seen.has(a)) return `参数 ${a} 重复`;
      const value = rest[++i];
      if (value === undefined || !pattern.test(value)) return `参数 ${a} 的值非法`;
      seen.add(a);
    } else {
      positionals.push(a);
    }
  }
  if (positionals.length !== spec.positionals.length) {
    return `位置参数个数应为 ${spec.positionals.length}`;
  }
  const bad = positionals.findIndex((p, i) => !spec.positionals[i].test(p));
  if (bad >= 0) return `第 ${bad + 1} 个位置参数非法`;
  const missing = (spec.required ?? []).find((f) => !seen.has(f));
  if (missing) return `缺少必填参数 ${missing}`;
  return "";
}

/** @returns {{kind: CmdKind|"invalid", reason: string, spec?: CommandSpec, timeoutMs?: number, impact?: string[]}} */
export function classifyArgs(args) {
  if (!Array.isArray(args) || args.length === 0) {
    return { kind: "invalid", reason: "empty args" };
  }
  if (args.some((a) => typeof a !== "string")) {
    return { kind: "invalid", reason: "every arg must be a string" };
  }
  for (const spec of COMMAND_SPECS) {
    const verdict = matchSpec(spec, args);
    if (verdict === null) continue;
    if (verdict) return { kind: "invalid", reason: `${spec.path.join(" ")}: ${verdict}` };
    const timeoutMs = spec.timeoutMs ?? (spec.kind === "read" ? TIMEOUTS.read : TIMEOUTS.write);
    return { kind: spec.kind, reason: spec.reason ?? "", spec, timeoutMs, impact: spec.impact ?? [] };
  }
  return { kind: "invalid", reason: `命令不在白名单内: ${args.slice(0, 2).join(" ")}` };
}

/** Validate an exec args array's envelope (shape only, not the whitelist). */
export function assertArgsArray(args) {
  if (!Array.isArray(args) || args.length === 0 || args.length > 32) {
    return "args must be a non-empty array (max 32 items)";
  }
  for (const a of args) {
    if (typeof a !== "string" || a.length === 0 || a.length > 1_200_000) {
      return "every arg must be a non-empty string (max 1,200,000 chars)";
    }
  }
  return null;
}

/** Target version of a whitelisted mutating command (null = not version-bound). */
export function execTargetVersion(args) {
  if (args[0] === "version" && args[1] === "create") return null;
  const i = args.indexOf("--version");
  if (i >= 0) return args[i + 1] ?? null;
  if (args[0] === "version") return args[2] ?? null;
  return null;
}

/**
 * Fill the current dev version into a slash command that omits it
 * (`/ait prd confirm` → `prd confirm --version v1`, `/ait version merge` →
 * `version merge v1`). Pure; returns a new array.
 */
export function withDefaultVersion(args, devVersion) {
  if (!devVersion) return [...args];
  const [a, b] = args;
  if (LAYERS.includes(a) && (b === "confirm" || b === "revert") && !args.includes("--version")) {
    return [...args, "--version", devVersion];
  }
  if (a === "codegen" && b === "prepare" && !args.includes("--version")) return [...args, "--version", devVersion];
  if (a === "version" && (b === "confirm" || b === "merge") && (args.length === 2 || args[2].startsWith("-"))) {
    return [a, b, devVersion, ...args.slice(2)];
  }
  return [...args];
}

/** Command catalogue for completion / help (stable order). */
export function listCommands() {
  return [
    ...CHAT_COMMANDS,
    ...COMMAND_SPECS.map((s) => ({
      name: s.path.join(" "),
      kind: s.kind,
      usage: s.usage,
      description: s.description,
      needsConfirm: s.kind === "dangerous" || !!s.needsConfirm,
    })),
  ].map((c) => ({ needsConfirm: false, ...c }));
}
