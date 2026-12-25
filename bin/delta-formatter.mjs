/**
 * 紧凑 AI 可读回执格式器（纯 ESM，零依赖）：
 * 将单步写动作回执与 `warren batch` 结果压缩为高信噪比纯文本，
 * 消灭嵌套 JSON 与双份数据冗余，大幅降低 LLM 上下文 Token 占用。
 */

function quoteShort(raw, maxLen = 80) {
  const cleaned = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 3)}...` : cleaned;
  return JSON.stringify(clipped);
}

function formatItemFlags(item) {
  const flags = [];
  if (item.beforeValue !== undefined && item.value !== undefined && item.beforeValue !== item.value) {
    flags.push(`${quoteShort(item.beforeValue, 40)} -> ${quoteShort(item.value, 40)}`);
  } else if (item.value !== undefined && item.value !== '') {
    flags.push(`value=${quoteShort(item.value, 48)}`);
  }
  if (item.beforeChecked !== undefined && item.checked !== item.beforeChecked) {
    flags.push(`${String(item.beforeChecked)} -> ${String(item.checked)}`);
  } else if (item.checked === true) {
    flags.push('checked');
  } else if (item.checked === 'mixed') {
    flags.push('checked=mixed');
  }
  if (item.beforeDisabled !== undefined && item.disabled !== item.beforeDisabled) {
    flags.push(item.disabled ? 'disabled' : 'enabled');
  } else if (item.disabled) {
    flags.push('disabled');
  }
  if (item.selected) flags.push('selected');
  if (item.ref) flags.push(`ref=${item.ref}`);
  return flags.length > 0 ? ` [${flags.join(', ')}]` : '';
}

function formatContextHints(hints, lines) {
  if (!hints) return;
  if (Array.isArray(hints.siteNotes) && hints.siteNotes.length > 0) {
    lines.push('# site-notes');
    for (const note of hints.siteNotes) {
      for (const row of String(note.content ?? '').split(/\r?\n/)) {
        const trimmed = row.trim();
        if (trimmed) lines.push(`- [${note.site}] ${trimmed}`);
      }
    }
  }
  if (Array.isArray(hints.savedFlows) && hints.savedFlows.length > 0) {
    lines.push('# saved-flows (one-step read-only GET, skips UI)');
    for (const flow of hints.savedFlows) {
      const sig = flow.params?.length ? `(${flow.params.join(', ')})` : '()';
      const desc = flow.description ? ` — ${flow.description}` : '';
      lines.push(`- ${flow.name}${sig}${desc}`);
    }
  }
}

export function formatSideEffectsLines(sideEffects) {
  if (!sideEffects || typeof sideEffects !== 'object') return [];
  const lines = [];
  if (sideEffects.openDialog) {
    const d = sideEffects.openDialog;
    lines.push(
      `[dialog-open] ${d.type}: ${quoteShort(d.message, 120)} (use \`warren browser dialog <env> accept|dismiss\`)`,
    );
  }
  if (Array.isArray(sideEffects.unhandledPopups)) {
    for (const p of sideEffects.unhandledPopups) {
      lines.push(`[unhandled-popup] tab #${p.index}: ${p.url}${p.title ? ` (${quoteShort(p.title, 40)})` : ''}`);
    }
  }
  if (Array.isArray(sideEffects.activeDownloads)) {
    for (const dl of sideEffects.activeDownloads) {
      lines.push(`[download] ${dl.filename || dl.downloadId} (id=${dl.downloadId})`);
    }
  }
  return lines;
}

