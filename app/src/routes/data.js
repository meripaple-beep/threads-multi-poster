import { Router } from 'express';
import { db, getAccount, getAccountToken, audit } from '../db.js';
import * as api from '../threads/api.js';
import { summary, bestTimes, collectAll } from '../insights.js';
import { googleTrends, googleNews, naverNews, naverShoppingThemes } from '../trends.js';
import { topicIdeas, suggestReply } from '../ai/content.js';
import * as coupang from '../coupang.js';
import { sleep } from '../lib/text.js';
import { kstDateStr, DAY } from '../lib/time.js';

export const dataRouter = Router();

function accountOr404(req, res) {
  const a = getAccount(Number(req.query.accountId || req.body?.accountId));
  if (!a) { res.status(404).json({ error: '계정을 선택하세요' }); return null; }
  return { a, token: getAccountToken(a) };
}

// ---------- 인사이트 ----------
dataRouter.get('/insights/summary', (req, res) => {
  res.json(summary({ days: [7, 14, 30].includes(Number(req.query.days)) ? Number(req.query.days) : 7, accountId: req.query.accountId || undefined }));
});
dataRouter.get('/insights/best-times', (req, res) => res.json(bestTimes(req.query.accountId || undefined)));
dataRouter.post('/insights/collect', async (_req, res) => res.json(await collectAll()));

// ---------- 답글 / 멘션 ----------
dataRouter.get('/replies/posts', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  const r = await api.getUserThreads(ctx.token, ctx.a.threads_user_id, 25);
  res.json(r.data || []);
});
dataRouter.get('/replies/:mediaId', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  const r = req.query.all === '1' ? await api.getConversation(ctx.token, req.params.mediaId) : await api.getReplies(ctx.token, req.params.mediaId);
  res.json(r.data || []);
});
dataRouter.post('/replies/:replyId/hide', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  await api.manageReply(ctx.token, req.params.replyId, Boolean(req.body?.hide));
  audit('reply.hide', { replyId: req.params.replyId, hide: Boolean(req.body?.hide) });
  res.json({ ok: true });
});
dataRouter.post('/replies/respond', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  const text = String(req.body?.text || '').trim();
  if (!text || !req.body?.replyToId) return res.status(400).json({ error: '답글 내용과 대상이 필요합니다' });
  const c = await api.createContainer(ctx.token, ctx.a.threads_user_id, { media_type: 'TEXT', text, reply_to_id: req.body.replyToId });
  await sleep(3000);
  const p = await api.publishContainer(ctx.token, ctx.a.threads_user_id, c.id);
  audit('reply.respond', { account: ctx.a.username, replyTo: req.body.replyToId, id: p.id });
  res.json({ id: p.id });
});
dataRouter.post('/replies/suggest', async (req, res) => {
  const persona = req.body?.personaId ? db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(req.body.personaId)) : null;
  res.json({ text: await suggestReply({ postText: req.body?.postText, replyText: req.body?.replyText, persona }) });
});
dataRouter.get('/mentions', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  const r = await api.getMentions(ctx.token, ctx.a.threads_user_id);
  res.json(r.data || []);
});
dataRouter.post('/threads/:mediaId/delete', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  const r = await api.deleteMedia(ctx.token, req.params.mediaId);
  db.prepare("UPDATE posts SET error = '스레드에서 삭제됨' WHERE root_media_id = ?").run(req.params.mediaId);
  audit('threads.delete', { mediaId: req.params.mediaId });
  res.json(r);
});
dataRouter.get('/threads/limit', async (req, res) => {
  const ctx = accountOr404(req, res); if (!ctx) return;
  res.json(await api.getPublishingLimit(ctx.token, ctx.a.threads_user_id));
});

// ---------- 트렌드 ----------
dataRouter.get('/trends/google', async (_req, res) => res.json(await googleTrends()));
dataRouter.get('/trends/news', async (req, res) => {
  const q = String(req.query.q || '');
  if (req.query.source === 'naver') return res.json(await naverNews(q || '트렌드'));
  res.json(await googleNews(q));
});
dataRouter.get('/trends/naver-shopping', async (_req, res) => res.json(await naverShoppingThemes()));
dataRouter.post('/ai/topic-ideas', async (req, res) => {
  res.json(await topicIdeas({ trends: req.body?.trends || [], niche: req.body?.niche, count: Number(req.body?.count) || 5 }));
});

// ---------- 쿠팡 ----------
dataRouter.get('/coupang/status', (_req, res) => res.json({ configured: coupang.coupangConfigured(), categories: coupang.COUPANG_CATEGORIES }));
dataRouter.get('/coupang/search', async (req, res) => {
  const keyword = String(req.query.keyword || '').trim();
  if (!keyword) return res.status(400).json({ error: '검색어를 입력하세요' });
  res.json(await coupang.searchProducts(keyword, req.query.limit));
});
dataRouter.get('/coupang/goldbox', async (_req, res) => res.json(await coupang.goldbox()));
dataRouter.get('/coupang/best', async (req, res) => res.json(await coupang.bestCategory(String(req.query.categoryId || '1014'))));
dataRouter.post('/coupang/deeplink', async (req, res) => res.json(await coupang.deeplink((req.body?.urls || []).slice(0, 20))));
dataRouter.get('/coupang/report', async (req, res) => {
  const days = Math.min(30, Math.max(1, Number(req.query.days) || 7));
  const fmt = (ms) => kstDateStr(ms).replaceAll('-', '');
  const end = fmt(Date.now() - DAY);
  const start = fmt(Date.now() - days * DAY);
  const [commission, clicks] = await Promise.all([coupang.report('commission', start, end), coupang.report('clicks', start, end)]);
  const sum = (rows, key) => rows.reduce((s, r) => s + (Number(r[key]) || 0), 0);
  res.json({ start, end, totalCommission: sum(commission, 'commission'), totalClicks: sum(clicks, 'click'), commission, clicks });
});
