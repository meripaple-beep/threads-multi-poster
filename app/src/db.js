// SQLite 데이터베이스: 스키마, 기본 설정값, 공통 도우미.
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { config } from './config.js';
import { encrypt, decrypt } from './lib/crypto.js';
import { PRESET_PERSONAS } from './presets/personas.js';
import { PRESET_TEMPLATES } from './presets/templates.js';

fs.mkdirSync(config.dataDir, { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'uploads'), { recursive: true });
fs.mkdirSync(path.join(config.dataDir, 'backups'), { recursive: true });

export const db = new Database(path.join(config.dataDir, 'app.db'));
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value_enc TEXT NOT NULL, updated_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  threads_user_id TEXT NOT NULL UNIQUE,
  username TEXT NOT NULL,
  name TEXT,
  profile_pic TEXT,
  label TEXT,
  token_enc TEXT,
  token_expires_at INTEGER,
  token_refreshed_at INTEGER,
  status TEXT NOT NULL DEFAULT 'active',
  status_msg TEXT,
  last_sync_at INTEGER,
  is_primary INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  default_persona_id INTEGER REFERENCES personas(id) ON DELETE SET NULL,
  default_template_id INTEGER REFERENCES affiliate_templates(id) ON DELETE SET NULL,
  daily_cap INTEGER,
  warmup_enabled INTEGER NOT NULL DEFAULT 0,
  warmup_started_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  provider TEXT NOT NULL CHECK (provider IN ('gemini','openai','nvidia')),
  label TEXT,
  key_enc TEXT NOT NULL,
  model TEXT,
  status TEXT NOT NULL DEFAULT 'ok',
  last_error TEXT,
  cooldown_until INTEGER NOT NULL DEFAULT 0,
  fail_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS persona_folders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS personas (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  folder_id INTEGER REFERENCES persona_folders(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  description TEXT,
  system_prompt TEXT NOT NULL,
  sample_text TEXT,
  source TEXT NOT NULL DEFAULT 'manual',
  is_preset INTEGER NOT NULL DEFAULT 0,
  preset_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS affiliate_templates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  body TEXT NOT NULL,
  is_preset INTEGER NOT NULL DEFAULT 0,
  preset_key TEXT UNIQUE,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS media (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  filename TEXT NOT NULL,
  original_name TEXT,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  public_token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS batches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT,
  post_type TEXT NOT NULL DEFAULT 'simple',
  status TEXT NOT NULL DEFAULT 'draft',
  state_json TEXT NOT NULL DEFAULT '{}',
  publish_json TEXT NOT NULL DEFAULT '{}',
  dry_run INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS posts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  post_index INTEGER NOT NULL DEFAULT 1,
  persona_id INTEGER,
  status TEXT NOT NULL DEFAULT 'scheduled',
  threads_json TEXT NOT NULL,
  topic_tag TEXT,
  ai_label INTEGER NOT NULL DEFAULT 0,
  link_preview INTEGER NOT NULL DEFAULT 1,
  thread_delay_ms INTEGER NOT NULL DEFAULT 180000,
  jitter INTEGER NOT NULL DEFAULT 0,
  scheduled_at INTEGER NOT NULL,
  next_run_at INTEGER NOT NULL,
  progress_json TEXT NOT NULL DEFAULT '{}',
  attempts INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  root_media_id TEXT,
  permalink TEXT,
  published_at INTEGER,
  dry_run INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_posts_due ON posts(status, next_run_at);
CREATE INDEX IF NOT EXISTS idx_posts_account ON posts(account_id, published_at);
CREATE TABLE IF NOT EXISTS insights_account_daily (
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  date TEXT NOT NULL,
  views INTEGER, likes INTEGER, replies INTEGER, reposts INTEGER, quotes INTEGER, clicks INTEGER,
  followers_count INTEGER,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (account_id, date)
);
CREATE TABLE IF NOT EXISTS insights_post (
  media_id TEXT PRIMARY KEY,
  post_id INTEGER REFERENCES posts(id) ON DELETE SET NULL,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  views INTEGER, likes INTEGER, replies INTEGER, reposts INTEGER, quotes INTEGER, shares INTEGER,
  fetched_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  level TEXT NOT NULL DEFAULT 'info',
  title TEXT NOT NULL,
  body TEXT,
  is_read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  action TEXT NOT NULL,
  detail TEXT
);
CREATE TABLE IF NOT EXISTS oauth_states (state TEXT PRIMARY KEY, created_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS account_groups (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS account_group_members (
  group_id INTEGER NOT NULL REFERENCES account_groups(id) ON DELETE CASCADE,
  account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, account_id)
);
`;

export const DEFAULT_SETTINGS = {
  compose: {
    postsPerAccount: 1,
    threadCount: 3,
    aiLabel: false,
    linkPreview: true,
    vision: true,
    webSearch: false,
    coupangImage: true,
    linkPosition: 'reply',
    versions: true,
  },
  publish: {
    accountGapMin: 20,
    postGapHours: 3,
    threadDelayMin: 3,
    jitterEnabled: true,
    jitterMin: 7,
  },
  quiet: { enabled: true, start: '23:00', end: '08:00', mode: 'delay' },
  caps: { dailyCap: 10, warmupDays: [1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3] },
  retry: { maxAttempts: 3 },
  similarity: { enabled: true, threshold: 0.55 },
  ai: {
    defaultProvider: 'gemini',
    models: { gemini: 'gemini-3.6-flash', openai: 'gpt-5-mini', nvidia: 'meta/llama-3.3-70b-instruct' },
    concurrency: 3,
  },
  notify: {
    telegramEnabled: false,
    telegramChatId: '',
    webhookUrl: '',
    events: { published: false, failed: true, disconnected: true, tokenExpiring: true },
  },
  insights: { autoCollect: true },
  backup: { keepDays: 14 },
};

export const SECRET_KEYS = ['coupang_access_key', 'coupang_secret_key', 'naver_client_id', 'naver_client_secret', 'telegram_bot_token'];

export function now() {
  return Date.now();
}

function migrate() {
  db.exec(SCHEMA);
  const v = db.pragma('user_version', { simple: true });
  if (v < 1) db.pragma('user_version = 1');
  // 프리셋 페르소나·제휴 댓글 템플릿 넣기 (이미 있으면 건너뜀)
  const t = now();
  const insP = db.prepare(`INSERT OR IGNORE INTO personas (name, description, system_prompt, sample_text, source, is_preset, preset_key, created_at, updated_at)
    VALUES (@name, @description, @system_prompt, @sample_text, 'preset', 1, @key, ${t}, ${t})`);
  const insT = db.prepare(`INSERT OR IGNORE INTO affiliate_templates (name, body, is_preset, preset_key, created_at, updated_at)
    VALUES (@name, @body, 1, @key, ${t}, ${t})`);
  db.transaction(() => {
    for (const p of PRESET_PERSONAS) insP.run({ sample_text: null, ...p });
    for (const tp of PRESET_TEMPLATES) insT.run(tp);
  })();
}
migrate();

// ---------- 설정 ----------
function deepMerge(base, over) {
  if (Array.isArray(base) || typeof base !== 'object' || base === null) return over === undefined ? base : over;
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    out[k] = k in base ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}

export function getSettings() {
  const rows = db.prepare('SELECT key, value FROM settings').all();
  const stored = {};
  for (const r of rows) {
    try { stored[r.key] = JSON.parse(r.value); } catch { /* 무시 */ }
  }
  return deepMerge(DEFAULT_SETTINGS, stored);
}

export function saveSettings(partial) {
  const current = getSettings();
  const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  db.transaction(() => {
    for (const key of Object.keys(partial || {})) {
      if (!(key in DEFAULT_SETTINGS)) continue;
      up.run(key, JSON.stringify(deepMerge(current[key], partial[key])));
    }
  })();
  return getSettings();
}

// ---------- 비밀값(외부 API 키) ----------
export function getSecret(key) {
  const row = db.prepare('SELECT value_enc FROM secrets WHERE key = ?').get(key);
  if (!row) return '';
  try { return decrypt(row.value_enc) || ''; } catch { return ''; }
}

export function setSecret(key, value) {
  if (!SECRET_KEYS.includes(key)) throw new Error(`허용되지 않은 키: ${key}`);
  if (!value) {
    db.prepare('DELETE FROM secrets WHERE key = ?').run(key);
    return;
  }
  db.prepare('INSERT INTO secrets (key, value_enc, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_enc = excluded.value_enc, updated_at = excluded.updated_at')
    .run(key, encrypt(value), now());
}

// ---------- 감사 로그 ----------
export function audit(action, detail) {
  db.prepare('INSERT INTO audit_log (at, action, detail) VALUES (?, ?, ?)')
    .run(now(), action, detail === undefined ? null : typeof detail === 'string' ? detail : JSON.stringify(detail));
}

// ---------- 계정 토큰 ----------
export function getAccountToken(account) {
  if (!account?.token_enc) return null;
  return decrypt(account.token_enc);
}

export function getAccount(id) {
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(id);
}

export function publicAccount(a) {
  if (!a) return null;
  const { token_enc: _t, ...rest } = a;
  return { ...rest, has_token: Boolean(a.token_enc) };
}

export function parseJson(s, fallback) {
  try { return JSON.parse(s); } catch { return fallback; }
}
