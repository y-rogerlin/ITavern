import { computed, unref } from 'vue';
import type { ComputedRef, Ref } from 'vue';
import { useVirtualizer } from '@tanstack/vue-virtual';

/** TanStack Vue Virtual wrapper. Dynamic row heights are measured by the virtualizer. */
export function useVirtualList(count: ComputedRef<number> | Ref<number>, scrollRef: Ref<HTMLElement | null>, estimateSize = 140, overscan = 6, keyOf?: (index: number) => string | number) {
  return useVirtualizer(computed(() => ({
    count: unref(count),
    getScrollElement: () => unref(scrollRef),
    estimateSize: () => estimateSize,
    overscan,
    // Stable keys keep cached row measurements attached to the same message when older pages are prepended.
    getItemKey: (index: number) => (keyOf ? keyOf(index) : index),
  })));
}
