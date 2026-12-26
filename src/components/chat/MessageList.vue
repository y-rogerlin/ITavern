<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { ComponentPublicInstance } from 'vue';
import { useSessionStore } from '../../stores/session';
import { useChatStore } from '../../stores/chat';
import { useVirtualList } from '../../composables/useVirtualList';
import MessageItem from './MessageItem.vue';

const session = useSessionStore();
const chat = useChatStore();
const scroller = ref<HTMLElement | null>(null);
const count = computed(() => session.messages.length);
const virtualizer = useVirtualList(count, scroller, 150, 6, (index) => session.messages[index]?.id ?? index);
const virtualItems = computed(() => virtualizer.value.getVirtualItems());
const totalSize = computed(() => virtualizer.value.getTotalSize());
let stickBottom = true;
let loadingOlderInProgress = false;

function measure(el: Element | ComponentPublicInstance | null) {
  if (el instanceof HTMLElement) virtualizer.value.measureElement(el);
}
function nearBottom() {
  const el = scroller.value;
  return !el || el.scrollHeight - el.scrollTop - el.clientHeight < 160;
}
const nextFrame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
/** Pin to the newest row and keep correcting while freshly mounted rows report their real heights. */
function settleBottom(tries = 0) {
  const el = scroller.value;
  if (!stickBottom || !el || !session.messages.length) return;
  virtualizer.value.scrollToIndex(session.messages.length - 1, { align: 'end' });
  el.scrollTop = el.scrollHeight;
  if (tries < 8) requestAnimationFrame(() => settleBottom(tries + 1));
}
function toBottom() { settleBottom(0); }
async function onScroll() {
  const el = scroller.value;
  if (!el) return;
  stickBottom = nearBottom();
  if (el.scrollTop > 180 || !session.hasMore || session.loadingOlder || loadingOlderInProgress) return;
  loadingOlderInProgress = true;
  const anchorId = session.messages[0]?.id;
  // Row 0 starts at virtual offset 0, so its viewport offset is deterministic even before Vue mounts the top rows.
  const anchorOffset = (parseFloat(getComputedStyle(el).paddingTop) || 0) - el.scrollTop;
  try {
    const added = await session.loadOlder();
    await nextTick();
    if (!added || scroller.value !== el || !anchorId) return;
    virtualizer.value.scrollToIndex(added, { align: 'start' });
    for (let i = 0; i < 14; i += 1) {
      await nextFrame();
      if (scroller.value !== el) return;
      const anchor = el.querySelector(`article[data-message-id="${anchorId}"]`) as HTMLElement | null;
      if (!anchor) { virtualizer.value.scrollToIndex(added, { align: 'start' }); continue; }
      const drift = (anchor.getBoundingClientRect().top - el.getBoundingClientRect().top) - anchorOffset;
      if (Math.abs(drift) < 0.75) break;
      el.scrollTop += drift;
    }
  } catch { /* toast comes from upper layer when manual; keep silent here */ }
  finally { loadingOlderInProgress = false; }
}
watch(() => session.activeId, async () => {
  stickBottom = true;
  await nextTick();
  toBottom();
});
watch([() => session.messages, () => session.messages.length], async ([next, nextLen], [prev, prevLen]) => {
  if (!nextLen) return;
  if (loadingOlderInProgress) return;
  const appendedOne = nextLen === prevLen + 1;
  if (stickBottom || appendedOne) {
    await nextTick(); stickBottom = true; toBottom();
  }
});
watch(() => session.messages.at(-1)?.candidates[session.messages.at(-1)?.activeSwipe || 0]?.length || 0, () => {
  if (stickBottom && scroller.value) scroller.value.scrollTop = scroller.value.scrollHeight;
});
onMounted(async () => { stickBottom = true; await nextTick(); toBottom(); });
onBeforeUnmount(() => { loadingOlderInProgress = false; });
</script>

<template>
  <div class="v-msg-list-wrap">
    <div ref="scroller" class="v-messages-scroller" @scroll.passive="onScroll">
      <div v-if="session.messages.length" class="v-virtual-canvas" :style="{ height: totalSize + 'px' }">
        <div
          v-for="vi in virtualItems"
          :key="session.messages[vi.index].id"
          :ref="(el) => measure(el)"
          class="v-vrow"
          :data-index="vi.index"
          :style="{ transform: `translateY(${vi.start}px)` }"
        >
          <div class="v-message-column">
            <MessageItem :message="session.messages[vi.index]" />
          </div>
        </div>
      </div>
      <div v-else-if="!session.loading" class="empty-block tall">
        <strong>这个会话还没有消息</strong>
        <p>发送第一条消息，或回到角色分支从开场白重新开始。</p>
      </div>
      <div v-if="session.loading && !session.messages.length" class="empty-block tall"><span>正在读取消息…</span></div>
    </div>
    <div v-if="session.loadingOlder || loadingOlderInProgress" class="v-load-older">正在加载更早的消息…</div>
    <div v-else-if="session.hasMore && session.messages.length" class="v-load-hint">向上滚动加载更早消息 · 已加载 {{ virtualItems.length }} / 显示 {{ session.messages.length }} · 会话共 {{ session.total }} 条</div>
  </div>
</template>
