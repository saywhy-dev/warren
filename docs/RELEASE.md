# Warren 发布、签名公证与更新维护指南

> **首期正式承诺平台**：macOS Apple Silicon（`darwin-arm64`）。  
> **单一事实源**：构建配置在 [`forge.config.cjs`](../forge.config.cjs)，流水线在 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)，应用更新器在 [`src/main/updates/app-update.ts`](../src/main/updates/app-update.ts)，独立 CLI 启动器在 [`src/main/cli-launcher.ts`](../src/main/cli-launcher.ts)。

---

## 1. 发布渠道与产物隔离

Warren 严格隔离「预览构建」与「正式签名公证版」两条渠道，绝不把未签名预览包混入稳定版更新源：

| 渠道 | 触发条件 | 环境变量 | 签名公证要求 | 产物体现 |
| --- | --- | --- | --- | --- |
| **preview（预览构建）** | 本地开发、PR、推送 `main`、`workflow_dispatch` | `WARREN_RELEASE_CHANNEL=preview`、`WARREN_REQUIRE_SIGNING=0` | 允许未签名（仅自测/内部预览） | 文件名强制带 `-preview`（如 `Warren-darwin-arm64-0.4.1-preview.zip`），不会进入正式 Release 与稳定版自动更新 |
| **stable（正式发布）** | 推送 `refs/tags/v*` 或显式传 `WARREN_REQUIRE_SIGNING=1` | `WARREN_RELEASE_CHANNEL=stable`、`WARREN_REQUIRE_SIGNING=1` | **强制 Developer ID 签名 + Hardened Runtime + Apple 公证 + DMG 装订** | 缺失任一凭据或证书身份直接中止构建与发版 |

> **安全红线**：`forge.config.cjs` 检测到正式发布标记但缺少 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 任一变量时，会直接抛出异常拒绝未签名出包；`release` job 亦拦截任何 `*-preview*` 文件并复核 `SHA256SUMS.txt`。

---

## 2. CI 流水线（GitHub Actions）

