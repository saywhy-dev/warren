---
name: account-manager
description: 使用 Warren 账号管理插件（com.warren.accounts）进行测试与工作站点的账号匹配、零手写选择器自动登录及 TOTP 填充；凭据只经宿主受控通道填入页面，不向 Agent 返回明文。
---

# 账号管理插件（`com.warren.accounts`）

管理**仅限测试/可丢弃账号**的明文账号库，并通过宿主受控通道向 `Agent Space` 页面填入账号、密码、扩展字段与动态 TOTP 验证码。

- **存储与卸载边界**：明文保存在独立于插件代码目录的 `WARREN_HOME/core/plugin-data/com.warren.accounts/data.db`（仅限测试/可丢弃账号，严禁扩散至核心库或其他插件；历史独立 Vault 子系统已在 commit `7947ff3` 移除，`vault.fill` 权限仅门控受控秘密填入页面）。默认卸载保留 `data.db`（撤销授权与密钥），彻底销毁需在卸载时勾选清除插件数据（或 `--purge-data`）。

## 安全与访问边界

1. **Agent 通道（`caller !== 'ui'`）零明文铁律**：所有入口只认主进程注入的 `ctx.caller`，忽略任何 `input.caller` 伪造。`list` / `match` / `get` 仅返 `usernameHint`、`hasPassword`、`hasTotp`、`extraFieldKeys`、`domainRestriction`、`allowedDomains`；Agent 搜索不会探测明文 `username`（只匹配名称、网址、别名、备注、标签）。
2. **禁止调用 UI 专属方法**：`reveal`、`totpCode` 与 `export` 均仅限 UI 通道（`caller === 'ui'`），Agent 调用返回 `ACCOUNT_REVEAL_UI_ONLY` / `ACCOUNT_TOTP_UI_ONLY` / `ACCOUNT_EXPORT_UI_ONLY`（UI 调 `export` 仍须显式传 `{"confirm":"plaintext"}`）。
3. **OD-2 / OD-4 域名绑定三态、全量 PSL 与跨源/降级阻断**：
   - `unrestricted`：`url` / `urls` / `allowedHosts` 均为空时标为 `"unrestricted"`，**不会被无 `id` 的 `autoFill` 自动选中**；显式指定 `id` 填充一律触发宿主级独立 `OverlayHost` `account.unrestrictedFill` 强制人工审批（无视 `auto` / `trusted-ui`，同批经 `unrestrictedBatchId` 单次核准）；
   - `restricted`：基于完整 PSL（ICANN + Private Domains）与 `host:port` 本地/IP/内网端口隔离校验；`https://` 账号遇 `http://` 页面自动标 `protocolDowngrade: true` 并阻断降级（`blockHttpDowngrade: true`）；`displayAliases` 严禁子串误伤；
   - `invalid`：写入裸公共后缀/通配（如 `github.io`、`*.github.io`、`*.cloudfront.net`、`vercel.app`、`co.uk`、`com`）或非法域名时直接报 `ACCOUNT_INVALID_DOMAIN`；历史脏行在 `fill` / `autoFill` 时直接阻断。
4. **锁定 Agent Space 与跨源/sandbox 硬门控**：禁止传 `space: "person"`（报 `SPACE_FORBIDDEN`）；Agent 传入任何 `allowCrossOrigin` / `allowCrossOriginPage` / `allowCrossOriginFrame` 标志一律 **fail-closed 抛 `PATH_DENIED`**；`sandbox iframe` 永不允许填密（`SANDBOX_FRAME_DENIED`）；Agent 调用 `update` 修改域名绑定会记录不含任何秘密值的变更前后域名审计摘要。

## 标准 AI 登录流程与停止判据

1. **先匹配后填充（优先零选择器路径）**：
   - 运行 `match` 查看按 origin > host > 主域 > 绑定环境排序的候选；若场景清晰可直接执行 `autoFill`。
   - 遇到多账号竞争（`ACCOUNT_AMBIGUOUS`）时，依据返回的 `usernameHint`、`note`、`tags` 选出目标 `id`，改调 `fill`（省略 `fields` 时按已存 `selectors` 或隔离世界 `detectFields` 自动填入）。
