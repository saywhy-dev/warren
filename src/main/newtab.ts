/**
 * `warren://newtab` 的页面内容。
 *
 * 是一张**静态页**：没有脚本、没有外部资源，所以这个 scheme 不需要任何 CSP 例外，
 * 也不需要给被控页面开什么口子。环境名由主进程按 `?env=<id>` 现查现填。
 */

import { redactProxyUrl } from '../shared/redact.ts';

/** 环境名是用户输入，插进 HTML 之前必须转义。 */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => {
    switch (char) {
      case '&':
        return '&amp;';
      case '<':
        return '&lt;';
      case '>':
        return '&gt;';
      case '"':
        return '&quot;';
      default:
        return '&#39;';
    }
  });
}

const IDENTITY_HUES = [210, 160, 35, 280, 10, 320, 190, 55] as const;

function computeIdentityGlyph(id: string, name: string): { letter: string; hue: number } {
  const seed = id || name || 'W';
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const trimmed = (name || id || 'W').trim();
  const firstChar = Array.from(trimmed)[0]?.toUpperCase() || 'W';
  return { letter: escapeHtml(firstChar), hue: IDENTITY_HUES[hash % IDENTITY_HUES.length]! };
}

export function newTabPage(environment?: { id: string; name: string; proxy?: string }): string {
  const rawName = environment?.name ?? '未知环境';
  const rawId = environment?.id ?? '—';
  const name = escapeHtml(rawName);
  const id = escapeHtml(rawId);
  const hasProxy = Boolean(environment?.proxy?.trim());
  const egress = hasProxy ? escapeHtml(redactProxyUrl(environment?.proxy)) : '直连（未配置代理）';
  const glyph = computeIdentityGlyph(rawId, rawName);

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>新标签页 · ${name}</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #19191b;
    --surface: #222225;
    --surface-subtle: #151517;
    --fg: #f3f3f5;
    --fg-secondary: #dfdfe2;
    --muted: #a1a1a8;
    --subtle: #8b8b94;
    --border: rgba(255, 255, 255, 0.08);
    --border-strong: rgba(255, 255, 255, 0.13);
    --code-bg: #141416;
    --kbd-bg: rgba(255, 255, 255, 0.06);
    --chip-bg: hsl(${glyph.hue} 76% 62% / 0.16);
    --chip-fg: hsl(${glyph.hue} 88% 78%);
    --chip-border: hsl(${glyph.hue} 78% 64% / 0.3);
    --accent-glow: hsl(${glyph.hue} 72% 58% / 0.11);
    --dot: #31cf76;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #faf9f6;
      --surface: #ffffff;
      --surface-subtle: #f4f3ef;
      --fg: #1c1b19;
      --fg-secondary: #2e2c29;
      --muted: #57544d;
      --subtle: #78746b;
      --border: rgba(204, 200, 191, 0.55);
      --border-strong: rgba(204, 200, 191, 0.85);
      --code-bg: #f6f5f1;
      --kbd-bg: #f2f1ed;
      --chip-bg: hsl(${glyph.hue} 62% 46% / 0.13);
      --chip-fg: hsl(${glyph.hue} 74% 30%);
      --chip-border: hsl(${glyph.hue} 58% 40% / 0.28);
      --accent-glow: hsl(${glyph.hue} 68% 52% / 0.075);
      --dot: #1a8f4c;
    }
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    width: 100%;
    min-height: 100vh;
  }
  body {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 24px;
    background-color: var(--bg);
    background-image: radial-gradient(620px 340px at 50% 34%, var(--accent-glow), transparent 72%);
    color: var(--fg);
    font: 13px/1.6 "Geist Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  main {
    width: 100%;
    max-width: 560px;
    margin: 0 auto;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .hero {
    display: flex;
    align-items: center;
    gap: 14px;
    padding: 4px 2px 2px;
  }
  .avatar {
    width: 44px;
    height: 44px;
    flex: 0 0 44px;
    border-radius: 12px;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 18px;
    font-weight: 600;
    background: var(--chip-bg);
    color: var(--chip-fg);
    border: 1px solid var(--chip-border);
  }
  .hero-text {
    min-width: 0;
    flex: 1;
  }
  .title-row {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  h1 {
    margin: 0;
    font-size: 18px;
    line-height: 1.3;
    font-weight: 600;
    letter-spacing: -0.02em;
    color: var(--fg);
    overflow-wrap: anywhere;
  }
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    height: 22px;
    padding: 0 9px;
    border-radius: 999px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
    white-space: nowrap;
  }
  .pill-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--dot);
  }
  .env-id {
    margin-top: 2px;
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 12px;
    color: var(--subtle);
    overflow-wrap: anywhere;
  }
  .meta-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
  }
  @media (max-width: 520px) {
    .meta-grid { grid-template-columns: 1fr; }
  }
  .meta-card {
    padding: 12px 14px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 4px;
    min-width: 0;
  }
  .meta-label {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 500;
    color: var(--muted);
  }
  .meta-label svg {
    width: 13px;
    height: 13px;
    opacity: 0.8;
    flex-shrink: 0;
  }
  .meta-value {
    font-size: 13px;
    font-weight: 500;
    color: var(--fg-secondary);
    overflow-wrap: anywhere;
  }
  .meta-value.mono {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 12px;
  }
  .shortcuts {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
  }
  .shortcut {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 10px;
    border-radius: 8px;
    background: var(--surface);
    border: 1px solid var(--border);
    font-size: 12px;
    color: var(--muted);
  }
  kbd {
    display: inline-flex;
    align-items: center;
    height: 19px;
    padding: 0 5px;
    border-radius: 5px;
    background: var(--kbd-bg);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 11px;
    font-weight: 500;
    color: var(--fg);
  }
  .cli-card {
    padding: 14px 16px;
    border-radius: 12px;
    background: var(--surface);
    border: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .cli-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .cli-title {
    font-size: 12px;
    font-weight: 600;
    color: var(--fg);
  }
  .cli-sub {
    font-size: 11px;
    color: var(--subtle);
  }
  .cmd-block {
    display: flex;
    flex-direction: column;
    gap: 5px;
  }
  .cmd-label {
    font-size: 11px;
    color: var(--muted);
  }
  .cmd-line {
    margin: 0;
    padding: 8px 11px;
    border-radius: 8px;
    background: var(--code-bg);
    border: 1px solid var(--border);
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 11.5px;
    line-height: 1.55;
    color: var(--fg-secondary);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .cmd-note {
    margin: 0;
    font-size: 11px;
    line-height: 1.5;
    color: var(--subtle);
  }
  .cmd-note code {
    font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
    font-size: 11px;
    padding: 1px 4px;
    border-radius: 4px;
    background: var(--code-bg);
    color: var(--fg-secondary);
  }
</style>
</head>
<body>
<main>
  <header class="hero">
    <div class="avatar" aria-hidden="true">${glyph.letter}</div>
    <div class="hero-text">
      <div class="title-row">
        <h1>${name}</h1>
        <span class="pill"><span class="pill-dot" aria-hidden="true"></span>独立隔离会话</span>
      </div>
      <div class="env-id">${id}</div>
    </div>
  </header>

  <section class="meta-grid" aria-label="环境状态">
    <div class="meta-card">
      <span class="meta-label">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M2 12h20"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg>
        网络出口
      </span>
      <span class="meta-value${hasProxy ? ' mono' : ''}">${egress}</span>
    </div>
    <div class="meta-card">
      <span class="meta-label">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>
        存储隔离
      </span>
      <span class="meta-value">独立 Cookie、缓存与扩展目录</span>
    </div>
  </section>

  <nav class="shortcuts" aria-label="常用快捷键">
    <span class="shortcut"><kbd>⌘L</kbd>聚焦地址栏</span>
    <span class="shortcut"><kbd>⌘K</kbd>全局命令栏</span>
    <span class="shortcut"><kbd>⌘E</kbd>实时巡检墙</span>
    <span class="shortcut"><kbd>⌘\\</kbd>双空间分屏</span>
  </nav>

  <section class="cli-card" aria-label="Agent CLI 接入">
    <div class="cli-header">
      <span class="cli-title">Agent CLI 快速接入</span>
      <span class="cli-sub">自动租约 · 双空间独立操控</span>
    </div>
    <div class="cmd-block">
      <span class="cmd-label">单步自动租约（省略 --lease）与收尾</span>
      <pre class="cmd-line">warren browser open ${id} warren://newtab --read &amp;&amp; warren env finish ${id}</pre>
    </div>
    <div class="cmd-block">
      <span class="cmd-label">多步独占租约</span>
      <pre class="cmd-line">warren env acquire ${id} --json</pre>
      <p class="cmd-note">后续命令透传 <code>--lease=&lt;leaseId&gt;</code>；<code>batch</code> 为顺序互斥非原子执行（失败不回滚）。</p>
    </div>
  </section>
</main>
</body>
</html>
`;
}