/** 渲染结构化 `ActionDelta` 为紧凑多行文本。 */
export function formatDeltaSection(delta) {
  if (!delta || typeof delta !== 'object') return [];
  const lines = [];
  formatContextHints(delta.contextHints, lines);

  if (Array.isArray(delta.healed) && delta.healed.length > 0) {
    for (const h of delta.healed) {
      const scope = h.containerScope ? ` in ${h.containerScope}` : '';
      lines.push(`  → healed: ${h.ref} redrawn, matched ${h.role} ${quoteShort(h.name, 50)}${scope}`);
    }
  }

  if (delta.urlChanged || delta.titleChanged || delta.navError) {
    const parts = [];
    if (delta.urlChanged) parts.push(`url -> ${delta.url}`);
    if (delta.titleChanged && delta.title) parts.push(`title: ${quoteShort(delta.title, 70)}`);
    if (delta.navError) parts.push(`nav-error: ${delta.navError}`);
    if (parts.length > 0) lines.push(`  ${parts.join(' | ')}`);
  }

  if (Array.isArray(delta.network) && delta.network.length > 0) {
    for (const net of delta.network.slice(0, 8)) {
      lines.push(`  net: ${net}`);
    }
    if (delta.network.length > 8) {
      lines.push(`  net: ... (+${delta.network.length - 8} more requests)`);
    }
  }

  const nodes = delta.nodes;
  if (nodes) {
    if (Array.isArray(nodes.added)) {
      for (const item of nodes.added.slice(0, 20)) {
        const namePart = item.name ? ` ${quoteShort(item.name, 60)}` : '';
        lines.push(`  + ${item.role}${namePart}${formatItemFlags(item)}`);
      }
      if (nodes.added.length > 20) lines.push(`  + ... (+${nodes.added.length - 20} more added)`);
    }
    if (Array.isArray(nodes.changed)) {
      for (const item of nodes.changed.slice(0, 12)) {
        const namePart = item.name ? ` ${quoteShort(item.name, 60)}` : '';
        lines.push(`  ~ ${item.role}${namePart}${formatItemFlags(item)}`);
      }
      if (nodes.changed.length > 12) lines.push(`  ~ ... (+${nodes.changed.length - 12} more changed)`);
    }
    if (Array.isArray(nodes.removed) && nodes.removed.length > 0) {
      const preview = nodes.removed
        .slice(0, 5)
        .map((r) => `${r.role}${r.name ? ` ${quoteShort(r.name, 30)}` : ''}`)
        .join(', ');
      const more = nodes.removed.length > 5 ? `, +${nodes.removed.length - 5} more` : '';
      lines.push(`  - removed (${nodes.removed.length}): ${preview}${more}`);
    }
    if (Array.isArray(nodes.foldedGroups)) {
      for (const group of nodes.foldedGroups) {
        lines.push(`  ${group}`);
      }
    }
  }

  if (delta.openedText) {
    lines.push(`  text: ${delta.openedText}`);
  }

  lines.push(...formatSideEffectsLines(delta.sideEffects));

  if (delta.loopWarning) {
    lines.push(`[loop-warning] ${delta.loopWarning}`);
  }
  return lines;
}

/** 渲染单步写动作（click / fill / select / open 等）的紧凑回执。 */
export function formatActionResultText(actionLabel, result) {
  if (!result || typeof result !== 'object') {
    return `✓ ${actionLabel}${result !== undefined ? ` -> ${String(result)}` : ''}`;
  }

  const lines = [];
  const metaParts = [];
  if (typeof result.navigation === 'string' && result.navigation !== 'none') {
    metaParts.push(`navigation=${result.navigation}`);
  }
  if (result.cellChange && typeof result.cellChange === 'object') {
    const c = result.cellChange;
    metaParts.push(`gridcell ${quoteShort(c.before, 30)} -> ${quoteShort(c.after, 30)}`);
  }
  if (result.warning?.message) {
    metaParts.push(`warning: ${result.warning.message}`);
  }
  if (typeof result.changed === 'boolean' && result.checked !== undefined) {
    metaParts.push(
      result.changed ? `checked=${String(result.checked)}` : `unchanged (checked=${String(result.checked)})`,
    );
  }

  const delta = result.delta;
  const suffix =
    delta && delta.changed === false ? ' -> no change' : metaParts.length > 0 ? ` (${metaParts.join('; ')})` : '';
  lines.push(`✓ ${actionLabel}${suffix}`);

  if (delta) {
    lines.push(...formatDeltaSection(delta));
  } else {
    // 未启用 delta（如 `--no-changes`）时仍输出即时弹窗/新页/自愈提醒
    if (Array.isArray(result.healed)) {
      for (const h of result.healed) {
        lines.push(`  → healed: ${h.ref} redrawn, matched ${h.role} ${quoteShort(h.name, 50)}`);
      }
    }
    lines.push(
      ...formatSideEffectsLines({
        openDialog: result.dialog ?? null,
        unhandledPopups: result.popups,
        activeDownloads: result.downloads,
      }),
    );
  }

  return lines.join('\n');
}

