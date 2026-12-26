/**
 * 可抽离、可配置的配色皮肤契约与派生引擎（纯配色层）。
 *
 * 架构边界：
 * - 皮肤**只允许**定义和覆盖色板（`SKIN_COLOR_KEYS` 中的 12 个 Hex 颜色）。
 * - 所有结构性基础 Token（字号、控件高度阶梯、圆角、间距、动效曲线、布局尺寸、层级）
 *   锁定在 `src/renderer/theme/theme-tokens.css` 的 Foundation 层，皮肤不可改写。
 * - 纯 TypeScript、零 Electron / DOM 依赖，可被主进程、渲染层与 `node:test` 直接导入。
 */

export const SKIN_COLOR_KEYS = [
  'canvas',
  'frame',
  'sidebar',
  'surface',
  'text',
  'textMuted',
  'border',
  'accent',
  'accentForeground',
  'success',
  'warning',
  'danger',
] as const;

export type SkinColorKey = (typeof SKIN_COLOR_KEYS)[number];
export type SkinScheme = 'dark' | 'light';
export type SkinColorPalette = Record<SkinColorKey, string>;

export interface SkinColorOverrides {
  dark?: Partial<SkinColorPalette>;
  light?: Partial<SkinColorPalette>;
}

export interface SkinDefinition {
  id: string;
  name: string;
  description: string;
  dark: SkinColorPalette;
  light: SkinColorPalette;
}

export interface SkinColorFieldMeta {
  key: SkinColorKey;
  label: string;
  group: 'surface' | 'text' | 'brand' | 'status';
  description: string;
}

export const SKIN_COLOR_META: readonly SkinColorFieldMeta[] = [
  { key: 'frame', label: '外框底色', group: 'surface', description: '标题栏与窗口外缘底色' },
  { key: 'canvas', label: '主画布', group: 'surface', description: '主工作区圆角卡片底色' },
  { key: 'sidebar', label: '侧边栏', group: 'surface', description: '左侧环境栏底色' },
  { key: 'surface', label: '控件表面', group: 'surface', description: '卡片、菜单、输入框与浮层表面' },
  { key: 'border', label: '边框基色', group: 'surface', description: '细边框、分隔线与弹窗描边基准色' },
  { key: 'text', label: '主文字', group: 'text', description: '主要正文与高对比动作色' },
  { key: 'textMuted', label: '次文字', group: 'text', description: '辅助说明、次级标签与图标色' },
  { key: 'accent', label: '强调色', group: 'brand', description: '品牌强调、链接、激活标记与焦点色' },
  { key: 'accentForeground', label: '强调前景色', group: 'brand', description: '强调色底上的文字/图标色' },
  { key: 'success', label: '成功色', group: 'status', description: '运行中、正常与成功状态' },
  { key: 'warning', label: '警告色', group: 'status', description: '等待确认、休眠与提醒状态' },
  { key: 'danger', label: '危险色', group: 'status', description: '错误、报错与破坏性操作' },
] as const;

export const DEFAULT_SKIN_ID = 'neutral' as const;

/**
 * 内置预设皮肤库（纯数据，可抽离/替换，不携带任何非颜色 Token）。
 * 默认 `neutral` 采用深缎面碳黑 / 暖宣纸浅色阶梯，外框与左环境轨一体低噪，主画布卡片柔和抬升。
 */
