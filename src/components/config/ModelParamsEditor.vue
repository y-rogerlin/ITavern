<script setup lang="ts">
import { computed } from 'vue';
import type { ModelKind } from '../../types';
import { MODEL_KIND_META, type ModelField } from '../../constants/models';

const props = defineProps<{ kind: ModelKind; modelValue: Record<string, any>; override?: boolean; scope?: string }>();
const emit = defineEmits<{ 'update:modelValue': [value: Record<string, any>] }>();
const meta = computed(() => MODEL_KIND_META[props.kind]);
const fields = computed(() => meta.value.fields);

function raw(key: string) { return props.modelValue?.[key]; }
function textValue(f: ModelField): string {
  const v = raw(f.key);
  if (Array.isArray(v)) return v.join(', ');
  return v == null ? '' : String(v);
}
function boolValue(f: ModelField): string {
  const v = raw(f.key);
  return v === undefined || v === null ? '' : (v ? 'true' : 'false');
}
function has(key: string) { return props.modelValue && Object.prototype.hasOwnProperty.call(props.modelValue, key); }
function setKey(key: string, value: any) {
  const next = { ...(props.modelValue || {}) };
  if (value === undefined) delete next[key]; else next[key] = value;
  emit('update:modelValue', next);
}
function onText(f: ModelField, e: Event) {
  const el = e.target as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;
  const s = el.value;
  if (props.override && s.trim() === '' && f.type !== 'number') { setKey(f.key, undefined); return; }
  if (f.type === 'number') {
    if (s.trim() === '') { setKey(f.key, props.override ? undefined : (props.kind === 'chat' ? undefined : null)); return; }
    const n = Number(s); if (!Number.isFinite(n)) return;
    setKey(f.key, f.key === 'n' || f.key === 'top_n' || f.key === 'max_tokens' || f.key === 'context' || f.key === 'dimensions' || f.key === 'seed' ? Math.round(n) : n);
  } else if (f.key === 'stop') {
    const arr = s.split(/[,，\n]/).map((x) => x.trim()).filter(Boolean);
    if (props.override && !arr.length) setKey(f.key, undefined); else setKey(f.key, arr);
  } else setKey(f.key, s);
}
function onBool(f: ModelField, e: Event) {
  const s = (e.target as HTMLSelectElement).value;
  setKey(f.key, s === '' ? undefined : s === 'true');
}
</script>

<template>
  <div class="v-param-editor" :data-kind="kind">
    <template v-for="f in fields" :key="f.key">
      <label v-if="f.type === 'bool'" class="v-param-field v-param-bool" :title="f.hint || ''">
        <span>{{ f.label }}</span>
        <select v-if="override" class="select" :data-param-scope="scope" :data-param-kind="kind" :data-param-key="f.key" :value="boolValue(f)" @change="onBool(f, $event)">
          <option value="">跟随模型高级设置</option><option value="true">开启（覆盖）</option><option value="false">关闭（覆盖）</option>
        </select>
        <input v-else type="checkbox" :data-param-scope="scope" :data-param-kind="kind" :data-param-key="f.key" :checked="raw(f.key) === true" @change="setKey(f.key, ($event.target as HTMLInputElement).checked)" />
        <small v-if="f.hint">{{ f.hint }}</small>
      </label>
      <label v-else-if="f.type === 'select'" class="v-param-field" :title="f.hint || ''">
        <span>{{ f.label }}</span>
        <select class="select" :data-param-scope="scope" :data-param-kind="kind" :data-param-key="f.key" :value="textValue(f)" @change="onText(f, $event)">
          <option v-if="override" value="">跟随模型高级设置</option>
          <option v-for="o in f.options" :key="o.value" :value="o.value">{{ o.label }}</option>
        </select>
        <small v-if="f.hint">{{ f.hint }}</small>
      </label>
      <label v-else-if="f.type === 'textarea'" class="v-param-field v-param-wide" :title="f.hint || ''">
        <span>{{ f.label }}</span>
        <textarea class="textarea" rows="2" :data-param-scope="scope" :data-param-kind="kind" :data-param-key="f.key" :placeholder="override ? '留空跟随模型高级设置' : (f.placeholder || '')" :value="textValue(f)" @input="onText(f, $event)"></textarea>
        <small v-if="f.hint">{{ f.hint }}</small>
      </label>
      <label v-else class="v-param-field" :title="f.hint || ''">
        <span>{{ f.label }}</span>
        <input class="input mono" :type="f.type === 'number' ? 'number' : 'text'" :list="f.datalist ? 'params-dl-' + kind + '-' + f.key : undefined" :min="f.min" :max="f.max" :step="f.step" :data-param-scope="scope" :data-param-kind="kind" :data-param-key="f.key" :value="textValue(f)" :placeholder="override ? '跟随模型高级设置' : (f.placeholder || '')" @input="onText(f, $event)" />
        <datalist v-if="f.datalist" :id="'params-dl-' + kind + '-' + f.key"><option v-for="d in f.datalist" :key="d" :value="d"></option></datalist>
        <small v-if="f.hint">{{ f.hint }}</small>
      </label>
    </template>
    <div v-if="override && !Object.keys(modelValue || {}).length" class="foot-note v-param-inherit-note">当前预设未覆盖任何类型化参数，全部继承模型高级设置。</div>
    <div v-else-if="override && Object.keys(modelValue || {}).length" class="foot-note v-param-inherit-note">已覆盖：{{ Object.keys(modelValue).join('、') }}（同名字段优先于模型高级设置，其余继承模型）。</div>
    <div v-else class="foot-note v-param-inherit-note">{{ meta.invokeHint }}</div>
  </div>
</template>

<style scoped>
.v-param-editor { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 9px 12px; }
.v-param-field { display: flex; flex-direction: column; gap: 3px; min-width: 0; color: var(--text-2); font-size: 10.5px; }
.v-param-field > span { color: var(--text-3); font-size: 10px; }
.v-param-field .input, .v-param-field .select { height: 30px; font-size: 11px; }
.v-param-field small { color: var(--text-3); font-size: 9.3px; line-height: 1.45; }
.v-param-wide { grid-column: 1 / -1; }
.v-param-bool { display: grid; grid-template-columns: 1fr auto; align-items: center; gap: 4px 8px; padding: 6px 8px; border: 1px solid var(--line); background: var(--surface-canvas); }
.v-param-bool > span { color: var(--text-2); font-size: 10.5px; }
.v-param-bool input { accent-color: var(--accent); width: 15px; height: 15px; }
.v-param-bool small { grid-column: 1 / -1; }
.v-param-inherit-note { grid-column: 1 / -1; margin: 0; }
</style>
