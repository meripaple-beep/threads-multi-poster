import { Router } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import multer from 'multer';
import { db, now, audit, parseJson } from '../db.js';
import { config } from '../config.js';
import { randomToken } from '../lib/crypto.js';
import { generateDrafts, validateDrafts, saveBatch, republish, publishOptions, previewPlan } from '../compose.js';
import { rewriteText } from '../ai/content.js';
import { fetchReference } from '../trends.js';
import { ALLOWED_MIME, uploadsDir, mediaPublicUrl } from '../media.js';
import { refreshBatchStatus } from '../publisher.js';
import { parseCsv, threadsLength } from '../lib/text.js';
import { REGULATED } from '../presets/compliance.js';
import { POST_TYPES } from '../ai/content.js';
import { kstDateToMs, DAY } from '../lib/time.js';

export const composeRouter = Router();

// ---------- 미디어 업로드 ----------
const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir()),
    filename: (_req, file, cb) => {
      const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'video/mp4': '.mp4', 'video/quicktime': '.mov' }[file.mimetype] || '';
      cb(null, `${Date.now()}_${randomToken(6)}${ext}`);
    },
  }),
  limits: { fileSize: config.uploadMaxMb * 1024 * 1024, files: 20 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_MIME[file.mimetype]) cb(null, true);
    else cb(Object.assign(new Error(`지원하지 않는 형식(${file.mimetype}). JPG/PNG 사진, MP4/MOV 영상만 가능합니다.`), { status: 400 }));
  },
});

composeRouter.post('/media', upload.array('files', 20), (req, res) => {
  const out = [];
  const ins = db.prepare('INSERT INTO media (filename, original_name, mime, size, public_token, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  for (const f of req.files || []) {
    const info = ins.run(f.filename, Buffer.from(f.originalname, 'latin1').toString('utf8'), f.mimetype, f.size, randomToken(16), now());
    const row = db.prepare('SELECT * FROM media WHERE id = ?').get(info.lastInsertRowid);
    let publicUrl = null;
    try { publicUrl = mediaPublicUrl(row); } catch { /* PUBLIC_BASE_URL 없음 */ }
    out.push({ id: row.id, mime: row.mime, size: row.size, name: row.original_name, previewUrl: `/m/${row.public_token}/${row.filename}`, publicUrl });
  }
  res.json(out);
});

composeRouter.delete('/media/:id', (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE id = ?').get(Number(req.params.id));
  if (m) {
    fs.rmSync(path.join(uploadsDir(), m.filename), { force: true });
    db.prepare('DELETE FROM media WHERE id = ?').run(m.id);
  }
  res.json({ ok: true });
});

// ---------- 메타 정보 ----------
composeRouter.get('/compose/meta', (_req, res) => {
  res.json({
    postTypes: POST_TYPES,
    regulated: Object.fromEntries(Object.entries(REGULATED).map(([k, v]) => [k, { label: v.label, notices: v.notices, banned: v.banned }])),
  });
});

// ---------- 생성 / 다듬기 / 검증 ----------
composeRouter.post('/compose/generate', async (req, res) => {
  const r = await generateDrafts(req.body || {});
  audit('compose.generate', { accounts: (req.body?.accountIds || []).length, type: req.body?.postType });
  res.json(r);
});

composeRouter.post('/compose/rewrite', async (req, res) => {
  const { text, instruction, personaId } = req.body || {};
  if (!text) return res.status(400).json({ error: '다듬을 글이 없습니다' });
  const persona = personaId ? db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(personaId)) : null;
  const out = await rewriteText({ text, instruction, persona });
  res.json({ text: out, length: threadsLength(out) });
});

composeRouter.post('/compose/validate', (req, res) => {
  res.json(validateDrafts(req.body?.drafts || [], req.body?.regulatedCategory));
});

composeRouter.post('/compose/fetch-url', async (req, res) => {
  res.json(await fetchReference(String(req.body?.url || '')));
});

composeRouter.post('/compose/plan', (req, res) => {
  const opts = publishOptions({ ...(req.body?.publish || {}), mode: req.body?.publish?.mode || 'now' });
  const ids = (req.body?.accountIds || []).map(Number);
  res.json(previewPlan(ids, Number(req.body?.postsPerAccount) || 1, opts));
});

// ---------- 배치(보관함) ----------
composeRouter.post('/batches', (req, res) => {
  const { title, state, drafts, publish } = req.body || {};
  res.json(saveBatch({ title, state, drafts: drafts || [], publish }));
});

