# docs 阅读顺序

本目录按四类归口索引，**不要按文件名顺序通读**。找当前权威规则看第 ① 类，查 60→90+ 重构方案看第 ② 类，追溯专项设计看第 ③ 类，查早期施工流水账看第 ④ 类。

---

## ① 当前权威规范

| 文档 | 职责 |
| --- | --- |
| [`HANDOFF.md`](HANDOFF.md) | **接手第一入口**：产品定位（L1→L4）、七大单一事实源架构、不可推翻的安全与设计边界、W0–W5 能力状态与高频踩坑速查 |
| [`PRD.md`](PRD.md) | 产品需求、核心对象模型与 CLI 契约（§8 已按实现校准） |
| [`ui-design-language.md`](ui-design-language.md) | 设计语言权威：标准圆弧圆角、7 层原生视窗槽位、双模皮肤与 12 色键派生契约 |
| [`PLUGIN-CAPABILITY-DESIGN.md`](PLUGIN-CAPABILITY-DESIGN.md) | 插件能力边界、受控 Cookie 通道（§9 `storage.cookie.port`）与前后端契约 |
| [`DEPENDENCY-POLICY.md`](DEPENDENCY-POLICY.md) | 依赖治理与定期升级规范（禁用 `latest`、Electron 月度周期、`@types/node` 锁定） |
| [`RELEASE.md`](RELEASE.md) | 构建、Developer ID 签名、公证、随包 CLI 分发与更新发布流程 |

---

## ② 60 → 90+ 可信协作重构主计划

| 文档 | 职责 |
| --- | --- |
| [`WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md`](WARREN-TRUST-AND-DELIVERY-PLAN-2026-12-25.md) | **当前重构总纲**：25 项发现全量映射（F01–F25）、七大单一事实源目标架构、W0–W5 施工顺序及 G1–G6 / X1–X5 定量判分标准 |
| [`WARREN-UIUX-V2.1-DELTA-PLAN.md`](WARREN-UIUX-V2.1-DELTA-PLAN.md) | **v2.1 残余施工单**：双盲差分裁决（67 项 `DELTA_V21`）、`NEW-01`/`NEW-02` P0 止血与 Wave Δ-0..Δ-4 执行蓝图 |
| [`WARREN-PRE-RELEASE-HUNT-PROMPT-V1.md`](WARREN-PRE-RELEASE-HUNT-PROMPT-V1.md) | **发布前全量验收指南**：7 并发双盲猎虫、独占全量门禁、42 项 MiniWoB++ 基准与封板十项硬门禁 |
| [`examples/quickstart-manifest.json`](examples/quickstart-manifest.json) | 与中英文 README、`skills/warren/SKILL.md` 及内置起始页同源的 Quickstart 自动/显式租约命令清单 |

---

## ③ 历史专项方案与演进设计

### 阶段性重构与架构蓝图

- [`CODE-ARCHITECTURE-QUALITY-PLAN-2026-11-27.md`](CODE-ARCHITECTURE-QUALITY-PLAN-2026-11-27.md) — 全仓零 Shim 代码质量与架构改造记录（Wave 0–4 已落地）
- [`WARREN-2.0-ARCHITECTURE-PLAN.md`](WARREN-2.0-ARCHITECTURE-PLAN.md) — Warren 2.0 重构架构蓝图（叠层根治、停靠式 DevTools、插件 2.0、CLI v2）
- [`SHELL-LAYOUT-INTERACTION-PLAN-2026-11-26.md`](SHELL-LAYOUT-INTERACTION-PLAN-2026-11-26.md) — 两层壳布局、交互重整与 AI 操作蒙层改造计划
- [`SHELL-VISUAL-INTERACTION-REFINEMENT-PLAN-2026-11-26.md`](SHELL-VISUAL-INTERACTION-REFINEMENT-PLAN-2026-11-26.md) — 外壳微立体质感、身份微彩与交互减负计划
- [`PLUGIN-ECOSYSTEM-2.0-PLAN.md`](PLUGIN-ECOSYSTEM-2.0-PLAN.md) — 双业务插件全栈重构与插件 Skill 自动注入计划
- [`PRODUCT-ARCHITECTURE-2026-10-17.md`](PRODUCT-ARCHITECTURE-2026-10-17.md) — 早期产品架构总览
- [`SPACE-BACKGROUND-PLAN-2026-10-20.md`](SPACE-BACKGROUND-PLAN-2026-10-20.md) — Space 双空间、静默后台与全局地址历史方案
- [`REMAINING-PLAN-2026-10-16.md`](REMAINING-PLAN-2026-10-16.md) — 批次 A–G 剩余工作施工计划与实测记录
- [`EXECUTION-PLAN-2026-10-17.md`](EXECUTION-PLAN-2026-10-17.md) — 2026-10-17 专项执行计划（含解包扩展实验）

