# 新协议与旧协议的差异（spec-evolution/1 对 legacy-v019）

本文记录 ait-core 新协议（项目模型 `spec-evolution/1`，图格式 `ait-specgraph/2`）与旧协议（`legacy-v019`，图格式 `ait-specgraph/1`）在**流程与门禁**上的差别，以及 ait-agent、ait-web 为此做了哪些适配。

- 依据：ait-core v0.64（`package.json` 0.4.3）的 `docs/node-api.md`、源码与在真实 core 上的实测。标注「实测」的规则都在真实 core 上撞到过，并附错误码。
- 适用范围：ait-core **新建的项目一律是新协议**。旧项目保持 `legacy-v019`，只有走显式迁移版本才会转换。所以下文「新协议」等同于「现在新开一个项目的行为」。
- 权威来源始终是 ait-core。本文是解释与索引，规则冲突时以 ait-core 文档和实际返回为准。

## 一句话结论

旧协议把文档写入做成了「两阶段 create」，关系和目标文件写在正文里，由 core 落盘时剥离；新协议把写入改成「先 analyze 再 apply」，模型必须把**改了哪些块、放在哪、图怎么变**一次性说完整，core 只做校验与原子提交。随之多出四道门禁：FSD 接口评审、三类制品回执、按 run 的验收计划、迭代版本的存量重新确认。

## 差异总表

| 方面 | 旧协议 | 新协议 | 受影响的组件 |
| --- | --- | --- | --- |
| 版本名 | 宽松 | 必须是 `v主.次`，无前导零（实测：`v1` 报 `USAGE_ERROR`） | agent 校验、web 弹窗、全部测试夹具 |
| `init` 后的基线 | 自带样板 PRD | 只有空规格状态，没有 PRD/FSD 样板、没有版本 | e2e 夹具 |
| 文档写入 | `<layer>.create {id, action, content, contextToken}` 两阶段 | 必须带 `evolution`：先 `kind:"analyze"` 取上下文，再 `kind:"apply"` 提交 `decisions` 与 `graph`；旧调用报 `EVOLUTION_REQUIRED` | agent 讨论链路、`/ait write` |
| PRD 的原始诉求 | 无此概念 | `userRequest` 必填，分析与提交用同一原文；首次 apply 后在本版本内冻结，换文案报 `STALE_INPUT` | agent 会话、web 提示 |
| 模型产出格式 | 一个 `ait-chunk` 围栏，根块带自身正文，其余放变化的块 | 只放本次增改的块；关系与目标文件不写进正文；可跟一个 `ait-decisions` 围栏说明放置位置与图差异 | agent 装配器、prompt、mock |
| 未改的块 | 可以原样提交 | 视为未改必须省略；同文 modify 被整批拒绝（`SPEC_INVALID`） | agent 装配器 |
| 图结构 | 需求条目各自 derives 到 FSD split | 一个 PRD 根只对应一个顶层 FSD（derives 在两个根之间）；模块往下靠 decomposes，功能块细化靠 details | web 覆盖分析、FSD 设计目标 |
| 模块内的一致性 | 可混用 | 一个模块内的功能块必须全部拆成子 FSD 或全部细化成 TDD，否则 FSD 锁不住 | web 自动链与 Decompose |
| 子 FSD 命名 | 任意合法 id | 必须是「父文件根-父块后缀」（实测 `NAMING_INVALID`） | web Decompose |
| 目标文件 | 写在 TDD 根块正文的 yaml 里 | 归图所有：`graph.artifacts.set`；core 落盘时把它投影成 yaml 块写进属主正文 | agent 装配器、prompt |
| 制品种类 | TDD 根一个 | TDD 根、单测文件、模块验收文件三类，每个制品都要一次写入回执 | agent codegen、web 代码生成 |
| FSD 锁定 | 直接 confirm | 必须带接口评审记录（`INTERFACE_REVIEW_REQUIRED`） | agent `fsd.confirm` |
| 验收 | 保存一条命令 | 必须是覆盖全部 `required_runs` 的计划；制品变了计划就过期；测试文件须已存在 | agent `/ait acceptance set`、web 版本锁定 |
| 相位推进 | agent 用 `version.advancePhase` 推到 codegen、version-confirm | core 没有这个操作；生成与版本锁定期间相位停在 `tdd-confirm`，`version confirm` 成功后也不变 | agent、web 步骤映射 |
| `version confirm` 的语义 | 可当纯校验用的 checkpoint | 真实终检：会跑验收、冻结确认计划。前置是 TDD 已锁定、制品证据有效 | web（锁层后不再调用） |
| baseline 更新 | 锁层后可读 | 锁层只提交到版本工作区，merge 才更新 baseline | 测试断言 |
| 迭代版本 | 只处理变化的部分 | 存量 TDD 要在新版本重新确认一次；制品回执按版本算，全部要重新生成；接口评审记录也按版本 | web TDD 锁定闭环、代码生成 |

