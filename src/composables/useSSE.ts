import { ref } from 'vue';
import { streamChat, type SSEHandlers } from '../services/api';

/** Minimal per-request SSE handle; requests are independently abortable. */
export function useSSE() {
  const active = ref(false);
  let controller: AbortController | null = null;
  async function start(payload: unknown, handlers: SSEHandlers) {
    controller = new AbortController();
    active.value = true;
    try { await streamChat(payload, handlers, controller.signal); }
    finally { active.value = false; controller = null; }
  }
  function abort() { controller?.abort(); }
  return { active, start, abort };
}
