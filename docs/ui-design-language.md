# Warren UI Design Language（Satin Shell 统一缎面体系 + WCAG AA 可抽离皮肤契约）

> 架构入口：
> - 配色皮肤契约与 12 色派生引擎（8 套双模全达 WCAG AA ≥ 4.5:1）：[`src/shared/skin.ts`](../src/shared/skin.ts)
> - 锁定基础结构 Token 与默认 `neutral` 静态回退：[`src/renderer/theme/theme-tokens.css`](../src/renderer/theme/theme-tokens.css)
> - 共享表面与交互 Recipe：[`src/renderer/theme/surface.ts`](../src/renderer/theme/surface.ts)
> - 主题与皮肤运行时切换（View Transition 径向波纹 + `sweepSeq` 防竞态）：[`src/renderer/lib/theme.ts`](../src/renderer/lib/theme.ts)
> - 产品基础组件单源（零侵入上游镜像）：[`src/renderer/components/ui/`](../src/renderer/components/ui/)
> - 7 层原生视图栈顺序模型：[`src/main/ui/layer-order.ts`](../src/main/ui/layer-order.ts)

---

## 0. 两层严格隔离架构

Warren 将视觉系统严格拆分为「**基础结构层（Foundation）**」与「**配色皮肤层（Skin）**」：

1. **基础结构层（锁定，皮肤不可改写）**：
   - 字体栈（`Geist Variable` + 系统无衬线，`font-synthesis: none; text-rendering: geometricPrecision`）；
   - 排版字号阶梯（`11 / 12 / 13 / 14 / 15 / 16 / 18 / 24px`）；
   - 控件高度阶梯（`20 / 24 / 28 / 32 / 36 / 40px`）；
   - 标准圆弧圆角阶梯（`4 / 6 / 8 / 12 / 14 / 20 / 30 / 999px`，无 `superellipse`）；
   - 物理动效时长与曲线（`--duration-hover: 0ms`、`--ease-out`、`--ease-panel`、`--ease-menu`、`--ease-slide`）；
   - 外壳几何尺寸（`38px` 顶栏、`44px` 地址栏与侧栏搜索行、`4px` 外框唇边、`14px` 主工作区圆角卡片、`232px / 62px` 常驻双态左环境轨）。

2. **配色皮肤层（可抽离、可配置，严格仅限色板 + AA 门禁）**：
   - 皮肤接口定义在 [`src/shared/skin.ts`](../src/shared/skin.ts)，每套皮肤只允许声明暗/浅双轨各 **12 个 `#rrggbb` Hex 颜色**：
     `frame`、`canvas`、`sidebar`、`surface`、`border`、`text`、`textMuted`、`accent`、`accentForeground`、`success`、`warning`、`danger`。
   - 外部覆写（`AppSettings.skinOverrides` 或设置页 JSON 导入）经 `validateSkinOverridesInput` 强校验：**拒绝空串、空对象、3 位缩写 Hex 与任何非颜色键**，并显式列出被拒字段，绝不静默清空已有色板。
   - `deriveSkinCssVars()` 通过 `color-mix(in srgb, ...)` 派生全站语义色，经 `broadcast` 同步应用到主窗口、`OverlayHost`、`PopoverHost` 与 `TooltipHost`。
   - 内置 4 套双模（共 8 组）皮肤：`neutral`（默认缎面/宣纸）、`graphite`（冷调石墨）、`paper`（暖墨宣纸）、`obsidian`（极夜纯黑），由 [`tests/skin-contrast.test.ts`](../tests/skin-contrast.test.ts) 自动锁死全套文本前景色与状态徽章对比度 **≥ 4.5:1（WCAG AA）**。

---

## 1. 默认 `neutral` 缎面 / 宣纸色板

