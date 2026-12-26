import type { StagePerformanceSettings } from '../types';

export const STAGE_CHARACTER_FIELD_OPTIONS: { key: keyof StagePerformanceSettings['characterFields']; label: string; hint: string }[] = [
  { key: 'description', label: '角色描述', hint: '外貌、身份与背景' },
  { key: 'personality', label: '性格', hint: '行为倾向与说话方式' },
  { key: 'scenario', label: '角色处境', hint: '角色卡 scenario 字段' },
  { key: 'systemPrompt', label: '系统提示', hint: '角色卡自带 system prompt' },
  { key: 'postHistoryInstructions', label: '历史后指令', hint: '角色卡 PHI，必须遵守' },
  { key: 'mesExample', label: '对话示例', hint: 'mesExample，仅作语气参考' },
  { key: 'firstMes', label: '开场白', hint: 'first_mes，语气与开场参考' },
  { key: 'alternateGreetings', label: '备选开场白', hint: '最多带前 4 条，体积较大默认关闭' },
  { key: 'tags', label: '标签', hint: '角色卡 tags' },
  { key: 'creatorNotes', label: '创作者备注', hint: '仅作演绎参考，默认关闭' },
];

export const DEFAULT_STAGE_PERFORMANCE: StagePerformanceSettings = {
  characterFields: {
    description: true, personality: true, scenario: true, systemPrompt: true, postHistoryInstructions: true,
    mesExample: true, firstMes: true, alternateGreetings: false, tags: true, creatorNotes: false,
  },
  lore: {
    enabled: true, embeddedWorldbook: true, linkedBooks: true, globalBooks: true, triggerMode: 'triggered',
    maxEntries: 48, maxChars: 3600, maxEntryChars: 1200, scanRecentEvents: 8,
  },
};

export function cloneStagePerformance(raw?: Partial<StagePerformanceSettings> | null): StagePerformanceSettings {
  const base = structuredClone(DEFAULT_STAGE_PERFORMANCE);
  if (!raw || typeof raw !== 'object') return base;
  if (raw.characterFields && typeof raw.characterFields === 'object') base.characterFields = { ...base.characterFields, ...raw.characterFields };
  if (raw.lore && typeof raw.lore === 'object') base.lore = { ...base.lore, ...raw.lore };
  return base;
}

export const STAGE_LORE_SOURCES: { key: 'embeddedWorldbook' | 'linkedBooks' | 'globalBooks'; label: string; hint: string }[] = [
  { key: 'embeddedWorldbook', label: '角色卡内置世界书', hint: '导入角色卡时生成的「内嵌世界书」' },
  { key: 'linkedBooks', label: '角色关联世界书', hint: '在角色库/世界书绑定的其他书' },
  { key: 'globalBooks', label: '全局世界书', hint: '作用域为全局的启用条目' },
];
