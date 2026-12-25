import type { SkinColorPalette } from '@shared/skin';
import type { ThemePreference } from '@shared/types';

function MiniSkinCanvas({ palette }: { palette: SkinColorPalette }) {
  return (
    <span className="flex flex-1 gap-1 p-1.5" style={{ backgroundColor: palette.frame }}>
      <span
        className="flex flex-1 gap-1 overflow-hidden rounded-[4px] border p-1"
        style={{ backgroundColor: palette.canvas, borderColor: `${palette.border}66` }}
      >
        <span className="flex w-5 flex-col gap-1 rounded-[2px] p-0.5" style={{ backgroundColor: palette.sidebar }}>
          <span
            className="block h-1 w-full rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.6 }}
          />
          <span
            className="block h-1 w-2/3 rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.35 }}
          />
        </span>
        <span className="flex flex-1 flex-col gap-1">
          <span className="h-1.5 w-7 rounded-full" style={{ backgroundColor: palette.accent }} />
          <span
            className="flex-1 rounded-[3px] border"
            style={{ backgroundColor: palette.surface, borderColor: `${palette.border}55` }}
          />
        </span>
      </span>
    </span>
  );
}

export function ThemePreviewThumb({
  mode,
  darkPalette,
  lightPalette,
}: {
  mode: ThemePreference;
  darkPalette: SkinColorPalette;
  lightPalette: SkinColorPalette;
}) {
  if (mode === 'system') {
    return (
      <span
        aria-hidden
        className="flex aspect-[1.65] w-full overflow-hidden rounded-[var(--radius-lg)] border border-border-grouped bg-sheet transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
      >
        <MiniSkinCanvas palette={darkPalette} />
        <span className="w-px shrink-0 bg-border-grouped" />
        <MiniSkinCanvas palette={lightPalette} />
      </span>
    );
  }
  const palette = mode === 'dark' ? darkPalette : lightPalette;
  return (
    <span
      aria-hidden
      className="flex aspect-[1.65] w-full overflow-hidden rounded-[var(--radius-lg)] border border-border-grouped bg-sheet transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
    >
      <MiniSkinCanvas palette={palette} />
    </span>
  );
}

export function SkinPresetThumb({ palette }: { palette: SkinColorPalette }) {
  return (
    <span
      aria-hidden
      className="flex aspect-[1.65] w-full flex-col justify-between overflow-hidden rounded-[var(--radius-md)] border border-border-grouped p-1.5 transition-transform duration-120 ease-out group-active/choice:scale-[0.97]"
      style={{ backgroundColor: palette.frame }}
    >
      <span
        className="flex flex-1 gap-1 overflow-hidden rounded-[4px] border p-1"
        style={{ backgroundColor: palette.canvas, borderColor: `${palette.border}66` }}
      >
        <span className="flex w-4 flex-col gap-1 rounded-[2px] p-0.5" style={{ backgroundColor: palette.sidebar }}>
          <span
            className="block h-1 w-full rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.65 }}
          />
          <span
            className="block h-1 w-2/3 rounded-full"
            style={{ backgroundColor: palette.textMuted, opacity: 0.35 }}
          />
        </span>
        <span className="flex flex-1 flex-col gap-1">
          <span className="h-1.5 w-6 rounded-full" style={{ backgroundColor: palette.accent }} />
          <span
            className="flex-1 rounded-[3px] border"
            style={{ backgroundColor: palette.surface, borderColor: `${palette.border}55` }}
          />
        </span>
      </span>
      <span className="mt-1 flex w-full items-center gap-1">
        {[palette.frame, palette.canvas, palette.surface, palette.accent, palette.text].map((hex, i) => (
          <span
            key={i}
            className="h-2 flex-1 rounded-[2px] border border-border-strong"
            style={{ backgroundColor: hex }}
          />
        ))}
      </span>
    </span>
  );
}
