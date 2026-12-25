/**
 * 账号管理插件纯领域匹配与算法层（零宿主 ctx、零 SQLite、零 UI 框架依赖）。
 *
 * 独占职责：
 * - RFC 6238 TOTP（Base32 + SHA-1 / SHA-256 / SHA-512 + HMAC + otpauth://）；
 * - 站点智能匹配打分（匹配高分绝不等同于越权填充许可，填充放行仍由 domain-policy 与宿主实时校验）；
 * - 登录表单选择器优先级与分步字段过滤；
 * - 密码生成、CSV / JSON 导入解析与去重键推导。
 */
import { accountError, extractUrlMeta, hostMatchesRule, parseStrictDomainHost } from './domain-policy.js';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Map([...BASE32_ALPHABET].map((ch, idx) => [ch, idx]));

function decodeBase32(rawSecret) {
  const cleaned = String(rawSecret || '')
    .replace(/[\s-]+/g, '')
    .replace(/=+$/g, '')
    .toUpperCase();
  if (!cleaned) {
    throw accountError('ACCOUNT_TOTP_INVALID', 'TOTP secret 不能为空');
  }
  let bits = 0;
  let value = 0;
  const bytes = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = BASE32_LOOKUP.get(cleaned[i]);
    if (code === undefined) {
      throw accountError('ACCOUNT_TOTP_INVALID', `TOTP secret 包含非 Base32 字符: ${cleaned[i]}`);
    }
    value = (value << 5) | code;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  if (!bytes.length) {
    throw accountError('ACCOUNT_TOTP_INVALID', 'TOTP secret 长度不足');
  }
  return new Uint8Array(bytes);
}

function rotr32(x, n) {
  return (x >>> n) | (x << (32 - n));
}

function rotl32(x, n) {
  return (x << n) | (x >>> (32 - n));
}

function sha1(message) {
  const len = message.length;
  const padLen = (len % 64 < 56 ? 56 : 120) - (len % 64);
  const padded = new Uint8Array(len + padLen + 8);
  padded.set(message);
  padded[len] = 0x80;
  const bitLen = len * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLen >>> 0, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    for (let i = 0; i < 80; i += 1) {
      let f;
      let k;
      if (i < 20) {
        f = (b & c) | (~b & d);
        k = 0x5a827999;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + f + e + k + w[i]) | 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98,
  0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8,
  0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819,
  0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7,
  0xc67178f2,
]);

function sha256(message) {
  const len = message.length;
  const padLen = (len % 64 < 56 ? 56 : 120) - (len % 64);
  const padded = new Uint8Array(len + padLen + 8);
  padded.set(message);
  padded[len] = 0x80;
  const bitLen = len * 8;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(padded.length - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr32(w[i - 15], 7) ^ rotr32(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr32(w[i - 2], 17) ^ rotr32(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) | 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) | 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) | 0;
    }
    h0 = (h0 + a) | 0;
    h1 = (h1 + b) | 0;
    h2 = (h2 + c) | 0;
    h3 = (h3 + d) | 0;
    h4 = (h4 + e) | 0;
    h5 = (h5 + f) | 0;
    h6 = (h6 + g) | 0;
    h7 = (h7 + h) | 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) outView.setUint32(i * 4, hs[i], false);
  return out;
}