## 逐项说明

### 1. 文档写入：从两阶段到 analyze / apply

旧协议取背景不带 `content`，写入时带 `content` 和 `contextToken`。新协议两者都通过 `evolution` 字段表达：

- `analyze`（只读）：返回 `evolution` 上下文，包括可修改的既有块、带标注的来源全文、上层已确认的变更、必须更新的上层 TEST、绑定与关系，以及 `context_token`。
- `apply`（写入）：带同一令牌，提交 `decisions`（每个块 `add` 或 `modify` 及完整正文、放置位置）和 `graph`（全部数组都要给，无差异给空数组）。顶层 `content`、`action`、`skipContext` 不能与 `evolution` 混用。

agent 仍然让模型写熟悉的 `ait-chunk` 围栏，由 `core/evolution.mjs` 确定性地装配成 `apply`：按 `required_decisions` 判断 add 还是 modify，缺省放置位置依次取草稿里的前一个块、文件现有末块、文件头，并自动登记图节点和结构边。

### 2. PRD 的原始诉求

新协议要求 PRD 讨论以「本轮用户原话」为锚。ait-agent 的处理：

- 聊天命令 `/ait prd create … "<意图>"`：意图就是 `userRequest`。
- 从界面发起 PRD 讨论：打开会话时不取背景，回 `awaitingRequest:true`，用户的第一条消息作为 `userRequest`。
- 恢复历史会话：已记录的诉求从 `version.inspect` 取回。
- FSD、TDD 不传 `userRequest`，继承 PRD 的。

### 3. 图结构规则

这几条都是实测撞到的，写进了 prompt 与编排逻辑：

| 规则 | 违反时的错误 |
| --- | --- |
| 块标记是 `<!-- @id:X -->`，冒号后不能有空格 | `SPEC_INVALID`：文档不包含预期的块序列 |
| 子块 id 冒号后只能是字母、数字、下划线，不能有连字符 | `SPEC_INVALID`：非法的块 id |
| 新增的块必须在同一次提交里登记到 `graph.nodes.set` | `MUTATION_CONFLICT`：决定与保留的节点或放置位置不一致 |
| 一个 PRD 根只有一个顶层 FSD | `DEPENDENCY_INVALID`：讨论没有选中该 PRD 根拥有的顶层 FSD |
| 子 FSD 根 id 必须是「父文件根-父块后缀」 | `NAMING_INVALID` |
| 模块内统一拆分或统一细化 | `SPEC_PENDING`：非叶子功能块没有子模块分解，FSD 锁定被拒 |
| 新增 TDD 要把它的单测块加进所属模块 TEST 覆盖记录的 `unit_targets`；拆出子 FSD 要把子模块的 `:TEST` 加进 `child_tests` | `TEST_COVERAGE_INVALID` |
| 上面两个集合里已经包含本次的块时不要重提该记录 | `SPEC_INVALID`：图变更超出本次讨论的目标范围 |
| 模块 TEST 覆盖记录的 `subjects` 是文件内全部功能块，`runs` 至少一条 | `TEST_COVERAGE_INVALID` |
| run 的 id 在整个项目内唯一 | `SOURCE_INVALID`：重复的必需 run |

最后两条对模型的要求是「只在该加的时候加」。agent 的 prompt 按这个语义写，mock 也按它产出。

### 4. FSD 接口评审

新协议冻结 FSD 前必须有一份与当前设计指纹匹配的评审记录。流程是两步：`fsd.confirm({reviewContext:true})` 只读取评审上下文（每个声明了对外接口的功能块是一个 target，带 12 条判据和必须覆盖的场景种类），审阅者给出结论与调用样例后再 `fsd.confirm({review})`，评审与冻结同次保存。

