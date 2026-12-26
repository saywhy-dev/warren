import type { ShieldDockAnchor } from '../../shared/types/ui.ts';
import { redactUrl } from '../../shared/redact.ts';
import { buildShieldScript } from './input-shield-script.ts';
import { SHIELD_STYLES } from './input-shield-styles.ts';

export type { ShieldDockAnchor };
export type ShieldMode = 'agent' | 'idle';
export type ShieldTheme = 'dark' | 'light';
export type ShieldPhase = 'acting' | 'thinking';
export type ShieldStepTone = 'info' | 'success' | 'warning' | 'danger';

export const MAX_SHIELD_STEPS = 5;

export interface ShieldStepItem {
  label: string;
  detail?: string;
  at: number;
  tone?: ShieldStepTone;
}

export interface ShieldSessionSnapshot {
  phase: ShieldPhase;
  startedAt: number;
  lastActivityAt: number;
  lastAction?: string;
  actionCount: number;
  recentSteps?: ShieldStepItem[];
}

export interface ShieldVisualAction {
  kind: 'click' | 'dblclick' | 'fill' | 'hover' | 'move' | 'drag' | 'select' | 'check' | 'focus';
  x: number;
  y: number;
  rect?: { x: number; y: number; width: number; height: number };
  label?: string;
}

export interface ShieldAnimationInput {
  attached: boolean;
  visible: boolean;
  mode: ShieldMode;
  reducedMotion: boolean;
  hidden?: boolean;
}

