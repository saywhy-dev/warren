/**
 * 通用动态插件快捷键注册表（PB3）。
 *
 * 设计红线：
 * - 零静态 `electron` 导入，可直接被 `node --test` 单测加载；
 * - 拦截系统编辑键与剩余宿主内置快捷键；
 * - 同插件 `popover` 与 `commandBarAction` 声明同键时固定按 `popover > commandBarAction` 择优；
 * - 跨插件冲突按 `pluginId` 字典序稳定先到先得并记告警；
 * - `fingerprint()` 仅在绑定集合实质变更时才改变，避免频繁重建 macOS `NSMenu`。
 */
import { BROWSER_MENU_SHORTCUTS, type BrowserShortcutInput } from '../browser-shortcuts.ts';
import type { PluginSurfaceDecl, PluginSurfaceKind } from '../../shared/types.ts';

export interface PluginShortcutPluginInput {
  id: string;
  enabled: boolean;
  surfaces: ReadonlyArray<PluginSurfaceDecl>;
}

export interface PluginShortcutBinding {
  accelerator: string;
  pluginId: string;
  surfaceId: string;
  kind: Extract<PluginSurfaceKind, 'popover' | 'commandBarAction'>;
  title: string;
  command?: string;
}

export interface PluginShortcutMatchPayload {
  pluginId: string;
  surfaceId: string;
  kind: Extract<PluginSurfaceKind, 'popover' | 'commandBarAction'>;
  command?: string;
}

const SYSTEM_RESERVED_ACCELERATORS = new Set<string>([
  'CmdOrCtrl+Z',
  'CmdOrCtrl+Shift+Z',
  'CmdOrCtrl+Y',
  'CmdOrCtrl+X',
  'CmdOrCtrl+C',
  'CmdOrCtrl+V',
  'CmdOrCtrl+Shift+V',
  'CmdOrCtrl+A',
  'CmdOrCtrl+B',
  'CmdOrCtrl+Q',
  'CmdOrCtrl+H',
  'CmdOrCtrl+Alt+H',
  'CmdOrCtrl+M',
  'CmdOrCtrl+Alt+I',
  'CmdOrCtrl+Alt+J',
  'CmdOrCtrl+Backspace',
  'CmdOrCtrl+Delete',
  'CmdOrCtrl+Left',
  'CmdOrCtrl+Right',
  'CmdOrCtrl+Up',
  'CmdOrCtrl+Down',
  ...Array.from({ length: 9 }, (_, i) => `CmdOrCtrl+${i + 1}`),
]);

function normalizeKeyToken(raw: string): string | null {
  const token = raw.trim();
  if (!token) return null;
  if (/^[a-z0-9]$/i.test(token)) return token.toUpperCase();
  if (/^F([1-9]|1[0-2])$/i.test(token)) return token.toUpperCase();
  const specialMap: Record<string, string> = {
    '\\': '\\',
    '/': '/',
    '.': '.',
    ',': ',',
    ';': ';',
    "'": "'",
    '[': '[',
    ']': ']',
    '-': '-',
    '=': '=',
    space: 'Space',
    enter: 'Enter',
    return: 'Enter',
    esc: 'Escape',
    escape: 'Escape',
    tab: 'Tab',
    backspace: 'Backspace',
    delete: 'Delete',
    arrowup: 'Up',
    up: 'Up',
    arrowdown: 'Down',
    down: 'Down',
    arrowleft: 'Left',
    left: 'Left',
    arrowright: 'Right',
    right: 'Right',
  };
  return specialMap[token.toLowerCase()] ?? null;
}

/**
 * 将插件声明的快捷键（支持 macOS 符号 `⇧⌘L`、`⌥⌘P` 或 Electron 加速键 `CmdOrCtrl+Shift+L`）
 * 归一为标准加速键字符串；要求至少包含 `CmdOrCtrl` / `Alt` / `Shift` 修饰键且含主键。
 */
