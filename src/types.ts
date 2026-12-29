export type ViewId = 'chat' | 'stage' | 'compat' | 'plugins' | 'library' | 'import' | 'worldbook' | 'config' | 'memory' | 'appearance';
export type ModelKind = 'chat' | 'embedding' | 'image' | 'rerank' | 'stt' | 'tts';
export type JsonBag = Record<string, any>;
export interface ModelConfig { id: string; name: string; modelId: string; presetId: string; kind: ModelKind; isDefault: boolean; note: string; createdAt?: string; updatedAt?: string; valid: boolean; error: string; modelName?: string; modelModel?: string; presetName?: string; resolved?: any; removedConfigs?: any[]; }

export interface CharacterSource { file?: string; format?: string; size?: string; rawFileId?: string; [k: string]: unknown }
export interface Character {
  id: string; name: string; author: string; version: string; description: string; personality: string; scenario: string;
  firstMes: string; alternateGreetings: string[]; mesExample: string; systemPrompt: string; postHistoryInstructions: string;
  creatorNotes: string; tags: string[]; favorite: boolean; avatar: string; previewText: string; glyph: string; tone: string;
  replies: string[]; bookIds: string[]; stageActor?: boolean; source: CharacterSource; extensions: Record<string, unknown>; createdAt: string; updatedAt: string;
}
export interface WorldEntry { id: string; title: string; enabled: boolean; strategy: string; keywords: string[]; content: string; position: string; probability: number; order: number; entityKind?: 'auto' | 'character' | 'other'; isCharacter?: boolean; }
export interface Book { id: string; name: string; scopeKey: string; linkedCharId: string | null; updatedAt: string; entries: WorldEntry[]; }
export interface Prompt { id?: string; name: string; role: string; enabled: boolean; position: string; depth: number | null; triggers: string[]; content: string; special?: boolean; marker?: boolean; identifier?: string; rawRole?: string; }
export interface PresetParams { temperature?: number; top_p?: number; max_tokens?: number; context?: number; frequency_penalty?: number; presence_penalty?: number; stream?: boolean; stop?: string[]; }
export interface Preset { id: string; name: string; mode: string; kind?: ModelKind; isDefault: boolean; params: Record<string, any>; extraParams?: JsonBag; extraHeaders?: Record<string, string>; savedAt?: string; dirty?: boolean; createdAt?: string; updatedAt?: string; prompts: Prompt[]; promptCount?: number; }
export interface MemorySource { id: string; name: string; type: string; scopeKey: string; characterId?: string | null; sessionId?: string | null; status: string; progress: number; rawFileId?: string | null; chunkCount: number; createdAt?: string; updatedAt?: string; content?: string; chunks?: MemoryChunk[]; }
export interface MemoryChunk { id: string; no: number; indexed: boolean; content: string; }
export interface MemoryHit { id: string; sourceId: string; sourceName: string; scopeKey: string; no: number; content: string; score: number; keyword: number; vector: number; }
export interface Usage { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number; input_tokens?: number; output_tokens?: number; prompt_tokens_details?: { cached_tokens?: number }; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number }
export interface Message { id: string; sequence: number; role: 'user' | 'assistant' | 'system'; candidates: string[]; activeSwipe: number; included: boolean; usage?: Usage | null; stopped?: boolean; meta?: Record<string, unknown>; createdAt?: string; updatedAt?: string; streaming?: boolean; }
export interface SessionPalette { accent: string; canvas: string; panel: string; text: string; source?: string; key?: string; }
export interface SessionAppearance { kind?: string; background?: string; custom?: string; customBg?: string; dim?: number; palette?: SessionPalette | null; }
export interface Session { id: string; charId: string | null; title: string; preview: string; pinned: boolean; presetId?: string | null; configId?: string | null; directProviderId?: string | null; appearance?: SessionAppearance | null; memorySourceId?: string | null; messageCount: number; createdAt?: string; updatedAt?: string; }
export interface Provider { id: string; name: string; template: string; kind?: ModelKind; baseUrl: string; apiKey: string; model: string; timeout: number; proxy: string; defaults?: Record<string, any>; extraParams?: JsonBag; extraHeaders?: Record<string, string>; connected?: boolean; createdAt?: string; updatedAt?: string; removedConfigs?: any[]; }
export interface CustomTheme { accent: string; canvas: string; panel: string; text: string; }
export interface UiBgPrefs { kind: string; custom: string; dim: number; opacity: number; blur: number; glass: number; paletteSynced?: boolean; }
export interface ConversationBgPrefs { kind: string; custom: string; dim: number; }
export interface SettingsPrefs { msgSize: number; msgLeading: number; jsonRender?: boolean; htmlRender?: boolean; replyOptions?: boolean; theme: string; customTheme: CustomTheme; uiBg: UiBgPrefs; conversationBg: ConversationBgPrefs; }
export interface MemoryConfig { threshold: number; topK: number; scope: { chat: boolean; character: boolean; global: boolean }; }
export type StageRole = 'director' | 'world' | 'character' | 'narrator';
export interface StageRoleRoute { configId: string | null; }
export interface StageCharacterFields { description: boolean; personality: boolean; scenario: boolean; systemPrompt: boolean; postHistoryInstructions: boolean; mesExample: boolean; firstMes: boolean; alternateGreetings: boolean; tags: boolean; creatorNotes: boolean; }
export interface StageLoreSettings { enabled: boolean; embeddedWorldbook: boolean; linkedBooks: boolean; globalBooks: boolean; triggerMode: 'triggered' | 'all'; maxEntries: number; maxChars: number; maxEntryChars: number; scanRecentEvents: number; }
export interface StagePerformanceSettings { characterFields: StageCharacterFields; lore: StageLoreSettings; }
export interface StageRuntimeSettings { autoPlay: boolean; maxAutoBeats: number; pauseOnLeave: boolean; maxCallsPerBeat: number; decisionRetries: number; maxBeatsPerSession: number; maxTokensPerSession: number; recentEvents: number; snapshotEvery: number; engine?: 'card' | 'legacy' | 'world'; maxCharactersPerTick?: number; maxTokensPerBeat?: number; globalMaxConcurrentCalls?: number; characterCooldownSeconds?: number; directorEveryTicks?: number; directorMaxInterventions?: number; proposalTimeout?: number; narratorFallback?: boolean; }
export interface StageSettings { enabled: boolean; roleRoutes: Record<StageRole, StageRoleRoute>; runtime: StageRuntimeSettings; memory: { topK: number; threshold: number; embeddingConfigId?: string | null; rerankConfigId?: string | null }; media?: { imageConfigId: string | null; ttsConfigId: string | null; sttConfigId: string | null; autoIllustrate: boolean; autoNarrate: boolean; voiceMap: Record<string, string> }; performance: StagePerformanceSettings; }
export interface AppSettingsRoot { settings: SettingsPrefs; appearanceScope: { scope: string; convId: string | null }; activeProviderId: string | null; connectionEnabled: boolean; activeConfigId?: string | null; configs?: { selectedId: string | null; defaultId: string | null }; memory: MemoryConfig; presets: { selectedId: string | null; defaultId: string | null }; worldbooks: { selectedBookId: string | null }; characters: { selectedId: string | null }; stage?: StageSettings; }

