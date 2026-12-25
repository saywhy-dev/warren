# 账号管理（`com.warren.accounts`）

Warren 官方插件包，提供站点账号库、智能匹配、零手写选择器自动登录填充与 RFC 6238 动态 TOTP 验证码。

> **明文存储产品例外（仅限测试或可丢弃账号）**：本插件按产品设计将账号、密码、TOTP 密钥及备注**明文存储**在独立于插件代码目录的 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`（防 `warren-plugin://` 静态协议暴露）。高敏或生产凭据请勿存入本插件。通用插件的 `type: "secret"` 设置项由系统 `safeStorage` 加密落盘；`vault.fill` 权限仅门控受控秘密填入页面（`host.browser.fillSecret`），历史独立 Vault 子系统已在 commit `7947ff3` 移除。
>
> **卸载与数据留存**：默认卸载（`purgeData: false`）会停用插件、撤销已授权限并清除 `scope='secret'` 密钥，但**保留** `data.db` 以便重装恢复；如需彻底销毁明文账号库，卸载时必须勾选「同时清除插件数据」（或执行 `warren plugin uninstall com.warren.accounts --purge-data`）。

## 架构与模块划分

- **后端（`server.js`）**：运行在受限 `sandbox` 子进程；通过统一 `ACCOUNT_OPERATIONS` 注册表同时发布 CLI 命令与前端 RPC（仅 `get` / `reveal` / `totpCode` 仅走 RPC），启动时经 `sql.migrate` 增量建表。
- **前端（`app.js` + `ui/*.js`）**：零构建多文件 ESM，全部控件走 `app.ui` + 宿主 token；拆分为 `ui/shared.js`、`ui/popover.js`、`ui/inspector.js`、`ui/dialogs-page.js`、`ui/detail-editor.js`。

## 5 处协同挂载面

| 挂载面 (`kind`) | `id` | 作用 |
|---|---|---|
| `railPage` | `accounts` | 全屏 3 区主从管理台（分类与标签筛选、账号列表、详情编辑、强密码生成与回收站） |
| `inspectorTab` | `site-accounts` | 右侧随行工作台「账号」Tab（当前页智能匹配、一键填充、表单字段探测与选择器保存） |
| `popover` | `quick-autofill` | 地址栏右侧快捷填充浮窗（快捷键 `⇧⌘L`，支持搜索、跨站二次确认、TOTP 倒计时） |
| `statusBadge` | `match-badge` | 地址栏微标（实时显示当前页面命中账号数） |
| `commandBarAction` | `quick-fill` | `⌘K` 命令面板动作「一键填充当前页账号」（触发 `autoFill`） |

## 安全边界与五维信任契约

1. **明文例外严格隔离**：本插件明文例外严格锁死在 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`，绝不扩散到 `warren.db`、代理凭据或其他插件；通用插件的 `type: "secret"` 设置项由系统 `safeStorage` 加密保存。
2. **`caller !== 'ui'` 零明文铁律**：所有入口只认主进程注入的 `ctx.caller`，忽略任何 `input.caller` 伪造。`list` / `match` / `get`（以及 `autoFill` 返回的 `matchedAccount`）对 `caller !== 'ui'` 仅返回 `usernameHint`、`hasPassword`、`hasTotp`、`extraFieldKeys`、`domainRestriction`、`allowedDomains`（零明文 `username`、`password`、`totpSecret`、`extraFields`）；Agent 搜索不查询明文 `username`。
3. **`reveal` / `totpCode` / `export` 仅限 UI**：Agent 调用直接拒绝（`ACCOUNT_REVEAL_UI_ONLY` / `ACCOUNT_TOTP_UI_ONLY` / `ACCOUNT_EXPORT_UI_ONLY`）。UI 调 `export` 还必须显式传入 `{"confirm":"plaintext"}`，仅供人工备份。
4. **域名绑定三态与防退化校验**：
   - `unrestricted`（`url` / `urls` / `allowedHosts` 均为空）：按 Agent-first 策略允许填充，但公开投影显式标记 `domainRestriction: 'unrestricted'`；
   - `restricted`（配置了有效 URL / host）：公开投影返回 `domainRestriction: 'restricted'` 与规范化 `allowedDomains`；填充时由宿主核验当前页面 `origin/host`（名单外报 `PATH_DENIED`），并在进入输入上下文与真正派发填充前二次校验 `expectedOrigin` 防跨源跳转 TOCTOU；
   - `invalid`（历史脏数据或非空无效配置）：`create` / `update` / `importAccounts` 传入非法非空域名/URL（如含空白、控制字符、裸 `*` 通配、`http://`、非 `http/https` 协议）时直接报 `ACCOUNT_INVALID_DOMAIN` 拒绝写入并保留原规则，严禁静默清洗成空数组退化为无限制；存量脏行投影标为 `domainRestriction: 'invalid'` 并在 `fill` / `autoFill` 时直接阻断。
5. **空间锁定与审计**：Agent（`caller !== 'ui'`）只能向 `Agent Space` 填充（传 `space: 'person'` 报 `SPACE_FORBIDDEN`），且禁用 `allowCrossOrigin` 跨站豁免；Agent 经 `update` 修改绑定域名时会记录不含任何秘密值的变更前后域名审计摘要。