export function normalizeShortcutAccelerator(raw: string | undefined): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let cmdOrCtrl = false;
  let alt = false;
  let shift = false;
  let keyToken: string | null = null;

  if (trimmed.includes('+')) {
    const parts = trimmed
      .split('+')
      .map((part) => part.trim())
      .filter(Boolean);
    for (const part of parts) {
      const lower = part.toLowerCase();
      if (
        lower === 'cmdorctrl' ||
        lower === 'commandorcontrol' ||
        lower === 'cmd' ||
        lower === 'command' ||
        lower === 'ctrl' ||
        lower === 'control'
      ) {
        cmdOrCtrl = true;
      } else if (lower === 'alt' || lower === 'option' || lower === 'opt') {
        alt = true;
      } else if (lower === 'shift') {
        shift = true;
      } else {
        if (keyToken !== null) return null;
        keyToken = normalizeKeyToken(part);
        if (!keyToken) return null;
      }
    }
  } else {
    // 解析 macOS 符号表示（如 ⇧⌘L / ⌥⌘K / ⌃⇧P）
    let rest = '';
    for (const ch of trimmed) {
      if (ch === '⌘' || ch === '⌃') cmdOrCtrl = true;
      else if (ch === '⌥') alt = true;
      else if (ch === '⇧') shift = true;
      else rest += ch;
    }
    keyToken = normalizeKeyToken(rest);
  }

  if (!keyToken) return null;
  if (!cmdOrCtrl && !alt) return null;
  // 拒绝不带 CmdOrCtrl 的裸 Alt+<字母/数字>，防止吞掉 macOS Option 字符输入（如 ⌥A → å）
  if (!cmdOrCtrl && alt && /^[A-Z0-9]$/.test(keyToken)) return null;

  const mods: string[] = [];
  if (cmdOrCtrl) mods.push('CmdOrCtrl');
  if (alt) mods.push('Alt');
  if (shift) mods.push('Shift');
  return [...mods, keyToken].join('+');
}

function reservedAccelerators(): Set<string> {
  const out = new Set(SYSTEM_RESERVED_ACCELERATORS);
  for (const item of BROWSER_MENU_SHORTCUTS) {
    const normalized = normalizeShortcutAccelerator(item.accelerator);
    if (normalized) out.add(normalized);
  }
  return out;
}

function keyTokenFromInput(input: BrowserShortcutInput): string | null {
  // 优先读取物理键位 input.code（修复 macOS ⌥⌘P 时 input.key === 'π' 导致失配）
  if (typeof input.code === 'string') {
    const keyMatch = /^Key([A-Z])$/.exec(input.code);
    if (keyMatch) return keyMatch[1]!;
    const digitMatch = /^Digit([0-9])$/.exec(input.code);
    if (digitMatch) return digitMatch[1]!;
  }
  return normalizeKeyToken(input.key);
}

function acceleratorFromInput(input: BrowserShortcutInput, platform: string = process.platform): string | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null;
  const keyToken = keyTokenFromInput(input);
  if (!keyToken) return null;
  // macOS 上 CmdOrCtrl 严格对应 meta 且不含 control（避免误把 ^L 等终端控制键当成 ⌘L）
  const cmdOrCtrl =
    platform === 'darwin' ? Boolean(input.meta && !input.control) : Boolean(input.control || input.meta);
  const alt = Boolean(input.alt);
  const shift = Boolean(input.shift);
  if (!cmdOrCtrl && !alt) return null;
  if (!cmdOrCtrl && alt && /^[A-Z0-9]$/.test(keyToken)) return null;
  const mods: string[] = [];
  if (cmdOrCtrl) mods.push('CmdOrCtrl');
  if (alt) mods.push('Alt');
  if (shift) mods.push('Shift');
  return [...mods, keyToken].join('+');
}

/**
 * 快捷键时间窗去重器：消除 Menu accelerator click 与三处 before-input-event 同次按键双发（默认 80ms）。
 */
export function createShortcutDeduper(windowMs = 80, nowFn: () => number = () => Date.now()) {
  const lastFiredAt = new Map<string, number>();
  return (match: PluginShortcutMatchPayload): boolean => {
    const now = nowFn();
    const key = `${match.pluginId}:${match.surfaceId}:${match.kind}`;
    const prev = lastFiredAt.get(key);
    if (prev !== undefined && now - prev < windowMs) {
      return false;
    }
    lastFiredAt.set(key, now);
    return true;
  };
}

