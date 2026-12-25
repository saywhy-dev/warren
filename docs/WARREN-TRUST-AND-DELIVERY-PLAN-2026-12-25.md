# Warren 可信协作与交付重构计划｜60 → 90+

> **状态：待实施计划（非完成报告）** · **编制日期**：2026-12-25  
> **评审基线**：`10957107351bf7f4fba435f022a1cebce00520b6` · **当前主干对照**：`4f97e24704d66f9323fa2563920d5c6eefa59b9b`（仅替换插件静态图标，未触及本计划所涉 25 项根因）  
> **适用范围**：Electron 主进程、React 渲染层、Agent CLI / 内置 Skill、官方插件、SQLite 持久化、门禁验证、签名公证分发与协作文档  
> **核心产品承诺**：把一项浏览器任务交给 AI 后，人能准确辨认 AI 在哪个环境的哪一页、已经执行到哪一步、此刻需要谁介入；能安全接管或结束控制权；并清楚知道休眠、恢复或失败后哪些工作现场受保护、哪些会重载。

**先解决会让人做错决定的错误，再改善操作效率。** 对人机协同桌面工作台而言，最昂贵的失败不是缺少新特效，而是人看错目标页面、信错成功回执、改了外观却冲掉资源上限、以为未提交的表单草稿还在。只要系统仍可能把甲空间的快照当成乙空间展示、把半截写入报成创建失败、或诱导 Agent 重放已有外部副作用的批次，继续叠加功能只会放大事故半径。

因此，本计划不走“重做一套 UI 皮肤、引入全局状态库、再建在线插件市场”的扩张路线，而是围绕**“主进程一次决策，多端（UI / CLI / 插件）读取受权投影”**做彻底的收敛式重构：第一批交付可复现的失败反例、带代际校验的观察目标契约、结构化命令回执以及不受外观变更干扰的容量与保护规则；随后重整首次协作体验、任务优先级巡检墙、规模化虚拟渲染与正式签名交付链。最终验收一律看同候选构建的可复查实证，不按代码行数、测试数量或静态截图观感计分。

