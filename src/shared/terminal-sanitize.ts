/**
 * 终端转义序列清理工具（纯函数、零外部依赖）。
 *
 * 与 `bin/output-guard.mjs` 保持语义一致，供主进程与渲染层直接复用，
 * 切断 `src/` 对独立分发 `bin/` 的逆向引用。
 */
export function stripTerminalEscapes(input: string): string {
  const s = String(input);
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code === 0x1b) {
      const next = s.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < s.length) {
          const c = s.charCodeAt(i);
          if (c >= 0x40 && c <= 0x7e) break;
          i += 1;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < s.length) {
          const c = s.charCodeAt(i);
          if (c === 0x07) break;
          if (c === 0x1b && s.charCodeAt(i + 1) === 0x5c) {
            i += 1;
            break;
          }
          i += 1;
        }
        continue;
      }
      if (i + 1 < s.length) i += 1;
      continue;
    }
    if ((code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || (code >= 0x7f && code <= 0x9f)) {
      continue;
    }
    out += s[i];
  }
  return out;
}
