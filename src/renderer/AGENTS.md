> 继承根 [AGENTS.md](../../AGENTS.md) 全仓约束；本文件仅定义本域专属红线。

# src/renderer 渲染层专属规范

## 1. 设计几何与双模 12 色键

- 基础几何统一采用**标准圆弧圆角（Standard Circular Arcs）**（`4 / 6 / 8 / 12 / 14 / 20 / 30 / 999px`，不使用 `superellipse`）；权威真源为 `docs/ui-design-language.md`、`src/renderer/theme/theme-tokens.css` 与 `src/renderer/theme/surface.ts`。
- 两层严格隔离换肤（`src/shared/skin.ts`）：结构 Token 锁定；皮肤层为 **4 套内置双模皮肤 × 12 色键**（`SKIN_COLOR_KEYS`：`canvas`、`frame`、`sidebar`、`surface`、`text`、`textMuted`、`border`、`accent`、`accentForeground`、`success`、`warning`、`danger`）。
- 状态色统一走语义变量或任意值语法（禁 Tailwind 调色板色）；几何/色/阴影/动效只改 token，控件样式复用 `@/theme/surface` recipe，禁硬编码 hex 或裸圆角/高度。

## 2. 目录所有权与路径别名

- `src/renderer/app/`：仅应用顶层装配、全局状态与 ErrorBoundary，禁放业务组件。
- `src/renderer/features/`：按域组织业务组件。
- `src/renderer/components/ui/`：产品组件视觉单源，禁留 0 消费死组件。
- `src/renderer/components/ui-reference/`：stock 快照，**禁止修改目录结构或 import**。
- `src/renderer/components/icons.tsx`：图标单源，业务侧禁直引外部图标包。
- 别名 `@/*` 与 `@shared/*` 须在 `tsconfig.json` 与 `vite.renderer.config.mjs` 双处同步；渲染层内部禁相对路径跨出 `src/renderer/`。

## 3. 组件提升工作流三坑（`scripts/ui-promote.mjs`）

- 必须使用 `npm run ui:promote -- <name> --force`（漏掉 `--` 会静默跳过）。
- 调 `shadcn add` 必加 `-o` 防覆盖 stock 文件。
- 加完检查 `package.json` 并删除 CLI 误写入的 `"cn"` 依赖（新改写规则收口在 `scripts/ui-promote.mjs`）。

## 4. `@base-ui/react` 三差异与 Resizable v4 四规则

- base-ui：用 `render={<div/>}`（禁 `asChild`）；菜单项用 `Item onClick`（禁 `onSelect`，否则类型通过但点击无效）；`Label` 必须包在 `Group` 内（否则整树白屏）。
- Sidebar / `react-resizable-panels` v4：`Sidebar` 必设 `collapsible="none"`；`SidebarProvider` 显式给 `h-svh`；用 `ResizeObserver` 判收起态；数字=px、字符串=%、`Group` 用 `orientation`、无 `autoSaveId`。

## 5. 交互与 IPC 卫生

- 键盘快捷键必过 IME 输入法组合态守卫；被遮挡或 `stageReplaced` 区域须置 `inert`；所有异步 IPC 调用禁丢 `.catch` 吞错。
