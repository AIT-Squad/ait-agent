# AAP DTO ↔ ait-core 映射表（verify-contracts 产出）

依据（file:line 以当日代码为准）：
- web 消费面：`ait-web/web/src/api/client.ts`、`web/src/types/spec.ts`、`web/src/state/store.tsx`、`web/src/views/**`、`web/src/components/**`
- core 契约：`ait-core/src/api/types.ts`、`ait-core/src/api/operations.ts`、`ait-core/src/specgraph/graph-model.ts`
- 旧 Python 图谱产出（web 契约出处）：`skill/ait/ait/cli.py:1222-1318`（`_export_web_json`）

前提：ait-core 不改。web 前端不改（仅计划内的订阅竞态/转义等修复）。

## 0. web 实际消费面

`client.ts` 只调用 3 个数据接口：`getBoot`（`/boot`）、`info("graph")`、`info("impact")`。
`/info` 其余 8 类（state/versions/version/relations/deps/search/summary/validate）前端未调用
→ 这些类型的响应结构可以直接透传 core 返回（含 `data` 展开），仅参数需修正。

## 1. `/boot`（BootInfo，web/src/types/spec.ts:44）

| web 字段 | web 读取点 | 来源（ait-core） | 备注 |
|---|---|---|---|
| `project` | TopBar:49 | agent 取 `path.basename(projectRoot)` | |
| `projectRoot` | 未读（展示用） | — | |
| `state.ok` | TopBar:13 | `session.get()` 成功 ⇒ true | 原为 CLI 探活 |
| `state.version` / `state.phase` | store（间接） | `session.get().active_version` / `.phase` | |
| `phase` | store:427 | `session.get().phase` | |
| `devVersion` | store:426 | `session.get().active_version ?? version.list() 首个 merged=false 的 version` | 语义同现 spec-service loadBoot:84-90 |
| `versions.versions[].version/status/created_at/merged_at/based_on` | VersionSelect:17-24、store:429 | `version.list().versions[]`（VersionSummary，types.ts:347-355） | `status` = `merged ? "merged" : phase`（web 只区分 merged 与否） |
| `auditFile` | StatusBar:5 | agent 审计日志路径 | |
| `agentProvider.id/ok` | ChatPanel:105 | LLM 适配器状态 | |
| `aitBin` | 前端未读 | 改为 `{bin:"ait-core", how:"node-api"}`（保持字段形状） | |
| （新增）`core:{ok,reason,version}` | — | gateway.probe() | health/ready 同样携带 |
| `code/cause/error` 失败路径 | loadError | gateway 失败码（CORE_UNAVAILABLE…） | |

`state`（boot.state）保持 `{ok, version?, phase?, code?, error?}` 形状：由 `session.get()` 的
ApiResult 包装而成；`NOT_A_PROJECT`（无 project-docs）是合法失败。

## 2. `/info` 各类型 → core 调用

| type | 参数校验（沿用） | core 调用 | 响应组装 |
|---|---|---|---|
| state | version? | `state.get({version?})` | `data` 透传（StatePanel，types.ts:311-333） |
| versions | — | `version.list()` | `data` 透传 |
| version | version 必填 | `version.status({version})` | `data` 透传 |
| graph | version?（默认 baseline） | 见 §4 | `{version, files, edges}` |
| relations | chunk 必填 | `graph.query({target, direction:"both"})` | `data` 透传（DepsResult） |
| deps | chunk、direction? | `graph.query({target, direction})` | `data` 透传 |
| impact | chunk 必填 | `graph.impact({target})` | `{target, found, impacted, count}`（补 `target`） |
| search | query 必填、scope? | `search.query({query, scope})` | `data` 透传；scope 接受 `prd\|fsd\|tdd\|baseline\|all`（缺省 all，非 all 时原样传 core；旧值 `prd` 由 agent 映射为 `baseline`，spec-service SCOPE_RE） |
| summary | scope? | `search.baselineSummary({scope?})` | `data` 透传；scope `prd|fsd|tdd|all`，`all` 省略字段 |
| validate | version? | `graph.validateNewModel({version?})` | `data` 透传（ValidationReport） |

## 3. 影响分析 / 讨论背景

**impact（ImpactResult，spec.ts:138）**：web 只读 `target/impacted/count/found`。
core `graph.impact` 返回 `{found, impacted, count}`（queries.ts:39-43）→ agent 补 `target`。

**讨论背景（BackgroundEvent，store:321-338）**：web 读 `summary.anchors[].id`、`summary.related.length`、
`t.layer/target/version/action/parent`；codegen 读 `t.targetFile/sha256/bytes/truncatedAt`。
core `prd/fsd/tdd.create`（无 content）返回 `{mode:"discussion-context", version, layer, id, parent,
background, context_token}`，其中 `background` 是 `## 目标: <id>` / `## 关联: <id>` 段落字符串
（model-manager.ts:1028-1125）→ agent 解析这两类标题生成 `anchors`/`related`；其余字段直传。
`fsd.decompose` 输入 `{parentSplit, childRootId, ...}`，不附带 `--action`。

