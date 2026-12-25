import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildLoginFieldScanScript,
  classifyLoginStep,
  detectCaptchaFromChildUrls,
  detectLoginFields,
  selectLoginFields,
  type RawScannedControl,
} from '../src/main/browser/login-fields.ts';

function control(overrides: Partial<RawScannedControl>): RawScannedControl {
  return {
    tag: 'input',
    type: 'text',
    role: '',
    autocomplete: '',
    name: '',
    id: '',
    placeholder: '',
    ariaLabel: '',
    labelText: '',
    text: '',
    inputMode: '',
    maxLength: 0,
    formKey: 'f1',
    selector: 'input',
    inShadow: false,
    inSameOriginFrame: false,
    rect: { x: 100, y: 100, width: 240, height: 36 },
    order: 0,
    ...overrides,
  };
}

test('selectLoginFields：正确识别单步登录框并排除页面顶部搜索框', () => {
  const result = selectLoginFields('https://admin.example.test/login', [
    control({
      id: 'global-search',
      name: 'search',
      placeholder: '搜索文档',
      selector: '#global-search',
      formKey: 'f0',
      order: 0,
      rect: { x: 20, y: 12, width: 200, height: 30 },
    }),
    control({
      id: 'account',
      name: 'username',
      autocomplete: 'username',
      labelText: '账号',
      selector: '#account',
      formKey: 'f1',
      order: 1,
      rect: { x: 100, y: 140, width: 240, height: 36 },
    }),
    control({
      id: 'pwd',
      type: 'password',
      autocomplete: 'current-password',
      labelText: '密码',
      selector: '#pwd',
      formKey: 'f1',
      order: 2,
      rect: { x: 100, y: 190, width: 240, height: 36 },
    }),
    control({
      tag: 'button',
      type: 'button',
      text: '忘记密码',
      selector: 'button.forgot',
      formKey: 'f1',
      order: 3,
      rect: { x: 100, y: 240, width: 80, height: 30 },
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: '登录',
      selector: 'button[type="submit"]',
      formKey: 'f1',
      order: 4,
      rect: { x: 100, y: 260, width: 240, height: 40 },
    }),
  ]);

  assert.equal(result.host, 'admin.example.test');
  assert.equal(result.step, 'single');
  assert.equal(result.fields.username?.selector, '#account');
  assert.equal(result.fields.password?.selector, '#pwd');
  assert.equal(result.fields.submit?.selector, 'button[type="submit"]');
  assert.equal(result.fields.totp, undefined);
});

test('selectLoginFields：识别两步登录（username-only）与 MFA（totp-only）场景', () => {
  const step1 = selectLoginFields('https://sso.example.test/step1', [
    control({
      type: 'email',
      autocomplete: 'email',
      placeholder: '输入工作邮箱',
      selector: 'input[type="email"]',
      order: 0,
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: '下一步',
      selector: 'button.next',
      order: 1,
      rect: { x: 100, y: 180, width: 120, height: 36 },
    }),
  ]);
  assert.equal(step1.step, 'username-only');
  assert.equal(step1.fields.username?.selector, 'input[type="email"]');
  assert.equal(step1.fields.submit?.selector, 'button.next');

  const mfa = selectLoginFields('https://sso.example.test/mfa', [
    control({
      name: 'otp',
      autocomplete: 'one-time-code',
      inputMode: 'numeric',
      maxLength: 6,
      placeholder: '6 位动态验证码',
      selector: 'input[name="otp"]',
      order: 0,
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: '验证',
      selector: 'button.verify',
      order: 1,
      rect: { x: 100, y: 180, width: 120, height: 36 },
    }),
  ]);
  assert.equal(mfa.step, 'totp-only');
  assert.equal(mfa.fields.totp?.selector, 'input[name="otp"]');
  assert.equal(mfa.fields.username, undefined);
});

test('selectLoginFields：跨源 OOPIF 候选自动退化为可跨会话定位的 label / role target', () => {
  const result = selectLoginFields('https://portal.example.test/', [
    control({
      type: 'password',
      id: 'inner-pwd',
      labelText: '登录密码',
      selector: '#inner-pwd',
      frameId: 'frame-oopif',
      inCrossOriginFrame: true,
      order: 0,
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: 'Sign in',
      selector: 'button.signin',
      frameId: 'frame-oopif',
      inCrossOriginFrame: true,
      order: 1,
      rect: { x: 100, y: 180, width: 120, height: 36 },
    }),
  ]);

  assert.equal(result.step, 'password-only');
  assert.equal(result.fields.password?.inCrossOriginFrame, true);
  assert.deepEqual(result.fields.password?.target, { kind: 'label', text: '登录密码', frameId: 'frame-oopif' });
  assert.deepEqual(result.fields.submit?.target, {
    kind: 'role',
    role: 'button',
    name: 'Sign in',
    frameId: 'frame-oopif',
  });
  assert.equal(result.hasCaptcha, false);
  assert.equal(classifyLoginStep({}), 'none');
});

