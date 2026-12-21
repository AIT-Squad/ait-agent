# ait-agent

AIT 的共享编排服务：位于 ait-web（控制台）和 ait-core 之间，负责命令编排、LLM 会话管理、写锁与审计。对外只提供 [AAP v1](./PROTOCOL.md)（本机 HTTP + SSE）。**运行时无关**——LLM 运行时以适配器模块注入（内置仅 `fake`），pi 运行时在 [ait-pi](https://github.com/AIT-Squad/ait-pi)，未来 deepseek/Claude 各建壳包，本包与 ait-web 均零改动。

```
浏览器 ──/api/*──▶ ait-web server（纯转发） ──/aap/v1/*──▶ ait-agent ──CoreGateway──▶ ait-core（createCoreApi，进程内 Worker 线程）
                                                                └──▶ LlmAdapter（fake 内置；pi/ds/… 由壳包经 AIT_AGENT_ADAPTER_MODULES 注册）
```

- **CoreGateway**（`src/core/gateway-*.mjs`）是与 ait-core 之间的唯一缝：编排层只依赖 `probe/call/guard/inflight/writeIdle/dispose` 契约；`--core node` 走进程内 Node API（毫秒级、有类型、core 自带按 cwd 的写队列），`--core fake` 是按 core 真实返回约定写的内存实现（测试 / e2e 用）。`test/gateway-contract.test.mjs` 用同一套断言跑两个实现，`test/layering.test.mjs` 静态保证除网关外无人 import ait-core、src 中不出现任何 LLM 宿主包。
- **LlmAdapter**（`src/adapters/adapter.mjs`）是 LLM 运行时的唯一缝：内置 `fake`；真实运行时由壳包（ait-pi …）通过 `AIT_AGENT_ADAPTER_MODULES`（模块路径列表，模块导出 `ADAPTER_ID` 与 `createAdapter`）注册。契约套件在 `test/helpers/adapter-suite.mjs`，任何新适配器复用同一套断言。

## 仓库与安装

AIT 由四个独立的仓库组成：[ait-core](https://github.com/AIT-Squad/ait-core)、[ait-agent](https://github.com/AIT-Squad/ait-agent)（本仓库）、[ait-pi](https://github.com/AIT-Squad/ait-pi)、[ait-web](https://github.com/AIT-Squad/ait-web)，版本号保持一致。本仓库依赖 `file:../ait-core`，因此源码必须与 ait-core 放在同一目录下。

- **使用**：不需要单独安装本仓库，执行 [ait-pi](https://github.com/AIT-Squad/ait-pi) 的一键安装脚本即可，它会装好全部四个组件。
- **开发**：把 ait-core 与本仓库克隆到同一目录，先在 ait-core 执行 `npm ci && npm run build`，再在本仓库执行 `npm ci`。

## 运行

通常由壳包拉起（见 [ait-pi](https://github.com/AIT-Squad/ait-pi) 的 STARTUP.md）。直接运行（仅内置适配器）：

```bash
AIT_AGENT_SECRET=$(openssl rand -hex 32) node bin/ait-agent.mjs /path/to/host-project [--adapter fake] [--core node|fake]
# stdout: {"ready":true,"port":…,"protocol":"aap/1","adapter":{…},"core":{…}}
```

| 环境变量 | 用途 |
|---|---|
| `AIT_AGENT_SECRET` | 必填，web↔agent 共享密钥（≥16 字符） |
| `AIT_AGENT_ADAPTER` | 默认适配器（不设则 `fake`） |
| `AIT_AGENT_ADAPTER_MODULES` | 壳包注册的适配器模块路径（路径分隔符分隔） |
| `AIT_AGENT_MODEL` | 传给适配器的默认模型（`<provider>/<id>`） |
| `AIT_AGENT_CORE` | 默认 core 网关（`node` / `fake`） |
| `AIT_CORE_PATH` | 已构建的 ait-core 目录（或直接指向 `dist/src/index.js`） |
| `AIT_AGENT_AUDIT_DIR` | 审计目录，默认 `~/.ait-agent/audit/<project>-<hash8>.jsonl`（5MB 轮转，保留 3 份；不记录正文、令牌、密钥） |
| `AIT_AGENT_SESSIONS_DIR` | 适配器的会话存储目录（pi 适配器读取），默认 `~/.ait-agent/sessions/<project>-<hash8>/` |
| `AIT_DEBUG_LOG` | 调试日志开关：默认开启；`0` 关闭、`1` 强制开启（`node --test` 下默认关闭）。日志记录每个链路收到的请求与返回（正文截断、凭据类字段脱敏），文件为 `$AIT_DEBUG_LOG_DIR/<project>-<hash8>.log`（默认 `~/.ait-agent/debug/`，20MB 轮转、保留 3 份）；ait-web server 与浏览器的条目也经本服务写入同一文件。入口在 `src/core/debug-log.mjs` |
| `AIT_PARENT_PID` | 父进程消失后自动退出 |

## 安全

- 只监听 127.0.0.1；每个请求校验密钥、Host，拒绝任何带 Origin 的浏览器请求。
- core 操作白名单（`src/core/gateway.mjs` 的 `CORE_OPS`）与 `/ait` 斜杠命令共用 `src/orchestrator/commands.mjs` 注册表；未声明的形态一律拒绝。
- 写操作全局串行（agent 写锁 + core 写队列双层），只作用于当前开发版本；`confirm/revert/merge/commit/write` 必须二次确认——确认令牌一次性、10 分钟 TTL，且与命令名和规范化参数（含正文）绑定，不能挪用。
- LLM 会话只读：适配器契约要求只读工具且限定 cwd；core 侧叠加 `guard.evaluate`（保护 `project-docs/docs|versions|.meta`）。
- 密钥只经环境变量传递；请求体 ≤ 2MB，消息 ≤ 1.5MB，`--content` ≤ 1MB。
- 讨论草稿直写版本工作区（`draft_written`），落盘前做草稿归属预扫描（`orchestrator/draft-guard.mjs`：写入文件的草稿只能含根
  chunk 与 `<根>:<split>` 内部块）并重新 prepare 比对 token；失败保留草稿待 `/ait commit` 或下一轮重写。
- 项目根嵌在别的 git 仓里时拒绝 `version confirm` / `version merge`（`PROJECT_INSIDE_FOREIGN_REPO`）：版本制品绑定会把改动提交到外层仓上，容易误判。

## spec-evolution/1 项目

`project.init {check:true}` 返回的 `project_model` 标识项目走新协议（进程内探测一次；旧协议项目行为不变）。ait-core 对这类项目
拒绝不带 `evolution` 的 `<layer>.create`（`EVOLUTION_REQUIRED`），因此：

- 讨论与 `/ait write` 取背景走 `kind:"analyze"`，落盘走 `kind:"apply"`（`decisions` + `graph`），由 `core/evolution.mjs` 从模型
  给出的 `ait-chunk` / `ait-decisions` 围栏确定性装配（规则见该文件头注释）；PRD 的原始诉求首次 apply 后冻结。
- `fsd.confirm` 必须带与设计指纹匹配的接口评审（`interface-review/1`）：agent 取评审上下文后附一份**确定性 mock 评审**
  （`core/review.mjs`，身份 `ait-mock-reviewer`）；接入人工 / LLM 评审时替换 `buildMockReview` 的调用方即可。
- codegen 属主可以是 TDD 根、模块 / 单测 TEST 块；`/ait acceptance set` 只沿用项目已配置的验收命令，按 `required_runs` 逐 run 绑定。
- 新图没有 `version.advancePhase`：codegen 与版本锁定期间相位停在 `tdd-confirm`，上层靠图 DTO 的 `generated` / `version_confirmed` 区分阶段。

完整差异见 [`docs/spec-evolution-vs-legacy.md`](./docs/spec-evolution-vs-legacy.md) 与 [PROTOCOL.md §4](./PROTOCOL.md)。

## 结构

```
bin/ait-agent.mjs                入口：参数（--core/--adapter/--model）、就绪握手（含 core 探测）、优雅退出（等待在途写操作）
src/protocol/aap.mjs             协议常量（版本、事件类型、/info 白名单、错误码 → HTTP 状态、会话 id 约束）
src/http/server.mjs              AAP 路由、鉴权（Host / Origin / 密钥 / JSON）、SSE 订阅（ready + afterSeq 原子回放、释放即 closed）
src/core/                        gateway（契约 + CORE_OPS 白名单 + 注册表）· gateway-node（createCoreApi，Worker 线程）· gateway-fake
                                 guard（参数正则 / WriteLock / 审计）· fence（围栏抽取）· spec-service（/boot、/info 十类查询、写操作）
                                 evolution（spec-evolution/1 的 analyze / apply 装配）· review（FSD 接口评审，当前为确定性 mock）
src/orchestrator/                commands（命令注册表）· command-parser（/ait 解析）· prompts · session-service（会话 / 投递 / 订阅 / 两阶段落盘）
                                 draft-guard（讨论草稿落盘前的归属预扫描）
src/adapters/                    adapter（契约 + 注册表 + 壳包模块注入）· fake
test/                            node:test：gateway-contract / gateway-node（真实 ait-core + 临时项目）/ adapter-contract / command-parser /
                                 draft-guard / evolution / fence / guard / http-server / layering / phase-gate / session-service；e2e/：spec-evolution
test/helpers/adapter-suite.mjs   适配器契约套件（ait-pi 等壳包复用）
```

`npm test` 运行 `test/*.test.mjs` 全部单测（含真实 ait-core 集成；ait-core 未构建时自动跳过 node 网关用例），
`npm run test:e2e` 串行跑 `test/e2e/`。
