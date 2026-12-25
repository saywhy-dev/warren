> 继承根 [AGENTS.md](../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。

# tests 测试与验证专属规范

## 1. 分层运行与文件落点

- 单测（`npm run test:unit`）：运行 `node --test "tests/*.test.ts"`，**单测文件必须放在单层 `tests/*.test.ts`**，且严守 `.ts` 后缀、禁 TS 构造函数参数属性、禁顶层运行时 `import electron`。
- 覆盖率棘轮（`npm run check:coverage`）：运行 `test:unit:coverage` + `test:ui:coverage` + `scripts/check-coverage-ratchet.mjs`（15 目录桶 + 34 核心命脉文件磁盘全文件分母合并 LCOV，`coverage/` 已 gitignore）；修改基线需过 `--verify-ratchet`。
- 新增或重命名测试文件须同步更新 `scripts/test-changed.mjs`。
- 渲染层无头测试（`npm run test:ui`）：Vitest + happy-dom 运行 `tests/ui/**/*.test.tsx`，统一初始化桩位于 `tests/ui/setup.ts`。

## 2. 禁止弱断言

- 禁用空洞 spy 自证；存储测试必须用真实临时 SQLite。
- 网络、代理与 TLS 测试必须起 `127.0.0.1:0` 本地回环桩，证书取自 `tests/fixtures/`。
- 快照与页面动作测试必须驱动真实 DOM/AX 输入与输出。

## 3. Electron 冒烟、持续 E2E 与探针铁律

- 隔离底座见 `tests/smoke-electron/harness.mjs` 与 `tests/e2e/e2e-harness.mjs`：启动前必调 `assertIsolatedWarrenHome` 指向独立临时目录，并将 `WARREN_HOME` / `HOME` / `XDG_CONFIG_HOME` / `TMPDIR` 全部隔离；macOS 下优先短临时目录避开 Unix socket `sun_path` 104B 上限，严禁触碰 `~/.warren` 或硬编码 `:8899`。
- 常驻 Electron E2E（`npm run test:e2e`）：经 `tests/e2e/run-e2e.mjs` 运行 `tests/e2e/` 下 5 条 suites（支持传名过滤）；启动前自动检查 `.vite/` 构建物与官方离线插件新鲜度并按需重编；隔离启动 Electron 必传 `--use-mock-keychain` 防空 `HOME` 触发 Keychain 弹窗挂死；在 Electron 主进程脚本内调 `node` CLI 必传 `ELECTRON_RUN_AS_NODE=1`。
- Electron 探测脚本首行必置自杀定时器 `setTimeout(() => { try { app.exit(1); } catch {} process.exit(1); }, timeoutMs).unref()`。
- Chromium 会吞 `SIGALRM`：外层必须配进程组 `SIGTERM → 2s → SIGKILL`，`finally` 中必验零残留 PID（`ESRCH`）与临时端口释放。
