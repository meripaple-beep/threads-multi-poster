// 인사이트 수집(계정 일별 + 게시물별)과 대시보드 집계.
import { db, now, getAccountToken } from './db.js';
import * as api from './threads/api.js';
import { DAY, kstDateStr, kstDateToMs, kstStartOfDay, kstParts } from './lib/time.js';

const USER_METRICS = 'views,likes,replies,reposts,quotes,clicks';
const EARLIEST = 1712991600; // Meta 문서: 이 시각 이전 since/until 불가

const upsertDaily = db.prepare(`INSERT INTO insights_account_daily (account_id, date, views, likes, replies, reposts, quotes, clicks, followers_count, fetched_at)
  VALUES (@account_id, @date, @views, @likes, @replies, @reposts, @quotes, @clicks, @followers_count, @fetched_at)
  ON CONFLICT(account_id, date) DO UPDATE SET views=excluded.views, likes=excluded.likes, replies=excluded.replies, reposts=excluded.reposts,
  quotes=excluded.quotes, clicks=excluded.clicks, followers_count=COALESCE(excluded.followers_count, insights_account_daily.followers_count), fetched_at=excluded.fetched_at`);

const upsertPost = db.prepare(`INSERT INTO insights_post (media_id, post_id, account_id, views, likes, replies, reposts, quotes, shares, fetched_at)
  VALUES (@media_id, @post_id, @account_id, @views, @likes, @replies, @reposts, @quotes, @shares, @fetched_at)
  ON CONFLICT(media_id) DO UPDATE SET views=excluded.views, likes=excluded.likes, replies=excluded.replies, reposts=excluded.reposts,
  quotes=excluded.quotes, shares=excluded.shares, fetched_at=excluded.fetched_at`);

export async function collectAccount(account, { backfillDays = 14 } = {}) {
  const token = getAccountToken(account);
  if (!token) return;
  const t = now();
  const has = db.prepare('SELECT COUNT(*) c FROM insights_account_daily WHERE account_id = ?').get(account.id).c;
  const days = has ? 2 : backfillDays; // 처음엔 과거 14일, 이후엔 어제·오늘만
  for (let i = days - 1; i >= 0; i--) {
    const dayStart = kstStartOfDay(t) - i * DAY;
    const since = Math.max(EARLIEST, Math.floor(dayStart / 1000));
    const until = Math.floor(Math.min(dayStart + DAY - 1000, t) / 1000);
    if (until <= since) continue;
    const r = api.flattenInsights(await api.getUserInsights(token, account.threads_user_id, USER_METRICS, since, until));
    let followers = null;
    if (i === 0) {
      try { followers = api.flattenInsights(await api.getUserInsights(token, account.threads_user_id, 'followers_count')).followers_count ?? null; } catch { /* 무시 */ }
    }
    upsertDaily.run({
      account_id: account.id, date: kstDateStr(dayStart), views: r.views || 0, likes: r.likes || 0, replies: r.replies || 0,
      reposts: r.reposts || 0, quotes: r.quotes || 0, clicks: r.clicks || 0, followers_count: followers, fetched_at: now(),
    });
  }
  const posts = db.prepare("SELECT id, root_media_id FROM posts WHERE account_id = ? AND status = 'published' AND dry_run = 0 AND root_media_id IS NOT NULL AND published_at >= ?")
    .all(account.id, t - 30 * DAY);
  for (const p of posts) {
    try {
      const r = api.flattenInsights(await api.getMediaInsights(token, p.root_media_id));
      upsertPost.run({ media_id: p.root_media_id, post_id: p.id, account_id: account.id, views: r.views || 0, likes: r.likes || 0, replies: r.replies || 0, reposts: r.reposts || 0, quotes: r.quotes || 0, shares: r.shares || 0, fetched_at: now() });
    } catch (e) {
      if (e.authError) throw e;
    }
  }
}

export async function collectAll() {
  const accounts = db.prepare("SELECT * FROM accounts WHERE status = 'active' ORDER BY sort_order").all();
  const errors = [];
  for (const a of accounts) {
    try { await collectAccount(a); } catch (e) { errors.push(`@${a.username}: ${e.message}`); }
  }
  return { accounts: accounts.length, errors };
}