ait-core 只校验结构（覆盖、定位、指纹、必要样例），`reviewer.kind` 允许 `human` 或 `model`。ait-agent 目前在人工门禁通过后附一份**确定性 mock 评审**（身份 `ait-mock-reviewer`，全部判据 supported）。设计一改记录就失效，要重新评审；评审记录按版本保存，迭代版本要重新评。

### 5. 制品与 codegen

- 制品有三类属主：普通 TDD 根、单测 TEST 块、模块 TEST 块。TEST 块直接拥有自己的测试文件，不再经过测试 TDD。
- 每个制品都要一次写入回执，缺了在 `tdd confirm` 或版本终检报 `GENERATION_INVALID`。
- TEST 属主用 `delivery.prepare({ownerChunkId})` 交付，TDD 根沿用 `tddRootId`。`/ait codegen prepare` 两者都接受。
- 回执按版本算：迭代版本里存量制品的回执不算数，要全部重新生成登记。

### 6. 验收

- `acceptance.set` 必须带计划，逐个 `required_runs` 绑定命令；只存命令报 `ACCEPTANCE_PLAN_REQUIRED`。
- 计划登记要求测试文件已经在盘上，否则 `SOURCE_MISSING`；所以顺序是先生成制品、再登记计划。
- 制品一旦变化计划就过期（`ACCEPTANCE_PLAN_STALE`），要重新登记。
- 没有活动版本时不能登记（`NO_ACTIVE_VERSION`）。
- `version confirm` 自己会跑验收，前置是计划已登记。

ait-agent 新增 `/ait acceptance set`：读 `acceptance.show` 的清单自动生成计划。它**不接受自定义命令**，命令只来自项目已有配置，没有就用固定的 mock 默认命令——验收命令会被 core 真实执行，原来命令面是刻意把它挡在外面的。

### 7. 相位与步骤

新 core 没有 `version.advancePhase`。生成和版本锁定期间相位一直是 `tdd-confirm`，`version confirm` 成功后也不变。ait-web 原来靠相位区分「代码生成中、版本锁定、版本合并」三步，在新协议上改用图 DTO 里的三个信号：

| 信号 | 来源 | 含义 |
| --- | --- | --- |
| `graph_schema` | `version.status` | 是否新图 |
| chunk 级 `generated` | `generation.status` 的 `receipt_present` | 该制品属主已有写入回执 |
| `version_confirmed` | `version.inspect` 的 `confirmation.state === "valid"` | 版本终检已通过，可以合并 |

另外，新图的版本图里带着全部生效的块（含从 baseline 继承的），所以「本版本改了什么」不能看节点属于哪一侧，要看 `version.status` 的 working / committed 列表。图 DTO 的 `diff` 与 `state` 按这个算。

### 8. 迭代版本（已有 baseline 的新版本）

比首个版本多三件事，都是实测得到的：

1. **PRD 变化后要重新设计顶层 FSD**，并重新做接口评审。
2. **存量 TDD 要在新版本里重新确认**：每份存量 TDD 文件做一次 analyze/apply（空差异即可），`tdd confirm` 才放行。空差异提交不改变版本状态，`evolution.pending` 也不列它；core 只在 `tdd confirm` 的拒绝原因里点名是哪些文件。ait-web 的做法是闭环：试锁定，对被点名的 TDD 文件各做一轮重新确认讨论，再试，有轮次上限。
3. **制品全部重新生成登记**，然后才能登记验收计划。

### 9. 丢弃

ait-web 的「丢弃」是删掉整个版本、再用 `/ait write` 重放已确认的层来恢复。新图的 FSD、TDD 文件带有图信息（制品绑定、测试覆盖记录），手填正文的重放带不回这些内容，所以新图项目上「丢弃」停用，返回 `DISCARD_UNSUPPORTED` 并提示改用「回退」重开对应层，或 `version revert` 整版退出。依赖它的「重新设计 FSD」一并停用。说明：这是按结构做的判断，没有做过重放的实测。

## 组件改动清单

### ait-agent

