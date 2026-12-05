import { Router } from 'express';
import { db, now, audit, publicAccount, getAccount } from '../db.js';
import { createOAuthState, threadsConfigured, refreshAccountToken, syncAccount } from '../accounts.js';
import { buildAuthorizeUrl } from '../threads/api.js';

export const accountsRouter = Router();

accountsRouter.get('/', (_req, res) => {
  const rows = db.prepare('SELECT * FROM accounts ORDER BY sort_order, id').all();
  res.json(rows.map(publicAccount));
});

accountsRouter.get('/connect-url', (_req, res) => {
  if (!threadsConfigured()) return res.status(400).json({ error: '.env 에 THREADS_APP_ID / THREADS_APP_SECRET / PUBLIC_BASE_URL 을 먼저 넣고 서버를 재시작하세요.' });
  res.json({ url: buildAuthorizeUrl(createOAuthState()) });
});

accountsRouter.post('/reorder', (req, res) => {
  const ids = (req.body?.ids || []).map(Number);
  const up = db.prepare('UPDATE accounts SET sort_order = ?, updated_at = ? WHERE id = ?');
  db.transaction(() => ids.forEach((id, i) => up.run(i + 1, now(), id)))();
  audit('account.reorder', ids);
  res.json({ ok: true });
});

accountsRouter.patch('/:id', (req, res) => {
  const id = Number(req.params.id);
  const a = getAccount(id);
  if (!a) return res.status(404).json({ error: '계정 없음' });
  const b = req.body || {};
  const allowed = ['label', 'default_persona_id', 'default_template_id', 'daily_cap', 'warmup_enabled'];
  const fields = {};
  for (const k of allowed) if (k in b) fields[k] = b[k] === '' ? null : b[k];
  if ('warmup_enabled' in fields) {
    fields.warmup_enabled = fields.warmup_enabled ? 1 : 0;
    if (fields.warmup_enabled && !a.warmup_enabled) fields.warmup_started_at = now();
  }
  if (b.is_primary) {
    db.prepare('UPDATE accounts SET is_primary = 0').run();
    fields.is_primary = 1;
  }
  const keys = Object.keys(fields);
  if (keys.length) {
    db.prepare(`UPDATE accounts SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @t WHERE id = @id`).run({ ...fields, t: now(), id });
  }
  audit('account.update', { id, ...fields });
  res.json(publicAccount(getAccount(id)));
});

accountsRouter.post('/:id/refresh-token', async (req, res) => {
  const a = getAccount(Number(req.params.id));
  if (!a) return res.status(404).json({ error: '계정 없음' });
  await refreshAccountToken(a);
  res.json(publicAccount(getAccount(a.id)));
});

accountsRouter.post('/:id/sync', async (req, res) => {
  const a = getAccount(Number(req.params.id));
  if (!a) return res.status(404).json({ error: '계정 없음' });
  await syncAccount(a);
  res.json(publicAccount(getAccount(a.id)));
});

accountsRouter.post('/sync-all', async (_req, res) => {
  const rows = db.prepare('SELECT * FROM accounts ORDER BY sort_order').all();
  for (const a of rows) await syncAccount(a);
  res.json(db.prepare('SELECT * FROM accounts ORDER BY sort_order, id').all().map(publicAccount));
});

accountsRouter.delete('/:id', (req, res) => {
  const a = getAccount(Number(req.params.id));
  if (!a) return res.status(404).json({ error: '계정 없음' });
  const pending = db.prepare("SELECT COUNT(*) c FROM posts WHERE account_id = ? AND status IN ('scheduled','publishing')").get(a.id).c;
  if (pending && req.query.force !== '1') return res.status(409).json({ error: `예약된 글 ${pending}개가 있습니다. 먼저 취소하거나 강제 삭제하세요.` });
  db.prepare('DELETE FROM accounts WHERE id = ?').run(a.id);
  audit('account.delete', { username: a.username });
  res.json({ ok: true });
});
