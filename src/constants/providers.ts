export interface ProviderTemplate { id: string; name: string; glyph: string; note: string; available: boolean; baseUrl: string; model: string }
export const PROVIDERS: ProviderTemplate[] = [
  {
    "id": "openai-compatible",
    "name": "OpenAI Compatible",
    "glyph": "OC",
    "note": "任意兼容端点",
    "available": true,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "deepseek",
    "name": "DeepSeek",
    "glyph": "DS",
    "note": "api.deepseek.com",
    "available": true,
    "baseUrl": "https://api.deepseek.com",
    "model": "deepseek-chat"
  },
  {
    "id": "openrouter",
    "name": "OpenRouter",
    "glyph": "OR",
    "note": "openrouter.ai/api/v1",
    "available": true,
    "baseUrl": "https://openrouter.ai/api/v1",
    "model": "deepseek/deepseek-chat"
  },
  {
    "id": "ollama",
    "name": "Ollama",
    "glyph": "OL",
    "note": "本地 localhost:11434/v1",
    "available": true,
    "baseUrl": "http://localhost:11434/v1",
    "model": "qwen2.5:7b"
  },
  {
    "id": "lmstudio",
    "name": "LM Studio",
    "glyph": "LM",
    "note": "本地 localhost:1234/v1",
    "available": true,
    "baseUrl": "http://localhost:1234/v1",
    "model": "local-model"
  },
  {
    "id": "openai",
    "name": "OpenAI",
    "glyph": "AI",
    "note": "api.openai.com/v1",
    "available": false,
    "baseUrl": "https://api.openai.com/v1",
    "model": ""
  },
  {
    "id": "openai-responses",
    "name": "OpenAI Responses",
    "glyph": "R",
    "note": "Responses API 适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "anthropic",
    "name": "Anthropic Compatible",
    "glyph": "AN",
    "note": "Messages API 适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "gemini",
    "name": "Gemini Compatible",
    "glyph": "GM",
    "note": "Gemini API 适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "kimi",
    "name": "Kimi",
    "glyph": "KM",
    "note": "Moonshot · 协议适配中",
    "available": false,
    "baseUrl": "https://api.moonshot.cn/v1",
    "model": ""
  },
  {
    "id": "minimax",
    "name": "MiniMax",
    "glyph": "MM",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "zhipu",
    "name": "Zhipu",
    "glyph": "ZP",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "xai",
    "name": "xAI",
    "glyph": "xA",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "groq",
    "name": "Groq",
    "glyph": "GQ",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "siliconflow",
    "name": "SiliconFlow",
    "glyph": "SF",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  },
  {
    "id": "nvidia",
    "name": "NVIDIA",
    "glyph": "NV",
    "note": "协议适配中",
    "available": false,
    "baseUrl": "",
    "model": ""
  }
];
export const DEFAULT_MODEL_PARAMS = { temperature: 0.85, top_p: 0.95, max_tokens: 1024, context: 8192, frequency_penalty: 0, presence_penalty: 0, stream: true };