const MASK64 = 0xffffffffffffffffn;
const SHA512_K = [
  0x428a2f98d728ae22n,
  0x7137449123ef65cdn,
  0xb5c0fbcfec4d3b2fn,
  0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n,
  0x59f111f1b605d019n,
  0x923f82a4af194f9bn,
  0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n,
  0x12835b0145706fben,
  0x243185be4ee4b28cn,
  0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn,
  0x80deb1fe3b1696b1n,
  0x9bdc06a725c71235n,
  0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n,
  0xefbe4786384f25e3n,
  0x0fc19dc68b8cd5b5n,
  0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n,
  0x4a7484aa6ea6e483n,
  0x5cb0a9dcbd41fbd4n,
  0x76f988da831153b5n,
  0x983e5152ee66dfabn,
  0xa831c66d2db43210n,
  0xb00327c898fb213fn,
  0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n,
  0xd5a79147930aa725n,
  0x06ca6351e003826fn,
  0x142929670a0e6e70n,
  0x27b70a8546d22ffcn,
  0x2e1b21385c26c926n,
  0x4d2c6dfc5ac42aedn,
  0x53380d139d95b3dfn,
  0x650a73548baf63den,
  0x766a0abb3c77b2a8n,
  0x81c2c92e47edaee6n,
  0x92722c851482353bn,
  0xa2bfe8a14cf10364n,
  0xa81a664bbc423001n,
  0xc24b8b70d0f89791n,
  0xc76c51a30654be30n,
  0xd192e819d6ef5218n,
  0xd69906245565a910n,
  0xf40e35855771202an,
  0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n,
  0x1e376c085141ab53n,
  0x2748774cdf8eeb99n,
  0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n,
  0x4ed8aa4ae3418acbn,
  0x5b9cca4f7763e373n,
  0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn,
  0x78a5636f43172f60n,
  0x84c87814a1f0ab72n,
  0x8cc702081a6439ecn,
  0x90befffa23631e28n,
  0xa4506cebde82bde9n,
  0xbef9a3f7b2c67915n,
  0xc67178f2e372532bn,
  0xca273eceea26619cn,
  0xd186b8c721c0c207n,
  0xeada7dd6cde0eb1en,
  0xf57d4f7fee6ed178n,
  0x06f067aa72176fban,
  0x0a637dc5a2c898a6n,
  0x113f9804bef90daen,
  0x1b710b35131c471bn,
  0x28db77f523047d84n,
  0x32caab7b40c72493n,
  0x3c9ebe0a15c9bebcn,
  0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n,
  0x597f299cfc657e2an,
  0x5fcb6fab3ad6faecn,
  0x6c44198c4a475817n,
];

/**
 * @param {bigint} x
 * @param {bigint} n
 */
function rotr64(x, n) {
  return ((x >> n) | (x << (64n - n))) & MASK64;
}

function sha512(message) {
  const len = message.length;
  const padLen = (len % 128 < 112 ? 112 : 240) - (len % 128);
  const padded = new Uint8Array(len + padLen + 16);
  padded.set(message);
  padded[len] = 0x80;
  const view = new DataView(padded.buffer);
  const bitLen = BigInt(len) * 8n;
  view.setBigUint64(padded.length - 16, 0n, false);
  view.setBigUint64(padded.length - 8, bitLen, false);

  let h0 = 0x6a09e667f3bcc908n;
  let h1 = 0xbb67ae8584caa73bn;
  let h2 = 0x3c6ef372fe94f82bn;
  let h3 = 0xa54ff53a5f1d36f1n;
  let h4 = 0x510e527fade682d1n;
  let h5 = 0x9b05688c2b3e6c1fn;
  let h6 = 0x1f83d9abfb41bd6bn;
  let h7 = 0x5be0cd19137e2179n;
  const w = Array.from({ length: 80 });

  for (let offset = 0; offset < padded.length; offset += 128) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const s0 = rotr64(w[i - 15], 1n) ^ rotr64(w[i - 15], 8n) ^ (w[i - 15] >> 7n);
      const s1 = rotr64(w[i - 2], 19n) ^ rotr64(w[i - 2], 61n) ^ (w[i - 2] >> 6n);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) & MASK64;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let i = 0; i < 80; i += 1) {
      const S1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ (~e & g & MASK64);
      const temp1 = (h + S1 + ch + SHA512_K[i] + w[i]) & MASK64;
      const S0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) & MASK64;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }
    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  const hs = [h0, h1, h2, h3, h4, h5, h6, h7];
  for (let i = 0; i < 8; i += 1) outView.setBigUint64(i * 8, hs[i], false);
  return out;
}

function hmac(algorithm, keyBytes, dataBytes) {
  const hashFn = algorithm === 'SHA512' ? sha512 : algorithm === 'SHA256' ? sha256 : sha1;
  const blockSize = algorithm === 'SHA512' ? 128 : 64;
  const key = keyBytes.length > blockSize ? hashFn(keyBytes) : keyBytes;
  const padded = new Uint8Array(blockSize);
  padded.set(key);

  const iKeyPad = new Uint8Array(blockSize + dataBytes.length);
  const oKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    iKeyPad[i] = padded[i] ^ 0x36;
    oKeyPad[i] = padded[i] ^ 0x5c;
  }
  iKeyPad.set(dataBytes, blockSize);
  const inner = hashFn(iKeyPad);

  const outerInput = new Uint8Array(blockSize + inner.length);
  outerInput.set(oKeyPad);
  outerInput.set(inner, blockSize);
  return hashFn(outerInput);
}

