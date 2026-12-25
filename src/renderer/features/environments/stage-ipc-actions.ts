import { toast } from 'sonner';
import { hostEnvApi } from '@/lib/host-bridge';
import { formatUiError } from '@/lib/labels';
import type { SpaceId } from '@shared/types';

/** 统一上报舞台异步 IPC 错误，避免静默吞错或内联重复拼接。 */
export function reportStageIpcError(label: string): (err: unknown) => void {
  return (err: unknown) => {
    toast.error(label, { description: formatUiError(err, label) });
  };
}

/** 触发当前舞台页面的缩放、打印或保存 IPC，并统一绑定失败提示。 */
export function executeStagePageAction(
  envId: string,
  spaceId: SpaceId,
  action: 'zoomIn' | 'zoomOut' | 'zoomReset' | 'print' | 'savePage',
  onZoomFactor?: (factor: number) => void,
): void {
  if (action === 'print') {
    void hostEnvApi.printPage(envId, spaceId).catch(reportStageIpcError('打印页面失败'));
    return;
  }
  if (action === 'savePage') {
    void hostEnvApi.savePage(envId, spaceId).catch(reportStageIpcError('保存页面失败'));
    return;
  }
  const mode = action === 'zoomIn' ? 'in' : action === 'zoomOut' ? 'out' : 'reset';
  void hostEnvApi
    .setZoom(envId, spaceId, mode)
    .then(({ factor }) => onZoomFactor?.(factor))
    .catch(reportStageIpcError(action === 'zoomReset' ? '重置页面缩放失败' : '调整页面缩放失败'));
}
