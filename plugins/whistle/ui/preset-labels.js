/**
 * Whistle 预设层类型中文映射（避免界面直接裸露内部英文枚举）。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
const LAYER_KIND_LABELS = {
  envOperator: '环境控制头',
  bypass: '跳过代理',
  direct: '直连规则',
  hostRewrite: '域名重写',
  backendMap: '后端映射',
  cdnMap: 'CDN 映射',
  cdnPreview: '预发布 CDN',
  cdnPin: 'CDN 固定节点',
  localAssets: '本地资源',
  localStaticOnly: '仅本地静态',
  mock: 'Mock 响应',
  raw: '自定义规则',
};

export function formatLayerLabel(layer) {
  const kindLabel = LAYER_KIND_LABELS[layer?.kind] || layer?.kind || '规则层';
  return `${layer?.id || '未命名'} · ${kindLabel}`;
}