export const BUILTIN_SKINS: readonly SkinDefinition[] = [
  {
    id: 'neutral',
    name: '纯中性',
    description: '深缎面暗色与宣纸浅色阶梯，克制低噪的工作台默认配色',
    dark: {
      frame: '#111113',
      canvas: '#19191b',
      sidebar: '#111113',
      surface: '#222225',
      text: '#f3f3f5',
      textMuted: '#a1a1a8',
      border: '#36363a',
      accent: '#006ce0',
      accentForeground: '#ffffff',
      success: '#31cf76',
      warning: '#ff9412',
      danger: '#fd2f3b',
    },
    light: {
      frame: '#eae9e5',
      canvas: '#faf9f6',
      sidebar: '#eae9e5',
      surface: '#ffffff',
      text: '#1c1b19',
      textMuted: '#57544d',
      border: '#ccc8bf',
      accent: '#006ce0',
      accentForeground: '#ffffff',
      success: '#1a8f4c',
      warning: '#d67a00',
      danger: '#d91f2a',
    },
  },
  {
    id: 'graphite',
    name: '冷调石墨',
    description: '微冷石板灰与银雾画布，强化信息层级与代码阅读感',
    dark: {
      frame: '#0b0d11',
      canvas: '#15181f',
      sidebar: '#15181f',
      surface: '#1d212b',
      text: '#f5f7fb',
      textMuted: '#9aa4b8',
      border: '#343b4a',
      accent: '#2563eb',
      accentForeground: '#ffffff',
      success: '#34d399',
      warning: '#f59e0b',
      danger: '#f87171',
    },
    light: {
      frame: '#e3e7ef',
      canvas: '#f2f4f8',
      sidebar: '#f2f4f8',
      surface: '#ffffff',
      text: '#111621',
      textMuted: '#515b6e',
      border: '#c2cada',
      accent: '#2563eb',
      accentForeground: '#ffffff',
      success: '#059669',
      warning: '#d97706',
      danger: '#dc2626',
    },
  },
  {
    id: 'paper',
    name: '暖墨宣纸',
    description: '低眩光暖炭与温润米白，适合长时间浏览与批注',
    dark: {
      frame: '#100f0d',
      canvas: '#1c1a17',
      sidebar: '#1c1a17',
      surface: '#26231f',
      text: '#f7f3ec',
      textMuted: '#aca496',
      border: '#3f3a32',
      accent: '#c66f12',
      accentForeground: '#14120f',
      success: '#46c881',
      warning: '#f0a22e',
      danger: '#ef5350',
    },
    light: {
      frame: '#e8e3da',
      canvas: '#f6f3ed',
      sidebar: '#f6f3ed',
      surface: '#fffdfa',
      text: '#1d1a15',
      textMuted: '#5e564b',
      border: '#cec6b9',
      accent: '#a85a0a',
      accentForeground: '#ffffff',
      success: '#1d8f52',
      warning: '#c77708',
      danger: '#cc2929',
    },
  },
  {
    id: 'obsidian',
    name: '极夜纯黑',
    description: '高对比 OLED 极黑与明锐纯白，突出边界与数据密度',
    dark: {
      frame: '#050505',
      canvas: '#101010',
      sidebar: '#101010',
      surface: '#191919',
      text: '#ffffff',
      textMuted: '#9b9ba1',
      border: '#323236',
      accent: '#006ce6',
      accentForeground: '#ffffff',
      success: '#30d158',
      warning: '#ff9f0a',
      danger: '#ff453a',
    },
    light: {
      frame: '#e4e4e7',
      canvas: '#fafafa',
      sidebar: '#fafafa',
      surface: '#ffffff',
      text: '#09090b',
      textMuted: '#575760',
      border: '#c4c4cc',
      accent: '#0066e6',
      accentForeground: '#ffffff',
      success: '#16a34a',
      warning: '#d97706',
      danger: '#dc2626',
    },
  },
] as const;

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const SHORT_HEX_COLOR_RE = /^#[0-9a-fA-F]{3}$/;
const SKIN_COLOR_KEY_SET = new Set<string>(SKIN_COLOR_KEYS);
const BUILTIN_SKIN_MAP = new Map<string, SkinDefinition>(BUILTIN_SKINS.map((skin) => [skin.id, skin]));

export function isHexColor(value: unknown): value is string {
  return typeof value === 'string' && HEX_COLOR_RE.test(value.trim());
}

export function isSkinId(value: unknown): value is string {
  return typeof value === 'string' && BUILTIN_SKIN_MAP.has(value);
}

export function resolveSkinDefinition(skinId?: string): SkinDefinition {
  if (skinId && BUILTIN_SKIN_MAP.has(skinId)) {
    return BUILTIN_SKIN_MAP.get(skinId)!;
  }
  return BUILTIN_SKIN_MAP.get(DEFAULT_SKIN_ID)!;
}

