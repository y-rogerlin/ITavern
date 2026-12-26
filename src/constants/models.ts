import type { ModelKind } from '../types';

export interface ModelField {
  key: string;
  label: string;
  type: 'number' | 'text' | 'select' | 'bool' | 'textarea';
  min?: number; max?: number; step?: number; options?: { value: string; label: string }[]; placeholder?: string; hint?: string; datalist?: string[];
}
export interface ModelKindMeta { id: ModelKind; label: string; glyph: string; note: string; defaults: Record<string, any>; fields: ModelField[]; invokeHint: string; }

const opt = (values: [string, string][]) => values.map(([value, label]) => ({ value, label }));
const num = (key: string, label: string, min: number, max: number, step: number, hint = ''): ModelField => ({ key, label, type: 'number', min, max, step, hint });
const txt = (key: string, label: string, placeholder = '', hint = ''): ModelField => ({ key, label, type: 'text', placeholder, hint });
const area = (key: string, label: string, placeholder = '', hint = ''): ModelField => ({ key, label, type: 'textarea', placeholder, hint });
const sel = (key: string, label: string, options: [string, string][], hint = ''): ModelField => ({ key, label, type: 'select', options: opt(options), hint });
const bool = (key: string, label: string, hint = ''): ModelField => ({ key, label, type: 'bool', hint });

export const MODEL_KINDS: ModelKind[] = ['chat', 'embedding', 'image', 'rerank', 'stt', 'tts'];

