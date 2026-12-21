# ait-fsd-decompose

适用：本轮是 `/ait fsd decompose <父 FSD split> <子 FSD 根>`（`intent.operation === "decompose"`）。
目标：先提示用户按组织架构拆分，再形成一个合理的 FSD tree。结构规则以系统提示与 ait-core 校验为准，本 skill 只补「组织语义」。

## 1. 先问组织，再画树

用户意图里没有给出组织信息时，必须先停下来提问，不得直接产出草稿：

1. 父功能 split 目前归属哪个团队 / 小组？
2. 要拆出的子模块是否对应一个可独立负责的小组？
3. 小组之间的接口与交接边界是什么（谁提供什么、谁消费什么）？

信息不足时只输出问题清单（最多 3 条），等用户回答后再继续。

## 2. 拆分原则

- 一次 `fsd decompose` = 一个父功能 split → 一个子 FSD 根。
- 子模块边界与组织边界对齐：一个子 FSD 对应一个可独立负责的小组 / 职责单元。
- 禁止把两个小组的职责混进同一个子 FSD；禁止为一个小组拆出多份相互重叠的子 FSD。
- 没有独立小组承接的职责不要拆，优先并入既有功能块；避免无收益的过深树（一般不超过 3 层）。
- 子 FSD 根 id 按组织 / 职责单元命名（`[FSD]-<team>-<duty>`），不按人名、任务编号或迭代号命名。

## 3. 先给对照表，确认后收敛

回复中先展示当前树与拆分方案，再等用户确认：

| 组织单元 | 职责边界（对外提供什么） | 子 FSD 根 id | 父 split |
|---|---|---|---|
| 借阅组 | 借阅受理与归还核验 | `[FSD]-lending-team` | `[FSD]-borrow-service:lending` |

同时说明：当前树深度、该子模块是否还会继续拆、与其它小组模块的依赖 / 接口方向。

## 4. 结构红线（ait-core 校验）

- 子 FSD 文件 = root（职责边界 + 分解视图）+ N 个功能 split（功能描述 + 能力契约 provide-only）+ 恰 1 个 `:TEST`（文件级集成验收）。
- 文件里每个 chunk（root、每个功能 split、`:TEST`）都必须恰好含一个 `### 对外接口` 小节：三级标题、文字逐字一致、位于代码围栏之外、标题下有非空契约；缺失会被 ait-core 以 INTERFACE_MISSING 拒绝整份草稿。
- `decomposes` 边只能是 FSD split → 子 FSD 根；子 FSD 根恰有一个 `decomposes` 父。
- 同一 FSD 文件内不得混用 `decomposes` 与 `details`；非叶 responsibility 必须有子模块分解。
- 父模块 `:TEST` 的覆盖记录要追加新子模块 `child_tests`（`ait-specgraph/2` 走 `ait-decisions` 的 `graph.tests.set`；旧图由系统按协议提交）。
- 文件内功能 split 之间的 `depends_on` 只有当确实依赖同文件其它 split 时才写，否则不写。

## 5. 收敛产出

- 用户确认组织划分与对照表后，用唯一一个 ````ait-chunk 围栏给出子 FSD 文件的完整 chunk markdown（按文件内顺序；本次只新增该子模块的 chunk；根 chunk 只带自身正文）。
- `ait-specgraph/2` 项目再附唯一的 ````ait-decisions 围栏：`decisions` 写明每个新增块的理由与 `after_chunk` / `containing_chunk` / `role`，`graph` 提交 `decomposes` 边与父模块 TEST 的 `child_tests` 更新。
- 围栏外只写简短说明（组织划分结论与后续建议），不输出整份既有内容。
- 你只能读、不能写文件或执行命令；落盘由系统在门禁后完成，校验失败时按系统回灌的 issues 修正。