/**
 * 清洗单套配色补丁：严格只保留 `SKIN_COLOR_KEYS` 中且符合 `#rrggbb` 格式的颜色字段。
 * 任何圆角、字号、间距、阴影、高度等非颜色键都会被丢弃，防止皮肤越界破坏基础规范。
 */
export function sanitizeSkinColorPatch(input: unknown): Partial<SkinColorPalette> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
  const result: Partial<SkinColorPalette> = {};
  for (const [key, rawValue] of Object.entries(input as Record<string, unknown>)) {
    if (!SKIN_COLOR_KEY_SET.has(key)) continue;
    if (!isHexColor(rawValue)) continue;
    result[key as SkinColorKey] = rawValue.trim().toLowerCase();
  }
  return result;
}

/**
 * 校验外部导入的配色 JSON（用于配置导入或设置面板）：
 * - 拒绝空串、空对象、全非配色键与 3 位简写 Hex（绝不返回空 overrides 静默清空已有色板）；
 * - 仅在至少存在一个合法 6 位 Hex 配色键且无非法颜色格式时返回 `ok: true`，同时列出被忽略的非配色字段。
 */
export function validateSkinOverridesInput(input: unknown):
  | {
      ok: true;
      overrides: SkinColorOverrides;
      ignoredKeys: string[];
    }
  | { ok: false; error: string; rejectedKeys?: string[] } {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: false, error: '皮肤配置不能为空，请提供至少一个 6 位 Hex 配色键（如 #22c55e）', rejectedKeys: [] };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return { ok: false, error: '皮肤配置不是合法的 JSON 格式' };
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '皮肤配置必须是 JSON 对象（仅支持 dark / light 或 12 个配色键）' };
  }

  const record = parsed as Record<string, unknown>;
  const ignoredKeys: string[] = [];
  const invalidColorKeys: string[] = [];
  let hasShortHex = false;
  const overrides: SkinColorOverrides = {};

  const checkColorEntry = (
    fullKey: string,
    key: string,
    rawValue: unknown,
    target: Partial<SkinColorPalette>,
  ): void => {
    if (!SKIN_COLOR_KEY_SET.has(key)) {
      ignoredKeys.push(fullKey);
      return;
    }
    if (isHexColor(rawValue)) {
      target[key as SkinColorKey] = rawValue.trim().toLowerCase();
      return;
    }
    if (typeof rawValue === 'string' && SHORT_HEX_COLOR_RE.test(rawValue.trim())) {
      hasShortHex = true;
    }
    invalidColorKeys.push(fullKey);
  };

  const hasSchemeBuckets = 'dark' in record || 'light' in record;
  if (hasSchemeBuckets) {
    for (const [bucketKey, bucketValue] of Object.entries(record)) {
      if (bucketKey !== 'dark' && bucketKey !== 'light') {
        ignoredKeys.push(bucketKey);
        continue;
      }
      if (!bucketValue || typeof bucketValue !== 'object' || Array.isArray(bucketValue)) {
        ignoredKeys.push(bucketKey);
        continue;
      }
      const clean: Partial<SkinColorPalette> = {};
      for (const [k, v] of Object.entries(bucketValue as Record<string, unknown>)) {
        checkColorEntry(`${bucketKey}.${k}`, k, v, clean);
      }
      if (Object.keys(clean).length > 0) {
        overrides[bucketKey] = clean;
      }
    }
  } else {
    // 允许单层简写 `{ "accent": "#ff5500" }` —— 自动忽略非配色键，严格拦截非法 Hex 颜色值
    const flatClean: Partial<SkinColorPalette> = {};
    for (const [k, v] of Object.entries(record)) {
      checkColorEntry(k, k, v, flatClean);
    }
    if (Object.keys(flatClean).length > 0) {
      overrides.dark = { ...flatClean };
      overrides.light = { ...flatClean };
    }
  }

  const allRejected = [...invalidColorKeys, ...ignoredKeys];
  const formatRejectedSummary = (keys: readonly string[], maxShow = 8, maxKeyLen = 40): string => {
    const preview = keys
      .slice(0, maxShow)
      .map((k) => (k.length > maxKeyLen ? `${k.slice(0, maxKeyLen)}...` : k))
      .join(', ');
    return keys.length > maxShow ? `${preview} 等共 ${keys.length} 个字段` : preview;
  };

  if (invalidColorKeys.length > 0) {
    const shortHexHint = hasShortHex ? '（不支持 3 位简写 Hex，请补全为 6 位 #rrggbb）' : '（需为 6 位 #rrggbb）';
    return {
      ok: false,
      error: `存在无效的配色值${shortHexHint}，已拒绝字段：${formatRejectedSummary(allRejected)}`,
      rejectedKeys: allRejected,
    };
  }

  if (!hasSkinOverrides(overrides)) {
    if (ignoredKeys.length > 0) {
      return {
        ok: false,
        error: `未找到有效配色键（皮肤仅允许 12 个配色键），已拒绝字段：${formatRejectedSummary(ignoredKeys)}`,
        rejectedKeys: ignoredKeys,
      };
    }
    return {
      ok: false,
      error: '皮肤配置为空对象，未包含任何配色键（例如 {"dark":{"accent":"#22c55e"}}）',
      rejectedKeys: [],
    };
  }

  return { ok: true, overrides, ignoredKeys };
}

