/** 跨 IPC 可序列化的结构化命令回执，取代 catch 吞错与自定义 Error 属性丢失。 */
export type CommandReceipt<TValue = void> =
  | {
      readonly kind: 'committed';
      readonly operationId: string;
      readonly revision: number;
      readonly value: TValue;
    }
  | {
      readonly kind: 'rejected';
      readonly operationId: string;
      readonly code: string;
      readonly message: string;
      readonly field?: string;
      readonly recover?: 'edit-input' | 'reselect-group' | 'refresh-target' | 'wait-or-takeover' | 'free-capacity';
    }
  | {
      readonly kind: 'partial';
      readonly operationId: string;
      readonly revision: number;
      readonly committedStage: string;
      readonly failedStage: string;
      readonly code: string;
      readonly message: string;
      readonly partialValue: TValue;
      readonly retryAction?: string;
    }
  | {
      readonly kind: 'unknown';
      readonly operationId: string;
      readonly message: string;
      readonly verifyTargetId?: string;
    }
  | {
      readonly kind: 'cancelled';
      readonly operationId: string;
      readonly dispatched: boolean;
      readonly reason: 'user-cancelled' | 'target-changed' | 'superseded';
    };

export type CommittedReceipt<TValue = void> = Extract<CommandReceipt<TValue>, { kind: 'committed' }>;
export type RejectedReceipt = Extract<CommandReceipt<never>, { kind: 'rejected' }>;
export type PartialReceipt<TValue = void> = Extract<CommandReceipt<TValue>, { kind: 'partial' }>;

export function committedReceipt<TValue>(operationId: string, value: TValue, revision = 0): CommittedReceipt<TValue> {
  return { kind: 'committed', operationId, revision, value };
}

export function rejectedReceipt(
  operationId: string,
  code: string,
  message: string,
  options?: Pick<RejectedReceipt, 'field' | 'recover'>,
): RejectedReceipt {
  return {
    kind: 'rejected',
    operationId,
    code,
    message,
    ...(options?.field !== undefined ? { field: options.field } : {}),
    ...(options?.recover !== undefined ? { recover: options.recover } : {}),
  };
}

export function partialReceipt<TValue>(input: Omit<PartialReceipt<TValue>, 'kind'>): PartialReceipt<TValue> {
  return {
    kind: 'partial',
    ...input,
  };
}
