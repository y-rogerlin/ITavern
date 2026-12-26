import { defineStore } from 'pinia';
import { ref } from 'vue';

export const useToastStore = defineStore('toast', () => {
  const text = ref('');
  const kind = ref<'info' | 'ok' | 'error'>('info');
  const actionLabel = ref('');
  const action = ref<(() => void | Promise<void>) | null>(null);
  let timer: ReturnType<typeof setTimeout> | null = null;
  function clear() {
    if (timer) clearTimeout(timer);
    timer = null; text.value = ''; actionLabel.value = ''; action.value = null;
  }
  function notify(message: string, opts: { kind?: 'info' | 'ok' | 'error'; actionLabel?: string; action?: () => void | Promise<void>; ms?: number } = {}) {
    clear();
    text.value = message; kind.value = opts.kind || 'info'; actionLabel.value = opts.actionLabel || ''; action.value = opts.action || null;
    timer = setTimeout(clear, opts.ms ?? (opts.action ? 9000 : 4500));
  }
  async function runAction() {
    const fn = action.value; clear(); if (fn) await fn();
  }
  return { text, kind, actionLabel, action, clear, notify, runAction };
});
