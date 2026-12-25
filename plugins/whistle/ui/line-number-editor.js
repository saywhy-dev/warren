/**
 * 大文本节流窗口化行号编辑器（避免万行规则一次性挂载上万行号 DOM 节点）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
export function createLineNumberEditor(ctx) {
  const { h, React, Textarea, cn } = ctx;
  const { useCallback, useEffect, useRef, useState } = React;

  const LINE_HEIGHT_PX = 19.2; // 12px * 1.6
  const PADDING_Y_PX = 12; // py-3
  const OVERSCAN_LINES = 20;
  const WINDOW_THRESHOLD = 200;

  function LineNumberEditor({ value, onChange, onKeyDown, placeholder, ariaLabel, minHeightClass = 'min-h-[240px]' }) {
    const gutterRef = useRef(null);
    const rafRef = useRef(0);
    const [viewport, setViewport] = useState({ scrollTop: 0, height: 420 });
    const lineCount = Math.max(1, String(value || '').split('\n').length);
    const isWindowed = lineCount > WINDOW_THRESHOLD;

    const scheduleSync = useCallback(
      (target) => {
        if (gutterRef.current) gutterRef.current.scrollTop = target.scrollTop;
        if (!isWindowed) return;
        const nextTop = target.scrollTop;
        const nextHeight = target.clientHeight || 420;
        if (rafRef.current) return;
        rafRef.current = window.requestAnimationFrame(() => {
          rafRef.current = 0;
          setViewport((prev) =>
            prev.scrollTop === nextTop && prev.height === nextHeight
              ? prev
              : { scrollTop: nextTop, height: nextHeight },
          );
        });
      },
      [isWindowed],
    );

    useEffect(
      () => () => {
        if (rafRef.current) window.cancelAnimationFrame(rafRef.current);
      },
      [],
    );

    const startLine = isWindowed ? Math.max(0, Math.floor(viewport.scrollTop / LINE_HEIGHT_PX) - OVERSCAN_LINES) : 0;
    const endLine = isWindowed
      ? Math.min(lineCount, Math.ceil((viewport.scrollTop + viewport.height) / LINE_HEIGHT_PX) + OVERSCAN_LINES)
      : lineCount;

    const gutterInner = isWindowed
      ? h(
          'div',
          { style: { position: 'relative', height: `${lineCount * LINE_HEIGHT_PX + PADDING_Y_PX * 2}px` } },
          h(
            'div',
            { style: { transform: `translateY(${PADDING_Y_PX + startLine * LINE_HEIGHT_PX}px)` } },
            ...Array.from({ length: Math.max(0, endLine - startLine) }, (_, offset) => {
              const lineNo = startLine + offset + 1;
              return h('div', { key: lineNo, style: { height: `${LINE_HEIGHT_PX}px` } }, String(lineNo));
            }),
          ),
        )
      : Array.from({ length: lineCount }, (_, idx) => h('div', { key: idx }, String(idx + 1)));

    return h(
      'div',
      {
        className: cn(
          'flex flex-1 overflow-hidden rounded-[var(--radius-lg)] border border-border bg-sheet-inset',
          minHeightClass,
        ),
        'data-slot': 'whistle-code-editor',
        'data-windowed': isWindowed ? 'true' : 'false',
      },
      h(
        'div',
        {
          ref: gutterRef,
          'aria-hidden': true,
          className: cn(
            'w-11 shrink-0 overflow-hidden border-r border-border bg-frame/65 pr-2.5 text-right font-mono text-[12px] leading-[1.6] text-subtle-foreground tabular-nums select-none',
            !isWindowed && 'py-3',
          ),
        },
        gutterInner,
      ),
      h(Textarea, {
        value,
        onChange,
        onKeyDown,
        onScroll: (e) => scheduleSync(e.currentTarget),
        placeholder,
        'aria-label': ariaLabel,
        spellCheck: false,
        wrap: 'off',
        className:
          'h-full min-h-0 flex-1 resize-none overflow-auto rounded-none border-0 bg-transparent px-3.5 py-3 font-mono text-[12px] leading-[1.6] whitespace-pre text-foreground shadow-none [field-sizing:fixed] focus-visible:border-transparent focus-visible:bg-transparent',
      }),
    );
  }

  return { LineNumberEditor };
}