/** 从存储字符串或对象安全解析 `AppSettings.skinOverrides`，保证永不抛出且零越界键。 */
export function sanitizeSkinOverrides(input: unknown): SkinColorOverrides {
  let parsed: unknown = input;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return {};
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const record = parsed as Record<string, unknown>;
  if ('dark' in record || 'light' in record) {
    const out: SkinColorOverrides = {};
    const dark = sanitizeSkinColorPatch(record.dark);
    const light = sanitizeSkinColorPatch(record.light);
    if (Object.keys(dark).length > 0) out.dark = dark;
    if (Object.keys(light).length > 0) out.light = light;
    return out;
  }
  const flat = sanitizeSkinColorPatch(record);
  if (Object.keys(flat).length === 0) return {};
  return { dark: { ...flat }, light: { ...flat } };
}

export function hasSkinOverrides(overrides?: SkinColorOverrides): boolean {
  if (!overrides) return false;
  return (
    (overrides.dark !== undefined && Object.keys(overrides.dark).length > 0) ||
    (overrides.light !== undefined && Object.keys(overrides.light).length > 0)
  );
}

/** 合并基础皮肤与配色覆写，输出当前明暗模式下的完整 12 色板。 */
export function resolveSkinPalette(
  skinId: string | undefined,
  scheme: SkinScheme,
  overrides?: SkinColorOverrides,
): SkinColorPalette {
  const base = resolveSkinDefinition(skinId)[scheme];
  const patch = overrides?.[scheme] ? sanitizeSkinColorPatch(overrides[scheme]) : {};
  return { ...base, ...patch };
}

function clear(color: string, percent: number): string {
  return `color-mix(in srgb, ${color} ${percent}%, transparent)`;
}

function mix(color: string, other: string, percent: number): string {
  return `color-mix(in srgb, ${color}, ${other} ${percent}%)`;
}

function hexToHsl(hex: string): [number, number, number] {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const l = (max + min) / 2;
  if (delta === 0) return [0, 0, l];
  const s = delta / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (max === r) h = ((g - b) / delta + 6) % 6;
  else if (max === g) h = (b - r) / delta + 2;
  else h = (r - g) / delta + 4;
  return [h * 60, s, l];
}

