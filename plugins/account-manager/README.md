# 账号管理（`com.warren.accounts`）

Warren 官方插件包，提供站点账号库、智能匹配、零手写选择器自动登录填充与 RFC 6238 动态 TOTP 验证码。

> **明文存储产品例外（仅限测试或可丢弃账号）**：本插件按产品设计将账号、密码、TOTP 密钥及备注**明文存储**在独立于插件代码目录的 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`（防 `warren-plugin://` 静态协议暴露）。高敏或生产凭据请勿存入本插件。通用插件的 `type: "secret"` 设置项由系统 `safeStorage` 加密落盘；`vault.fill` 权限仅门控受控秘密填入页面（`host.browser.fillSecret`），历史独立 Vault 子系统已在 commit `7947ff3` 移除。
>
> **卸载与数据留存**：默认卸载（`purgeData: false`）会停用插件、撤销已授权限并清除 `scope='secret'` 密钥，但**保留** `data.db` 以便重装恢复；如需彻底销毁明文账号库，卸载时必须勾选「同时清除插件数据」（或执行 `warren plugin uninstall com.warren.accounts --purge-data`）。

## 架构与模块划分

- **后端（`server.js`）**：运行在受限 `sandbox` 子进程；由 `scripts/build-account-manager.mjs` 从 `plugins/account-manager/src/*.js` 确定性合成（含 `psl-data.js`、`host-parser.js`、`domain-policy.js`、`uri-match.js`、`password-gen.js`、`import-formats.js`、`matching.js`、`fill-runner.js`、`auto-login.js`、`app-service.js`、`projection.js`、`store.js`、`index.js`）。`psl-data.js` 由 `scripts/generate-account-psl.mjs` 从 `tldts@7.6.10`（ICANN + Private Domains）紧凑生成。
- **前端（`app.js` + `ui/*.js`）**：零构建多文件 ESM，全部控件走 `app.ui` + 宿主 token；拆分为 `ui/origin-clipboard.js`、`ui/shared.js`、`ui/popover.js`、`ui/inspector.js`、`ui/dialogs-page.js`、`ui/workbench-list.js`、`ui/detail-editor.js`、`ui/account-detail.js`、`ui/account-editor.js`、`ui/account-editor-extra.js`、`ui/account-match-controls.js` 等。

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
4. **OD-2 / OD-4 域名绑定三态、全量 PSL、协议降级与跨源硬门控**：
   - `unrestricted`（`url` / `urls` / `allowedHosts` 均为空）：公开投影显式标记 `domainRestriction: 'unrestricted'`；**不得在未指定 `id` 的 `autoFill` 中被自动选中**；指定 `id` 填充时一律经宿主 `OverlayHost` `account.unrestrictedFill` 强制人工审批（同批多字段经 `unrestrictedBatchId` 单次核准、每槽位一次一密防重放）；
   - `restricted`（配置了有效 URL / host）：采用与宿主对齐的完整 PSL（ICANN + Private Domains，如 `alice.github.io` ≠ `bob.github.io`、`vercel.app`、`co.nz`），支持 FQDN 单尾点归一化与本地/IP/内网单标签主机 `host:port` 端口隔离；HTTPS 存录面对 `http://` 页面触发降级阻断（`blockHttpDowngrade: true`）；
   - `invalid`（历史脏数据或裸公共后缀/公共后缀通配，如 `github.io`、`*.github.io`、`*.cloudfront.net`、`*.com`、`com`）：`create` / `update` / `importAccounts` 直接报 `ACCOUNT_INVALID_DOMAIN` 拒绝写入；存量脏行在 `fill` / `autoFill` 时直接阻断；
   - **UI 安全强化**：三处确认 UI（工作台 / 快捷浮窗 / 检查器）展示完整 `originOf()`（含 `http://` 与非标端口）及跨源子帧 `frameOrigin`，`sandbox iframe` 硬禁填充（`SANDBOX_FRAME_DENIED`）；敏感剪贴板复制（密码 / TOTP / 生成密码 / 明文导出 JSON）挂持久单例 30s 比对自动清零（跨 Popover 卸载生效、不误清用户新复制内容）。
5. **空间锁定、TOTP 翻页前置与验证码/表单保护**：Agent（`caller !== 'ui'`）只能向 `Agent Space` 填充（传 `space: 'person'` 报 `SPACE_FORBIDDEN`），且传入 `allowCrossOrigin*` 豁免标志一律 **fail-closed 抛 `PATH_DENIED`**；需要填 TOTP 且 `remainingSeconds <= 2` 时先等待新周期并复核 `origin`/`pageKey` 再进填密与审批；`autoFill` 遇到 `formKind: 'signup' | 'change-password'` 阻断填充（`ACCOUNT_FORM_NOT_LOGIN`），遇到 `hasCaptcha: true` 自动抑制提交并返回 `pausedReason: 'captcha'`；显式传非空 `fields` 且未设 `autoDetect: true` 时仅填显式请求的字段。