[`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 含三个串联阶段：

1. **`static-gates`（`ubuntu-latest`）**：
   - `node ./scripts/bootstrap-all.mjs`
   - `npm run check:account-manager`
   - `node ./scripts/pack-official-plugins.mjs` + `--check`（保证随包官方双插件 `.tgz` 可确定性复现）
   - `npm run check:docs`、`npm run lint`、`npm run format:check`、`npm run typecheck`、`npm test`
   - `npx vite build --config vite.renderer.config.mjs`
2. **`package-macos`（`macos-latest`，非 PR 触发）**：
   - 若为 `refs/tags/v*`，前置硬门检查 `APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` 均非空；若配置了 `APPLE_CERTIFICATE_P12_BASE64` / `APPLE_CERTIFICATE_PASSWORD`，则导入临时钥匙串 `${RUNNER_TEMP}/warren-signing.keychain-db`；随后断言 `security find-identity -v -p codesigning` 存在 `Developer ID Application` 身份。
   - 执行依赖引导、官方离线插件打包校验与 `npm run make`。
   - 若为 `refs/tags/v*`，打包后依次硬验：
     - `codesign --verify --deep --strict --verbose=2 out/Warren-darwin-arm64/Warren.app`
     - `flags=0x10000(runtime)`（Hardened Runtime）
     - `TeamIdentifier=${APPLE_TEAM_ID}`
     - `xcrun stapler validate out/make/dmg/*/*.dmg`
     - `spctl -a -t exec -vv out/Warren-darwin-arm64/Warren.app`
   - 收集 `.dmg` / `.zip`（非 `stable` 自动追加 `-preview` 后缀），生成 `SHA256SUMS.txt` 并上传制品 `warren-macos-arm64`（保留 30 天）。
   - `if: always()` 步骤强制销毁临时钥匙串与 `.p12` 解码文件。
3. **`release`（`ubuntu-latest`，仅 `refs/tags/v*`）**：
   - 下载 `warren-macos-arm64`，拒绝任何 `*-preview*` 文件并校验 `sha256sum -c SHA256SUMS.txt`，然后创建或更新对应 GitHub Release 资产。
4. **`preview-release` / `promote-preview-release`（`ubuntu-latest`，仅 `workflow_dispatch` 且 `publish_preview_release=true`）**：
   - `package-macos` 通过后（或显式传 `promote_run_id` 晋升已通过 `static-gates` + `package-macos` 的云端 Run）直接在 GitHub 云端发布 `--prerelease` 预览版（标签强制为不含前导 `v` 的 `X.Y.Z-preview.N`，且强校验全部安装包带 `-preview.` 与 `SHA256SUMS.txt`），零本地下载上传流量，且不触碰 `refs/tags/v*` 正式签名链路。

### 必需 GitHub Secrets（正式发版）

- `APPLE_ID`：Apple 开发者账号邮箱
- `APPLE_APP_SPECIFIC_PASSWORD`：appleid.apple.com 生成的 App 专用密码（非登录密码）
- `APPLE_TEAM_ID`：10 位 Apple Team ID
- `APPLE_CERTIFICATE_P12_BASE64`（CI 签名证书）：Base64 编码的 Developer ID Application `.p12`
- `APPLE_CERTIFICATE_PASSWORD`：`.p12` 导出密码

### 本地预览构建

```bash
# 切勿在 npm start 运行期间同时执行（都会写入 .vite/）
node ./scripts/bootstrap-all.mjs
node ./scripts/pack-official-plugins.mjs
WARREN_RELEASE_CHANNEL=preview npm run make
```

打包时 `appBundleId` 固定为 `dev.saywhy.warren`；`extraResource` 会携带 `./skills`、`./assets`、`./bin` 与 `./build/official-plugins`，并通过 `scripts/lib/prune-bundle.cjs` 在签名之前自动裁剪未使用的 Electron `.lproj` 语言包与重复打包资源（`assets/icon.icns`、`assets/badges/`、`assets/warren-mark.svg` 及 macOS 打包态无用的 `assets/icon.png`）。

---

## 3. 官方离线插件随包打包

- 打包前由 `node ./scripts/pack-official-plugins.mjs` 构建 `com.warren.accounts`（单文件 bundle）与 `com.warren.whistle`（含生产 `node_modules`），连同只读清单 `official-catalog.json` 输出至 `build/official-plugins/`（已加入 `.gitignore`）。
- `forge.config.cjs` 通过 `extraResource` 将其打入 `Contents/Resources/official-plugins/`。
- 用户在无 Node、无 npm、完全断网环境下打开桌面端即可预览影响并离线安装，安装阶段仍严格校验 SHA-256 与权限授权，绝不绕过确认。

---

## 4. 独立 `warren` CLI 启动器与跨版本 RPC 握手

`bin/` 下全部 `.mjs` 仅依赖 Node 标准库（零第三方 `node_modules` 依赖）。结合 `FuseV1Options.RunAsNode: true` 与随包 `Contents/Resources/bin/warren.mjs`，桌面端可一键在 `~/.local/bin/warren` 安装受控启动器：

```sh
#!/bin/sh
# managed-by: warren-cli-launcher
set -eu
WARREN_APP_EXEC='/Applications/Warren.app/Contents/MacOS/Warren'
WARREN_CLI_ENTRY='/Applications/Warren.app/Contents/Resources/bin/warren.mjs'
ELECTRON_RUN_AS_NODE=1 exec "$WARREN_APP_EXEC" "$WARREN_CLI_ENTRY" "$@"
```

- **无需系统安装 Node.js / npm**，也无需克隆仓库。
- **防误覆盖 / 防误删**：若 `~/.local/bin/warren` 已存在不含 `# managed-by: warren-cli-launcher` 标记的同名文件或软链，安装与卸载均拒绝操作并返回冲突状态。
- **PATH 配置与修复**：若 `~/.local/bin` 不在 `PATH` 中，引导复制 `export PATH="$HOME/.local/bin:$PATH"`；若 `.app` 被移动位置导致 `brokenTarget: true`，在设置「Agent 接入」点击「修复命令行链接」即可原子重写。
- **RPC 协议握手**：`src/shared/rpc-protocol.ts` 与 `bin/rpc-client.mjs` 定义 `RPC_PROTOCOL_VERSION = 2` 与 `MIN_COMPATIBLE_RPC_PROTOCOL = 1`。客户端在单请求信封附带 `protocolVersion`，零额外往返；通过 `warren --version` 或 `warren env status` 可查看 CLI 与核心版本兼容状态；主协议不兼容时直接拒绝破坏性写操作并输出升级/修复指引。

---

## 5. 流式限内存应用更新器

[`src/main/updates/app-update.ts`](../src/main/updates/app-update.ts) 只读 GitHub Release，将安装包下载至 `WARREN_HOME/updates`，**绝不在运行期间原地覆盖 `/Applications/Warren.app`**。

- **流式零整包内存缓冲**：`response.body` 分块直接写入唯一临时文件 `<zip>.part-<uuid>`（带背压 `drain` 等待），同步喂给 `crypto.createHash('sha256')` 与字节计数器，彻底消除整包 `readFile` 内存尖峰。
- **渠道隔离**：`stable` 渠道自动过滤 `draft`、`prerelease` 与文件名/标签带 `-preview`（及 `alpha`/`beta`/`rc`）的构建。
- **并发单飞、超时与取消**：
  - `check()`：单飞去重 + `15s` 总超时。
  - `download()`：同版本单飞去重 + `30s` 无数据空闲超时 + `10min` 总超时，绑定统一 `AbortController`，支持 `cancelDownload()` 立即中止并标记 `cancelled: true`。
- **完整校验与清理**：流结束后依次校验 `Content-Length` 字节数、SHA-256 摘要、`darwin-arm64` 文件名、更高语义化版本，以及（配置 `WARREN_EXPECTED_TEAM_ID` 或自定义校验器时）`codesign --verify --deep --strict` 与 `TeamIdentifier` 复核；全部通过后才 `rename` 原子转正。任一失败或取消都在 `finally` 清理 `.part-*`（若清理失败则在错误信息中明示残留路径）。

---

## 6. 正式版晋升核对清单（G6 验收）

在将候选构建晋升为面向用户的正式 Release 前，必须完成以下同 SHA-256 闭环核验：

1. **不可变候选制品**：记录候选 commit SHA、`package-lock.json` 与 `plugins/whistle/package-lock.json` 摘要、官方双插件 `.tgz` SHA-256、`.dmg` / `.zip` 的 `SHA256SUMS.txt`。
2. **静态与签名校验**：确认 `static-gates` 全绿，且 `codesign --verify --deep --strict`、Hardened Runtime、`TeamIdentifier`、`xcrun stapler validate`、`spctl -a -t exec -vv` 全部通过。
3. **全新无 Node / 无源码 macOS 账户验收（G6）**：
   - 安装 `.dmg` → Gatekeeper 零拦截正常启动；
   - 应用内一键安装 `warren` CLI → 新终端验证 `warren --version` 与真实本地任务；
   - 断网状态预览并安装随包官方双插件（Whistle 与账号管理），验证常规卸载保留数据、彻底卸载清除数据；
   - 使用高版本签名 `.zip` 演练流式下载与校验，确认旧环境、分组、固定态与插件数据完好保留。
4. **同摘要晋升**：直接发布已验签的同一份 `.dmg` / `.zip` / `SHA256SUMS.txt`，严禁验后重新打包。

---

## 7. 应急回滚与排障

- **紧急撤回不良版本**：在 GitHub Releases 将问题版本标记为 `prerelease`（或设为 `draft`），`stable` 渠道检查会立即跳过该版本；若需要回退引导，将上一已验签合格版本重新标为 Latest Release，并在发布说明置顶说明影响范围与数据兼容性。
- **用户端回退**：退出 Warren → 从上一合格版本 `.dmg` 重新拖入 `/Applications/Warren.app` 覆盖 → 重新启动；若 `.app` 路径改变，在设置「Agent 接入」点击「修复命令行链接」。
- **常见排障**：
  - `WARREN_REQUIRE_SIGNING=1` 报缺环境变量：确认是在正式 tag 流水线中运行且 Secrets 名称拼写正确；本地自测改用 `WARREN_RELEASE_CHANNEL=preview`。
  - `codesign` 通过但 `spctl` 拒绝：检查公证票据是否成功装订（`xcrun stapler validate`）以及签名身份是否为 `Developer ID Application` 而非 `Apple Development`。
  - 终端提示 `warren: command not found`：检查 `~/.local/bin` 是否已加入 shell `PATH`（执行 `export PATH="$HOME/.local/bin:$PATH"` 并写入 `~/.zshrc`）。
  - RPC 报 `PROTOCOL_MISMATCH`：执行 `warren env status` 核对 `rpcProtocolVersion` 与 `serverProtocolVersion`，按提示升级桌面端或在设置「Agent 接入」修复命令行链接。
  - 更新下载失败提示残留 `.part-*`：按报错路径手工清理 `WARREN_HOME/updates/*.part-*` 后确认磁盘空间再重试。
