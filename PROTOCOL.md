# AAP v1 — AIT Agent Protocol

`ait-web` 与 `ait-agent` 之间的唯一契约。`ait-web` 的 server 只按
`ait-web/server/api-contract.mjs` 的路由表把 `/api/*` 转发到这里，不保存任何数据；
任何语言 / SDK 实现的 agent 只要满足本协议即可替换，`ait-web` 无需改动。

协议常量的唯一来源：`src/protocol/aap.mjs`（`PROTOCOL_VERSION = "aap/1"`）。

## 1. 传输与鉴权

| 项 | 规则 |
|---|---|
| 监听 | 仅 `127.0.0.1`；`--port 0` 由系统分配端口 |
| 密钥 | 每个请求带 `x-aap-secret: <secret>`，常量时间比较；密钥由启动器生成，经环境变量 `AIT_AGENT_SECRET` 传入（≥16 字符，**不经 argv**） |
| Host | 必须是 `127.0.0.1:<port>` 或 `localhost:<port>`（防 DNS rebinding） |
| 浏览器 | 带 `Origin` 或 `Sec-Fetch-Site` 的请求一律 `403 FORBIDDEN_ORIGIN`——浏览器不得直连 agent |
| 写请求 | `Content-Type: application/json`，请求体 ≤ 2MB |

## 2. 启动握手

1. 启动器：`AIT_AGENT_SECRET=… node bin/ait-agent.mjs <project> --port 0 [--adapter fake] [--core node|fake] [--model <provider/id>]`。真实运行时经壳包启动，例如 ait-pi：`AIT_AGENT_SECRET=… node ../ait-pi/bin/ait-pi.mjs <project> --adapter pi`（壳包用 `AIT_AGENT_ADAPTER_MODULES` 注册自己的适配器模块后委托给本入口）。
2. agent 监听成功后在 **stdout** 输出且只输出一行 JSON（其余日志一律 stderr）：
   ```json
   {"ready":true,"port":57071,"protocol":"aap/1","adapter":{"id":"pi","ok":true,"reason":null},"core":{"id":"node","ok":true,"version":"0.3.1"},"pid":123}
   ```
   `core.ok:false` 时 spec 查询降级（`CORE_UNAVAILABLE`），聊天命令仍可运转。
3. ait-web 启动时调用 `GET /aap/v1/health`，`protocol` 不等于 `aap/1` 时以 `AGENT_PROTOCOL_MISMATCH` 退出。
4. 设置 `AIT_PARENT_PID` 时，父进程消失后 5s 内自行退出。

## 3. 响应信封

- JSON 端点：成功 `{ok: true, ...}`；失败 `{ok: false, code, error, ...}`。HTTP 状态见 §6，`ok:false` 也可能是 200（CLI 自身错误码原样透传，如 `PRD_REQUIREMENT_CONTRACT_VIOLATION`）。
- CLI 结果字段沿用 ait-core 的 CoreResult：`data`、`code`、`error`，另加 `cmd`（展示用命令行）、`durationMs`、`stillRunning`。

