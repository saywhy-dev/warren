/**
 * 插件日志 / 事件 / 信号 / 通知 host API。
 */
import type { CapabilitySpec } from './types.ts';

const PLUGIN_EVENT_SUBTYPE_RE = /^[a-zA-Z0-9_-]{1,32}(\.[a-zA-Z0-9_-]{1,32}){0,3}$/;

export const eventsCapabilities: Record<string, CapabilitySpec> = {
  'log.debug': {
    handler: ({ deps, text }, ...args) => deps.log('debug', args.map(text).join(' ')),
  },
  'log.info': {
    handler: ({ deps, text }, ...args) => deps.log('info', args.map(text).join(' ')),
  },
  'log.warn': {
    handler: ({ deps, text }, ...args) => deps.log('warn', args.map(text).join(' ')),
  },
  'log.error': {
    handler: ({ deps, text }, ...args) => deps.log('error', args.map(text).join(' ')),
  },
  'events.emit': {
    handler: ({ deps, caller, text }, type, message) => {
      const subType = text(type).trim();
      if (!PLUGIN_EVENT_SUBTYPE_RE.test(subType)) {
        throw Object.assign(new Error(`PLUGIN_EVENT_TYPE_INVALID: 非法的插件子事件名 ${JSON.stringify(subType)}`), {
          code: 'PLUGIN_EVENT_TYPE_INVALID',
        });
      }
      const actor = caller() === 'ui' ? 'human' : 'agent';
      deps.record(`plugin.${deps.pluginId}.${subType}`, text(message), actor);
      return { ok: true, type: `plugin.${deps.pluginId}.${subType}`, actor };
    },
  },
  'events.subscribe': {
    permission: 'events.subscribe',
    handler: ({ deps }, filter) => {
      if (!deps.subscribeEvents) {
        throw Object.assign(new Error('事件总线不可用'), { code: 'PLUGIN_EVENT_BUS_UNAVAILABLE' });
      }
      return deps.subscribeEvents(filter ?? {});
    },
  },
  'events.unsubscribe': {
    permission: 'events.subscribe',
    handler: async ({ deps, text }, subscriptionId) => {
      if (!deps.unsubscribeEvents) {
        throw Object.assign(new Error('事件总线不可用'), { code: 'PLUGIN_EVENT_BUS_UNAVAILABLE' });
      }
      await deps.unsubscribeEvents(text(subscriptionId));
      return { ok: true };
    },
  },
  'ui.notify': {
    handler: ({ deps, caller, text }, message) => {
      deps.record('plugin.notify', text(message), caller() === 'ui' ? 'human' : 'agent');
      return { ok: true };
    },
  },
  'signal.publish': {
    handler: ({ deps, text }, channel, payload) => {
      deps.signal(text(channel), payload ?? null);
      return { ok: true };
    },
  },
};