export function parseTotpConfig(rawSecret) {
  const value = String(rawSecret || '').trim();
  if (!value) throw accountError('ACCOUNT_TOTP_MISSING', '未配置 TOTP');
  if (/^otpauth:\/\//i.test(value)) {
    let parsed;
    try {
      parsed = new URL(value);
    } catch {
      throw accountError('ACCOUNT_TOTP_INVALID', 'otpauth URI 格式非法');
    }
    if (parsed.hostname.toLowerCase() !== 'totp') {
      throw accountError('ACCOUNT_TOTP_UNSUPPORTED', `仅支持 otpauth://totp，不支持 ${parsed.hostname}`);
    }
    const secret = parsed.searchParams.get('secret') || '';
    const algorithm = (parsed.searchParams.get('algorithm') || 'SHA1').toUpperCase();
    if (!['SHA1', 'SHA256', 'SHA512'].includes(algorithm)) {
      throw accountError('ACCOUNT_TOTP_INVALID', `不支持的 TOTP 算法: ${algorithm}`);
    }
    const digitsRaw = parsed.searchParams.get('digits');
    const digits = digitsRaw ? Number(digitsRaw) : 6;
    if (!Number.isInteger(digits) || digits < 6 || digits > 8) {
      throw accountError('ACCOUNT_TOTP_INVALID', `digits 必须在 6-8 之间: ${digitsRaw}`);
    }
    const periodRaw = parsed.searchParams.get('period');
    const period = periodRaw ? Number(periodRaw) : 30;
    if (!Number.isInteger(period) || period < 1 || period > 300) {
      throw accountError('ACCOUNT_TOTP_INVALID', `period 必须在 1-300 秒之间: ${periodRaw}`);
    }
    return { key: decodeBase32(secret), algorithm, digits, period };
  }
  return { key: decodeBase32(value), algorithm: 'SHA1', digits: 6, period: 30 };
}

export function computeTotp(rawSecret, timestampMs = Date.now()) {
  const { key, algorithm, digits, period } = parseTotpConfig(rawSecret);
  const ts = Number.isFinite(Number(timestampMs)) ? Number(timestampMs) : Date.now();
  const nowSec = Math.floor(ts / 1000);
  const counter = BigInt(Math.floor(nowSec / period));
  const counterBytes = new Uint8Array(8);
  new DataView(counterBytes.buffer).setBigUint64(0, counter, false);

  const digest = hmac(algorithm, key, counterBytes);
  const offset = digest[digest.length - 1] & 0x0f;
  const binary =
    ((digest[offset] & 0x7f) << 24) |
    ((digest[offset + 1] & 0xff) << 16) |
    ((digest[offset + 2] & 0xff) << 8) |
    (digest[offset + 3] & 0xff);
  const code = String(binary % 10 ** digits).padStart(digits, '0');
  const mod = ((nowSec % period) + period) % period;
  const remainingSeconds = period - mod;
  return { code, period, remainingSeconds, digits, algorithm };
}

function extractDomainCandidate(rawItem, strictDomain) {
  const s = String(rawItem || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) {
    return extractUrlMeta(s).host;
  }
  if (strictDomain) {
    if (/\s/.test(s)) return '';
    if (s.toLowerCase() === 'localhost') return 'localhost';
    if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(s)) {
      return '';
    }
  }
  const cleaned = s.replace(/^\*\./, '');
  return extractUrlMeta(cleaned).host;
}