| 角色 | Dark（深缎面默认） | Light（暖宣纸浅色） | 用途 |
| ---- | ------------------ | ------------------- | ---- |
| `frame` (`--bg-frame`) | `#111113` | `#eae9e5` | 窗口外框、顶栏底色、4px 外缘唇边 |
| `canvas` (`--bg-canvas`) | `#19191b` | `#faf9f6` | 单一 `14px` 主工作区圆角卡片、地址栏、检查器底色 |
| `sidebar` (`--bg-sidebar`) | `#111113` | `#eae9e5` | 常驻左环境轨与设置导航栏底色（与外框一体低噪） |
| `surface` (`--bg-surface` / `--bg-control`) | `#222225` | `#ffffff` | 控件表面、分组卡片、实色菜单与 Popover |
| `border` (`--border` / `--border-strong`) | `#36363a` 派生发丝边 | `#ccc8bf` 派生发丝边 | `1px` 极细边框、分隔线、`dialog-ring` |
| `text` / `textMuted` | `#f3f3f5` / `#a1a1a8` | `#1c1b19` / `#57544d` | 正文与辅助说明阶梯（AA 达标） |
| `accent` | `#006ce0` | `#006ce0` | 强调色、激活指示条、链接与焦点色（配白字 ≥ 4.9:1） |
| `success` / `warning` / `danger` | `#31cf76` / `#ff9412` / `#fd2f3b` | `#1a8f4c` / `#d67a00` / `#d91f2a` | 语义状态与破坏性操作（徽章统一走 `--*-soft` + `--*-text`） |

### 视觉与交互不变量

- **严格零伪立体噪音**：静态卡片零阴影，浮层仅靠 `1px` 发丝边与轻盈投影定型；`0ms` 瞬时悬停响应；按钮按压 `active:scale-[0.97]`，列表行 `active:scale-[0.99]`。
- **单 1px 中性焦点 & 原生无障碍**：表单单选统一使用 `@/components/ui/radio-group`（`role="radio"` + `aria-checked`）；分组头使用原生 `<button aria-expanded>`；所有键盘监听经 `isImeEvent` 守卫，中文输入法组合态绝不误触发提交/关闭/快捷键。
- **高对比语义徽章**：状态与内存压力徽章一律采用 `bg-success-soft text-success-text` / `bg-warning-soft text-warning-text` / `bg-danger-soft text-danger-text`，禁止在浅色底上直出低对比裸状态色。
- **独立插件纯 ESM 边界**：`plugins/{account-manager,whistle}/ui/*.js` 严守无构建纯浏览器 ESM，仅消费 `PLUGIN_UI` 单一出口与白名单 CSS 变量（由 [`tests/ui/plugins-contract.test.tsx`](../tests/ui/plugins-contract.test.tsx) 自动守门）；账号管理全界面（含 `QuickAutofillPopover`）常驻明文存储警示条。

---

## 2. 外壳骨架、7 层原生视图栈与核心交互

```text
+---------------------------------------------------------------------------------+
| [● ● ●]       ┃ [我的|Agent|双面] ╭── 激活标签 ──╮ [标签2] [+]                  | ← 38px 顶栏融合真 Tab
|  左环境轨      ┃ ╭─────────────────────────────────────────────────────────────╮ |
|  232px / 62px ┃ │ [←→↻] [   地址栏   ] [工具][插件][DevTools][检查器]          │ | ← 44px 冷静地址栏
|  常驻可见      ┃ │ ─────────────────────────────────────────────────────────── │ |
|  · 搜索/⌘K    ┃ │   原生网页视图（单面 page / 双面 page + pageSecondary）       │ |   14px bg-canvas
|  · 巡检墙 ⌘E  ┃ │          [透明原生 shield 槽 · 液态玻璃 Agent 灵动岛]         │ |   主工作区圆角卡片
|  · 环境列表   ┃ │ ═══════════════════════════════════════════════════════════ │ |
|  · 内存胶囊   ┃ │   底部结构化检查器（默认 300px，可切右侧 360px / 最大化）      │ |
|  · 全局 Dock  ┃ ╰─────────────────────────────────────────────────────────────╯ |
+---------------------------------------------------------------------------------+
```

