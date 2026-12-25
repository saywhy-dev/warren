// 本文件由 scripts/sync-fluent-icons.mjs 从 @iconify-json/fluent-color（MIT）生成，请勿手工修改。
// 如需新增或替换插件语义图标，请修改脚本中的 SEMANTIC_TO_FLUENT 映射后重新运行该脚本。

export interface FluentGradientStop {
  readonly offset?: string;
  readonly color: string;
  readonly opacity?: string;
}

export interface FluentGradientDef {
  readonly kind: 'linear' | 'radial';
  readonly id: string;
  readonly x1?: string;
  readonly x2?: string;
  readonly y1?: string;
  readonly y2?: string;
  readonly cx?: string;
  readonly cy?: string;
  readonly r?: string;
  readonly gradientUnits?: 'userSpaceOnUse' | 'objectBoundingBox';
  readonly gradientTransform?: string;
  readonly stops: readonly FluentGradientStop[];
}

export interface FluentPathNode {
  readonly d: string;
  /** 颜色字面量或渐变 id（gradientRef 为 true 时引用 gradients 中的 id） */
  readonly fill: string;
  readonly gradientRef?: true;
  readonly fillOpacity?: string;
  readonly fillRule?: 'evenodd' | 'nonzero';
  readonly clipRule?: 'evenodd' | 'nonzero';
}

export interface FluentColorIconData {
  readonly name: string;
  readonly viewBox: string;
  readonly paths: readonly FluentPathNode[];
  readonly gradients: readonly FluentGradientDef[];
}