function scoreSiteMatch(account, targetMeta, pushReason) {
  if (!targetMeta.host) return 0;
  let siteScore = 0;
  const primary = extractUrlMeta(account.url);
  if (targetMeta.origin && primary.origin && targetMeta.origin === primary.origin) {
    siteScore = Math.max(siteScore, 120);
    pushReason('exact-origin');
  } else if (primary.hostWithPort && targetMeta.hostWithPort === primary.hostWithPort) {
    siteScore = Math.max(siteScore, 105);
    pushReason('exact-host-port');
  } else if (primary.host && targetMeta.host === primary.host) {
    siteScore = Math.max(siteScore, 95);
    pushReason('exact-host');
  }

  for (const extraUrl of account.urls) {
    const m = extractUrlMeta(extraUrl);
    if (targetMeta.origin && m.origin && targetMeta.origin === m.origin) {
      siteScore = Math.max(siteScore, 100);
      pushReason('extra-url-origin');
    } else if (m.host && m.host === targetMeta.host) {
      siteScore = Math.max(siteScore, 90);
      pushReason('extra-url-host');
    } else if (m.registrableDomain && m.registrableDomain === targetMeta.registrableDomain) {
      siteScore = Math.max(siteScore, 60);
      pushReason('same-domain');
    }
  }

  for (const allowed of account.allowedHosts) {
    const ruleHost = parseStrictDomainHost(allowed, 'host');
    if (ruleHost && hostMatchesRule(targetMeta.host, ruleHost)) {
      siteScore = Math.max(siteScore, targetMeta.host === ruleHost ? 88 : 75);
      pushReason('allowed-host');
    }
  }

  if (primary.registrableDomain && primary.registrableDomain === targetMeta.registrableDomain) {
    siteScore = Math.max(siteScore, 60);
    pushReason('same-domain');
  }

  for (const alias of account.displayAliases) {
    const a = alias.trim().toLowerCase();
    if (!a) continue;
    const aliasHost = extractDomainCandidate(a, true);
    if (aliasHost && hostMatchesRule(targetMeta.host, aliasHost)) {
      siteScore = Math.max(siteScore, 70);
      pushReason('alias-host');
    } else if (targetMeta.host.includes(a) || a.includes(targetMeta.host)) {
      siteScore = Math.max(siteScore, 45);
      pushReason('alias-match');
    }
  }
  return siteScore;
}

function scoreQueryMatch(account, query, caller, pushReason) {
  if (!query) return 0;
  const q = query.toLowerCase();
  const hay = [
    account.name,
    account.url,
    ...account.urls,
    // Agent 通道不把明文 username 纳入匹配打分，防侧信道枚举用户名
    ...(caller === 'ui' ? [account.username] : []),
    account.note,
    account.tags,
    ...account.displayAliases,
    ...account.appHints,
  ]
    .join(' ')
    .toLowerCase();
  if (!hay.includes(q)) return 0;
  pushReason('query-match');
  return 40;
}

function scorePreferenceBonus(account, pushReason) {
  let bonus = 0;
  if (account.pinned) {
    bonus += 15;
    pushReason('pinned');
  }
  if (account.useCount > 0) {
    bonus += Math.min(15, account.useCount);
    pushReason('frequent');
  }
  if (account.lastUsedAt) {
    const ageDays = (Date.now() - Date.parse(account.lastUsedAt)) / 86_400_000;
    if (Number.isFinite(ageDays) && ageDays >= 0 && ageDays <= 30) {
      bonus += Math.max(1, Math.round(10 - ageDays / 3));
      pushReason('recent');
    }
  }
  return bonus;
}

export function scoreAccountForTarget(account, targetMeta, environmentId, query, caller = 'agent') {
  const reasons = [];
  const pushReason = (r) => {
    if (!reasons.includes(r)) reasons.push(r);
  };

  const siteScore = scoreSiteMatch(account, targetMeta, pushReason);
  const queryScore = scoreQueryMatch(account, query, caller, pushReason);
  const hasContextSignal = targetMeta.host ? siteScore > 0 : query ? queryScore > 0 : true;
  if (!hasContextSignal) {
    return { score: 0, reasons: [] };
  }

  let score = siteScore + queryScore;
  if (environmentId && account.envIds.includes(environmentId)) {
    score += 25;
    pushReason('preferred-env');
  }
  if (score > 0 || (!targetMeta.host && !query)) {
    score += scorePreferenceBonus(account, pushReason);
  }
  return { score, reasons };
}

export function pickTarget(explicit, saved, detectedField) {
  if (explicit) return explicit;
  if (saved) return saved;
  if (detectedField) return detectedField.target ?? detectedField.selector;
  return undefined;
}

export function allowAutoField(detectedStep, kind) {
  if (!detectedStep || detectedStep === 'single' || detectedStep === 'none') return true;
  if (detectedStep === 'username-only') return kind === 'username';
  if (detectedStep === 'password-only') return kind === 'password';
  if (detectedStep === 'totp-only') return kind === 'totp';
  return true;
}

