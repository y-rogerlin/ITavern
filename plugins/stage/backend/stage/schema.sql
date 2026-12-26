-- ITavern Stage (event-driven performance engine) additive schema.
-- Classic chat tables are intentionally untouched; every stage session is fully isolated by session_id.
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS stage_sessions (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL DEFAULT '新演出',
  status TEXT NOT NULL DEFAULT 'waiting_player',
  head_seq INTEGER NOT NULL DEFAULT 0,
  world_tick INTEGER NOT NULL DEFAULT 0,
  scene_id TEXT,
  config_json TEXT NOT NULL DEFAULT '{}',
  state_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_sessions_updated ON stage_sessions(updated_at DESC);

CREATE TABLE IF NOT EXISTS stage_backgrounds (
  session_id TEXT PRIMARY KEY REFERENCES stage_sessions(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  filename TEXT NOT NULL DEFAULT '',
  data BLOB NOT NULL,
  size INTEGER NOT NULL,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_scenes (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  time_label TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  opened_seq INTEGER,
  closed_seq INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_scenes_session ON stage_scenes(session_id, opened_seq);

CREATE TABLE IF NOT EXISTS stage_events (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  type TEXT NOT NULL,
  actor_id TEXT NOT NULL DEFAULT '',
  scene_id TEXT,
  world_tick INTEGER NOT NULL DEFAULT 0,
  visibility TEXT NOT NULL DEFAULT 'public',
  payload_json TEXT NOT NULL DEFAULT '{}',
  causation_id TEXT,
  correlation_id TEXT,
  state_version INTEGER NOT NULL DEFAULT 0,
  origin_event_id TEXT,
  origin_session_id TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_stage_events_session_type ON stage_events(session_id, type, seq);
CREATE INDEX IF NOT EXISTS idx_stage_events_beat ON stage_events(session_id, json_extract(payload_json, '$.beatId'));

CREATE TABLE IF NOT EXISTS stage_snapshots (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  world_tick INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, seq)
);

CREATE TABLE IF NOT EXISTS stage_character_states (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  character_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  emotion TEXT NOT NULL DEFAULT 'calm',
  expression TEXT NOT NULL DEFAULT '平静',
  goal TEXT NOT NULL DEFAULT '',
  last_action TEXT NOT NULL DEFAULT '',
  active INTEGER NOT NULL DEFAULT 1,
  updated_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, character_id)
);

CREATE TABLE IF NOT EXISTS stage_relationships (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  from_id TEXT NOT NULL,
  to_id TEXT NOT NULL,
  affinity REAL NOT NULL DEFAULT 0,
  trust REAL NOT NULL DEFAULT 0,
  flags_json TEXT NOT NULL DEFAULT '{}',
  updated_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, from_id, to_id)
);

CREATE TABLE IF NOT EXISTS stage_plot_threads (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'main',
  status TEXT NOT NULL DEFAULT 'open',
  priority INTEGER NOT NULL DEFAULT 50,
  data_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS stage_schedules (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  due_tick INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_schedules_due ON stage_schedules(session_id, status, due_tick);

CREATE TABLE IF NOT EXISTS stage_memories (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'event',
  memory_type TEXT NOT NULL DEFAULT 'fact',
  owner_id TEXT,
  event_seq INTEGER,
  source_event_start INTEGER,
  source_event_end INTEGER,
  scene_id TEXT,
  location_id TEXT,
  world_tick INTEGER NOT NULL DEFAULT 0,
  source_tick INTEGER NOT NULL DEFAULT 0,
  content TEXT NOT NULL DEFAULT '',
  importance REAL NOT NULL DEFAULT 0.5,
  confidence REAL NOT NULL DEFAULT 1.0,
  confirmed INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  visibility TEXT NOT NULL DEFAULT 'public',
  known_by_json TEXT NOT NULL DEFAULT '[]',
  embedding BLOB,
  embedding_model TEXT,
  embedding_config_id TEXT,
  embedding_dimensions INTEGER,
  embedding_status TEXT NOT NULL DEFAULT 'pending',
  embedding_error TEXT NOT NULL DEFAULT '',
  embedding_updated_at TEXT,
  embedding_attempts INTEGER NOT NULL DEFAULT 0,
  recall_count INTEGER NOT NULL DEFAULT 0,
  last_recalled_tick INTEGER,
  origin_session_id TEXT,
  origin_memory_id TEXT,
  content_hash TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_memories_session ON stage_memories(session_id, world_tick, kind, status);

CREATE VIRTUAL TABLE IF NOT EXISTS stage_memories_fts USING fts5(memory_id UNINDEXED, content, tokenize='trigram');

CREATE TABLE IF NOT EXISTS stage_memory_jobs (
  memory_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  last_error TEXT NOT NULL DEFAULT '',
  lease_token TEXT,
  lease_expires_at REAL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (memory_id) REFERENCES stage_memories(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_stage_memory_jobs_session ON stage_memory_jobs(session_id, status, created_at);

CREATE TABLE IF NOT EXISTS stage_rag_traces (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  actor_id TEXT NOT NULL DEFAULT '',
  query TEXT NOT NULL DEFAULT '',
  mode TEXT NOT NULL DEFAULT 'keyword',
  trace_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_rag_traces_session ON stage_rag_traces(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS stage_model_calls (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  beat_id TEXT,
  role TEXT NOT NULL DEFAULT '',
  actor_id TEXT NOT NULL DEFAULT '',
  provider_id TEXT,
  config_id TEXT,
  config_version TEXT NOT NULL DEFAULT '',
  preset_id TEXT,
  preset_version TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  schema_version TEXT NOT NULL DEFAULT '',
  call_kind TEXT NOT NULL DEFAULT 'chat',
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  attempt INTEGER NOT NULL DEFAULT 1,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  cached_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  response_excerpt TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_calls_session ON stage_model_calls(session_id, created_at);

-- World simulation foundation (v0.9 phase 2): deterministic ticks, proposals and snapshots.
CREATE TABLE IF NOT EXISTS stage_ticks (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  tick_id TEXT NOT NULL,
  world_tick INTEGER NOT NULL,
  base_version INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  input_hash TEXT NOT NULL DEFAULT '',
  result_hash TEXT NOT NULL DEFAULT '',
  commit_seq INTEGER,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  committed_at TEXT,
  PRIMARY KEY (session_id, tick_id)
);
CREATE INDEX IF NOT EXISTS idx_stage_ticks_status ON stage_ticks(session_id, status, world_tick);

CREATE TABLE IF NOT EXISTS stage_proposals (
  session_id TEXT NOT NULL,
  tick_id TEXT NOT NULL,
  proposal_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  base_version INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'character.action',
  status TEXT NOT NULL DEFAULT 'accepted',
  payload_json TEXT NOT NULL DEFAULT '{}',
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, proposal_id),
  FOREIGN KEY (session_id, tick_id) REFERENCES stage_ticks(session_id, tick_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_stage_proposals_tick ON stage_proposals(session_id, tick_id, status);

CREATE TABLE IF NOT EXISTS stage_world_snapshots (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  state_version INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  world_tick INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  PRIMARY KEY (session_id, state_version)
);
CREATE INDEX IF NOT EXISTS idx_stage_world_snapshots_seq ON stage_world_snapshots(session_id, seq);

CREATE TABLE IF NOT EXISTS stage_commands (
  session_id TEXT NOT NULL REFERENCES stage_sessions(id) ON DELETE CASCADE,
  command_id TEXT NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'queued',
  accepted_seq INTEGER,
  error TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (session_id, command_id)
);
CREATE INDEX IF NOT EXISTS idx_stage_commands_status ON stage_commands(session_id, status, created_at);

-- Phase 4 async media assets (image illustration / TTS voice / STT transcript). Binary payloads stay local and are excluded from list summaries.
CREATE TABLE IF NOT EXISTS stage_media_assets (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT 'illustration',
  status TEXT NOT NULL DEFAULT 'pending',
  config_id TEXT,
  config_version TEXT,
  model TEXT,
  cache_key TEXT,
  prompt TEXT,
  params_json TEXT,
  input_text TEXT,
  input_audio BLOB,
  input_mime TEXT,
  input_asset_id TEXT,
  event_seq INTEGER,
  actor_id TEXT,
  mime TEXT,
  format TEXT,
  data BLOB,
  bytes INTEGER NOT NULL DEFAULT 0,
  remote_url TEXT,
  revised_prompt TEXT,
  transcription TEXT,
  segments_json TEXT,
  error TEXT NOT NULL DEFAULT '',
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT,
  source_asset_id TEXT,
  FOREIGN KEY(session_id) REFERENCES stage_sessions(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_stage_media_session ON stage_media_assets(session_id, created_at);
CREATE INDEX IF NOT EXISTS idx_stage_media_cache ON stage_media_assets(session_id, cache_key, status);

-- Stage cast registry: actor opt-ins, worldbook/manual actors and per-actor model routes.
CREATE TABLE IF NOT EXISTS stage_cast_profiles (
  id TEXT PRIMARY KEY,
  source_kind TEXT NOT NULL,
  source_id TEXT NOT NULL DEFAULT '',
  config_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  manual_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
