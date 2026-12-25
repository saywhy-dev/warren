# Warren 根工程规范

## 1. 沟通与验真

- 全程简体中文，直接给结果与**实测输出**，不写过程叙述与空话。
- 说「做完了」必附本轮实测证据；禁止凭印象或未运行结果宣称通过。

## 2. 架构分层 DAG

- 单向依赖：`src/shared/` ← `{ src/main/domain/ ← src/main/, src/preload/, src/renderer/ }`。
- `bin/`：独立分发 CLI，零第三方依赖、零 `src/` 导入。
- `plugins/*`：独立 npm 包，仅经声明式协议与宿主通信。
- `packages/plugin-sdk/`：纯类型契约，不携带运行时逻辑。

## 3. 标准校验命令

| 命令 | 用途 |
| --- | --- |
| `npm run check:changed` | 日常默认：lint + format:check + typecheck + 改动定向无头测试 |
| `npm run test:changed` | 仅跑与 git diff 关联的无头单测与 UI 测试 |
| `npm run test:ui` | 无头 React UI 套件（Vitest + happy-dom） |
| `npm run check:deps` | `dependency-cruiser` 12 条分层 DAG 与零值循环门禁 |
| `npm run check:knip` | `knip` 死文件/未用依赖/二进制清零与导出棘轮硬门 |
| `npm run check:health` | AST 代码健康棘轮、反作弊与 type-aware 债务上限校验 |
| `npm run check:docs` | 文档、分层规范、CLI/RPC 契约与隐私硬门校验 |
| `npm run check` | 跨多域变更：全量无头静态门禁 + 单测/UI + 渲染层构建 |
| `npm run test:e2e` | 本机真机运行 5 条常驻 Electron 复杂持续 E2E（`tests/e2e/run-e2e.mjs`） |
| `node --test tests/<file>.test.ts` | 精确单文件无头验证 |

## 4. 质量硬顶

- 单逻辑文件 `<= 1,000` 行；单函数圈复杂度 `CC <= 35`。
- 零运行期值循环；零静默吞错；零 `: any` / `@ts-ignore`。
- 新增或修改目录、别名、RPC/CLI、数据模型或硬约束时，必同步 [docs/HANDOFF.md](docs/HANDOFF.md)。

## 5. 全仓安全红线

- **插件非安全沙箱**：`node:vm` 仅挡误用与越权，不挡恶意代码；UI 严禁谎称安全沙箱。
- **Vault 无明文通道**：仅暴露列表（打码）与页面填充，无 `reveal` 通道。
- **代理认证严拒缺凭据**：代理认证缺凭据直接拒绝，禁静默放行。
- **Cookie 宽权限永久拒绝**：read/write 层级永在 `denied`，仅 `storage.cookie.port` 位于 `confirm` 层。
- **权限单一真源**：唯一权威为 `src/shared/permissions.ts`，禁在任何一侧二次拷贝。
- **测试凭据脱敏**：所有测试凭据值一律使用 `[REDACTED]`；严禁向仓库写入真实本机路径或线程 ID。

## 6. 子域规范与文档路由

| 目录 / 文档 | 专属规范 |
| --- | --- |
| [src/main/AGENTS.md](src/main/AGENTS.md) | 主进程 7 层视窗槽、Node ESM 三陷阱、CDP 动作与网络/协议/遥测 |
| [src/renderer/AGENTS.md](src/renderer/AGENTS.md) | 渲染层标准圆弧与 12 色键、目录所有权、base-ui 与 Resizable v4 |
| [bin/AGENTS.md](bin/AGENTS.md) | CLI 零依赖分发、命令真源、输出格式化与 stdin 秘密红线 |
| [plugins/AGENTS.md](plugins/AGENTS.md) | 插件清单、CSP、`capabilityToken`、`com.warren.accounts` 例外与构建 |
| [tests/AGENTS.md](tests/AGENTS.md) | 单测/UI 分层、禁弱断言、隔离目录与 Electron 冒烟自杀守卫 |
| [docs/HANDOFF.md](docs/HANDOFF.md) | 当前状态、交接起点与变更记录 |
| [docs/README.md](docs/README.md) | 全仓文档导航与方案索引 |
