import assert from 'node:assert/strict';
import test from 'node:test';
import {
  BUILTIN_SKINS,
  DEFAULT_SKIN_ID,
  SKIN_COLOR_KEYS,
  deriveSkinCssVars,
  isSkinId,
  resolveSkinPalette,
  sanitizeSkinColorPatch,
  sanitizeSkinOverrides,
  validateSkinOverridesInput,
} from '../src/shared/skin.ts';
import { toAppSettings } from '../src/main/domain/approval.ts';
import { DEFAULT_APP_SETTINGS } from '../src/main/domain/settings-defaults.ts';

test('皮肤只允许修改 12 个 Hex 配色键，结构性 Token 键会被严格过滤', () => {
  const dirty = {
    accent: '#FF6600',
    canvas: '#121212',
    radius: '24px',
    fontSize: '18px',
    controlHeight: '44px',
    spacing: '12px',
    border: 'not-a-hex',
    frame: '#fff',
  };
  const clean = sanitizeSkinColorPatch(dirty);
  assert.deepEqual(clean, {
    accent: '#ff6600',
    canvas: '#121212',
  });

  const validated = validateSkinOverridesInput({
    dark: {
      accent: '#22c55e',
      radiusCard: '99px',
      fontSans: 'Comic Sans',
    },
    light: {
      canvas: '#fefefe',
      durationHover: '500ms',
    },
    spacingScale: 2,
  });
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.deepEqual(validated.overrides, {
      dark: { accent: '#22c55e' },
      light: { canvas: '#fefefe' },
    });
    assert.deepEqual(validated.ignoredKeys.sort(), [
      'dark.fontSans',
      'dark.radiusCard',
      'light.durationHover',
      'spacingScale',
    ]);
  }
});

test('deriveSkinCssVars 只输出颜色类 CSS 变量，绝不覆盖圆角/字体/高度/动效等基础 Token', () => {
  for (const skin of BUILTIN_SKINS) {
    for (const scheme of ['dark', 'light'] as const) {
      const palette = resolveSkinPalette(skin.id, scheme);
      for (const key of SKIN_COLOR_KEYS) {
        assert.match(palette[key], /^#[0-9a-f]{6}$/i, `${skin.id}.${scheme}.${key}`);
      }
      const vars = deriveSkinCssVars(palette, scheme);
      assert.equal(vars['--bg-canvas'], palette.canvas);
      assert.equal(vars['--bg-frame'], palette.frame);
      assert.equal(palette.sidebar, palette.frame, `${skin.id}.${scheme} 外框与左环境轨必须同色阶一体，避免底边露缝`);
      assert.equal(vars['--accent-seed'], palette.accent);
      for (const name of Object.keys(vars)) {
        assert.ok(
          !/^--(radius|font|text-size|leading|space|control-|duration|ease|layer|shell-|sidebar-width|switch-)/i.test(
            name,
          ) && !/shadow/i.test(name),
          `皮肤不允许覆盖基础结构或阴影 Token: ${name}`,
        );
      }
    }
  }
});

test('浅色/暗色选中态对齐 OpenBot 光学规范，且与菜单高亮解耦', () => {
  const lightPalette = resolveSkinPalette('neutral', 'light');
  const lightVars = deriveSkinCssVars(lightPalette, 'light');
  assert.equal(lightVars['--surface-selected'], lightPalette.surface);
  assert.equal(lightVars['--surface-tab-selected'], lightPalette.surface);
  assert.notEqual(lightVars['--surface-highlight'], lightPalette.surface);
  assert.notEqual(lightVars['--surface-selected-border'], 'transparent');
  assert.ok(lightVars['--menu-edge']);
  assert.ok(lightVars['--menu-highlight']);

  const darkPalette = resolveSkinPalette('neutral', 'dark');
  const darkVars = deriveSkinCssVars(darkPalette, 'dark');
  assert.equal(darkVars['--surface-selected'], darkPalette.surface);
  assert.equal(darkVars['--surface-selected-border'], 'transparent');
  assert.notEqual(darkVars['--surface-tab-selected'], darkPalette.canvas);
});

test('toAppSettings 规范化 skin 与 skinOverrides，非法值安全退回默认皮肤', () => {
  assert.equal(isSkinId(DEFAULT_SKIN_ID), true);
  assert.equal(isSkinId('unknown-skin'), false);
  assert.deepEqual(toAppSettings({}), DEFAULT_APP_SETTINGS);

  const parsed = toAppSettings({
    skin: 'paper',
    skinOverrides: JSON.stringify({
      dark: { accent: '#12ab34', radius: '99px' },
      light: { surface: '#fffffa' },
    }),
  });
  assert.equal(parsed.skin, 'paper');
  assert.deepEqual(parsed.skinOverrides, {
    dark: { accent: '#12ab34' },
    light: { surface: '#fffffa' },
  });

  const fallback = toAppSettings({
    skin: 'nonexistent',
    skinOverrides: '{broken json',
  });
  assert.equal(fallback.skin, DEFAULT_SKIN_ID);
  assert.deepEqual(fallback.skinOverrides, {});
  assert.deepEqual(sanitizeSkinOverrides(['invalid']), {});
});

test('deriveSkinCssVars 的 --chart-4 随皮肤色板与 accent 覆写动态派生，且与 chart-1/2/3/5 区分', () => {
  const neutralDark = deriveSkinCssVars(resolveSkinPalette('neutral', 'dark'), 'dark');
  const paperDark = deriveSkinCssVars(resolveSkinPalette('paper', 'dark'), 'dark');
  const neutralLight = deriveSkinCssVars(resolveSkinPalette('neutral', 'light'), 'light');
  const overridden = deriveSkinCssVars(resolveSkinPalette('neutral', 'dark', { dark: { accent: '#22c55e' } }), 'dark');

  assert.match(neutralDark['--chart-4']!, /^#[0-9a-f]{6}$/);
  assert.match(neutralLight['--chart-4']!, /^#[0-9a-f]{6}$/);
  assert.notEqual(neutralDark['--chart-4'], paperDark['--chart-4']);
  assert.notEqual(neutralDark['--chart-4'], neutralLight['--chart-4']);
  assert.notEqual(neutralDark['--chart-4'], overridden['--chart-4']);
  for (const key of ['--chart-1', '--chart-2', '--chart-3', '--chart-5'] as const) {
    assert.notEqual(neutralDark['--chart-4'], neutralDark[key]);
    assert.notEqual(paperDark['--chart-4'], paperDark[key]);
  }
});
