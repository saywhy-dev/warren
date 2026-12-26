/**
 * 输入护盾透明护盾 WebGL2 光场与液态玻璃灵动岛内联运行时脚本生成器。
 *
 * 安全约束：仅接受经过整数校验的 maxSteps 数值插值，杜绝模板注入；
 * 全部动态文本在客户端严格经 textContent 写入并二次脱敏。
 */
export function buildShieldScript(maxSteps: number): string {
  const safeMaxSteps = Number.isInteger(maxSteps) && maxSteps > 0 ? maxSteps : 5;
  return `
    (() => {
      const STALE_MS = 300000;
      const INTRO_FULLSCREEN_SEC = 1.65;
      const MAX_STEPS = ${safeMaxSteps};
      const URL_RE = /(?:https?|socks[45]h?):\\/\\/[^\\s"'<>)]+/gi;
      const SENSITIVE_URL_KEY_RE = /password|passwd|secret|token|api[_-]?key|cookie|session|authorization|^(?:set-cookie|proxy-authorization|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$/i;
      const SENSITIVE_FILL_RE = /(fill\\s*\\(\\s*["'][^"']*(?:password|passwd|pwd|secret|token|api[_-]?key|cookie|密码|口令|验证码|密钥|令牌)[^"']*["']\\s*,\\s*)(?:"[^"]*"|'[^']*'|[^)]+)/gi;
      const SENSITIVE_KV_RE = /(password|passwd|pwd|secret|token|api[_-]?key|access[_-]?token|auth[_-]?token|cookie|set-cookie|session[_-]?id|authorization|credential|密码|口令|验证码|密钥|令牌)(\\s*(?:[:=：]|=>)\\s*)(?:bearer\\s+[^\\s,;)&]+|"[^"]*"|'[^']*'|[^\\s,;)&]+)/gi;
      const BEARER_RE = /\\bbearer\\s+[a-z0-9._~+/=-]{4,}/gi;

      const redactInlineUrl = (rawUrl) => {
        try {
          const url = new URL(rawUrl);
          let hit = false;
          if (url.password) {
            url.password = '[REDACTED]';
            hit = true;
          } else if (url.username) {
            url.username = '[REDACTED]';
            hit = true;
          }
          for (const [key] of [...url.searchParams]) {
            if (SENSITIVE_URL_KEY_RE.test(key.trim())) {
              url.searchParams.set(key, '[REDACTED]');
              hit = true;
            }
          }
          return hit ? url.toString() : rawUrl;
        } catch (err) {
          void err;
          return rawUrl;
        }
      };

      const sanitizeText = (raw, maxLen) => {
        if (typeof raw !== 'string') return '';
        let stripped = '';
        for (let i = 0; i < raw.length; i += 1) {
          const code = raw.charCodeAt(i);
          stripped += code < 0x20 || code === 0x7f ? ' ' : raw[i];
        }
        let text = stripped.replace(/\\s+/g, ' ').trim();
        if (!text) return '';
        text = text.replace(URL_RE, redactInlineUrl);
        text = text.replace(SENSITIVE_FILL_RE, '$1"[REDACTED]"');
        text = text.replace(SENSITIVE_KV_RE, '$1$2[REDACTED]');
        text = text.replace(BEARER_RE, 'Bearer [REDACTED]');
        if (maxLen && text.length > maxLen) return text.slice(0, maxLen - 1) + '…';
        return text;
      };

      const state = {
        caller: 'Agent',
        mode: 'idle',
        theme: 'dark',
        phase: 'acting',
        dockAnchor: 'bottom-center',
        startedAt: 0,
        lastActivityAt: 0,
        lastAction: '',
        actionCount: 0,
        recentSteps: [],
        showControlPill: true,
        attached: false,
        visible: false,
      };
      const catchEl = document.getElementById('catch');
      const canvas = document.getElementById('shield-canvas');
      const islandWrap = document.getElementById('island-wrap');
      const islandDrawer = document.getElementById('island-drawer');
      const drawerCaller = document.getElementById('drawer-caller');
      const drawerPhase = document.getElementById('drawer-phase');
      const drawerMeta = document.getElementById('drawer-meta');
      const drawerSteps = document.getElementById('drawer-steps');
      const drawerCollapseBtn = document.getElementById('drawer-collapse-btn');
      const chipToggle = document.getElementById('chip-toggle');
      const statusCaller = document.getElementById('status-caller');
      const statusLabel = document.getElementById('status-label');
      const statusMeta = document.getElementById('status-meta');
      const targetBox = document.getElementById('target-box');
      const targetTag = document.getElementById('target-tag');
      const cursor = document.getElementById('cursor');
      const ripple = document.getElementById('ripple');
      const nudge = document.getElementById('nudge');
      const nudgeText = document.getElementById('nudge-text');
      const nudgeTakeover = document.getElementById('nudge-takeover');
      const nudgeFinish = document.getElementById('nudge-finish');
      const motionQuery = window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)');
      let chipTimer = 0;
      let cursorTimer = 0;
      let boxTimer = 0;
      let nudgeTimer = 0;
      let tickTimer = 0;
      let tempActionText = '';
      let wasActive = false;
      let lastSessionStartedAt = 0;
      let expanded = false;

      // -----------------------------------------------------------------------
      // Ardia PowerUp + Halo 慢流速物理光场（WebGL2 + 空心四边几何体裁剪）
      // -----------------------------------------------------------------------
      const VERT_SRC = \`#version 300 es
      in vec2 aPos;
      in vec2 aUv;
      out vec2 vUv;
      void main() {
        vUv = aUv;
        gl_Position = vec4(aPos, 0.0, 1.0);
      }\`;

      const FRAG_SRC = \`#version 300 es
      precision highp float;
      in vec2 vUv;
      out vec4 outColor;

      uniform vec2 uResolution;
      uniform float uTime;
      uniform float uCornerRadius;
      uniform float uGlowSize;
      uniform float uBurstElapsed;
      uniform float uIntroElapsed;
      uniform float uIsDark;
      uniform float uThinking;
      uniform float uStale;

      const float TWO_PI = 6.28318530;

      vec3 haloHash33(vec3 p) {
        vec3 p3 = fract(p * vec3(0.1031, 0.11369, 0.13787));
        p3 += dot(p3, p3.yxz + 19.19);
        return -1.0 + 2.0 * fract((p3.xxy + p3.yzz) * p3.zyx);
      }

      float haloNoise(vec3 p) {
        const float F3 = 0.333333343, G3 = 0.166666672;
        vec3 s = floor(p + (p.x + p.y + p.z) * F3);
        vec3 x = p - s + (s.x + s.y + s.z) * G3;
        vec3 e = step(vec3(0.0), x - x.yzx);
        vec3 i1 = e * (1.0 - e.zxy);
        vec3 i2 = 1.0 - e.zxy * (1.0 - e);
        vec3 x1 = x - i1 + G3;
        vec3 x2 = x - i2 + 2.0 * G3;
        vec3 x3 = x - 0.5;
        vec4 w = max(0.6 - vec4(dot(x,x), dot(x1,x1), dot(x2,x2), dot(x3,x3)), 0.0);
        w = w * w * w * w;
        vec4 d = vec4(dot(x, haloHash33(s)), dot(x1, haloHash33(s + i1)),
                      dot(x2, haloHash33(s + i2)), dot(x3, haloHash33(s + 1.0)));
        return dot(vec4(31.316), d * w);
      }

      float ditherTri(vec2 p) {
        vec3 p3 = fract(vec3(p.xyx) * 0.1031);
        p3 += dot(p3, p3.yzx + 33.33);
        return fract((p3.x + p3.y) * p3.z) - 0.5;
      }

      vec3 srgbToOklab(vec3 c) {
        vec3 lin = pow(max(c, vec3(0.0)), vec3(2.2));
        float l = 0.4122214708 * lin.r + 0.5363325363 * lin.g + 0.0514459929 * lin.b;
        float m = 0.2119034982 * lin.r + 0.6806995451 * lin.g + 0.1073969566 * lin.b;
        float s = 0.0883024619 * lin.r + 0.2817188376 * lin.g + 0.6299787005 * lin.b;
        float l_ = pow(l, 1.0 / 3.0), m_ = pow(m, 1.0 / 3.0), s_ = pow(s, 1.0 / 3.0);
        return vec3(
          0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_,
          1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_,
          0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
        );
      }

      vec3 oklabToSrgb(vec3 lab) {
        float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
        float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
        float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
        float l = l_ * l_ * l_, m = m_ * m_ * m_, s = s_ * s_ * s_;
        vec3 lin = vec3(
           4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
          -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
          -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
        );
        return pow(clamp(lin, 0.0, 1.0), vec3(1.0 / 2.2));
      }

      vec3 sampleDiaSpectrum(float t) {
        vec3 cols[6] = vec3[6](
          vec3(0.012, 0.345, 0.969),
          vec3(0.314, 0.573, 0.780),
          vec3(0.780, 0.740, 0.996),
          vec3(1.000, 0.780, 0.220),
          vec3(0.980, 0.239, 0.114),
          vec3(0.992, 0.080, 0.880)
        );
        float x = fract(t) * 6.0;
        int i0 = int(floor(x)) % 6;
        int i1 = (i0 + 1) % 6;
        float f = smoothstep(0.0, 1.0, fract(x));
        return oklabToSrgb(mix(srgbToOklab(cols[i0]), srgbToOklab(cols[i1]), f));
      }

      float sdRoundedRect(vec2 p, vec2 b, float r) {
        vec2 q = abs(p) - b + r;
        return length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - r;
      }

      void main() {
        vec2 pos = vec2(vUv.x, 1.0 - vUv.y) * uResolution;
        vec2 center = uResolution * 0.5;
        vec2 p = pos - center;
        float aspect = uResolution.x / max(uResolution.y, 1.0);
        vec2 np = (vUv - 0.5) * 2.0;
        np.x *= aspect;

        float bT = uBurstElapsed;
        float burst = (bT >= 0.0 && bT < 2.2) ? exp(-bT * 2.1) : 0.0;

        float introP = clamp(uIntroElapsed / 1.05, 0.0, 1.0);
        float introEase = 1.0 - pow(2.0, -9.0 * introP);

        float tFlow = uTime * mix(0.22, 0.09, uThinking);
        float nz = haloNoise(vec3(np * 0.82, tFlow)) * 0.5 + 0.5;
        float nz2 = haloNoise(vec3(np * 1.85 + 4.2, tFlow * 0.65)) * 0.5 + 0.5;

        float dist = abs(sdRoundedRect(p, center, uCornerRadius));

        float ang = atan(p.y / max(center.y, 1.0), p.x / max(center.x, 1.0));
        if (ang < 0.0) ang += TWO_PI;
        float perim = ang / TWO_PI;
        float sweepPos = fract(uTime * mix(0.085, 0.035, uThinking) + burst * 0.22);
        float dArc1 = abs(fract(perim - sweepPos + 0.5) - 0.5);
        float dArc2 = abs(fract(perim - sweepPos) - 0.5);
        float arc = smoothstep(0.28, 0.0, min(dArc1, dArc2));

        float glowW = uGlowSize * mix(0.76, 1.50, nz) * mix(1.0, 0.72, uThinking) * (1.0 + 0.30 * burst);
        float rimLine = smoothstep(3.0, 0.75, dist) * (0.66 + 0.38 * arc) * mix(1.0, 0.82, uThinking);
        float softPenumbra = pow(smoothstep(glowW * 1.32, 0.0, dist), 2.15) * (0.38 + 0.36 * arc + 0.22 * nz2);

        float powerWash = 0.0;
        if (uIntroElapsed >= 0.0 && uIntroElapsed < 1.6) {
          float pw = uIntroElapsed / 1.6;
          float head = 1.0 - pow(1.0 - pw, 3.0);
          float along = 1.0 - vUv.y;
          float bend = (1.0 - pow(abs(vUv.x - 0.5) + 0.5, 4.0)) * 0.08;
          float edgeMask = smoothstep(head + 0.14, head - 0.18, along + bend);
          powerWash = edgeMask * (1.0 - pw) * 0.22 * (0.7 + 0.3 * nz);
        }

        float specCoord = (vUv.x * 0.6 + vUv.y * 0.4) + uTime * mix(0.036, 0.015, uThinking) + (nz - 0.5) * 0.28;
        vec3 col = sampleDiaSpectrum(specCoord);
        col = mix(col, vec3(0.98, 0.64, 0.12) * (0.86 + 0.28 * nz), uStale);
        col = mix(col, min(col + 0.34, vec3(1.0)), rimLine * arc * 0.62);
        col = clamp(col + ditherTri(pos + uTime * 30.0) * 0.012, 0.0, 1.0);

        float intensity = clamp(rimLine + softPenumbra + powerWash, 0.0, 1.0);
        float alpha = intensity * introEase * mix(0.90, 0.96, uIsDark);
        outColor = vec4(col * alpha, alpha);
      }\`;

      function buildHollowBorderGeometry(pixelW, pixelH, bandPx) {
        const tx = Math.min(bandPx / Math.max(pixelW, 1), 0.5);
        const ty = Math.min(bandPx / Math.max(pixelH, 1), 0.5);
        const verts = [];
        const pushQuad = (u0, v0, u1, v1) => {
          const x0 = u0 * 2 - 1, y0 = v0 * 2 - 1, x1 = u1 * 2 - 1, y1 = v1 * 2 - 1;
          verts.push(
            x0, y0, u0, v0,  x1, y0, u1, v0,  x0, y1, u0, v1,
            x0, y1, u0, v1,  x1, y0, u1, v0,  x1, y1, u1, v1
          );
        };
        if (tx >= 0.48 || ty >= 0.48) {
          pushQuad(0, 0, 1, 1);
        } else {
          pushQuad(0, 0, 1, ty);
          pushQuad(0, 1 - ty, 1, 1);
          pushQuad(0, ty, tx, 1 - ty);
          pushQuad(1 - tx, ty, 1, 1 - ty);
        }
        return new Float32Array(verts);
      }

      const gl = canvas ? canvas.getContext('webgl2', { alpha: true, antialias: false, premultipliedAlpha: true }) : null;
      let rendererKind = 'css';
      let prog = null;
      let fullVao = null;
      let hollowVao = null;
      let hollowBuf = null;
      let hollowVertCount = 6;
      const uniforms = {};

      if (gl) {
        try {
          const compile = (type, src) => {
            const sh = gl.createShader(type);
            gl.shaderSource(sh, src);
            gl.compileShader(sh);
            if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) || 'shader');
            return sh;
          };
          prog = gl.createProgram();
          gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
          gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
          gl.linkProgram(prog);
          if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) || 'link');
          gl.useProgram(prog);
          const aPos = gl.getAttribLocation(prog, 'aPos');
          const aUv = gl.getAttribLocation(prog, 'aUv');

          const bindAttribs = (vao, buf, data, usage) => {
            gl.bindVertexArray(vao);
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, data, usage);
            gl.enableVertexAttribArray(aPos);
            gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 16, 0);
            gl.enableVertexAttribArray(aUv);
            gl.vertexAttribPointer(aUv, 2, gl.FLOAT, false, 16, 8);
          };

          fullVao = gl.createVertexArray();
          const fullBuf = gl.createBuffer();
          bindAttribs(
            fullVao,
            fullBuf,
            new Float32Array([-1, -1, 0, 0, 1, -1, 1, 0, -1, 1, 0, 1, -1, 1, 0, 1, 1, -1, 1, 0, 1, 1, 1, 1]),
            gl.STATIC_DRAW
          );

          hollowVao = gl.createVertexArray();
          hollowBuf = gl.createBuffer();
          const initHollow = buildHollowBorderGeometry(800, 600, 120);
          hollowVertCount = initHollow.length / 4;
          bindAttribs(hollowVao, hollowBuf, initHollow, gl.DYNAMIC_DRAW);

          gl.enable(gl.BLEND);
          gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

          const uNames = [
            'uResolution', 'uTime', 'uCornerRadius', 'uGlowSize',
            'uBurstElapsed', 'uIntroElapsed', 'uIsDark', 'uThinking', 'uStale'
          ];
          for (const n of uNames) uniforms[n] = gl.getUniformLocation(prog, n);
          rendererKind = 'webgl2';
        } catch (err) {
          console.warn('[input-shield] WebGL2 init failed, falling back to CSS:', err && err.message ? err.message : String(err));
          rendererKind = 'css';
        }
      }
      document.body.dataset.renderer = rendererKind;

      let rafId = 0;
      let lastTickAt = 0;
      let lastDrawAt = 0;
      let shaderTime = 0;
      let introElapsed = 0;
      let burstElapsed = -1;
      let thinkingBlend = 0;
      let staleBlend = 0;

      const syncCanvasSize = () => {
        if (rendererKind !== 'webgl2' || !gl) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const w = Math.max(1, Math.round(window.innerWidth * dpr));
        const h = Math.max(1, Math.round(window.innerHeight * dpr));
        if (canvas.width === w && canvas.height === h) return;
        canvas.width = w;
        canvas.height = h;
        const hollow = buildHollowBorderGeometry(w, h, Math.ceil(118 * dpr));
        hollowVertCount = hollow.length / 4;
        gl.bindBuffer(gl.ARRAY_BUFFER, hollowBuf);
        gl.bufferData(gl.ARRAY_BUFFER, hollow, gl.DYNAMIC_DRAW);
      };

      const renderGlFrame = (dt) => {
        if (rendererKind !== 'webgl2' || !gl || !prog) return;
        syncCanvasSize();
        const w = canvas.width;
        const h = canvas.height;
        if (w < 4 || h < 4) return;
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const wantThinking = state.phase === 'thinking' ? 1 : 0;
        const wantStale = isStale() ? 1 : 0;
        shaderTime += dt;
        introElapsed += dt;
        if (burstElapsed >= 0) burstElapsed += dt;
        thinkingBlend += (wantThinking - thinkingBlend) * Math.min(1, dt * 3.8 + (dt === 0 ? 1 : 0));
        staleBlend += (wantStale - staleBlend) * Math.min(1, dt * 3.8 + (dt === 0 ? 1 : 0));

        gl.viewport(0, 0, w, h);
        gl.clearColor(0, 0, 0, 0);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.useProgram(prog);
        gl.uniform2f(uniforms.uResolution, w, h);
        gl.uniform1f(uniforms.uTime, shaderTime);
        gl.uniform1f(uniforms.uCornerRadius, 10.0 * dpr);
        gl.uniform1f(uniforms.uGlowSize, 42.0 * dpr);
        gl.uniform1f(uniforms.uBurstElapsed, burstElapsed);
        gl.uniform1f(uniforms.uIntroElapsed, introElapsed);
        gl.uniform1f(uniforms.uIsDark, state.theme === 'dark' ? 1.0 : 0.0);
        gl.uniform1f(uniforms.uThinking, thinkingBlend);
        gl.uniform1f(uniforms.uStale, staleBlend);

        if (introElapsed < INTRO_FULLSCREEN_SEC) {
          gl.bindVertexArray(fullVao);
          gl.drawArrays(gl.TRIANGLES, 0, 6);
        } else {
          gl.bindVertexArray(hollowVao);
          gl.drawArrays(gl.TRIANGLES, 0, hollowVertCount);
        }
      };

      const stopLoop = () => {
        if (rafId) {
          cancelAnimationFrame(rafId);
          rafId = 0;
        }
      };

      const loop = (now) => {
        rafId = 0;
        if (document.body.dataset.animate !== 'true') return;
        const minInterval = state.phase === 'thinking' && burstElapsed < 0 ? 40 : 22;
        if (now - lastDrawAt >= minInterval) {
          const dt = Math.min(0.06, lastTickAt > 0 ? (now - lastTickAt) / 1000 : 0.016);
          lastTickAt = now;
          lastDrawAt = now;
          renderGlFrame(dt);
        }
        rafId = requestAnimationFrame(loop);
      };

      const formatElapsed = (ms) => {
        const total = Math.max(0, Math.floor(ms / 1000));
        const m = String(Math.floor(total / 60)).padStart(2, '0');
        const s = String(total % 60).padStart(2, '0');
        return m + ':' + s;
      };

      const formatStepTime = (at) => {
        if (!Number.isFinite(at) || at <= 0) return '';
        const diffSec = Math.max(0, Math.floor((Date.now() - at) / 1000));
        if (diffSec < 60) return diffSec <= 1 ? '刚刚' : diffSec + 's 前';
        const d = new Date(at);
        return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
      };

      const isStale = () =>
        state.mode === 'agent' &&
        state.lastActivityAt > 0 &&
        Date.now() - state.lastActivityAt >= STALE_MS;

      const setExpanded = (next) => {
        const anchor = state.dockAnchor === 'top-right-compact' ? 'top-right-compact' : 'bottom-center';
        expanded = Boolean(next) && anchor === 'bottom-center';
        islandWrap.dataset.expanded = expanded ? 'true' : 'false';
        islandDrawer.classList.toggle('open', expanded);
        chipToggle.setAttribute('aria-expanded', expanded ? 'true' : 'false');
        if (expanded) islandWrap.classList.remove('dodge-top');
      };

      const renderSteps = () => {
        while (drawerSteps.firstChild) drawerSteps.removeChild(drawerSteps.firstChild);
        const list = Array.isArray(state.recentSteps) ? state.recentSteps.slice(-MAX_STEPS) : [];
        if (list.length === 0) {
          const empty = document.createElement('div');
          empty.className = 'drawer-empty';
          const fallbackAction = sanitizeText(state.lastAction, 56);
          empty.textContent = fallbackAction ? '当前活动：' + fallbackAction : '等待 Agent 下一步操作';
          drawerSteps.appendChild(empty);
          return;
        }
        for (const item of list.slice().reverse()) {
          const row = document.createElement('div');
          row.className = 'step-row';

          const dot = document.createElement('span');
          dot.className = 'step-dot';
          if (item && (item.tone === 'success' || item.tone === 'warning' || item.tone === 'danger')) {
            dot.dataset.tone = item.tone;
          } else {
            dot.dataset.tone = 'info';
          }
          row.appendChild(dot);

          const body = document.createElement('div');
          body.className = 'step-body';

          const labelEl = document.createElement('div');
          labelEl.className = 'step-label';
          labelEl.textContent = sanitizeText(item && item.label, 56) || '操作步骤';
          body.appendChild(labelEl);

          const safeDetail = sanitizeText(item && item.detail, 80);
          if (safeDetail) {
            const detailEl = document.createElement('div');
            detailEl.className = 'step-detail';
            detailEl.textContent = safeDetail;
            body.appendChild(detailEl);
          }
          row.appendChild(body);

          const timeEl = document.createElement('span');
          timeEl.className = 'step-time';
          timeEl.textContent = formatStepTime(item && Number(item.at));
          row.appendChild(timeEl);

          drawerSteps.appendChild(row);
        }
      };

      const syncAnimate = () => {
        const reduced = Boolean(motionQuery && motionQuery.matches);
        const active = Boolean(state.attached && state.visible && state.mode === 'agent' && !document.hidden);
        const animate = active && !reduced;
        document.body.dataset.animate = animate ? 'true' : 'false';
        if (animate && rendererKind === 'webgl2') {
          if (!rafId) {
            lastTickAt = performance.now();
            lastDrawAt = 0;
            rafId = requestAnimationFrame(loop);
          }
        } else {
          stopLoop();
          if (active && reduced && rendererKind === 'webgl2') {
            introElapsed = 2.0;
            renderGlFrame(0);
          } else if (!active && rendererKind === 'webgl2' && gl) {
            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
          }
        }
      };

      const syncChip = () => {
        const active = state.attached && state.visible && state.mode === 'agent';
        const show = active && state.showControlPill;
        const anchor = state.dockAnchor === 'top-right-compact' ? 'top-right-compact' : 'bottom-center';
        document.body.dataset.anchor = anchor;
        if (!show || anchor === 'top-right-compact') setExpanded(false);
        if (anchor === 'top-right-compact') islandWrap.classList.remove('dodge-top');

        islandWrap.classList.toggle('hidden', !show);
        const stale = isStale();
        document.body.dataset.stale = stale ? 'true' : 'false';
        document.body.dataset.phase = state.phase || 'acting';

        const callerText = sanitizeText(state.caller, 24) || 'Agent';
        const elapsedText = state.startedAt > 0 ? formatElapsed(Date.now() - state.startedAt) : '00:00';
        const stepCount = Number.isFinite(state.actionCount) && state.actionCount > 0 ? Math.floor(state.actionCount) : 0;
        const metaText = stepCount > 0 ? stepCount + '步 · ' + elapsedText : elapsedText;
        const summaryText = stale
          ? '暂无响应，点此结束'
          : sanitizeText(tempActionText, 40) ||
            sanitizeText(state.lastAction, 40) ||
            (state.phase === 'thinking' ? '思考中' : '执行中');

        statusCaller.textContent = callerText;
        statusLabel.textContent = summaryText;
        statusMeta.textContent = metaText;
        chipToggle.title =
          anchor === 'top-right-compact'
            ? '底部检查器已展开 · 点击「接管」暂停 AI'
            : expanded
              ? '收起步骤流面板'
              : '展开查看最近步骤与完整轨迹';

        drawerCaller.textContent = callerText;
        drawerPhase.textContent = stale ? '暂无响应' : state.phase === 'thinking' ? '思考中' : '执行中';
        drawerMeta.textContent = metaText;
        renderSteps();
      };

      const syncTicker = () => {
        const shouldTick = state.attached && state.visible && state.mode === 'agent';
        if (shouldTick && !tickTimer) {
          tickTimer = setInterval(syncChip, 1000);
        } else if (!shouldTick && tickTimer) {
          clearInterval(tickTimer);
          tickTimer = 0;
        }
      };

      const hideTraces = () => {
        clearTimeout(cursorTimer);
        clearTimeout(boxTimer);
        cursor.style.opacity = '0';
        targetBox.style.opacity = '0';
        targetTag.style.opacity = '0';
        ripple.classList.remove('pop');
        nudge.classList.remove('show');
        tempActionText = '';
        setExpanded(false);
      };

      const computeTagPosition = (rx, ry, rw, rh, tagW, tagH) => {
        const vw = Math.max(120, window.innerWidth);
        const vh = Math.max(120, window.innerHeight);
        const pad = 8;
        const gap = 6;
        const bottomSafe = state.showControlPill && state.dockAnchor === 'bottom-center' ? 56 : pad;
        const alignHoriz = () => {
          if (rx + tagW <= vw - pad) return Math.max(pad, rx);
          return Math.max(pad, Math.min(vw - tagW - pad, rx + rw - tagW));
        };
        if (ry - gap - tagH >= pad) {
          return { left: alignHoriz(), top: ry - gap - tagH };
        }
        if (ry + rh + gap + tagH <= vh - bottomSafe) {
          return { left: alignHoriz(), top: ry + rh + gap };
        }
        if (rx - gap - tagW >= pad) {
          return { left: rx - gap - tagW, top: Math.max(pad, Math.min(vh - tagH - bottomSafe, ry)) };
        }
        if (rx + rw + gap + tagW <= vw - pad) {
          return { left: rx + rw + gap, top: Math.max(pad, Math.min(vh - tagH - bottomSafe, ry)) };
        }
        return { left: Math.max(pad, Math.min(vw - tagW - pad, rx + 4)), top: Math.max(pad, ry + 4) };
      };

      chipToggle.addEventListener('click', () => {
        if (state.dockAnchor === 'top-right-compact') return;
        setExpanded(!expanded);
        syncChip();
      });

      drawerCollapseBtn.addEventListener('click', () => {
        setExpanded(false);
      });

      window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' && expanded) {
          setExpanded(false);
        }
      });

      window.__warrenShieldState = (next) => {
        Object.assign(state, next || {});
        if (state.dockAnchor !== 'top-right-compact') state.dockAnchor = 'bottom-center';
        if (!Array.isArray(state.recentSteps)) state.recentSteps = [];
        document.body.dataset.mode = state.mode;
        document.body.dataset.theme = state.theme;
        document.body.dataset.phase = state.phase || 'acting';
        document.body.dataset.anchor = state.dockAnchor;
        const nowActive = Boolean(state.attached && state.visible && state.mode === 'agent');
        const newSession = state.startedAt > 0 && state.startedAt !== lastSessionStartedAt;
        if (nowActive && (!wasActive || newSession)) {
          introElapsed = 0;
          lastSessionStartedAt = state.startedAt;
        }
        wasActive = nowActive;
        syncChip();
        syncAnimate();
        syncTicker();
        if (!nowActive) hideTraces();
      };

      window.__warrenShieldAction = (act) => {
        if (!act || state.mode !== 'agent') return;
        const x = Number(act.x);
        const y = Number(act.y);
        if (!Number.isFinite(x) || !Number.isFinite(y)) return;
        state.lastActivityAt = Date.now();
        state.phase = 'acting';
        burstElapsed = 0;
        if (state.dockAnchor === 'bottom-center' && !expanded) {
          const nearBottomCenter =
            y > Math.max(120, window.innerHeight - 104) &&
            Math.abs(x - window.innerWidth / 2) < 230;
          islandWrap.classList.toggle('dodge-top', nearBottomCenter);
        }
        const safeLabel = sanitizeText(act.label || act.kind, 48);
        tempActionText = safeLabel || String(act.kind || 'action');
        syncChip();
        clearTimeout(chipTimer);
        chipTimer = setTimeout(() => {
          tempActionText = '';
          if (state.mode === 'agent') syncChip();
        }, 2600);

        const hasRect = act.rect && act.rect.width > 0 && act.rect.height > 0;
        const isPressKind = act.kind === 'click' || act.kind === 'dblclick' || act.kind === 'check';
        const isCornerKind = act.kind === 'fill' || act.kind === 'select' || act.kind === 'focus';
        let rx = 0;
        let ry = 0;
        let rw = 0;
        let rh = 0;
        if (hasRect) {
          const vw = Math.max(20, window.innerWidth);
          const vh = Math.max(20, window.innerHeight);
          rx = Math.max(1, Math.min(vw - 9, Math.round(act.rect.x) - 1));
          ry = Math.max(1, Math.min(vh - 9, Math.round(act.rect.y) - 1));
          rw = Math.max(8, Math.min(vw - rx - 1, Math.round(act.rect.width) + 2));
          rh = Math.max(8, Math.min(vh - ry - 1, Math.round(act.rect.height) + 2));
          const br = Math.min(8, Math.max(4, Math.round(Math.min(rw, rh) * 0.22)));
          targetBox.style.left = rx + 'px';
          targetBox.style.top = ry + 'px';
          targetBox.style.width = rw + 'px';
          targetBox.style.height = rh + 'px';
          targetBox.style.borderRadius = br + 'px';
          targetBox.style.opacity = '1';

          targetTag.textContent = safeLabel || String(act.kind || '');
          const tagW = Math.ceil(targetTag.offsetWidth || 120);
          const tagH = Math.ceil(targetTag.offsetHeight || 22);
          const tagPos = computeTagPosition(rx, ry, rw, rh, tagW, tagH);
          targetTag.style.left = tagPos.left + 'px';
          targetTag.style.top = tagPos.top + 'px';
          targetTag.style.opacity = '1';
          clearTimeout(boxTimer);
          boxTimer = setTimeout(() => {
            targetBox.style.opacity = '0';
            targetTag.style.opacity = '0';
          }, 1200);
        }

        const cx = hasRect
          ? isCornerKind
            ? Math.min(rx + rw - 4, rx + rw)
            : isPressKind
              ? Math.min(rx + rw - 6, Math.max(rx + 6, x + Math.min(18, Math.round(rw * 0.22))))
              : x
          : x;
        const cy = hasRect
          ? isCornerKind
            ? Math.min(ry + rh - 2, ry + rh)
            : isPressKind
              ? Math.min(ry + rh - 4, Math.max(ry + 6, y + Math.min(8, Math.round(rh * 0.18))))
              : y
          : y;
        cursor.style.left = cx + 'px';
        cursor.style.top = cy + 'px';
        cursor.style.opacity = '1';
        if (isPressKind) {
          cursor.classList.remove('clicking');
          void cursor.offsetWidth;
          cursor.classList.add('clicking');
        }
        clearTimeout(cursorTimer);
        cursorTimer = setTimeout(() => { cursor.style.opacity = '0'; }, 1500);

        if (isPressKind) {
          ripple.style.left = cx + 'px';
          ripple.style.top = cy + 'px';
          ripple.classList.remove('pop');
          void ripple.offsetWidth;
          ripple.classList.add('pop');
        }
      };

      window.__warrenShieldClearTraces = () => {
        clearTimeout(cursorTimer);
        clearTimeout(boxTimer);
        cursor.style.opacity = '0';
        targetBox.style.opacity = '0';
        targetTag.style.opacity = '0';
        ripple.classList.remove('pop');
      };

      window.__warrenShieldStats = () => ({
        renderer: rendererKind,
        mode: state.mode,
        theme: state.theme,
        phase: state.phase,
        dockAnchor: state.dockAnchor,
        expanded,
        stepCount: Array.isArray(state.recentSteps) ? state.recentSteps.length : 0,
        stale: document.body.dataset.stale === 'true',
        attached: state.attached,
        visible: state.visible,
        animate: document.body.dataset.animate === 'true',
      });

      window.addEventListener('resize', () => {
        syncCanvasSize();
        if (rendererKind === 'webgl2' && state.attached && state.visible && state.mode === 'agent') {
          renderGlFrame(0);
        }
      });
      if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => {
          syncCanvasSize();
        }).observe(document.documentElement);
      }
      document.addEventListener('visibilitychange', syncAnimate);
      if (motionQuery && typeof motionQuery.addEventListener === 'function') {
        motionQuery.addEventListener('change', syncAnimate);
      }

      // 即使关闭底部灵动岛胶囊，误点遮罩仍给出明确的非阻塞提示与接管/结束入口，杜绝「静默吞点击」黑洞
      catchEl.addEventListener('pointerdown', (event) => {
        if (expanded) setExpanded(false);
        const phaseLabel = state.phase === 'thinking' ? '思考中' : '执行中';
        const callerText = sanitizeText(state.caller, 24) || 'Agent';
        if (state.showControlPill) {
          nudgeText.textContent = callerText + ' 托管' + phaseLabel;
        } else {
          nudgeText.textContent = callerText + ' 正在操作 · 点击「接管」可暂停';
        }
        nudgeTakeover.classList.remove('hidden');
        nudgeFinish.classList.remove('hidden');
        const left = Math.min(Math.max(event.clientX, 160), Math.max(160, window.innerWidth - 160));
        const top = Math.max(event.clientY, 48);
        nudge.style.left = left + 'px';
        nudge.style.top = top + 'px';
        nudge.classList.add('show');
        clearTimeout(nudgeTimer);
        nudgeTimer = setTimeout(() => { nudge.classList.remove('show'); }, 2200);
      });
    })();
  `;
}