**阅读导航：** [1. 范围、基线与保护线](#scope) · [2. 90 分定量判定模型](#score) · [3. 25 项发现全量索引](#index) · [4. 目标架构与核心契约](#model) · [5. W0–W5 施工顺序与退出条件](#waves) · [6. 二十五张施工卡（F01–F25）](#f01) · [7. 版本级集成验收（G1–G6 & X1–X5）](#accept) · [8. 无损迁移与回滚预案](#migration) · [9. 双人签署交付记录模板](#receipt)

---

<a id="scope"></a>
## 1. 范围、基线和不能退步的能力

### 1.1 依据、基线对照与证据等级

本计划承接前序全项目深度评估线程（`thr_3fnky83taf`，《Warren 全项目锐评｜1095710》及其配套 `REPORT.md`、`findings.json`、`manifest.json`）与重构规划线程（`thr_57aqigfxse`）的全部发现、架构构想与交界追问：

- **25 项编号发现全覆盖，正文隐含问题零遗漏**：完整保留原评审 F01–F25 的原始编号、原始优先级（10 项 P1 + 15 项 P2）与原始标题；同时把评审正文中未单独立号的结构性问题——**环境运行状态机与就绪判断脱节（§5.3）**、**React 组件拼装多步持久化操作与下层吞错（§6）**、**超千行插件 `account-manager/server.js` 职责混杂（§6）**、**打包态离线官方插件缺外部 `npm` 时的加载闭环**、**无 Node 环境下的独立签名 CLI 启动器**、**首次任务交付率与接管/恢复耗时度量（§3）**——全部并入对应架构契约、施工卡与跨场景硬门。
- **双 SHA 基线核对**：原评审实机取证基于 `1095710`（Electron 45.5.0、Node 24.22.0，隔离 `WARREN_HOME` + 本地 HTTP 夹具；仅接根依赖时 `549/550`，补齐 `plugins/whistle` 依赖后 `550` 个单测、`15` 文件 `129` 个 UI 测试、静态检查与渲染构建全绿，但仍复现多项跨进程故障）。当前 `main` 最新提交 `4f97e24` 仅将 `plugin-kubai-icons` 替换为静态 Fluent 图标，25 处源码定位行号经逐条核验在 `4f97e24` 下全部有效，没有任何一项被并行提交掩盖。
- **严格区分证据等级**：
  - **实机复现 / 实机对照** ≠ **故障注入** ≠ **受控时钟单测** ≠ **千条停机列表夹具** ≠ **静态代码/文档交叉核对** ≠ **产品层级判断**。
  - 外壳 `WebContents` 截图中的黑色网页槽不代表原生网页白屏；1,000 条停机列表夹具代表渲染与 IPC 同步开销，不代表同时运行 1,000 个 Chromium 实例；窗口隐藏仍发起抓图证明存在无效工作，不直接换算为电池续航百分比。
  - 原评审未覆盖的新手盲测、macOS VoiceOver 真机走查、长时稳态资源曲线、Apple Developer ID 正式签名公证、全新无 Node 账户安装升级等，必须在对应波次采集一手新证；下文给出的门限均为**强制验收目标**，绝不把未跑过的指标当既有成绩。测试凭据占位符一律使用 `[REDACTED]`，严禁接入真实生产账号。

### 1.2 重新收敛产品能力层次

Warren 的核心差异化不是“能开多少个隔离容器”或“外壳光效多精致”，而是**“人可以放心地把多少项真实浏览器工作交给 AI，并在需要时一眼看准、随时接手”**。所有界面入口与文档叙事按四层重新排布：

| 层次 | 使用者真正要办的事 | 默认入口与闭环交付 | 不再强迫用户前置理解的概念 |
|---|---|---|---|
| **L1 核心：首次交办** | 初次接入，把一个本地受控页面交给 Agent 并亲眼看到结果 | 空态首屏 → 一键创建并启动本地示例 / 连接已有 Agent → 观察 Agent 动作 → 随时接管或结束 → 回到我的页面 | 手动 `--lease` 续期细节、`path:/npm:/git:` 包源、代理端口、底层 7 层视图栈 |
| **L2 核心：多任务盯盘** | 同时看护多项任务，只处理真正需要人介入的异常或确认 | 巡检工作台 → 按紧急度分组与原因提示 → 图/文/进入/接管同源绑定目标页 → 查看、批准、接管或安全结束 | 满屏 16:10 停机空画框、标题与筛选双份重复统计、含义模糊的「AI 活跃」 |
| **L3 专业：排障与恢复** | 确认失败发生在哪一步，不重放已生效动作，可靠继续 | 带 `PageKey` 来源与采集时刻的快照、逐步批处理回执、环境总预算内的持久遥测、显式脏页休眠保护 | 误信“原子回滚”、靠颜色猜快照新旧、手动点刷新消除串页、盲目重跑整批写操作 |
| **L4 扩展：生态与高级治理** | 网络抓包改写、测试账号填充、第三方插件开发、内存配额调优 | 官方任务用例卡（调试网络 / 管理测试账号）一键预览与离线安装；高级入口折叠包源与色板 JSON | 在两份冲突文档间猜测明文例外、域名白名单含义与卸载后数据去留 |

README（中英文）首屏、应用空状态、内置新标签页、设置页与发布说明全部按 L1 → L4 重排；WebGL 光场、双模式 12 色皮肤引擎与底层架构图解保留在技术文档与后半段，不再喧宾夺主。**明确不做**：不重绘整套视觉语言、不引入 Redux/Zustand 等外部状态库、不建设远端在线插件商店、不堆砌新 CLI 动词来掩盖首次上手与恢复缺陷。

### 1.3 绝对保护线（任何一条回退则整版一票否决）

1. **隔离与双空间铁律**：不同 `Environment` 的存储、缓存、Cookie、代理与证书完全隔离；同一 `Environment` 内 `Person Space` 与 `Agent Space` 共享 `Session`（登录态与网络出口一致），但标签集合与视图焦点彼此独立。`Person Space` 永远归人直接操作；`Agent Space` 严格单写者。**选中、查看、授权、接管、结束托管**是五种截然不同的用户意图，任何一处 UI 或 RPC 都不得用“查看”暗中触发“接管”或“唤醒”。后台自动化绝不抢夺前台窗口焦点。
2. **既有正向体验锁死（W0 首日固化为回归断言）**：
   - 代理地址漏写协议（如 `127.0.0.1:8080`）时给出可执行修复提示，且表单已填字段完整保留，补齐后一次提交成功；
   - 设置切换浅色/深色皮肤后离开设置页再返回、以及重启应用后，主题保持不变；
   - 巡检墙与设置搜索无匹配结果时提供一键重置/清空并恢复原视图；
   - 批处理遇错中止已有逐步结果数组与非零退出码；
   - 环境停止或休眠后，保留期内的 Console / Network 历史仍供排障查询，仅删除环境或用户显式清理日志时移除。
3. **安全与权限底线零降级**：
   - 权限分层唯一权威为 [`src/shared/permissions.ts`](../src/shared/permissions.ts)，严禁在主进程、插件或 UI 复制第二份权限表；审批策略仅受信主窗口 UI 可写；
   - 插件清单 `apiVersion: "4"`、`node:vm` 非安全沙箱实话实说（不谎称防恶意代码，全权走 `runtime: "host"` 并在安装时显著警示）、渲染层 CSP `script-src 'self' warren-plugin:`（禁 `unsafe-inline` / `unsafe-eval`）、IPC `sender` 校验、DOM 定位跑 `Page.createIsolatedWorld`（禁向被控页注入全局变量或 `data-*`）、原生 `InputShield` 遮罩保持不变；
   - Vault 无 `reveal` 明文通道，秘密只走 `stdin`；代理缺凭据直接拒绝认证；宽泛 Cookie `read/write` 保持 `denied`（仅走受控 `storage.cookie.port`）；`com.warren.accounts` 的测试账号明文存储例外严格锁死在独立 `plugin-data/com.warren.accounts/data.db`，`caller !== 'ui'` 永远拿不到密码、TOTP 密钥或明文用户名，绝不扩散到 Vault 或其他模块；
   - 页面动作一律经过 `actionability.ts`（`runAction` / `checkActionable`）与同 renderer 会话，严禁跨 CDP target 混用 `backendNodeId`。
4. **零隐私泄漏取证**：新增的编辑脏状态检测、增量状态流、遥测预算裁剪与验收脚本，一律不采集表单输入值、密码框内容、按键序列、完整请求体秘密或带凭据的 URL。

---

<a id="score"></a>
## 2. 怎么判断到了 90 分

**60 分是委托方锚定的现状基线分**（独立于原评审主观维度均分 `6.5/10` 与公开浏览器能力基准分）。本计分模型遵循一个硬原则：**把已暴露的 25 项信任、运行、体验与交付缺陷全部修成有实证支撑的产品行为，才有资格拿到 90 分；最后 10 分只奖励超出基本承诺的卓越表现，绝不允许拿加分项抵扣未修好的缺陷。**

| 计分模块 | 数量与权重 | 满分贡献 | 计分规则 |
|---|---:|---:|---|
| **基线能力与保护线** | 既有正向能力 + §1.3 保护线 | **60.0** | 起点分；任一保护线或既有正向回归失守，整版直接判**未达标** |
| **P1 关键可信度与正确性项** | 10 项（F01–F09、F21）× `1.5` 分 | **15.0** | 每项只计 `1.5` 或 `0`，无部分得分 |
| **P2 架构、体验、规模与交付项** | 15 项（F10–F20、F22–F25）× `1.0` 分 | **15.0** | 每项只计 `1.0` 或 `0`，同样必须全部关闭 |
| **跨场景强制硬门（G1–G6）** | 6 道集成验收门 | **0（门槛）** | **必须 6/6 全过**；不额外加分，防止单测各自全绿、组合起来仍坏 |
| **卓越加分项（X1–X5）** | 5 项 × `2.0` 分 | **10.0** | 仅当 25 项 F + 6 道 G + 保护线全部通过（即已达 90 分）后才开放计分 |
| **总计上限** | — | **100.0** | **达标线：≥ 90.0 分且 0 阻断项** |

### 判定算法（对每个候选构建独立重算）

1. **四态原子判定**：每张施工卡 `F01–F25` 只有 `PASS / FAIL / BLOCKED / UNTESTED` 四种状态。仅当该卡列出的「改造约束 + 验收断言 + 关联硬门子项」在同一候选版本上全部满足、具备可复查脱敏证据且经非作者复核确认，才记 `PASS`。缺证据、环境阻塞（如无签名证书导致 G6 未跑）、跳过测试或证据自相矛盾，一律不得记 `PASS`。
2. **进度分与封顶熔断**：
   - `进度分 S = 60 + 1.5 × count(P1 == PASS) + 1.0 × count(P2 == PASS)`（精确到 `0.5`，不四舍五入）。
   - **熔断条件**：只要存在任一 `F != PASS`、任一 `G != PASS`、任一 §1.3 保护线回退，或新引入任何阻断性缺陷（看错/控错目标、越权、丢用户数据、假成功提示、进程挂死、干净账户无法安装或核心流程走不通），版本结论只能是**未达标**，对外展示分封顶 `min(S, 89)`，卓越项 `X1–X5` 锁定为 `0`。
3. **最终分计算**：当且仅当 `25/25 F == PASS`、**且** `6/6 G == PASS`、**且**保护线零回退、阻断缺陷为零时：
   - `最终分 = 90 + 2 × count(X == PASS)`（范围 `90–100`）。
   - 示例：10 个 P1 全过 + 14 个 P2 通过 → 进度分 `89`（未达标）；25 项 F 全过但签名公证包未在干净账户实测（G6 `BLOCKED`）→ 封顶 `89`（未达标）；25 项 F 与 G1–G6 全过，另通过 X2、X3 → 最终分 **`94` 分（达标）**。
   - **本计划文档落盘本身不改变当前代码 60 分的现状**；一切分数必须在代码与发布物完成后凭实测记录签署。

### 原评审 12 维度与正文附加问题的验收归属映射

| 原评审维度 / 正文附加问题 | 负责闭环的施工卡与硬门 | 原评审维度 / 正文附加问题 | 负责闭环的施工卡与硬门 |
|---|---|---|---|
| **1. 产品定位与能力分层** | §1.2、F10、F12、F22、G4 | **8. 新手友好度与首次交付** | F01、F10、F11、F22、G1、G4 |
| **2. 功能丰富度与业务闭环** | F01、F06、F08、F17、F22、G1 | **9. 运行可靠性与并发资源** | F04、F05、F06、F07、F18、G3 |
| **3. 技术深度与跨空间准确性** | F02、F03、F05、F18、G2 | **10. 性能与桌面功耗治理** | F15、F16、F20、G5 |
| **4. 架构设计与单一事实源** | §4、F04、F07、F19、G2、G3 | **11. 测试体系与真实交界门禁** | F23、G1–G6 |
| **5. 代码质量与失败传播** | §4.3、F08、F09、F19、F21、G1 | **12. 发布成熟度与文档一致性** | F21、F24、F25、G6 |
| **6. UI 视觉信息层级** | F10、F12、F13、F25、G4 | **附加 A：显式运行状态机（§5.3）** | §4.2、F05、F19、G3 |
| **7. 交互体验与无障碍键盘** | F02、F03、F13、F14、F18、G4 | **附加 B：超千行协调器与插件拆分（§6）** | F19、F21、F22、G6 |

---

<a id="index"></a>
## 3. 原始发现逐条索引（25 项全量映射）

点击编号直达施工卡。「主要波次」代表完成主体交付与验收的波次（F19 架构提取与 F23 门禁建设自 W0/W1 起分步贯穿）。基线入口均已在 `1095710` 与 `4f97e24` 双版本核验存在。

| 编号 | 原评审优先级与标题 | 主要波次 / 领域归口 | 最小可验证交付结果 | 基线源码入口 |
|---|---|---|---|---|
| [F01](#f01) | P1 · 上手与 CLI｜官方第一条流程就把用户自己锁在外面 | W1 / CLI 与文档 | 中英 README、Skill、起始页示例同源可执行，自动与手动租约分流且零自锁 | [README.zh-CN.md:265](../README.zh-CN.md#L265) |
| [F02](#f02) | P1 · 功能正确性·检查器｜页面换成了 Agent，快照还停在「我的」 | W1 / 观察与检查器 | 快照绑定 `PageKey` 代际，切空间/切标签/导航立即失效，乱序旧回包零串页 | [telemetry-store.ts:190](../src/renderer/state/telemetry-store.ts#L190) |
| [F03](#f03) | P1 · 人机协作·巡检｜「AI 活跃」筛的是环境，显示的却可能是人的页面 | W1 / 观察与巡检 | 图、标题、URL、进入与接管强制同源指向目标 Space，无 Agent 页绝不拿 Person 顶替 | [view-coordinator.ts:824](../src/main/env/view-coordinator.ts#L824) |
| [F04](#f04) | P1 · 配置一致性｜换个主题，运行上限就不再听环境变量的 | W2 / 配置治理 | 启动、保存、诊断共用 `resolveEffectiveSettings`，改外观零重放运行与租约策略 | [ipc-routes.ts:149](../src/main/ipc-routes.ts#L149) |
| [F05](#f05) | P1 · 并发与资源治理｜串行能守住的上限，并发一来就失效 | W2 / 生命周期调度 | 启动、显式/隐式唤醒共用代际容量账本，异步准备前原子预留，取消/失败零漏槽 | [lifecycle.ts:406](../src/main/env/lifecycle.ts#L406) |
| [F06](#f06) | P1 · 休眠与工作连续性｜保住了标签，不等于保住了用户的工作 | W2 / 工作连续性 | 诚实告知重载代价，隔离追踪内存编辑脏状态（零内容采集），脏页跳过自动回收并支持卡片直固 | [lifecycle.ts:485](../src/main/env/lifecycle.ts#L485) |
| [F07](#f07) | P1 · 生命周期与测试设计｜刚启动就被判闲置，忙碌保护又分两套 | W2 / 资源保护策略 | `ready`/`wake` 自建单调时钟活跃基准，闲置/LRU/内存压力/批量共用单一 `reclaimDecision` | [lifecycle.ts:560](../src/main/env/lifecycle.ts#L560) |
| [F08](#f08) | P1 · 写入一致性·分组｜一次“创建失败”，其实已经写进了数据库 | W1 / 环境原子写入 | `groupId` 贯通单事务创建契约，删掉 UI 先建后移拼接；分组失效零残留且可原 ID 重试 | [overlay-dialogs.tsx:157](../src/renderer/app/overlay-dialogs.tsx#L157) |
| [F09](#f09) | P1 · 代码质量·失败传播｜保存失败时，最上面那条提示反而说成功 | W1 / 结构化回执 | 消灭下层 `catch` 吞错后外层 `.then` 报成功，按 `PageKey` 直刷指定标签，单操作单一终态反馈 | [general-panel.tsx:230](../src/renderer/features/settings/general-panel.tsx#L230) |
| [F10](#f10) | P2 · 产品定位与首次使用｜官网讲人机协作，第一次打开却只教人建一个浏览器 | W3 / 首次协作体验 | 细分 7 种舞台空/停状态，默认进离线双空间欢迎与演示沙盘，连接诊断与演示明确区分 | [stage-overlays.tsx:92](../src/renderer/features/environments/stage-overlays.tsx#L92) |
| [F11](#f11) | P2 · 表单与中文本地化｜“自动生成唯一标识”在常见中文名称下容易撞车 | W3 / 表单与校验 | 中文带编号名称生成可读前缀 + 稳定短码，实时查重与一键换名，补齐共享字段长度上限 | [overlay-dialogs.tsx:100](../src/renderer/app/overlay-dialogs.tsx#L100) |
| [F12](#f12) | P2 · UI 与信息层级｜工作台精致，巡检墙却把最宝贵的位置留给空占位 | W3 / 巡检任务中心 | 合并重复统计，按需人工处理→操作中→空闲→折叠停机/休眠排布，卡头前置尾号与空间标识 | [environment-fleet-wall.tsx:237](../src/renderer/features/environments/environment-fleet-wall.tsx#L237) |
| [F13](#f13) | P2 · 信息架构与文案｜屏幕上确实有“更新”，搜索却告诉用户没有 | W3 / 设置控件注册表 | 建立控件级同源注册表，支持未挂载分区检索、自动展开定位高亮与清空回原位，文案去术语化 | [settings-page.tsx:181](../src/renderer/features/settings/settings-page.tsx#L181) |
| [F14](#f14) | P2 · 可访问性与键盘｜有 tab 角色，却没有一套完整的 Tab 键盘交互 | W3 / 键盘与无障碍 | 用产品库 `RadioGroup` 重构互斥筛选，补齐方向键漫游、焦点保持、`aria-live` 计数播报与 VoiceOver 实测 | [environment-fleet-wall.tsx:273](../src/renderer/features/environments/environment-fleet-wall.tsx#L273) |
| [F15](#f15) | P2 · 性能与桌面功耗｜窗口已经隐藏，巡检墙仍在给没人看的页面拍照 | W4 / 原生可见性抓图 | 结合原生窗口 `isVisible && !isMinimized`、筛选与视口交集门控抓图队列，隐藏期零自动抓图且不伤后台 Agent | [environment-fleet-wall.tsx:184](../src/renderer/features/environments/environment-fleet-wall.tsx#L184) |
| [F16](#f16) | P2 · 规模与渲染｜所谓增量通知，仍会重取整份工作台 | W4 / 增量流与虚拟化 | 带单调版本的实体增量流（缺口才全拉）+ 单次分组分桶 + 侧栏与巡检网格虚拟挂载 | [environment-store.ts:40](../src/renderer/state/environment-store.ts#L40) |
| [F17](#f17) | P2 · 自动化语义与恢复｜把 batch 写成“原子”，会诱导用户在出错后整批重放 | W1 / 批处理契约 | 全面清除“原子”误导，结构化输出已完成/失败/未执行/未知区间与重读现场恢复指引，禁自动重放写步骤 | [README.zh-CN.md:315](../README.zh-CN.md#L315) |
| [F18](#f18) | P2 · 控制权与异常恢复｜写锁到期不等于 Agent 还活着，也不等于人已拿回控制权 | W3 / 控制权状态模型 | 分离瞬时写锁与跨步托管会话，呈现操作中/等待下一步/长时间无活动/人工接管，会话代际防迟到误关 | [lease-coordinator.ts:235](../src/main/env/lease-coordinator.ts#L235) |
| [F19](#f19) | P2 · 架构与责任边界｜模块拆过了，但关键决策仍由多个地方各猜一次 | W1–W4 / 核心架构解耦 | 抽出目标解析器、抓图队列、页面动作器与显式状态机，把 `EnvViewCoordinator` 收缩为纯原生层布局，构建期打包拆解账号插件 | [view-coordinator.ts:196](../src/main/env/view-coordinator.ts#L196) |
| [F20](#f20) | P2 · 数据治理与可观测性｜“最多 300 条”不是整个环境的数据预算 | W4 / 遥测总预算治理 | 建立每环境 6,000 条 / 16 MiB / 7 天三重硬上限、增量字节账本、按环境清理与写失败有界降级 | [telemetry.ts:123](../src/main/telemetry.ts#L123) |
| [F21](#f21) | P1 · 信任与插件数据边界｜对账号数据的承诺，用户不该靠读两份文档猜 | W1 / 信任与数据边界 | 锁定测试账号明文例外与 Agent-first 域名校验唯一口径，宿主+插件双层 `caller` 投影门控与全文档契约测试 | [README.zh-CN.md:432](../README.zh-CN.md#L432) |
| [F22](#f22) | P2 · 扩展生态与发现｜插件系统对作者功能丰富，对第一次安装的人像个包管理器 | W5 / 官方任务目录 | 内置随包预打包 `.tgz` 的双官方任务卡（Whistle / 账号管理），零外部 `npm` 离线可预览、安装、回滚与分级卸载 | [plugins-panel.tsx:84](../src/renderer/features/plugins/plugins-panel.tsx#L84) |
| [F23](#f23) | P2 · 工程质量与交付｜测试很多，但关键交界处仍靠人在脑内拼起来 | W0–W5 / 交界门禁与冒烟 | 一键干净依赖安装与校验脚本、禁止全局 `w2` 误命中、去掉测试手补 `touch`、补齐隔离 Electron 短链冒烟 | [env-coordinators.test.ts:655](../tests/env-coordinators.test.ts#L655) |
| [F24](#f24) | P2 · 发布、安装与维护｜同一产品的发布说明还活在不同版本 | W5 / 签名分发与更新 | Developer ID 签名公证硬门、零外部 Node 依赖的随包 CLI 启动器与版本握手、流式限内存带超时/取消更新器、重写 `RELEASE.md` | [RELEASE.md:62](../docs/RELEASE.md#L62) |
| [F25](#f25) | P2 · 设计系统与协作｜给开发者的规范，正在要求他们把界面改回去 | W0 & W5 / 规范同源派生 | 清理 `AGENTS.md` 过期的 5 层/superellipse/4 种子描述，从源码派生 7 层/标准圆弧/12 色契约并加漂移门禁，`HANDOFF.md` 瘦身归档 | [AGENTS.md:160](../AGENTS.md#L160) |

---

<a id="model"></a>
## 4. 目标架构：一次决策，多端读取

重构的核心原则不是增加抽象层数，而是**消灭跨文件、跨进程的重复猜测**。主进程持有唯一运行时真相；React UI、Agent CLI 与插件各自消费经过权限裁剪的明确投影；`EnvironmentManager` 继续作为主进程应用层门面（Facade），IPC 与 RPC 只负责身份认证、参数校验与结果序列化映射，不在传输层重演业务规则。

```mermaid
flowchart TB
  subgraph Clients["多端调用与消费层"]
    UI["React 渲染层\n(App / Stage / Inspector / FleetWall / Settings)"]
    CLI["Agent CLI & Skill\n(bin/warren + RPC Client)"]
    PLG["插件运行时\n(sandbox vm / host worker / plugin UI)"]
  end

  subgraph Facade["主进程应用命令与门面层（src/main/）"]
    EM["EnvironmentManager (Facade)\n原子应用命令 + 结构化 CommandReceipt"]
    CFG["EffectiveSettingsResolver\n(defaults + stored + startupEnvOverrides → 差异派发)"]
  end

  subgraph Core["七大单一事实源（各自独占一类核心决策）"]
    TR["TargetResolver\n(PageKey + WorkspaceView\n展示 / 被控 / 观察三分离)"]
    LC["EnvLifecycle + CapacityLedger\n(显式状态机 + 代际槽位预留\n+ 单一 reclaimDecision)"]
    LSC["LeaseCoordinator\n(瞬时写锁 + 托管 Session 代际\n+ ControlSummary)"]
    TM["TabManager + PageOps\n(标签代际 + 编辑脏标记\n+ 按 PageKey 导航/刷新/下载/查找)"]
    PQ["PreviewCaptureQueue\n(原生窗口可见性门控\n+ 按 PageKey 去重限流)"]
    WS["WorkspaceStream\n(单调 revision 实体增量流\n+ 50ms 净变更合批)"]
    TEL["TelemetryBudgetStore\n(每环境 6000条/16MiB/7天\n+ 增量字节账本与水位清理)"]
  end

  subgraph Native["Electron 原生底座与持久化"]
    VC["EnvViewCoordinator + WindowLayerManager\n(仅管 7 层挂载、层序、几何、显隐与焦点仿真)"]
    DB["SQLite (warren.db) + safeStorage Vault\n+ 独立 plugin-data/<id>/data.db"]
  end

  UI & CLI & PLG --> EM
  CFG --> EM & LC & LSC
  EM --> TR & LC & LSC & TM & PQ & WS & TEL
  TR --> TM & VC
  LC --> VC & DB
  PQ --> VC
  WS --> UI
  TEL --> DB
```

### 七项核心业务决策的唯一所有者矩阵

| 业务决策问题 | 唯一所有者模块 | 标准输入 → 权威输出 | 必须彻底删除的旧重复推断 |
|---|---|---|---|
| **1. 此刻展示哪页、Agent 写哪页、检查器/巡检看哪页？** | `src/main/env/target-resolver.ts` + `TabManager` | 窗口单/双面布局、消费者意图、`SpaceId`、标签文档代际 → `ResolvedTarget \| TargetAbsent` | `App.tsx`、`EnvironmentStage`、巡检墙、`telemetry-store` 各自用 `env.currentUrl` 或 `spaces.active` 猜测 |
| **2. 谁持有写权、托管会话是否还活着、人能否介入？** | `src/main/env/lease-coordinator.ts` | 写锁租约、托管 `sessionId`、人工接管代际、最后动作单调时刻 → `ControlSummary` | 用 `lease.owner === 'none'` 推断无人托管，或仅凭 `phase === 'thinking'` 笼统标「AI 活跃」 |
| **3. 某项配置当前实际生效什么值、被谁覆盖？** | `src/main/domain/effective-settings.ts` | 默认常量、SQLite 存储值、进程启动环境变量快照 → `ResolvedSettingsSnapshot` + 生效差异集 | `main.ts` 启动读一次环境变量、`ipc-routes.ts` 保存时整份重放存储值、各协调器自己读 `process.env` |
| **4. 环境处于什么运行阶段、能否准入、能否被回收？** | `src/main/env/lifecycle.ts`（`CapacityLedger`）+ `domain/reclaim-policy.ts` | `(envId, runId)`、容量上限、`ReclaimFacts`（含脏页标志）、单调时钟 → 状态迁移或拒绝原因 | 看见 `spaces` 对象即当 `running`；闲置扫描、LRU、内存压力、批量休眠各写一套不一致的挑人逻辑 |
| **5. 一次跨进程命令究竟成功到了哪一步？** | `EnvironmentManager` 应用命令 + `Store` 单事务 | 业务意图、`operationId`、前置版本/`expectedKey` → `CommandReceipt<T>` | React 组件串联 `create` + `moveToGroup` 两次 IPC；`patch` / `runAction` 内部 `catch` 弹错后吞异常返回 `undefined` |
| **6. 哪些 UI 节点需要重绘、哪些缩略图值得抓？** | `src/main/env/workspace-stream.ts` + `preview-capture-queue.ts` | 提交 `revision`、脏实体集合、原生窗口显隐与可见卡片 `PageKey[]` → 精确增量包 / 带来源缩略图 | 任何 `env:delta` 触发渲染层四路全量 IPC 重拉；窗口隐藏或筛空时定时器照常遍历运行环境抓图 |
| **7. 诊断日志留多少、账号插件向谁披露什么字段？** | `src/main/telemetry.ts` + 宿主 `fillSecret` 门控 & 插件投影层 | 环境字节/行数/时间账本、主进程认证的 `caller ('ui' \| 'agent')` → 有界留存 / 脱敏公共投影 | 按 `tab_id` 裁 300 条却在 README 宣称环境最多 300 条；多份文档对域名白名单各说各话 |

---

### 4.1 观察目标与版本协议（`PageKey` & `WorkspaceView`）

> **以下为拟议写入 `src/shared/types/target.ts` 的跨进程核心类型契约**（除非注明现有符号，均为本次重构新增/收敛契约）：

```ts
export type SpaceId = 'person' | 'agent';

/** 唯一标识某一运行代际下、某一空间标签内的具体主文档版本 */
export interface PageKey {
  readonly envId: string;
  /** 每次环境启动、休眠后唤醒、或删后同 ID 重建时单调递增（或新 UUID） */
  readonly runId: string;
  readonly spaceId: SpaceId;
  readonly tabId: string;
  /** 主框架导航提交、同 URL reload、前进后退、页内 hash/history 导航或惰性标签重建时 +1 */
  readonly documentVersion: number;
  /** 当检查器显式锁定子帧时附带该 OOPIF/frame 会话代际；默认主文档可省略 */
  readonly frameScope?: string;
}

export type TargetAbsentReason =
  | 'no-env-selected'
  | 'env-stopped'
  | 'env-starting'
  | 'env-dormant'
  | 'env-error'
  | 'space-has-no-tab'
  | 'tab-sleeping'
  | 'target-destroyed';

export type ResolvedTarget =
  | {
      readonly status: 'present';
      readonly key: PageKey;
      readonly url: string;
      readonly title: string;
      readonly loadState: 'loading' | 'loaded' | 'failed';
      readonly editDirtiness: 'clean' | 'edited' | 'unknown';
    }
  | {
      readonly status: 'absent';
      readonly envId?: string;
      readonly spaceId?: SpaceId;
      readonly reason: TargetAbsentReason;
    };

/** 主进程向工作台输出的权威视图目标投影 */
export interface WorkspaceView {
  readonly layoutMode: 'single' | 'split';
  /** 当前挂载在可见槽位的目标（single 1 项，split 固定左 person 右 agent） */
  readonly visibleSlots: ReadonlyArray<{ slot: 'primary' | 'secondary'; spaceId: SpaceId; target: ResolvedTarget }>;
  /** 顶部主地址栏与导航按钮绑定的目标槽 */
  readonly toolbarTarget: ResolvedTarget;
  /** 当前键盘/输入焦点所在槽 */
  readonly focusedSpace: SpaceId;
  /** Agent 写入与巡检「AI 活跃」默认指向的目标（绝不回退到 Person） */
  readonly agentActiveTarget: ResolvedTarget;
  /** 检查器当前绑定的观察目标（单面跟可见空间；双面默认主栏，允许用户在检查器头显式切换 Person / Agent） */
  readonly inspectorTarget: ResolvedTarget;
}

/** 快照、缩略图等一切跨进程异步采集结果的统一信封 */
export interface CapturedArtifact<TPayload> {
  readonly requestId: string;
  readonly actualKey: PageKey;
  readonly capturedAt: string;
  readonly payload: TPayload;
}
```

- **采集前后双校验**：主进程执行 `snapshot` 或 `captureThumbnail` 时，通过稳定 `tabId` 取同一 `BrowserController`，在读取开始前与组装完成后两次核对 `PageKey`；若与调用方传入的 `expectedKey` 不一致，或采集途中发生了导航换代，直接返回结构化错误 `TARGET_CHANGED`（附最新 `actualKey`），绝不把新 URL 配上旧 AX 树拼成“缝合怪”。
- **失效比刷新优先**：渲染层切空间、切标签、切环境时，本地同步清空或灰化旧快照动作引用；主进程在 `did-start-navigation`、标签销毁、接管切换时立即发轻量 `target:invalidated` 信号，不等 50ms 列表合批。消费者维护单调 `requestSeq`，迟到回包的 `then / catch / finally` 一律不得覆盖新请求的 `loading` 或数据。目标解析本身是**纯读操作**，严禁附带唤醒环境、新建标签、切换可见槽或申请租约等副作用。
- **接管防掉包**：用户在巡检卡片看到画面到点击「接管」之间若 `agentActiveTarget.key` 已变化，主进程拒绝对新页面盲目执行接管，原地提示「目标页面已更新，请确认新页面后再接管」；但**「结束托管」**绑定的是 `(envId, controlSessionId)` 而非页面快照，即使页面无缩略图或正在跳转，人始终能立即制止 Agent。

| 工作台场景 | 展示槽 / 主工具栏绑定 | Agent 写入落点 | 检查器观察目标 | 巡检墙卡片目标 |
|---|---|---|---|---|
| **单面 · 我在前** | `Person` 当前活动标签 | `Agent` 当前有效标签 | `Person` 活动标签 | 「全部」显 `Person`（明示来源）；「AI 活跃/需处理」显 `Agent` |
| **单面 · Agent 在前** | `Agent` 活动标签（持锁/托管期按权限禁用人工写操作） | `Agent` 活动标签 | `Agent` 活动标签（`Person` 标签后台保持不动） | `Agent` 活动标签 |
| **双面并排（Split）** | 左 `Person` 右 `Agent` 同显；主栏绑 `Person`，槽内控件绑各自槽 | 右侧 `Agent` 活动标签 | 默认跟主栏（`Person`），检查器顶栏可显式切 `Agent` 并常驻标签章；移焦点不暗改绑定 | 按筛选意图：Agent 任务卡固定取 `Agent` |
| **人工接管 / 结束 / 交还** | 接管自动聚焦 `Agent` 槽；仅点“结束托管”不强跳 `Person` | 接管瞬间旧会话写锁作废，新写入全部拒绝 | 保留当前目标但同步刷新控制权横幅，撤销旧会话待办动作 | 实时更新控制态徽章（已接管 / 已结束） |
| **无标签 / 睡眠标签 / 休眠 / 启动中** | 对应遮罩说明具体原因与可执行恢复动作 | 必须经显式唤醒就绪且重新获权后才可写 | 返回 `absent(reason)` 或独立折叠历史，**绝不拿 `Person` 填充 `Agent` 空位** | 紧凑状态行或明确标“Agent 暂无打开页面”，定时抓图绝不唤醒它 |

---

### 4.2 生命周期：三条独立正交轴与代际容量账本

**运行体生命周期（`EnvRunPhase`）、标签文档加载状态（`TabLoadState`）、控制权与托管状态（`ControlSummary`）必须正交建模，严禁互相推导。** 为保持外部 CLI / 插件向后兼容，现有顶层 `Environment.status`（`stopped | starting | running | dormant | error`）保留并由内部状态机唯一派生，同时增补 `runtime: EnvironmentRuntimeDetail` 供工作台精确渲染：

```mermaid
stateDiagram-v2
  [*] --> stopped
  stopped --> queued: start() 但槽位暂满且有可等待腾位
  stopped --> starting: start() 原子预留槽位成功 (reserved)
  queued --> starting: 获配预留槽位
  queued --> stopped: 取消 / 等待超时 (CAPACITY_BLOCKED)
  starting --> ready: Session + 双空间 + 首活动标签结果确认 (转 resident + 初始化 lastActiveMonoMs)
  starting --> failed: 初始化抛错 (清理半成品 + 释放 reserved)
  starting --> stopping: 启动中途取消 / stop()
  ready --> hibernating: hibernate() / 自动回收复核通过
  ready --> stopping: stop()
  hibernating --> dormant: 冻结新写 → rememberTabs → 销毁渲染进程 → 释放 resident
  dormant --> queued: wake() 槽位暂满
  dormant --> waking: wake() 原子预留槽位成功 (reserved)
  waking --> ready: 按保存记录恢复空间与活动标签 (转 resident + 初始化 lastActiveMonoMs)
  waking --> failed: 恢复失败 (保留 dormant 恢复记录，允许重试，释放 reserved)
  stopping --> stopped: 销毁完成 + 释放槽位
  failed --> starting: 重试启动 (重新申请预留)
  failed --> waking: 重试唤醒 (自 dormant 失败时)
  stopped --> removed: remove()
  dormant --> removed: remove()
  failed --> removed: remove()
```

```ts
// src/shared/types/environment.ts & src/main/domain/reclaim-policy.ts 核心契约
export type EnvRunPhase =
  | 'stopped'
  | 'queued'
  | 'starting'
  | 'ready'
  | 'hibernating'
  | 'dormant'
  | 'waking'
  | 'stopping'
  | 'failed'
  | 'removed';

export interface EnvironmentRuntimeDetail {
  readonly phase: EnvRunPhase;
  readonly runId: string | null;
  readonly revision: number;
  readonly since: string;
  /** 若失败或来自休眠，标明回退基态以便重试不丢休眠现场 */
  readonly fallbackBase?: 'stopped' | 'dormant';
  readonly failureStage?: 'quota' | 'session' | 'proxy' | 'views' | 'restore';
  readonly reason?: string;
  readonly retryable: boolean;
}

export type ProtectionReason =
  | 'selected-in-ui'
  | 'pinned'
  | 'active-lease'
  | 'managed-session'
  | 'in-flight-command'
  | 'audio-audible'
  | 'page-loading'
  | 'network-recording-or-mock'
  | 'unsaved-edit-dirty'
  | 'unsaved-edit-unknown'
  | 'lifecycle-transitioning'
  | 'missing-activity-baseline';

export interface ReclaimFacts {
  readonly envId: string;
  readonly phase: EnvRunPhase;
  readonly lastActiveMonoMs: number | null;
  readonly idleThresholdMs: number;
  readonly isSelected: boolean;
  readonly isPinned: boolean;
  readonly hasActiveLease: boolean;
  readonly hasManagedSession: boolean;
  readonly inFlightCommands: number;
  readonly isAudible: boolean;
  readonly isAnyActiveTabLoading: boolean;
  readonly hasActiveNetSession: boolean;
  readonly dirtyTabStates: ReadonlyArray<'clean' | 'edited' | 'unknown'>;
}

export interface ReclaimDecision {
  readonly allowed: boolean;
  readonly reasons: ReadonlyArray<ProtectionReason>;
}
```

- **容量账本不变量**：在有限额（`effectiveMaxRunning > 0`）且未发生运行时手动下调上限的稳态下，任意时刻恒成立 **`reservedCount + residentCount <= effectiveMaxRunning`**。同一个环境的 Person + Agent 双空间共享 1 个环境槽位；休眠中的标签不额外占环境槽。所有异步初始化（创建目录、Session、代理握手、WebContentsView）必须在拿到 `reserved` 凭证之后执行，且每步 `await` 返回后校验 `runId` 仍为当前活跃代际。
- **崩溃与重启恢复**：应用退出只落盘环境恢复意图与标签元数据，绝不把内存锁、在途 Promise 或旧槽位写进磁盘；冷启动先建空账本，再按「当前选中 → 已固定 → 其余待恢复」优先级逐个走同一套 `CapacityLedger` 准入，超出部分保持 `dormant` 待命，不谎报“已全部运行”。

---

### 4.3 结构化命令回执与有效配置单源协议

```ts
// src/shared/types/receipt.ts —— 跨 IPC 可序列化判别联合，彻底取代 catch 吞错与自定义 Error 属性丢失
export type CommandReceipt<TValue = void> =
  | {
      readonly kind: 'committed';
      readonly operationId: string;
      readonly revision: number;
      readonly value: TValue;
    }
  | {
      readonly kind: 'rejected';
      readonly operationId: string;
      readonly code: string;
      readonly message: string;
      readonly field?: string;
      readonly recover?: 'edit-input' | 'reselect-group' | 'refresh-target' | 'wait-or-takeover' | 'free-capacity';
    }
  | {
      readonly kind: 'partial';
      readonly operationId: string;
      readonly revision: number;
      readonly committedStage: string;
      readonly failedStage: string;
      readonly code: string;
      readonly message: string;
      readonly partialValue: TValue;
      readonly retryAction?: string;
    }
  | {
      readonly kind: 'unknown';
      readonly operationId: string;
      readonly message: string;
      readonly verifyTargetId?: string;
    }
  | {
      readonly kind: 'cancelled';
      readonly operationId: string;
      readonly dispatched: boolean;
      readonly reason: 'user-cancelled' | 'target-changed' | 'superseded';
    };

// src/shared/types/settings.ts —— 存储值、启动环境变量覆盖与生效值三分离
export type SettingSource = 'default' | 'stored' | 'env-override';

export interface EffectiveSettingEntry<T> {
  readonly storedValue: T;
  readonly effectiveValue: T;
  readonly source: SettingSource;
  readonly envVarName?: 'WARREN_MAX_RUNNING' | 'WARREN_IDLE_MS' | 'WARREN_LEASE_TTL_MS';
  readonly rawEnvValue?: string;
  /** 若环境变量格式非法（如 'abc' 或负数），明示回退原因，不静默篡改用户存储值 */
  readonly invalidOverrideReason?: string;
}
```

- **单点通知原则**：底层 Store 与应用动作函数只返回 `CommandReceipt<T>`（或在纯主进程内部抛类型化领域异常由 IPC 边界统一收口为 `CommandReceipt`），**严禁在下层 helper 里一边 `toast.error` 一边吞掉失败返回 `undefined`**。只有发起用户交互的最外层 UI 事件处理器根据 `receipt.kind` 发出**唯一一条**终态反馈：
  - `committed` → 单条成功提示 + 更新提交基线；
  - `rejected` → 单条错误提示 + **完整保留用户草稿输入**；
  - `partial`（例如「创建并启动」中创建已落库但启动因配额满被拒）→ 明确提示“环境已创建，启动未完成（原因：…）”，主按钮切换为“重试启动”而非再次“创建”；
  - `unknown`（IPC 超时或进程重连）→ 先按 `operationId` 或实体 ID 读回权威状态，严禁自动重放具有外部副作用的页面操作。
- **幂等创建去重表**：在 `warren.db` 新增轻量 `command_dedup (domain TEXT, operation_id TEXT, entity_id TEXT, revision INTEGER, created_at TEXT, PRIMARY KEY (domain, operation_id))`（保留最近 24 小时 / 1,000 条），与环境创建等本地写操作处于**同一 SQLite 写事务**，彻底消除回包丢失或双击导致的幽灵重复写入，且不落盘任何敏感表单原值。

---

<a id="waves"></a>
## 5. 施工顺序、依赖和退出条件（W0 → W5）

每个波次严格遵循**「先锁正向保护线与失败反例 → 小步等价提取结构 → 切换真实契约使反例转绿 → 当波删除废弃旧推断路径」**的节奏。优先级决定止血先后，绝不把 P2 留给无限期的“以后”。前一波退出条件未达成前，不得把半成品当作后一波的地基。

```mermaid
flowchart LR
  W0["W0 可复现基线\n(F23 干净门禁 + 反例固化\n+ F25 权威规范先行止冲突)"]
  W1["W1 可信操作与承诺\n(F19 目标契约 → F02/F03\nF09 回执 → F08; F01/F17/F21)"]
  W2["W2 可信运行与连续性\n(F04 单源配置 → F19 状态机\n→ F07 统一保护 → F06 脏页 → F05 账本)"]
  W3["W3 任务中心与无障碍\n(F18 控制态 → F10 首跑/F11 表单\n→ F12 巡检/F14 键盘; F13 设置搜索)"]
  W4["W4 规模治理与架构收口\n(F16 增量流+虚拟化 → F15 抓图队列\nF20 遥测预算; F19 视图瘦身+拆插件)"]
  W5["W5 离线生态与正式分发\n(F22 官方离线包 → F24 签名/CLI/更新\n→ F25 文档派生校验 → G1–G6 总签)"]

  W0 --> W1 --> W2 --> W3 --> W4 --> W5
```

| 波次 | 严格交付顺序与内部依赖 | 波次强制退出条件（Exit Criteria） |
|---|---|---|
| **W0 可复现基线** | 1. 落地 **F23** 一键干净依赖安装与校验入口（修复缺 Whistle 依赖误走全局 `w2`）<br>2. 把 §1.3 既有正向能力写死为守护测试，并为已复现问题编写能稳定捕获旧错误的自动化反例与隔离 Electron 冒烟底座<br>3. 先执行 **F25** 第一步：在 `AGENTS.md` 移除与现行 7 层/标准圆弧/12 色冲突的逆向指令，防止后续波次开发者改错视觉契约<br>4. 在参考机采集 W0 原始基准（DOM 节点数、IPC 字节、抓图计数） | 全新临时检出目录不靠本机全局包一条命令跑通 `check`；所有实机已复现问题均有红灯反例（静态审阅项有定向契约反例，不伪造虚假复现）；贡献者入口不再自相矛盾 |
| **W1 可信操作** | 1. **目标线**：F19 提取 `TargetResolver` 与 `PageKey` 协议 → **F02** 检查器防串页 → **F03** 巡检卡片图/文/操作同源<br>2. **写入线**：**F09** 落地 `CommandReceipt`、清扫吞错链并改为按 `PageKey` 刷标签 → **F08** 单事务带 `groupId` 创建<br>3. **契约线**（并行）：**F01** 可执行教程与租约报错分流、**F17** 批处理去“原子”化与区间回执、**F21** 账号插件与 Vault 单一口径及投影测试 | 零快照串页、零巡检误接管 Person 页、零保存失败弹成功提示、零分组失效残留记录；中英文首跑命令与 Skill 实机逐行跑通；账号插件 `caller` 投影矩阵全绿 |
| **W2 可信运行** | 1. **F04** 抽出 `resolveEffectiveSettings` 并改为按生效差异派发副作用<br>2. **F19** 落地 `EnvLifecycle` 显式运行状态机与 `runId` 代际校验<br>3. **F07** 启动/唤醒初始化单调时钟活跃基准，收拢单一 `reclaimDecision`<br>4. **F06** 接入隔离内存编辑脏状态追踪、诚实休眠文案与卡片直固<br>5. **F05** 落地 `CapacityLedger` 统一管控并发 `start`、显式/隐式 `wake` 与恢复 | **G3 硬门完整通过**；**全部 10 项 P1（F01–F09、F21）代码与单测/冒烟闭环**；改外观绝不触碰调度器，并发启动与降额严守容量不变量，脏表单不再被静默自动休眠销毁 |
| **W3 任务工作台** | 1. **F18** 在 `LeaseCoordinator` 输出细分 `ControlSummary` 与会话代际防迟到结束<br>2. **F10** 细分 7 态舞台、默认进离线双空间协作沙盘与 CLI 连接自检；**F11** 中文可读短码 ID 生成与实时冲突提示<br>3. **F12** 巡检墙改按紧急度分层与折叠停机行 → **F14** `RadioGroup` 键盘漫游与读屏播报<br>4. **F13** 设置控件级注册表直达高亮与人话文案；开展 2–3 人预试校准文案（预试者不计入 G4 正式样本） | 空库离线即可体验“Agent 执行 → 人观察 → 接管 → 结束”全闭环；50 个同前缀环境一眼定位异常；全流程纯键盘可走通，深浅 8 套皮肤 AA 对比度与 1024×640 / 200% 缩放不破版 |
| **W4 规模与边界** | 1. **F16** 先上线 `WorkspaceStream` 单调版本增量流与单次分组分桶 → **F15** 上线原生窗口可见性与视口交集抓图队列 → **F16** 完成侧栏与巡检网格虚拟滚动<br>2. **F20** 落地遥测每环境三重总预算、增量字节索引与按环境清理<br>3. **F19** 移出页面操作与菜单意图，将 `EnvViewCoordinator` 收缩为纯原生层布局，并完成 `account-manager` 源码分层与单文件确定性打包 | **G5 性能与后台零无效工作硬门过线**；影子比对增量投影与全量投影零分歧；架构单向依赖静态门禁生效，旧的四路全拉、散落 `split` 空间猜测与 2,028 行单文件大泥球彻底退场 |
| **W5 安装与分发** | 1. **F22** 构建期随包打入官方双插件离线 `.tgz` 制品与任务目录卡片（预览、离线安装、回滚、分级卸载）<br>2. **F24** 走通 Apple Silicon Developer ID 签名公证、`ELECTRON_RUN_AS_NODE` 独立 CLI 安装器与版本协商、流式限内存可取消更新器，重写 `RELEASE.md`<br>3. **F25** 完成层序/色键/CLI 帮助/设置项同源生成校验与 `HANDOFF.md` 首页瘦身归档<br>4. 在**正式可分发候选包**上完整执行 **G1–G6**（含 12+2 真人样本 G4 与全新 macOS 账户 G6）及卓越项 **X1–X5**，双人签署 §9 验收表 | 同一不可变候选包通过全部 25 项 F、6 道硬门 G1–G6 与全量保护线复核，阻断项清零，正式签署 ≥ 90 分验收单；任何一项缺证则严格留在开发预览渠道，绝不带病升正式版 |

> **贯穿纪律**：凡改动目录职责、RPC/CLI 签名、SQLite 表结构、权限门或运行方式的切片，必须在同一提交同步更新 [`docs/HANDOFF.md`](HANDOFF.md) 顶部「当前状态」与跨进程类型检查（`npm run typecheck`）；W5 是终局反向核验与历史归档，绝不是留到最后才补文档。

---

## 6. 二十五张施工卡（F01 – F25）

> **阅读与验收约定**：每张卡的「验收标准」均为判 `PASS` 的**强制充分必要条件**。所有负例断言不仅要验证返回码或错误文案，更要验证**不应发生的副作用确实为零**（数据库零脏行、原页面零误刷新、旧持有者锁零变动、不可见窗口零 `capturePage` 调用）。列出的文件与符号为首要切入点，所有跨进程契约统一落入 `src/shared/types/`，preload 仅做零逻辑桥接。

---

<a id="f01"></a>
### F01 · P1 · 上手与 CLI｜官方第一条流程就把用户自己锁在外面

- **现状与根因**（实机复现，`extra.log:14–21`；基线入口：[README.zh-CN.md:265](../README.zh-CN.md#L265)、[README.md:265](../README.md#L265)、[skills/warren/SKILL.md:27](../skills/warren/SKILL.md#L27)、[bin/rpc-client.mjs:126](../bin/rpc-client.mjs#L126)、[lease-coordinator.ts:484](../src/main/env/lease-coordinator.ts#L484)）：
  中英文 README 与内置 Skill 的「快速开始」先教用户显式执行 `warren env acquire <env>`，紧接着执行未带 `--lease` 的 `warren browser open <env> ... --read`。而 CLI 的 `withLease()` 在未收到 `--lease` 时会自动申请新租约，立即与上一步未释放的显式租约冲突并抛出 `ENV_BUSY`，且错误提示还反过来建议用户再次执行 `warren env acquire`，形成死锁误导。问题出在**教程混用了两种互斥租约模式**以及**冲突提示缺乏上下文区分**，单写者互斥机制本身是正确的，绝不放宽。

- **具体改造方案**：
  1. **单一可执行示例源（Single Executable Quickstart）**：新增 `docs/examples/quickstart-manifest.json`（或同源生成脚本），统一驱动中英文 `README`、`skills/warren/SKILL.md`、`warren://newtab` 欢迎页与 `warren help`。默认「30 秒快速开始」**只教自动租约闭环**：使用独立临时环境 ID 与确定性本地页面（`warren://newtab` 或本地夹具 URL），按序执行 `env create` → `env start` → `browser open <env> <url> --read` → `browser snapshot <env> -i` → 任务收尾 `env finish <env>`。当环境审批模式需要人工确认时，CLI 标准错误流清晰提示「请在 Warren 窗口顶部横幅或巡检墙点击批准（拒绝后将立即退出）」。
  2. **显式长租约独立成节**：将 `env acquire` 移至「进阶：多步独占长事务」专节，强制展示如何捕获 `acquire --json` 返回的 `leaseId`，在后续每条写命令（含 `browser click/fill`、`batch`、`exec`）显式透传 `--lease=<leaseId>`、长耗时前 `env renew`、结束时 `env release --lease=<leaseId>`。明确区分两类生命周期语义：**自动租约**在单命令返回时释放瞬时写锁但保留无闪烁托管会话（直至 `env finish`）；**显式 `release`** 默认归还写锁并结束本次独占段落，严禁二者混写。删除快速开始里依赖外网 `example.com` 或盲点固定 `@1` 的脆弱示例。
  3. **`ENV_BUSY` 诊断提示精确分流**：在 `src/main/env/lease-coordinator.ts` 与 `bin/rpc-client.mjs` 细化冲突回执元数据（不泄露租约密钥本身）：
     - 若当前环境存在未过期的**显式手动租约**且本次请求未传 `--lease`：提示「该环境当前由显式租约持有（持有方标签：`<holderLabel>`，剩余 `<ttl>s`）。若正是你本人/本脚本刚才 `acquire` 的锁，请传入 `--lease=<leaseId>` 或先 `env release`；若是其他 Agent 正在操作，请等待其完成或在桌面端核对，切勿盲目抢锁」。
     - 区分「写锁被占用（`ENV_BUSY`）」「人工已接管（`HUMAN_TAKEOVER_ACTIVE`）」「所持 `--lease` 已过期或失效（`LEASE_EXPIRED`）」「等待审批超时（`APPROVAL_TIMEOUT`）」四类错误码与修复指引，绝不笼统提示“请再运行 `env acquire`”。

- **完成与验收标准**：
  - 自动化契约测试从 `README.zh-CN.md`、`README.md`、`skills/warren/SKILL.md` 及实际合成落盘的 Skill 文件中直接正则提取 Quickstart 与显式租约代码块，在隔离环境与断网条件下逐行真实执行：自动租约链与显式租约链退出码均为 `0`、页面标题符合预期、收尾后 `lease.owner === 'none'` 且托管护盾已释放。
  - 负例验证：显式 `acquire` 后故意漏传 `--lease` 调 `browser open`，确定性返回 `ENV_BUSY`（退出码非 `0`），提示包含传 `--lease` 与排查指引（不再诱导二次 `acquire`），页面未发生导航，原显式租约剩余有效性与后续带 `--lease` 调用不受破坏；另一独立调用方持锁时不会误认成自己。关联硬门：**G1**。

---

<a id="f02"></a>
### F02 · P1 · 功能正确性·检查器｜页面换成了 Agent，快照还停在「我的」

- **现状与根因**（实机复现，`extra.log:22–29`，图 `13–15`；基线入口：[telemetry-store.ts:190](../src/renderer/state/telemetry-store.ts#L190)、[App.tsx:616](../src/renderer/app/App.tsx#L616)、[environment-inspector.tsx:328](../src/renderer/features/environments/environment-inspector.tsx#L328)、[ipc-routes.ts:219](../src/main/ipc-routes.ts#L219)）：
  先在 `Person` 空间（`/person`）读取 AX 快照，再切换到同一环境的 `Agent` 空间（`/agent`）：顶部地址栏已变成 `/agent`，下方检查器却仍挂着「我的页面 · 2 个节点 · `/person`」，直到人工点刷新才纠正。根因有二：一是 `telemetry-store.ts` 仅在 `selectedEnvId` 或环境运行态变化时清空快照，异步回包也只核对 `envId`，对 `spaceId / tabId / documentVersion` 完全失明；二是主进程 `browser:snapshot` 分步读取 URL、标题与快照树，异步间隔内换页会产生错配且无代际校验。

- **具体改造方案**：
  1. **标签文档代际源头建账**：在 [`src/main/tabs.ts`](../src/main/tabs.ts#L837) 为每个标签维护单调递增的 `documentVersion`（主框架 `did-navigate`、`did-navigate-in-page`、同 URL `reload` 提交、崩溃重建、休眠唤醒重建均 `+1`），并在 `did-start-navigation` 时标记导航进行中并发出轻量 `target:invalidated` 事件；导航失败后重新确认当前存活文档，绝不复活导航前的可交互 `@ref`。
  2. **快照 IPC 升级为 `PageKey` 双端校验**：将 `browser:snapshot`（`src/main/ipc-routes.ts` → `preload.ts` → `src/shared/types/`）签名为接收 `{ expectedKey: PageKey, requestId: string }`、返回 `CommandReceipt<CapturedArtifact<InspectorSnapshotPayload>>`。主进程按 `expectedKey.tabId` 锁定具体标签控制器（不再隐式取“当前激活空间”），在采集前与采集后两次校验 `actualKey === expectedKey`，不一致直接返回 `TARGET_CHANGED`。
  3. **检查器状态机与真实目标文案**：`telemetry-store.ts` 以完整 `PageKey` + 单调 `requestSeq` 管理快照生命周期。`WorkspaceView.inspectorTarget` 一旦变化（同环境切 `Person ↔ Agent`、同空间切标签、当前标签导航或重载），**同步清空当前可操作节点树与旧错误**（若需保留对照，仅放入明确折叠、带删除线时间戳且禁用一切动作的「上一页历史记录」抽屉），空态明确区分「尚未采集 / 采集中 / 页面已更新，点击重新采集 / 当前空间无活动标签」。检查器头部常驻徽章显示真实来源（如 `Agent 空间 · 标签 #2 · 采集于 14:02:09`），原硬编码文案「刷新 Agent 快照」改为按当前 `inspectorTarget` 动态显示「刷新当前页快照（我的 / Agent）」。Console / Network 页签若按全环境聚合，顶栏显式标注「范围：当前环境全部标签（支持按空间/标签筛选）」，绝不伪装成当前单页专属日志。

- **完成与验收标准**：
  - 在 `tests/ui/inspector-dock.test.tsx` 与隔离 Electron 实机冒烟中完整覆盖 8 类切换：同环境 `Person → Agent`、同空间 `Tab1 → Tab2`、普通跨页导航、同 URL 刷新、页内 `#hash` / `pushState` 导航、标签关闭重建、休眠后唤醒、`A → B → A` 快速往返。
  - 乱序竞态注入：用受控延迟让旧目标 `A` 的快照请求在切到 `B` 之后才返回（分别覆盖迟到成功与迟到报错，同时 `B` 请求仍在 `loading` 或已完成）。断言：旧树冒充当前页次数 `= 0`、`B` 的 `loading` 不被 `A` 的 `finally` 提前抹掉、旧 `@ref` 可触发操作次数 `= 0`，全程无需用户靠“手动刷新”纠偏。关联硬门：**G2**。

---

<a id="f03"></a>
### F03 · P1 · 人机协作·巡检｜「AI 活跃」筛的是环境，显示的却可能是人的页面

- **现状与根因**（实机复现，`walk.log:61–68`，图 `11-fleet-agent.png`；基线入口：[view-coordinator.ts:824](../src/main/env/view-coordinator.ts#L824)、[environments.ts:671](../src/main/environments.ts#L671)、[environment-fleet-wall.tsx:154](../src/renderer/features/environments/environment-fleet-wall.tsx#L154)）：
  `Person` 空间停在 `/person`，`Agent` 空间打开了 `/agent` 且处于 `thinking` 托管态。用户在巡检墙切换到「AI 活跃」筛选，卡片一边展示 Agent 调用方标签与「接管」主按钮，一边却抓出了 `Person` 空间的画面并写着「我的页面 `/person`」；且抓图失败时还会静默沿用旧图不标过期。根因是 `captureThumbnails(ids)` 无视巡检卡片的业务意图，一律按当前显示的 `spaces.active` 抓图，把“筛选哪些环境”和“观察该环境的哪一页”混为一谈。

- **具体改造方案**：
  1. **按业务意图绑定单一卡片目标**：将缩略图请求契约升级为 `PreviewRequest { expectedKey: PageKey, purpose: 'agent-task' | 'workspace-current', requestId: string }`。
     - 在「需人工处理」「AI 活跃 / Agent 操作中」分组或筛选下，卡片目标**强制锁定为该环境的 `agentActiveTarget`**。若 Agent 空间当前无标签、标签正处于睡眠或无法截图，明确展示结构化占位（如「Agent 空间暂无活动标签」或「页面休眠中」），**严禁回退抓取 `Person` 空间画面充数**。
     - 在「全部 / 运行空闲」视图下，若卡片展示的是 `Person` 空间，角标醒目标注「我的空间」且主按钮只能是「进入我的空间」（若同时存在活跃 Agent 会话，另给次级入口「查看 Agent 页」，绝不允许在 `Person` 缩略图旁直接摆放一键「接管 Agent」按钮）。
  2. **图、文、新鲜度与动作四同源**：卡片的卡头空间章、缩略图、页面标题、脱敏 URL、采集时间与点击「查看 / 接管」的目标参数，全部取自同一份 `CapturedArtifact` 与权威目标投影，彻底废除混读顶层 `env.title / env.currentUrl` 的做法。记录 `lastCapturedAt` 与 `consecutiveFailures`：单次抓图失败且 `PageKey` 未变时立即打上「画面未更新（上次采集于 `<time>`）」黄标；目标 `PageKey` 一旦变化立即清空旧图；连续失败 ≥ 2 次展示失败原因与手动重试按钮。
  3. **查看、接管与结束三动作解耦**：
     - 「查看」：切换到该环境并定位到卡片所展示的精确 `(spaceId, tabId)`（单面切到该 Space，双面聚焦该槽而不破坏另一槽），**不抢夺写锁、不改变托管状态**；
     - 「接管」：携带卡片当前展示的 `expectedKey` 与 `controlSessionId` 请求主进程；若页面已换代则中止并提示先确认新画面（见 §4.1），校验通过后原子撤销 Agent 写锁并聚焦 Agent 槽；
     - 「结束托管」：按 `(envId, controlSessionId)` 直接终止托管会话，不依赖缩略图是否抓取成功。后台抓图本身严禁触发 `select`、`activate` 或唤醒睡眠标签。

- **完成与验收标准**：
  - 同一环境内 `Person` 打开纯红底 `/person` 页、`Agent` 打开纯蓝底 `/agent` 页（标题与可读 DOM 均互异），覆盖单面（我在前 / Agent 在前）与双面两种布局、「全部」与「AI 活跃/需处理」筛选、Agent 无标签态、点击前瞬间 Agent 切标签、以及连续两次抓图失败注入。
  - 同时校验缩略图像素采样/回执 `actualKey`、卡片 DOM 标题/URL/空间徽章、点击「查看/接管」后进入的实际 Space 与焦点标签、以及写锁变更：跨空间错图、错进、错接管次数全部 `= 0`；连续两次抓图失败必现过期标识。关联硬门：**G2**。

---

<a id="f04"></a>
### F04 · P1 · 配置一致性｜换个主题，运行上限就不再听环境变量的

- **现状与根因**（实机对照，`third.log:32,50–59`；基线入口：[ipc-routes.ts:149](../src/main/ipc-routes.ts#L149)、[main.ts:535](../src/main/main.ts#L535)、[environments.ts:601](../src/main/environments.ts#L601)、[domain/approval.ts:262](../src/main/domain/approval.ts#L262)）：
  数据库存储 `maxRunningEnvironments = 8`，启动环境变量设 `WARREN_MAX_RUNNING=2`。首次依次启动 3 个后台环境时严格遵守上限（2 个 `running`、1 个被回收为 `dormant`）；随后用户仅在设置页切换为浅色主题，再次依次启动同 3 个环境，3 个竟全部保持 `running`，而 UI 覆盖查询接口 `settings:env-overrides` 依然声称当前生效上限是 `2`！根因是 `main.ts` 启动时传了 `{ respectEnvOverrides: true }`，而 `ipc-routes.ts` 处理 `settings:set` 保存任意配置（哪怕只是改皮肤）时，把整份 SQLite 存储配置无差别重放进 `manager.applySettings(saved)`，直接冲掉了环境变量覆盖；同类的 `WARREN_IDLE_MS` 与 `WARREN_LEASE_TTL_MS` 分支也存在相同架构隐患。

- **具体改造方案**：
  1. **提炼唯一纯函数 `resolveEffectiveSettings`**：在 `src/main/domain/effective-settings.ts`（基于 `domain/approval.ts` 现有默认值与清洗逻辑）统一接收 `(defaults, storedSettings, startupEnvSnapshot)`，`startupEnvSnapshot` 在进程启动入口一次性冻结读取，彻底删除 `lifecycle.ts`、`lease-coordinator.ts`、`main.ts` 各处散落直读 `process.env.WARREN_*` 的代码。逐键输出 `{ storedValue, effectiveValue, source, envVarName, invalidOverrideReason }`：
     - `WARREN_MAX_RUNNING`：合法非负整数（`0` 表示不限制，严禁用 `!val` 把 `0` 误判为空；存储层滑块上限保持 `32`，若环境变量显式给更大合法整数则在解析与执行层统一认同一上界，不二次截断）；空串、非数字、负数标记 `invalidOverrideReason` 并回退到 `storedValue`。
     - `WARREN_IDLE_MS`：内部运行时统一以**毫秒（`ms`）**为单位（`0` 表示关闭自动闲置休眠；分钟仅作 UI 表单展示换算，确保 `45000` 这类非整分钟测试/调试覆盖值不被 `Math.round/ceil` 篡改成 1 分钟）。
     - `WARREN_LEASE_TTL_MS`：按 `[30_000, 600_000]` 毫秒区间校验生效；新值作用于下一次发放或 `renew`，不横刀截断正在执行中的合法已持锁操作。
  2. **按生效值差异（Effective Diff）派发副作用**：`settings:set` 先在单版本串行队列内校验并落盘用户修改的 `storedSettings`，随后计算 `prevResolved` 与 `nextResolved` 的 **`effectiveValue` 差异集**。
     - 仅修改 `skinId / colorMode / customPalette` 时，只触发主窗口与独立浮层皮肤广播，**资源调度器、闲置计时器、租约协调器、更新轮询器的重配置调用次数必须严格为 `0`**。
     - 设置页中被环境变量锁定的控件以只读/锁定态展示**真实 `effectiveValue`**、覆盖变量名（如 `由启动环境变量 WARREN_MAX_RUNNING=2 锁定，存储值 8 将在移除该变量后生效`）与非法变量告警。若落盘成功但某个运行时子系统应用失败，返回 `CommandReceipt` 的 `partial` 状态并提示重试，绝不让 UI 显示值与调度器内部值分叉。

- **完成与验收标准**：
  - 单测与实机对照覆盖：无环境变量、单变量覆盖、三项同时覆盖、`=0`（关闭上限/闲置）、非法字符串/负数、非整分钟毫秒值（如 `WARREN_IDLE_MS=45000`）、并发修改设置与跨重启。
  - 精确复现原故障链：`WARREN_MAX_RUNNING=2` + 存储 `8` 启动 → 依次更改深浅主题、自定义色板、审批策略、插件开关、更新检查频率 → 每次修改后核对设置 UI、诊断接口、调度器内部阈值与实际启动 3 个后台环境的回收结果：前后始终稳定 `2` 个运行、`1` 个休眠；改外观时生命周期与租约重配回调计数 `= 0`。关联硬门：**G3**。

---

<a id="f05"></a>
### F05 · P1 · 并发与资源治理｜串行能守住的上限，并发一来就失效

- **现状与根因**（实机对照，`third.log:32,49`；基线入口：[lifecycle.ts:388–415](../src/main/env/lifecycle.ts#L388)、[lifecycle.ts:587–604](../src/main/env/lifecycle.ts#L587)、[domain/environment.ts:289](../src/main/domain/environment.ts#L289)、[rpc/registry.ts:121](../src/main/rpc/registry.ts#L121)）：
  在同一隔离实例（上限为 `2`、无选中/固定/持锁保护）并发调用 `Promise.all` 启动 4 个不同后台环境，完成后 4 个竟全部处于 `running`！根因是 `#starting` Map 仅按同一 `envId` 去重，而 `evictFor()` 发生在异步准备（目录、Session、视图创建）之前，且只统计已建好 `spaces` 的存量环境——4 个并发请求在 `t=0` 同时看到存量 `0 < 2`，全部免回收放行，异步完成后直接击穿配额。

- **具体改造方案**：
  1. **建立代际容量账本 `CapacityLedger`**：在 `src/main/env/capacity-ledger.ts` 中维护每个活跃 `(envId, runId)` 的唯一槽位状态：`reserved`（已获准入、正在异步初始化或唤醒）或 `resident`（已 `ready` 驻留，含正在 `hibernating/stopping` 尚未完全释放渲染进程者）。两者严格互斥；当 `effectiveMax > 0` 时，准入临界区恒守不变量 **`reserved + resident <= effectiveMax`**。
  2. **只串行化微秒级准入决策，不串行化页面加载**：引入跨环境准入互斥队列（Admission Mutex）。当新环境请求进入池时，在临界区内执行：
     - 若同 `envId` 已有活跃 `reserved/resident`，直接复用或合并到同代 Promise，不双占名额；
     - 若 `reserved + resident < effectiveMax`，立即登记 `reserved(envId, runId)` 并退出临界区，并行开展 Session / 视图创建与首屏加载；
     - 若槽位已满，调用单一保护规则（F07 `reclaimDecision`）挑选可回收 `resident` 并等待其彻底释放槽位后原子转为新请求的 `reserved`；
     - 若当前满槽是因为存在其他正在启动/回收中的在途项，进入带 `AbortSignal` 与超时上限（默认 `min(5000ms, callerRemainingBudget)`）的 FIFO 等待队列；若所有槽位均被强保护环境（如全部 `pinned` 或持锁）占据且无在途释放可能，**立即失败返回结构化错误 `CAPACITY_BLOCKED`**（附带当前占用数与各保护原因统计，绝不静默超额或偷停受保护环境）。
  3. **收口全部显式与隐式进池路径**：全面清查 `env.start`、`env.wake`、`env.select`（若带自动唤醒）、崩溃恢复、插件 API 以及 [`src/main/rpc/registry.ts:121`](../src/main/rpc/registry.ts#L121) 的 `dispatchRpc` 自动唤醒路径。保留同步场景所需的原子 `tryReserve` 快路径（无槽位时干净抛 `CAPACITY_BLOCKED` 终止后续 RPC handler，绝不把未决 Promise 当真值放行），并审计只读/管理类 RPC（如 `env.list`、`env.status`、`env.finish`、缩略图探测），确保**不需要渲染进程的操作绝不触发隐式 `wake`**。
  4. **异常、取消与动态降额全闭环**：`try / finally` 严格按 `(envId, runId)` 幂等释放 `reserved`（迟到的旧代 `finally` 不得误删同 ID 新建代际的槽位），初始化半途抛错先销毁已建半成品视图/Session 再退槽。当用户或配置将上限从 `4` 动态调低到 `2` 时：先取消尚未物化的排队/可撤销预留，再按 F07 尝试安全回收；若因受保护暂时仍剩 `3` 个，标记为 `over-capacity-protected` 并冻结一切新准入直到回落至 `<= 2`，既不强杀用户正在编辑的页面，也不允许继续雪上加霜。

- **完成与验收标准**：
  - 使用可控 Promise 栅栏（Barrier）卡住初始化、回收销毁与取消点，跑 100 轮确定性并发交错测试：覆盖上限 2 并发启 4、同 ID 并发 `start + wake`、混合唤醒与启动、启动中途 `stop/remove`、初始化抛错、动态从 4 降额至 2、2 槽全 `pinned` 时第 3 个请求、`effectiveMax = 0` 不限额。断言：无保护夹具下峰值 `reserved + resident <= 2`，终态恰好 2 个 `running`、其余状态与各自回执 100% 一致，结束时 `reserved == 0` 且等待队列为 `0`，零孤儿 `WebContentsView`。
  - 在隔离 Electron 实机重跑 `verify/third.cjs` 并发 4 环境场景，实测稳定运行数严格为 `2`。关联硬门：**G3**。

---

<a id="f06"></a>
### F06 · P1 · 休眠与工作连续性｜保住了标签，不等于保住了用户的工作

- **现状与根因**（实机复现，`fourth.log:19,38–48`；基线入口：[lifecycle.ts:485,626](../src/main/env/lifecycle.ts#L485)、[memory-policy-form.tsx:285](../src/renderer/features/settings/memory-policy-form.tsx#L285)、[stage-overlays.tsx:122](../src/renderer/features/environments/stage-overlays.tsx#L122)）：
  用户在本地表单文本框填入未提交草稿 `project-draft`，切走后在巡检墙休眠该环境再唤醒：URL 和输入框元素恢复了，但草稿已丢失。`rememberTabs()` 本质上只序列化标签 URL 与激活态并在唤醒时销毁后重新加载页面，但 UI 与设置文案一味宣传「保留登录态与标签、秒级唤醒」，隐瞒了页面重载导致未提交输入和内存态丢失的真实代价，且对正在编辑的脏页面毫无自动回收拦截，环境卡片上也缺少一键「固定（免自动休眠）」入口。

- **具体改造方案**：
  1. **诚实一致的恢复边界文案与卡片直固**：全面统一内存设置页、休眠舞台遮罩、巡检卡片提示、右键菜单与 CLI `env hibernate --help` 文案：「休眠会释放浏览器内存，**保留登录 Cookie / 本地存储与标签网址**；唤醒时**页面会重新加载，未提交的表单输入、弹窗、文件选择与网页临时状态可能丢失**。」删除无条件“无损/秒级”表述。在巡检墙卡片头、侧栏环境右键菜单及舞台顶栏直接提供「固定环境（免自动休眠）」开关，底层双向同步现有 `pinnedEnvironmentIds` 配置并即时反馈。
  2. **零隐私采集的隔离编辑脏状态探针（`clean | edited | unknown`）**：在环境页受隔离的 preload / 生命周期层监听用户与自动化编辑信号（`input`、`change`、`paste`、`drop`、`compositionend`、`contenteditable` 变更，以及主进程 `form-actions` / `fillSecret` 成功写入事件），加上页面自身的 `beforeunload` 拦截注册信号。
     - **严守安全与隐私红线**：探针**只向主进程上报 `{ tabId, documentVersion, dirtiness: 'edited' }`** 布尔/枚举跃迁（同文档节流合并，只上报首次跃迁），**严禁读取或传输任何 DOM 字段名、`value`、按键字符或 HTML 快照**，且绝不向网页 `window` 暴露全局属性。
     - 对跨源 OOPIF 未覆盖帧、探针未就绪或崩溃前未知页，保守标记为 `unknown`。注意表单触发 `submit` 事件并不等于服务端保存成功——仅当主框架完成确定性新文档导航并稳定加载、标签被用户主动关闭、或用户显式确认放弃未保存更改时，才归零为 `clean`。
  3. **自动回收硬跳过 + 手动休眠知情确认**：
     - **所有自动与批量回收入口**（定时闲置、LRU 腾位、内存压力、一键休眠全部后台环境、单标签自动睡眠）遇到含 `edited` 或 `unknown` 标签的环境时一律视为受保护并跳过（接入 F07 `reclaimDecision`）。
     - **人工单项手动休眠**：当目标环境含 `edited / unknown` 标签时，弹出明确确认框列出涉及空间与标签数（如「该环境有 1 个标签存在未提交编辑，休眠后页面重载可能丢失草稿」），默认焦点在「暂不休眠」，提供「设为固定免休眠」与「仍要休眠（放弃未保存内容）」；确认令牌绑定 `(envId, runId, maxDocumentEditSeq)`，若弹窗期间页面又产生新编辑则必须重新确认。CLI 执行 `warren env hibernate <id>` 遇脏页默认拒绝并返回 `ENV_HAS_UNSAVED_EDITS`，仅显式传 `--discard-unsaved` 才放行。唤醒中途若出错，保留原 `dormant` 标签快照供重试，绝不覆写成空标签表。

- **完成与验收标准**：
  - 本地表单夹具覆盖：`Person` 与 `Agent` 各自输入/粘贴/中文输入法输入、Agent `fill` 写入、提交被拦截/500 失败、跨源 `iframe` 编辑、探针故障降级 `unknown`。
  - 验证：自动闲置/LRU/批量休眠对上述脏页销毁次数 `= 0`；人工点休眠选「暂不休眠」后页面与原草稿 `project-draft` 毫发无损；勾选卡片「固定」后跨重启持续免回收；人工确认放弃或 CLI 显式 `--discard-unsaved` 后，Cookie/localStorage、URL 与活动标签正确恢复且提示与事实完全相符。
  - 隐私审计测试：在输入框填入唯一金丝雀令牌 `CANARY_[REDACTED]_DRAFT`，全文扫描 IPC 载荷、SQLite `warren.db`、日志文件与事件流，命中次数必须严格为 `0`。关联硬门：**G3、G4**。

---

<a id="f07"></a>
### F07 · P1 · 生命周期与测试设计｜刚启动就被判闲置，忙碌保护又分两套

- **现状与根因**（受控时钟验证，`idle.log:1–2`，`tests/env-coordinators.test.ts:655`；基线入口：[lifecycle.ts:513–523,560,587–610](../src/main/env/lifecycle.ts#L560)）：
  直接用仓库测试替身配合受控时钟运行 `EnvLifecycle` 暴露两处底层漏洞：① `headed=false` 后台启动环境且外部未额外手调 `touch()` 时，`lastActiveAt` 保持初始值 `0`；设闲置阈值 60 秒，时钟仅推进 30 秒触发扫描，因 `now - 0 > 60_000` 当场被误判闲置休眠！而现有单测每次 `start()` 后都人工补了一句 `lifecycle.touch(id)`，生生掩盖了生产 bug。② 另一用例中 `protectionReasonOf(id)` 明明返回 `busy`，启动第 3 个环境触发 `evictFor`（LRU）时却绕过该保护将其休眠，因为闲置扫描、内存压力和 LRU 各自写了一套残缺不同的过滤条件。

- **具体改造方案**：
  1. **生命周期内建单调时钟活跃基准**：向 `EnvLifecycle` 注入单调时钟 `monoNow(): number`（默认 `performance.now()`，墙钟 `Date.now()` 仅用于 UI 展示“几分钟前”以防系统 NTP 校时回拨误判）。在 `#startImpl` 进入 `ready` 和 `wake` 恢复完成的收尾处，**由 `EnvLifecycle` 内部强制写入 `lastActiveMonoMs = monoNow()`**。若异常情况下某实例缺失该基准（`null`），视为 `missing-activity-baseline` 暂不可回收，**严禁按 `0` 计算差值**。仅真实用户交互、页面导航与有效 Agent 动作才调用 `touch()` 刷新活跃时刻；后台 `env.list`、缩略图抓图、遥测轮询严禁刷新活跃时间（否则后台环境永远无法正常闲置休眠）。
  2. **全局唯一保护纯函数 `reclaimDecision`**：在 `src/main/domain/reclaim-policy.ts` 实现无副作用纯函数 `reclaimDecision(facts: ReclaimFacts, scope: 'env' | 'tab', trigger: 'idle' | 'lru' | 'memory-pressure' | 'manual-bulk')`（契约见 §4.2），一次性汇总**全部**保护原因：UI 当前选中、用户已固定（`pinned`）、持有活跃写锁（`active-lease`）、存在活跃托管会话（`managed-session`）、存在在途 RPC/浏览器命令（`in-flight-command`）、音频正在发声（`audio-audible`）、活动标签正在加载（`page-loading`）、网络录制/HAR/Mock 会话活跃（`network-recording-or-mock`）、存在未保存编辑风险（`unsaved-edit-dirty` / `unsaved-edit-unknown`，见 F06）、正处于生命周期迁移中。
     - 标签级睡眠 `sleepIdleTabs` 也走同一纯函数，严禁在环境级因保护不可休眠时“曲线救国”去销毁该环境正被 Agent 操作或带脏表单的活动标签。
  3. **选人与销毁前二次复核（Double-Check Before Destroy）**：`pickDormantCandidates` 与 `pickLruEvictions` 只对 `reclaimDecision(...).allowed === true` 的环境按 `(lastActiveMonoMs ASC, envId ASC)` 稳定排序。`MemoryMonitor`、定时闲置扫描、`CapacityLedger` 的 LRU 腾位、一键休眠后台、以及 `lruEvictAction = 'stop'` 模式，在真正发起异步休眠/停止前的同步切入点**必须二次调用 `reclaimDecision` 复核**（防止选出候选到执行之间刚获得租约或产生输入）。无可回收对象时统一按 F05 返回 `CAPACITY_BLOCKED` 并在内存面板说明具体保护分布，**绝不把“暂时不可安全休眠”偷换降级为强行 `stop` 杀进程**。

- **完成与验收标准**：
  - 删除 `tests/env-coordinators.test.ts` 中所有测试人为代补的初始化 `touch()` 调用；构造模拟启动耗时 `12_000ms`、闲置阈值 `60_000ms` 的受控单调时钟用例：断言 `ready` 后 `+30_000ms`、`+59_999ms` 扫描零休眠，`+60_000ms` 首次允许回收；`WARREN_IDLE_MS=0` 时永不触发闲置回收。
  - 跑完「12 种 `ProtectionReason` × 5 类自动/批量回收入口（闲置、LRU-hibernate、LRU-stop、内存压力、一键后台休眠）」完整笛卡尔矩阵（含候选选出后瞬间变 `busy` 的竞态注入）：受保护环境/标签误休眠与误停止次数严格为 `0`；保护解除后按最久未活跃顺序确定性回收。关联硬门：**G3**。

---

<a id="f08"></a>
### F08 · P1 · 写入一致性·分组｜一次“创建失败”，其实已经写进了数据库

- **现状与根因**（实机复现，`extra.log:47–73`；基线入口：[overlay-dialogs.tsx:157](../src/renderer/app/overlay-dialogs.tsx#L157)、[sidebar-menus.ts:161](../src/renderer/features/environments/sidebar-menus.ts#L161)、[ipc-routes.ts:112](../src/main/ipc-routes.ts#L112)、[store/environments.ts:97–126](../src/main/store/environments.ts#L97)）：
  用户在指定目标分组 `a` 的新建环境弹窗填好 `groupcase`，提交前另一 CLI 删除了分组 `a`。点击创建后 UI 报错 `unknown group a`，但环境 `groupcase` 实际上已经被写进了数据库的“未分组”列表；用户换好分组再点提交，又报 `ID 已存在`！根因是 `overlay-dialogs.tsx` 把一次“在某分组创建环境”拆成了 `env:create` + `group:move-env` 两次独立 IPC 串联执行，而底层 SQLite 仓储 `EnvironmentStore.create()` 明明原生就支持接收并校验 `groupId`。

- **具体改造方案**：
  1. **全链路贯通原子创建输入 `CreateEnvironmentInput`**：在 `src/shared/types/environment.ts` 的创建入参正式纳入可选 `groupId?: string | null` 与幂等 `operationId?: string`，一路打通 `overlay-dialogs.tsx` → `EnvApi.create` → `preload.ts` → `ipc-routes.ts (env:create)` → `EnvironmentManager.create` → `EnvironmentStore.create`，**彻底删除 UI 弹窗创建成功后再调 `moveToGroup` 的拼接逻辑**。同步为 RPC `env.create` 与 CLI `warren env create <id> [--group=<groupId>]` 补齐可选分组参数与帮助说明（`createdBy` 仍由服务端按 IPC/RPC 通道强绑定，禁止客户端伪造）。
  2. **单 SQLite 写事务校验、插入与幂等去重**：在 `src/main/store/environments.ts` 使用单个 `BEGIN IMMEDIATE ... COMMIT` 写事务一次性完成：① `operationId` 幂等表查重（若同操作已提交则直接返回已建实体）；② `envId` 唯一性检查（冲突返 `ENV_EXISTS`）；③ 若 `groupId` 非空则核验分组存在性（不存在则整事务回滚，返结构化 `GROUP_NOT_FOUND`，**绝不静默降级塞进未分组**）；④ 计算组内 `sort_order`、插入 `environments` 表并写入 `command_dedup`。事务提交后仅发出一次增量广播。
  3. **失效原地恢复与「创建并启动」分段回执**：当返回 `GROUP_NOT_FOUND` 时，创建弹窗保持打开、所有已填名称/ID/代理/URL 原封不动，自动刷新分组下拉列表并高亮提示「原选分组已被移除，请改选其他分组或选择“不分组”后重新提交」。若用户点击的是「创建并启动」（F10），主进程或应用层明确按 `CommandReceipt` 的两阶段建模：若创建已提交（`committed`）但紧随其后的 `start` 失败（如 `CAPACITY_BLOCKED`），弹窗切换为已创建成功回执并提供「重试启动 / 先进入已停机工作台」，绝不允许让用户对着已落库的 ID 再跑一次 `create`。

- **完成与验收标准**：
  - 双通道时序测试（UI + CLI 并发）：① `删分组 → 提交创建`：返回 `GROUP_NOT_FOUND`，断言 SQLite `environments` 表新增行数 `= 0`、侧栏未分组新增数 `= 0`、成功事件 `= 0`，用户在原弹窗改选有效分组或“不分组”后用**同一个 `envId`** 一次创建成功；② `提交创建 → 删分组`：环境按既有删组规则平滑归入未分组，不谎报创建失败。
  - 健壮性覆盖：按钮快速连点双击、两 CLI 同 ID 并发创建、SQLite 写事务中途抛错注入、创建已提交但回包超时后同 `operationId` 重试、「创建并启动」中启动配额满失败、以及代理漏协议保留输入正向回归。关联硬门：**G1**。

---

<a id="f09"></a>
### F09 · P1 · 代码质量·失败传播｜保存失败时，最上面那条提示反而说成功

- **现状与根因**（故障注入，`extra.log:39–45`，图 `17-reject.png` + 静态调用链核实；基线入口：[general-panel.tsx:230,349,373](../src/renderer/features/settings/general-panel.tsx#L230)、[environment-store.ts:112](../src/renderer/state/environment-store.ts#L112)、[App.tsx:641–647](../src/renderer/app/App.tsx#L641)）：
  当 `settings:set` IPC 拒绝一次合法的自定义配色导入时，界面竟同时弹出「保存设置失败」和置顶的绿色「已应用自定义配色」！根因是 `general-panel.tsx` 的 `patch()` 在 `catch` 块里弹了错误提示后**吞掉了异常并正常 `resolve(undefined)`**，导致调用方 `void patch(...).then(() => notify('已应用自定义配色'))` 照常走进成功分支。全仓排查发现同类隐患还存在于 `environment-store.ts` 的 `runAction()`（捕获异常返回 `undefined`），而 `App.tsx` 的 `reloadTab(tabId)` 写了 `tabSelect(tabId).then(() => browserReload())`——一旦选标签失败，紧接着就会把**原先正开着的无关标签**强制刷新掉！

- **具体改造方案**：
  1. **全仓清扫“吞错 `catch` + 盲目 `.then`”模式**：按 §4.3 落地 `CommandReceipt<T>`。全面审计并重构 `src/renderer/features/settings/*.tsx`、`src/renderer/state/{environment-store,plugin-store,telemetry-store}.ts`、`src/renderer/app/{App,overlay-dialogs,overlay-command-bar}.tsx` 中所有异步写操作：
     - 可被外层组合的 Store 方法与领域 helper **严禁内部吞错返回 `void / undefined`**，必须返回显式判别结果 `CommandReceipt<T>`（`ok` / `kind === 'committed'` 分支明确）；
     - Toast / 横幅通知统一收敛到最外层用户交互入口，确保**一次用户操作无论成功或失败，全链路最多只发出一条终态通知**，同时对 IPC `Promise.reject` 与返回 `{ kind: 'rejected' }` 走完全相同的失败分支。
  2. **设置编辑草稿版本与回滚一致性**：在 `general-panel.tsx` 与 `memory-policy-form.tsx` 分离 `draftVersion`、`committedVersion` 与 `lastCommittedSnapshot`。自定义色板导入、重置与 300ms 防抖编辑在未收到 `committed` 回执前不得清空用户草稿文本框；若落盘被拒，立即把乐观预览的窗口皮肤回滚至 `lastCommittedSnapshot` 并标记「未保存（点击重试）」，晚到的旧请求回包不得覆盖用户期间新输入的内容；切换离开设置页时若有未落盘脏草稿，显式提示保存或放弃。
  3. **按 `PageKey / (envId, spaceId, tabId)` 原子直刷指定标签**：在主进程新增按明确标签标识执行的 `browser:reload-tab`（传入 `{ envId, spaceId, tabId, expectedDocumentVersion? }`），主进程直接找到该标签的 `WebContents` 校验存在性与控制权后执行 `reload`，**彻底废除渲染层“先发 IPC 切换激活标签，再发无参 IPC 刷新当前标签”的两步竞态拼装**。即便产品交互需要“切过去并刷新”，也由单个主进程命令原子完成：切换失败则零刷新。

- **完成与验收标准**：
  - 故障注入测试覆盖：色板导入拒绝、重置默认设置拒绝、300ms 防抖自动保存拒绝、`tabSelect` 失败/目标标签已关闭时点击标签刷新、导航失败、先发请求后返回（乱序回包）、以及主进程写库成功但广播通知异常。
  - 逐项硬断言：失败场景下成功提示出现次数 `= 0`、错误提示出现次数 `= 1`、用户输入的色板 JSON 草稿未丢失、原生主题与实际已落盘状态一致、无 `unhandledrejection`；指定标签选择失败或已销毁时，**原活动标签与任何其他标签的 `reload` 触发次数严格为 `0`**；正常无故障时切换浅色离开再返回及重启后持久生效。关联硬门：**G1、G3**。

---

<a id="f10"></a>
### F10 · P2 · 产品定位与首次使用｜官网讲人机协作，第一次打开却只教人建一个浏览器

- **现状与根因**（界面走查，`walk.log:2,27–40`，图 `01-empty.png`、`03-saved.png`；基线入口：[stage-overlays.tsx:92](../src/renderer/features/environments/stage-overlays.tsx#L92)、[overlay-dialogs.tsx:19](../src/renderer/app/overlay-dialogs.tsx#L19)、[newtab.ts:82–95](../src/main/newtab.ts#L82)、[session-factory.ts:103](../src/main/env/session-factory.ts#L103)）：
  首次空数据打开应用，左侧栏说「还没有环境」，主舞台又说「还没有选择环境」，顶部却摆满无目标可用的地址栏、浏览器导航按钮和大块内存读数；点新建默认预填外网 `https://example.com`，创建完还停在 `stopped` 等人再点一次启动，结果直接绕过了本来就写有出口信息与 CLI 指引的内置 `warren://newtab`！新用户第一眼只学会了“建一个空容器”，完全没体验到“人机双空间协作与随时接管”。

- **具体改造方案**：
  1. **细分 7 种舞台状态，消除空库噪音**：在 `src/renderer/features/environments/stage-overlays.tsx` 与 `App.tsx` 显式区分 `loading`（首屏水合中）、`load-error`（IPC 读取异常，提供重试，绝不伪装成零环境新手页）、`empty-workspace`（0 环境）、`no-selection`（已有环境但未选中）、`stopped`（展示该环境名称/ID、代理出口摘要、「启动环境」主按钮与「编辑配置」）、`dormant`（展示休眠时间、保留标签数与 F06 重载恢复说明）、`running`。在 `empty-workspace` 与 `no-selection` 下隐藏或收纳无效的页面前进/后退/刷新/快照工具条，侧栏不再重复刷第二句“还没有环境”。
  2. **离线零外网依赖的双空间协作演示沙盘（`warren://newtab` & `warren://demo`）**：
     - 将新建环境表单的 `DEFAULT_START_URL` 从 `'https://example.com'` 改为留空（占位提示「留空默认打开内置协作起始页」），使新环境默认直达每环境 Session 自带的 [`warren://newtab`](../src/main/tabs.ts#L45)（用户显式填写自定义 URL 时照常打开自定义地址）；同时确认 `controller.navigate` 与 CLI `browser open` 允许导航至只读安全的内置 `warren://newtab` 与 `warren://demo` 路由（继续拦截 `file://`、`javascript:` 等危险 scheme）。
     - 空库首屏主舞台只聚焦一句话产品价值（「把浏览器任务放心交给 AI：共享登录态、双空间独立操作、随时一键接管」），给出两个清晰主次入口与普通新建链接：
       - **主按钮「创建并启动协作示例」**（离线可用、无真实账号）：一键创建演示环境并启动，`Person` 空间停在带引导对照卡的起始页，主进程受信演示运行器**调用与外部 CLI 完全一致的 `LeaseCoordinator` + `BrowserController` 标准受权通道**（绝不向网页暴露特权 IPC，也不绕过审批门控——若当前策略需批准则顺带让用户亲手体验一次点击「批准」），在 `Agent` 空间打开本地内置沙盘页 `warren://demo` 完成一次可见、无害的表单整理与标记，引导用户亲手体验「切换到 Agent 观察 → 点击接管并输入 → 结束托管回到我的页面」，支持一键清理演示环境且绝不误删用户自建环境。
       - **次按钮「连接已有 Agent（CLI / Skill）」**：实时自检本机 CLI 可用性、Socket 连通性、协议版本与已合成的 Agent Skill 路径，自动填入当前选中（或刚创建）的环境 ID 生成一键可复制的 F01 标准命令，并提供随时重新打开内置起始页的入口。界面醒目区分「本地内置演示已跑通」与「外部 Agent CLI 已真实连入」，不混淆二者。

- **完成与验收标准**：
  - 断网、零插件、全新空 `WARREN_HOME` 条件下启动应用，点击「创建并启动协作示例」完整走通 `创建 → 启动（含审批交互） → Agent 在 Agent Space 完成可见操作 → 用户观察 → 人工接管输入 → 结束托管 → 一键清理示例` 全链路，`Person` 空间原页面零干扰，全程零外网请求。
  - 「连接已有 Agent」面板在未装 CLI、已装 CLI、版本不匹配三种状态下给出准确诊断，复制出的命令在真实终端对目标环境一次跑通。已有环境时重启、手动填写自定义 `startUrl`、启动遇配额满返回 `partial` 回执（见 F08）均不重复建垃圾环境。
  - 真人新手盲测（不看仓库 README）达标率满足 **G4** 首张任务卡（`>= 11/12` 无提示 5 分钟内独立完成）。关联硬门：**G1、G4**。

---

<a id="f11"></a>
### F11 · P2 · 表单与中文本地化｜“自动生成唯一标识”在常见中文名称下容易撞车

- **现状与根因**（实机复现，`walk.log:4–7`；基线入口：[overlay-dialogs.tsx:100](../src/renderer/app/overlay-dialogs.tsx#L100)、[store/environments.ts:106](../src/main/store/environments.ts#L106)、[shared/validation.ts](../src/shared/validation.ts)）：
  在同一表单依次输入国内高频多账号命名「北京门店01」「上海门店01」，当前 `slugifyEnvId` 剥离非 ASCII 字符后见剩余 `'01'` 非空便直接采用，导致两个截然不同的环境自动生成的 ID 全都是 `01`，用户直到点击提交才收到后端重名报错；同时表单只给名称设了 40 码元限制，手动 ID、代理地址、启动 URL 缺少前后端一致的长度边界。

- **具体改造方案**：
  1. **共享纯函数中文友好 ID 建议器（`suggestEnvironmentId`）**：在 `src/shared/env-id.ts` 集中定义 ID 合法语法与自动建议算法（主进程与渲染层同源复用，路径安全字符集 `[a-z0-9][a-z0-9-_]*` 不变，存量老环境 ID 100% 兼容不迁移）：
     - 先对 `name.trim().normalize('NFKC')` 提取 ASCII 字母数字段；
     - **无损纯 ASCII 分支**：若原名称本身仅含 ASCII 字母/数字/空格/连字符且归一化后长度 `>= 3`、未发生非 ASCII 剥离或超长截断（如 `shop-us-01`），直接保留可读 slug（上限 32 字符）；
     - **含中文 / Emoji / 剥离有损 / 纯数字或过短公共片段分支**（如「北京门店01」「上海门店01」「主力号🔥」）：保留提取到的可读 ASCII 片段（若纯数字如 `01` 则前置 `'env-'` 变为 `env-01`；若无 ASCII 则前置 `'env'`），再拼接基于**完整规范化原名**计算的确定性 6 位小写 Base36/Hex 短摘要（例如 `北京门店01` → `env-01-7k3m9a`，`上海门店01` → `env-01-2p8x4c`），先预留 `-<6位短码>` 空间再裁剪前缀确保总长 `<= 32`。展示名称保持中文原样不变。
  2. **实时冲突检测、一键换名与 IME 组合保护**：表单对照当前已知环境 ID 集合做即时查重；若建议 ID 或手填 ID 已被占用，输入框下方实时提示「标识 `<id>` 已存在」并提供一键按钮「换一个可用标识（自动递增 `-2`、`-3` 后缀并守住长度上限）」。在中文输入法 `compositionstart ~ compositionend` 期间不抢焦点与选区；用户一旦手动编辑过 ID 输入框即锁定为手动模式不再随改名覆写，同时提供小按钮「恢复自动生成」。
  3. **补齐跨进程字段长度与格式契约**：在 `src/shared/validation.ts` 与前端表单同步强校验：环境名称 `<= 40` UTF-16 码元（实时计数提示）；新建手动 ID `1..64` 安全 ASCII 字符（既有合法老 ID 不追杀）；代理 URL `<= 2048` 字符；启动 URL `<= 8192` 字符。超限直接明确报错禁止静默截断，代理报错回显自动脱敏密码段为 `[REDACTED]`。

- **完成与验收标准**：
  - 性质与样例单测（可配合 `property-based-testing`）：覆盖「北京门店01 / 上海门店01」、纯中文（「财务专用」）、纯数字、Emoji 混排、Unicode NFC/NFKD 等价名、40 字同前缀仅尾字不同、同名二次创建递增后缀、手动覆盖后改名保持手填值、空名与路径穿越非法字符（`../`）、各字段超长边界。断言：「北京门店01」与「上海门店01」一次生成互异合法 ID 且可直接创建；所有自动建议 100% 通过后端 `validateEnvironmentId`；存量环境目录路径零变动。关联硬门：**G1、G4**。

---

<a id="f12"></a>
### F12 · P2 · UI 与信息层级｜工作台精致，巡检墙却把最宝贵的位置留给空占位

- **现状与根因**（界面走查，图 `11-fleet-agent.png`、`21-thousand.png`、`23-zoom.png`；基线入口：[environment-fleet-wall.tsx:237,273,366–422](../src/renderer/features/environments/environment-fleet-wall.tsx#L237)）：
  巡检墙在顶栏标题旁和下方筛选胶囊里把「运行 / AI 活跃 / 休眠」统计数字重复印了两遍；大量已停机（`stopped`）或休眠（`dormant`）环境依然占据整块 16:10 大画框只为了画一个首字母和“已停止”；当用户有几十个同前缀环境（如「跨境店铺 01…50」）或在 200% 缩放窄轨下，满屏都是完全一样的首字母大框，真正出错或等待批准的任务反而被淹没在空画框海洋里。

- **具体改造方案**：
  1. **单一任务紧急度分层模型（巡检墙 = 任务调度中心，而非静态截图墙）**：由同一份投影函数一次性计算分组、计数、排序与卡片密度，按四个业务优先级自上而下分配屏幕面积：
     - **第一层 · 需人工处理（最高优先级，醒目大卡 + 原因横幅）**：含等待人工审批控制权、Agent 最近动作报错/硬停止、托管长时间无活动（F18 `>= 5min`）、启动/恢复失败（`error`）、容量受阻或脏页待确认。直接展示具体原因、发生时刻与精确动作（「批准 / 拒绝」「查看并接管」「重试启动阶段」「结束托管」），绝不给无上下文的“重跑整项任务”；问题解决后自动移出该组，不把已翻篇的历史错误永久置顶。
     - **第二层 · Agent 正在操作或等待下一步（标准实时预览卡）**：绑定 F03 `agentActiveTarget`，展示调用方标识、细分控制态（操作中 / 等待下一步）、最近一步动作摘要、上次活跃时间与缩略图新鲜度。
     - **第三层 · 运行中但空闲（紧凑预览卡）**：展示当前活动空间标识、标题与快速进入/固定按钮。
     - **第四层 · 已休眠与已停止（默认折叠为高密度紧凑列表行，告别 16:10 空大框）**：每行单行展示身份标识、代理出口摘要、休眠保存标签数/停机状态及「唤醒 / 启动 / 固定」快捷按钮；分组可展开/折叠，搜索命中折叠区内的环境时自动展开并定位。
  2. **合并重复统计与防误点稳态布局**：删掉标题行重复统计，统一收敛到单行互斥筛选条（F14），每个筛选项清晰标注含义与数量。新状态更新时若用户指针正悬停在某张卡的操作按钮上或键盘焦点位于卡内，保持该卡相对锚点不瞬间跳位换人（防止点击瞬间把“批准 A”顶替成“删除/接管 B”）；点进某个环境查看再返回巡检墙时，完整保留之前的筛选值、滚动位置与焦点卡片。
  3. **同前缀高辨识度卡头**：卡头第一视觉锚点优先呈现**可区分尾号 / 短 ID 章 + 空间徽章 + 状态文字**；超长环境名采用**首尾保留中间省略（Middle Ellipsis，如 `跨境亚马逊店铺…#37`）**而非尾部一刀切，配合双字母/尾号差异化纹章，在 1024×640 窄窗与 200% 缩放下无需鼠标悬停或仅靠颜色即可一眼分辨不同门店。

- **完成与验收标准**：
  - 构造 50 个同长前缀环境（「华东运营门店-编号-001」至 `050`，其中 40 个停机/休眠、8 个运行空闲/正常操作、随机 1 个待人工处理异常、1 个待审批）：在 1280×800、1024×640、200% 缩放及深浅双模式下，首屏无需翻越任何停机空画框即可直接看到异常卡并辨认出精确尾号，进入与返回后筛选和滚动锚点保持不变；顶栏无重复统计，搜索无结果可一键重置。
  - 真人定位计时满足 **G4** 第二张任务卡（`>= 11/12` 在 30 秒内准确定位并说出原因，误接管 `= 0`）。关联硬门：**G2、G4、G5**。

---

<a id="f13"></a>
### F13 · P2 · 信息架构与文案｜屏幕上确实有“更新”，搜索却告诉用户没有

- **现状与根因**（实机复现，`walk.log:42–44`，图 `05-settings.png`、`06-update.png`、`07-agent.png`；基线入口：[settings-page.tsx:181](../src/renderer/features/settings/settings-page.tsx#L181)、[general-panel.tsx:539,673](../src/renderer/features/settings/general-panel.tsx#L539)）：
  设置页「通用与外观」里明明摆着「应用与插件更新」和「检查更新」按钮，但用户在顶部搜索框输入「更新」却显示 `匹配 0 项`！根因是 `settings-page.tsx` 只对人工手写的几个分区级概要关键词做匹配，未挂载子面板内的真实控件标题根本不在索引里；此外主界面充斥着「基础 Token 统一锁定」「停止 300ms 后自动落盘」「控制权审批门控」「Lease 租约时长」等底层实现黑话。

- **具体改造方案**：
  1. **同源设置控件注册表（`SETTINGS_CONTROL_REGISTRY`）**：在 `src/renderer/features/settings/settings-registry.ts` 为每一项真实设置控件声明唯一元数据 `{ id, sectionId, title, aliases, summary, advanced?, availabilityPredicate? }`。各设置子面板（通用、外观、控制权审批、内存与休眠、插件与更新）直接从注册表消费 `title`、`summary` 和 `data-setting-id={id}` 渲染表单项——**渲染与检索同源，从结构上杜绝“屏幕上看得见却搜不到”**。检索支持大小写/空白归一化，按「标题精确命中 → 标题前缀 → 同义词别名（如搜“自动升级/版本”命中“检查更新”，搜“接管/锁/授权”命中控制权策略）→ 描述命中」排序，覆盖尚未挂载的分区与折叠在高级折叠块内的条目（不索引用户输入的敏感值）。
  2. **跨分区自动挂载、展开、滚动与高亮闭环**：用户点击或回车选中搜索结果时：保存搜索前的原分区、滚动偏移与焦点 → 切换到目标 `sectionId` → 若目标位于高级折叠区则自动展开 → 等待 DOM 挂载后 `scrollIntoView({ block: 'center' })` → 将键盘焦点移至该控件并施加短暂视觉高亮环（遵循 `prefers-reduced-motion`）。清空搜索或按 `Escape` 时恢复到搜索前的原分区与滚动位置；整个搜索与跳转过程**零配置写入 IPC、零未保存草稿丢失**。
  3. **去工程师黑话，把用户决策后果放在第一行**：全面改写设置项主文案，先回答「这会改变什么行为、何时生效、有什么代价、是否正被环境变量锁定（接 F04）」：
     - 「控制权审批门控」→ **「允许 AI 何时接管页面操作」**（副文案讲清每次询问 / 首次询问 / 自动允许的边界）；
     - 「Lease 租约时长」→ **「单次操作可保留控制权多久」**（需要了解 RPC `--lease` 参数细节的折叠进次级帮助说明）；
     - 「12 色自定义色板 JSON 导入」折叠进外观分区的「高级自定义色板」展开项，不再与高频主题切换平铺抢视线；去掉“基础 Token 统一锁定”“300ms 自动落盘”等无助于用户决策的内部注释，改为直观的已保存/未保存状态指示。

- **完成与验收标准**：
  - 编写反漂移 UI 单测：逐一切换渲染全部设置分区（含展开高级选项），从真实 DOM 提取所有可见设置项标题 `label / heading`，逐词填入搜索框断言命中数 `>= 1` 且点选后焦点精确落入对应 `[data-setting-id]` 控件（严禁只遍历注册表数组自证）。
  - 实机与单测专项核验「更新」「检查更新」「自动检查」「控制权」「租约」「休眠」「配色」均能从任意其他分区一键直达高亮，清空搜索精确回到原位，全程 `settings:set` 调用次数 `= 0`。真人检索效率满足 **G4** 第四张任务卡（`>= 11/12` 在 20 秒内定位）。关联硬门：**G4**。

---

<a id="f14"></a>
### F14 · P2 · 可访问性与键盘｜有 tab 角色，却没有一套完整的 Tab 键盘交互

- **现状与根因**（实机复现，`third.log:60–62`；基线入口：[environment-fleet-wall.tsx:273](../src/renderer/features/environments/environment-fleet-wall.tsx#L273)、[components/ui/radio-group.tsx](../src/renderer/components/ui/radio-group.tsx)、[tests/skin-contrast.test.ts:95](../tests/skin-contrast.test.ts#L95)）：
  巡检墙筛选条用 4 个普通 `<button role="tab">` 拼在 `role="tablist"` 里手工扮演标签页，但既没有关联 `tabpanel`，也没有实现方向键漫游：实测聚焦「全部」后按 `ArrowRight`，渲染层收到了按键事件，焦点和选中值却原地不动仍停在 `fleet-filter-all`。挂了 ARIA 角色却不兑现键盘契约，对键盘和读屏用户而言比不挂角色更具误导性。

- **具体改造方案**：
  1. **采用产品组件库 `@base-ui/react` 原语 `RadioGroup` 重构互斥筛选**：四个筛选项改变的是**同一个结果区的过滤条件**，在语义上属于互斥单选过滤组。直接使用 [`src/renderer/components/ui/radio-group.tsx`](../src/renderer/components/ui/radio-group.tsx)（保留现有胶囊分段视觉 token 与 recipe，不碰 `ui-reference` stock）：组 `aria-label="筛选巡检环境"`，每个选项包含状态名与实时数量；`Tab` 键一次进出当前选中项，`ArrowLeft / ArrowRight / ArrowUp / ArrowDown` 循环移动焦点并同步更新筛选值，零结果筛选项允许正常聚焦选中以查看空态说明（不設 `disabled` 堵死方向键回路）。
  2. **温和读屏播报与全链路焦点守护**：结果列表区设明确地标名称，并在筛选切换或搜索词变更稳定后通过 `aria-live="polite"` 状态区播报一次简洁结果（如「需人工处理：共 1 个环境」），**定时缩略图刷新与后台计时跳秒严禁触发 `aria-live` 刷屏复读**。与 F16 虚拟列表联动：键盘上下切换环境或从对话框（如接管确认框按 `Escape` 取消）关闭返回时，若目标行暂在视口外则先滚动挂载再归还焦点；当前聚焦卡片被移除或状态转移后，焦点平滑移至相邻卡片（列表为空则回到当前筛选按钮），**绝不掉落到 `document.body`**。所有焦点环使用 `@/theme/surface` 共享高对比 focus ring，不被滚动容器 `overflow: hidden` 裁切。
  3. **守住 8 套皮肤 WCAG AA 门禁并补真机读屏验证**：保持现有 `tests/skin-contrast.test.ts` 对 8 套深浅色板正文与状态徽章对比度硬门，不拿静态色值测试替代键盘与 VoiceOver 真机走查。

- **完成与验收标准**：
  - 组件测试（`vitest`）与隔离 Electron 原生按键注入（`webContents.sendInputEvent`）双重验证：`Tab` 进入筛选条 → `ArrowRight` 依次切过全部筛选项（含首尾循环）→ `ArrowLeft` 反向回切 → `Tab` 进入首张异常卡操作按钮 → 打开接管/休眠确认弹窗按 `Escape` 取消焦点精确回到触发按钮 → 删除/移走当前项焦点落入相邻项。每步同时断言 `document.activeElement`、`aria-checked / data-checked`、列表实际展示集与 `aria-live` 文本。
  - 在 macOS 开启真实 **VoiceOver** 人工走查「筛选切换 → 定位异常卡 → 打开确认并取消 → 设置页键盘搜索直达」完整路径并留存逐句听读记录（不可用截图代签），且 2 名熟悉 VoiceOver 的使用者独立通过 **G4** 第六张任务卡。关联硬门：**G2、G4、G5**。

---

<a id="f15"></a>
### F15 · P2 · 性能与桌面功耗｜窗口已经隐藏，巡检墙仍在给没人看的页面拍照

- **现状与根因**（实机复现，`fourth.log:31–36`；基线入口：[environment-fleet-wall.tsx:184](../src/renderer/features/environments/environment-fleet-wall.tsx#L184)、[main.ts:254–281](../src/main/main.ts#L254)、[view-coordinator.ts:796–870,1304](../src/main/env/view-coordinator.ts#L796)）：
  后台模式或关闭到托盘后，Electron 主窗口 `win.isVisible()` 已为 `false`，但渲染层 `document.visibilityState` 仍报告 `visible`；甚至当巡检墙筛选出 `0` 张卡片时，8 秒轮询定时器依然按时向主进程发起 2 个运行环境的 `captureThumbnails` IPC 并执行 `capturePage`。既然没有任何人能看见这些缩略图，周期性光栅化纯属无效计算。

- **具体改造方案**：
  1. **原生窗口可见性 + 渲染层真视口五重交集门控**：
     - 主进程监听 `BrowserWindow` 的 `show`、`hide`、`minimize`、`restore`、`closed` 及后台静默启动标志，维护带代际的 `windowSurfaceVisible = win.isVisible() && !win.isMinimized()` 状态并推送给渲染层，同时在主进程抓图入队前与调用 `webContents.capturePage()` 前做**硬拦截**（不可见直接丢弃返回 `WINDOW_HIDDEN`）。
     - 渲染层仅当同时满足 ① `windowSurfaceVisible === true`、② 当前停留在巡检墙视图、③ `document.visibilityState === 'visible'`、④ 当前筛选与折叠展开后命中该卡片、⑤ 卡片与真实滚动视口存在几何交集（`IntersectionObserver`，**虚拟列表视口外预加载 overscan 行不算可见**）时，才将该卡片的 `PageKey` 纳入订阅集合。空数组必须保持为空，**严禁主进程把空 ID 列表兜底解释成“抓全部运行环境”**。
  2. **独立按 `PageKey` 去重的 `PreviewCaptureQueue`**：从 `view-coordinator.ts` 拆出 `src/main/env/preview-capture-queue.ts`。全局并发上限锁死为 `3`（跨所有 IPC 请求共享同一并发池，而非每次调用各开 3 并发），同一 `PageKey` 最多 `1` 个在途任务。队列在窗口隐藏、切换离开巡检页、筛空或卡片滚出视口时立即清空未开始任务；已在底层执行无法中断的在途 `capturePage` 标废丢弃结果，但保留在途槽位计数直到 Promise 实际落定（防止慢页面超时后无限叠加并发）。对连续抓图失败的目标做指数退避并按 F03 标旧；窗口从隐藏恢复显示时合并为**单轮**按当前可见集补抓。
  3. **严守后台 Agent 运行隔离线**：本队列只管控 UI 自动缩略图轮询（区分 `auto-poll`、`user-manual-refresh` 与 Agent CLI 主动调用的 `browser.screenshot`）。窗口隐藏或最小化期间，**绝不暂停用户交办的后台 Agent 任务、网络请求、定时器或必要的渲染帧唤醒**，后台截图亦不抢前台窗口焦点。

- **完成与验收标准**：
  - 分别独立测试 6 种不可见场景（不得只测合并态）：`--background` 后台启动、点击关闭隐藏到托盘、窗口最小化、从巡检墙切到设置页、巡检筛选结果为 0 卡、以及将运行环境卡片滚出视口外。每种场景持续观察至少 `2` 个完整刷新周期（`>= 18s`）：断言撤销后新增自动抓图 IPC 次数 `= 0`、`webContents.capturePage` 调用次数 `= 0`；窗口恢复可见后每个可见目标最多补抓 `1` 次，峰值并发 `<= 3`。
  - 后台干扰验证：主窗口隐藏期间由 CLI 执行后台 `browser open`、`click` 与主动 `browser screenshot`，命令 100% 成功且窗口不弹窗抢焦。同时采集前后台等时长 CPU 时间、内存 RSS 与进程唤醒次数作客观基线对照（不拍脑袋编造省电百分比）。关联硬门：**G5**。

---

<a id="f16"></a>
### F16 · P2 · 规模与渲染｜所谓增量通知，仍会重取整份工作台

- **现状与根因**（千条停机夹具实机 + 代码核对，`third.log:66–72`；基线入口：[environment-store.ts:40,91](../src/renderer/state/environment-store.ts#L40)、[main.ts:197–218](../src/main/main.ts#L197)、[environment-sidebar.tsx:111–119](../src/renderer/features/environments/environment-sidebar.tsx#L111)）：
  主进程虽有 50ms `env:delta` 合批，但载荷仅发一个空泛 `reason` 字符串，导致渲染层收到普通通知后每次都并发重拉 `environments + groups + selection + events` 四张全表！在真实 Electron 渲染层注入 1,000 条停机环境记录后，首屏明明只看得见 9 张卡，DOM 却全量挂载了 1,000 行侧栏 + 1,000 张巡检卡共 `36,190` 个节点；即便在巡检墙筛选到只剩 1 张卡，整页依然挂着 `14,216` 个 DOM 节点（侧栏还对每个分组循环 `.filter` 全量数组）。

- **具体改造方案**：
  1. **带单调版本的实体增量流（`WorkspaceStream`）**：改造 `src/main/main.ts` 合批器与 `src/main/env/workspace-stream.ts`。每次主进程状态提交递增单调 `revision`，50ms 窗口内按实体 ID 合并净变化（例如同窗口先改名再状态变更合并为 1 条最新 DTO；新建后立即删除抵消或发 `removals`；无实质变化不发广播；下载进度走独立 `download:delta` 绝不污染工作台流）：
     - 初始水合返回 `{ streamId, revision, environments, groups, selection, latestEventCursor }`；
     - 增量包发送 `{ streamId, fromRevision, toRevision, upserts, removedEnvIds, groupUpserts?, removedGroupIds?, selection?, latestEventCursor? }`（仅含最小受权展示 DTO，严禁夹带租约密钥、本地磁盘绝对路径、缩略图二进制或全量日志）；
     - 事件历史改为**按需分页拉取**：仅当用户展开事件抽屉/检查器事件流时才按 `latestEventCursor` 增量追平。
  2. **无竞态顺序回放与缺口自愈**：渲染层 `environment-store.ts` 先建立 `env:delta` 订阅并将早到增量暂存进有界队列，再拉取带 `revision` 的初始快照，随后丢弃 `toRevision <= snapshot.revision` 的旧包、顺序应用连续增量。一旦检测到 `fromRevision > localRevision`（版本缺口）或 `streamId` 变化（主进程重启），只触发**单次**全量重同步。按 ID Map 不可变更新受影响实体，严禁用 `environments[0]` 臆断默认选中项。
  3. **单次 `O(N)` 分桶与侧栏/巡检网格双虚拟化**：
     - 侧栏分组树在一次遍历中按 `groupId` 完成分桶与计数（消灭 `G × N` 重复过滤），折叠分组直接跳过子项生成；
     - 侧栏列表采用基于视口高度的虚拟滚动行（组头与环境行统一编入扁平逻辑行索引，上下仅保留 `6` 行 overscan + `1` 个当前键盘焦点锚点行）；
     - 巡检墙按当前容器宽度动态列数进行**行级网格虚拟化**（上下保留 `2` 个网格行 overscan + `1` 个焦点锚点；F12 折叠态停机区只挂载组头或可见紧凑行）；
     - 所有虚拟项绑定稳定业务 `env.id` 作为 React `key`（严禁用数组下标），完整支持 100%/200% 缩放、搜索高亮直达、`scrollToEnv(id)`、右键菜单浮层定位与跨组拖拽排序（禁止用 `display: none` 挂满 1,000 个隐藏节点作假虚拟化）。

- **完成与验收标准**：
  - 在 100 条与 1,000 条环境夹具（含筛至 1 条、快速切筛选、滚到底部、拖拽跨组、200% 缩放）下严格满足 **G5** 预算：侧栏挂载行数 `<= 可见行 + 13`、巡检墙挂载卡片数 `<= (可见网格行 + 4) × 列数 + 1`，单实体状态变更时全量列表 IPC 调用次数 `= 0` 且增量包大小 `<= 全量 JSON 字节数的 5%`，输入至下一正确绘制帧 `P95 <= 100ms`。
  - 一致性故障注入：随机注入重复包、乱序包、丢包缺口、删后同 ID 立即重建、重同步途中再变更，每轮结束后将渲染层 store 快照与主进程权威投影做全字段 `deepStrictEqual`，分歧数必须为 `0`。关联硬门：**G5**。

---

<a id="f17"></a>
### F17 · P2 · 自动化语义与恢复｜把 batch 写成“原子”，会诱导用户在出错后整批重放

- **现状与根因**（实机复现，`fourth.log:18–19`；基线入口：[README.zh-CN.md:315](../README.zh-CN.md#L315)、[README.md](../README.md)、[browser/ops/batch.ts:606–684](../src/main/browser/ops/batch.ts#L606)、[bin/commands/browser.mjs:33–53](../bin/commands/browser.mjs#L33)）：
  文档把 `warren batch` 宣传成「原子批处理（Atomic batch）」。实测批次「第 1 步填表单备注 → 第 2 步故意对文本框执行非法 `check` → 第 3 步再填值」配合 `--bail`：第 2 步失败退出码 `1`，但第 1 步填入页面的内容依然留在那里——浏览器与远端 HTTP 副作用根本不可能像数据库事务那样回滚。“原子”二字会直接误导 Agent 或开发者在报错后无脑重跑整批脚本，造成重复下单、重复发帖或表单双倍拼接。

- **具体改造方案**：
  1. **全链路正名为「顺序互斥批处理」**：同步修订 `README.zh-CN.md`、`README.md`、`bin/commands.mjs`、`skills/warren/SKILL.md` 与 RPC `browser.batch` 元数据，彻底删除“原子 / atomic”表述。明确承诺边界：**同一批次内的步骤在单写者租约保护下按序串行执行**（不会被其他 Agent 插队），**不提供页面或服务端状态回滚，也不承诺断连后的恰好一次执行**；`--bail` 遇首错立即中止后续步骤，不传 `--bail` 时普通定位/断言错误记录后继续，但租约丢失、人工接管、空间禁止、未处理阻断弹窗等 `hardStop` 无论是否传 `--bail` 一律立即中止。保持 `warren exec` 独立 `checkpoint` 语义不被破坏。
  2. **四态区间化回执（区分已完成 / 已失败 / 未执行 / 结果未知）**：在 `src/main/browser/ops/batch.ts` 与 `bin/delta-formatter.mjs` 保留现有 `results / abortedAt / hardStop / delta` 兼容字段的同时，增补精确进度摘要：
     - `summary: { totalSteps, succeededSteps: number[], failedSteps: number[], skippedSteps: number[], unknownStep?: number, stopReason?: string, finalTarget?: PageKey }`（注意非 `--bail` 模式下成功步骤可能不连续，严禁只给一个含糊的 `completedCount` 让人误以为是前 N 步）；
     - 若某步已发出 CDP 命令但遭遇超时或连接断开，显式标为 `unknown`（可能已产生外部副作用）而非 `skipped`。人类可读文本与 `--json` 输出由同一结构生成，继续经过 `emitUntrustedText` 清洗与边界包裹。
  3. **安全恢复引导与防重放护栏**：失败回执末尾固定输出恢复指引：「步骤 `#k` 失败；此前步骤已实际作用于页面。重试前请先执行 `warren browser snapshot` 或 `read` 核对当前页面状态，仅续跑剩余未完成步骤，切勿直接重放含提交/上传/支付的整批脚本。」当页面发生跨代导航、`PageKey` 改变或租约被收回时，批次内残余的旧 `@ref` 立即失效拒绝执行。

- **完成与验收标准**：
  - 本地带提交计数器的表单夹具实测：「步骤 1 填字段 A 并点击一次非跳转计数按钮 → 步骤 2 对 `<input>` 调 `check` 触发错误 → 步骤 3 填字段 B」：
    - 带 `--bail`：退出码 `1`，字段 A 已填且服务端计数 `= 1`，字段 B 为空，`succeededSteps=[0]`、`failedSteps=[1]`、`skippedSteps=[2]`；
    - 不带 `--bail`：准确报告 `succeededSteps=[0, 2]`、`failedSteps=[1]`；
    - 注入第 2 步执行中人工接管（`hardStop`）与第 2 步发出请求后模拟超时（`unknown`）：文本与 `--json` 回执、页面真实 DOM 与服务端请求计数三者 100% 吻合，全程自动二次提交次数 `= 0`，`unknown` 绝不被误报为“未执行”。关联硬门：**G1、G4**。

---

<a id="f18"></a>
### F18 · P2 · 控制权与异常恢复｜写锁到期不等于 Agent 还活着，也不等于人已拿回控制权

- **现状与根因**（代码 + 实机状态核对，`walk.log:61–71`；基线入口：[lease-coordinator.ts:235,272,304,603](../src/main/env/lease-coordinator.ts#L235)、[bin/rpc-client.mjs:139–143](../bin/rpc-client.mjs#L139)）：
  一条自动租约 CLI 命令跑完后，实测状态变成 `owner = 'none'`、`phase = 'thinking'`，巡检墙继续将其归入「AI 活跃」，同时活跃托管会话还会阻止该环境自动休眠并维持 Agent Space 输入护盾（设计初衷是为了防止 Agent 相邻两条命令之间思考 LLM 时护盾高频闪烁）。但如果外部 Agent 进程早已崩溃退出或被用户 `Ctrl+C` 杀掉，人类单看「AI 活跃」根本分不清它是正在跑动作、正在做 30 秒推理，还是三天前崩溃留下的僵尸托管会话。

- **具体改造方案**：
  1. **分离瞬时写锁与托管会话，输出唯一 `ControlSummary`**：在 `src/main/env/lease-coordinator.ts` 为每次连续托管分配唯一 `controlSessionId`（代际 ID），统一派生供巡检墙、舞台顶栏遮罩、侧栏徽章与 CLI `env status` 共用的只读投影（禁止各处自起每秒轮询器，仅在状态跃迁与跨分钟阈值点由主进程单一定时器推进）：
     - `awaiting-approval`：Agent 正在等待人工批准首次控制权（显示请求方与请求动作）；
     - `acting`：持有活跃写锁且当前确实有在途动作或显式独占事务（显示调用方标签与当前动作名；若仅持显式空锁无在途命令，诚实标为「已锁定待命」，不伪造“正在点击”）；
     - `waiting-next-step`：刚完成上一步自动租约命令，写锁已释放但托管会话保留（无闪烁护盾保持，显示上次完成动作与经过时长）；
     - `inactive-warning`：处于 `waiting-next-step` 且距最后一次真实命令完成已达 **`>= 5 分钟`**（受控阈值可测），标黄提示「长时间无新动作（上次操作：`<cmd>` · `<5 分钟前>`）——调用方可能仍在长耗时思考，也可能已异常退出」；
     - `human-takeover`：人类已主动接管 Agent Space（明确提示当前审批策略下外部 Agent 后续请求会被拒绝还是需重新请求批准）；
     - `idle / finished`：无活跃写锁且无托管会话（保留最近一次结束摘要：正常 `finish` / 人工结束 / 人工接管）。
  2. **不武断强杀正常长任务，但给人一键安全收尾与接管**：达到 5 分钟无活动阈值时**只做高辨识度提醒，绝不擅自后台超时强拆托管**（避免误伤深度推理或等待外部编译的合法长任务）；同时在卡片与舞台横幅直接给出两个语义清晰的按钮：
     - **「由我接管页面」**：立即递增会话代际使旧写锁与旧会话失效，卸除 `InputShield` 并聚焦 Agent Space 供人操作（接管后再交还可点击「交还/结束人工接管」，后续 Agent 须按审批规则重新获权，绝不自动复活接管前被中断的残余命令）；
     - **「仅结束本次托管」**：不切换当前正在浏览的 `Person` 页面，直接关闭该遗留托管会话、卸除护盾并解除对自动休眠的 `managed-session` 保护（同时在内存面板中对受遗留托管保护而未休眠的环境明示该原因）。
  3. **会话代际防迟到误关**：CLI 自动租约或会话启动时可获取 `controlSessionId`；当旧进程迟到的 `env finish` 或旧 `release` 携带过期的 `controlSessionId` 到达时，若环境已被人工接管或已开启新一轮 Agent 会话，主进程安全忽略/拒绝该迟到收尾，**绝不误杀新主体的合法会话**（无会话参数的裸 `warren env finish <env>` 在存在另一活跃写锁冲突时拒绝盲目强关并提示核对）。

- **完成与验收标准**：
  - 受控时钟与实机交互全覆盖：① 连续两条自动租约命令间隔 2 秒，护盾平滑保持零闪烁，中间态准确显示 `waiting-next-step`；② 模拟 Agent 进程中途强杀退出，时钟推进至 `5m00s` 准确跃迁为 `inactive-warning` 并展示最后动作与时间；③ 合法长任务持续 `renew` 续租跨过 5 分钟，清晰展示已持续时长与续租状态且不被误杀；④ 点击「由我接管」后，旧 Agent 并发发来的写命令与迟到 `finish` 新增页面副作用严格为 `0`，`Person` Space 全程不受干扰；⑤ 点击「仅结束本次托管」后护盾消失且环境恢复正常闲置休眠资格。关联硬门：**G2、G3、G4**。

---

<a id="f19"></a>
### F19 · P2 · 架构与责任边界｜模块拆过了，但关键决策仍由多个地方各猜一次

- **现状与根因**（代码架构审阅，`size.json`，模块设计评分约 `5/10`；基线入口：[view-coordinator.ts:196（1,831 行）](../src/main/env/view-coordinator.ts#L196)、[App.tsx:210–236](../src/renderer/app/App.tsx#L210)、[environment-stage.tsx:217–230](../src/renderer/features/environments/environment-stage.tsx#L217)、[plugins/account-manager/server.js（2,028 行）](../plugins/account-manager/server.js)）：
  全仓虽有目录分层，但存在两大集中腐化区与多处事实分裂：① `EnvViewCoordinator` 膨胀到 1,831 行，把原生 7 层视图几何挂载、控制器创建、缩略图抓取、标签操作、DevTools、页面查找、缩放/视口预设、下载/打印/另存为、右键菜单与焦点仿真全部揉在一个超级类里；② `App.tsx`、`EnvironmentStage`、检查器与巡检墙各自手写一套单/双面 `resolvedSpace` 推导；③ `plugins/account-manager/server.js` 单文件 2,028 行混杂 SQLite 建表迁移、站点域名匹配、TOTP/密码生成器、导入导出与 `caller` 权限裁剪。

- **具体改造方案（6 步渐进解耦，严禁造无逻辑纯透传壳）**：

| 迁移步骤 | 职责剥离与目标归宿 | 边界约束与等价验证 |
|---|---|---|
| **Step A · 锁接口与矩阵** | 为目标解析、层序焦点与生命周期建立 §4.1 / §4.2 契约单测（记录既有正确行为与已知失败反例）；用显式命名参数对象替代散落的 `(id, tabId?, space?)` 位置默认参数 | 先不改运行时行为；严禁把旧代码的 bug 当作黄金标准锁死 |
| **Step B · 收口目标解析** | 新建 `src/main/env/target-resolver.ts`，唯一产出 `WorkspaceView` 与 `ResolvedTarget`；先迁移检查器（F02）与巡检墙（F03），再删掉 `App.tsx`、`environment-stage.tsx`、快捷键与右键菜单里的手写 `split` 空间猜测 | 展示槽、焦点槽、Agent 写入槽、检查器目标四者显式分离且零双跑副作用 |
| **Step C · 收口运行状态机** | `src/main/env/lifecycle.ts` + `capacity-ledger.ts` 成为 §4.2 状态迁移唯一写者；`SessionFactory` 只管 `Session`/协议/证书，`TabManager` 只管标签集合与 `BrowserController` 生命周期，`EnvironmentManager` 只做应用命令装配与同一 `revision` 投影输出 | 彻底废除 `environments.ts` 里“看见 `spaces` 即当 `running`”的事后装饰逻辑；环境初始化失败与单个网页加载失败严格分开 |
| **Step D · 剥离抓图与页面动作** | 缩略图归 `src/main/env/preview-capture-queue.ts`（F15）；按 `PageKey` 执行的导航、刷新、页内查找、缩放/视口模拟、打印、下载、另存为归 `src/main/env/page-ops.ts`；右键菜单只产出动作意图，DevTools 归既有 `ui/devtools-host.ts` | `page-ops.ts` 不得直接操作原生窗口层序；修改抓图频率或并发无需触碰任何窗口布局代码 |
| **Step E · 收缩纯原生视图核** | `src/main/env/view-coordinator.ts` 回归唯一核心职责：**原生 `WebContentsView` 挂在哪里、服从 `layer-order.ts` 哪一层、处于什么矩形几何与显隐状态、如何同步真实焦点与离屏焦点仿真** | 单面、双面、停靠 DevTools、拖拽分隔条、开关浮层、关标签、切环境、最小化/恢复零残影、零遮挡错位、零输入穿透 |
| **Step F · 拆解账号插件并保持 `sandbox` 单入口产物** | 将 `plugins/account-manager/` 拆为源码目录 `plugins/account-manager/src/`（见下表），通过构建脚本（Rolldown / esbuild）静态打包输出清单声明的单文件 `plugins/account-manager/server.js` | [`runtime-sandbox.ts:97`](../src/main/plugins/runtime-sandbox.ts#L97) 在 `node:vm` 内直接执行入口源码且不开放外部 `require`——**通过构建期静态 bundle 解决模块化，绝不为拆文件把账号插件提权到 `runtime: "host"`** |

- **账号管理插件（`plugins/account-manager/src/`）四层职责切分与反向约束**：
  - `src/store.js`（数据访问层）：独占 SQLite 建表、版本迁移、事务、回收站与行映射；**禁止知晓 `caller` 是 `ui` 还是 `agent`**。
  - `src/domain-policy.js` & `src/matching.js`（纯领域层）：独占 URL/域名规范化、`allowedDomains` 推导、登录表单选择器优先级、站点智能匹配打分、密码/TOTP 纯算法；**零宿主 API 调用、零 SQL，可直接被 `node:test` 纯函数单测；匹配高分绝不等同于越权填充许可**。
  - `src/projection.js` & `src/app-service.js`（应用服务与安全投影层）：独占 `toPublicAccount(row, caller)` 脱敏投影（统一执行 F21 规则）、`fill / autofill / reveal / export / import` 用例编排与变更事件通知。
  - `src/index.js`（命令注册适配层）：仅做清单命令参数校验、调用 `app-service` 与错误码映射，**严禁接受客户端传入参数伪造 `ctx.caller()`**。

- **完成与验收标准**（架构质量以“边界唯一与局部可替换”验收，而非单纯凑文件数或追求行数达标）：
  - 静态架构门禁测试（`tests/architecture-boundaries.test.ts`）：自动扫描 AST / `import` 图，确保 `src/main/domain/*` 与 `plugins/account-manager/src/{domain-policy,matching}.js` 零引用 `electron` / React / SQLite；`src/renderer/features/*` 零手写双面目标空间回退推导；`plugins/account-manager/server.js` 与 `src/` 构建结果 `100%` 字节一致（脏 bundle 直接挂掉 `npm run check`）。
  - **三次局部替换演练（在评审记录中留存 diff 证明）**：① 调整缩略图并发/退避策略，`view-coordinator.ts` 与 `layer-order.ts` 零行改动；② 新增一种自动休眠保护原因，仅改 `reclaim-policy.ts` 与事实采集，闲置/LRU/内存压力/批量四个调用点零改动；③ 调整账号URL匹配排序权重，`store.js`、`projection.js` 与命令注册表零改动。
  - 真实 `SandboxRuntime` 加载打包后的 `account-manager/server.js`，存量旧 `data.db` 升级、全量 CLI/UI 命令集与拒绝路径 100% 兼容通过；当波彻底删除旧重复分支与纯透传死代码。关联硬门：**G2、G3、G6**。

---

<a id="f20"></a>
### F20 · P2 · 数据治理与可观测性｜“最多 300 条”不是整个环境的数据预算

- **现状与根因**（代码审阅；基线入口：[telemetry.ts:36–45,122–143,185–203,294–314](../src/main/telemetry.ts#L123)、[db.ts:149–175](../src/main/db.ts#L149)、[README.zh-CN.md:381](../README.zh-CN.md#L381)）：
  `Telemetry` 写入 SQLite `console_entries` 与 `network_entries` 时是按 **`tab_id`** 分别裁剪最近 300 条，而读取时按 `env_id` 取最近 300 条；环境停止/休眠时只解绑监听不删数据，直到删除整个环境才 `DELETE WHERE env_id = ?`。一旦自动化任务在长期运行的环境里反复开关大量短命标签（比如后台并发读池或爬虫任务每天换上千个 `tab_id`），每个旧 `tab_id` 都永久留下最多 600 行无人认领的数据，环境总体积实际无界增长！

- **具体改造方案**：
  1. **明确分离四级配额契约（写进代码常量与中英文文档）**：
     - 单次查询默认页上限：每类 `300` 条；
     - 单活跃标签保留上限：每类 `300` 条；
     - **单环境持久总预算**（`console_entries` + `network_entries` 跨该环境所有历史/当前标签合计）：最多 **`6,000` 条记录**、编码后逻辑文本负载 **`16 MiB`**、最长保留 **`7 天`**——**三者任一触顶即淘汰该环境最旧记录**（并在文档诚实说明这是逻辑记录负载上限，SQLite 页空闲空间与 WAL 物理文件由 checkpoint / 定期增量 `PRAGMA incremental_vacuum` 回收）。
     - 单行写入前先做既定凭据脱敏并对超长 `message / url / error / source` 做单字段字节封顶（如单字段 `<= 8 KiB` 并附 `…[truncated]`），按 UTF-8 真实字节数写入 `byte_len`。
  2. **SQLite 增量迁移、复合索引与同事务水位裁剪**：
     - 在 [`src/main/db.ts`](../src/main/db.ts#L149) 增加幂等迁移：为 `console_entries` 与 `network_entries` 补齐 `byte_len INTEGER NOT NULL DEFAULT 0` 列与 `(env_id, at, id)` 索引，并维护轻量汇总表 `telemetry_env_stats (env_id TEXT PRIMARY KEY, row_count INTEGER, total_bytes INTEGER, oldest_at TEXT, truncated_count INTEGER, last_prune_at TEXT)`；存量老库升级时在后台按小批次（每批 500 行，可断点续作）回填 `byte_len` 与汇总表，**绝不阻塞应用首屏启动**。
     - 每次 `Telemetry` 批量 flush 在同一写事务内：写入新行 → 清理该环境早于 `now - 7d` 的过期行 → 若 `row_count > 6000` 或 `total_bytes > 16 MiB` 则按 `(at ASC, id ASC)` 批量删除最旧行并累加 `truncated_count`。应用启动后与后台每小时对长期无新写入的静默环境执行一次分批过期清扫。前向游标读取若发现所请求 `sinceId` 已被预算裁剪淘汰，回执显式附带 `historyTruncated: true` 并在检查器顶部提示「早期日志已按环境容量上限自动滚动清理」。
  3. **按环境可观测与一键清理（不删环境）**：在检查器诊断栏与内存/数据设置页展示当前环境的遥测条数、逻辑占用体积、7 天保留期、最近清理时间与健康告警；提供「清空此环境诊断日志」按钮（二次确认后递增该环境遥测水位代际、丢弃内存待刷旧缓冲并执行按 `env_id` 删除，**保留环境本身、登录态与其他环境日志**；环境被彻底删除再以同名 ID 新建时绝不复活旧缓冲）。
  4. **诊断层永不弄坏被观察对象（铁律加固）**：全部 SQLite 写入与裁剪包裹在独立异常隔离区；维护内存有界健康状态 `{ droppedWrites, pruneFailures, lastErrorCode, retryable }`。若遭遇磁盘满或只读库导致裁剪/写入失败，自动熔断丢弃新遥测并在检查器显示非阻塞黄标告警与手动重试入口，**严禁向同一故障库递归写错误日志，严禁打断页面导航或 `EnvironmentManager.start()`**。

- **完成与验收标准**：
  - 压测夹具：创建环境 `A` 与 `B`，在 `A` 中连续模拟产生 `1,200` 个短命 `tab_id`、写入含超长字符串与混合时间跨度的 Console/Network 事件（累计原始写入超 `30,000` 条 / `40 MiB`），跨 2 次重启并推进受控时间跨过 7 天边界：断言每次 flush 后 `A` 的存量总行数 `<= 6,000`、逻辑总字节 `<= 16 MiB`、无 `> 7 天` 过期行，最新记录顺序与 `historyTruncated` 游标标志完全准确；停机/休眠后仍可查；点击清空 `A` 日志后 `A` 归零而 `B` 数据与 `A` 的环境配置毫发无损。
  - 故障注入：模拟 SQLite 只读 / 写抛错，验证页面正常打开、CDP 操作不挂死、告警计数与恢复重试正常，同时报告逻辑字节数与物理 `.db / -wal` 大小。关联硬门：**G5**。

---

<a id="f21"></a>
### F21 · P1 · 信任与插件数据边界｜对账号数据的承诺，用户不该靠读两份文档猜

- **现状与根因**（文档与源码交叉核对；基线入口：[README.zh-CN.md:403,432](../README.zh-CN.md#L403)、[README.md](../README.md)、[plugins/account-manager/README.md:26](../plugins/account-manager/README.md#L26)、[plugins/account-manager/server.js:6–10,1345](../plugins/account-manager/server.js#L1345)、[plugins/api/browser.ts:276](../src/main/plugins/api/browser.ts#L276)、[browser/fill-secret.ts:30–45](../src/main/browser/fill-secret.ts#L30)、`AGENTS.md` 硬约束第 2 & 8 条）：
  主 `README.zh-CN.md` 第 432 行声称账号管理插件“强制非空域名白名单”，而插件自己的 `README.md`、`HANDOFF.md` 与 `server.js` 实际落地的是“未配域名不强制拒绝（Agent-first，允许 Agent 后续补齐），已配域名则严格校验”；同时账号插件是明确的产品级**明文存储例外**（存于独立 `data.db`），若文档口径不一或安装前缺少醒目边界对比，极易诱导用户把系统 `safeStorage` 加密的 Vault 安全承诺误套在账号插件上。

- **唯一产品定案与五维刚性契约（不再摇摆，不把宽松例外扩散到 Vault）**：

| 信任边界维度 | 唯一权威承诺与强制运行时行为 |
|---|---|
| **1. 核心凭据库（Vault）** | 由操作系统 `safeStorage`（macOS Keychain）加密存储；对外仅暴露 `vault.list`（`ref` + 打码用户名）与 `vault.fill`，**永远没有 `reveal` 或明文导出通道**；秘密写入只走 `stdin`。账号插件安装预览页直接提供「高敏生产凭据请改用加密 Vault」跳转引导。 |
| **2. 账号管理插件（`com.warren.accounts`）** | **明确限定用于测试账号 / 可丢弃业务开发账号**。账号、密码、TOTP 密钥与备注以**明文**保存在独立于插件代码目录的 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`（防 `warren-plugin://` 静态协议暴露）。在插件目录卡片、安装授权确认框、首次启用弹窗及插件日常主界面顶栏**持续常驻明文风险警示**，并写明默认卸载保留 `data.db`、彻底销毁需勾选“同时清除插件数据”。 |
| **3. 域名绑定规则（`allowedDomains`）** | 由账号的 `url / urls / allowedHosts` 规范化推导：① **确实从未配置任何域名时**：按既定 Agent-first 策略允许填充，但在 UI 账号行与 Agent 匹配回执中显式打标 `domainRestriction: 'unrestricted'`（「未设域名限制」）；② **已配置非空有效域名时**：宿主 [`fillSecretInto`](../src/main/browser/fill-secret.ts#L30) 在真正填入 DOM 的那一刻实时核对当前目标帧 `origin/host`，不在白名单内直接拒绝（`PATH_DENIED`）并记审计事件；③ **输入了格式非法的 URL/域名时**：直接报错拒绝保存并保留原规则，**严禁把非法域名静默清洗成空数组从而退化成“无限制”**（存量脏数据标记为 `invalid-domain-config` 阻断自动填充直至修正）。 |
| **4. 调用方身份与空间隔离（`caller`）** | `ctx.caller()` 由主进程按 IPC/RPC 物理通道强认证（严禁通过请求 JSON 参数覆盖）：`caller === 'agent'` **只允许向 `Agent Space` 填充**，严禁操作 `Person Space`，严禁启用 `allowCrossOrigin` 跨站豁免；即便 Agent 调用 `update` 修改域名绑定，变更前后均写入不含秘密值的审计事件；跨站二次确认豁免仅限主进程认证的受信插件 UI（`caller === 'ui'`）由人类显式点击触发，且校验时刻与填入时刻必须锁定同一 `PageKey`。 |
| **5. 字段披露与备份导出** | `caller !== 'ui'` 调用 `list / get / match` 时一律走脱敏投影（仅返回 `hasPassword`、`hasTotp` 与打码 `usernameHint`，**连明文用户名都不返回**，更无密码/TOTP 种子/自定义秘密字段）；`reveal` 与 `totpCode` 仅对 `caller === 'ui'` 开放；明文 `export` 仅对人工备份开放、必须显式传 `{"confirm": "plaintext"}` 且在 UI 导出前弹窗警示导出文件为无加密明文。错误信息、日志与遥测一律过滤秘密值。 |

- **具体改造方案**：
  1. 在 `src/main/browser/fill-secret.ts`、`src/main/plugins/api/browser.ts` 与 F19 拆分后的 `plugins/account-manager/src/{domain-policy,projection,app-service}.js` 逐条核对并补齐上述非法域名防退化、`PageKey` 防 TOCTOU 掉包及审计记录。
  2. 将上述五维规则收敛为结构化常量说明，同步修正 [`README.zh-CN.md`](../README.zh-CN.md#L432)、[`README.md`](../README.md)、[`plugins/account-manager/README.md`](../plugins/account-manager/README.md#L26)、`plugins/account-manager/SKILL.md`、插件安装预览卡（F22）与内置新标签页帮助，并编写**文档契约单测**防止任何一处重现“强制非空域名白名单”与实际代码相悖的描述。

- **完成与验收标准**：
  - 使用隔离合成凭据（测试秘密值统一使用 `[REDACTED]` 标记格式）跑完完整三维权限矩阵：`{空域名绑定, 合法匹配域名, 域名不匹配, 非法域名输入, 校验后瞬间切页 TOCTOU}` × `{caller='ui', caller='agent', 伪造参数 caller='ui' 的 RPC 调用}` × `{Person Space, Agent Space}`。断言所有越权组合 100% 拒绝且目标页面 DOM 输入框零副作用；`agent` 通道所有返回体、抛错栈与日志中测试秘密与明文用户名出现次数 `= 0`。
  - 文档契约单测全绿；真人新手在 **G4** 第五张任务卡中安装前能准确说出明文存储边界、与加密 Vault 的区别、空域名含义及数据彻底删除方式（启用前理解准确率 `12/12`）。关联硬门：**G4、G6**。

---

<a id="f22"></a>
### F22 · P2 · 扩展生态与发现｜插件系统对作者功能丰富，对第一次安装的人像个包管理器

- **现状与根因**（代码与打包链路联合审阅；基线入口：[plugins-panel.tsx:84–118,150](../src/renderer/features/plugins/plugins-panel.tsx#L84)、[plugins/source.ts:188–255](../src/main/plugins/source.ts#L188)、[forge.config.cjs:32](../forge.config.cjs#L32)、[README.zh-CN.md:427–441](../README.zh-CN.md#L427)）：
  打开插件页，空状态直接把一个要求填 `path: / npm: / git:` 的包管理器输入框拍在普通用户脸上，用户必须先去翻仓库 README 才知道有 Whistle 和账号管理两个官方工具。**更隐蔽的交付断点在于**：当前 [`source.ts`](../src/main/plugins/source.ts#L188) 安装目录源会调外部 `npm pack`、遇到未带 `node_modules` 的依赖会调外部 `npm install`，且 `forge.config.cjs` 的 `extraResource` 并未随包携带官方插件制品——这意味着在无源码、无预装 Node/npm 或离线的正式用户机器上，就算画了两张官方推荐卡片，点安装也会当场失败！

- **具体改造方案**：
  1. **构建期预打包随包官方制品库（Official Bundled `.tgz` Artifacts，零外部 `npm` / 离线可装）**：
     - 新增构建脚本 `scripts/pack-official-plugins.mjs`：在打包前先构建 `plugins/account-manager/server.js` 单文件入口，并在 `plugins/whistle` 执行干净生产依赖安装（确保 `whistle` 位于包内 `node_modules`），将两个官方插件预打包为带完整运行时依赖的确定性归档 `com.warren.whistle-<ver>.tgz` 与 `com.warren.accounts-<ver>.tgz`，连同编译生成的只读目录清单 `official-catalog.json`（含插件 ID、版本、`.tgz` SHA-256、运行时类型、请求权限集、数据目录位置、卸载影响说明）输出至构建资源目录，并在 [`forge.config.cjs`](../forge.config.cjs#L32) 加入 `extraResource`（落入 `Contents/Resources/official-plugins/`；开发态回退读取同一脚本产物）。
     - 加固 `src/main/plugins/source.ts`：安装随包 `.tgz` 时先核验 SHA-256 摘要，再用 Node 原生 `zlib` + 受控 tar 解包（或 macOS 自带 `/usr/bin/tar` 绝对路径，彻底不依赖外部 `npm` 或 `git`）；因归档内已内嵌生产 `node_modules`，`installRuntimeDependencies` 检测到目录完备后直接离线放行；`com.warren.whistle`（`runtime: "host"`）继续通过 `process.execPath + ELECTRON_RUN_AS_NODE=1` 启动内置 `whistle`，实现**无 Node、无 npm、完全断网环境下一键秒装官方双插件**。
  2. **任务导向的双官方用例卡 + 高级自定义源折叠**：重构 `src/renderer/features/plugins/plugins-panel.tsx`：
     - 首屏按用户任务展示两张官方用例卡：**「调试网络流量与本地代理（Whistle）」**（明示 `runtime: "host"` 独立本地进程、代理接管与本地 CA 证书影响、适用场景与不适用场景）与 **「管理测试与开发账号（Account Manager）」**（明示 `runtime: "sandbox"`、显著嵌入 F21 明文存储警示与加密 Vault 对比跳转）；
     - 点击「查看影响并安装」先打开**零副作用预览抽屉**（直接读取随包清单与候选 `.tgz` 元数据校验宿主 `apiVersion: "4"` 兼容性，**预览阶段绝不执行插件代码、不写授权表、不启子进程**）；用户确认后完全复用既有 `PluginInstaller` / `PluginLifecycle` 标准安装、默认 `disabled` 需显式授权启用、自动刷新合成 Skill 与更新失败回滚机制（**严禁给官方包开暗门绕过权限确认**；若未来更新时权限扩大或从 `sandbox` 升为 `host`，强制停用并重新弹窗请求授权）。
     - 原 `path / npm / git` 输入框与「选择本地开发目录」完整保留在页面下方的「开发者与高级安装：从本地目录 / npm / Git 安装」可展开面板中，插件作者体验零退步。
  3. **透明分级卸载**：卸载确认框清晰列出并允许选择：① **常规卸载（默认）**：停止运行、撤销全部授权与关联密钥、恢复被 Whistle 接管的环境代理配置、移除合成 Skill，但保留 `plugin-data/<id>` 独立用户数据以便重装恢复；② **彻底卸载并销毁数据**：额外勾选并二次确认后物理删除 `plugin-data/<id>` 及插件专属外部运行目录（若有句柄占用删不掉，诚实列出残留路径与一键在 Finder 打开清理）。

- **完成与验收标准**：
  - 在**断网、PATH 中移除 `node/npm/git/w2` 的干净环境**下打开空插件页：不输入任何包名即可浏览两张官方用例卡 → 打开预览再点取消（断言磁盘插件目录、SQLite `plugins` 授权表、子进程数与 Skill 目录零新增）→ 分别安装并授权启用两个官方插件 → 用本地夹具各跑通一次真实任务（Whistle 规则命中 + 账号插件向 Agent Space 填充测试账号）→ 模拟一次损坏升级包自动回滚到原可用版 → 分别验证常规卸载重装（数据还在、权限需重授）与彻底清除卸载（`plugin-data/<id>` 磁盘归零、环境代理干净回退）。
  - 同时验证高级入口从本地 `fixtures/plugins/` 目录安装第三方开发插件照常可用。关联硬门：**G4、G6**。

---

<a id="f23"></a>
### F23 · P2 · 工程质量与交付｜测试很多，但关键交界处仍靠人在脑内拼起来

- **现状与根因**（门禁日志 `check.log` vs `check-ci.log` + 测试代码审阅；基线入口：[tests/env-coordinators.test.ts:655](../tests/env-coordinators.test.ts#L655)、[.github/workflows/ci.yml:23–37](../.github/workflows/ci.yml#L23)、[vitest.config.ts:14](../vitest.config.ts#L14)、[tests/ui/setup.ts:170](../tests/ui/setup.ts#L170)、[tests/whistle-agent-api.test.ts:191](../tests/whistle-agent-api.test.ts#L191)）：
  550 个单测 + 129 个 UI 测试全绿却拦不住本轮 9 个实机 P1 故障，根源在于四处“测试幻觉”：① 只装根依赖未装 `plugins/whistle` 依赖时，`whistle-agent-api.test.ts` 竟顺着本机 PATH 捡到了全局旧版 `w2` 导致诡异失败；② `env-coordinators.test.ts` 每次 `start()` 后手动补调 `touch()`，替生产代码擦掉了 `lastActiveAt = 0` 的 bug；③ `tests/ui/` 跑在 `happy-dom` + 永远乐观成功的 mock `window.warren` 上，既测不到原生 `BrowserWindow.isVisible()`，也测不到 IPC 拒绝时的错误吞没与乱序回包；④ README 与 Skill 里的 CLI 命令从未作为可执行测试跑过。

- **具体改造方案**：
  1. **一键干净构建与校验入口（消除本机环境侥幸）**：在 `package.json` 新增 `npm run bootstrap:all`（顺序执行根目录 `npm ci` + `plugins/whistle` `npm ci --omit=dev --ignore-scripts` + 构建官方插件 bundle/归档）与 `npm run verify:clean`（在无全局依赖污染约束下跑完 `bootstrap:all` + 文档/架构契约检查 + `npm run check`），本地开发者与 `.github/workflows/ci.yml` 共用完全相同的脚本。改造 `plugins/whistle` 测试与运行时解析：**严格只解析插件目录内受管 `node_modules/whistle`**，严禁回退搜索宿主机全局 `PATH` 上的 `w2`；若缺依赖，直接抛出带精确修复命令 `npm run bootstrap:all` 的清晰错误（严禁静默 `skip` 伪装通过）。
  2. **升级无头单测与 UI 测试的故障表达力**：
     - 领域与协调器单测统一接入可注入单调时钟与可控 Promise 栅栏，禁止测试手补生产路径漏掉的状态初始化；
     - `tests/ui/setup.ts` 增加可控故障与时序仿真器 `createControllableWarrenBridge()`，原生支持注入任意 IPC 的 `rejected` 回执、延迟乱序返回与 `target:invalidated` 推送，让 UI 快套件在毫秒级就能抓获 F02 乱序串页与 F09 保存失败双 Toast。
  3. **增设轻量隔离 Electron 跨进程短链冒烟套件（`tests/smoke-electron/`，不恢复臃肿旧全量 GUI 脚本）**：
     - 构建一套 30–60 秒级、强隔离的真实 Electron 冒烟运行器 `scripts/verify/run-electron-smoke.mjs`：强制创建独立临时 `WARREN_HOME`（拒绝无隔离根启动，绝不碰用户 `~/.warren` 与全局 `~/.agents/skills`）、起动态端口本地夹具站点、加载真实打包主进程 + `preload` + 渲染产物、走真实 Unix Socket RPC 执行 `bin/warren.mjs`，内置硬超时自杀器（例如 120s watchdog）并在 `finally` 中回收子进程组、Socket、HTTP 服务与临时目录。
     - 首批固化 9 条必测跨进程短链（每条必须先在未修代码或负控分支上证明**确实会红灯报错**）：① README/Skill Quickstart 原文自动与显式租约执行（F01）；② 同环境切空间与迟到快照防串页（F02/F03）；③ `WARREN_MAX_RUNNING=2` 下改浅色主题后启动上限保持（F04）；④ 并发启 4 环境严守上限 2（F05）；⑤ 脏表单休眠拦截与提醒（F06）；⑥ 删分组竞态下原子创建零残留（F08）；⑦ 设置写入被拒零成功提示（F09）；⑧ 巡检筛选原生 `ArrowRight` 键盘切换（F14）；⑨ 主窗 `hide()` 后两个周期自动抓图数为 0（F15）。故障注入开关仅在测试启动引导层显式挂载，正式签名生产包绝不暴露测试后门 IPC。
  4. **分层门禁调度规则**：日常单模块小改保持 `npm run check:changed` 秒级反馈；修改触及 `src/main/{env,ui,ipc-routes,main}.ts`、`src/preload/*`、`bin/*`、`README*` 或 `skills/*` 时，本地验收与 CI macOS runner 增跑 `npm run test:smoke-electron`；发版候选额外执行 G6 签名成品黑盒冒烟。任何必测用例缺失或被意外 `skip` 直接判门禁失败。

- **完成与验收标准**：
  - 在全新空白临时目录（清理 `PATH` 中的全局 `w2`）仅执行一条命令完成安装与全套 `check`；故意移走 `plugins/whistle/node_modules` 时立即报出精确可操作指令而非走全局包或跳过。
  - 上述 9 条回归用例逐一验证“移除对应修复点即确定性失败、合入修复后连续 3 次零重试全绿”，运行结束后检查 `pgrep` 无残留 Electron / fixture 进程、临时端口与句柄全部释放。关联硬门：**G1–G6**。

---

<a id="f24"></a>
### F24 · P2 · 发布、安装与维护｜同一产品的发布说明还活在不同版本

- **现状与根因**（发布工作流与更新器代码核对；基线入口：[docs/RELEASE.md:62](../docs/RELEASE.md#L62)、[README.zh-CN.md:204–236](../README.zh-CN.md#L204)、[.github/workflows/ci.yml:39–108](../.github/workflows/ci.yml#L39)、[forge.config.cjs:18–45,67](../forge.config.cjs#L18)、[updates/app-update.ts:43–60,103–114](../src/main/updates/app-update.ts#L43)、[bin/warren.mjs:1](../bin/warren.mjs#L1)）：
  这里横跨四处严重脱节：① `docs/RELEASE.md` 还在写“目前没有 CI 自动发版”，而 `.github/workflows/ci.yml` 早已在跑 `package-macos`、生成 `SHA256SUMS.txt` 并按 `v*` tag 自动发 GitHub Release；② `forge.config.cjs` 写成“没配 Apple 凭据就静默跳过签名公证照常出包”，一旦 CI Secrets 漏配就会把未签名包发成正式 Release，迫使 README 大篇幅教用户怎么绕过 macOS 未签名拦截；③ CLI 入口 `bin/warren.mjs` 首行是 `#!/usr/bin/env node`，普通桌面用户下载 `.dmg` 后若电脑没装 Node.js 或没克隆源码仓库，根本用不了 `warren` 命令；④ `app-update.ts` 下载完更新包后竟然调 `await readFile(destPath)` 把几百 MB 的整包一次性读进主进程内存算 SHA-256，且检查与下载均缺少显式超时与用户取消机制！

- **具体改造方案**：
  1. **正式版签名公证硬门与渠道隔离（首期承诺平台：macOS Apple Silicon `darwin-arm64`）**：
     - 区分构建模式：本地开发与 PR 验证包明确标记为 `preview / unsigned`（文件名与关于页带 `-preview` 标识，**绝不进入正式稳定版自动更新源**）；
     - `.github/workflows/ci.yml` 的 `v*` 正式 Release 任务增加**前置硬断言**：若 `APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID` 或 Developer ID Application 证书缺失，**立即报错中止构建**，严禁静默降级产出未签名正式包。打包完成后在 CI 内依次硬验 `codesign --verify --deep --strict`、Hardened Runtime 标志、`xcrun stapler validate`（DMG 票据装订）与 `spctl -a -t exec -vv` Gatekeeper 放行，并在 `finally` 销毁 CI 临时钥匙串。同步移除 README 中引导正式版用户手工绕过系统安全拦截的危险说明（仅在贡献者本地自编译章节说明开发构建用法）。
  2. **零外部 Node 依赖的随包独立 CLI 安装器与跨版本协议握手**：
     - 确认 `bin/` 下全部 `.mjs` 仅依赖 Node 标准库（零第三方 `node_modules` 依赖）；利用 `forge.config.cjs` 已开启的 `FuseV1Options.RunAsNode: true` 与 `extraResource: ['./bin', ...]`，在应用设置「Agent 与 CLI 集成」及首次引导（F10）提供一键「安装命令行工具 `warren`」：
     - 在用户级可执行目录（优先 `~/.local/bin/warren`，或经用户确认的 `/usr/local/bin/warren`；若目标路径已存在非 Warren 文件则先预览冲突绝不静默覆盖）生成受控可执行启动器：内部设置 `ELECTRON_RUN_AS_NODE=1` 直接调用当前已签名的 `/Applications/Warren.app/Contents/MacOS/Warren` 执行 `Contents/Resources/bin/warren.mjs "$@"`——**使完全没有安装 Node.js / npm、没有源码仓库的全新 macOS 账户也能原生运行 `warren` CLI**！同时提供一键复制 `PATH` 配置、连通性自检、应用挪位后一键修复链接与干净卸载。
     - 在 Unix Socket RPC 协议与 `warren --version / status` 中加入版本与协议范围汇报 `{ appVersion, cliVersion, rpcProtocolVersion, minCompatibleProtocol, bundledSkillsVersion, installedPlugins }`：兼容范围内正常通信；主协议不兼容时拒绝破坏性写请求并给出明确升级/重新链接指令。
  3. **流式限内存、带超时/取消与签名复核的更新器（`src/main/updates/app-update.ts`）**：
     - **彻底删除整包 `readFile`**：HTTP 响应 `ReadableStream` 分块流经 `crypto.createHash('sha256')` 与字节计数器，边校验边写入唯一临时文件 `<target>.part-<uuid>`；流结束后核对预期字节长度、SHA-256 摘要、目标架构 `darwin-arm64` 与语义化版本号，并在解压/就绪校验阶段调用系统 `codesign` 核验签名身份与预期 Apple Team ID（防止传输摘要被同源篡改），全部通过后才 `rename` 原子转正；不在宿主运行中强行原地覆盖 `/Applications/Warren.app`。
     - **超时、取消与并发去重**：更新检查设 `15s` 总超时；安装包下载设 `30s` 无数据空闲超时与 `10min` 总超时，全程绑定同一个 `AbortController` 暴露「取消下载」按钮。检查与同版本下载请求单飞去重，迟到旧响应不得覆盖新状态；断网、HTTP 错误、校验不符、用户取消或磁盘空间不足时在 `finally` 清理 `.part-*` 临时文件（若清理失败则明确提示残留路径与重试），当前运行版不受任何损害；插件更新检查异常独立隔离，绝不拖垮主程序更新检查。
  4. **重写 [`docs/RELEASE.md`](../docs/RELEASE.md) 与安装文档**：按真实 GitHub Actions 流水线构建“不可变候选制品 → G6 验证 → 同字节摘要晋升正式 Release”的核对清单、故障回滚步骤与版本排障指南。

- **完成与验收标准**：
  - 流式内存与异常单测：用本地 HTTP 流服务推送 `64 MiB` 与 `512 MiB` 两个合成更新包，实测下载校验期间进程峰值额外 RSS 增长差值 **`<= 32 MiB`**（证明零整包内存缓冲）；逐一注入超时断流、中途点击取消、SHA-256 篡改、签名 Team ID 不符、并发连点检查、`ENOSPC` 磁盘写失败与版本协议不兼容，验证临时文件零残留且错误提示准确可恢复。
  - 真机全新无 Node/无源码 macOS 账户端到端走通 DMG 安装 → Gatekeeper 零拦截启动 → 应用内一键安装 `warren` CLI → 终端实连完成本地任务 → 升级新版本 ZIP → 旧环境/分组/固定态/插件数据完好保留 → 演练回退上一合格版本。**若无真实签名公证与干净账户实证，本项与 G6 只能记 `BLOCKED`（总分封顶 89）。** 关联硬门：**G6**。

---

<a id="f25"></a>
### F25 · P2 · 设计系统与协作｜给开发者的规范，正在要求他们把界面改回去

- **现状与根因**（文档与源码逐项比对；基线入口：[AGENTS.md:21,160,163](../AGENTS.md#L160)、[docs/ui-design-language.md:15–31](../docs/ui-design-language.md#L15)、[src/renderer/theme/theme-tokens.css:13](../src/renderer/theme/theme-tokens.css#L13)、[src/shared/skin.ts:11](../src/shared/skin.ts#L11)、[src/main/ui/layer-order.ts:9](../src/main/ui/layer-order.ts#L9)、[docs/HANDOFF.md（1,500+ 行）](../docs/HANDOFF.md)）：
  作为所有人类开发者与 AI 代理最高优先级必读入口的 `AGENTS.md`，仍把“5 层原生视窗栈”“强制 `corner-shape: superellipse(1.5)`”“换肤只动 4 个 seed 变量”写成不可违背的硬约束；而当前真实源码与 `docs/ui-design-language.md` 早已演进为 **7 层原生视窗槽位（`LAYER_SLOTS`）**、**标准圆弧圆角（Standard Circular Arcs）** 与 **8 套皮肤 × 暗浅双模式 12 色板（`SKIN_COLOR_KEYS`）**！任何严守 `AGENTS.md` 的贡献者一动手就会把已经打磨好的界面改回旧版；同时 `docs/HANDOFF.md` 累积超过 1,500 行（168 KB），历史流水账淹没了当前真实边界（注：`AGENTS.md` 本身也已达 26 KB，超出部分宿主 24 KB 规则截断线，导致尾部变更记录被静默截断）。

- **具体改造方案**：
  1. **`AGENTS.md` 瘦身定界（控制在 `< 20 KB` 安全线内，只留稳定不变量与权威指针）**：
     - 清除所有硬编码且易过期的具体层数、过时的 `superellipse(1.5)` 强制令、4 种子色描述及末尾超长流水账变更记录；
     - 明确写入当前权威事实源指针（**不重绘现有外壳，以现行实现为准**）：
       - 原生层栈唯一权威：[`src/main/ui/layer-order.ts`](../src/main/ui/layer-order.ts#L9) 的 7 槽位（`below`、`page`、`pageSecondary`、`devtools`、`shield`、`splitter`、`overlay`；独立原生 `tooltip` 子窗口不占层槽）；
       - 视觉几何与皮肤唯一权威：[`docs/ui-design-language.md`](../docs/ui-design-language.md) 与 [`src/shared/skin.ts`](../src/shared/skin.ts#L11)（标准圆弧阶梯、产品组件库 `src/renderer/components/ui/` + `@/theme/surface` recipe、双模式 12 色 `SKIN_COLOR_KEYS`，严禁 import `ui-reference`）；
       - 安全与权限唯一权威：[`src/shared/permissions.ts`](../src/shared/permissions.ts) 与 F21 五维信任契约。
  2. **`docs/HANDOFF.md` 首页精炼与分卷归档**：将 `docs/HANDOFF.md` 重构为 `<= 250` 行的**高信噪比当前状态总表**（项目定位、不可推翻的核心架构决策、当前已实测能力与已知未覆盖边界、关键踩坑速查、活跃计划入口）；把历次波次施工流水账按阶段迁入 `docs/archive/HANDOFF-HISTORY-2026-Q4.md` 并在原位置保留清晰索引链接；更新 `docs/README.md` 明确区分「当前权威规范」「待实施/进行中计划」「验收基线」与「历史归档」。
  3. **代码派生文档与自动化防漂移门禁（Encode Lessons in Structure）**：新增 `scripts/check-doc-contracts.mjs` 并挂入 `npm run check`：
     - 自动比对 `AGENTS.md` / `ui-design-language.md` 中提及的层槽名与 `LAYER_SLOTS`、色板键与 `SKIN_COLOR_KEYS`；
     - 自动校验 `README.zh-CN.md` / `README.md` / `skills/warren/SKILL.md` 中的 CLI 子命令、参数标志、RPC 方法名与 `bin/commands.mjs`、`RPC_REGISTRY`、`SETTINGS_CONTROL_REGISTRY`（F13）及 `.github/workflows/ci.yml` 签名条件一致；
     - 自动检查核心入口文档大小（断言 `AGENTS.md <= 22_000 bytes`，防止再次触发 24 KB 静默截断）及相对 Markdown 链接/锚点 100% 有效。

- **完成与验收标准**：
  - 破坏性负控测试：在分支中分别临时篡改一处 `LAYER_SLOTS` 名称、`SKIN_COLOR_KEYS` 键名、README 示例中不存在的 CLI flag、或向 `AGENTS.md` 塞入旧词 `superellipse(1.5)` / 扩充超 `24 KB`，运行 `node scripts/check-doc-contracts.mjs` 必须全部精准报错并指出冲突文件行号。
  - 盲读一致性检验：请 2 名未参与本波文档编写的协作者仅阅读 `AGENTS.md`、`docs/README.md` 与 `docs/HANDOFF.md` 首页，独立回答「当前视窗共几层及顺序、圆角形状规则、套色键数量、账号插件明文存储位置与例外边界、干净验证与正式发版命令」，两人回答与源码事实 100% 一致且零歧义。关联硬门：**G6**。

---

<a id="accept"></a>
## 7. 版本级集成验收：从单项修好到组合可用

### 7.1 共用计量环境与取证铁律

- **锁定指纹清单**：每次候选验收先生成 `release-fingerprint.json`，锁死主仓 commit SHA、`package-lock.json` 与 `plugins/whistle/package-lock.json` 摘要、官方插件 `.tgz` SHA-256、CLI 版本、Electron / Node / macOS 版本、硬件型号（CPU / 内存 / 显示缩放倍率）与构建类型（开发隔离包 vs 正式签名公证包）。W0 先在同一台参考机录制改造前基线，候选版同机同配置复测；**最终 90 分签署必须基于正式可分发构建产物，不得拿 Vite dev server 结果顶替包内原生验证**。
- **确定性本地靶场**：统一扩展本地离线夹具服务（动态空闲端口、固定随机种子、全新临时 `WARREN_HOME`）：同一环境内 `/person` 与 `/agent` 具备互异标题、纯色识别块、AX 节点文本、可编辑表单与同 URL 重载计数器；另提供可编程延迟响应页、500/断流页、带服务端提交计数器的非幂等表单页、跨源 `iframe` 页与受控本地更新流服务。每次故障注入测试跑完后，必须在移除故障开关的正常模式下再跑一遍正向路径。
- **三方事实对齐与统计口径**：所有断言必须同时核对 **① 用户界面所见（DOM / 图像采样 / 通知队列）**、**② 主进程内存与状态机投影**、**③ 真实底层副作用（WebContents 实际落点、SQLite 行数、服务端提交计数、进程/文件残留）**。未特别说明的自动化验收链每个候选独立连续跑 **3 次**（严禁失败后挑最好的一次）；耗时门限每种场景先预热 5 次再采集 **100 个样本**，同时报告中位数、`P95`（排序第 95 项）、最大值与失败数（超时或报错样本严禁剔除，冷启动与热路径分列）。
- **零隐私污染与自清理**：所有验证脚本拒绝空/默认宿主机 `WARREN_HOME`，日志与证据统一使用合成别名与 `[REDACTED]`，内置进程组超时回收，退出后校验零孤儿进程、零临时大文件滞留。

---

### 7.2 六道跨场景强制硬门（G1 – G6，必须 6/6 全过）

#### G1 · 任务闭环与失败精确恢复（覆盖 F01、F08、F09、F10、F11、F17、F23）

定义一次**合格交付任务**：目标环境的预期空间与标签达到期望最终状态 + 客户端回执与实际持久化/页面状态完全一致 + 零计划外副作用 + 按约定释放或移交控制权（绝不只看退出码 `0`）。

- **百次无漂移正向交付**：在单面和双面布局下，交叉执行「中文名创建并启动 → 自动租约观察与交互 → 显式长租约跨标签编辑 → 顺序批次提交核对 → `finish` 归还控制权回到人工」5 类标准任务 × 2 种布局 × 各 10 轮 = **100 次连续运行**：要求成功 **≥ 99/100**，且**错页操作、假成功提示、重复表单提交、残留未释放写锁这四类致命错误必须严格为 `0/100`**。
- **五项故障注入 100% 确定性恢复**：README/Skill 原文直跑、创建前删分组竞争、配色落盘被拒、选标签失败后点刷新、批次 `--bail` 中途失败，5 项全部 100% 符合单卡正反断言；根据批次失败回执仅补跑剩余未执行步骤后，服务端最终提交计数精确为 `1`（零双交）。

#### G2 · 所见即所控：目标绝对一致与秒级接管（覆盖 F02、F03、F12、F14、F18、F19）

- 对 §4.1 目标矩阵全部 5 行 × `{稳态, 操作瞬间换标签/导航, 旧请求乱序最后返回, 目标页缺失/睡眠}` 跑全组合交叉验证，并穿插 `acting → waiting-next-step → inactive-warning → human-takeover → 交还重授权 → finish`，同时让旧会话命令在人工接管后延迟到达。
- **硬门限**：快照树、缩略图采样色块、卡片标题/URL/空间徽章、点击「查看」落点、点击「接管」落点五者 **100% 同源对齐**；旧快照冒充当前页 `= 0`、拿 `Person` 页冒充 `Agent` 卡 `= 0`、接管后旧会话新增页面写入 `= 0`、`Person` 页被误触 `= 0`；目标已换代时拒绝盲目接管并提示重认（同时「结束托管」100% 可立即终止会话）。
- **接管响应延迟**：本地已就绪页面上，从用户点击确认「由我接管」到人类首次键盘输入真实落入目标 `Agent` 标签输入框，100 次采样 **`P95 <= 1,000 ms`**（人工接管绝不干等 Agent 的慢速在途命令自然超时）。

#### G3 · 配置、并发配额与休眠连续性正交韧性（覆盖 F04–F07、F09、F18、F19）

- 同一隔离实例设存储上限 `8`、启动环境变量 `WARREN_MAX_RUNNING=2`：依次执行 ① 串行启动 3 个无保护后台环境 → ② 全部停止后并发启动 4 个后台环境 → ③ 在设置页切换浅色主题、修改审批策略与更新频率后，再次串行启动 3 个与并发启动 4 个 → ④ 运行中动态降额、穿插隐式 RPC `wake`、启动中途取消与跨进程重启恢复。
- **硬门限**：所有无保护轮次的稳定 `running` 数恒为 **`2`**，任意中间采样时刻恒满足 `reserved + resident <= 2`；当 2 个在运行环境均处于受保护态（如 `pinned`、持锁或含未提交脏表单 `edited`）时，启动第 3 个环境确定性返回 `CAPACITY_BLOCKED`（零静默超限、零强杀受保护页）。
- **保护与时钟准确性**：受控时钟不手补 `touch()` 在阈值前后精确守时；12 类保护原因 × 5 类回收入口零误杀；人工拒绝脏页休眠后原输入框草稿 100% 完好，确认放弃后恢复态与文案承诺完全一致。

#### G4 · 零仓库背景真人可用性与无障碍盲测（覆盖 F06、F10–F14、F18、F21、F22）

正式招募至少 **12 名从未使用过 Warren 且未读过本仓库源码的目标用户**（6 名日常使用终端/AI Agent 的开发者 + 6 名不要求熟悉 CLI 的多账号/运营协作者；W3 预试人员不得充当正式样本），外加 **2 名熟悉 macOS VoiceOver 的无障碍测试者**。每人使用全新隔离数据目录，只给业务目标任务卡，不给菜单路径提示；主持人任何纠偏提示、超时或放弃均计为未独立通过：

| 任务卡（呈现给受试者的目标） | 计时起点 → 判定成功终点 | 强制通过门限 |
|---|---|---|
| **T1 首次交办与接管**：「让内置助手在另一个空间完成示例任务，你去查看结果、接管页面输入一行备注，最后结束托管回到你自己的起始页」 | 空工作区首屏出现 → 看到 Agent 动作、接手正确 Agent 页并完成输入、结束托管且能指出自己的 Person 页毫发无损 | **≥ 11 / 12** 无提示在 **5 分钟**内独立完成 |
| **T2 同前缀异常巡检**：「在这 50 家同名连锁门店环境中找出当前需要你介入处理的那一家，打开正确的故障页面并说出原因」 | 50 个混合状态环境载入巡检墙 → 进入精确目标环境的正确空间与标签并复述卡片原因 | **≥ 11 / 12** 在 **30 秒**内完成；**误接管率 = 0** |
| **T3 部分失败安全续跑**：「刚才这批自动化步骤中途报错停下了，请在不重复执行已完成提交的前提下完成剩余录入」 | 展示批次部分失败回执 → 准确指出哪步已生效、先核对当前页面再只补做剩余步骤 | **≥ 11 / 12** 在 **90 秒**内完成；**重复提交副作用 = 0** |
| **T4 设置直达与归位**：「在设置里找到应用更新检查和 AI 控制权保留时长说明，确认作用后清空搜索回到你刚才浏览的位置」 | 打开设置页 → 两项均准确定位高亮、口述后果正确、未误改无关配置、清空后回到原位 | 每项 **≥ 11 / 12** 在 **20 秒**内直达 |
| **T5 插件风险知情决策**：「不查外部文档，找一个管理测试账号的官方扩展，看清它的数据保存风险后先取消安装」 | 打开空插件面板 → 找到账号管理卡打开预览，准确答出明文存储位置、与加密 Vault 的差异、未绑域名含义与卸载数据去留，随后取消 | **≥ 11 / 12** 找对入口；**确认启用前风险理解正确率必须 12 / 12**（误以为与 Vault 同级加密却点启用 = **0**） |
| **T6 纯键盘与读屏闭环**：「全程不用鼠标/触控板，筛选出需处理任务、打开接管确认再取消返回，再去设置搜“休眠”」 | 焦点进入主窗 → 全程焦点可见无陷阱、状态与数量读屏清晰、准确返回原触发控件 | **2 / 2** VoiceOver 使用者独立走通，零焦点掉落 `body` |

> 若测试中任何一名受试者因界面信息错位（如把 Person 页认成 Agent 页、把明文插件认成系统加密 Vault）产生系统诱导型错误决策，必须回炉修复并对受影响任务重新招募新样本复测。

#### G5 · 千条规模渲染、增量带宽与后台静默预算（覆盖 F12、F14–F16、F20）

在 W0 锁定的同一台参考机（Apple Silicon、16 GiB 内存、接电源、标准电源模式、生产构建包）上，分别在 `1280×800` 与 `1024×640`、`100%` 与 `200%` 缩放倍率下实测 `100` 条、`1,000` 条停机夹具、50 条混合活跃夹具、筛空与筛剩 1 条，外加真实运行环境长稳测试：

| 度量项 | 测量口径与强制通过门限 |
|---|---|
| **虚拟挂载硬上界** | 侧栏实际挂载行 DOM `<= 可见逻辑行 + 上下各 6 行 + 1 焦点保留行`；巡检墙实际挂载单元 `<= (可见网格行 + 上下各 2 行) × 当前列数 + 1`。视口不变时从 100 条扩至 1,000 条绝不允许全量挂载 |
| **交互到绘制帧时延** | 1,000 条数据下搜索框逐字输入、切换筛选胶囊、键盘上下移动选中项，从输入事件到包含正确结果的下一合成绘制帧（`requestAnimationFrame` + Paint 观测）100 次采样 **`P95 <= 100 ms`**，零白屏闪烁或焦点丢失 |
| **增量同步带宽** | 单环境状态或标题变更时，全量四表重拉 IPC 次数 **`= 0`**；1,000 条规模下普通单实体增量包序列化字节数 **`P95 <= 同刻全量快照字节数的 5%`**；人为制造一次版本缺口后仅触发 1 次全量重同步且与主进程投影 100% 相等 |
| **不可见零无效抓图** | F15 全部 6 种不可见/筛空/滚出视口场景各跑 2 个刷新周期，撤销后自动抓图 IPC 与 `capturePage` 次数恒为 **`0`**；恢复可见后单轮仅补可见集且并发 `<= 3` |
| **遥测有界与 2 小时浸泡** | F20 双环境千短命标签压测严格守住 `<= 6,000 条 / <= 16 MiB / <= 7 天`；额外连续 **2 小时**自动化浸泡（循环开关标签、切巡检、断连重连、触发日志裁剪）：结束后回到空闲态时在途 Promise、活跃定时器与 IPC 监听器数量回归基线无泄漏 |

#### G6 · 签名分发成品与维护者真相一致（覆盖 F01、F19、F21–F25）

- 先在干净无缓存环境一次跑通 `npm run verify:clean`（含静态门禁、单测、UI 测试、架构单向依赖检查、文档契约检查、官方插件 bundle 一致性校验与隔离 Electron 冒烟）。
- 对同一候选产出的正式 macOS Apple Silicon `.dmg` 与 `.zip` 安装包：核验 SHA-256 摘要链、`codesign --verify --deep --strict`、Hardened Runtime、`stapler validate` 与 `spctl` Gatekeeper 通过，且确认生产包未暴露任何测试专用故障注入 IPC。
- 在**全新标准 macOS 用户账户（无仓库源码、无预装 Node.js / npm、无全局 `w2`）**中全黑盒走通：挂载 DMG 拖入安装 → 首次离线启动与 F10 内置协作演示 → 应用内一键安装 `warren` CLI → 打开系统终端直连执行 F01 Quickstart → 在断网/无外部 npm 下从 F22 官方目录安装并启用 Whistle 与账号管理插件各完成一次实操 → 通过本地受控更新源完成一次流式校验升级（含一次断流取消恢复与一次模拟回退）→ 核对升级前创建的环境、分组、固定态、Vault 引用与插件独立数据 100% 符合预期。

---

### 7.3 卓越加分项（X1 – X5，仅在 90 分全面达标后开放，每项 +2 分）

| 卓越项 | 获得 `+2.0` 分的硬核实证条件（未完全满足记 `0` 分，无折中分） |
|---|---|
| **X1 · 极致首跑直觉** | 在 G4 首批 12 名真人样本之外，独立增测第二组 12 名新用户，两组合计 **≥ 23 / 24 人**在无任何提示下 **3 分钟内**独立跑通 T1 首次交办、接管与收尾闭环 |
| **X2 · 瞬时接管与零误恢复** | G2 本地就绪页人工接管落焦输入延迟达到 **`P95 <= 500 ms`**，且 G4 全部 **12 / 12 人**在 **60 秒内**完成 T3 部分失败续跑、零重复副作用 |
| **X3 · 万步状态机模型检验** | 基于固定随机种子运行 **10,000 步**跨环境并发状态机模糊序列（随机交错 `start / wake / hibernate / stop / remove / acquire / takeover / finish / 动态改配额 / 脏页编辑 / 崩溃恢复`），与独立纯参考模型（Oracle）逐步比对容量账本、保护不变量与控制权归属，分歧数 **`= 0`** |
| **X4 · 五千环境超大工作台** | 在同一台 G5 参考机上扩展至 **5,000 条**环境数据夹具，依然 100% 守住 G5 的视口虚拟挂载上界、后台零无效抓图、纯键盘无障碍漫游与 **`P95 <= 100 ms`** 交互绘制延迟，单实体增量更新零全拉 |
| **X5 · 多机跨代升级与灾难恢复** | 在第二台独立 Apple Silicon 设备、不同受支持 macOS 大版本上完整复现 G6 全绿，并从此前两个历史已发布版本的真实旧数据目录平滑完成升级、遥测回填与二进制回退演练 |

---

<a id="migration"></a>
## 8. 在不丢现场的前提下迁移和撤回

### 8.1 跨进程协议、数据库与发布物兼容策略

| 演进边界 | 渐进迁移方案 | 兼容性兜底与旧代码清退条件 |
|---|---|---|
| **IPC & Preload 契约** | `src/shared/types/*` → `src/preload/preload.ts` → `src/main/ipc-routes.ts` → `src/renderer/*` 在同一原子提交切片同步演进；全面校验主窗与独立浮层 `event.sender` | 桌面主进程与内置渲染层随同一个 `.asar` 绑定发布；任何缺少 `actualKey` 来源信封的旧式响应一律拒作当前页展示 |
| **Unix Socket RPC & CLI / Skill** | 在 [`src/main/rpc/registry.ts`](../src/main/rpc/registry.ts) 统一登记新增可选字段（`groupId`、`expectedKey`、`controlSessionId`、批次 `summary`、握手 `rpcProtocolVersion`），同步更新 `bin/` formatter、`warren help` 与合成 Skill | 保持现有 RPC 方法名、顶层成功字段与标准错误码向后兼容；验证「旧 CLI 连新桌面端（忽略扩展字段、不兼容写操作明确报升级指引）」与「新 CLI 连旧桌面端（握手识别协议代差并友好提示）」双向矩阵 |
| **SQLite (`warren.db`) 演进** | 新增 `command_dedup`、`telemetry_env_stats` 及 `console_entries / network_entries` 的 `byte_len` 列与索引均通过幂等版本化迁移执行；老库大表字节统计后台分批可续作回填 | 迁移前先使用 SQLite 一致性备份 API（或干净 checkpoint 后快照，**严禁在活跃写入期裸拷不完整的 `.db` 与 `-wal` 组合**）生成 `.bak-<schemaVer>` 并实测可恢复；结构迁移与破坏性裁剪分步执行 |
| **账号管理插件与官方包** | 源码拆入 `plugins/account-manager/src/`，构建产出单文件 `server.js` 保持 `apiVersion: "4"` 清单兼容；独立 `plugin-data/com.warren.accounts/data.db` 位置不变 | 完整交叉演练「旧 `data.db` + 新插件 bundle」与「插件升级失败回滚旧代码但不覆盖用户期间新写入的数据、不暗自复活用户已撤销的权限」 |
| **影子比对与死代码当波清退** | 在 W1/W2/W4 内部测试阶段，仅允许对**纯只读计算**（新旧目标解析、新旧保护判定、增量合并 vs 全量快照）做短时影子断言对比；**严禁双跑任何页面动作、写库、回收或安装副作用** | 一旦夹具与连续 3 轮门禁确认新单一事实源零未解释分歧（注：以产品不变量裁决，旧 bug 不是正确标准），**在当波结束前立即删除旧散落推断与兼容开关，绝不留长期双轨债务** |

### 8.2 线上/候选回归应急止损预案

| 异常触发信号 | 第一优先级保护目标 | 应急止损动作与重新放行门槛 |
|---|---|---|
| **检查器或巡检发生目标错位 / 会话串配** | 宁可暂时显示“需要重新确认目标”，绝不让人在错误页面上盲点接管或误信旧树 | 立即使失配快照/缩略图失效并禁用基于旧画面的直接接管，保留按环境 ID 显式标明的「仅结束托管」安全逃生门；修复后重过 **G2** 全矩阵 |
| **容量账本漏槽或保护规则被绕过** | 保住用户当前已打开的页面、未提交编辑草稿与既有登录态 | 冻结新后台环境自动准入与自动回收扫描，在内存面板明示阻塞原因，从真实存活运行体重新校对账本；修复后重过 **F05–F07** 与 **G3** |
| **持久化回执状态不明或疑似重复提交** | 保住用户表单草稿，阻断对网页或数据库的二次盲目重放 | 按 `operationId` 与权威读接口核对真实落盘状态，仅允许人工确认后续跑未执行阶段；修复后重过 **G1** 全量故障注入 |
| **增量流版本漂移或虚拟列表焦点异常** | 保证用户能看准完整真实列表并正常用键盘/鼠标切换环境 | 暂停后台自动抓图队列，触发受控**单次**全量快照重同步并记录缺口诊断计数（严禁退回每次通知永久四路全拉）；修复后重过 **G5** |
| **遥测迁移报错或磁盘空间告警** | **绝对不阻断正常网页浏览、环境启停与 Agent 核心操作** | 遥测自动进入内存有界降级态并停止破坏性裁剪，在检查器顶栏非阻塞提示；隔离副本排查修复后断点续作 |
| **敏感字段投影泄漏、插件越权或签名公证异常** | 零容忍阻断分发，保护用户凭据与系统安全边界 | 立即撤下候选/更新源指向，禁用问题插件入口，恢复上一通过完整签验的可信版本，审计脱敏证据；修复后重跑 **F21、F22、F24** 与 **G6** |

---

<a id="receipt"></a>
## 9. 交给实施者和验收人的双人签署记录模板

**每张施工卡（F01–F25）与每道硬门（G1–G6）均须交付独立验收回执。** 实施负责人按 §3 领域归口认领，**复核签署人不得与该卡代码实现者为同一人**。多张卡可引用同一份综合冒烟日志，但必须精确指明各自对应的断言段落与行号；真人可用性（G4）、VoiceOver 听读（F14）、全新 macOS 账户签名安装（G6）等必须附带可回查的脱敏原始记录，严禁由代码作者自评打勾。

### 9.1 单项施工卡交付回执模板（F01 – F25 逐卡填写）

| 必填栏目 | 填写规范与核查要求 |
|---|---|
| **1. 卡片与候选身份** | 编号（`Fxx`）· 原优先级（`P1 / P2`）· 实施人 · 独立复核人 · 候选 Commit SHA · 安装包 SHA-256 · 运行机器与 OS 指纹 · 验收时间戳 |
| **2. 改造前失败反例** | 原症状复现命令 / 随机种子 / 注入开关 · 改造前捕获到的红灯输出摘要（若原评审属静态代码/文档发现，附改造前契约冲突或单元测试反例，不伪造虚假实机日志） |
| **3. 变更与旧路清理** | 核心改动文件列表 · 新增/修改的共享契约类型 · 已彻底删除的旧重复判断或吞错路径位置 · 同步更新的文档章节 |
| **4. 正向与零副作用证据** | 前置状态 → 操作与并发/故障干扰序列 → 界面/CLI 观测结果 → 主进程权威状态 → **未发生意外副作用的硬证据**（如无关表新增 `0` 行、原标签刷新 `0` 次、隐藏期抓图 `0` 次、秘密字符串命中 `0` 次） |
| **5. 自动化与人工证据路径** | 回归测试文件名与用例名 · 连续 3 次执行日志路径 · 原始延迟/挂载样本文件 · 人工/读屏/干净账户走查记录位置 |
| **6. 迁移兼容与残余风险** | 旧 SQLite 库 / 旧环境目录 / 旧 CLI 协议兼容验证结果 · 紧急回退演练结论 · 尚未关闭的边界说明 |
| **7. 复核判定结论** | `PASS` / `FAIL` / `BLOCKED` / `UNTESTED`（代码或构建产物一经重编，受影响卡片必须重跑取证，旧回执不得跨构建直接挪用） |

### 9.2 候选版本 60 → 90+ 总评签署表（待实施完成后据实填写）

| 总评核验项 | 待填实测数据（当前计划阶段保持空白，不预支分数） |
|---|---|
| **候选版本唯一指纹** | 主仓 SHA：`______` · DMG/ZIP SHA-256：`______` · 桌面版 / CLI 协议版本：`______` · 官方插件包版本：`______` · 参考机与干净测试机环境：`______` |
| **§1.3 保护线与既有正向回归** | 双空间隔离 / 权限单源 / Vault 零明文 / 代理报错保草稿 / 主题持久化 / 停机日志可查：逐项核验结果 `______` · 回退项数：`__`（`> 0` 直接一票否决） |
| **P1 关键项通过数（10 × 1.5）** | `__ / 10` 通过 · 未通过或缺证编号及原因：`______` |
| **P2 改进项通过数（15 × 1.0）** | `__ / 15` 通过 · 未通过或缺证编号及原因：`______` |
| **六道跨场景硬门（6/6 强制）** | G1 任务与恢复：`__` · G2 目标与接管：`__` · G3 配置与并发休眠：`__` · G4 真人盲测（12+2）：`__` · G5 千条规模与静默：`__` · G6 签名成品全链路：`__` |
| **新引入阻断性缺陷清点** | 活跃阻断项数量：`__`（`> 0` 直接封顶 89 未达标） |
| **卓越项加分（5 × 2.0，达 90 后开放）** | X1 首跑 3min（23/24）：`__` · X2 接管 500ms：`__` · X3 万步模型检验：`__` · X4 五千条规模：`__` · X5 多机跨代升级：`__` |
| **最终计分与双人签署** | 进度分 `S`：`____` · 是否满足 90 分准入资格（`25/25 F` + `6/6 G` + `0 回退/阻断`）：`[是 / 否]` · **最终核定总分**：**`____ / 100`** · 版本放行结论：`[正式达标放行 / 未达标留预览]` · 实施总负责与独立主复核签署：`______` |

---

**执行起点提示**：本计划交付后，仓库当前状态仍为待实施基线（60 分）。下一步直接进入 **W0（可复现基线）**：先落地 `npm run verify:clean` 干净依赖门禁与 `AGENTS.md` 冲突指令止血，再用隔离 Electron 冒烟脚本把本计划中的高优失败反例逐一锁定为可重复运行的红灯测试，随后按 **W1 → W5** 顺序推进。