| 文件 | 改动 |
| --- | --- |
| `src/core/evolution.mjs`（新） | 把草稿装配成 `apply` 提交体：切块、判断 add / modify、缺省放置与图节点、结构边、同文省略、去掉 core 投影的 `target_file` 块、不带正文变化的提交 |
| `src/core/review.mjs`（新） | 确定性 mock 评审 |
| `src/core/spec-service.mjs` | 协议探测（`project.init {check}`，进程内一次）；文档调用按协议分流；`fsd.confirm` 附评审；`/ait acceptance set` 生成计划；codegen 的 TEST 属主；图 DTO 透传新字段 |
| `src/core/gateway.mjs` | `isWriteOp` 把 `apply` 识别为写；`version.inspect` 进白名单 |
| `src/core/gateway-node.mjs` | `/2` 图导出：文件 id 去掉 `.md`、正文、按版本状态算 `diff` 与 `state`、带 `graph_schema` / `version_confirmed` / `pending` / chunk 级 `target` 与 `generated` |
| `src/core/guard.mjs` | `VERSION_RE` 对齐 core；`CODEGEN_OWNER_RE` |
| `src/orchestrator/session-service.mjs` | PRD 原始诉求的三种来源；落盘前重新 analyze 比对令牌；落盘走 `apply`；被拒时把 core 的 `issues` 带回；命令结果带 `issues`；新协议下不再调 `advancePhase` |
| `src/orchestrator/prompts.mjs` | 新协议的注入块：带标注的来源、做决定所需的事实、产出格式与上面这些图规则 |
| `src/orchestrator/commands.mjs`、`command-parser.mjs` | `/ait acceptance set`；codegen 属主放宽到 TEST 块 |
| `PROTOCOL.md` | §4 记录了命令面与事件的变化 |

### ait-web

| 文件 | 改动 |
| --- | --- |
| `server/workflow-orchestrator.mjs` | 按 `graph_schema` 分流：一个 PRD 根对应一个顶层 FSD；自动链不拆分；Decompose 一次拆完全部功能块并重新确认父模块；锁层后不再拿 `version confirm` 当 checkpoint；TDD 锁定的重新确认闭环；代码生成按回执；版本锁定先登记验收计划；用三个信号区分生成、锁定、合并；自动链防空转；「丢弃」停用；新协议的提问文案 |
| `web/src/logic/workflow.ts`、`web/src/state/store.tsx`、`web/src/api/chat.ts`、`web/src/types/spec.ts` | 等待 PRD 诉求时的提示；类型补 `awaitingRequest`、`target`、`generated` |
| `web/src/components/VersionForm.tsx` | 版本号规则与弹窗提示 |
| `test/e2e/*` | 旧用例改写成新协议前置步骤；新增 `spec-evolution.test.mjs` |

## mock 的边界

LLM 的产出全部由 mock 给，但每个产物都是 core 能接受的真实形状，否则等于没测到门禁。

| mock | 位置 | 说明 |
| --- | --- | --- |
| 草稿、代码 | `ait-agent/src/adapters/fake.mjs` | 注入块带「提交协议」时按新协议产出；覆盖记录的更新遵守「只在该加的时候加」 |
| core 的门禁 | `ait-agent/src/core/gateway-fake.mjs` | `evolution:true` 时拒绝旧调用、要求评审与验收计划；默认仍模拟旧协议项目 |
| 接口评审 | `ait-agent/src/core/review.mjs` | 确定性，全部判据 supported |
| 验收命令 | `ait-agent/src/core/spec-service.mjs` | 项目未配置时用 `node -e "process.exit(0)"` |

真实模型没有接过，提示词的实际效果未验证。

## 怎么验证

```
npm --prefix ait-agent test          # 单测（含真实 core 的网关契约）
npm --prefix ait-agent run test:e2e  # 真实 core + mock LLM，会话服务层整条链
npm --prefix ait-web test            # 单测
npm --prefix ait-web run typecheck
npm --prefix ait-web run test:e2e    # 真实 viewer + agent + core，串行
```

真实 core 的端到端覆盖了这些路径：全新版本的手动全流程与自动链、拆分全部功能块、迭代版本的自动链（含存量 TDD 重新确认与制品重新生成）、对话里手输命令的完整流程、回退、门禁拦截、合并后只读。

## 已知限制

- 真实 LLM 未验证；接口评审是 mock；验收命令是 mock 默认。
- 迭代版本里「需求变了、对应设计要不要改」由模型判断。mock 原样带回（空差异），验证的是流程能走通，不是重设计的质量。右键「重做 TDD」在新图上没有端到端用例。
- 存量制品走的是全部重新生成，没有用 core 的「显式复用」。
- 旧协议项目和迁移版本：agent 与 web 都保留了旧分支，但手头没有旧项目夹具，旧分支只有 fake gateway 的单测覆盖。
- 「丢弃」在新图项目上停用，依据是结构判断，没有做重放的实测。
