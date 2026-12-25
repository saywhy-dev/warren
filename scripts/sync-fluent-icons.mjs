#!/usr/bin/env node
/**
 * 从 `node_modules/@iconify-json/fluent-color/icons.json` 抽取插件语义图标并生成
 * 静态纯数据结构 `src/renderer/components/plugin-fluent-icons.ts`。
 *
 * 这样做避免把 890 枚全量 JSON（~1.5 MB）打进渲染层包体，同时让组件侧可以用纯 React SVG +
 * `useId()` 隔离渐变 id，杜绝 `dangerouslySetInnerHTML` 与多实例卸载导致的渐变发黑问题。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SOURCE_JSON = path.join(ROOT, 'node_modules/@iconify-json/fluent-color/icons.json');
const TARGET_TS = path.join(ROOT, 'src/renderer/components/plugin-fluent-icons.ts');

/** 插件语义图标名 -> Microsoft Fluent Color（24px）官方图标名。 */
const SEMANTIC_TO_FLUENT = {
  Activity: 'data-trending-24',
  Bug: 'error-circle-24',
  Code: 'code-24',
  Cookie: 'database-24',
  ExternalLink: 'link-24',
  Folder: 'document-folder-24',
  Globe: 'globe-24',
  Key: 'lock-shield-24',
  List: 'notebook-24',
  Lock: 'lock-closed-24',
  Package: 'apps-24',
  PanelRight: 'board-24',
  Plug: 'puzzle-piece-24',
  Router: 'globe-shield-24',
  Shield: 'shield-checkmark-24',
  Sliders: 'options-24',
  Sparkles: 'add-starburst-24',
  Terminal: 'code-block-24',
  User: 'person-key-24',
  Wrench: 'wrench-screwdriver-24',
  Zap: 'bot-sparkle-24',
};

function parseAttrs(raw) {
  const attrs = {};
  for (const m of raw.matchAll(/\b([a-zA-Z][\w:-]*)="([^"]*)"/g)) {
    attrs[m[1]] = m[2];
  }
  return attrs;
}