function randomInt(max) {
  const buf = new Uint32Array(1);
  const limit = Math.floor(0x100000000 / max) * max;
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

export function generatePassword(input) {
  const opts = input || {};
  const length = opts.length === undefined ? 20 : Number(opts.length);
  if (!Number.isInteger(length) || length < 8 || length > 128) {
    throw accountError('ACCOUNT_FIELD_INVALID', '密码长度 length 必须为 8-128 之间的整数');
  }
  const excludeAmbiguous = Boolean(opts.excludeAmbiguous === true);
  const sets = [];
  const enabledNames = [];
  if (opts.uppercase !== false) {
    sets.push(excludeAmbiguous ? 'ABCDEFGHJKLMNPQRSTUVWXYZ' : 'ABCDEFGHIJKLMNOPQRSTUVWXYZ');
    enabledNames.push('uppercase');
  }
  if (opts.lowercase !== false) {
    sets.push(excludeAmbiguous ? 'abcdefghijkmnopqrstuvwxyz' : 'abcdefghijklmnopqrstuvwxyz');
    enabledNames.push('lowercase');
  }
  if (opts.numbers !== false) {
    sets.push(excludeAmbiguous ? '23456789' : '0123456789');
    enabledNames.push('numbers');
  }
  if (opts.symbols !== false) {
    sets.push('!@#$%^&*()-_=+[]{}:,.?');
    enabledNames.push('symbols');
  }
  if (!sets.length) {
    throw accountError('ACCOUNT_FIELD_INVALID', '至少启用一种字符集（uppercase/lowercase/numbers/symbols）');
  }

  const combined = sets.join('');
  const chars = [];
  for (const s of sets) {
    chars.push(s[randomInt(s.length)]);
  }
  while (chars.length < length) {
    chars.push(combined[randomInt(combined.length)]);
  }
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return {
    password: chars.join(''),
    length,
    sets: enabledNames,
  };
}

function parseCsvRows(textContent) {
  const src = String(textContent || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let cell = '';
  let inQuotes = false;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (inQuotes) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(cell);
      cell = '';
    } else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && src[i + 1] === '\n') i += 1;
      row.push(cell);
      if (row.some((v) => v.length > 0)) rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    if (row.some((v) => v.length > 0)) rows.push(row);
  }
  return rows;
}

export function parseImportItems(format, content) {
  let effectiveFormat = format;
  if (effectiveFormat === 'auto') {
    if (typeof content === 'object' && content !== null) {
      effectiveFormat = 'json';
    } else {
      const trimmed = String(content || '').trim();
      effectiveFormat = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'json' : 'csv';
    }
  }

  if (effectiveFormat === 'json') {
    const data = typeof content === 'string' ? JSON.parse(content) : content;
    const list = Array.isArray(data) ? data : data && Array.isArray(data.accounts) ? data.accounts : null;
    if (!list) throw accountError('ACCOUNT_IMPORT_INVALID', 'JSON 导入内容必须是数组或包含 accounts 数组');
    return list;
  }

  const rows = parseCsvRows(String(content || ''));
  if (rows.length < 2) {
    throw accountError('ACCOUNT_IMPORT_INVALID', 'CSV 至少需要表头行和一行数据');
  }
  const headers = rows[0].map((h) => h.trim().toLowerCase());
  const mapCol = (aliases) => headers.findIndex((h) => aliases.includes(h));
  const idx = {
    name: mapCol(['name', 'title', 'site']),
    url: mapCol(['url', 'origin', 'website']),
    username: mapCol(['username', 'user', 'login', 'email']),
    password: mapCol(['password', 'pass']),
    note: mapCol(['note', 'notes', 'comment']),
    tags: mapCol(['tags', 'tag']),
    totpSecret: mapCol(['totp', 'totp_secret', 'totpsecret', 'otp']),
  };

  return rows.slice(1).map((cols) => {
    const getCol = (pos) => (pos >= 0 && pos < cols.length ? cols[pos] : '');
    const url = getCol(idx.url).trim();
    const rawName = getCol(idx.name).trim();
    const hostFallback = extractUrlMeta(url).host;
    return {
      name: rawName || hostFallback,
      url,
      username: getCol(idx.username).trim(),
      password: getCol(idx.password),
      note: getCol(idx.note).trim(),
      tags: getCol(idx.tags).trim(),
      totpSecret: getCol(idx.totpSecret).trim(),
    };
  });
}

export function dedupeKeyFor(item) {
  const host = extractUrlMeta(item.url).host;
  const primary =
    host ||
    String(item.name || '')
      .trim()
      .toLowerCase();
  const user = String(item.username || '')
    .trim()
    .toLowerCase();
  return `${primary}\0${user}`;
}
