import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { db, now, audit, getSettings, saveSettings, getSecret, setSecret, SECRET_KEYS } from '../db.js';
import { encrypt, decrypt, mask } from '../lib/crypto.js';
import { testKey } from '../ai/providers.js';
import { sendTelegram } from '../notify.js';
import { config } from '../config.js';
import { threadsConfigured } from '../accounts.js';
import { workerState } from '../publisher.js';
import { backupNow, backupDir, lastBackupAt } from '../backup.js';
import { coupangConfigured } from '../coupang.js';

export const settingsRouter = Router();

settingsRouter.get('/settings', (_req, res) => res.json(getSettings()));
settingsRouter.put('/settings', (req, res) => {
  const s = saveSettings(req.body || {});
  audit('settings.update', Object.keys(req.body || {}));
  res.json(s);
});

// ---------- 비밀값(외부 API 키) ----------
settingsRouter.get('/secrets', (_req, res) => {
  res.json(Object.fromEntries(SECRET_KEYS.map((k) => [k, mask(getSecret(k))])));
});
settingsRouter.put('/secrets', (req, res) => {
  for (const [k, v] of Object.entries(req.body || {})) {
    if (!SECRET_KEYS.includes(k)) continue;
    if (v === null || v === '') setSecret(k, '');
    else if (typeof v === 'string' && !v.includes('…') && v !== '****') setSecret(k, v.trim());
  }
  audit('secrets.update', Object.keys(req.body || {}));
  res.json(Object.fromEntries(SECRET_KEYS.map((k) => [k, mask(getSecret(k))])));
});

// ---------- AI 키 ----------
const keyView = (k) => ({ ...k, key_enc: undefined, key_masked: mask(decrypt(k.key_enc)) });
settingsRouter.get('/ai-keys', (_req, res) => res.json(db.prepare('SELECT * FROM ai_keys ORDER BY sort_order, id').all().map(keyView)));
settingsRouter.post('/ai-keys', (req, res) => {
  const { provider, key, label, model } = req.body || {};
  if (!['gemini', 'openai', 'nvidia'].includes(provider)) return res.status(400).json({ error: 'provider 는 gemini/openai/nvidia 중 하나' });
  if (!key || String(key).length < 10) return res.status(400).json({ error: 'API 키를 확인하세요' });
  const order = db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM ai_keys').get().n;
  const id = db.prepare('INSERT INTO ai_keys (provider, label, key_enc, model, sort_order, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(provider, label || null, encrypt(String(key).trim()), model || null, order, now()).lastInsertRowid;
  audit('ai_key.add', { provider, label });
  res.json(keyView(db.prepare('SELECT * FROM ai_keys WHERE id = ?').get(id)));
});
settingsRouter.patch('/ai-keys/:id', (req, res) => {
  const k = db.prepare('SELECT * FROM ai_keys WHERE id = ?').get(Number(req.params.id));
  if (!k) return res.status(404).json({ error: '키 없음' });
  const b = req.body || {};
  db.prepare('UPDATE ai_keys SET label=?, model=?, sort_order=?, status=?, cooldown_until=? WHERE id=?')
    .run(b.label ?? k.label, b.model === undefined ? k.model : (b.model || null), b.sort_order ?? k.sort_order,
      b.reset ? 'ok' : k.status, b.reset ? 0 : k.cooldown_until, k.id);
  res.json(keyView(db.prepare('SELECT * FROM ai_keys WHERE id = ?').get(k.id)));
});
settingsRouter.delete('/ai-keys/:id', (req, res) => {
  db.prepare('DELETE FROM ai_keys WHERE id = ?').run(Number(req.params.id));
  audit('ai_key.delete', { id: Number(req.params.id) });
  res.json({ ok: true });
});
settingsRouter.post('/ai-keys/:id/test', async (req, res) => {
  const k = db.prepare('SELECT * FROM ai_keys WHERE id = ?').get(Number(req.params.id));
  if (!k) return res.status(404).json({ error: '키 없음' });
  res.json(await testKey(k));
});

// ---------- 알림 ----------
settingsRouter.post('/notify/test', async (_req, res) => {
  await sendTelegram('[스레드 멀티] 테스트 알림입니다 ✅');
  res.json({ ok: true });
});
settingsRouter.get('/notifications', (_req, res) => {
  res.json({
    unread: db.prepare('SELECT COUNT(*) c FROM notifications WHERE is_read = 0').get().c,
    items: db.prepare('SELECT * FROM notifications ORDER BY id DESC LIMIT 100').all(),
  });
});
settingsRouter.post('/notifications/read-all', (_req, res) => {
  db.prepare('UPDATE notifications SET is_read = 1 WHERE is_read = 0').run();
  res.json({ ok: true });
});

// ---------- 연결 상태 ----------
settingsRouter.get('/status', (_req, res) => {
  const accounts = db.prepare('SELECT status, COUNT(*) c FROM accounts GROUP BY status').all();
  const keys = db.prepare('SELECT provider, status, COUNT(*) c FROM ai_keys GROUP BY provider, status').all();
  const s = getSettings();
  res.json({
    version: config.version,
    now: Date.now(),
    publicBaseUrl: config.publicBaseUrl || null,
    publicBaseUrlHttps: config.publicBaseUrl.startsWith('https://'),
    threadsConfigured: threadsConfigured(),
    redirectUri: config.threadsRedirectUri || null,
    scopes: config.threadsScopes,
    graphBase: config.threadsGraphBase,
    dryRunGlobal: config.dryRun,
    aiMock: config.aiMock,
    accounts,
    aiKeys: keys,
    coupang: coupangConfigured(),
    naver: Boolean(getSecret('naver_client_id') && getSecret('naver_client_secret')),
    telegram: Boolean(s.notify.telegramEnabled && getSecret('telegram_bot_token') && s.notify.telegramChatId),
    worker: { ...workerState, jobsDisabled: config.disableJobs },
    queue: db.prepare("SELECT status, COUNT(*) c FROM posts GROUP BY status").all(),
    lastBackupAt: lastBackupAt() || null,
  });
});

// ---------- 감사 로그 / 백업 ----------
settingsRouter.get('/audit', (req, res) => {
  res.json(db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(Math.min(500, Number(req.query.limit) || 200)));
});
settingsRouter.post('/backup/now', async (_req, res) => {
  const f = await backupNow();
  res.json({ file: path.basename(f) });
});
settingsRouter.get('/backup/list', (_req, res) => {
  res.json(fs.readdirSync(backupDir()).filter((f) => f.endsWith('.db')).sort().reverse()
    .map((f) => ({ file: f, size: fs.statSync(path.join(backupDir(), f)).size })));
});
settingsRouter.get('/backup/download/:file', (req, res) => {
  const f = path.basename(String(req.params.file));
  const p = path.join(backupDir(), f);
  if (!f.endsWith('.db') || !fs.existsSync(p)) return res.status(404).json({ error: '파일 없음' });
  res.download(p);
});