composeRouter.put('/batches/:id', (req, res) => {
  const { title, state, drafts, publish } = req.body || {};
  res.json(saveBatch({ batchId: Number(req.params.id), title, state, drafts: drafts || [], publish }));
});

composeRouter.get('/batches', (req, res) => {
  const f = String(req.query.filter || 'all');
  const page = Math.max(1, Number(req.query.page) || 1);
  const where = {
    all: '1=1',
    drafts: "b.status = 'draft'",
    scheduled: "b.status IN ('scheduled','publishing')",
    published: "b.status IN ('done','partial')",
    failed: "(b.status IN ('failed','partial') OR EXISTS (SELECT 1 FROM posts x WHERE x.batch_id = b.id AND x.status = 'failed'))",
  }[f] || '1=1';
  const rows = db.prepare(`SELECT b.id, b.title, b.post_type, b.status, b.dry_run, b.created_at, b.updated_at,
      (SELECT COUNT(*) FROM posts p WHERE p.batch_id = b.id) total,
      (SELECT COUNT(*) FROM posts p WHERE p.batch_id = b.id AND p.status = 'published') published,
      (SELECT COUNT(*) FROM posts p WHERE p.batch_id = b.id AND p.status = 'failed') failed,
      (SELECT COUNT(*) FROM posts p WHERE p.batch_id = b.id AND p.status IN ('scheduled','publishing')) pending,
      (SELECT MIN(scheduled_at) FROM posts p WHERE p.batch_id = b.id) first_at,
      b.state_json
    FROM batches b WHERE ${where} ORDER BY b.updated_at DESC LIMIT 30 OFFSET ?`).all((page - 1) * 30);
  res.json(rows.map(({ state_json, ...r }) => {
    const st = parseJson(state_json, {});
    const firstText = st.drafts?.[0]?.items?.[0]?.text || st.topic || '';
    return { ...r, preview: firstText.slice(0, 80) };
  }));
});

composeRouter.get('/batches/:id', (req, res) => {
  const b = db.prepare('SELECT * FROM batches WHERE id = ?').get(Number(req.params.id));
  if (!b) return res.status(404).json({ error: '배치 없음' });
  const posts = db.prepare(`SELECT p.*, a.username FROM posts p JOIN accounts a ON a.id = p.account_id WHERE p.batch_id = ? ORDER BY p.scheduled_at`).all(b.id)
    .map((p) => ({ ...p, threads: parseJson(p.threads_json, []), progress: parseJson(p.progress_json, {}), threads_json: undefined, progress_json: undefined }));
  res.json({ ...b, state: parseJson(b.state_json, {}), publish: parseJson(b.publish_json, {}), state_json: undefined, publish_json: undefined, posts });
});

composeRouter.post('/batches/:id/cancel', (req, res) => {
  const id = Number(req.params.id);
  const r = db.prepare("UPDATE posts SET status='canceled', error='사용자가 취소', updated_at=? WHERE batch_id=? AND status='scheduled'").run(now(), id);
  refreshBatchStatus(id);
  audit('batch.cancel', { id, canceled: r.changes });
  res.json({ canceled: r.changes });
});

composeRouter.post('/batches/:id/republish', (req, res) => {
  res.json(republish(Number(req.params.id), req.body?.publish || {}));
});

composeRouter.post('/batches/:id/duplicate-draft', (req, res) => {
  const b = db.prepare('SELECT * FROM batches WHERE id = ?').get(Number(req.params.id));
  if (!b) return res.status(404).json({ error: '배치 없음' });
  const st = parseJson(b.state_json, {});
  res.json(saveBatch({ title: `${b.title || '배치'} 복사본`, state: st, drafts: st.drafts || [], publish: { mode: 'draft' } }));
});

composeRouter.delete('/batches/:id', (req, res) => {
  const id = Number(req.params.id);
  const pending = db.prepare("SELECT COUNT(*) c FROM posts WHERE batch_id = ? AND status IN ('scheduled','publishing')").get(id).c;
  if (pending) return res.status(409).json({ error: '예약/발행 중인 글이 있어 삭제할 수 없습니다. 먼저 취소하세요.' });
  db.prepare('DELETE FROM batches WHERE id = ?').run(id);
  audit('batch.delete', { id });
  res.json({ ok: true });
});

