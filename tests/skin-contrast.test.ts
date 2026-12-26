import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {
  BUILTIN_SKINS,
  deriveSkinCssVars,
  resolveSkinPalette,
  validateSkinOverridesInput,
  type SkinScheme,
} from '../src/shared/skin.ts';

type Rgb = [number, number, number];
type Rgba = [number, number, number, number];

const WCAG_AA_NORMAL_TEXT = 4.5;

function parseHex(hex: string): Rgb {
  const clean = hex.trim();
  assert.match(clean, /^#[0-9a-f]{6}$/i, `非 6 位 Hex 颜色: ${clean}`);
  return [
    Number.parseInt(clean.slice(1, 3), 16),
    Number.parseInt(clean.slice(3, 5), 16),
    Number.parseInt(clean.slice(5, 7), 16),
  ];
}

function parseColor(expr: string): Rgba {
  const trimmed = expr.trim();
  if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
    const [r, g, b] = parseHex(trimmed);
    return [r, g, b, 1];
  }
  const rgbaMatch = trimmed.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
  if (rgbaMatch) {
    return [
      Number(rgbaMatch[1]),
      Number(rgbaMatch[2]),
      Number(rgbaMatch[3]),
      rgbaMatch[4] === undefined ? 1 : Number(rgbaMatch[4]),
    ];
  }
  const clearMatch = trimmed.match(/^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*transparent\)$/i);
  if (clearMatch) {
    const [r, g, b] = parseHex(clearMatch[1]!);
    return [r, g, b, Number(clearMatch[2]) / 100];
  }
  const mixMatch = trimmed.match(/^color-mix\(in srgb,\s*(#[0-9a-f]{6})\s*,\s*(#[0-9a-f]{6})\s+([\d.]+)%\)$/i);
  if (mixMatch) {
    const [r1, g1, b1] = parseHex(mixMatch[1]!);
    const [r2, g2, b2] = parseHex(mixMatch[2]!);
    const p = Number(mixMatch[3]) / 100;
    return [r1 * (1 - p) + r2 * p, g1 * (1 - p) + g2 * p, b1 * (1 - p) + b2 * p, 1];
  }
  throw new Error(`无法解析颜色表达式: ${expr}`);
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const alpha = fg[3];
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function relativeLuminance([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}

function contrastRatio(c1: Rgb, c2: Rgb): number {
  const l1 = relativeLuminance(c1);
  const l2 = relativeLuminance(c2);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssBlockVars(css: string, headerPattern: RegExp): Record<string, string> {
  const match = headerPattern.exec(css);
  assert.ok(match, `未在 theme-tokens.css 中找到预期区块: ${headerPattern}`);
  const start = css.indexOf('{', match.index);
  const end = css.indexOf('}', start);
  const body = css.slice(start + 1, end);
  const vars: Record<string, string> = {};
  for (const line of body.split('\n')) {
    const m = /^\s*(--[a-z0-9-]+)\s*:\s*([^;]+);/i.exec(line);
    if (m) vars[m[1]!] = m[2]!.trim();
  }
  return vars;
}

test('全部 8 套内置皮肤（4 皮肤 × 深/浅双模）核心前景/背景与状态徽章对比度均满足 WCAG AA ≥ 4.5:1', () => {
  const schemes: readonly SkinScheme[] = ['dark', 'light'];
  const fgKeys = [
    '--foreground',
    '--text-secondary',
    '--muted-foreground',
    '--subtle-foreground',
    '--accent-text',
    '--success-text',
    '--warning-text',
    '--danger-text',
  ] as const;
  const bgKeys = ['--bg-canvas', '--bg-surface', '--bg-sidebar', '--bg-sheet'] as const;
  const softBadgePairs: ReadonlyArray<readonly [string, string]> = [
    ['--success-text', '--success-soft'],
    ['--warning-text', '--warning-soft'],
    ['--danger-text', '--danger-soft'],
    ['--accent-text', '--accent-soft'],
  ];

  assert.equal(BUILTIN_SKINS.length * schemes.length, 8, '预期校验 8 套内置皮肤（4 × 深/浅）');

  const violations: string[] = [];

  for (const skin of BUILTIN_SKINS) {
    for (const scheme of schemes) {
      const palette = resolveSkinPalette(skin.id, scheme);
      const vars = deriveSkinCssVars(palette, scheme);

      for (const bgKey of bgKeys) {
        const bg = parseColor(vars[bgKey]!).slice(0, 3) as Rgb;
        for (const fgKey of fgKeys) {
          const fg = compositeOver(parseColor(vars[fgKey]!), bg);
          const ratio = contrastRatio(fg, bg);
          if (ratio < WCAG_AA_NORMAL_TEXT) {
            violations.push(`${skin.id}.${scheme} ${fgKey} on ${bgKey} = ${ratio.toFixed(2)}:1 (< 4.5)`);
          }
        }
      }

      for (const baseKey of ['--bg-canvas', '--bg-surface', '--bg-sheet'] as const) {
        const baseBg = parseColor(vars[baseKey]!).slice(0, 3) as Rgb;
        for (const [fgKey, softKey] of softBadgePairs) {
          const badgeBg = compositeOver(parseColor(vars[softKey]!), baseBg);
          const fg = compositeOver(parseColor(vars[fgKey]!), badgeBg);
          const ratio = contrastRatio(fg, badgeBg);
          if (ratio < WCAG_AA_NORMAL_TEXT) {
            violations.push(`${skin.id}.${scheme} ${fgKey} on ${softKey}/${baseKey} = ${ratio.toFixed(2)}:1 (< 4.5)`);
          }
        }
      }

      const primaryBg = parseColor(vars['--primary']!).slice(0, 3) as Rgb;
      const primaryFg = compositeOver(parseColor(vars['--primary-foreground']!), primaryBg);
      const primaryRatio = contrastRatio(primaryFg, primaryBg);
      if (primaryRatio < WCAG_AA_NORMAL_TEXT) {
        violations.push(`${skin.id}.${scheme} --primary-foreground on --primary = ${primaryRatio.toFixed(2)}:1`);
      }

      const accentBg = parseColor(vars['--accent-seed']!).slice(0, 3) as Rgb;
      const onAccent = compositeOver(parseColor(vars['--text-on-accent']!), accentBg);
      const accentRatio = contrastRatio(onAccent, accentBg);
      if (accentRatio < WCAG_AA_NORMAL_TEXT) {
        violations.push(`${skin.id}.${scheme} --text-on-accent on --accent-seed = ${accentRatio.toFixed(2)}:1`);
      }
    }
  }

  assert.deepEqual(violations, [], `存在未达 WCAG AA (4.5:1) 的配色组合:\n${violations.join('\n')}`);
});

test('theme-tokens.css 静态回退色板（:root 浅色与 :root.dark 深色）同样满足 WCAG AA ≥ 4.5:1', () => {
  const cssPath = path.resolve(import.meta.dirname, '../src/renderer/theme/theme-tokens.css');
  const css = fs.readFileSync(cssPath, 'utf8');
  const lightVars = extractCssBlockVars(css, /^:root\s*\{/m);
  const darkVars = extractCssBlockVars(css, /^:root\.dark,/m);

  const checkBlock = (label: string, vars: Record<string, string>) => {
    const bgs = ['--bg-canvas', '--bg-surface', '--bg-sidebar', '--bg-sheet'] as const;
    const fgs = [
      '--foreground',
      '--text-secondary',
      '--muted-foreground',
      '--subtle-foreground',
      '--accent-text',
      '--success-text',
      '--warning-text',
      '--danger-text',
    ] as const;

    for (const bgKey of bgs) {
      const bg = parseColor(vars[bgKey]!).slice(0, 3) as Rgb;
      for (const fgKey of fgs) {
        const fg = compositeOver(parseColor(vars[fgKey]!), bg);
        const ratio = contrastRatio(fg, bg);
        assert.ok(ratio >= WCAG_AA_NORMAL_TEXT, `${label} ${fgKey} on ${bgKey} = ${ratio.toFixed(2)}:1 < 4.5`);
      }
    }

    for (const baseKey of ['--bg-canvas', '--bg-surface', '--bg-sheet'] as const) {
      const baseBg = parseColor(vars[baseKey]!).slice(0, 3) as Rgb;
      for (const [fgKey, softKey] of [
        ['--success-text', '--success-soft'],
        ['--warning-text', '--warning-soft'],
        ['--danger-text', '--danger-soft'],
        ['--accent-text', '--accent-soft'],
      ] as const) {
        const badgeBg = compositeOver(parseColor(vars[softKey]!), baseBg);
        const fg = compositeOver(parseColor(vars[fgKey]!), badgeBg);
        const ratio = contrastRatio(fg, badgeBg);
        assert.ok(
          ratio >= WCAG_AA_NORMAL_TEXT,
          `${label} ${fgKey} on ${softKey}/${baseKey} = ${ratio.toFixed(2)}:1 < 4.5`,
        );
      }
    }
  };

  checkBlock('theme-tokens.css :root(light)', lightVars);
  checkBlock('theme-tokens.css :root.dark', darkVars);
});

test('validateSkinOverridesInput 拒绝空对象 / 全非配色键 / 3 位 Hex JSON 并列出被拒字段，绝不静默清空色板 (C-03)', () => {
  const emptyStr = validateSkinOverridesInput('   ');
  assert.equal(emptyStr.ok, false);

  const emptyObj = validateSkinOverridesInput('{}');
  assert.equal(emptyObj.ok, false);
  if (!emptyObj.ok) {
    assert.match(emptyObj.error, /空对象/);
  }

  const emptyBuckets = validateSkinOverridesInput({ dark: {}, light: {} });
  assert.equal(emptyBuckets.ok, false);

  const onlyNonColor = validateSkinOverridesInput({ radiusCard: '16px', fontSize: '18px' });
  assert.equal(onlyNonColor.ok, false);
  if (!onlyNonColor.ok) {
    assert.match(onlyNonColor.error, /radiusCard/);
    assert.match(onlyNonColor.error, /fontSize/);
    assert.deepEqual(onlyNonColor.rejectedKeys, ['radiusCard', 'fontSize']);
  }

  const shortHexFlat = validateSkinOverridesInput('{"accent": "#fff"}');
  assert.equal(shortHexFlat.ok, false);
  if (!shortHexFlat.ok) {
    assert.match(shortHexFlat.error, /accent/);
    assert.match(shortHexFlat.error, /3 位/);
    assert.deepEqual(shortHexFlat.rejectedKeys, ['accent']);
  }

  const shortHexNested = validateSkinOverridesInput({
    dark: { accent: '#22c55e', canvas: '#111' },
  });
  assert.equal(shortHexNested.ok, false);
  if (!shortHexNested.ok) {
    assert.match(shortHexNested.error, /dark\.canvas/);
    assert.match(shortHexNested.error, /3 位/);
  }
});

void test('8 套内置皮肤均满足开关滑块与危险/次级文本悬停态对比度要求 (CF-P2-24)', () => {
  for (const skin of BUILTIN_SKINS) {
    for (const scheme of ['dark', 'light'] as const) {
      const vars = deriveSkinCssVars(resolveSkinPalette(skin.id, scheme), scheme);
      const whiteOnAccent = contrastRatio([255, 255, 255], parseColor(vars['--accent-seed']!).slice(0, 3) as Rgb);
      assert.ok(whiteOnAccent >= 3.0, `${skin.id}.${scheme} white/--accent-seed=${whiteOnAccent.toFixed(2)}`);
      const surf = parseColor(vars['--bg-surface']!).slice(0, 3) as Rgb;
      const dangerHoverBg = compositeOver(parseColor(vars['--danger-soft-hover']!), surf);
      const dangerHoverRatio = contrastRatio(
        compositeOver(parseColor(vars['--danger-text']!), dangerHoverBg),
        dangerHoverBg,
      );
      assert.ok(
        dangerHoverRatio >= WCAG_AA_NORMAL_TEXT,
        `${skin.id}.${scheme} --danger-text/--danger-soft-hover=${dangerHoverRatio.toFixed(2)}`,
      );
    }
  }
});

void test('validateSkinOverridesInput 截断超大被拒键错误摘要并保留完整 rejectedKeys (CF-P2-26)', () => {
  const payload = JSON.stringify(Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`k${i}`, '#112233'])));
  const res = validateSkinOverridesInput(payload);
  assert.equal(res.ok, false);
  if (!res.ok) {
    assert.ok(res.error.length <= 500, `error too long: ${res.error.length}`);
    assert.match(res.error, /等共 5000 个字段/);
    assert.equal(res.rejectedKeys?.length, 5000);
  }
});