export function summary({ days = 7, accountId } = {}) {
  const from = kstDateStr(now() - (days - 1) * DAY);
  const where = accountId ? 'AND d.account_id = @accountId' : '';
  const params = { from, accountId: accountId ? Number(accountId) : undefined };
  const perAccount = db.prepare(`SELECT a.id, a.username, SUM(d.views) views, SUM(d.likes) likes, SUM(d.replies) replies, SUM(d.reposts) reposts,
      SUM(d.quotes) quotes, SUM(d.clicks) clicks,
      (SELECT followers_count FROM insights_account_daily x WHERE x.account_id = a.id AND x.followers_count IS NOT NULL ORDER BY date DESC LIMIT 1) followers
    FROM accounts a LEFT JOIN insights_account_daily d ON d.account_id = a.id AND d.date >= @from
    WHERE 1=1 ${accountId ? 'AND a.id = @accountId' : ''} GROUP BY a.id ORDER BY a.sort_order`).all(params);
  const daily = db.prepare(`SELECT d.date, SUM(d.views) views, SUM(d.likes) likes, SUM(d.replies) replies, SUM(d.clicks) clicks
    FROM insights_account_daily d WHERE d.date >= @from ${where} GROUP BY d.date ORDER BY d.date`).all(params);
  const total = perAccount.reduce((s, a) => {
    for (const k of ['views', 'likes', 'replies', 'reposts', 'quotes', 'clicks', 'followers']) s[k] += Number(a[k] || 0);
    return s;
  }, { views: 0, likes: 0, replies: 0, reposts: 0, quotes: 0, clicks: 0, followers: 0 });
  const topPosts = db.prepare(`SELECT i.*, a.username, p.permalink, p.published_at, p.threads_json FROM insights_post i
    JOIN accounts a ON a.id = i.account_id LEFT JOIN posts p ON p.id = i.post_id
    WHERE (p.published_at IS NULL OR p.published_at >= @fromMs) ${accountId ? 'AND i.account_id = @accountId' : ''}
    ORDER BY i.views DESC LIMIT 10`).all({ ...params, fromMs: kstDateToMs(from) })
    .map((r) => {
      let preview = '';
      try { preview = JSON.parse(r.threads_json || '[]')[0]?.text?.slice(0, 80) || ''; } catch { /* 무시 */ }
      const { threads_json: _tj, ...rest } = r;
      return { ...rest, preview };
    });
  return { days, from, total, perAccount, daily, topPosts, followerGrowth: followerGrowth(accountId) };
}

/** 주간 팔로워 증가 (최근 8주) */
export function followerGrowth(accountId) {
  const rows = db.prepare(`SELECT date, SUM(followers_count) f FROM insights_account_daily WHERE followers_count IS NOT NULL
    ${accountId ? 'AND account_id = ?' : ''} GROUP BY date ORDER BY date`).all(...(accountId ? [Number(accountId)] : []));
  const weeks = [];
  for (let w = 7; w >= 0; w--) {
    const end = kstDateStr(now() - w * 7 * DAY);
    const start = kstDateStr(now() - (w + 1) * 7 * DAY);
    const last = [...rows].reverse().find((r) => r.date <= end);
    const first = [...rows].reverse().find((r) => r.date <= start);
    if (last) weeks.push({ weekEnding: end, followers: last.f, growth: first ? last.f - first.f : null });
  }
  return weeks;
}

/** 발행 시간대별 평균 조회수 → 추천 시간 Top 3 */
export function bestTimes(accountId) {
  const rows = db.prepare(`SELECT p.published_at, i.views FROM insights_post i JOIN posts p ON p.id = i.post_id
    WHERE p.published_at IS NOT NULL ${accountId ? 'AND i.account_id = ?' : ''}`).all(...(accountId ? [Number(accountId)] : []));
  const buckets = Array.from({ length: 24 }, (_, h) => ({ hour: h, n: 0, sum: 0 }));
  for (const r of rows) {
    const h = kstParts(r.published_at).hh;
    buckets[h].n += 1;
    buckets[h].sum += r.views || 0;
  }
  const scored = buckets.filter((b) => b.n > 0).map((b) => ({ hour: b.hour, posts: b.n, avgViews: Math.round(b.sum / b.n) }));
  return { sample: rows.length, top: [...scored].sort((a, b) => b.avgViews - a.avgViews).slice(0, 3), all: scored };
}