export class PluginShortcutRegistry {
  #bindings: PluginShortcutBinding[] = [];
  #byAccelerator = new Map<string, PluginShortcutBinding>();
  #warnings: string[] = [];
  #fingerprint = '';

  /** 按当前已启用插件列表重新计算快捷键绑定；返回 `{ changed, fingerprint, bindings, warnings }`。 */
  update(plugins: ReadonlyArray<PluginShortcutPluginInput>): {
    changed: boolean;
    fingerprint: string;
    bindings: ReadonlyArray<PluginShortcutBinding>;
    warnings: ReadonlyArray<string>;
  } {
    const reserved = reservedAccelerators();
    const warnings: string[] = [];
    const nextByAcc = new Map<string, PluginShortcutBinding>();

    const active = [...plugins].filter((plugin) => plugin.enabled).sort((a, b) => a.id.localeCompare(b.id));

    for (const plugin of active) {
      // 同插件先处理 popover，再处理 commandBarAction，确保 popover > commandBarAction
      const candidates = plugin.surfaces
        .filter(
          (surface): surface is PluginSurfaceDecl & { kind: 'popover' | 'commandBarAction' } =>
            (surface.kind === 'popover' || surface.kind === 'commandBarAction') && Boolean(surface.shortcut),
        )
        .sort((a, b) => {
          const rank = (kind: string) => (kind === 'popover' ? 0 : 1);
          return rank(a.kind) - rank(b.kind) || a.id.localeCompare(b.id);
        });

      for (const surface of candidates) {
        const accelerator = normalizeShortcutAccelerator(surface.shortcut);
        if (!accelerator) {
          warnings.push(`插件 ${plugin.id} 的快捷键 "${surface.shortcut}" 无法解析，已忽略`);
          continue;
        }
        if (reserved.has(accelerator)) {
          warnings.push(`插件 ${plugin.id} 声明的快捷键 ${accelerator} 与系统或宿主保留键冲突，已忽略`);
          continue;
        }
        const existing = nextByAcc.get(accelerator);
        if (existing) {
          if (existing.pluginId === plugin.id) {
            // 同插件popover > commandBarAction，静默保留高优先级绑定
            continue;
          }
          warnings.push(
            `快捷键 ${accelerator} 冲突：保留 ${existing.pluginId}:${existing.surfaceId}，忽略 ${plugin.id}:${surface.id}`,
          );
          continue;
        }
        nextByAcc.set(accelerator, {
          accelerator,
          pluginId: plugin.id,
          surfaceId: surface.id,
          kind: surface.kind,
          title: surface.title,
          ...(surface.command ? { command: surface.command } : {}),
        });
      }
    }

    const nextBindings = [...nextByAcc.values()].sort((a, b) => a.accelerator.localeCompare(b.accelerator));
    const nextFingerprint = nextBindings
      .map((item) => `${item.accelerator}=${item.pluginId}:${item.kind}:${item.surfaceId}:${item.command ?? ''}`)
      .join(';');
    const changed = nextFingerprint !== this.#fingerprint;

    this.#bindings = nextBindings;
    this.#byAccelerator = nextByAcc;
    this.#warnings = warnings;
    this.#fingerprint = nextFingerprint;

    return {
      changed,
      fingerprint: nextFingerprint,
      bindings: nextBindings,
      warnings,
    };
  }

  bindings(): ReadonlyArray<PluginShortcutBinding> {
    return this.#bindings;
  }

  warnings(): ReadonlyArray<string> {
    return this.#warnings;
  }

  fingerprint(): string {
    return this.#fingerprint;
  }

  matchInput(input: BrowserShortcutInput, platform: string = process.platform): PluginShortcutMatchPayload | null {
    const accelerator = acceleratorFromInput(input, platform);
    if (!accelerator) return null;
    const hit = this.#byAccelerator.get(accelerator);
    if (!hit) return null;
    return {
      pluginId: hit.pluginId,
      surfaceId: hit.surfaceId,
      kind: hit.kind,
      ...(hit.command ? { command: hit.command } : {}),
    };
  }
}
