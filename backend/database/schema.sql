PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  data_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS characters (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  version TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  personality TEXT NOT NULL DEFAULT '',
  scenario TEXT NOT NULL DEFAULT '',
  first_mes TEXT NOT NULL DEFAULT '',
  alternate_greetings TEXT NOT NULL DEFAULT '[]',
  mes_example TEXT NOT NULL DEFAULT '',
  system_prompt TEXT NOT NULL DEFAULT '',
  post_history_instructions TEXT NOT NULL DEFAULT '',
  creator_notes TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  favorite INTEGER NOT NULL DEFAULT 0,
  avatar TEXT NOT NULL DEFAULT '',
  preview_text TEXT NOT NULL DEFAULT '',
  glyph TEXT NOT NULL DEFAULT '角',
  tone TEXT NOT NULL DEFAULT 'paper',
  replies_json TEXT NOT NULL DEFAULT '[]',
  stage_actor INTEGER NOT NULL DEFAULT 0,
  source_json TEXT NOT NULL DEFAULT '{}',
  raw_json TEXT NOT NULL DEFAULT '{}',
  extensions_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS books (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  scope_key TEXT NOT NULL DEFAULT 'global',
  linked_char_id TEXT,
  updated_at TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS character_books (
  character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  PRIMARY KEY (character_id, book_id)
);
CREATE INDEX IF NOT EXISTS idx_character_books_book ON character_books(book_id);

CREATE TABLE IF NOT EXISTS world_entries (
  id TEXT PRIMARY KEY,
  book_id TEXT NOT NULL REFERENCES books(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  strategy TEXT NOT NULL DEFAULT '关键词',
  keywords_json TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL DEFAULT '',
  position TEXT NOT NULL DEFAULT '角色定义后',
  probability INTEGER NOT NULL DEFAULT 100,
  entity_kind TEXT NOT NULL DEFAULT '',
  idx INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_world_entries_book ON world_entries(book_id, idx);

CREATE TABLE IF NOT EXISTS presets (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  mode TEXT NOT NULL DEFAULT 'Chat Completion',
  is_default INTEGER NOT NULL DEFAULT 0,
  params_json TEXT NOT NULL DEFAULT '{}',
  saved_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY,
  preset_id TEXT NOT NULL REFERENCES presets(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'system',
  enabled INTEGER NOT NULL DEFAULT 1,
  position TEXT NOT NULL DEFAULT '相对',
  depth INTEGER,
  triggers_json TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL DEFAULT '',
  special INTEGER NOT NULL DEFAULT 0,
  marker INTEGER NOT NULL DEFAULT 0,
  identifier TEXT NOT NULL DEFAULT '',
  raw_role TEXT NOT NULL DEFAULT 'system',
  idx INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_prompts_preset ON prompts(preset_id, idx);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  character_id TEXT REFERENCES characters(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '新会话',
  title_locked INTEGER NOT NULL DEFAULT 0,
  preview TEXT NOT NULL DEFAULT '',
  pinned INTEGER NOT NULL DEFAULT 0,
  preset_id TEXT,
  config_id TEXT,
  direct_provider_id TEXT REFERENCES providers(id) ON DELETE SET NULL,
  appearance_json TEXT,
  memory_source_id TEXT,
  next_sequence INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_character ON sessions(character_id);
CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(pinned DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL,
  id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user','assistant','system')),
  candidates_json TEXT NOT NULL DEFAULT '[""]',
  active_swipe INTEGER NOT NULL DEFAULT 0,
  included INTEGER NOT NULL DEFAULT 1,
  usage_json TEXT,
  stopped INTEGER NOT NULL DEFAULT 0,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, sequence),
  UNIQUE (session_id, id)
);
CREATE INDEX IF NOT EXISTS idx_messages_session_seq ON messages(session_id, sequence);
CREATE INDEX IF NOT EXISTS idx_messages_session_included ON messages(session_id, included, sequence);

CREATE TABLE IF NOT EXISTS session_summaries (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  covered_through INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_summaries_session ON session_summaries(session_id, covered_through);

CREATE TABLE IF NOT EXISTS memory_sources (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT '笔记',
  scope_key TEXT NOT NULL DEFAULT 'global',
  character_id TEXT,
  session_id TEXT,
  status TEXT NOT NULL DEFAULT '已索引',
  progress INTEGER NOT NULL DEFAULT 100,
  raw_file_id TEXT,
  content TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_sources_scope ON memory_sources(scope_key, character_id, session_id);

CREATE TABLE IF NOT EXISTS memory_chunks (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES memory_sources(id) ON DELETE CASCADE,
  no INTEGER NOT NULL DEFAULT 1,
  content TEXT NOT NULL DEFAULT '',
  indexed INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_memory_chunks_source ON memory_chunks(source_id, no);
CREATE INDEX IF NOT EXISTS idx_memory_chunks_indexed ON memory_chunks(indexed);

CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT 'openai-compatible',
  base_url TEXT NOT NULL DEFAULT '',
  api_key TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  timeout INTEGER NOT NULL DEFAULT 120,
  proxy TEXT NOT NULL DEFAULT '',
  defaults_json TEXT NOT NULL DEFAULT '{}',
  connected INTEGER NOT NULL DEFAULT 0,
  kind TEXT NOT NULL DEFAULT 'chat',
  extra_params_json TEXT NOT NULL DEFAULT '{}',
  extra_headers_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS configs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  model_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,
  preset_id TEXT NOT NULL REFERENCES presets(id) ON DELETE CASCADE,
  is_default INTEGER NOT NULL DEFAULT 0,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (model_id, preset_id)
);
CREATE INDEX IF NOT EXISTS idx_configs_model ON configs(model_id);
CREATE INDEX IF NOT EXISTS idx_configs_preset ON configs(preset_id);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  sha256 TEXT NOT NULL,
  filename TEXT NOT NULL,
  size INTEGER NOT NULL,
  mime TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS import_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_imports (
  id TEXT PRIMARY KEY,
  row_json TEXT NOT NULL,
  payload_json TEXT,
  filename TEXT NOT NULL,
  file_id TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS chat_model_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT,
  mode TEXT NOT NULL DEFAULT 'chat',
  config_id TEXT,
  config_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  provider_id TEXT,
  provider_name TEXT NOT NULL DEFAULT '',
  preset_id TEXT,
  preset_name TEXT NOT NULL DEFAULT '',
  stream INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'running',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  first_token_ms INTEGER,
  latency_ms INTEGER,
  output_chars INTEGER NOT NULL DEFAULT 0,
  error_message TEXT NOT NULL DEFAULT '',
  started_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_calls_session_started ON chat_model_calls(session_id, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_calls_session_status ON chat_model_calls(session_id, status);

CREATE TABLE IF NOT EXISTS chat_media_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  config_id TEXT,
  config_name TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  prompt TEXT NOT NULL DEFAULT '',
  params_json TEXT NOT NULL DEFAULT '{}',
  input_audio BLOB,
  input_mime TEXT NOT NULL DEFAULT '',
  input_filename TEXT NOT NULL DEFAULT '',
  output_data BLOB,
  output_mime TEXT NOT NULL DEFAULT '',
  output_filename TEXT NOT NULL DEFAULT '',
  transcript TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  lease_token TEXT,
  lease_expires_at REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_chat_media_session_created ON chat_media_jobs(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_chat_media_status ON chat_media_jobs(status, created_at);

CREATE TABLE IF NOT EXISTS chat_reply_options (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL,
  anchor_hash TEXT NOT NULL,
  options_json TEXT NOT NULL,
  config_id TEXT,
  model TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(session_id, message_id, anchor_hash)
);
CREATE INDEX IF NOT EXISTS idx_chat_options_session_updated ON chat_reply_options(session_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS archive_items (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  raw_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