const VALID_STEP_TONES = new Set<ShieldStepTone>(['info', 'success', 'warning', 'danger']);
const URL_RE = /(?:https?|socks[45]h?):\/\/[^\s"'<>)]+/gi;
const SENSITIVE_FILL_CALL_RE =
  /(fill\s*\(\s*["'][^"']*(?:password|passwd|pwd|secret|token|api[_-]?key|cookie|密码|口令|验证码|密钥|令牌)[^"']*["']\s*,\s*)(?:"[^"]*"|'[^']*'|[^)]+)/gi;
const SENSITIVE_KV_RE =
  /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?token|cookie|set-cookie|session[_-]?id|authorization|credential|密码|口令|验证码|密钥|令牌)(\s*(?:[:=：]|=>)\s*)(?:bearer\s+[^\s,;)&]+|"[^"]*"|'[^']*'|[^\s,;)&]+)/gi;
const BEARER_RE = /\bbearer\s+[a-z0-9._~+/=-]{4,}/gi;

function stripControlChars(raw: string): string {
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? ' ' : raw[i]!;
  }
  return out;
}

/** 规范化灵动岛锚点，未知值一律回落为默认 `'bottom-center'`。 */
export function normalizeDockAnchor(anchor?: string): ShieldDockAnchor {
  return anchor === 'top-right-compact' ? 'top-right-compact' : 'bottom-center';
}

/**
 * 脱敏并裁剪灵动岛展示文本，确保 URL 凭据/敏感 query 与密码框等字段绝不明文暴露。
 */
export function redactShieldText(raw?: string, maxLen = 72): string {
  if (typeof raw !== 'string') return '';
  let text = stripControlChars(raw).replace(/\s+/g, ' ').trim();
  if (!text) return '';
  text = text.replace(URL_RE, (match) => redactUrl(match));
  text = text.replace(SENSITIVE_FILL_CALL_RE, '$1"[REDACTED]"');
  text = text.replace(SENSITIVE_KV_RE, '$1$2[REDACTED]');
  text = text.replace(BEARER_RE, 'Bearer [REDACTED]');
  if (maxLen > 1 && text.length > maxLen) {
    return `${text.slice(0, maxLen - 1)}…`;
  }
  return text.slice(0, Math.max(0, maxLen));
}

/**
 * 校验、脱敏并截断最近操作轨迹，仅保留最新 `maxItems` 条（默认 5 条）。
 */
export function normalizeShieldSteps(steps?: readonly ShieldStepItem[], maxItems = MAX_SHIELD_STEPS): ShieldStepItem[] {
  if (!Array.isArray(steps) || maxItems <= 0) return [];
  const normalized: ShieldStepItem[] = [];
  for (const item of steps) {
    if (!item || typeof item !== 'object') continue;
    const label = redactShieldText(item.label, 56);
    if (!label) continue;
    const detail = item.detail ? redactShieldText(item.detail, 80) : undefined;
    const at = Number.isFinite(item.at) && item.at >= 0 ? Math.floor(item.at) : 0;
    const tone = item.tone && VALID_STEP_TONES.has(item.tone) ? item.tone : undefined;
    normalized.push({
      label,
      ...(detail ? { detail } : {}),
      at,
      ...(tone ? { tone } : {}),
    });
  }
  return normalized.length > maxItems ? normalized.slice(normalized.length - maxItems) : normalized;
}

/** 仅当遮罩挂载、窗口/舞台可见、处于 Agent 托管操作态且系统未开启减弱动画时启用动态光效。 */
export function shouldShieldAnimate(input: ShieldAnimationInput): boolean {
  return Boolean(input.attached && input.visible && input.mode === 'agent' && !input.reducedMotion && !input.hidden);
}

/**
 * 构建 Ardia `PowerUp + Halo` 慢流速物理光场透明护盾与可折叠液态玻璃灵动岛（运行于透明原生 `'shield'` 槽位）：
 * - 核心光场：Oklab 6 色光谱插值 + 3D Simplex Noise 调制宽幅半影 + 双对称追光弧 + 入场 PowerUp 光浪 + 点击阻尼爆发 + 三角抖动去色带；
 * - 极低 GPU 占用：稳态切换「空心四边条带几何体」（中心网页区 0 片元着色开销），隐藏/切走/空闲/减弱动态时彻底 `cancelAnimationFrame` 零耗电；
 * - 液态玻璃灵动岛：无论深浅色网页均维持高对比深炭玻璃材质；默认底部居中胶囊支持向上展开最近 5 步轨迹抽屉与查看完整轨迹/接管/结束，
 *   底部检查器展开时自动切换至 `'top-right-compact'` 收起面板并避让至右上角紧凑条；
 * - 安全约束：全部动态文本严格通过 `textContent` 写入，杜绝 XSS 注入，并同步做前端敏感字段兜底脱敏。
 */
export function buildShieldHtml(): string {
  return `<!doctype html>
<html><head><meta charset="utf-8"><style>${SHIELD_STYLES}</style></head>
<body data-mode="agent" data-theme="dark" data-phase="acting" data-anchor="bottom-center" data-stale="false" data-animate="false" data-renderer="webgl2">
  <div id="catch"></div>
  <canvas id="shield-canvas"></canvas>
  <div id="aura"></div>
  <div id="prism-ring"></div>
  <div id="sweep"></div>
  <div id="target-box"></div>
  <div id="target-tag"></div>
  <div id="cursor">
    <svg viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="warren-cursor-grad" x1="3" y1="2" x2="24" y2="25" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stop-color="#0358f7"/>
          <stop offset="52%" stop-color="#fd14e0"/>
          <stop offset="100%" stop-color="#fa3d1d"/>
        </linearGradient>
      </defs>
      <path d="M5.2 3.2L22.6 12.2C23.7 12.8 23.5 14.4 22.3 14.7L14.9 16.5L11.7 23.2C11.1 24.3 9.5 24.1 9.2 22.9L4.1 4.6C3.8 3.6 4.4 2.8 5.2 3.2Z"
        fill="rgba(255,255,255,0.96)" stroke="url(#warren-cursor-grad)" stroke-width="2.1" stroke-linejoin="round"/>
    </svg>
  </div>
  <div id="ripple"></div>
  <div id="island-wrap" class="hidden" data-expanded="false">
    <div id="island-drawer" role="region" aria-label="Agent 操作轨迹">
      <div class="drawer-header">
        <span id="drawer-orb"><span id="drawer-dot"></span></span>
        <span id="drawer-caller">Agent</span>
        <span id="drawer-phase">执行中</span>
        <span id="drawer-meta">00:00</span>
        <button id="drawer-collapse-btn" type="button" class="hud-btn collapse-btn">收起</button>
      </div>
      <div id="drawer-steps"></div>
      <div class="drawer-footer">
        <a id="drawer-trace-btn" class="hud-btn trace-btn" href="warren-action://open-inspector" title="打开底部检查器 Agent 轨迹">查看完整轨迹</a>
        <div class="drawer-actions">
          <a class="hud-btn takeover-btn" href="warren-action://takeover" title="暂停 AI 写入并接管页面">接管</a>
          <a class="hud-btn finish-btn" href="warren-action://finish" title="结束 AI 托管模式并关闭蒙层">结束</a>
        </div>
      </div>
    </div>
    <div id="status-chip">
      <button id="chip-toggle" type="button" aria-expanded="false" title="展开查看最近步骤与完整轨迹">
        <span id="status-orb"><span id="status-dot"></span></span>
        <span id="status-caller">Agent</span>
        <span class="chip-dot-sep" aria-hidden="true">·</span>
        <span id="status-label">执行中</span>
        <span id="status-meta">00:00</span>
        <svg id="chip-chevron" viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <path d="M4 10L8 6L12 10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>
        </svg>
      </button>
      <span class="hud-sep" aria-hidden="true"></span>
      <a class="hud-btn takeover-btn" href="warren-action://takeover" title="暂停 AI 写入并接管页面">接管</a>
      <a id="chip-finish-btn" class="hud-btn finish-btn" href="warren-action://finish" title="结束 AI 托管模式并关闭蒙层">结束</a>
    </div>
  </div>
  <div id="nudge">
    <span id="nudge-text">Agent 正在托管操作</span>
    <a id="nudge-takeover" class="hud-btn takeover-btn" href="warren-action://takeover">接管</a>
    <a id="nudge-finish" class="hud-btn finish-btn" href="warren-action://finish">结束</a>
  </div>
  <script>${buildShieldScript(MAX_SHIELD_STEPS)}</script>
</body></html>`;
}