### 浏览器操控、内核与网络

- [`BROWSER-CAPABILITY-PLAN.md`](BROWSER-CAPABILITY-PLAN.md) · [`BROWSER-CAPABILITY-DEEP-DIVE.md`](BROWSER-CAPABILITY-DEEP-DIVE.md) · [`BROWSER-CAPABILITY-PORT-PLAN.md`](BROWSER-CAPABILITY-PORT-PLAN.md) · [`BROWSER-CAPABILITY-RESEARCH.md`](BROWSER-CAPABILITY-RESEARCH.md) — 页面操作、元素定位、动作可用性与隔离世界调研/设计
- [`TAB-MODULE-PLAN.md`](TAB-MODULE-PLAN.md) — 标签模块与持久化设计
- [`NET-INTERCEPT-PLAN.md`](NET-INTERCEPT-PLAN.md) — 内置环境级网络拦截、HAR 录放与临时放行
- [`WHISTLE-PLUGIN-PLAN.md`](WHISTLE-PLUGIN-PLAN.md)（当前实现）· [`WHISTLE-PROXY-FEASIBILITY.md`](WHISTLE-PROXY-FEASIBILITY.md)（早期调研） — Whistle 多实例代理插件与 `trustedCa` 单环境验签
- [`CHROME-SHELL-PLAN.md`](CHROME-SHELL-PLAN.md) · [`ELECTRON-REALISM-PLAN.md`](ELECTRON-REALISM-PLAN.md) — 内核选型实测与不换内核的真实度加固

### CLI、Agent 能力与基准评估

- [`AGENT-CLI-AND-BROWSER-OPS-DEEP-RESEARCH.md`](AGENT-CLI-AND-BROWSER-OPS-DEEP-RESEARCH.md) · [`CLI-AND-BROWSER-OPS-V3-PLAN.md`](CLI-AND-BROWSER-OPS-V3-PLAN.md) — Agent CLI & Browser Ops v3 调研与实施计划
- [`WARREN-V4-AI-NATIVE-CLI-CONTEXT-PLAN.md`](WARREN-V4-AI-NATIVE-CLI-CONTEXT-PLAN.md) — Agent CLI v4 AI-Native 上下文与输出工程蓝图
- [`CLI-REVIEW-2026-10-17.md`](CLI-REVIEW-2026-10-17.md) — 早期 CLI 审阅记录
- [`BENCHMARK-EVALUATION.md`](BENCHMARK-EVALUATION.md) — 业界 4 级公开基准地图、评测脚本与基线成绩
- [`APPROVAL-EMBED-MEMORY-PLAN.md`](APPROVAL-EMBED-MEMORY-PLAN.md) — 审批策略、内嵌代理面板、记忆插件与统一数据根方案

### 插件体系演进