const UNKNOWN_OUTCOME_CODES = new Set([
  'TIMEOUT',
  'CONNECTION_CLOSED',
  'RPC_TIMEOUT',
  'ECONNRESET',
  'EPIPE',
  'ETIMEDOUT',
  'TARGET_CRASHED',
]);

function formatStepIndices(steps) {
  if (!Array.isArray(steps) || steps.length === 0) return '无';
  const sorted = [...new Set(steps)].sort((a, b) => a - b);
  const parts = [];
  let start = sorted[0];
  let prev = sorted[0];
  for (let i = 1; i <= sorted.length; i += 1) {
    const curr = sorted[i];
    if (curr === prev + 1) {
      prev = curr;
      continue;
    }
    if (prev - start >= 2) parts.push(`#${start}–#${prev}`);
    else if (prev > start) parts.push(`#${start}, #${prev}`);
    else parts.push(`#${start}`);
    start = curr;
    prev = curr;
  }
  return parts.join(', ');
}

function deriveBatchSummary(batchResult, results) {
  if (batchResult.summary && typeof batchResult.summary === 'object') {
    return batchResult.summary;
  }
  const succeededSteps = [];
  const failedSteps = [];
  const unknownSteps = [];
  for (const r of results) {
    if (r.ok) succeededSteps.push(r.step);
    else if (r.outcome === 'unknown' || UNKNOWN_OUTCOME_CODES.has(r.error?.code)) unknownSteps.push(r.step);
    else failedSteps.push(r.step);
  }
  return {
    totalSteps: results.length,
    succeededSteps,
    failedSteps,
    skippedSteps: [],
    unknownSteps,
    stopReason: batchResult.hardStop
      ? 'hard-stop'
      : batchResult.abortedAt !== undefined
        ? 'bail'
        : failedSteps.length > 0 || unknownSteps.length > 0
          ? 'completed-with-errors'
          : 'completed',
  };
}

/** 渲染 `warren batch` 的四态步骤摘要与恢复指引（供常规与 hard-stop 路径共用）。 */
export function formatBatchSummaryLines(summary) {
  if (!summary || typeof summary !== 'object') return [];
  const lines = [];
  const succeeded = Array.isArray(summary.succeededSteps) ? summary.succeededSteps : [];
  const failed = Array.isArray(summary.failedSteps) ? summary.failedSteps : [];
  const unknown = Array.isArray(summary.unknownSteps) ? summary.unknownSteps : [];
  const skipped = Array.isArray(summary.skippedSteps) ? summary.skippedSteps : [];
  const parts = [`总步数=${summary.totalSteps ?? succeeded.length + failed.length + unknown.length + skipped.length}`];
  parts.push(`已完成=${formatStepIndices(succeeded)}`);
  if (failed.length > 0) parts.push(`失败=${formatStepIndices(failed)}`);
  if (unknown.length > 0) parts.push(`未知=${formatStepIndices(unknown)}`);
  if (skipped.length > 0) parts.push(`未执行=${formatStepIndices(skipped)}`);
  lines.push(`summary: ${parts.join(' | ')}`);
  if (summary.recoveryHint) {
    lines.push(`恢复指引: ${summary.recoveryHint}`);
  }
  return lines;
}

