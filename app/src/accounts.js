// Threads 계정 연결(OAuth)·토큰 갱신·상태 동기화.
import { db, now, audit, getAccountToken, getSettings } from './db.js';
import { encrypt, randomToken } from './lib/crypto.js';
import { config } from './config.js';
import * as api from './threads/api.js';
import { notify } from './notify.js';
import { DAY, HOUR } from './lib/time.js';

export function createOAuthState() {
  const state = randomToken(18);
  db.prepare('DELETE FROM oauth_states WHERE created_at < ?').run(now() - HOUR);
  db.prepare('INSERT INTO oauth_states (state, created_at) VALUES (?, ?)').run(state, now());
  return state;
}

export function consumeOAuthState(state) {
  const row = db.prepare('SELECT * FROM oauth_states WHERE state = ?').get(String(state || ''));
  if (!row) return false;
  db.prepare('DELETE FROM oauth_states WHERE state = ?').run(row.state);
  return now() - row.created_at < HOUR;
}

export function threadsConfigured() {
  return Boolean(config.threadsAppId && config.threadsAppSecret && config.threadsRedirectUri);
}

/** OAuth code → 장기 토큰 → 프로필 조회 → 계정 저장/갱신 */
export async function connectWithCode(code) {
  const short = await api.exchangeCode(code);
  const long = await api.exchangeLongLived(short.access_token);
  const token = long.access_token;
  const me = await api.getMe(token);
  const t = now();
  const expiresAt = t + (Number(long.expires_in) || 60 * 24 * 3600) * 1000;
  const existing = db.prepare('SELECT * FROM accounts WHERE threads_user_id = ?').get(String(me.id));
  if (existing) {
    db.prepare(`UPDATE accounts SET username=?, name=?, profile_pic=?, token_enc=?, token_expires_at=?, token_refreshed_at=?,
      status='active', status_msg=NULL, last_sync_at=?, updated_at=? WHERE id=?`)
      .run(me.username, me.name || null, me.threads_profile_picture_url || null, encrypt(token), expiresAt, t, t, t, existing.id);
    audit('account.reconnect', { username: me.username });
    return db.prepare('SELECT * FROM accounts WHERE id = ?').get(existing.id);
  }
  const count = db.prepare('SELECT COUNT(*) c FROM accounts').get().c;
  const maxOrder = db.prepare('SELECT COALESCE(MAX(sort_order), 0) m FROM accounts').get().m;
  const info = db.prepare(`INSERT INTO accounts (threads_user_id, username, name, profile_pic, token_enc, token_expires_at, token_refreshed_at,
      status, is_primary, sort_order, warmup_started_at, last_sync_at, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`)
    .run(String(me.id), me.username, me.name || null, me.threads_profile_picture_url || null, encrypt(token), expiresAt, t,
      count === 0 ? 1 : 0, maxOrder + 1, t, t, t, t);
  audit('account.connect', { username: me.username });
  return db.prepare('SELECT * FROM accounts WHERE id = ?').get(info.lastInsertRowid);
}

export function markAccount(id, status, msg) {
  db.prepare('UPDATE accounts SET status=?, status_msg=?, updated_at=? WHERE id=?').run(status, msg || null, now(), id);
}

export async function refreshAccountToken(account) {
  const token = getAccountToken(account);
  if (!token) throw new Error('저장된 토큰이 없습니다');
  const r = await api.refreshLongLived(token);
  const t = now();
  db.prepare('UPDATE accounts SET token_enc=?, token_expires_at=?, token_refreshed_at=?, status=\'active\', status_msg=NULL, updated_at=? WHERE id=?')
    .run(encrypt(r.access_token), t + (Number(r.expires_in) || 60 * 24 * 3600) * 1000, t, t, account.id);
  audit('account.token_refresh', { username: account.username });
}

export async function syncAccount(account) {
  const token = getAccountToken(account);
  if (!token) {
    markAccount(account.id, 'disconnected', '토큰 없음 — 다시 연결하세요');
    return;
  }
  try {
    const me = await api.getMe(token);
    db.prepare("UPDATE accounts SET username=?, name=?, profile_pic=?, status='active', status_msg=NULL, last_sync_at=?, updated_at=? WHERE id=?")
      .run(me.username, me.name || null, me.threads_profile_picture_url || null, now(), now(), account.id);
  } catch (e) {
    if (e.authError) {
      const wasActive = account.status === 'active';
      markAccount(account.id, 'expired', '연결이 끊겼습니다. [다시 연결]을 눌러 주세요.');
      if (wasActive) await notify({ level: 'error', event: 'disconnected', title: `@${account.username} 연결 끊김`, body: e.message });
    } else {
      markAccount(account.id, 'error', e.message.slice(0, 200));
    }
  }
}

/**
 * 하루 몇 번 실행: 7일 이상 지난 토큰은 갱신(권한 유효기간도 연장), 만료 임박이면 알림.
 */
export async function maintainAccounts() {
  const accounts = db.prepare("SELECT * FROM accounts WHERE token_enc IS NOT NULL ORDER BY sort_order").all();
  const t = now();
  for (const a of accounts) {
    if (a.token_expires_at && a.token_expires_at < t) {
      if (a.status !== 'expired') {
        markAccount(a.id, 'expired', '토큰이 만료되었습니다. 다시 연결하세요.');
        await notify({ level: 'error', event: 'disconnected', title: `@${a.username} 토큰 만료`, body: '계정 관리에서 다시 연결해 주세요.' });
      }
      continue;
    }
    const age = t - (a.token_refreshed_at || 0);
    const left = (a.token_expires_at || 0) - t;
    if (age > 7 * DAY || left < 15 * DAY) {
      try {
        await refreshAccountToken(a);
      } catch (e) {
        if (left < 7 * DAY) {
          await notify({ level: 'warn', event: 'tokenExpiring', title: `@${a.username} 토큰 갱신 실패`, body: `${Math.max(0, Math.floor(left / DAY))}일 뒤 만료. ${e.message}` });
        }
      }
    }
    await syncAccount(db.prepare('SELECT * FROM accounts WHERE id = ?').get(a.id));
  }
}

/** 웜업(새 계정 점진 증가)과 하루 상한을 합친 오늘 상한 */
export function dailyCapFor(account, atMs = now()) {
  const s = getSettings().caps;
  let cap = account.daily_cap || s.dailyCap || 10;
  if (account.warmup_enabled) {
    const days = Math.floor((atMs - (account.warmup_started_at || account.created_at)) / DAY);
    const ramp = s.warmupDays || [];
    if (days < ramp.length) cap = Math.min(cap, ramp[days]);
  }
  return cap;
}
