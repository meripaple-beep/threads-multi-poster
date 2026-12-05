import { Router } from 'express';
import { db, now, audit, getAccount, getAccountToken } from '../db.js';
import { personaFromTexts, refinePersonaPrompt, samplePost } from '../ai/content.js';
import { getUserThreads } from '../threads/api.js';
import { fillTemplate, disclosureFor } from '../affiliate.js';

export const libraryRouter = Router();

// ---------- 페르소나 폴더 ----------
libraryRouter.get('/persona-folders', (_req, res) => res.json(db.prepare('SELECT * FROM persona_folders ORDER BY name').all()));
libraryRouter.post('/persona-folders', (req, res) => {
  const name = String(req.body?.name || '').trim();
  if (!name) return res.status(400).json({ error: '폴더 이름을 입력하세요' });
  const id = db.prepare('INSERT INTO persona_folders (name, created_at) VALUES (?, ?)').run(name, now()).lastInsertRowid;
  res.json({ id: Number(id), name });
});
libraryRouter.patch('/persona-folders/:id', (req, res) => {
  db.prepare('UPDATE persona_folders SET name = ? WHERE id = ?').run(String(req.body?.name || '').trim(), Number(req.params.id));
  res.json({ ok: true });
});
libraryRouter.delete('/persona-folders/:id', (req, res) => {
  db.prepare('DELETE FROM persona_folders WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});

// ---------- 페르소나 ----------
libraryRouter.get('/personas', (_req, res) => res.json(db.prepare('SELECT * FROM personas ORDER BY is_preset, folder_id, name').all()));

function insertPersona(p) {
  const t = now();
  const id = db.prepare(`INSERT INTO personas (folder_id, name, description, system_prompt, sample_text, source, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(p.folder_id || null, p.name, p.description || null, p.system_prompt, p.sample_text || null, p.source || 'manual', t, t).lastInsertRowid;
  audit('persona.create', { id: Number(id), name: p.name, source: p.source });
  return db.prepare('SELECT * FROM personas WHERE id = ?').get(id);
}

libraryRouter.post('/personas', (req, res) => {
  const b = req.body || {};
  if (!b.name || !b.system_prompt) return res.status(400).json({ error: '이름과 지침(프롬프트)을 입력하세요' });
  res.json(insertPersona({ ...b, source: 'manual' }));
});

libraryRouter.post('/personas/from-text', async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (text.length < 50) return res.status(400).json({ error: '분석할 글을 50자 이상 붙여 넣어 주세요' });
  const texts = text.split(/\n-{3,}\n|\n{3,}/).filter((t) => t.trim());
  const p = await personaFromTexts({ texts, name: req.body?.name });
  res.json(insertPersona({ ...p, folder_id: req.body?.folder_id, source: 'text' }));
});

libraryRouter.post('/personas/from-account', async (req, res) => {
  const a = getAccount(Number(req.body?.accountId));
  if (!a) return res.status(404).json({ error: '계정 없음' });
  const r = await getUserThreads(getAccountToken(a), a.threads_user_id, 40);
  const texts = (r.data || []).map((x) => x.text).filter((t) => t && t.length > 20);
  if (texts.length < 3) return res.status(400).json({ error: '분석할 내 글이 3개 이상 필요합니다' });
  const p = await personaFromTexts({ texts, name: req.body?.name || `@${a.username} 말투` });
  res.json(insertPersona({ ...p, folder_id: req.body?.folder_id, source: 'account' }));
});

libraryRouter.patch('/personas/:id', (req, res) => {
  const id = Number(req.params.id);
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(id);
  if (!p) return res.status(404).json({ error: '페르소나 없음' });
  const b = req.body || {};
  db.prepare('UPDATE personas SET name=?, description=?, system_prompt=?, folder_id=?, sample_text=?, updated_at=? WHERE id=?')
    .run(b.name ?? p.name, b.description ?? p.description, b.system_prompt ?? p.system_prompt, b.folder_id === undefined ? p.folder_id : (b.folder_id || null),
      b.sample_text ?? p.sample_text, now(), id);
  res.json(db.prepare('SELECT * FROM personas WHERE id = ?').get(id));
});

libraryRouter.post('/personas/:id/duplicate', (req, res) => {
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: '페르소나 없음' });
  res.json(insertPersona({ ...p, name: `${p.name} (내 버전)`, source: 'manual' }));
});

libraryRouter.post('/personas/refine', async (req, res) => {
  const prompt = String(req.body?.system_prompt || '').trim();
  if (!prompt) return res.status(400).json({ error: '다듬을 지침이 없습니다' });
  res.json({ system_prompt: await refinePersonaPrompt(prompt) });
});

libraryRouter.post('/personas/:id/sample', async (req, res) => {
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: '페르소나 없음' });
  const text = await samplePost(p, req.body?.topic);
  db.prepare('UPDATE personas SET sample_text = ?, updated_at = ? WHERE id = ?').run(text, now(), p.id);
  res.json({ text });
});

libraryRouter.delete('/personas/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.json({ ok: true });
  if (p.is_preset) return res.status(400).json({ error: '추천 프리셋은 삭제할 수 없습니다. [복제] 후 수정해서 쓰세요.' });
  db.prepare('DELETE FROM personas WHERE id = ?').run(p.id);
  audit('persona.delete', { id: p.id, name: p.name });
  res.json({ ok: true });
});

// ---------- 제휴 댓글 템플릿 ----------
libraryRouter.get('/templates', (_req, res) => res.json(db.prepare('SELECT * FROM affiliate_templates ORDER BY is_preset DESC, id').all()));
libraryRouter.post('/templates', (req, res) => {
  const { name, body } = req.body || {};
  if (!name || !body) return res.status(400).json({ error: '이름과 내용을 입력하세요' });
  const id = db.prepare('INSERT INTO affiliate_templates (name, body, created_at, updated_at) VALUES (?, ?, ?, ?)').run(name, body, now(), now()).lastInsertRowid;
  res.json(db.prepare('SELECT * FROM affiliate_templates WHERE id = ?').get(id));
});
libraryRouter.patch('/templates/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM affiliate_templates WHERE id = ?').get(Number(req.params.id));
  if (!t) return res.status(404).json({ error: '템플릿 없음' });
  db.prepare('UPDATE affiliate_templates SET name=?, body=?, updated_at=? WHERE id=?').run(req.body?.name ?? t.name, req.body?.body ?? t.body, now(), t.id);
  res.json(db.prepare('SELECT * FROM affiliate_templates WHERE id = ?').get(t.id));
});
libraryRouter.delete('/templates/:id', (req, res) => {
  const t = db.prepare('SELECT * FROM affiliate_templates WHERE id = ?').get(Number(req.params.id));
  if (t?.is_preset) return res.status(400).json({ error: '추천 템플릿은 삭제할 수 없습니다' });
  db.prepare('DELETE FROM affiliate_templates WHERE id = ?').run(Number(req.params.id));
  res.json({ ok: true });
});
libraryRouter.post('/templates/preview', (req, res) => {
  const products = req.body?.products?.length ? req.body.products : [{ name: '예시 제품', price: 19900, benefit: '오늘만 무료배송', link: 'https://link.coupang.com/a/example', platform: '쿠팡' }];
  res.json({ text: fillTemplate(String(req.body?.body || ''), { products, disclosure: disclosureFor(req.body?.postType || 'coupang', products) }) });
});