/** 渲染 `warren batch` 的紧凑文本回执（替代原先全量嵌套 JSON）。 */
export function formatBatchResultText(batchResult) {
  if (!batchResult || typeof batchResult !== 'object') return String(batchResult ?? '');
  const results = Array.isArray(batchResult.results) ? batchResult.results : [];
  const okCount = results.filter((r) => r.ok).length;
  const headerIcon = batchResult.ok ? '✓' : '✗';
  const abortNote =
    batchResult.abortedAt !== undefined
      ? batchResult.hardStop
        ? ` (hard-stop at step ${batchResult.abortedAt})`
        : ` (bailed at step ${batchResult.abortedAt})`
      : '';
  const lines = [`${headerIcon} batch ${okCount}/${results.length} steps ok${abortNote}`];
  const summary = deriveBatchSummary(batchResult, results);

  const inlineBlocks = [];
  for (const r of results) {
    if (r.ok) {
      let summaryText = 'ok';
      if (typeof r.result === 'string' && r.result.includes('\n')) {
        summaryText = `output (${r.result.length} chars, see below)`;
        inlineBlocks.push(`--- step ${r.step} (${r.cmd}) ---\n${r.result}`);
      } else if (r.result && typeof r.result === 'object' && typeof r.result.text === 'string' && r.cmd === 'read') {
        summaryText = `read (${r.result.text.length} chars, see below)`;
        inlineBlocks.push(`--- step ${r.step} (read ${r.result.url ?? ''}) ---\n${r.result.text}`);
      } else if (r.result && typeof r.result === 'object' && typeof r.result.url === 'string' && r.cmd === 'goto') {
        summaryText = r.result.url;
      } else if (typeof r.result === 'string' || typeof r.result === 'number' || typeof r.result === 'boolean') {
        summaryText = quoteShort(r.result, 80);
      }
      lines.push(`  ${r.step}. ${r.cmd} -> ${summaryText}`);
    } else {
      const code = r.error?.code ?? 'ERROR';
      const msg = r.error?.message ?? 'failed';
      const isUnknown = r.outcome === 'unknown' || UNKNOWN_OUTCOME_CODES.has(code);
      lines.push(`  ${r.step}. ${r.cmd} -> ✗ ${code}${isUnknown ? ' [结果未知]' : ''}: ${msg}`);
      const remedy = r.error?.details?.remedy;
      if (remedy) lines.push(`     建议: ${remedy}`);
    }
  }

  lines.push(...formatBatchSummaryLines(summary));

  const richDelta = batchResult.delta?.actionDelta;
  if (richDelta) {
    lines.push(richDelta.changed ? 'delta:' : 'delta: no change');
    lines.push(...formatDeltaSection(richDelta));
  } else if (batchResult.delta) {
    // 向后兼容旧形状 BatchDeltaReceipt
    const d = batchResult.delta;
    const parts = [];
    if (d.urlChanged) parts.push(`url -> ${d.url}`);
    if (d.titleChanged && d.title) parts.push(`title: ${quoteShort(d.title, 60)}`);
    if (d.interactiveDelta?.summary) parts.push(d.interactiveDelta.summary);
    if (parts.length > 0) lines.push(`delta: ${parts.join(' | ')}`);
    if (Array.isArray(d.networkSummary)) {
      for (const n of d.networkSummary.slice(0, 8)) lines.push(`  net: ${n}`);
    }
    if (Array.isArray(d.interactiveDelta?.added)) {
      for (const a of d.interactiveDelta.added.slice(0, 15)) {
        lines.push(`  + ${a.role} ${quoteShort(a.name, 50)}${a.ref ? ` [ref=${a.ref}]` : ''}`);
      }
    }
    if (Array.isArray(d.events) && d.events.length > 0) {
      for (const ev of d.events.slice(0, 5)) {
        lines.push(`  [event] ${ev.kind}: ${ev.url ?? ev.message ?? JSON.stringify(ev)}`);
      }
    }
  }

  if (inlineBlocks.length > 0) {
    lines.push('', ...inlineBlocks);
  }
  return lines.join('\n');
}
