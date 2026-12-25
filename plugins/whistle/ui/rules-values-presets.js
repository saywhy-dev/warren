/**
 * 全屏工作台子标签薄聚合入口（Rules / Values / Presets）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createPresetsTab } from './tab-presets.js';
import { createRulesTab } from './tab-rules.js';
import { createValuesTab } from './tab-values.js';

export function createRulesValuesPresetsTabs(ctx) {
  const { RulesTab, LineNumberEditor } = createRulesTab(ctx);
  const { ValuesTab } = createValuesTab(ctx, { LineNumberEditor });
  const { PresetsTab } = createPresetsTab(ctx);
  return { RulesTab, ValuesTab, PresetsTab };
}