const FLUENT_COLOR_ICONS: Readonly<Record<string, FluentColorIconData>> = {
  Activity: {
    name: 'data-trending-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M15 6a1 1 0 1 0 0 2h2.086l-3.836 3.836l-1.793-1.793a1 1 0 0 0-1.414 0l-3.25 3.25a1 1 0 1 0 1.414 1.414l2.543-2.543l1.793 1.793a1 1 0 0 0 1.414 0l4.544-4.543L18.5 11.5a1 1 0 1 0 2 0l.002-4.5a1 1 0 0 0-1-1z',
        fill: 'SVGnnbc3chc',
        gradientRef: true,
      },
      {
        d: 'M5 4a1 1 0 0 0-2 0v13.5A3.5 3.5 0 0 0 6.5 21H20a1 1 0 1 0 0-2H6.5A1.5 1.5 0 0 1 5 17.5z',
        fill: 'SVG7R1Yvc8m',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGnnbc3chc',
        x1: '5.423',
        x2: '24.458',
        y1: '14.5',
        y2: '7.097',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#0fafff',
          },
          {
            color: '#9c6cfe',
            offset: '.445',
          },
          {
            color: '#e656eb',
            offset: '.957',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG7R1Yvc8m',
        x1: '19.313',
        x2: '3.56',
        y1: '4.125',
        y2: '27.58',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#70777d',
          },
          {
            color: '#b9c0c7',
            offset: '1',
          },
        ],
      },
    ],
  },
  Bug: {
    name: 'error-circle-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12 2c5.523 0 10 4.478 10 10s-4.477 10-10 10S2 17.522 2 12S6.477 2 12 2',
        fill: 'SVGFWu5PeGC',
        gradientRef: true,
      },
      {
        d: 'M12.002 15.004a.999.999 0 1 0 0 1.997a.999.999 0 0 0 0-1.997M12 7a1 1 0 0 0-.993.884L11 8l.002 5.001l.007.117a1 1 0 0 0 1.986 0l.007-.117L13 8l-.007-.117A1 1 0 0 0 12 7',
        fill: 'SVG5z9hYdBL',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGFWu5PeGC',
        x1: '5.125',
        x2: '18.25',
        y1: '-1.125',
        y2: '23.875',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffcd0f',
          },
          {
            color: '#fe8401',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG5z9hYdBL',
        x1: '9.332',
        x2: '14.134',
        y1: '7',
        y2: '17.252',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#4a4a4a',
          },
          {
            color: '#212121',
            offset: '1',
          },
        ],
      },
    ],
  },
  Code: {
    name: 'code-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'm8.086 18.61l5.996-14.004a1 1 0 0 1 1.878.678l-.04.11l-5.996 14.004a1 1 0 0 1-1.878-.677zl5.996-14.005zm-5.793-7.317l4-4a1 1 0 0 1 1.497 1.32l-.083.094L4.414 12l3.293 3.293a1 1 0 0 1-1.32 1.497l-.094-.083l-4-4a1 1 0 0 1-.083-1.32zl4-4zm14-4.001a1 1 0 0 1 1.32-.083l.093.083l4.001 4a1 1 0 0 1 .083 1.321l-.083.095l-4.001 3.995a1 1 0 0 1-1.497-1.32l.084-.095l3.292-3.289l-3.293-3.293a1 1 0 0 1 0-1.414',
        fill: 'SVG4YiPUbQM',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVG4YiPUbQM',
        x1: '2.588',
        x2: '20.693',
        y1: '2.933',
        y2: '22.309',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#c76efb',
          },
          {
            color: '#8b52f4',
            offset: '1',
          },
        ],
      },
    ],
  },
  Cookie: {
    name: 'database-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M18.328 7.117A7.6 7.6 0 0 0 20 6v12c0 2.21-3.582 4-8 4s-8-1.79-8-4V6c.502.45 1.084.823 1.672 1.117c1.697.848 3.936 1.33 6.328 1.33s4.63-.482 6.328-1.33',
        fill: 'SVGYXOHTbBt',
        gradientRef: true,
      },
      {
        d: 'M18.328 7.117A7.6 7.6 0 0 0 20 6v12c0 2.21-3.582 4-8 4s-8-1.79-8-4V6c.502.45 1.084.823 1.672 1.117c1.697.848 3.936 1.33 6.328 1.33s4.63-.482 6.328-1.33',
        fill: 'SVGZaSaQdiK',
        gradientRef: true,
        fillOpacity: '.7',
      },
      {
        d: 'M12 10c4.418 0 8-1.79 8-4s-3.582-4-8-4s-8 1.79-8 4s3.582 4 8 4',
        fill: 'SVG4X4Wmbup',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGYXOHTbBt',
        x1: '7.777',
        x2: '16.435',
        y1: '2.396',
        y2: '20.577',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#29c3ff',
          },
          {
            color: '#367af2',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGZaSaQdiK',
        x1: '14.476',
        x2: '17.647',
        y1: '7.965',
        y2: '23.721',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6ce8',
            offset: '.533',
            opacity: '0',
          },
          {
            color: '#ff6ce8',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG4X4Wmbup',
        x1: '26',
        x2: '16.755',
        y1: '14',
        y2: '-2.828',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#58aafe',
          },
          {
            color: '#6ce0ff',
            offset: '1',
          },
        ],
      },
    ],
  },
  ExternalLink: {
    name: 'link-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M9 7a1 1 0 0 1 .117 1.993L9 9H7a3 3 0 0 0-.176 5.995L7 15h2a1 1 0 0 1 .117 1.993L9 17H7a5 5 0 0 1-.217-9.995L7 7zm8 0a5 5 0 0 1 .217 9.995L17 17h-2a1 1 0 0 1-.117-1.993L15 15h2a3 3 0 0 0 .176-5.995L17 9h-2a1 1 0 0 1-.117-1.993L15 7zM7 11h10a1 1 0 0 1 .117 1.993L17 13H7a1 1 0 0 1-.117-1.993zh10z',
        fill: 'SVG9DPAsdPE',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVG9DPAsdPE',
        x1: '-4.429',
        x2: '3.504',
        y1: '2.625',
        y2: '26.481',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#36dff1',
          },
          {
            color: '#2764e7',
            offset: '1',
          },
        ],
      },
    ],
  },
  Folder: {
    name: 'document-folder-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M8 6.25A2.25 2.25 0 0 1 10.25 4h7.5A2.25 2.25 0 0 1 20 6.25v8.5A2.25 2.25 0 0 1 17.75 17h-7.5A2.25 2.25 0 0 1 8 14.75z',
        fill: 'SVGdFie5cDw',
        gradientRef: true,
      },
      {
        d: 'M8 6.25A2.25 2.25 0 0 1 10.25 4h7.5A2.25 2.25 0 0 1 20 6.25v8.5A2.25 2.25 0 0 1 17.75 17h-7.5A2.25 2.25 0 0 1 8 14.75z',
        fill: 'SVGXYfMve6h',
        gradientRef: true,
      },
      {
        d: 'M4 4.25A2.25 2.25 0 0 1 6.25 2h9a2.25 2.25 0 0 1 2.25 2.25v10.5A2.25 2.25 0 0 1 15.25 17h-9A2.25 2.25 0 0 1 4 14.75z',
        fill: 'SVGCfFQgeqH',
        gradientRef: true,
      },
      {
        d: 'M5.25 8A2.25 2.25 0 0 0 3 10.25v8.5A3.25 3.25 0 0 0 6.25 22h11.5A3.25 3.25 0 0 0 21 18.75v-1.5A2.25 2.25 0 0 0 18.75 15h-2.846a.75.75 0 0 1-.55-.24l-5.61-6.04A2.25 2.25 0 0 0 8.097 8z',
        fill: 'SVGBFc5OckO',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGdFie5cDw',
        x1: '21.8',
        x2: '23.639',
        y1: '19.5',
        y2: '5.773',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#bb45ea',
          },
          {
            color: '#9c6cfe',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGXYfMve6h',
        x1: '20',
        x2: '17',
        y1: '8.5',
        y2: '8.5',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#5750e2',
            offset: '.338',
            opacity: '0',
          },
          {
            color: '#5750e2',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGBFc5OckO',
        x1: '6.857',
        x2: '6.857',
        y1: '8',
        y2: '27.091',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffd638',
            offset: '.241',
          },
          {
            color: '#fab500',
            offset: '.637',
          },
          {
            color: '#ca6407',
            offset: '.985',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGCfFQgeqH',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(8.775 -11.5 18.53666 14.14428 8.05 14)',
        stops: [
          {
            color: '#2764e7',
            offset: '.228',
          },
          {
            color: '#5cd1ff',
            offset: '.685',
          },
          {
            color: '#6ce0ff',
            offset: '1',
          },
        ],
      },
    ],
  },
  Globe: {
    name: 'globe-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2S2 6.477 2 12s4.477 10 10 10',
        fill: 'SVGMmOBQdsL',
        gradientRef: true,
      },
      {
        d: 'M9.115 2.422a9.6 9.6 0 0 0-.85 1.704c-.48 1.23-.838 2.723-1.049 4.374H2.63q-.271.725-.43 1.5h4.87a29 29 0 0 0 .088 5h-4.7q.246.78.61 1.5h4.297c.215 1.255.52 2.397.9 3.374c.246.63.53 1.205.85 1.704A10 10 0 0 0 12 22a10 10 0 0 0 2.885-.422a9.6 9.6 0 0 0 .85-1.704c.38-.977.685-2.119.9-3.374h4.298q.364-.72.61-1.5h-4.7a29 29 0 0 0 .088-5h4.87a10 10 0 0 0-.43-1.5h-4.587c-.21-1.651-.57-3.144-1.05-4.374a9.6 9.6 0 0 0-.849-1.704A10 10 0 0 0 12 2a10 10 0 0 0-2.885.422M8.73 8.5c.2-1.47.522-2.774.934-3.829c.36-.92.77-1.612 1.194-2.062C11.278 2.163 11.663 2 12 2s.723.163 1.143.609c.423.45.835 1.142 1.194 2.062c.412 1.055.734 2.36.934 3.829zM12 22c.338 0 .723-.163 1.143-.609c.423-.45.835-1.142 1.194-2.062c.316-.81.58-1.765.775-2.829H8.888c.196 1.064.46 2.02.775 2.829c.36.92.77 1.612 1.194 2.062c.42.446.805.609 1.143.609M8.5 12c0 1.048.058 2.055.166 3h6.668a27 27 0 0 0 .094-5H8.573a27 27 0 0 0-.073 2',
        fill: 'SVGkjxtvv0q',
        gradientRef: true,
        fillRule: 'evenodd',
        clipRule: 'evenodd',
      },
    ],
    gradients: [
      {
        kind: 'radial',
        id: 'SVGkjxtvv0q',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(224.662 12.654 4.738)scale(16.0089 16.0078)',
        stops: [
          {
            color: '#25a2f0',
          },
          {
            color: '#3bd5ff',
            offset: '.974',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGMmOBQdsL',
        x1: '6.444',
        x2: '20.889',
        y1: '5.333',
        y2: '18.667',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#29c3ff',
          },
          {
            color: '#2052cb',
            offset: '1',
          },
        ],
      },
    ],
  },
  Key: {
    name: 'lock-shield-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12 2a4 4 0 0 0-4 4v1.5h1.5V6a2.5 2.5 0 0 1 5 0v1.5H16V6a4 4 0 0 0-4-4',
        fill: 'SVGZFAsATbD',
        gradientRef: true,
      },
      {
        d: 'M20 10.25A3.25 3.25 0 0 0 16.75 7h-9.5A3.25 3.25 0 0 0 4 10.25v7.5A3.25 3.25 0 0 0 7.25 21h9.5A3.25 3.25 0 0 0 20 17.75z',
        fill: 'SVGWGGuSc4j',
        gradientRef: true,
      },
      {
        d: 'M12 15.5a1.5 1.5 0 1 0 0-3a1.5 1.5 0 0 0 0 3',
        fill: 'SVGM8vxsbDr',
        gradientRef: true,
      },
      {
        d: 'M20 10.25A3.25 3.25 0 0 0 16.75 7h-9.5A3.25 3.25 0 0 0 4 10.25v7.5A3.25 3.25 0 0 0 7.25 21h9.5A3.25 3.25 0 0 0 20 17.75z',
        fill: 'SVG6bc1Oc1J',
        gradientRef: true,
      },
      {
        d: 'M17.99 12.195c.652.65 1.907 1.685 3.449 1.898c.308.042.561.285.561.589v2.838c0 3.816-3.58 5.201-4.353 5.456a.46.46 0 0 1-.293 0C16.58 22.721 13 21.336 13 17.52v-2.838c0-.304.253-.547.561-.59c1.542-.212 2.797-1.247 3.45-1.898a.714.714 0 0 1 .979 0',
        fill: 'SVG5D6cQZYG',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGZFAsATbD',
        x1: '9.714',
        x2: '15.835',
        y1: '.949',
        y2: '11.057',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffc205',
          },
          {
            color: '#fb5937',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGWGGuSc4j',
        x1: '21.143',
        x2: '6.542',
        y1: '21.875',
        y2: '8.278',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6f47',
          },
          {
            color: '#ffcd0f',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG5D6cQZYG',
        x1: '14.688',
        x2: '23.007',
        y1: '12',
        y2: '21.767',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#62be55',
          },
          {
            color: '#1e794a',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGM8vxsbDr',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(254.055 12.22 2.941)scale(5.46008 7.57586)',
        stops: [
          {
            color: '#944600',
          },
          {
            color: '#cd8e02',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG6bc1Oc1J',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(142.708 5.52 11.934)scale(6.46446 7.08296)',
        stops: [
          {
            color: '#eb4824',
          },
          {
            color: '#eb4824',
            offset: '.99',
            opacity: '0',
          },
        ],
      },
    ],
  },
  List: {
    name: 'notebook-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M18.5 15h1.75a.75.75 0 0 1 .743.648l.007.102v1.498a.75.75 0 0 1-.648.743l-.102.007H18.5zh1.75zm0-4h1.75a.75.75 0 0 1 .743.648l.007.102v1.498a.75.75 0 0 1-.648.743l-.102.007H18.5zh1.75zm0-4h1.75a.75.75 0 0 1 .743.648L21 7.75v1.498a.75.75 0 0 1-.648.743l-.102.007H18.5zh1.75z',
        fill: 'SVGi91hAckq',
        gradientRef: true,
      },
      {
        d: 'M16.749 2a2.25 2.25 0 0 1 2.25 2.25v15.5a2.25 2.25 0 0 1-2.25 2.25H6.25A2.25 2.25 0 0 1 4 19.75V4.25A2.25 2.25 0 0 1 6.25 2z',
        fill: 'SVGmgh96bfI',
        gradientRef: true,
      },
      {
        d: 'M16.749 2a2.25 2.25 0 0 1 2.25 2.25v15.5a2.25 2.25 0 0 1-2.25 2.25H6.25A2.25 2.25 0 0 1 4 19.75V4.25A2.25 2.25 0 0 1 6.25 2z',
        fill: 'SVGuntyvd1F',
        gradientRef: true,
        fillOpacity: '.5',
      },
      {
        d: 'M15.249 5a.75.75 0 0 1 .75.75v2.499a.75.75 0 0 1-.75.75H7.75a.75.75 0 0 1-.75-.75V5.75A.75.75 0 0 1 7.75 5z',
        fill: 'SVG1wIX5bmv',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGi91hAckq',
        x1: '18.5',
        x2: '27.052',
        y1: '.501',
        y2: '20.789',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#d373fc',
          },
          {
            color: '#2052cb',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGmgh96bfI',
        x1: '2.125',
        x2: '1.006',
        y1: '2',
        y2: '24.381',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#e587f2',
          },
          {
            color: '#816cde',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG1wIX5bmv',
        x1: '8.687',
        x2: '17.134',
        y1: '5',
        y2: '10.128',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#fdd3ff',
          },
          {
            color: '#f3d8ff',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGuntyvd1F',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(75.379 4.952 7.413)scale(22.9007 101.326)',
        stops: [
          {
            color: '#dd3ce2',
            offset: '.5',
            opacity: '0',
          },
          {
            color: '#dd3ce2',
            offset: '1',
          },
        ],
      },
    ],
  },
  Lock: {
    name: 'lock-closed-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12 2a4 4 0 0 0-4 4v1.5h1.5V6a2.5 2.5 0 0 1 5 0v1.5H16V6a4 4 0 0 0-4-4',
        fill: 'SVGZFAsATbD',
        gradientRef: true,
      },
      {
        d: 'M20 10.25A3.25 3.25 0 0 0 16.75 7h-9.5A3.25 3.25 0 0 0 4 10.25v7.5A3.25 3.25 0 0 0 7.25 21h9.5A3.25 3.25 0 0 0 20 17.75z',
        fill: 'SVGWGGuSc4j',
        gradientRef: true,
      },
      {
        d: 'M12 15.5a1.5 1.5 0 1 0 0-3a1.5 1.5 0 0 0 0 3',
        fill: 'SVGM8vxsbDr',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGZFAsATbD',
        x1: '9.714',
        x2: '15.835',
        y1: '.949',
        y2: '11.057',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffc205',
          },
          {
            color: '#fb5937',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGWGGuSc4j',
        x1: '21.143',
        x2: '6.542',
        y1: '21.875',
        y2: '8.278',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6f47',
          },
          {
            color: '#ffcd0f',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGM8vxsbDr',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(254.055 12.22 2.941)scale(5.46008 7.57586)',
        stops: [
          {
            color: '#944600',
          },
          {
            color: '#cd8e02',
            offset: '1',
          },
        ],
      },
    ],
  },
  Package: {
    name: 'apps-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M3 5.25A2.25 2.25 0 0 1 5.25 3h5a2.25 2.25 0 0 1 2.25 2.25V11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z',
        fill: 'SVGNLFVXbPk',
        gradientRef: true,
      },
      {
        d: 'M18.75 11.5A2.25 2.25 0 0 1 21 13.75v5A2.25 2.25 0 0 1 18.75 21H13a1 1 0 0 1-1-1v-7.5a1 1 0 0 1 1-1z',
        fill: 'SVGDnYHQbDb',
        gradientRef: true,
      },
      {
        d: 'M12.5 20a1 1 0 0 1-1 1H5.25A2.25 2.25 0 0 1 3 18.75V12.5a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1z',
        fill: 'SVGC3yPcdLW',
        gradientRef: true,
      },
      {
        d: 'M15.41 2.159a2.25 2.25 0 0 1 3.182 0l3.252 3.251a2.25 2.25 0 0 1 0 3.182l-3.252 3.252a2.25 2.25 0 0 1-3.182 0l-3.25-3.252a2.25 2.25 0 0 1 0-3.182z',
        fill: 'SVGNpW9HekY',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGNLFVXbPk',
        x1: '3',
        x2: '11.987',
        y1: '3',
        y2: '12.486',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#b9c0c7',
          },
          {
            color: '#889096',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGDnYHQbDb',
        x1: '21',
        x2: '12.191',
        y1: '20.321',
        y2: '11.976',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#63686e',
          },
          {
            color: '#889096',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGC3yPcdLW',
        x1: '3',
        x2: '12.5',
        y1: '11.5',
        y2: '17.607',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#55595e',
          },
          {
            color: '#383b3d',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGNpW9HekY',
        x1: '20.565',
        x2: '14.385',
        y1: '10.002',
        y2: '2.38',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#2764e7',
          },
          {
            color: '#36dff1',
            offset: '1',
          },
        ],
      },
    ],
  },
  PanelRight: {
    name: 'board-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'm11.999 15l4.501-1l4.5 1v2.752a3.25 3.25 0 0 1-3.25 3.25H12L11 18z',
        fill: 'SVGWAUSbcVC',
        gradientRef: true,
      },
      {
        d: 'M17.751 3a3.25 3.25 0 0 1 3.245 3.066l.005.184L21 15h-9l-1-6l1.001-6z',
        fill: 'SVGMi3jjeUD',
        gradientRef: true,
      },
      {
        d: 'M11.999 9L12 21.001H6.25a3.25 3.25 0 0 1-3.245-3.065L3 17.752V9l4.5-1z',
        fill: 'SVGKh6hwdZv',
        gradientRef: true,
      },
      {
        d: 'M12.001 3L12 9H3V6.25A3.25 3.25 0 0 1 6.25 3z',
        fill: 'SVGS1AsMeHm',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGWAUSbcVC',
        x1: '7.666',
        x2: '12.721',
        y1: '11.454',
        y2: '23.563',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#b0f098',
          },
          {
            color: '#52d17c',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGMi3jjeUD',
        x1: '13',
        x2: '20.103',
        y1: '4.333',
        y2: '13.322',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#52d17c',
          },
          {
            color: '#309c61',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGKh6hwdZv',
        x1: '4.286',
        x2: '11.748',
        y1: '10.053',
        y2: '17.199',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#42b870',
          },
          {
            color: '#1a7f7c',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGS1AsMeHm',
        x1: '4.286',
        x2: '6.65',
        y1: '4.2',
        y2: '10.322',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#b0f098',
          },
          {
            color: '#64de89',
            offset: '1',
          },
        ],
      },
    ],
  },
  Plug: {
    name: 'puzzle-piece-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M13 2a2.47 2.47 0 0 1 2.47 2.47l-.001.53H19a1 1 0 0 1 1 1l-.001 3.499l-1.53.001a2.47 2.47 0 0 0-2.464 2.307L16 11.97v.06a2.47 2.47 0 0 0 2.307 2.465l.163.005l1.529-.001l.001 3.504a1 1 0 0 1-1 1l-3.531-.001v.528a2.47 2.47 0 1 1-4.939 0v-.528H7a1 1 0 0 1-1-1l-.001-3.531h-.53a2.47 2.47 0 0 1 0-4.94H6V6a1 1 0 0 1 1-1h3.53v-.53A2.47 2.47 0 0 1 13 2',
        fill: 'SVGycu7nd5J',
        gradientRef: true,
      },
      {
        d: 'M13 2a2.47 2.47 0 0 1 2.47 2.47l-.001.53H19a1 1 0 0 1 1 1l-.001 3.499l-1.53.001a2.47 2.47 0 0 0-2.464 2.307L16 11.97v.06a2.47 2.47 0 0 0 2.307 2.465l.163.005l1.529-.001l.001 3.504a1 1 0 0 1-1 1l-3.531-.001v.528a2.47 2.47 0 1 1-4.939 0v-.528H7a1 1 0 0 1-1-1l-.001-3.531h-.53a2.47 2.47 0 0 1 0-4.94H6V6a1 1 0 0 1 1-1h3.53v-.53A2.47 2.47 0 0 1 13 2',
        fill: 'SVGwtIjod3B',
        gradientRef: true,
        fillOpacity: '.7',
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGycu7nd5J',
        x1: '5.833',
        x2: '16.883',
        y1: '.889',
        y2: '21.761',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#1ec8b0',
          },
          {
            color: '#2764e7',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGwtIjod3B',
        x1: '14.131',
        x2: '18.725',
        y1: '4.456',
        y2: '23.861',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6ce8',
            offset: '.533',
            opacity: '0',
          },
          {
            color: '#ff6ce8',
            offset: '1',
          },
        ],
      },
    ],
  },
  Router: {
    name: 'globe-shield-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2S2 6.477 2 12s4.477 10 10 10',
        fill: 'SVGMmOBQdsL',
        gradientRef: true,
      },
      {
        d: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2S2 6.477 2 12s4.477 10 10 10',
        fill: 'SVGdZBRHbsJ',
        gradientRef: true,
        fillOpacity: '.7',
      },
      {
        d: 'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2S2 6.477 2 12s4.477 10 10 10',
        fill: 'SVG7sZCvs4Y',
        gradientRef: true,
        fillOpacity: '.2',
      },
      {
        d: 'M9.115 2.422a9.6 9.6 0 0 0-.85 1.704c-.48 1.23-.839 2.723-1.05 4.374H2.63q-.272.725-.43 1.5h4.869a29 29 0 0 0 .088 5h-4.7q.247.78.61 1.5h4.298c.215 1.255.52 2.397.9 3.374c.246.63.53 1.205.85 1.704A10 10 0 0 0 12 22a10 10 0 0 0 2.885-.422a9.6 9.6 0 0 0 .85-1.704c.38-.977.685-2.119.9-3.374h4.298q.363-.72.61-1.5h-4.7a29 29 0 0 0 .088-5H21.8a10 10 0 0 0-.43-1.5h-4.586c-.21-1.651-.57-3.144-1.05-4.374a9.6 9.6 0 0 0-.85-1.704A10 10 0 0 0 12 2a10 10 0 0 0-2.885.422M8.73 8.5c.2-1.47.522-2.774.934-3.829c.359-.92.77-1.612 1.194-2.062C11.277 2.163 11.662 2 12 2s.723.163 1.143.609c.423.45.835 1.142 1.194 2.062c.412 1.055.734 2.36.934 3.829zM12 22c.339 0 .723-.163 1.143-.609c.424-.45.836-1.142 1.195-2.062c.316-.81.579-1.765.775-2.829H8.888c.196 1.064.46 2.02.775 2.829c.359.92.77 1.612 1.194 2.062c.42.446.805.609 1.143.609M8.5 12c0 1.048.06 2.055.167 3h6.668a27 27 0 0 0 .094-5H8.571a27 27 0 0 0-.072 2',
        fill: 'SVGJ6iErb5l',
        gradientRef: true,
        fillRule: 'evenodd',
        clipRule: 'evenodd',
      },
      {
        d: 'M22.5 13.01c-1.907-.172-3.434-1.286-4.115-1.87a.6.6 0 0 0-.77 0c-.681.584-2.209 1.698-4.115 1.87a.54.54 0 0 0-.5.523v3.5c0 4.223 4.094 5.716 4.873 5.962a.42.42 0 0 0 .254 0c.78-.246 4.873-1.74 4.873-5.962v-3.5a.54.54 0 0 0-.5-.522',
        fill: 'SVGPz01mbtB',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'radial',
        id: 'SVGdZBRHbsJ',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'translate(18.172 17.156)scale(-8.40145)',
        stops: [
          {
            color: '#003580',
          },
          {
            color: '#003580',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG7sZCvs4Y',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(37.278 -15.92 36.017)scale(13.1566 14.272)',
        stops: [
          {
            color: '#1b44b1',
            offset: '.412',
          },
          {
            color: '#1b44b1',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGJ6iErb5l',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(44.678 -11.527 30.798)scale(15.1197 16.1498)',
        stops: [
          {
            color: '#3bd5ff',
            offset: '.445',
            opacity: '0',
          },
          {
            color: '#3bd5ff',
            offset: '.815',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGMmOBQdsL',
        x1: '6.444',
        x2: '20.889',
        y1: '5.333',
        y2: '18.667',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#29c3ff',
          },
          {
            color: '#2052cb',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGPz01mbtB',
        x1: '14.875',
        x2: '23.937',
        y1: '11',
        y2: '21.821',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#62be55',
          },
          {
            color: '#1e794a',
            offset: '1',
          },
        ],
      },
    ],
  },
  Shield: {
    name: 'shield-checkmark-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M3 5.75A.75.75 0 0 1 3.75 5c2.663 0 5.258-.943 7.8-2.85a.75.75 0 0 1 .9 0C14.992 4.057 17.587 5 20.25 5a.75.75 0 0 1 .75.75V11c0 5.001-2.958 8.676-8.725 10.948a.75.75 0 0 1-.55 0C5.958 19.676 3 16 3 11z',
        fill: 'SVGqgUHFcHw',
        gradientRef: true,
      },
      {
        d: 'M3 5.75A.75.75 0 0 1 3.75 5c2.663 0 5.258-.943 7.8-2.85a.75.75 0 0 1 .9 0C14.992 4.057 17.587 5 20.25 5a.75.75 0 0 1 .75.75V11c0 5.001-2.958 8.676-8.725 10.948a.75.75 0 0 1-.55 0C5.958 19.676 3 16 3 11z',
        fill: 'SVG4ljmadFG',
        gradientRef: true,
        fillOpacity: '.5',
      },
      {
        d: 'M17.5 12a5.5 5.5 0 1 1 0 11a5.5 5.5 0 0 1 0-11',
        fill: 'SVGHAkkzelU',
        gradientRef: true,
      },
      {
        d: 'M20.854 15.146a.5.5 0 0 1 0 .708l-4 4a.5.5 0 0 1-.708 0l-2-2a.5.5 0 0 1 .708-.708l1.646 1.647l3.646-3.647a.5.5 0 0 1 .708 0',
        fill: 'SVGUi1AWdea',
        gradientRef: true,
        fillRule: 'evenodd',
        clipRule: 'evenodd',
      },
    ],
    gradients: [
      {
        kind: 'radial',
        id: 'SVGqgUHFcHw',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(54.497 6.945 -8.578)scale(47.5993 42.0478)',
        stops: [
          {
            color: '#0fafff',
            offset: '.338',
          },
          {
            color: '#367af2',
            offset: '.529',
          },
          {
            color: '#5750e2',
            offset: '.682',
          },
          {
            color: '#cc23d1',
            offset: '.861',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG4ljmadFG',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(0 8.125 -8.35714 0 17.786 18.875)',
        stops: [
          {
            color: '#1e1868',
            offset: '.5',
          },
          {
            color: '#1e1868',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGHAkkzelU',
        x1: '12.393',
        x2: '19.984',
        y1: '14.063',
        y2: '21.95',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#52d17c',
          },
          {
            color: '#22918b',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGUi1AWdea',
        x1: '15.313',
        x2: '16.45',
        y1: '15.51',
        y2: '21.13',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#fff',
          },
          {
            color: '#e3ffd9',
            offset: '1',
          },
        ],
      },
    ],
  },
  Sliders: {
    name: 'options-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M22 16.75a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 17.5h18.5l.102-.007A.75.75 0 0 0 22 16.75',
        fill: 'SVGfuA79dqx',
        gradientRef: true,
      },
      {
        d: 'M22 16.75a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 17.5h18.5l.102-.007A.75.75 0 0 0 22 16.75',
        fill: 'SVGMd7eDdIO',
        gradientRef: true,
      },
      {
        d: 'M22 16.75a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 17.5h18.5l.102-.007A.75.75 0 0 0 22 16.75',
        fill: 'SVG4cRDAeRe',
        gradientRef: true,
      },
      {
        d: 'M22 7.25a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 8h18.5l.102-.007A.75.75 0 0 0 22 7.25',
        fill: 'SVGfuA79dqx',
        gradientRef: true,
      },
      {
        d: 'M22 7.25a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 8h18.5l.102-.007A.75.75 0 0 0 22 7.25',
        fill: 'SVGMd7eDdIO',
        gradientRef: true,
      },
      {
        d: 'M22 7.25a.75.75 0 0 0-.75-.75H2.75l-.102.007A.75.75 0 0 0 2.75 8h18.5l.102-.007A.75.75 0 0 0 22 7.25',
        fill: 'SVG4cRDAeRe',
        gradientRef: true,
      },
      {
        d: 'M12 16.75a3.25 3.25 0 1 1-6.5 0a3.25 3.25 0 0 1 6.5 0',
        fill: 'SVGZgqNochU',
        gradientRef: true,
      },
      {
        d: 'M18.5 7.25a3.25 3.25 0 1 1-6.5 0a3.25 3.25 0 0 1 6.5 0',
        fill: 'SVGejNKgebi',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'radial',
        id: 'SVGMd7eDdIO',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(-2.3 186.64 -378.18)scale(4.67043 2.99592)',
        stops: [
          {
            color: '#70777d',
            offset: '.549',
          },
          {
            color: '#70777d',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG4cRDAeRe',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(4.83333 -.31248 .20044 3.1004 8.667 16.813)',
        stops: [
          {
            color: '#70777d',
            offset: '.549',
          },
          {
            color: '#70777d',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGfuA79dqx',
        x1: '23.25',
        x2: '14.313',
        y1: '18.6',
        y2: '-1.892',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#8c959b',
          },
          {
            color: '#a3acb5',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGZgqNochU',
        x1: '6.15',
        x2: '11.35',
        y1: '13.5',
        y2: '20',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#29b4fb',
          },
          {
            color: '#2764e7',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGejNKgebi',
        x1: '12.65',
        x2: '17.85',
        y1: '4',
        y2: '10.5',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#29b4fb',
          },
          {
            color: '#2764e7',
            offset: '1',
          },
        ],
      },
    ],
  },
  Sparkles: {
    name: 'add-starburst-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M12.793 1.383a1 1 0 0 0-1.579 0L9.801 3.2a.25.25 0 0 1-.291.079L7.378 2.41a1 1 0 0 0-1.367.79l-.315 2.28a.25.25 0 0 1-.213.213l-2.28.315a1 1 0 0 0-.79 1.367l.868 2.132a.25.25 0 0 1-.079.291l-1.816 1.413a1 1 0 0 0 0 1.579l1.816 1.413a.25.25 0 0 1 .079.291l-.867 2.132a1 1 0 0 0 .79 1.367l2.279.315a.25.25 0 0 1 .213.213l.315 2.28a1 1 0 0 0 1.367.79l2.132-.868a.25.25 0 0 1 .291.079l1.413 1.816a1 1 0 0 0 1.579 0l1.413-1.816a.25.25 0 0 1 .291-.079l2.131.867a1 1 0 0 0 1.368-.79l.315-2.279a.25.25 0 0 1 .213-.213l2.28-.315a1 1 0 0 0 .789-1.367l-.867-2.132a.25.25 0 0 1 .079-.291l1.816-1.413a1 1 0 0 0 0-1.579l-1.816-1.413a.25.25 0 0 1-.079-.291l.867-2.132a1 1 0 0 0-.79-1.367l-2.279-.315a.25.25 0 0 1-.213-.213l-.315-2.28a1 1 0 0 0-1.367-.79l-2.132.868a.25.25 0 0 1-.291-.079z',
        fill: 'SVGySGmzdqr',
        gradientRef: true,
      },
      {
        d: 'M12 7a.75.75 0 0 1 .75.75v3.5h3.5a.75.75 0 0 1 0 1.5h-3.5v3.5a.75.75 0 0 1-1.5 0v-3.5h-3.5a.75.75 0 0 1 0-1.5h3.5v-3.5A.75.75 0 0 1 12 7',
        fill: 'SVGcgqolbKi',
        gradientRef: true,
        fillOpacity: '.95',
      },
    ],
    gradients: [
      {
        kind: 'radial',
        id: 'SVGySGmzdqr',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(240.51 20.767 5.451)scale(48.6467 46.5952)',
        stops: [
          {
            color: '#ffc470',
          },
          {
            color: '#ff835c',
            offset: '.251',
          },
          {
            color: '#f24a9d',
            offset: '.55',
          },
          {
            color: '#b339f0',
            offset: '.814',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGcgqolbKi',
        x1: '16.305',
        x2: '5.813',
        y1: '19.823',
        y2: '13.027',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffc8d7',
            offset: '.024',
          },
          {
            color: '#fff',
            offset: '.807',
          },
        ],
      },
    ],
  },
  Terminal: {
    name: 'code-block-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M3 6.25A3.25 3.25 0 0 1 6.25 3h11.5A3.25 3.25 0 0 1 21 6.25v11.5A3.25 3.25 0 0 1 17.75 21H6.25A3.25 3.25 0 0 1 3 17.75z',
        fill: 'SVGhteQ6c5V',
        gradientRef: true,
      },
      {
        d: 'M10.53 9.28L7.81 12l2.72 2.72a.75.75 0 1 1-1.06 1.06l-3.25-3.25a.75.75 0 0 1 0-1.06l3.25-3.25a.75.75 0 1 1 1.06 1.06m4-1.06l3.25 3.25a.75.75 0 0 1 0 1.06l-3.25 3.25a.75.75 0 1 1-1.06-1.06L16.19 12l-2.72-2.72a.75.75 0 0 1 1.06-1.06',
        fill: 'SVGcNBAuejk',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGhteQ6c5V',
        x1: '7.389',
        x2: '17.26',
        y1: '3',
        y2: '21',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#e67eea',
            offset: '.028',
          },
          {
            color: '#ad64d7',
            offset: '.438',
          },
          {
            color: '#794dc5',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGcNBAuejk',
        x1: '8.845',
        x2: '13.544',
        y1: '8.308',
        y2: '20.472',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#fdfdfd',
          },
          {
            color: '#f9dcfa',
            offset: '1',
          },
        ],
      },
    ],
  },
  User: {
    name: 'person-key-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M18 14.013a2 2 0 0 0-.246-.013H6.252a2.25 2.25 0 0 0-2.249 2.249v.92c0 .572.179 1.13.51 1.596C6.057 20.929 8.58 22 12 22q1.148 0 2.16-.161L18 18z',
        fill: 'SVGPusuadEO',
        gradientRef: true,
      },
      {
        d: 'M18 14.013a2 2 0 0 0-.246-.013H6.252a2.25 2.25 0 0 0-2.249 2.249v.92c0 .572.179 1.13.51 1.596C6.057 20.929 8.58 22 12 22q1.148 0 2.16-.161L18 18z',
        fill: 'SVG2f7L8cLU',
        gradientRef: true,
      },
      {
        d: 'M18 14.013a2 2 0 0 0-.246-.013H6.252a2.25 2.25 0 0 0-2.249 2.249v.92c0 .572.179 1.13.51 1.596C6.057 20.929 8.58 22 12 22q1.148 0 2.16-.161L18 18z',
        fill: 'SVG0hSPjcLe',
        gradientRef: true,
        fillOpacity: '.75',
      },
      {
        d: 'M18 14.013a2 2 0 0 0-.246-.013H6.252a2.25 2.25 0 0 0-2.249 2.249v.92c0 .572.179 1.13.51 1.596C6.057 20.929 8.58 22 12 22q1.148 0 2.16-.161L18 18z',
        fill: 'SVG8V12delB',
        gradientRef: true,
        fillOpacity: '.75',
      },
      {
        d: 'M12 2.005a5 5 0 1 1 0 10a5 5 0 0 1 0-10',
        fill: 'SVG9AhnabtW',
        gradientRef: true,
      },
      {
        d: 'M23 15.5a3.5 3.5 0 0 1-3.5 3.5H18v1a.5.5 0 0 1-.5.5h-1v1a.5.5 0 0 1-.5.5h-1v.5a.5.5 0 0 1-.5.5h-2a.5.5 0 0 1-.5-.5v-1.586a1 1 0 0 1 .293-.707l3.82-3.82A3.5 3.5 0 1 1 23 15.5m-2-.5a1 1 0 1 0-2 0a1 1 0 0 0 2 0',
        fill: 'SVGfQM1wc6K',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGPusuadEO',
        x1: '7.808',
        x2: '10.394',
        y1: '15.064',
        y2: '23.319',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#9c6cfe',
            offset: '.125',
          },
          {
            color: '#7a41dc',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG2f7L8cLU',
        x1: '12.003',
        x2: '15.623',
        y1: '13.047',
        y2: '26.573',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#885edb',
            opacity: '0',
          },
          {
            color: '#e362f8',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG9AhnabtW',
        x1: '9.379',
        x2: '14.475',
        y1: '3.334',
        y2: '11.472',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#9c6cfe',
            offset: '.125',
          },
          {
            color: '#7a41dc',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGfQM1wc6K',
        x1: '23.016',
        x2: '12.568',
        y1: '22.996',
        y2: '14.449',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6f47',
          },
          {
            color: '#ffcd0f',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG0hSPjcLe',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(-58.664 29.662 -.993)scale(13.2985 7.01858)',
        stops: [
          {
            color: '#0a1852',
            opacity: '.75',
          },
          {
            color: '#0a1852',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG8V12delB',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(0 -3.5 5.125 0 19.5 16)',
        stops: [
          {
            color: '#0a1852',
            opacity: '.75',
          },
          {
            color: '#0a1852',
            offset: '1',
            opacity: '0',
          },
        ],
      },
    ],
  },
  Wrench: {
    name: 'wrench-screwdriver-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M16.75 2a.75.75 0 0 0-.67.415l-1 2a.75.75 0 0 0 .019.707L16 6.7v5.8h3V6.7l.901-1.578a.75.75 0 0 0 .02-.707l-1-2A.75.75 0 0 0 18.25 2z',
        fill: 'SVGPGrNUcFT',
        gradientRef: true,
      },
      {
        d: 'M14 14.5v4a3.5 3.5 0 1 0 7 0v-4z',
        fill: 'SVGEw6TLc7c',
        gradientRef: true,
      },
      {
        d: 'M20.25 12a.75.75 0 0 1 .75.75V15h-7v-2.25a.75.75 0 0 1 .75-.75z',
        fill: 'SVG4UfR1cyw',
        gradientRef: true,
      },
      {
        d: 'M8.828 2.212a.75.75 0 0 1 .698-.077a5.502 5.502 0 0 1 .51 9.997v7.332a2.536 2.536 0 0 1-5.072 0v-7.332a5.502 5.502 0 0 1 .51-9.996a.75.75 0 0 1 1.026.697V6.5a1 1 0 1 0 2 0V2.833a.75.75 0 0 1 .328-.62',
        fill: 'SVGKEM0Becq',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVGPGrNUcFT',
        x1: '19.167',
        x2: '15.474',
        y1: '-.001',
        y2: '20.502',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#2bdabe',
          },
          {
            color: '#0067bf',
            offset: '.853',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGEw6TLc7c',
        x1: '20.999',
        x2: '13.047',
        y1: '22.167',
        y2: '15.463',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff6f47',
          },
          {
            color: '#ffcd0f',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG4UfR1cyw',
        x1: '15.927',
        x2: '16.976',
        y1: '12.726',
        y2: '15.177',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffa43d',
          },
          {
            color: '#fb5937',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGKEM0Becq',
        x1: '11.167',
        x2: '4.557',
        y1: '-1.713',
        y2: '22.532',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#2bdabe',
          },
          {
            color: '#0067bf',
            offset: '1',
          },
        ],
      },
    ],
  },
  Zap: {
    name: 'bot-sparkle-24',
    viewBox: '0 0 24 24',
    paths: [
      {
        d: 'M17.753 14a2.25 2.25 0 0 1 2.25 2.25v.905A3.75 3.75 0 0 1 18.696 20C17.13 21.344 14.89 22.001 12 22.001s-5.128-.657-6.691-2a3.75 3.75 0 0 1-1.305-2.844v-.907A2.25 2.25 0 0 1 6.254 14z',
        fill: 'SVGctHldbmD',
        gradientRef: true,
      },
      {
        d: 'M17.753 14a2.25 2.25 0 0 1 2.25 2.25v.905A3.75 3.75 0 0 1 18.696 20C17.13 21.344 14.89 22.001 12 22.001s-5.128-.657-6.691-2a3.75 3.75 0 0 1-1.305-2.844v-.907A2.25 2.25 0 0 1 6.254 14z',
        fill: 'SVG2f7L8cLU',
        gradientRef: true,
      },
      {
        d: 'M17.753 14a2.25 2.25 0 0 1 2.25 2.25v.905A3.75 3.75 0 0 1 18.696 20C17.13 21.344 14.89 22.001 12 22.001s-5.128-.657-6.691-2a3.75 3.75 0 0 1-1.305-2.844v-.907A2.25 2.25 0 0 1 6.254 14z',
        fill: 'SVGB3XIpdhn',
        gradientRef: true,
      },
      {
        d: 'M17.753 14a2.25 2.25 0 0 1 2.25 2.25v.905A3.75 3.75 0 0 1 18.696 20C17.13 21.344 14.89 22.001 12 22.001s-5.128-.657-6.691-2a3.75 3.75 0 0 1-1.305-2.844v-.907A2.25 2.25 0 0 1 6.254 14z',
        fill: 'SVGCUgLRHXp',
        gradientRef: true,
      },
      {
        d: 'M17.753 14a2.25 2.25 0 0 1 2.25 2.25v.905A3.75 3.75 0 0 1 18.696 20C17.13 21.344 14.89 22.001 12 22.001s-5.128-.657-6.691-2a3.75 3.75 0 0 1-1.305-2.844v-.907A2.25 2.25 0 0 1 6.254 14z',
        fill: 'SVGckDRTbNQ',
        gradientRef: true,
      },
      {
        d: 'm12 2.5l-.102.007a.75.75 0 0 0-.648.743L11.243 5h1.5l.007-1.75l-.007-.102A.75.75 0 0 0 12 2.5',
        fill: 'SVGzYQlxdrM',
        gradientRef: true,
      },
      {
        d: 'M18 6.25A2.25 2.25 0 0 0 15.75 4h-7.5A2.25 2.25 0 0 0 6 6.25v3.5A2.25 2.25 0 0 0 8.25 12h7.5A2.25 2.25 0 0 0 18 9.75z',
        fill: 'SVG09zmnnkt',
        gradientRef: true,
      },
      {
        d: 'M14.242 6.5a1.25 1.25 0 1 0 0 2.499a1.25 1.25 0 0 0 0-2.499',
        fill: 'SVGdEN8KqCk',
        gradientRef: true,
      },
      {
        d: 'M9.75 6.5a1.25 1.25 0 1 0 0 2.499a1.25 1.25 0 0 0 0-2.499',
        fill: 'SVGcuqcQbGJ',
        gradientRef: true,
      },
      {
        d: 'm23.018 20.965l.765.248l.015.004a.303.303 0 0 1 .147.46a.3.3 0 0 1-.147.11l-.765.248a1.58 1.58 0 0 0-1 .999l-.248.764a.302.302 0 0 1-.57 0l-.249-.764a1.58 1.58 0 0 0-.999-1.002l-.765-.249a.303.303 0 0 1-.147-.46a.3.3 0 0 1 .147-.11l.765-.248a1.58 1.58 0 0 0 .984-.998l.249-.765a.302.302 0 0 1 .57 0l.249.764a1.58 1.58 0 0 0 .999.999',
        fill: 'SVG4KbrzD9R',
        gradientRef: true,
      },
      {
        d: 'M15.854 17.146a2.85 2.85 0 0 1 .685 1.114l.448 1.377a.544.544 0 0 0 1.026 0l.448-1.377a2.84 2.84 0 0 1 1.798-1.796l1.378-.448a.545.545 0 0 0 0-1.025l-.028-.007l-1.378-.448a2.84 2.84 0 0 1-1.798-1.796l-.447-1.377a.544.544 0 0 0-1.027 0l-.448 1.377l-.011.034a2.84 2.84 0 0 1-1.759 1.762l-1.378.448a.545.545 0 0 0 0 1.025l1.378.448c.42.14.8.376 1.113.689',
        fill: 'SVGjRBoKe9D',
        gradientRef: true,
      },
    ],
    gradients: [
      {
        kind: 'linear',
        id: 'SVG2f7L8cLU',
        x1: '12.003',
        x2: '15.623',
        y1: '13.047',
        y2: '26.573',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#885edb',
            opacity: '0',
          },
          {
            color: '#e362f8',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGzYQlxdrM',
        x1: '11.209',
        x2: '12.984',
        y1: '2',
        y2: '3.871',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#8b52f4',
          },
          {
            color: '#3d35b1',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGdEN8KqCk',
        x1: '13.585',
        x2: '15.479',
        y1: '6.596',
        y2: '9.865',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#fdfdfd',
          },
          {
            color: '#f9dcfa',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGcuqcQbGJ',
        x1: '9.092',
        x2: '10.986',
        y1: '6.596',
        y2: '9.865',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#fdfdfd',
          },
          {
            color: '#f9dcfa',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVG4KbrzD9R',
        x1: '20',
        x2: '23.002',
        y1: '19.5',
        y2: '23.499',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ffa43d',
          },
          {
            color: '#fb5937',
            offset: '1',
          },
        ],
      },
      {
        kind: 'linear',
        id: 'SVGjRBoKe9D',
        x1: '20.071',
        x2: '13.76',
        y1: '18.714',
        y2: '11.457',
        gradientUnits: 'userSpaceOnUse',
        stops: [
          {
            color: '#ff8a69',
          },
          {
            color: '#ffcd0f',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGctHldbmD',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(30.408 -21.072 6.342)scale(22.2527 35.445)',
        stops: [
          {
            color: '#f08af4',
          },
          {
            color: '#9c6cfe',
            offset: '.535',
          },
          {
            color: '#4e44db',
            offset: '1',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGB3XIpdhn',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(0 -3.69284 2.09609 0 17.542 17.693)',
        stops: [
          {
            color: '#4e44db',
          },
          {
            color: '#4e44db',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGCUgLRHXp',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(225.005 11.873 4.725)scale(3.48134 2.611)',
        stops: [
          {
            color: '#4e44db',
          },
          {
            color: '#4e44db',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVGckDRTbNQ',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'matrix(-5.53829 0 0 -2.17339 17.542 15.846)',
        stops: [
          {
            color: '#4e44db',
          },
          {
            color: '#4e44db',
            offset: '1',
            opacity: '0',
          },
        ],
      },
      {
        kind: 'radial',
        id: 'SVG09zmnnkt',
        cx: '0',
        cy: '0',
        r: '1',
        gradientUnits: 'userSpaceOnUse',
        gradientTransform: 'rotate(37.695 .063 2.922)scale(19.9992 37.7806)',
        stops: [
          {
            color: '#f08af4',
          },
          {
            color: '#9c6cfe',
            offset: '.535',
          },
          {
            color: '#4e44db',
            offset: '1',
          },
        ],
      },
    ],
  },
};

const FALLBACK_ICON: FluentColorIconData = FLUENT_COLOR_ICONS.Plug;

/** 将插件语义图标名解析为对应的 Microsoft Fluent Color 静态图标数据，未知名称回退为通用插件拼图图标。 */
export function resolvePluginFluentIconData(name: string): FluentColorIconData {
  return FLUENT_COLOR_ICONS[name] ?? FALLBACK_ICON;
}
