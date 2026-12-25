/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      comment: '禁止 src/bin/plugins 非测试代码出现运行期值循环依赖（纯 type-only 引用允许）。',
      from: {
        path: '^(src|bin|plugins)/',
        pathNot: ['\\.test\\.', '^src/renderer/components/ui-reference(/|$)'],
      },
      to: {
        circular: true,
        viaOnly: {
          dependencyTypesNot: ['type-only'],
        },
      },
    },
    {
      name: 'src-no-bin',
      severity: 'error',
      comment: '禁止 src/ 逆向引用独立分发 CLI（bin/）。',
      from: { path: '^src/' },
      to: { path: '^bin/' },
    },
    {
      name: 'shared-layer-purity',
      severity: 'error',
      comment: 'src/shared/ 为最底层共享纯模块，禁止依赖上层、外部目录、electron 或服务端重依赖。',
      from: { path: '^src/shared/' },
      to: {
        path: [
          '^src/(main|preload|renderer)/',
          '^(bin|plugins|scripts|tests)/',
          '^electron$',
          'node_modules/electron(/|$)',
          'node_modules/(ajv|undici|chokidar)(/|$)',
        ],
      },
    },
    {
      name: 'main-domain-purity',
      severity: 'error',
      comment: 'src/main/domain/ 为零 electron / 零 sqlite 纯领域层。',
      from: { path: '^src/main/domain/' },
      to: {
        path: [
          '^electron$',
          'node_modules/electron(/|$)',
          '^node:sqlite$',
          '^src/(renderer|preload)/',
          '^src/main/(?!domain/)',
        ],
      },
    },
    {
      name: 'main-no-renderer',
      severity: 'error',
      comment: '禁止主进程引用渲染层或 preload 层。',
      from: { path: '^src/main/' },
      to: { path: '^src/(renderer|preload)/' },
    },
    {
      name: 'preload-purity',
      severity: 'error',
      comment: '禁止 preload 引用 main、renderer、bin 或 plugins。',
      from: { path: '^src/preload/' },
      to: { path: ['^src/(main|renderer)/', '^(bin|plugins)/'] },
    },
    {
      name: 'renderer-isolation',
      severity: 'error',
      comment: '渲染层禁止直引主进程、preload、bin、plugins、electron、ui-reference 或服务端重依赖。',
      from: { path: '^src/renderer/' },
      to: {
        path: [
          '^src/(main|preload)/',
          '^(bin|plugins)/',
          '^electron$',
          'node_modules/electron(/|$)',
          '^src/renderer/components/ui-reference/',
          'node_modules/(ajv|undici|chokidar)(/|$)',
        ],
      },
    },
    {
      name: 'renderer-icons-ssot',
      severity: 'error',
      comment: '图标仅允许通过 src/renderer/components/icons.tsx 单一真源引入 @hugeicons。',
      from: { path: '^src/renderer/(?!components/icons\\.tsx$)' },
      to: { path: '(@hugeicons/|node_modules/@hugeicons/)' },
    },
    {
      name: 'bin-zero-external-and-isolated',
      severity: 'error',
      comment: 'bin/ 为独立零第三方依赖分发 CLI，仅允许引用 node:* 内置模块与 bin/ 自身。',
      from: { path: '^bin/' },
      to: {
        pathNot: ['^bin/', '^node:'],
        dependencyTypesNot: ['core'],
      },
    },
    {
      name: 'plugins-isolated-from-host',
      severity: 'error',
      comment: '插件之间及插件与宿主目录之间严格隔离，禁止直引 electron，仅经声明式协议通信。',
      from: { path: '^plugins/([^/]+)/' },
      to: { path: '^(src|bin|scripts|tests)/|^plugins/(?!$1/)|^electron$|node_modules/electron(/|$)' },
    },
    {
      name: 'plugin-sdk-purity',
      severity: 'error',
      comment: 'packages/plugin-sdk/ 为纯类型契约包，禁止依赖宿主或插件实现。',
      from: { path: '^packages/plugin-sdk/' },
      to: { path: '^(src|bin|plugins|scripts|tests)/' },
    },
    {
      name: 'no-ui-reference-anywhere',
      severity: 'error',
      comment: '全仓禁止引用 src/renderer/components/ui-reference/ 快照目录。',
      from: {},
      to: { path: '^src/renderer/components/ui-reference/' },
    },
  ],
  options: {
    tsPreCompilationDeps: 'specify',
    tsConfig: { fileName: 'tsconfig.check.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'node', 'default', 'types'],
      mainFields: ['module', 'main', 'types', 'typings'],
      extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs', '.json'],
    },
    doNotFollow: {
      path: ['node_modules', '\\.vite', '^out(/|$)', '^build(/|$)', '^src/renderer/components/ui-reference(/|$)'],
    },
    exclude: {
      path: [
        '^plugins/[^/]+/node_modules(/|$)',
        '^plugins/account-manager/server\\.js$',
        '^fixtures(/|$)',
        '^out(/|$)',
        '^build(/|$)',
        '^\\.vite(/|$)',
      ],
    },
  },
};