function parseFluentIcon(fluentName, entry, defaultW, defaultH) {
  const body = entry.body;
  const w = entry.width ?? defaultW ?? 24;
  const h = entry.height ?? defaultH ?? 24;

  // 校验仅含已知标签，避免遗漏图形元素
  for (const m of body.matchAll(/<([a-zA-Z][\w:-]*)\b/g)) {
    const tag = m[1];
    if (!['g', 'path', 'defs', 'linearGradient', 'radialGradient', 'stop'].includes(tag)) {
      throw new Error(`Unsupported tag <${tag}> in ${fluentName}`);
    }
  }

  const gradients = [];
  const gradientIds = new Set();
  for (const m of body.matchAll(/<(linearGradient|radialGradient)\b([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const kind = m[1] === 'linearGradient' ? 'linear' : 'radial';
    const a = parseAttrs(m[2]);
    if (!a.id) throw new Error(`Gradient missing id in ${fluentName}`);
    gradientIds.add(a.id);

    const stops = [];
    for (const sm of m[3].matchAll(/<stop\b([^>]*)\/>/g)) {
      const sa = parseAttrs(sm[1]);
      const stop = { color: sa['stop-color'] };
      if (sa.offset !== undefined) stop.offset = sa.offset;
      if (sa['stop-opacity'] !== undefined) stop.opacity = sa['stop-opacity'];
      stops.push(stop);
    }

    const grad = { kind, id: a.id };
    if (a.x1 !== undefined) grad.x1 = a.x1;
    if (a.x2 !== undefined) grad.x2 = a.x2;
    if (a.y1 !== undefined) grad.y1 = a.y1;
    if (a.y2 !== undefined) grad.y2 = a.y2;
    if (a.cx !== undefined) grad.cx = a.cx;
    if (a.cy !== undefined) grad.cy = a.cy;
    if (a.r !== undefined) grad.r = a.r;
    if (a.gradientUnits !== undefined) grad.gradientUnits = a.gradientUnits;
    if (a.gradientTransform !== undefined) grad.gradientTransform = a.gradientTransform;
    grad.stops = stops;
    gradients.push(grad);
  }

  const paths = [];
  for (const m of body.matchAll(/<path\b([^>]*)\/>/g)) {
    const a = parseAttrs(m[1]);
    if (!a.d || !a.fill) throw new Error(`Path missing d/fill in ${fluentName}`);
    const urlMatch = /^url\(#([^)]+)\)$/.exec(a.fill);
    const node = { d: a.d, fill: urlMatch ? urlMatch[1] : a.fill };
    if (urlMatch) {
      if (!gradientIds.has(urlMatch[1])) {
        throw new Error(`Unresolved gradient ref #${urlMatch[1]} in ${fluentName}`);
      }
      node.gradientRef = true;
    }
    if (a['fill-opacity'] !== undefined) node.fillOpacity = a['fill-opacity'];
    if (a['fill-rule'] !== undefined) node.fillRule = a['fill-rule'];
    if (a['clip-rule'] !== undefined) node.clipRule = a['clip-rule'];
    paths.push(node);
  }

  return { name: fluentName, viewBox: `0 0 ${w} ${h}`, paths, gradients };
}

const raw = JSON.parse(fs.readFileSync(SOURCE_JSON, 'utf8'));
const compiled = {};
for (const [semantic, fluentName] of Object.entries(SEMANTIC_TO_FLUENT)) {
  const entry = raw.icons?.[fluentName];
  if (!entry) throw new Error(`Fluent Color icon not found: ${fluentName}`);
  compiled[semantic] = parseFluentIcon(fluentName, entry, raw.width, raw.height);
}

const output = `// 本文件由 scripts/sync-fluent-icons.mjs 从 @iconify-json/fluent-color（MIT）生成，请勿手工修改。
// 如需新增或替换插件语义图标，请修改脚本中的 SEMANTIC_TO_FLUENT 映射后重新运行该脚本。

export interface FluentGradientStop {
  readonly offset?: string;
  readonly color: string;
  readonly opacity?: string;
}

export interface FluentGradientDef {
  readonly kind: 'linear' | 'radial';
  readonly id: string;
  readonly x1?: string;
  readonly x2?: string;
  readonly y1?: string;
  readonly y2?: string;
  readonly cx?: string;
  readonly cy?: string;
  readonly r?: string;
  readonly gradientUnits?: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly gradientTransform?: string;
  readonly stops: readonly FluentGradientStop[];
}

export interface FluentPathNode {
  readonly d: string;
  /** 颜色字面量或渐变 id（gradientRef 为 true 时引用 gradients 中的 id） */
  readonly fill: string;
  readonly gradientRef?: true;
  readonly fillOpacity?: string;
  readonly fillRule?: 'evenodd' | 'nonzero';
  readonly clipRule?: 'evenodd' | 'nonzero';
}

export interface FluentColorIconData {
  readonly name: string;
  readonly viewBox: string;
  readonly paths: readonly FluentPathNode[];
  readonly gradients: readonly FluentGradientDef[];
}

const FLUENT_COLOR_ICONS: Readonly<Record<string, FluentColorIconData>> = ${JSON.stringify(compiled, null, 2)};

const FALLBACK_ICON: FluentColorIconData = FLUENT_COLOR_ICONS.Plug;

/** 将插件语义图标名解析为对应的 Microsoft Fluent Color 静态图标数据，未知名称回退为通用插件拼图图标。 */
export function resolvePluginFluentIconData(name: string): FluentColorIconData {
  return FLUENT_COLOR_ICONS[name] ?? FALLBACK_ICON;
}
`;

fs.writeFileSync(TARGET_TS, output);
console.log(
  `Generated ${path.relative(ROOT, TARGET_TS)} (${Object.keys(compiled).length} icons, ${output.length} bytes)`,
);