- [`PLUGIN-ARCHITECTURE-NEXT-PLAN.md`](PLUGIN-ARCHITECTURE-NEXT-PLAN.md) — 插件机制 3.0 演进施工蓝图 v2.3（PW1–PW3：审批门、`SecretCipher`、双空间 `PageKey`、`undici` 受控网络、`warren.styles`、`chokidar` 热联调与 `esbuild` 脚手架）
- [`PLUGIN-PACKAGE-MIGRATION-PLAN-2026-10-20.md`](PLUGIN-PACKAGE-MIGRATION-PLAN-2026-10-20.md) — 独立 npm 包（`apiVersion: "4"`）迁移方案
- [`PLUGIN-FRONTEND-API-PLAN.md`](PLUGIN-FRONTEND-API-PLAN.md) — 调用级上下文、只读 `app.host` 与 `envBadge` 设计
- [`PLUGIN-MODERNIZATION-PLAN.md`](PLUGIN-MODERNIZATION-PLAN.md) · [`PLUGIN-ARCH-REVIEW.md`](PLUGIN-ARCH-REVIEW.md) — 插件现代化方案与架构审阅
- [`WARREN-OPTIMIZATION-WHISTLE-PRESETS-PLAN-2026-10-19.md`](WARREN-OPTIMIZATION-WHISTLE-PRESETS-PLAN-2026-10-19.md) — Whistle 预设模板、规则安全与诊断证据包方案

### 桌面壳与设计迁移

- [`UI-KIT-MIGRATION.md`](UI-KIT-MIGRATION.md) · [`DESKTOP-SHELL-MIGRATION.md`](DESKTOP-SHELL-MIGRATION.md) · [`SHELL-PLUGIN-PLAN-2026-10-17.md`](SHELL-PLUGIN-PLAN-2026-10-17.md) — 组件库、桌面壳与路由化改造
- [`DESIGN-REF-GROWTH-OPS.md`](DESIGN-REF-GROWTH-OPS.md) · [`ELECTRON-BROWSER-SHELL-RESEARCH.md`](ELECTRON-BROWSER-SHELL-RESEARCH.md) · [`TECH-STACK-RESEARCH.md`](TECH-STACK-RESEARCH.md) — 早期设计参考、桌面壳调研与技术选型（含被拒方案）

### 历次审查与回归记录

- [`CODE-AUDIT-2026-10-14.md`](CODE-AUDIT-2026-10-14.md) · [`CODEBASE-ASSESSMENT-2026-10-17.md`](CODEBASE-ASSESSMENT-2026-10-17.md) · [`OPTIMIZATION-PLAN-2026-10-17.md`](OPTIMIZATION-PLAN-2026-10-17.md) · [`CODE-QUALITY-REMEDIATION-PLAN-2026-10-19.md`](CODE-QUALITY-REMEDIATION-PLAN-2026-10-19.md) — 历次全仓审查与改进记录
- [`FULL-REGRESSION-2026-10-15.md`](FULL-REGRESSION-2026-10-15.md) — 历史全量回归记录（旧真机回归脚本已退场，日常回归由无头 `tests/` 与 `tests/ui/` 承载）

---

## ④ 历史流水归档

| 文档 | 内容 |
| --- | --- |
| [`archive/HANDOFF-HISTORY-2026-Q4.md`](archive/HANDOFF-HISTORY-2026-Q4.md) | 原 `HANDOFF.md` 完整历史决策与 2026-Q4 波次施工流水账（1,523 行无损归档，仅供追溯） |

---

## 维护规矩

- **代码地图、权威边界与踩坑速查**统一维护在 [`HANDOFF.md`](HANDOFF.md)，不另起第二份。
- **改了 RPC / CLI / 数据模型 / 硬约束 / 运行方式** → 同步更新 [`HANDOFF.md`](HANDOFF.md) 并跑 `node ./scripts/check-doc-contracts.mjs`。
- 文档内出现的 CLI 命令必须真实存在，权威来源为 `warren help` / `bin/commands.mjs` 与 `warren methods`。