function hslToHex(h: number, s: number, l: number): string {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0;
  let g = 0;
  let b = 0;
  if (h < 60) [r, g, b] = [c, x, 0];
  else if (h < 120) [r, g, b] = [x, c, 0];
  else if (h < 180) [r, g, b] = [0, c, x];
  else if (h < 240) [r, g, b] = [0, x, c];
  else if (h < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];
  const toHex = (value: number) =>
    Math.round(Math.min(1, Math.max(0, value + m)) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${toHex(r)}${toHex(g)}${toHex(b)}`;
}

function hueDistance(a: number, b: number): number {
  const diff = Math.abs(a - b) % 360;
  return Math.min(diff, 360 - diff);
}

/** 基于当前皮肤 12 色板派生 `--chart-4`，保证与 chart-1/2/3/5 色相拉开间距并随皮肤/覆写联动。 */
function deriveChart4Color(palette: SkinColorPalette, scheme: SkinScheme): string {
  const [accentHue, accentSat] = hexToHsl(palette.accent);
  const existingHues = [palette.accent, palette.success, palette.warning, palette.danger].map(
    (hex) => hexToHsl(hex)[0],
  );
  const offsets = [60, 290, 200, 120, 250, 160, 315, 45];
  let bestHue = (accentHue + 60) % 360;
  let bestMinDistance = -1;
  for (const offset of offsets) {
    const candidate = (accentHue + offset) % 360;
    const minDistance = Math.min(...existingHues.map((hue) => hueDistance(candidate, hue)));
    if (minDistance > bestMinDistance) {
      bestMinDistance = minDistance;
      bestHue = candidate;
    }
  }
  const saturation = Math.min(0.78, Math.max(0.55, accentSat * 0.85));
  const lightness = scheme === 'light' ? 0.46 : 0.72;
  return hslToHex(bestHue, saturation, lightness);
}

function deriveNeutralTokens(palette: SkinColorPalette, isLight: boolean) {
  const surface = palette.surface;
  const surfaceRaised = isLight ? mix(palette.canvas, '#ffffff', 75) : mix(surface, palette.text, 3);
  const controlHover = isLight ? mix(palette.canvas, palette.text, 3) : mix(surface, palette.text, 4);
  const controlActive = isLight ? mix(palette.canvas, palette.text, 7) : mix(surface, palette.text, 9);
  const tabsBarBg = isLight ? mix(palette.canvas, palette.frame, 55) : surface;
  const tabsPillBg = isLight ? surface : mix(surface, palette.text, 8);
  const sheetBg = isLight ? surface : mix(palette.frame, palette.canvas, 50);
  const sheetInset = isLight ? mix(palette.canvas, palette.frame, 45) : mix(palette.frame, '#000000', 15);
  const recessed = isLight ? mix(palette.canvas, palette.frame, 50) : palette.frame;
  const overlay = isLight ? 'rgba(20, 20, 20, 0.14)' : 'rgba(0, 0, 0, 0.36)';

  const primaryBg = isLight ? mix(palette.text, '#ffffff', 4) : mix(palette.text, palette.canvas, 6);
  const primaryFg = isLight ? '#ffffff' : sheetBg;

  const textSecondary = mix(palette.text, palette.textMuted, isLight ? 30 : 25);
  const textDim = isLight ? mix(palette.textMuted, palette.canvas, 2) : mix(palette.textMuted, '#ffffff', 6);

  return {
    surface,
    surfaceRaised,
    controlHover,
    controlActive,
    tabsBarBg,
    tabsPillBg,
    sheetBg,
    sheetInset,
    recessed,
    overlay,
    primaryBg,
    primaryFg,
    textSecondary,
    textDim,
  };
}

function deriveBorderAndWashTokens(palette: SkinColorPalette, isLight: boolean, controlActive: string) {
  const borderSubtle = clear(palette.border, isLight ? 42 : 24);
  const borderLight = clear(palette.border, isLight ? 28 : 24);
  const borderStrong = clear(palette.border, isLight ? 60 : 38);
  const borderHeavy = clear(palette.border, isLight ? 80 : 62);
  const dialogRing = clear(palette.border, isLight ? 70 : 65);
  const menuEdge = clear(palette.text, 11);
  const menuHighlight = clear(palette.text, 5);

  const hoverWash = clear(palette.text, isLight ? 5 : 6);
  // OpenBot 光学对齐：暗色选中行直接复用 surface（无多余外框）；浅色在浅灰画布上抬升为纯白 + 极轻发丝边（零阴影）
  const selectedBg = palette.surface;
  const selectedBorder = isLight ? borderSubtle : 'transparent';
  // 检视器 / 面板胶囊标签选中态：暗色对齐 OpenBot side-panel-tab（controlActive），浅色保持纯白不发灰
  const tabSelectedBg = isLight ? palette.surface : controlActive;
  // 菜单 / Popover 内部悬停高亮（OpenBot --ui-menu-item-hover: text 6%），浅色纯白底上不会撞色
  const highlightBg = clear(palette.text, 6);
  const activeWash = clear(palette.text, isLight ? 8.5 : 12);
  const fogWash = clear(palette.text, isLight ? 3.5 : 4.5);

  return {
    borderSubtle,
    borderLight,
    borderStrong,
    borderHeavy,
    dialogRing,
    menuEdge,
    menuHighlight,
    hoverWash,
    selectedBg,
    selectedBorder,
    tabSelectedBg,
    highlightBg,
    activeWash,
    fogWash,
  };
}

function deriveAccentAndStatusTokens(palette: SkinColorPalette, isLight: boolean) {
  return {
    accentHover: isLight ? mix(palette.accent, '#000000', 14) : mix(palette.accent, '#ffffff', 14),
    accentText: isLight ? mix(palette.accent, '#000000', 24) : mix(palette.accent, '#ffffff', 36),
    accentSoft: clear(palette.accent, isLight ? 12 : 16),
    accentStrong: clear(palette.accent, isLight ? 26 : 34),
    dangerHover: mix(palette.danger, palette.text, 15),
    dangerText: isLight ? mix(palette.danger, '#000000', 22) : mix(palette.danger, '#ffffff', 38),
    dangerSoft: clear(palette.danger, isLight ? 12 : 16),
    dangerSoftHover: clear(palette.danger, isLight ? 20 : 26),
    dangerFocus: clear(palette.danger, isLight ? 36 : 40),
    successText: isLight ? mix(palette.success, '#000000', 36) : palette.success,
    successSoft: clear(palette.success, isLight ? 12 : 14),
    warningText: isLight ? mix(palette.warning, '#000000', 44) : palette.warning,
    warningSoft: clear(palette.warning, isLight ? 14 : 14),
  };
}

/**
 * 将 12 色皮肤色板派生为完整的 CSS 颜色变量集合。
 *
 * 严格约束：返回值只允许包含颜色类 CSS Custom Property，
 * 绝不输出圆角、字体、字号、高度、间距、动画时长或 z-index。
 */
export function deriveSkinCssVars(palette: SkinColorPalette, scheme: SkinScheme): Record<string, string> {
  const isLight = scheme === 'light';
  const neutral = deriveNeutralTokens(palette, isLight);
  const bw = deriveBorderAndWashTokens(palette, isLight, neutral.controlActive);
  const as = deriveAccentAndStatusTokens(palette, isLight);
  // OpenBot Tooltip 与 ActionMenu 共享实色 bg-sheet 表面与正文对比色
  const tooltipBg = neutral.sheetBg;
  const tooltipFg = palette.text;

  return {
    // ── 核心皮肤种子 ──
    '--theme-surface': palette.canvas,
    '--theme-surface-under': palette.frame,
    '--theme-ink': palette.text,
    '--theme-accent': palette.accent,

    // ── OpenBot 语义层级表面 ──
    '--bg-frame': palette.frame,
    '--bg-canvas': palette.canvas,
    '--bg-canvas-clear': clear(palette.canvas, 0),
    '--bg-sidebar': palette.sidebar,
    '--bg-sheet': neutral.sheetBg,
    '--bg-sheet-inset': neutral.sheetInset,
    '--bg-grouped': neutral.surface,
    '--bg-surface': neutral.surface,
    '--bg-surface-raised': neutral.surfaceRaised,
    '--bg-control': neutral.surface,
    '--bg-control-hover': neutral.controlHover,
    '--bg-control-active': neutral.controlActive,
    '--tabs-bar-bg': neutral.tabsBarBg,
    '--tabs-pill-bg': neutral.tabsPillBg,
    '--bg-overlay': clear(palette.canvas, 92),
    '--dialog-overlay': neutral.overlay,
    '--dialog-ring': bw.dialogRing,
    '--hover': bw.hoverWash,

    // ── 边框与焦点（1px 中性细线） ──
    '--border': bw.borderSubtle,
    '--border-light': bw.borderLight,
    '--border-strong': bw.borderStrong,
    '--border-heavy': bw.borderHeavy,
    '--border-grouped': palette.border,
    '--border-focus': palette.textMuted,
    '--menu-border': bw.menuEdge,
    '--menu-edge': bw.menuEdge,
    '--menu-highlight': bw.menuHighlight,
    '--divider': bw.borderSubtle,
    '--focus': palette.textMuted,
    '--ring': palette.textMuted,

    // ── 文字阶梯 ──
    '--ink': palette.text,
    '--foreground': palette.text,
    '--text-secondary': neutral.textSecondary,
    '--muted-foreground': palette.textMuted,
    '--subtle-foreground': neutral.textDim,
    '--status-idle': neutral.textDim,

    // ── 动作与强调色 ──
    '--primary': neutral.primaryBg,
    '--primary-foreground': neutral.primaryFg,
    '--secondary': bw.hoverWash,
    '--secondary-foreground': palette.text,
    '--muted': bw.fogWash,
    '--accent': bw.hoverWash,
    '--accent-foreground': palette.text,
    '--accent-seed': palette.accent,
    '--accent-hover': as.accentHover,
    '--accent-text': as.accentText,
    '--accent-soft': as.accentSoft,
    '--accent-strong': as.accentStrong,
    '--text-on-accent': palette.accentForeground,

    // ── 状态语义色 ──
    '--success': palette.success,
    '--success-text': as.successText,
    '--success-soft': as.successSoft,
    '--warning': palette.warning,
    '--warning-text': as.warningText,
    '--warning-soft': as.warningSoft,
    '--danger': palette.danger,
    '--danger-hover': as.dangerHover,
    '--danger-text': as.dangerText,
    '--danger-soft': as.dangerSoft,
    '--danger-soft-hover': as.dangerSoftHover,
    '--danger-focus': as.dangerFocus,
    '--danger-border': clear(palette.danger, 45),
    '--destructive': as.dangerText,
    '--info': as.accentText,
    '--diff-addition': as.successText,
    '--diff-deletion': as.dangerText,

    // ── Warren / 插件语义表面兼容映射 ──
    '--background': palette.canvas,
    '--surface': palette.canvas,
    '--surface-under': palette.frame,
    '--surface-elevated': neutral.surface,
    '--surface-drawer': palette.sidebar,
    '--surface-recessed': neutral.recessed,
    '--card': neutral.surface,
    '--card-foreground': palette.text,
    '--popover': neutral.sheetBg,
    '--popover-foreground': palette.text,
    '--menu': neutral.sheetBg,
    '--menu-foreground': palette.text,
    '--tooltip': tooltipBg,
    '--tooltip-foreground': tooltipFg,
    '--input': bw.borderStrong,
    '--input-fill': neutral.surface,
    '--chrome-field-fill': neutral.surface,
    '--surface-hover': bw.hoverWash,
    '--surface-active': bw.activeWash,
    '--surface-selected': bw.selectedBg,
    '--surface-selected-border': bw.selectedBorder,
    '--surface-selected-solid': bw.selectedBg,
    '--surface-tab-selected': bw.tabSelectedBg,
    '--surface-highlight': bw.highlightBg,
    '--surface-fog': bw.fogWash,
    '--overlay': neutral.overlay,

    // ── Sidebar 兼容映射 ──
    '--sidebar': palette.sidebar,
    '--sidebar-foreground': palette.text,
    '--sidebar-primary': neutral.primaryBg,
    '--sidebar-primary-foreground': neutral.primaryFg,
    '--sidebar-accent': bw.hoverWash,
    '--sidebar-accent-foreground': palette.text,
    '--sidebar-border': bw.borderSubtle,
    '--sidebar-ring': palette.textMuted,

    // ── Chart 颜色映射 ──
    '--chart-1': palette.accent,
    '--chart-2': palette.success,
    '--chart-3': palette.warning,
    '--chart-4': deriveChart4Color(palette, scheme),
    '--chart-5': palette.danger,
  };
}
