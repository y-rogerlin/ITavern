<script setup lang="ts">
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue';

defineProps<{ text: string }>();
const open = ref(false);
const pinned = ref(false);
const root = ref<HTMLElement | null>(null);
const button = ref<HTMLButtonElement | null>(null);
const pop = ref<HTMLElement | null>(null);
const placement = ref<Record<string, string>>({});

async function place() {
  await nextTick();
  const anchor = button.value?.getBoundingClientRect();
  if (!anchor) return;
  const width = Math.min(300, window.innerWidth - 24);
  const left = Math.max(12, Math.min(anchor.left - 8, window.innerWidth - width - 12));
  let top = anchor.bottom + 7;
  const height = pop.value?.offsetHeight || 0;
  if (top + height > window.innerHeight - 12 && anchor.top - height - 7 >= 12) top = anchor.top - height - 7;
  placement.value = { width: `${width}px`, left: `${Math.round(left)}px`, top: `${Math.round(top)}px` };
}
function show() { open.value = true; }
function hide() { if (!pinned.value) open.value = false; }
function toggle() { pinned.value = !pinned.value; open.value = pinned.value; }
function outside(event: PointerEvent) { if (!root.value?.contains(event.target as Node) && !pop.value?.contains(event.target as Node)) { pinned.value = false; open.value = false; } }
function escape(event: KeyboardEvent) { if (event.key === 'Escape' && open.value) { event.preventDefault(); event.stopPropagation(); pinned.value = false; open.value = false; } }
function reposition() { if (open.value) void place(); }
watch(open, (value) => { if (value) void place(); });
onMounted(() => { document.addEventListener('pointerdown', outside); document.addEventListener('keydown', escape); window.addEventListener('resize', reposition); window.addEventListener('scroll', reposition, true); });
onBeforeUnmount(() => { document.removeEventListener('pointerdown', outside); document.removeEventListener('keydown', escape); window.removeEventListener('resize', reposition); window.removeEventListener('scroll', reposition, true); });
</script>

<template>
  <span ref="root" class="help-tip" @mouseenter="show" @mouseleave="hide" @focusin="show" @focusout="hide">
    <button ref="button" type="button" class="help-tip-btn" aria-label="查看说明" :aria-expanded="open" @click.stop="toggle">?</button>
    <Teleport to="body">
      <span v-if="open" ref="pop" class="help-tip-pop" role="tooltip" :style="placement">{{ text }}</span>
    </Teleport>
  </span>
</template>

<style>
.help-tip{position:relative;display:inline-flex;align-items:center;vertical-align:middle;margin-left:6px;flex:none}
.help-tip-btn{display:inline-grid;place-items:center;width:17px;height:17px;padding:0;border:1px solid var(--line-2);border-radius:50%;background:transparent;color:var(--text-3);font:600 10px/1 var(--font-sans,sans-serif);cursor:help}
.help-tip-btn:hover,.help-tip-btn[aria-expanded="true"]{color:var(--text);border-color:var(--accent);background:var(--surface-raised)}
.help-tip-btn:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.help-tip-pop{position:fixed;z-index:3000;display:block;max-width:calc(100vw - 24px);padding:9px 11px;border:1px solid var(--line-2);border-radius:8px;background:var(--surface-raised,#242321);color:var(--text-2);font:400 12px/1.6 var(--font-sans,sans-serif);letter-spacing:0;text-align:left;white-space:normal;box-shadow:0 8px 24px rgba(0,0,0,.36);pointer-events:none;box-sizing:border-box}
</style>