test('detectLoginFields：在隔离世界中同时聚合主会话与跨源子会话', async () => {
  const seenSessions: Array<string | undefined> = [];
  const fakeCtx = {
    wc: { getURL: () => 'https://app.example.test/login' },
    childSessions: () => [{ sessionId: 'child-1', frameId: 'frame-child', url: 'https://auth.example.test/embed' }],
    sendOn: async (sessionId: string | undefined, method: string) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main' } } };
      if (method === 'Page.createIsolatedWorld') {
        seenSessions.push(sessionId);
        return { executionContextId: sessionId ? 202 : 101 };
      }
      if (method === 'Runtime.evaluate') {
        if (!sessionId) return { result: { value: [] } };
        return {
          result: {
            value: [
              control({
                id: 'u',
                autocomplete: 'username',
                labelText: '邮箱',
                selector: '#u',
                order: 0,
              }),
              control({
                id: 'p',
                type: 'password',
                autocomplete: 'current-password',
                labelText: '密码',
                selector: '#p',
                order: 1,
                rect: { x: 100, y: 150, width: 240, height: 36 },
              }),
            ],
          },
        };
      }
      return {};
    },
  } as never;

  const detected = await detectLoginFields(fakeCtx);
  assert.deepEqual(seenSessions, [undefined, 'child-1']);
  assert.equal(detected.step, 'single');
  assert.equal(detected.hasCaptcha, false);
  assert.equal(detected.fields.username?.inCrossOriginFrame, true);
  assert.equal(detected.fields.password?.inCrossOriginFrame, true);
  assert.ok(buildLoginFieldScanScript().includes('shadowRoot'));
});

void test('detectCaptchaFromChildUrls 与 scan script：覆盖 6 类 Captcha 与分级蜜罐/readOnlyAntiAutofill', () => {
  assert.deepEqual(detectCaptchaFromChildUrls(['https://www.google.com/recaptcha/api2/anchor']), {
    hasCaptcha: true,
    captchaKind: 'recaptcha',
  });
  assert.deepEqual(detectCaptchaFromChildUrls(['https://newassets.hcaptcha.com/captcha/v1/']), {
    hasCaptcha: true,
    captchaKind: 'hcaptcha',
  });
  assert.deepEqual(detectCaptchaFromChildUrls(['https://challenges.cloudflare.com/turnstile/v0']), {
    hasCaptcha: true,
    captchaKind: 'turnstile',
  });
  assert.deepEqual(detectCaptchaFromChildUrls(['https://static.geetest.com/v4/']), {
    hasCaptcha: true,
    captchaKind: 'geetest',
  });
  assert.deepEqual(detectCaptchaFromChildUrls(['https://t.captcha.qq.com/tcaptcha-frame']), {
    hasCaptcha: true,
    captchaKind: 'slider',
  });
  assert.equal(detectCaptchaFromChildUrls(['https://cdn.example.test/widget']), null);

  const script = buildLoginFieldScanScript();
  assert.ok(script.includes('data-bwignore'));
  assert.ok(script.includes('clip-path') || script.includes('clipPath'));
  assert.ok(script.includes('readOnlyAntiAutofill'));
  assert.ok(script.includes('isFrameChainSandboxed'));
  assert.ok(script.includes("captchaKind: 'image'"));

  const withCaptcha = selectLoginFields(
    'https://login.example.test/',
    [control({ type: 'password', autocomplete: 'current-password', selector: '#p' })],
    { hasCaptcha: true, captchaKind: 'turnstile' },
  );
  assert.equal(withCaptcha.hasCaptcha, true);
  assert.equal(withCaptcha.captchaKind, 'turnstile');
});

