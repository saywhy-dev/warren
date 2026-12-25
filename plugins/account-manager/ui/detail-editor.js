/**
 * 全屏工作台详情视图与新建编辑表单薄聚合入口。
 * 无构建纯浏览器 ESM：严禁 JSX、TS 语法、CSS import 或裸 npm 包。
 */
import { createAccountDetailView } from './account-detail.js';
import { createAccountEditorView } from './account-editor.js';

export function createDetailEditorViews(ctx) {
  const { AccountDetailView } = createAccountDetailView(ctx);
  const { AccountEditorView } = createAccountEditorView(ctx);
  return { AccountDetailView, AccountEditorView };
}
