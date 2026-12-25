export {};

declare global {
  namespace NodeJS {
    interface Process {
      resourcesPath?: string;
    }
  }

  interface Error {
    code?: string | number;
    hint?: string;
    remedy?: unknown;
    details?: unknown;
    status?: number;
    data?: unknown;
    exitCode?: number;
    stderr?: string;
    stdout?: string;
    cause?: unknown;
    reason?: string;
    expiredAt?: number;
  }

  type RequestCache = 'default' | 'force-cache' | 'no-cache' | 'no-store' | 'only-if-cached' | 'reload';
}
