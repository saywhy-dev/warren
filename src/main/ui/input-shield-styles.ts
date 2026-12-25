/**
 * 输入护盾与液态玻璃灵动岛纯 CSS 样式定义（由 input-shield-view.ts 组装）。
 */
export const SHIELD_STYLES = `
  @property --prism-angle {
    syntax: '<angle>';
    inherits: false;
    initial-value: 0deg;
  }
  :root {
    /* 高对比深液态玻璃质感：兼容深色与宣纸浅色网页背景 */
    --hud-bg: rgba(15, 18, 26, 0.86);
    --hud-panel-bg: rgba(14, 17, 25, 0.91);
    --hud-border: rgba(255, 255, 255, 0.18);
    --hud-fg: #f8fafc;
    --hud-accent: #93c5fd;
    --hud-muted: #cbd5e1;
    --hud-dim: rgba(203, 213, 225, 0.72);
    --hud-row-bg: rgba(255, 255, 255, 0.05);
    --hud-row-border: rgba(255, 255, 255, 0.07);
    --hud-row-hover: rgba(255, 255, 255, 0.09);
    --hud-shadow: 0 18px 44px rgba(2, 6, 23, 0.56), 0 1px 0 rgba(255, 255, 255, 0.18) inset, 0 -1px 0 rgba(255, 255, 255, 0.05) inset;
    --orb-grad: conic-gradient(from 0deg, #0358f7, #5092c7, #c7bdfe, #ffc738, #fa3d1d, #fd14e0, #0358f7);
    --orb-core: #60a5fa;
    --btn-takeover-bg: rgba(59, 130, 246, 0.24);
    --btn-takeover-bg-hover: rgba(59, 130, 246, 0.38);
    --btn-takeover-fg: #dbeafe;
    --btn-takeover-border: rgba(147, 197, 253, 0.48);
    --btn-finish-bg: rgba(148, 163, 184, 0.16);
    --btn-finish-bg-hover: rgba(248, 113, 113, 0.24);
    --btn-finish-fg: #e2e8f0;
    --btn-finish-fg-hover: #fecaca;
    --btn-finish-border: rgba(203, 213, 225, 0.28);
    --btn-trace-bg: rgba(255, 255, 255, 0.07);
    --btn-trace-bg-hover: rgba(147, 197, 253, 0.18);
    --btn-trace-fg: #93c5fd;
    --btn-trace-border: rgba(147, 197, 253, 0.28);
  }
  body[data-theme="light"] {
    /* 宣纸/白底网页上保持深液态玻璃，增强外轮廓投影确保锐利可读 */
    --hud-bg: rgba(15, 18, 26, 0.88);
    --hud-panel-bg: rgba(14, 17, 25, 0.92);
    --hud-border: rgba(255, 255, 255, 0.22);
    --hud-shadow: 0 16px 40px rgba(15, 23, 42, 0.32), 0 1px 0 rgba(255, 255, 255, 0.22) inset, 0 -1px 0 rgba(255, 255, 255, 0.06) inset;
  }
  body[data-stale="true"] {
    --hud-border: rgba(245, 158, 11, 0.58);
    --orb-grad: conic-gradient(from 0deg, #f59e0b, #fbbf24, #f97316, #fef3c7, #f59e0b);
    --orb-core: #fbbf24;
    --btn-finish-bg: rgba(245, 158, 11, 0.24);
    --btn-finish-bg-hover: rgba(245, 158, 11, 0.38);
    --btn-finish-fg: #fde68a;
    --btn-finish-fg-hover: #fef3c7;
    --btn-finish-border: rgba(251, 191, 36, 0.58);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; height: 100%; width: 100%;
    background: transparent; overflow: hidden;
    font: 12px -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    -webkit-user-select: none; user-select: none;
  }
  #catch {
    position: fixed; inset: 0;
    cursor: progress;
    border-radius: 10px;
  }
  body[data-phase="thinking"] #catch { cursor: default; }

  /* WebGL2 物理光场画布 */
  #shield-canvas {
    position: fixed; inset: 0; width: 100%; height: 100%;
    pointer-events: none; z-index: 2; border-radius: 10px;
    display: block;
  }
  body[data-renderer="css"] #shield-canvas { display: none; }

  /* 纯 CSS 降级兜底层（仅在 WebGL2 不可用时显示） */
  #aura, #prism-ring, #sweep {
    position: fixed; pointer-events: none; display: none;
  }
  body[data-renderer="css"] #aura,
  body[data-renderer="css"] #prism-ring,
  body[data-renderer="css"] #sweep { display: block; }
  #aura {
    inset: 0; border-radius: 10px; z-index: 2;
    box-shadow: inset 0 0 26px rgba(59, 130, 246, 0.20), inset 0 0 58px rgba(253, 20, 224, 0.08);
  }
  #prism-ring {
    inset: 0; border-radius: 10px; z-index: 3; padding: 2px; opacity: 0.9;
    background: conic-gradient(from var(--prism-angle), #0358f7, #5092c7, #c7bdfe, #ffc738, #fa3d1d, #fd14e0, #0358f7);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    -webkit-mask-composite: xor;
    mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0);
    mask-composite: exclude;
  }
  #sweep {
    top: 0; left: 8px; right: 8px; height: 2px; z-index: 4; border-radius: 999px;
    background: linear-gradient(90deg, transparent, #3b82f6 30%, #fd14e0 70%, transparent);
    background-size: 38% 100%; background-repeat: no-repeat; opacity: 0;
  }
  body[data-renderer="css"][data-animate="true"] #prism-ring {
    animation: warren-prism-spin 9s linear infinite;
  }
  body[data-renderer="css"][data-animate="true"][data-phase="thinking"] #prism-ring {
    animation-duration: 18s; opacity: 0.72;
  }
  @keyframes warren-prism-spin {
    from { --prism-angle: 0deg; }
    to { --prism-angle: 360deg; }
  }
  @keyframes warren-orb-spin {
    from { transform: rotate(0deg); }
    to { transform: rotate(360deg); }
  }
  @keyframes warren-scanline {
    0% { transform: translateY(-100%); opacity: 0; }
    20% { opacity: 0.65; }
    80% { opacity: 0.65; }
    100% { transform: translateY(400%); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) {
    #prism-ring, #status-orb::before, #drawer-orb::before, #target-box::after { animation: none !important; }
    #island-wrap, #island-drawer, #status-chip, #chip-chevron { transition: none !important; }
  }

  /* 光学目标锁定框 */
  #target-box {
    position: fixed; z-index: 5; pointer-events: none; opacity: 0; overflow: hidden;
    border: 1.5px solid rgba(59, 130, 246, 0.88);
    background: rgba(59, 130, 246, 0.08);
    box-shadow: 0 0 0 1px rgba(253, 20, 224, 0.18), 0 0 18px rgba(59, 130, 246, 0.28);
    border-radius: 7px;
    transition: opacity 0.18s ease, left 0.14s cubic-bezier(0.2, 0.8, 0.2, 1), top 0.14s cubic-bezier(0.2, 0.8, 0.2, 1), width 0.14s ease, height 0.14s ease;
  }
  #target-box::after {
    content: ''; position: absolute; left: 0; right: 0; top: 0; height: 28%;
    background: linear-gradient(180deg, transparent, rgba(147, 197, 253, 0.26), transparent);
    animation: warren-scanline 1.35s ease-in-out infinite;
  }
  #target-tag {
    position: fixed; z-index: 6; pointer-events: none; opacity: 0;
    padding: 2px 8px; border-radius: 6px;
    background: rgba(15, 23, 42, 0.90); color: #f8fafc;
    border: 1px solid rgba(96, 165, 250, 0.44);
    box-shadow: 0 4px 12px rgba(2, 6, 23, 0.38);
    font: 500 11px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
    max-width: 240px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    transition: opacity 0.18s ease;
  }

  /* 渐变描边 AI 箭头光标 */
  #cursor {
    position: fixed; z-index: 7; pointer-events: none; opacity: 0;
    width: 26px; height: 26px; margin: -2px 0 0 -3px;
    filter: drop-shadow(0 4px 10px rgba(3, 88, 247, 0.42));
    transition: left 0.20s cubic-bezier(0.2, 0.85, 0.25, 1), top 0.20s cubic-bezier(0.2, 0.85, 0.25, 1), opacity 0.24s ease;
  }
  #cursor svg { width: 100%; height: 100%; display: block; }
  #cursor.clicking { animation: warren-cursor-press 0.26s cubic-bezier(0.2, 0.9, 0.3, 1); }
  @keyframes warren-cursor-press {
    0% { transform: scale(1); }
    40% { transform: scale(0.82); }
    100% { transform: scale(1); }
  }

  /* 双环点击冲击波 */
  #ripple {
    position: fixed; z-index: 6; pointer-events: none; opacity: 0;
    width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 999px;
    border: 1.5px solid rgba(59, 130, 246, 0.92);
    box-shadow: 0 0 14px rgba(59, 130, 246, 0.42);
  }
  #ripple::after {
    content: ''; position: absolute; inset: -6px; border-radius: 999px;
    border: 1.2px solid rgba(253, 20, 224, 0.68); opacity: 0;
  }
  #ripple.pop { animation: warren-ripple 0.56s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
  #ripple.pop::after { animation: warren-ripple-outer 0.62s cubic-bezier(0.16, 1, 0.3, 1) forwards; }
  @keyframes warren-ripple {
    0% { opacity: 0.96; transform: scale(0.28); }
    100% { opacity: 0; transform: scale(1.9); }
  }
  @keyframes warren-ripple-outer {
    0% { opacity: 0.76; transform: scale(0.42); }
    100% { opacity: 0; transform: scale(2.35); }
  }

  /* 液态玻璃 Agent 灵动岛容器（支持底部居中展开 ↔ 右上角紧凑避让） */
  #island-wrap {
    position: fixed; left: 50%; bottom: 16px; z-index: 8;
    transform: translateX(-50%);
    pointer-events: none;
    max-width: calc(100vw - 24px);
    transition: opacity 0.22s ease, transform 0.24s cubic-bezier(0.22, 1, 0.36, 1), top 0.22s ease, bottom 0.22s ease, left 0.22s ease, right 0.22s ease;
  }
  #island-wrap.hidden {
    opacity: 0;
    pointer-events: none;
    transform: translate(-50%, 10px) scale(0.96);
  }
  #island-wrap.dodge-top {
    bottom: auto;
    top: 14px;
  }
  body[data-anchor="top-right-compact"] #island-wrap {
    left: auto;
    right: 14px;
    top: 12px;
    bottom: auto;
    transform: none;
    max-width: min(360px, calc(100vw - 28px));
  }
  body[data-anchor="top-right-compact"] #island-wrap.hidden {
    transform: translateY(-8px) scale(0.96);
  }

  /* 向上展开步骤流抽屉面板 */
  #island-drawer {
    position: absolute; left: 50%; bottom: calc(100% + 10px);
    width: min(388px, calc(100vw - 32px));
    padding: 10px;
    border-radius: 16px;
    background: var(--hud-panel-bg);
    color: var(--hud-fg);
    border: 1px solid var(--hud-border);
    box-shadow: var(--hud-shadow);
    backdrop-filter: blur(26px) saturate(1.75);
    -webkit-backdrop-filter: blur(26px) saturate(1.75);
    opacity: 0;
    pointer-events: none;
    transform: translate(-50%, 10px) scale(0.97);
    transform-origin: bottom center;
    transition: opacity 0.18s ease, transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);
  }
  #island-drawer.open {
    opacity: 1;
    pointer-events: auto;
    transform: translate(-50%, 0) scale(1);
  }
  body[data-anchor="top-right-compact"] #island-drawer {
    display: none;
  }
  .drawer-header {
    display: flex; align-items: center; gap: 8px;
    padding: 2px 2px 8px 4px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.10);
  }
  #drawer-caller {
    font-size: 12px; font-weight: 600; color: var(--hud-fg);
    white-space: nowrap; flex-shrink: 0;
  }
  #drawer-phase {
    font-size: 11px; font-weight: 500; color: var(--hud-accent);
    white-space: nowrap; flex-shrink: 0;
  }
  body[data-stale="true"] #drawer-phase { color: #fcd34d; }
  #drawer-meta {
    margin-left: auto;
    font: 500 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
    color: var(--hud-muted);
    white-space: nowrap; flex-shrink: 0;
  }
  #drawer-steps {
    display: flex; flex-direction: column; gap: 5px;
    padding: 8px 0;
    max-height: 220px; overflow-y: auto;
  }
  .step-row {
    display: flex; align-items: flex-start; gap: 8px;
    padding: 6px 8px;
    border-radius: 10px;
    background: var(--hud-row-bg);
    border: 1px solid var(--hud-row-border);
  }
  .step-dot {
    width: 6px; height: 6px; border-radius: 999px;
    margin-top: 5px; flex-shrink: 0;
    background: var(--hud-accent);
    box-shadow: 0 0 8px rgba(147, 197, 253, 0.45);
  }
  .step-dot[data-tone="success"] { background: #34d399; box-shadow: 0 0 8px rgba(52, 211, 153, 0.42); }
  .step-dot[data-tone="warning"] { background: #fbbf24; box-shadow: 0 0 8px rgba(251, 191, 36, 0.42); }
  .step-dot[data-tone="danger"] { background: #f87171; box-shadow: 0 0 8px rgba(248, 113, 113, 0.42); }
  .step-body {
    display: flex; flex-direction: column; gap: 2px;
    min-width: 0; flex: 1;
  }
  .step-label {
    font-size: 11.5px; font-weight: 500; color: var(--hud-fg); line-height: 1.35;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .step-detail {
    font: 400 10.5px/1.3 ui-monospace, SFMono-Regular, Menlo, monospace;
    color: var(--hud-muted);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .step-time {
    font: 500 10.5px/1.35 ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
    color: var(--hud-dim);
    white-space: nowrap; flex-shrink: 0;
  }
  .drawer-empty {
    padding: 10px 8px; border-radius: 10px;
    background: var(--hud-row-bg);
    color: var(--hud-muted); font-size: 11.5px; text-align: center;
  }
  .drawer-footer {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding-top: 8px;
    border-top: 1px solid rgba(255, 255, 255, 0.10);
  }
  .drawer-actions {
    display: flex; align-items: center; gap: 6px; flex-shrink: 0;
  }

  /* 折叠态灵动岛胶囊 */
  #status-chip {
    pointer-events: auto;
    display: flex; align-items: center; gap: 6px;
    height: 36px; padding: 0 6px 0 8px; border-radius: 999px;
    background: var(--hud-bg); color: var(--hud-fg);
    border: 1px solid var(--hud-border);
    box-shadow: var(--hud-shadow);
    backdrop-filter: blur(24px) saturate(1.7);
    -webkit-backdrop-filter: blur(24px) saturate(1.7);
    max-width: 100%;
    white-space: nowrap;
  }
  body[data-anchor="top-right-compact"] #status-chip {
    height: 30px;
    padding: 0 5px 0 8px;
    gap: 6px;
  }
  #chip-toggle {
    appearance: none; background: transparent; border: 0; padding: 0 4px 0 2px;
    margin: 0; color: inherit; font: inherit;
    display: inline-flex; align-items: center; gap: 7px;
    min-width: 0; height: 26px; border-radius: 999px;
    cursor: pointer; white-space: nowrap;
    transition: background 0.14s ease;
  }
  #chip-toggle:hover { background: rgba(255, 255, 255, 0.08); }
  #chip-toggle:focus-visible { outline: 1.5px solid var(--hud-accent); outline-offset: 1px; }
  body[data-anchor="top-right-compact"] #chip-toggle {
    cursor: default;
    height: 22px;
    padding: 0 2px 0 1px;
  }
  body[data-anchor="top-right-compact"] #chip-toggle:hover { background: transparent; }

  #status-orb, #drawer-orb {
    position: relative; width: 14px; height: 14px; flex-shrink: 0;
    display: inline-flex; align-items: center; justify-content: center;
  }
  #status-orb::before, #drawer-orb::before {
    content: ''; position: absolute; inset: 0; border-radius: 999px;
    background: var(--orb-grad);
    -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 2.2px), #000 calc(100% - 1.5px));
    mask: radial-gradient(farthest-side, transparent calc(100% - 2.2px), #000 calc(100% - 1.5px));
    animation: warren-orb-spin 4.2s linear infinite;
  }
  body[data-phase="thinking"] #status-orb::before,
  body[data-phase="thinking"] #drawer-orb::before { animation-duration: 9s; opacity: 0.82; }
  body[data-animate="false"] #status-orb::before,
  body[data-animate="false"] #drawer-orb::before { animation-play-state: paused; }
  #status-dot, #drawer-dot {
    width: 5px; height: 5px; border-radius: 999px;
    background: var(--orb-core);
    box-shadow: 0 0 8px var(--orb-core);
  }
  #status-caller {
    font-size: 12px; font-weight: 600; color: var(--hud-fg);
    white-space: nowrap; flex-shrink: 0;
  }
  .chip-dot-sep {
    color: var(--hud-dim); font-size: 11px; flex-shrink: 0; white-space: nowrap;
  }
  #status-label {
    font-size: 12px; font-weight: 500; letter-spacing: -0.01em; color: var(--hud-accent);
    max-width: 196px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  body[data-stale="true"] #status-label { color: #fcd34d; }
  body[data-anchor="top-right-compact"] #status-label { max-width: 148px; font-size: 11.5px; }
  #status-meta {
    font: 500 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace;
    font-variant-numeric: tabular-nums;
    color: var(--hud-muted);
    white-space: nowrap; flex-shrink: 0;
  }
  #chip-chevron {
    width: 13px; height: 13px; flex-shrink: 0; color: var(--hud-muted);
    transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);
  }
  #island-wrap[data-expanded="true"] #chip-chevron { transform: rotate(180deg); }
  body[data-anchor="top-right-compact"] #status-meta,
  body[data-anchor="top-right-compact"] #chip-chevron,
  body[data-anchor="top-right-compact"] #chip-finish-btn { display: none; }
  .hud-sep {
    width: 1px; height: 13px; background: rgba(255, 255, 255, 0.18); flex-shrink: 0;
  }
  body[data-anchor="top-right-compact"] .hud-sep { display: none; }

  .hud-btn {
    display: inline-flex; align-items: center; justify-content: center;
    height: 23px; padding: 0 9px; border-radius: 999px;
    text-decoration: none; font-weight: 500; font-size: 11px; line-height: 1;
    cursor: pointer; white-space: nowrap; flex-shrink: 0;
    border: 1px solid transparent; background: transparent; color: var(--hud-fg);
    font-family: inherit;
    transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
  }
  .hud-btn:focus-visible { outline: 1.5px solid var(--hud-accent); outline-offset: 1px; }
  .collapse-btn {
    height: 22px; padding: 0 8px;
    background: rgba(255, 255, 255, 0.08); color: var(--hud-muted);
    border-color: rgba(255, 255, 255, 0.14);
  }
  .collapse-btn:hover { background: rgba(255, 255, 255, 0.14); color: var(--hud-fg); }
  .trace-btn {
    background: var(--btn-trace-bg); color: var(--btn-trace-fg);
    border-color: var(--btn-trace-border);
  }
  .trace-btn:hover { background: var(--btn-trace-bg-hover); }
  .takeover-btn {
    background: var(--btn-takeover-bg); color: var(--btn-takeover-fg);
    border-color: var(--btn-takeover-border);
  }
  .takeover-btn:hover { background: var(--btn-takeover-bg-hover); }
  body[data-anchor="top-right-compact"] .takeover-btn { height: 20px; padding: 0 8px; }
  .finish-btn {
    background: var(--btn-finish-bg); color: var(--btn-finish-fg);
    border-color: var(--btn-finish-border);
  }
  .finish-btn:hover {
    background: var(--btn-finish-bg-hover); color: var(--btn-finish-fg-hover);
  }

  /* 误点遮罩时的非阻塞气泡提示 */
  #nudge {
    position: fixed; z-index: 9; transform: translate(-50%, -120%);
    display: flex; align-items: center; gap: 6px;
    padding: 5px 7px 5px 11px; border-radius: 999px;
    background: var(--hud-bg); color: var(--hud-fg);
    border: 1px solid var(--hud-border);
    box-shadow: var(--hud-shadow);
    backdrop-filter: blur(20px) saturate(1.55);
    -webkit-backdrop-filter: blur(20px) saturate(1.55);
    opacity: 0; pointer-events: none; transition: opacity 0.15s ease;
    white-space: nowrap;
  }
  #nudge.show { opacity: 1; pointer-events: auto; }
  #nudge-text { white-space: nowrap; flex-shrink: 0; }
  .hidden { display: none !important; }
`;