2. **处理多步登录、TOTP 与验证码（停止条件）**：
   - **两步登录（`step === "username-only"`）**：带 `"submit": true` 执行首次填充并等跳转至密码页，再调一次 `fill` 自动填入密码。
   - **TOTP 临界翻页前置等待**：账号已配 `totpSecret`（Base32 或 `otpauth://totp/...`）时由服务端实时计算并直接注入页面，不返回动态码；当 `remainingSeconds <= 2`（且未传 `waitFreshTotp: false`）时，会在发起首次 `fillSecret` 与 OD-2 审批前先等待进入新 30s 周期并复核 `origin`/`pageKey`。
   - **验证码与非登录表单停机条件**：`autoFill` 遇注册/改密表单（`formKind === "signup" | "change-password"`）直接报 `ACCOUNT_FORM_NOT_LOGIN`；遇 `detectFields` 返回 `hasCaptcha: true` 时自动抑制提交并返回 `pausedReason: "captcha"`（含 `captchaKind`），**立即停止自动重试**并将提示转告用户接管。
   - **显式单字段 `fill` 边界**：传入非空 `fields`（如 `{"username":"#u"}`）且未设 `autoDetect: true` 时，仅填充显式请求的字段，不会越界探测填入未请求字段。
3. **复杂页面沉淀选择器**：自动探测不完整时，先用 `detectFields` 获取候选框定位，用精确 `fields` 填入并通过 `saveSelectors` 固化模板供后续复用。

```bash
warren plugin run com.warren.accounts match --env=<envId> --input='{"environmentId":"<envId>"}'
warren plugin run com.warren.accounts autoFill --env=<envId> --input='{"environmentId":"<envId>","submit":true}'
warren plugin run com.warren.accounts fill --env=<envId> --input='{"id":1,"environmentId":"<envId>","submit":true}'
warren plugin run com.warren.accounts detectFields --env=<envId> --input='{"environmentId":"<envId>"}'
warren plugin run com.warren.accounts saveSelectors --input='{"id":1,"selectors":{"username":"#email","password":"#pwd","submit":"button[type=submit]"}}'
```

## 决策型错误恢复与参考

| 错误码 | 恢复动作 |
|---|---|
| `ACCOUNT_NO_MATCH` | 调 `list` 确认账号是否缺少 `url`/`urls`/`allowedHosts`，或新建测试账号 |
| `ACCOUNT_AMBIGUOUS` | 按 `usernameHint` / `note` 选定 `id`，显式传 `id` 调 `fill` / `autoFill` |
| `ACCOUNT_NO_FIELDS` | 先 `detectFields` 或 `warren browser snapshot <env>`，再显式传 `fields` 调 `fill` |
| `ACCOUNT_INVALID_DOMAIN` | `url` / `urls` / `allowedHosts` 含裸公共后缀、公共后缀通配或存量脏配置；修正为合法 `http(s)` URL 或域名后再写入/填充 |
| `ACCOUNT_FORM_NOT_LOGIN` | 当前页面为注册或修改密码表单（`formKind: "signup" \| "change-password"`），已阻断自动填充 |
| `SANDBOX_FRAME_DENIED` | 目标输入框位于 `sandbox iframe` 内，无条件禁止填密 |
| `PATH_DENIED` | 当前域名/端口不在账号允许列表、HTTPS→HTTP 协议降级、Agent 传跨源豁免标志或发生 TOCTOU 跳变 |
| `ACCOUNT_EXPORT_UI_ONLY` | 明文导出仅限 UI 通道，请用户在 Warren「账号管理」界面手工备份 |
| `SPACE_FORBIDDEN` / `ENV_NOT_LEASED` | 移除 `space: "person"`；写前确保已 `warren env acquire <envId>` |

- 需要增删改、回收站、强密码生成、批量导入或全量参数详表，读取 [`references/commands.md`](references/commands.md) 或运行 `warren plugin run com.warren.accounts --help`。
