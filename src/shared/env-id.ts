/**
 * 跨进程共享中文友好环境 ID 生成器（纯 TS、零 Node/Electron 依赖，兼容 Vite 渲染层与 `node --test`）。
 *
 * - 无损纯 ASCII（仅 `[A-Za-z0-9 _-]+`、归一化后满足 `[a-z0-9][a-z0-9-_]*`、长度 3..32 且非纯数字）：
 *   直接返回可读 slug（如 `shop-us-01`）。
 * - 含中文 / Emoji / 非 ASCII 剥离有损 / 纯数字 / 过短(<3)或过长(>32)截断有损：
 *   保留可读 ASCII 片段（纯数字前置 `env-`，无 ASCII 用 `env`），拼接基于完整 NFKC 规范化原名
 *   计算的确定性 6 位小写 base36 短码，预留 `-<6位>` 后再裁剪前缀以严格保证总长 <= 32。
 */

export const SUGGESTED_ENV_ID_MAX = 32;
const SHORT_HASH_LEN = 6;
const BASE36_MOD = 36 ** SHORT_HASH_LEN; // 2,176,782,336 (< 2^31)
const PREFIX_MAX = SUGGESTED_ENV_ID_MAX - SHORT_HASH_LEN - 1; // 25

const LOSSLESS_ASCII_INPUT_RE = /^[A-Za-z0-9 _-]+$/;
const SLUG_VALID_RE = /^[a-z0-9][a-z0-9-_]*$/;
const DIGITS_ONLY_RE = /^\d+$/;
const utf8Encoder = new TextEncoder();

function fmix32(value: number): number {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

/** 对完整 UTF-8 字节串计算确定性 6 位小写字母数字短码（双 32 位哈希混合，零 Node crypto 依赖）。 */
function shortHash6(input: string): string {
  const bytes = utf8Encoder.encode(input);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b + Math.imul(i + 1, 0x27d4eb2d);
    h2 = Math.imul((h2 << 13) | (h2 >>> 19), 0x165667b1) >>> 0;
  }
  const mixed = fmix32(h1 ^ Math.imul(h2, 0x9e3779b1));
  return (mixed % BASE36_MOD).toString(36).padStart(SHORT_HASH_LEN, '0');
}

function trimEdgeSeparators(value: string): string {
  return value.replace(/^[-_.]+|[-_.]+$/g, '');
}

function extractAsciiPrefix(normalized: string): string {
  const ascii = normalized
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/-+/g, '-');
  const trimmed = trimEdgeSeparators(ascii);
  if (!trimmed) return 'env';
  if (DIGITS_ONLY_RE.test(trimmed)) return `env-${trimmed}`;
  return trimmed;
}

function capPrefix(prefix: string, maxLen: number): string {
  const safeMax = Math.max(1, maxLen);
  const sliced = trimEdgeSeparators(prefix.slice(0, safeMax));
  if (!sliced) return 'env'.slice(0, safeMax);
  if (/^[a-z0-9]/.test(sliced)) return sliced;
  return 'env'.slice(0, safeMax);
}

/**
 * 根据用户输入的环境显示名生成稳定、可读、路径安全且长度 <= 32 的建议 ID。
 * 保证「北京门店01」与「上海门店01」生成互异且均通过后端 ID 校验的标识。
 */
export function suggestEnvironmentId(rawName: string): string {
  const normalized = (typeof rawName === 'string' ? rawName : '').trim().normalize('NFKC');

  if (normalized && LOSSLESS_ASCII_INPUT_RE.test(normalized)) {
    const slug = trimEdgeSeparators(normalized.toLowerCase().replace(/\s+/g, '-').replace(/-+/g, '-'));
    if (
      slug.length >= 3 &&
      slug.length <= SUGGESTED_ENV_ID_MAX &&
      !DIGITS_ONLY_RE.test(slug) &&
      SLUG_VALID_RE.test(slug)
    ) {
      return slug;
    }
  }

  const prefix = capPrefix(extractAsciiPrefix(normalized), PREFIX_MAX);
  return `${prefix}-${shortHash6(normalized)}`;
}

/**
 * 若 `baseId` 已被 `existingIds` 占用，自动递增 `-2`、`-3`…（超 32 时先裁前缀再拼后缀），
 * 直到返回首个未占用的合法环境 ID。
 */
export function nextAvailableEnvironmentId(
  baseId: string,
  existingIds: ReadonlySet<string> | readonly string[],
): string {
  const taken: ReadonlySet<string> = existingIds instanceof Set ? existingIds : new Set(existingIds);
  const cleaned = trimEdgeSeparators((typeof baseId === 'string' ? baseId : '').trim().toLowerCase());
  const base = cleaned && SLUG_VALID_RE.test(cleaned) ? cleaned : suggestEnvironmentId(baseId);

  if (base.length <= SUGGESTED_ENV_ID_MAX && !taken.has(base)) {
    return base;
  }
  const initialCandidate = base.length <= SUGGESTED_ENV_ID_MAX ? base : capPrefix(base, SUGGESTED_ENV_ID_MAX);
  if (!taken.has(initialCandidate)) {
    return initialCandidate;
  }

  for (let n = 2; ; n += 1) {
    const suffix = `-${n}`;
    const prefix = capPrefix(initialCandidate, SUGGESTED_ENV_ID_MAX - suffix.length);
    const candidate = `${prefix}${suffix}`;
    if (!taken.has(candidate)) {
      return candidate;
    }
  }
}