export interface StageCastCard { id: string; name: string; glyph: string; tone: string; avatar?: string; description?: string; personality?: string; scenario?: string; systemPrompt?: string; postHistoryInstructions?: string; firstMes?: string; mesExample?: string; tags?: string[]; [k: string]: unknown; }
export interface StageCastState { id: string; name: string; glyph: string; tone: string; avatar?: string; location: string; emotion: string; expression: string; goal: string; lastAction: string; active: boolean; updatedSeq: number; }
export interface StageScene { id: string; title: string; location: string; timeLabel: string; description: string; }
export interface StageUsage { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens: number; }
export interface StageLoreEntry { bookId: string; bookName: string; title: string; content: string; keywords?: string[]; strategy?: string; position?: string; source?: 'embedded' | 'linked' | 'global' | string; ownerCharacterId?: string | null; probability?: number; order?: number; }
export interface StageResolvedRoute { configId: string; configName?: string; providerId: string; model: string; presetId: string; presetName: string; temperature: number; topP?: number; maxTokens: number; frequencyPenalty?: number; presencePenalty?: number; timeout: number; stop?: string[]; params?: Record<string, any>; extraParams?: JsonBag; extraHeaders?: Record<string, string>; }
export interface StageConfig extends StageSettings { protocol: string; cast: StageCastCard[]; lore: StageLoreEntry[]; resolvedRoutes?: Partial<Record<StageRole, StageResolvedRoute>>; player: { name: string; description: string }; locations: string[]; }
export interface StageState { protocol: string; sessionId: string; status: StageStatus; tick: number; headSeq: number; sceneId: string; scene: StageScene; world: { location: string; timeLabel: string; locations: string[] }; player: { name: string }; cast: StageCastState[]; turn: { rotation: number }; autoBeats: number; beatCount: number; usage: StageUsage; error: string; budget?: { maxAutoBeats: number; maxBeatsPerSession: number; maxTokensPerSession: number }; }
export type StageStatus = 'waiting_player' | 'running' | 'paused' | 'exhausted' | 'error' | 'ended' | string;
export interface StageSessionSummary { id: string; title: string; status: StageStatus; headSeq: number; worldTick: number; sceneId?: string | null; error: string; cast: { id: string; name: string }[]; scene?: StageScene | null; usage: { tokens: number; calls: number }; playerName?: string; createdAt?: string; updatedAt?: string; }
export interface StageSessionDetail { id: string; title: string; status: StageStatus; headSeq: number; worldTick: number; sceneId?: string | null; config: StageConfig; state: StageState; error: string; createdAt?: string; updatedAt?: string; }
export interface StageEvent { kind: 'event'; protocol: string; eventId: string; sessionId: string; seq: number; type: string; actorId?: string; sceneId?: string | null; worldTick?: number; visibility?: string; payload: any; causationId?: string | null; correlationId?: string | null; createdAt?: string; }
export interface StageTransient { kind: 'transient'; protocol?: string; type: string; sessionId: string; createdAt?: string; payload: any; }
export interface StageDraft { beatId: string; actorId: string; actorName: string; actorGlyph?: string; actorTone?: string; intent?: string; emotion?: string; emotionLabel?: string; action?: string; dialogue?: string; target?: string; tick?: number; text: string; }
export interface StageModelCall { id: string; beatId?: string | null; role: string; actorId?: string; providerId?: string | null; model: string; status: string; attempt: number; promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens: number; latencyMs: number; error: string; responseExcerpt?: string; createdAt?: string; }
export interface StageCommand { commandId: string; sessionId: string; type: string; payload: any; status: string; acceptedSeq?: number | null; error: string; createdAt?: string; updatedAt?: string; }
export interface ImportLog { id: number; filename: string; kind: string; status: string; detail: string; createdAt: string; }
export interface ImportRow { id: string; name: string; fileId?: string; type?: string; format?: string; size?: string; status: string; selected?: boolean; summary?: string; warnings?: string[]; previewText?: string; previewLabel?: string; avatar?: string; hasAvatar?: boolean; glyph?: string; tone?: string; target?: string; fields?: string; mapped?: number; unknown?: number; unknownNames?: string[]; reviewKind?: string; mappingRows?: any[]; [k: string]: any; }
export interface Stats { characters: number; sessions: number; messages: number; books: number; presets: number; memory: number; providers: number; }
export interface Bootstrap {
  settings: AppSettingsRoot; characters: Character[]; books: Book[]; presets: Preset[]; configs?: ModelConfig[]; memory: MemorySource[]; sessions: Session[]; providers: Provider[];
  importLog: ImportLog[]; stats: Stats; version?: string; authRequired?: boolean; lite?: boolean; deferred?: string[];
}
/** Lightweight startup snapshot: character/preset summaries and sessions without heavy catalogs. */
export interface BootstrapLite {
  lite: true; version?: string; authRequired?: boolean; deferred?: string[];
  settings: AppSettingsRoot; providers: Provider[]; configs: ModelConfig[];
  characters: Partial<Character>[]; presets: Partial<Preset>[]; sessions: Partial<Session>[];
  stats?: Stats;
}
export interface BootstrapProgressStageEvent {
  type: 'stage'; stage: string; status?: string; index?: number; totalStages?: number; completedStages?: number;
  percent?: number; items?: number; totalItems?: number; bytes?: number; totalBytes?: number; elapsedMs?: number;
  data?: Record<string, unknown>; payload?: BootstrapLite;
}
export interface BootstrapProgressErrorEvent { type: 'error'; stage?: string; status?: 'error'; code?: string; error: string; elapsedMs?: number; }
export type BootstrapProgressEvent = BootstrapProgressStageEvent | BootstrapProgressErrorEvent | Bootstrap | BootstrapLite;
export interface ContextBlock { id: string; kind: string; label: string; tokens: number; preview: string; }
export interface ContextData { sessionId: string; messages: { role: string; content: string }[]; blocks: ContextBlock[]; total: number; window: number; usedHistory: number; includedMessages: number; omittedMessages: number; memoryHits: MemoryHit[]; presetId?: string | null; presetParams: Record<string, any>; configId?: string | null; configName?: string | null; modelSource?: 'config' | 'direct' | 'global' | null; directProviderId?: string | null; resolvedConfig?: any; effectiveParams?: Record<string, any>; }
export interface BootstrapLike { loaded: boolean }