void test('selectLoginFields：SPA formKind 区分注册/改密/登录与二合一主按钮降权不误杀', () => {
  const signup = selectLoginFields('https://spa.example.test/join', [
    control({
      type: 'email',
      autocomplete: 'email',
      selector: '#email',
      formKey: 'dialog-1',
      formContextText: '创建新账号',
      order: 0,
    }),
    control({
      type: 'password',
      autocomplete: 'new-password',
      selector: '#p1',
      formKey: 'dialog-1',
      formContextText: '创建新账号',
      order: 1,
      rect: { x: 100, y: 150, width: 240, height: 36 },
    }),
    control({
      type: 'password',
      autocomplete: 'new-password',
      selector: '#p2',
      formKey: 'dialog-1',
      formContextText: '创建新账号',
      order: 2,
      rect: { x: 100, y: 200, width: 240, height: 36 },
    }),
  ]);
  assert.equal(signup.formKind, 'signup');

  const changePwd = selectLoginFields('https://spa.example.test/settings', [
    control({
      type: 'password',
      autocomplete: 'new-password',
      labelText: '新密码',
      selector: '#new-pwd',
      formKey: 'f-chg',
      formContextText: '修改密码',
      order: 0,
    }),
  ]);
  assert.equal(changePwd.formKind, 'change-password');

  const dualBtn = selectLoginFields('https://dual.example.test/auth', [
    control({
      type: 'text',
      autocomplete: 'username',
      labelText: '手机号',
      selector: '#phone',
      formKey: 'f-dual',
      order: 0,
    }),
    control({
      type: 'password',
      autocomplete: 'current-password',
      labelText: '密码',
      selector: '#pwd',
      formKey: 'f-dual',
      order: 1,
      rect: { x: 100, y: 150, width: 240, height: 36 },
    }),
    control({
      tag: 'button',
      type: 'button',
      text: '重新发送验证码',
      selector: '#resend',
      formKey: 'f-dual',
      order: 2,
      rect: { x: 100, y: 200, width: 120, height: 32 },
    }),
    control({
      tag: 'button',
      type: 'button',
      text: '微信扫码登录',
      selector: '#wechat',
      formKey: 'f-dual',
      order: 3,
      rect: { x: 100, y: 240, width: 120, height: 32 },
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: '登录 / 注册',
      selector: '#dual-submit',
      formKey: 'f-dual',
      order: 4,
      rect: { x: 100, y: 280, width: 240, height: 40 },
    }),
  ]);
  assert.equal(dualBtn.formKind, 'login');
  assert.equal(dualBtn.fields.submit?.selector, '#dual-submit');
  assert.equal(dualBtn.fields.username?.selector, '#phone');

  const promoIgnored = selectLoginFields('https://shop.example.test/checkout', [
    control({
      type: 'text',
      name: 'coupon_code',
      placeholder: '优惠码',
      selector: '#coupon',
      order: 0,
    }),
    control({
      type: 'text',
      name: 'postal',
      placeholder: '邮编',
      selector: '#zip',
      order: 1,
    }),
  ]);
  assert.equal(promoIgnored.step, 'none');
});