composeRouter.post('/posts/:id/retry', (req, res) => {
  const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: '글 없음' });
  if (!['failed', 'canceled'].includes(p.status)) return res.status(400).json({ error: '실패/취소된 글만 다시 시도할 수 있습니다' });
  db.prepare("UPDATE posts SET status='scheduled', attempts=0, error=NULL, next_run_at=?, updated_at=? WHERE id=?").run(now(), now(), p.id);
  db.prepare("UPDATE batches SET status='scheduled' WHERE id=?").run(p.batch_id);
  audit('post.retry', { id: p.id });
  res.json({ ok: true });
});

composeRouter.post('/posts/:id/cancel', (req, res) => {
  const r = db.prepare("UPDATE posts SET status='canceled', error='사용자가 취소', updated_at=? WHERE id=? AND status='scheduled'").run(now(), Number(req.params.id));
  const p = db.prepare('SELECT batch_id FROM posts WHERE id = ?').get(Number(req.params.id));
  if (p) refreshBatchStatus(p.batch_id);
  res.json({ canceled: r.changes });
});

composeRouter.patch('/posts/:id', (req, res) => {
  const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(Number(req.params.id));
  if (!p) return res.status(404).json({ error: '글 없음' });
  if (p.status !== 'scheduled') return res.status(400).json({ error: '예약 상태인 글만 수정할 수 있습니다' });
  const fields = {};
  if (Array.isArray(req.body?.items)) {
    const v = validateDrafts([{ accountId: p.account_id, postIndex: p.post_index, items: req.body.items }]);
    if (!v.ok) return res.status(400).json({ error: v.errors.map((e) => e.msg).join(' / ') });
    fields.threads_json = JSON.stringify(req.body.items);
  }
  if (req.body?.scheduledAt) {
    const at = Number(req.body.scheduledAt);
    if (!Number.isFinite(at)) return res.status(400).json({ error: '시간 형식 오류' });
    fields.scheduled_at = at;
    fields.next_run_at = at;
  }
  const keys = Object.keys(fields);
  if (keys.length) db.prepare(`UPDATE posts SET ${keys.map((k) => `${k}=@${k}`).join(', ')}, updated_at=@t WHERE id=@id`).run({ ...fields, t: now(), id: p.id });
  res.json({ ok: true });
});

// ---------- CSV 일괄 주제 → 임시저장 ----------
composeRouter.post('/batches/import-csv', (req, res) => {
  const rows = parseCsv(String(req.body?.csv || ''));
  if (!rows.length) return res.status(400).json({ error: 'CSV 내용이 없습니다' });
  const header = rows[0].map((h) => h.trim().toLowerCase());
  const hasHeader = header.includes('topic') || header.includes('주제');
  const idx = (names, d) => {
    const i = header.findIndex((h) => names.includes(h));
    return hasHeader && i >= 0 ? i : d;
  };
  const iTopic = idx(['topic', '주제'], 0);
  const iHi = idx(['highlights', '하이라이트', '포인트'], 1);
  const iType = idx(['type', '종류'], 2);
  const data = hasHeader ? rows.slice(1) : rows;
  const accountIds = (req.body?.accountIds || []).map(Number);
  const created = [];
  for (const r of data.slice(0, 200)) {
    const topic = (r[iTopic] || '').trim();
    if (!topic) continue;
    const postType = ['simple', 'expert', 'affiliate', 'coupang', 'regulated', 'manual'].includes((r[iType] || '').trim()) ? r[iType].trim() : 'simple';
    const state = { accountIds, topic, highlights: (r[iHi] || '').trim(), postType, mode: 'same', threadCount: 3, postsPerAccount: 1, toggles: {} };
    created.push(saveBatch({ title: topic.slice(0, 40), state, drafts: [], publish: { mode: 'draft' } }).id);
  }
  res.json({ created: created.length, ids: created });
});

// ---------- 캘린더 ----------
composeRouter.get('/schedule', (req, res) => {
  const from = req.query.from ? kstDateToMs(String(req.query.from)) : Date.now() - 7 * DAY;
  const to = req.query.to ? kstDateToMs(String(req.query.to)) + DAY : Date.now() + 31 * DAY;
  const rows = db.prepare(`SELECT p.id, p.batch_id, p.status, p.scheduled_at, p.next_run_at, p.published_at, p.permalink, p.error, p.dry_run, a.username, p.threads_json
    FROM posts p JOIN accounts a ON a.id = p.account_id
    WHERE COALESCE(p.published_at, p.next_run_at) BETWEEN ? AND ? ORDER BY COALESCE(p.published_at, p.next_run_at)`).all(from, to);
  res.json(rows.map(({ threads_json, ...r }) => ({ ...r, preview: (parseJson(threads_json, [])[0]?.text || '').slice(0, 60) })));
});