## 4. 端点（前缀 `/aap/v1`；v2.0：投递 + 订阅 + getInfo）

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/health` | `{ok, protocol, adapter:{id,ok,reason}, core:{id,ok,reason,version}, project, projectRoot, aitBin:{bin:"ait-core",how}, pid}`（`core.ok:false` 表示 ait-core 构建产物不可解析或加载失败） |
| GET | `/boot` | **deprecated**（保留供启动握手）：`{versions:{versions}, state, phase, devVersion, agentProvider, auditFile, writeBusy}` |
| POST | `/info` `{type, params}` | **getInfo 全量查询**。`type` 白名单 10 类：`state/versions/version/graph/relations/deps/impact/search/summary/validate`。params：`version` 类 `VERSION`；`chunk`（relations/deps/impact）；`query`+`scope:prd\|fsd\|tdd\|baseline\|all`（search，缺省 all；旧值 `prd` 由 agent 映射为 `baseline`）；`scope:prd\|fsd\|tdd\|baseline\|all`（summary，默认 all，非 all 时原样传 core）；`direction:in\|out\|both`（deps，默认 both）；`graph.version` 可为 `baseline`（默认）。白名单外/参数非法 → `400 BAD_ARGS`（零 spawn） |
| GET | `/commands` | 命令目录 `{commands:[{name, kind, usage, description, needsConfirm}]}` |
| POST | `/sessions` `{task?}` | **openSession**：每个对话框一个新会话。`task` = `{type:"discussion", layer, rootChunkId, version, action, parent?}` 或 `{type:"codegen", tddRootChunkId, version}`，等价于打开后立即执行对应命令。spec-evolution/1 项目的 PRD 讨论在原始诉求尚未记录时回 `awaitingRequest:true` 且不取背景（见 §4 末） |
| GET | `/sessions?limit=` | 历史会话列表（活动会话 + LLM 会话存储） `{sessions:[{id,title,meta,live,createdAt,updatedAt,messageCount}]}` |
| GET | `/sessions/:id` | 活动会话状态（已释放 → 404） |
| GET | `/sessions/:id/messages` | `?afterSeq=N`：活会话内存事件增量 `{events:[SessionEvent], nextSeq}`（断线补齐游标）；无 `afterSeq`：LLM 会话存储的记录 `{messages:[{role, text, ts, injected?}]}` |
| POST | `/sessions/:id/messages` `{text}` | **投递**（非流式）：校验通过即回执 `202 {"ok":true,"accepted":true,"seq":<user_input 的 seq>}`；忙碌回执 `409 TURN_IN_PROGRESS` 并广播 `busy` 事件。执行产出经 `events` 订阅广播，不挂在本响应上。消息文本上限 1.5MB。v2.1 起取消 `refs`（不再有「引用 chunk 到对话」能力） |
| GET | `/sessions/:id/events[?afterSeq=N]` | **subscribe**（SSE 长连接）：首个事件恒为 `ready{lastSeq}`；带 `afterSeq` 时原子地先回放该游标之后的内存事件（text_delta 已按轮合并，见 §5）再接实时流——订阅与投递之间无竞态、不丢不重。心跳 `: ping` 15s；**断开仅移除该订阅端，不中止进行中的一轮**（中止由 `/ait abort` 控制命令驱动）。会话释放时每个订阅端收到 `closed` 事件后流结束。多端可订阅同一会话（B 模式：pi 与 web 共享同一会话） |
| POST | `/sessions/:id/close` | 释放运行时（**不删除历史**；不读请求体） |
| POST | `/debug/log` `{entries:[{kind, data}]}` | **调试日志入口**（debug log 开启时生效，见 `src/core/debug-log.mjs`）：ait-web 转发的页面诊断事件，每批最多 50 条，记为 `src:"browser"`。回 `{ok:true, accepted}`；该请求本身不写审计、不再记入 debug log |
| POST | `/debug/log/web` `{pid, entry:{kind, data}}` | 同上，ait-web server 自己的诊断事件（`src:"web"`）。仅 agent 密钥可达，ait-web 路由表不放行该路径，页面无法伪造 |

**v2.0 收编说明**（旁路端点 → 会话命令，以下路由一律 `404 NOT_FOUND`：`/commands/exec`、`/chunks/write`、`/acceptance/run`、`/spec/graph`、`/spec/impact`、`/sessions/:id/commit`、`/sessions/:id/resume`、`/sessions/:id/abort`）：

- `/ait commit`（needsConfirm）：采纳讨论草稿落盘（写前 re-prepare 比对 context_token）；codegen 会话下为幂等重写（把当前 code 草稿再写一次 target_file），无草稿时 `NO_DRAFT`。
- `/ait write <prd|fsd|tdd> <root-id> --version <v> --action add|modify [--parent <chunk>] --content "<markdown>"`（needsConfirm）：手填 chunk 两阶段写入。
- `/ait version revert <vX.Y>`（needsConfirm，v3）：整版物理删除（未合入版本的逃生口；CLI 同名命令的 agent 命令面注册，供编排层 discard 重放与命令行使用）。
- `/ait resume`：恢复当前会话对应的历史任务（重取讨论背景/codegen bundle，旧 token 作废）。
- `/ait abort`（控制命令）：中止当前轮——插队、不进历史、不占串行闸门。
- `/ait acceptance run`：运行制品验收命令（与写操作串行）。
- `/ait acceptance set`：登记验收计划。spec-evolution/1 下验收必须是覆盖当前 TEST 图全部 `required_runs` 的计划（agent 读 `acceptance.show` 的清单逐 run 绑定命令）。**不接受自定义命令**——验收命令会被 core 真实执行，属于项目配置（CLI / 配置文件）；项目未配置时使用固定的 mock 默认命令。

**spec-evolution/1 项目**（`project.init {check:true}` 的 `project_model`，进程内探测一次；旧协议项目行为不变）：ait-core 对这类项目拒绝不带 `evolution` 的 `<layer>.create`（`EVOLUTION_REQUIRED`），因此讨论与 `/ait write` 改走 evolution 协议——取背景为 `kind:"analyze"`，落盘为 `kind:"apply"`（`decisions` + `graph`，不带顶层 `content`/`action`）。模型仍在 `ait-chunk` 围栏里给本次新增/修改的 chunk 正文，可紧随一个 `ait-decisions` 围栏（JSON）说明放置位置、图节点与图差异；缺省由 agent 按「草稿里的前一个块 → 文件现有末块 → 文件头」放置并登记节点（装配规则见 `core/evolution.mjs`）。PRD 的 `userRequest` 是本版本的原始诉求（首次 apply 后冻结，之后 analyze 必须逐字相同）：尚未记录时 `openSession` 回 `awaitingRequest:true`、不取背景，用户的第一条消息即原始诉求；已记录时从 `version.inspect` 取回。FSD/TDD 不传 `userRequest`（继承 PRD）。

同一类项目上另有三处与旧协议不同：

- **FSD 接口评审**：`fsd.confirm` 必须带与当前设计指纹匹配的评审记录（`interface-review/1`，否则 `INTERFACE_REVIEW_REQUIRED`）。agent 在人工门禁通过后先 `fsd.confirm({reviewContext:true})` 取上下文，再附一份**确定性 mock 评审**（`reviewer.kind:"model"`、身份 `ait-mock-reviewer`，全部判据 supported、按 required_scenario_kinds 给样例）提交；取不到上下文则原样提交让 core 给权威错误。接入真实评审（人工或 LLM）时替换 `core/review.mjs` 的调用方即可。
- **codegen 属主**：`/ait codegen prepare` 接受普通 TDD 根，也接受直接拥有测试文件的模块 / 单测 TEST 块（`[FSD]-x:TEST`、`[TDD]-x:TEST`，按 `ownerChunkId` 交付）。新图下每个制品都要一次写入回执，三类属主缺一不可。
- **不带正文变化的草稿**：模型可以只给 `ait-decisions`、不给 `ait-chunk`。graph 带差异是「仅图变化」提交；`decisions` 为空且 graph 各数组为空是「完整空差异」提交，用于完成一次确认（例如新版本里重新确认存量设计）。
- **命令结果带 `issues`**：ait-core 的逐条拒绝原因原样放进 `command_result.issues`。新图下有些待办只在拒绝原因里点名（存量 TDD 需要在新版本重新确认），上层据此闭环。
- 新旧协议在流程与门禁上的完整差异见本仓 `docs/spec-evolution-vs-legacy.md`。
- **相位**：新图没有 `version.advancePhase`，codegen 与版本锁定期间相位停在 `tdd-confirm`，`version confirm` 也不改相位。图 DTO（`/info graph`）为此带 `graph_schema`、`version_confirmed`（终检确认有效）与 chunk 级 `generated`（制品已有写入回执），上层编排据此区分「代码生成中 / 版本锁定 / 版本合并」。

会话 id 匹配 `^[\w-]{1,128}$`，由 adapter 生成；客户端传入的 id 只在服务端解析，不作为路径使用。

## 5. 事件（`data: <json>\n\n`；`: ping` 心跳 15s）

v2.0 起事件经 `GET /sessions/:id/events` 订阅下发，每个事件携带会话内单调递增 `seq`（断线补齐游标）。字段只增不减（向后兼容）：

| type | 字段 | 说明 |
|---|---|---|
| `ready` | `lastSeq` | **订阅首个事件**：本端已对齐到的 seq；`afterSeq` 回放与实时注册在此之前原子完成 |
| `user_input` | `text` | 一条消息被受理（广播给全部订阅端）；v2.1 移除 `refs[]` |
| `busy` | `code, message` | 串行闸门拒绝（TURN_IN_PROGRESS，所有端可见） |
| `text_delta` | `text, turnId?, offset?` | LLM 增量文本。`turnId` 标识所属轮，`offset` 为该片段在轮内全文中的起始偏移；`afterSeq` 回放中同一轮相邻增量已合并为带全量文本的单条（起始 `offset` 不变），客户端按 `(turnId, offset)` 去重拼接即可不丢不重 |
| `tool_use` | `name, input?` | LLM 调用只读工具 |
| `tool_denied` | `name, reason?` | 工具被只读守卫拒绝 |
| `draft` | `kind:"chunk"\|"code", markdown` | 从 ` ````ait-chunk ` / ` ````code ` 围栏抽取的草稿。chunk 草稿在直写失败（写锁冲突/校验拒绝/背景漂移）时保留待 `/ait commit` 或下一轮重写；code 草稿只在自动落盘失败时出现（降级为手动复制） |
| `draft_missing` | `kind?:"chunk"\|"code", text` | 讨论 / codegen 轮正常结束但没有可解析的 ` ````ait-chunk ` / ` ````code ` 围栏（反引号数量不对、围栏未闭合、本轮只是澄清提问或没有输出）；`text` 为给用户看的原因，控制台据此提供一键重新生成 |
| `draft_written` | `kind:"chunk", layer, version, target, data?, phase?` | v3：讨论草稿已直写版本工作区（同一写锁与 token 比对链路）；`data` 为 core create 回执（file/chunks/path），`phase` 为落盘后的版本 phase。用户「确认」＝后续 `<layer> confirm` 锁定，「不确认」＝编排层 discard |
| `code_written` | `kind:"code", targetFile, file, sha256, bytes, receipt?` | codegen 成功落盘：围栏内容已直接写入交付声明的 `target_file`（项目根，project-docs 同级）并登记生成回执 |
| `done` | `text, isError?, aborted?` | 本轮结束（未被中止时必有；`aborted:true` 表示被 `/ait abort` 停止） |
| `error` | `code, message` | 错误（流仍以 `done` 收尾） |
| `command_started` | `command, display` | 开始执行 `/ait` 命令 |
| `command_result` | `command, ok, data?, code?, error?, issues?, cmd?, durationMs?, phase?` | 命令结果。`phase` 为命令执行后的版本 phase（10 态，见 §6）；前端工作流进度只由此字段驱动，不硬编码状态。`issues?`：ait-core 拒绝时的逐条原因 `[{code, message, chunk_id?}]`（spec-evolution/1 的层门禁靠它点名待处理对象，如 TDD 锁定时需重新确认的存量文件） |
| `background` | `task:{type, layer, version, target, action?, parent?, targetFile?, sha256?, bytes?, truncatedAt?}, summary, cmd` | 任务激活：讨论背景 / codegen bundle 已就绪并将注入下一次 LLM 调用 |
| `confirm_required` | `command, args, display, reason, impact[], confirmToken` | needsConfirm 命令首过：确认后以 `/ait <cmd> --confirm-token <token>` 重发（同一命令原文） |
| `confirm_resolved` | `command, token` | 令牌已被某一端消费（其余端使确认卡失效） |
| `needs_input` | `field, options[], message, usage?` | 需要补充参数（如 chunk id 有歧义） |
| `progress` | `op?, message?` | core 写操作进度（网关 onProgress 透传） |
| `closed` | `sessionId?, reason?` | 会话被释放（TTL / LRU / close）：每个订阅端收到后流结束 |

`confirmToken` 一次性、先到先得，且与**签发时的命令名和规范化参数（含 `--content` 正文）绑定**、10 分钟 TTL：换个命令、改个参数或过期重放一律 `BAD_ARGS`。首个匹配消费生效并广播 `confirm_resolved`。

### 版本 phase 与工作流门禁（v2.1）

10 步 ↔ 10 phase，顺序单点定义于 ait-core `doc-model/phase.ts` 的 `PHASE_ORDER`：

`empty → prd-creating → prd-confirm → fsd-creating → fsd-confirm → tdd-creating → tdd-confirm → codegen → version-confirm → merged`

- `/ait init [--name <project_name>]`：初始化空白项目骨架，只建 `project-docs/` 目录，**不创建版本**；未 init 时前端不显示工作流。
- `/ait version create <v>`：STEP 1 由用户在表格中指定版本号，后续所有命令的 `--version` 都使用该值。版本号须为 `v主.次`（无前导零，与 ait-core 同规则），agent 入口即校验。
- `codegen prepare` 成功后编排层推进 `tdd-confirm → codegen`；`version confirm` 执行**前**推进 `codegen → version-confirm`（confirm/merge 会把 `meta.phase` 纳入 `confirmed_plan` 指纹，事后修改会误判 `CONFIRMATION_STALE`）。跳步由 ait-core 的 `assertPhaseTransition` 拒绝，回执 `PHASE_TRANSITION_INVALID`。
- 删除 chunk 仅预留调用位：ait-core 尚无 delete 命令，`/ait write --action` 仍只接受 `add|modify`；core 补齐后再接入，不伪造后端能力。

### `/ait` 命令语法（agent 侧解析，纯分词，不经 shell）

```
/ait <prd|fsd|tdd> create [<root-id>] [--parent <chunk>] [--action add|modify] [--version <v>] "<意图>"
/ait fsd decompose <[FSD]-parent:split> <[FSD]-child> "<意图>"
/ait codegen [prepare] <[TDD]-id> [--version <v>] ["<说明>"]
/ait abort                                  # 控制命令：插队、不进历史
/ait commit                                 # 采纳草稿（needsConfirm）
/ait write <layer> <root-id> --version <v> --action a [--parent p] --content "<md>"   # 手填（needsConfirm，content ≤ 1MB）
/ait resume                                 # 恢复历史任务
/ait acceptance run                         # 制品验收
/ait <白名单命令> [--confirm-token <token>]  # state / search / deps / version create|confirm|merge / <layer> confirm|revert
/ait help
```

版本命令不再接受 `--based-on` / `--conflict-policy`（ait-core 无对应能力）；三层文档的 create/confirm/revert 由 core 在当前活动版本上执行，`--version` 仅用于 agent 侧可写版本校验。

省略 `--version` 时使用当前开发版本；`prd create` 省略 id 且只有一个 PRD 根时使用它（modify），否则返回 `needs_input`。

## 6. 错误码

| 码 | HTTP | 含义 |
|---|---|---|
| `BAD_ARGS` / `BAD_JSON` | 400 | 参数 / 请求体非法（含 /info 白名单外类型、确认令牌无效） |
| `FORBIDDEN` / `FORBIDDEN_HOST` / `FORBIDDEN_ORIGIN` | 403 | 鉴权失败 |
| `NOT_FOUND` / `SESSION_NOT_FOUND` | 404 | 端点 / 会话不存在（含 v2.0 已收编的旁路端点） |
| `CONFIRM_REQUIRED` | 409 | （内部保留）危险操作需二次确认 |
| `WRITE_BUSY` | 409 | 有写操作进行中 |
| `VERSION_NOT_WRITABLE` | 409 | 目标不是当前开发版本 |
| `TURN_IN_PROGRESS` | 409 | 该会话已有一轮在进行（回执 409 + `busy` 广播） |
| `BODY_TOO_LARGE` / `UNSUPPORTED_MEDIA_TYPE` / `INTERNAL` | 413 / 415 / 500 | 请求体超限 / 写请求不是 JSON / 服务端未捕获异常 |
| `ADAPTER_UNAVAILABLE` | 503 / 事件 | LLM adapter 不可用（`/ait` 命令仍可执行） |
| `UNKNOWN_COMMAND` | 事件 | `/ait` 命令不在白名单 |
| `CORE_UNAVAILABLE` | 503 / 200 | ait-core 构建产物不可用或加载失败（提示 `npm --prefix ../ait-core run build` 或 `AIT_CORE_PATH`） |
| `CORE_TIMEOUT` | 504 / 200 | core 读操作超时（放弃等待，底层调用自然结束） |
| `CORE_STILL_RUNNING` | 202 / 200 | core 写操作超时但**不强杀**：写锁持有到底层调用真正结束（期间其它写操作 `WRITE_BUSY`） |
| `NO_BUNDLE` | 200 | codegen delivery.prepare 缺少 memory 正文 |
| `CONTEXT_TOKEN_STALE` / `CONTEXT_TOKEN_INVALID` / `NO_DRAFT` / `MANUAL_TAKEOVER` | 200 | 讨论两阶段写入 / commit 结果 |
| `PRD_REQUEST_REQUIRED` / `NO_CHUNK` / `FOREIGN_CHUNK_ID` / `DECISIONS_INVALID` / `EVOLUTION_CONTEXT_MISSING` | 200 / 事件 | spec-evolution/1：PRD 原始诉求未记录即手写入 / 草稿装配不出合法的 `decisions`+`graph`（草稿保留待重试） |
| `TARGET_FILE_INVALID` / `TARGET_FILE_REQUIRED` / `CODE_TOO_LARGE` / `CODE_WRITE_FAILED` / `WRITE_BUSY` | 200 | codegen 落盘被拒（越界路径、超长、写失败）；此时回执带 `draft` 事件供手动兜底 |

ait-web 自身另有：`AGENT_UNAVAILABLE`（502）、`AGENT_TIMEOUT`（504）、`AGENT_PROTOCOL_MISMATCH`（启动失败）。

## 7. 超时

| 类别 | agent（CoreGateway） | ait-web 上游 |
|---|---|---|
| core 读操作（含 /info） | 120s → `CORE_TIMEOUT`（放弃等待） | 150s |
| core 写操作 | 900s，**超时不强杀**（`CORE_STILL_RUNNING`，写锁持有到调用真正结束） | 960s |
| codegen（delivery.prepare / registerReceipt） | 600s | 960s |
| acceptance | 600s | 960s |
| messages（回执） | 即时（202/409） | 960s（web 按写 tier 计时；回执后执行与浏览器连接无关） |
| events 订阅 | 无总时限，15s 心跳 | 无时限；浏览器断开仅断该订阅（不中止上游轮次） |

请求体上限 2MB；单条消息 ≤ 1.5MB；`--content` 正文 ≤ 1MB。

## 8. 接入新的 LLM 运行时

**方式 A（推荐：壳包 + 适配器模块）**：真实运行时**不进本包**。新建一个壳包（如 [ait-pi](https://github.com/AIT-Squad/ait-pi)、未来的 ait-ds），在其中实现 `adapter.mjs` 里的 `LlmAdapter` 契约，模块导出 `ADAPTER_ID` 与 `createAdapter(opts) → LlmAdapter`，入口启动时把模块路径写进环境变量 `AIT_AGENT_ADAPTER_MODULES`（路径分隔符分隔）再委托给 `bin/ait-agent.mjs`。本包内置注册表只有确定性的 `fake`：

```js
const ADAPTERS = { fake: () => import("./fake.mjs").then((m) => m.createFakeAdapter) };
// ait-pi/bin/ait-pi.mjs：AIT_AGENT_ADAPTER_MODULES=<…>/src/adapters/pi.mjs → `--adapter pi` 可用
```

重复注册同一个 id 会在加载时抛错。

契约要点：会话**只读**且限于项目目录（不提供写 / 执行 / 联网工具，并在工具调用时校验路径 realpath）；`prompt()` 的消费者提前停止时必须中止该轮；`close()` 只释放运行时、不删历史；`listSessions/getMessages` 来自该运行时自己的会话存储；未知 id 抛 `{code:"SESSION_NOT_FOUND"}`；`done` 事件带 `aborted` 标记。`test/layering.test.mjs` 保证只有 `src/adapters/*` 可以引用 LLM 宿主包；`test/adapter-contract.test.mjs` 对 fake 跑 `test/helpers/adapter-suite.mjs`，壳包复用同一套断言跑自己的适配器（ait-pi 在 mock SDK 上执行），新适配器直接复用。

**方式 B**：用任意语言实现一个满足本文档的进程，替换 `bin/ait-agent.mjs` 即可（启动握手 §2 + 端点 §4 + 事件 §5）。

## 9. 接入新的 core 网关

ait-agent 与 ait-core 之间同样有一个注册表缝（`src/core/gateway.mjs`）：编排层和 spec-service 只依赖 `CoreGateway` 契约（`probe / call / guard / inflight / writeIdle / dispose`），只有 `gateway-*.mjs` 实现允许触碰 ait-core 包本身。

```js
const GATEWAYS = {
  node: () => import("./gateway-node.mjs").then((m) => m.createNodeGateway),
  fake: () => import("./gateway-fake.mjs").then((m) => m.createFakeGateway),
};
```

- `--core node`：经 `createCoreApi`（Worker 线程隔离）调用；读超时返回 `CORE_TIMEOUT`，写超时返回 `CORE_STILL_RUNNING` 且写锁持有到底层调用真正结束。
- `--core fake`：按 core 真实返回约定写的内存实现，供测试与 web e2e 使用；`test/gateway-contract.test.mjs` 用同一套断言同时跑两个实现，防止 fake 漂移。
- 新增网关（如远程 core 服务）：新增一个 `gateway-*.mjs` + 注册一行，跑通 `gateway-contract` 即可；`test/layering.test.mjs` 静态保证除网关实现外无人 import ait-core。