void test('selectLoginFields 与 detectLoginFields：6 格分段 OTP 聚类与 Closed Shadow DOM 兜底', async () => {
  const otpCells = Array.from({ length: 6 }, (_, i) =>
    control({
      id: `otp-${i}`,
      type: 'tel',
      inputMode: 'numeric',
      maxLength: 1,
      selector: `#otp-${i}`,
      formKey: 'otp-form',
      formContextText: '请输入 6 位动态验证码',
      order: i,
      rect: { x: 100 + i * 44, y: 120, width: 36, height: 40 },
    }),
  );
  const otpResult = selectLoginFields('https://mfa.example.test/verify', otpCells);
  assert.equal(otpResult.step, 'totp-only');
  assert.equal(otpResult.formKind, 'mfa');
  assert.equal(otpResult.fields.totp?.segmentedTargets?.length, 6);
  assert.deepEqual(otpResult.fields.totp?.segmentedTargets, [
    '#otp-0',
    '#otp-1',
    '#otp-2',
    '#otp-3',
    '#otp-4',
    '#otp-5',
  ]);

  // Closed Shadow DOM 兜底：常规隔离世界返回空数组时触发 DOM.getDocument(pierce:true)
  const fakeClosedCtx = {
    wc: { getURL: () => 'https://closed.example.test/login' },
    childSessions: () => [],
    sendOn: async (_sid: string | undefined, method: string) => {
      if (method === 'Page.getFrameTree') {
        return {
          frameTree: {
            frame: {
              id: 'main',
              url: 'https://closed.example.test/login',
              securityOrigin: 'https://closed.example.test',
            },
          },
        };
      }
      if (method === 'Page.createIsolatedWorld') return { executionContextId: 1 };
      if (method === 'Runtime.evaluate') {
        return { result: { value: { controls: [], captcha: { hasCaptcha: false }, isSandboxed: false } } };
      }
      if (method === 'DOM.getDocument') {
        return {
          root: {
            nodeType: 9,
            children: [
              {
                nodeType: 1,
                nodeName: 'DIV',
                shadowRoots: [
                  {
                    nodeType: 11,
                    shadowRootType: 'closed',
                    children: [
                      {
                        nodeType: 1,
                        nodeName: 'INPUT',
                        backendNodeId: 777,
                        attributes: ['type', 'password', 'autocomplete', 'current-password', 'id', 'closed-pwd'],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        };
      }
      if (method === 'DOM.getBoxModel') {
        return { model: { content: [10, 10, 210, 10, 210, 46, 10, 46] } };
      }
      if (method === 'DOM.resolveNode') return { object: { objectId: 'obj-777' } };
      if (method === 'Runtime.callFunctionOn') {
        return {
          result: {
            value: {
              hidden: false,
              readOnly: false,
              text: '',
              type: 'password',
              autocomplete: 'current-password',
              name: 'password',
              id: 'closed-pwd',
              placeholder: '密码',
              ariaLabel: '密码',
              inputMode: '',
              maxLength: 0,
            },
          },
        };
      }
      return {};
    },
  } as never;

  const detected = await detectLoginFields(fakeClosedCtx);
  assert.equal(detected.step, 'password-only');
  assert.equal(detected.fields.password?.inShadow, true);
  assert.deepEqual(detected.fields.password?.target, {
    kind: 'backendNode',
    backendNodeId: 777,
    frameId: 'main',
    frameOrigin: 'https://closed.example.test',
  });
});

void test('R1 回归：单框 new-password+登录按钮判 login、ariaLabel 二合一、掩码 PIN 聚组与 Closed Shadow 继承 sandbox', async () => {
  const antiRememberLogin = selectLoginFields('https://spa.example.test/login', [
    control({
      type: 'text',
      autocomplete: 'username',
      labelText: '账号',
      selector: '#u',
      formKey: 'spa-f',
      order: 0,
    }),
    control({
      type: 'password',
      autocomplete: 'new-password',
      labelText: '密码',
      selector: '#p',
      formKey: 'spa-f',
      order: 1,
      rect: { x: 100, y: 150, width: 240, height: 36 },
    }),
    control({
      tag: 'button',
      type: 'submit',
      text: '登录',
      selector: '#btn',
      formKey: 'spa-f',
      order: 2,
      rect: { x: 100, y: 200, width: 240, height: 40 },
    }),
  ]);
  assert.equal(antiRememberLogin.formKind, 'login');

  const ariaDual = selectLoginFields('https://spa.example.test/dual', [
    control({
      type: 'text',
      autocomplete: 'username',
      selector: '#u',
      formKey: 'd-f',
      order: 0,
    }),
    control({
      type: 'password',
      autocomplete: 'new-password',
      selector: '#p',
      formKey: 'd-f',
      order: 1,
    }),
    control({
      tag: 'input',
      type: 'submit',
      text: '',
      ariaLabel: '登录 / 注册',
      selector: '#dual-aria',
      formKey: 'd-f',
      order: 2,
      rect: { x: 100, y: 200, width: 240, height: 40 },
    }),
  ]);
  assert.equal(ariaDual.formKind, 'login');
  assert.equal(ariaDual.fields.submit?.selector, '#dual-aria');

  const maskedPin = selectLoginFields(
    'https://pin.example.test/verify',
    Array.from({ length: 4 }, (_, i) =>
      control({
        id: `pin-${i}`,
        type: 'password',
        maxLength: 1,
        selector: `#pin-${i}`,
        formKey: 'pin-f',
        order: i,
        rect: { x: 100 + i * 44, y: 120, width: 36, height: 40 },
      }),
    ),
  );
  assert.equal(maskedPin.step, 'totp-only');
  assert.equal(maskedPin.fields.totp?.segmentedTargets?.length, 4);

  const script = buildLoginFieldScanScript();
  assert.ok(script.includes('isVisibleCaptchaEl'));
  assert.ok(script.includes('scrollY'));
});