1. **常驻外层左环境轨（`232px ↔ 62px`）**：
   - `⌘B` 或拖拽分割条在 **Expanded（默认 232px，176–360px）** 与 **Compact（62px 图标轨）** 间切换，永不丢失环境与全局导航入口；窄窗口 `<920px` 自动降级，macOS 62px 紧凑态为原生红绿灯预留安全避让与全屏页顶部拖拽热区。
   - 顶角附当前选中环境身份色相极克制微光晕（`--env-rail-glow`，遵循 `prefers-reduced-motion`）；身份首字经 `Intl.Segmenter` 提取，复合 Emoji 不劈裂。
2. **7 层原生视图栈（`WindowLayerManager` + `EnvViewCoordinator` 单源调和）**：
   - 从底到顶固定为 `below → page → pageSecondary → devtools → shield → splitter → overlay`，由 `EnvViewCoordinator.#reconcileDisplay()` 单源调和，确保切标签/切环境/停机/开关停靠 DevTools 时零残留与零失步。
   - **人机双面同屏（`⌘\`）**：窗口舞台宽度 ≥ 960px 且无停靠 DevTools 时启用，左侧 `page` 承载「我的空间」（顶栏/地址栏默认锚定左侧，不被 Agent 锁死），右侧 `pageSecondary` 承载「Agent 空间」并由 `shield` 仅锁右槽；开启停靠 DevTools 时自动退出双面，独立窗口（`detach`）DevTools 保持双面不拆屏。
   - **实时巡检墙（`⌘E`）**：隐藏原生视图复用主进程 `captureThumbnails`（并发 3 + 5s 超时）按需抓拍运行中环境预览，8s 节流刷新且卸载即清定时器，代理与 URL 全量经 `@shared/redact` 脱敏。
3. **透明原生液态玻璃 Agent 灵动岛（`'shield'` 槽位）**：
   - 稳态 WebGL2 空心四边几何体光场（零中心片元着色开销，隐藏/减弱动效彻底停 `rAF`），全量 `textContent` 防 XSS 并对 URL/token 兜底脱敏。
   - 默认底部居中胶囊（支持向上展开最近 5 步轨迹与「查看完整轨迹 / 接管 / 结束」）；底部结构化检查器展开时自动切换 `top-right-compact` 避让至右上角。
4. **结构化检查器 & 布局预算**：
   - 默认停靠 **底部（300px，可拖至容器 65% 上限）**，与右侧停靠 Chrome DevTools 自然共存；切为右侧抽屉（360px）时支持鼠标滚轮横滚与溢出快切下拉菜单，并受 `computeThreeColumnHorizontalBudget`（`1024px` 下主舞台保底 `420px`）与 `computeBottomVerticalBudget`（底部检查器 + 底部 DevTools 共享垂直预算）约束。
5. **原生浮层与双槽 `TooltipHost`**：
   - `TooltipHost`（透明穿透子窗）内置独立 `#tooltip` 与 `#targetUrl` 双槽，左下角链接预览胶囊渲染于原生网页之上永不被压盖。
   - `OverlayCard` 具备 `max-h-[calc(100vh-32px)]` 弹性滚动主体与固定底部动作槽，`OverlayRoot` 提供容器级 Tab 焦点陷阱、IME/Portal `Escape` 守卫与跨进程焦点归还；`TooltipHost` / `PopoverHost` / `OverlayHost` 均以 `#seq` 消除 `await #ready` 竞态。
6. **物理动效体系**：
   - 主题与皮肤切换经 `document.startViewTransition` 展开径向波纹（`sweepSeq` 防连切竞态与未捕获拒绝）；取色器拖动实时预览并在防抖落盘时传 `{ animate: false }` 绕过全屏波纹；全局遵循 `prefers-reduced-motion`。