export const MODEL_KIND_META: Record<ModelKind, ModelKindMeta> = {
  chat: {
    id: 'chat', label: '对话模型', glyph: '话', note: 'Chat Completions：对话与演出共用，采样参数可被预设覆盖',
    defaults: { temperature: 0.85, top_p: 0.95, max_tokens: 1024, context: 8192, frequency_penalty: 0, presence_penalty: 0, stream: true, stop: [] },
    fields: [
      num('temperature', 'temperature', 0, 2, 0.05, '采样温度；预设提供时覆盖此处'),
      num('top_p', 'top_p', 0, 1, 0.01, '核采样'),
      num('max_tokens', 'max_tokens', 1, 131072, 1, '单次回复最大生成 token；预设可覆盖'),
      num('context', 'context（上下文预算）', 256, 4000000, 1000, '经典对话历史预算；预设可覆盖'),
      num('frequency_penalty', 'frequency_penalty', -2, 2, 0.05),
      num('presence_penalty', 'presence_penalty', -2, 2, 0.05),
      bool('stream', 'stream 流式输出', '对话与演出请求仍会按需要启用流式传输'),
      txt('stop', 'stop 停止词', '用逗号分隔，例如：\n\n用户:', '多个停止词以英文逗号分隔；留空表示不设置'),
    ],
    invokeHint: '在「配置」页选中已保存的对话配置即可用于对话与演出；这里可测试连接与模型列表。',
  },
  embedding: {
    id: 'embedding', label: '嵌入模型', glyph: '嵌', note: 'Embeddings：文本转向量，用于语义检索/记忆索引',
    defaults: { encoding_format: 'float', dimensions: null, user: '' },
    fields: [
      sel('encoding_format', '向量编码格式 encoding_format', [['float', 'float（浮点数组）'], ['base64', 'base64']]),
      { ...num('dimensions', 'dimensions 维度（留空=模型默认）', 1, 65536, 1), placeholder: '跟随模型' },
      txt('user', 'user 终端用户标识', '可选，用于上游滥用监控'),
    ],
    invokeHint: '试调用：输入文本 → 返回向量（展示前几维与维度统计）。',
  },
  image: {
    id: 'image', label: '图像生成', glyph: '图', note: 'Images Generations：不同生图模型有各自的格式/尺寸/质量参数',
    defaults: { n: 1, size: '1024x1024', quality: '', style: '', response_format: 'b64_json', output_format: 'png', background: '', moderation: '', seed: null, negative_prompt: '' },
    fields: [
      num('n', '生成数量 n', 1, 10, 1),
      { ...txt('size', '尺寸 size', '例如 1024x1024 / 1024x1792 / 512x512', 'OpenAI 兼容尺寸；其他模型可在自定义参数传 image_size 等'), datalist: ['1024x1024', '1024x1792', '1792x1024', '512x512', '768x768', 'auto'] } as ModelField,
      sel('quality', '质量 quality', [['', '跟随模型默认'], ['auto', 'auto'], ['standard', 'standard'], ['hd', 'hd'], ['low', 'low'], ['medium', 'medium'], ['high', 'high']]),
      sel('style', '风格 style（DALL·E 类）', [['', '跟随模型默认'], ['vivid', 'vivid'], ['natural', 'natural']]),
      sel('response_format', '返回格式 response_format', [['b64_json', 'b64_json（内嵌 Base64）'], ['url', 'url（临时链接）']], 'DALL·E/gpt-image 兼容；部分新模型只接受 b64_json'),
      sel('output_format', '图片文件格式 output_format', [['', '跟随模型默认'], ['png', 'PNG'], ['jpeg', 'JPEG'], ['webp', 'WebP']], '生图文件格式；并不是所有兼容接口都支持，返回时会按该格式显示'),
      sel('background', '背景 background', [['', '跟随模型默认'], ['auto', 'auto'], ['transparent', 'transparent 透明'], ['opaque', 'opaque 不透明']]),
      sel('moderation', '审核 moderation', [['', '跟随模型默认'], ['auto', 'auto'], ['low', 'low']]),
      { ...num('seed', 'seed 随机种子（留空=随机）', 0, 2147483647, 1), placeholder: '随机' },
      area('negative_prompt', '负向提示词 negative_prompt', '不希望出现的内容（需要上游支持）'),
    ],
    invokeHint: '试调用：输入提示词 → 返回图片预览；支持 b64_json 或 URL 结果，按 output_format 识别图片格式。',
  },
  rerank: {
    id: 'rerank', label: '重排序模型', glyph: '排', note: 'Rerank：按查询与文档的相关度重新排序，可配合混合检索',
    defaults: { top_n: 4, return_documents: false },
    fields: [num('top_n', 'top_n 返回条数', 1, 100, 1), bool('return_documents', 'return_documents 返回文档', '部分供应商返回原文用于对齐')],
    invokeHint: '试调用：输入查询与多行候选文档 → 返回带相关度分数的排序结果。',
  },
  stt: {
    id: 'stt', label: '语音转文字', glyph: '听', note: 'Audio Transcriptions：上传音频文件，返回文字/字幕分段',
    defaults: { language: '', prompt: '', response_format: 'json', temperature: null },
    fields: [
      txt('language', '语言 language', '跟随自动识别或填 zh / en 等'),
      sel('response_format', '返回格式 response_format', [['json', 'json'], ['text', 'text'], ['srt', 'srt 字幕'], ['verbose_json', 'verbose_json（含分段）'], ['vtt', 'vtt 字幕']]),
      { ...num('temperature', 'temperature（留空=默认）', 0, 1, 0.1), placeholder: '跟随模型' },
      area('prompt', '上下文提示 prompt', '提供专有名词或语境提示'),
    ],
    invokeHint: '试调用：选择音频文件（≤24MB）→ 返回识别文字；本机浏览器读取 Base64 后由后端转发 multipart。',
  },
  tts: {
    id: 'tts', label: '文字转语音', glyph: '读', note: 'Audio Speech：文本转音频，可选音色、格式、语速',
    defaults: { voice: 'alloy', response_format: 'mp3', speed: 1.0, instructions: '' },
    fields: [
      txt('voice', '音色 voice', 'alloy / nova / shimmer 或供应商自定义音色'),
      sel('response_format', '音频格式 response_format', [['mp3', 'MP3'], ['opus', 'Opus'], ['aac', 'AAC'], ['flac', 'FLAC'], ['wav', 'WAV'], ['pcm', 'PCM']]),
      num('speed', '语速 speed', 0.25, 4, 0.05),
      area('instructions', '语气指令 instructions', '例如：平静、克制、略带疲惫（需要模型支持）'),
    ],
    invokeHint: '试调用：输入文本 → 播放返回音频（展示格式、字节数与延迟）。',
  },
};

export const DEFAULT_CHAT_PARAMS = MODEL_KIND_META.chat.defaults;
export function emptyModelDefaults(kind: ModelKind): Record<string, any> {
  // Only explicitly meaningful values are stored; backend fills protocol defaults at resolution time.
  return structuredClone(MODEL_KIND_META[kind].defaults);
}
export function header(auth: boolean) { return auth ? 'Authorization: Bearer <API Key>' : ''; }
