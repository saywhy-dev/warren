# 账号管理插件命令参考（`com.warren.accounts`）

仅在需要新增/更新账号、管理回收站、批量导入、生成密码或查阅完整 RPC/命令参数时读取本文件；实时帮助也可执行 `warren plugin run com.warren.accounts --help`。

## 全量 22 个操作速查（19 CLI + 3 仅 RPC）

| 命令 | 暴露范围 | 用途 | 关键参数 |
|---|---|---|---|
| `list` | CLI & RPC | 列出/搜索（无明文） | `query`, `tag`, `includeDeleted`, `onlyDeleted`, `sortBy` (`updated`\|`recent`\|`frequent`\|`name`), `pinnedFirst` |
| `get` | **仅 RPC** | 读取单条元数据 | `id` |
| `create` | CLI & RPC | 新增账号 | `name`(必填), `url`, `urls[]`, `username`, `password`, `totpSecret`, `extraFields{}`, `selectors{}`, `allowedHosts[]`, `envIds[]`, `matchMode` (`auto`\|`baseDomain`\|`host`\|`startsWith`\|`exact`\|`never`), `pinned`, `manualVerificationHint`, `note`, `tags` |
| `update` | CLI & RPC | 修改字段；Agent-first，`url` / `urls` / `allowedHosts` / `matchMode` 也可由 Agent 维护 | `id`(必填) + 任意允许修改的字段 |
| `match` | CLI & RPC | 智能站点匹配（含 `matchMode` 与 `equivalentDomains`） | `url`, `host`, `environmentId`, `query`, `limit` |
| `getMatchSettings` | CLI & RPC | 读取支持的 `matchMode` 与等价域名组 | 无 |
| `setEquivalentDomains` | CLI & RPC | 设置插件级等价域名组（每组 >=2 合法域名，最多 50 组） | `groups: string[][]` |
| `detectFields` | CLI & RPC | 隔离世界探测登录框（含 `hasCaptcha`/`captchaKind`/`formKind`/`frameOrigin`/`isSandboxed`/`readOnlyAntiAutofill`/`segmentedTargets`） | `environmentId` |
| `fill` | CLI & RPC | 定向填充（显式传非空 `fields` 默认只填所请求字段；TOTP 临界 `<=2s` 前置等待新周期） | `id`, `environmentId`, `fields?`, `autoDetect?`, `waitFreshTotp?`, `submit?`, `noWaitAfter?` |
| `autoFill` | CLI & RPC | 自动匹配受限账号并零手写选择器填充（排除 `unrestricted`/`never`/HTTP 降级；遇 `signup`/`change-password` 拒填；遇验证码抑制提交并返回 `pausedReason: "captcha"`） | `environmentId`, `id?`, `pickBest?`, `submit?`, `fields?`, `waitFreshTotp?` |
| `autoLogin` | CLI & RPC | 多步登录编排（SPA 懒加载等待、验证码/跨源/无推进停机、OD-2 逐文档独立审批） | `id?`, `environmentId`, `space?`, `maxSteps?`(1-5), `waitMs?`(500-15000), `pollIntervalMs?`(50-1000), `waitFreshTotp?`, `pickBest?` |
| `togglePin` | CLI & RPC | 置顶/取消置顶 | `id`, `pinned?` |
| `saveSelectors` | CLI & RPC | 合并或覆盖选择器模板 | `id`, `selectors`, `replace?` |
| `generatePassword` | CLI & RPC | 生成随机密码或短语密码并评估熵值 | `mode` (`random`\|`passphrase`), `length`(8-128), `uppercase`, `lowercase`, `numbers`, `symbols`, `excludeAmbiguous`, `words`(3-10), `separator`, `capitalize`, `includeNumber` |
| `importAccounts` | CLI & RPC | 批量导入 | `content`, `format` (`auto`\|`json`\|`csv`\|`chrome-csv`\|`bitwarden-json`\|`bitwarden-csv`\|`1password-csv`\|`keepassxc-csv`), `strategy` (`skip`\|`overwrite`\|`duplicate`) |
| `trash` / `restore` / `purge` | CLI & RPC | 软删、恢复与清空回收站 | `id`（`purge` 支持 `all: true`） |
| `remove` | CLI & RPC | 删除（默认彻底删除） | `id`, `soft?`（`true` 走软删） |
| `reveal` / `totpCode` | **仅 UI RPC** | 读取明文密码或动态码 | `id`（Agent 调用报 `ACCOUNT_REVEAL_UI_ONLY` / `ACCOUNT_TOTP_UI_ONLY`） |
| `export` | **仅 UI**（CLI/Agent 拒绝） | 导出明文备份（仅人工在桌面界面执行） | `confirm: "plaintext"`（Agent 调用报 `ACCOUNT_EXPORT_UI_ONLY`） |