**ait-specgraph/2 的图 DTO**（`exportWebGraph`，新项目的默认）：文件 id 不带 `.md`；chunk 的 `diff` / `state` 按版本状态
（working / committed）算，而不是按节点属于哪一侧——/2 的版本图带着全部生效的块。另有顶层 `graph_schema`、
`version_confirmed`（终检确认有效）、`pending`（`version.inspect` 的待办）与 chunk 级 `target`（TEST 块自己的
测试文件）、`generated`（制品属主已有写入回执）。ait-web 的工作流靠 `generated` 与 `version_confirmed` 区分
「代码生成中 / 版本锁定 / 版本合并」——/2 下这三个阶段相位都停在 `tdd-confirm`。`/info graph` 原样透传这些字段。

spec-evolution/1 项目（PROTOCOL.md §4）的 analyze 另带 `evolution`（scope / required_decisions /
sources / upstream_changes / pending / bindings 等结构化上下文），`background` 只是各来源正文的无标注
拼接 → agent 改用 `evolution.sources` 逐来源带标注注入模型，`anchors`/`related` 为空（web 只读个数，不受影响）。

## 4. 图谱 `/info graph`（硬缺口，已定方案）

web 契约（spec.ts:10-34,77；FileDetail:152 读 body；GraphView/elk/SideTree/ChainWizard 消费）：

```
files[]: {id, layer, path, target?, diff?: "changed"|"affected",
          chunks[]: {id, kind, title, state: "confirmed"|"working", body, diff?}}
edges[]: {type, from, to}          // 端点 = chunk_id
```

- `kind`：无 `:` ⇒ root（tdd 层为 "tdd"）；`:TEST` 结尾 ⇒ test；其余 prd⇒req / fsd|tdd⇒feature（cli.py:1214-1219）
- `state`：版本侧节点 "working"，基线侧 "confirmed"；版本侧 chunk 附 `diff:"changed"`
- `target`：TDD 根 chunk 的 `target_file`（combinedView 已在 ViewNode.target_file 给出）
- `diff`（file 级）：有版本侧 chunk ⇒ "changed"；否则被 impact 波及 ⇒ "affected"（以 graph.impact 闭包近似 `view.impacted`）

core 公开 API 无组合视图无正文（`graph.export` = 原始存储图，端点是 uri，operations.ts:372-377；
`combinedView` 未导出，graph-model.ts:620-719，src/index.ts 仅导出 createCoreApi/dispatch）。

**决定**：gateway-node 通过**文件 URL** 加载 core 内部模块（绕过包 `exports` 限制，core 零改动）：
- `dist/src/specgraph/graph-model.js` → `combinedView(root, version)`（权威语义：rename overrides、
  端点坍缩、悬空过滤、baselineEdgeOverrides、去重）
- `dist/src/doc-model/chunk-parser.js` → `parseText`（正文 body；版本工作区 `versions/<v>/` 优先、
  基线 `docs/` 兜底，参照 makeDocReader:747-760 的候选顺序）

DTO 组装按 Python `_export_web_json` 的产出契约实现于 agent 侧（按 file 分组、root 在前、
正文、diff/affected 标记）。该依赖封装在 gateway 内，编排层与 web 不感知。
包根解析：`import.meta.resolve("ait-core")` → 上溯至包根；或 `AIT_CORE_PATH`。解析失败 ⇒
`core:{ok:false}`，不影响其它 /info 类型。

## 5. 会话相关（不变，仅列出核对结论）

`/sessions*` 全链路不经过 core：openSession/listSessions/getSession/messages 由 session-service +
LlmAdapter（pi SessionManager JSONL）承担，形状与 web 现有类型（SessionMeta/SessionSummary/
SessionInfo/HistoryMessage/CommandInfo）一致，无需映射。`/commands` 来自 agent 命令白名单。

## 6. 参数修正备忘（对应 commands/编排层）

- create/decompose：`DocumentInput/DecomposeInput`（types.ts:150-166），无 `--version` 字段；confirm/revert 无参
- `version.create/confirm/merge`：`{version}`；无 `--based-on`/`--conflict-policy`
- codegen：`delivery.prepare({tddRootId, output:"memory"})`（写语义）→ 保存 `generation_token` → 生成完成后 `generation.registerReceipt({generationToken})`
- 写守卫：`guard.evaluate({toolName, input})` 同步调用（ApiResult<GuardDecision>）
