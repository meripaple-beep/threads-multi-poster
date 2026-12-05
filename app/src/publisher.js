// 발행 워커: DB 에 저장된 작업을 단계별로 처리한다(재시작해도 이어서 진행).
// 단계: create(컨테이너 생성) → wait(영상 처리 대기) → publish(발행) → 다음 타래까지 지연 → ... → 완료
import { db, now, getSettings, getAccount, getAccountToken, parseJson, audit } from './db.js';
import * as api from './threads/api.js';
import { config } from './config.js';
import { notify } from './notify.js';
import { getMediaRows, mediaPublicUrl, ALLOWED_MIME } from './media.js';
import { extractUrls } from './lib/text.js';
import { MIN, HOUR, DAY, inQuietHours, quietEnd, kstStartOfDay, formatKst } from './lib/time.js';
import { dailyCapFor, markAccount } from './accounts.js';

let running = false;
export const workerState = { lastTickAt: 0, lastError: null, processed: 0 };

function savePost(id, fields) {
  const keys = Object.keys(fields);
  db.prepare(`UPDATE posts SET ${keys.map((k) => `${k} = @${k}`).join(', ')}, updated_at = @updated_at WHERE id = @id`)
    .run({ ...fields, updated_at: now(), id });
}

export function refreshBatchStatus(batchId) {
  const rows = db.prepare('SELECT status, COUNT(*) c FROM posts WHERE batch_id = ? GROUP BY status').all(batchId);
  const c = Object.fromEntries(rows.map((r) => [r.status, r.c]));
  const total = rows.reduce((s, r) => s + r.c, 0);
  const batch = db.prepare('SELECT status FROM batches WHERE id = ?').get(batchId);
  if (!batch || batch.status === 'draft') return;
  let status = 'scheduled';
  if (c.publishing) status = 'publishing';
  else if (c.scheduled) status = 'scheduled';
  else if ((c.published || 0) === total) status = 'done';
  else if ((c.canceled || 0) === total) status = 'canceled';
  else if (c.published) status = 'partial';
  else status = 'failed';
  db.prepare('UPDATE batches SET status = ?, updated_at = ? WHERE id = ?').run(status, now(), batchId);
}

function jitterMs(base, enabled) {
  if (!enabled) return base;
  return Math.max(30000, Math.round(base * (0.8 + Math.random() * 0.4)));
}

function itemMedia(item) {
  const list = [];
  for (const m of getMediaRows(item.mediaIds || [])) list.push({ type: ALLOWED_MIME[m.mime] || 'IMAGE', url: mediaPublicUrl(m) });
  for (const u of item.imageUrls || []) list.push({ type: 'IMAGE', url: u });
  return list.slice(0, 20);
}

/** 타래 1개의 컨테이너 생성. 반환: {containerId, hasVideo} */
async function createItemContainer({ token, userId, item, isRoot, replyTo, post }) {
  const media = itemMedia(item);
  const base = {};
  if (post.ai_label) base.is_made_with_ai = 'true';
  if (replyTo) base.reply_to_id = replyTo;
  if (isRoot && post.topic_tag) base.topic_tag = post.topic_tag;
  const text = String(item.text || '');
  if (!media.length) {
    const p = { ...base, media_type: 'TEXT', text };
    const url = extractUrls(text)[0];
    if (post.link_preview && url) p.link_attachment = url;
    const r = await api.createContainer(token, userId, p);
    return { containerId: r.id, hasVideo: false };
  }
  if (media.length === 1) {
    const m = media[0];
    const p = { ...base, media_type: m.type, text };
    if (m.type === 'VIDEO') p.video_url = m.url; else p.image_url = m.url;
    const r = await api.createContainer(token, userId, p);
    return { containerId: r.id, hasVideo: m.type === 'VIDEO' };
  }
  const children = [];
  for (const m of media) {
    const p = { media_type: m.type, is_carousel_item: 'true' };
    if (m.type === 'VIDEO') p.video_url = m.url; else p.image_url = m.url;
    const r = await api.createContainer(token, userId, p);
    children.push(r.id);
  }
  const r = await api.createContainer(token, userId, { ...base, media_type: 'CAROUSEL', children: children.join(','), text });
  return { containerId: r.id, hasVideo: media.some((m) => m.type === 'VIDEO') };
}

/** 첫 타래 발행 전 점검: 방해 금지, 하루 상한, API 한도. 미뤄야 하면 다음 실행 시각(ms) 반환 */
async function preflight(post, account, token) {
  const s = getSettings();
  const t = now();
  if (s.quiet.enabled && inQuietHours(t, s.quiet.start, s.quiet.end)) {
    if (s.quiet.mode === 'skip') return { cancel: '방해 금지 시간이라 건너뜀' };
    return { delayTo: quietEnd(t, s.quiet.start, s.quiet.end) + Math.round(Math.random() * 15 * MIN), reason: '방해 금지 시간' };
  }
  const cap = dailyCapFor(account, t);
  const todayCount = db.prepare("SELECT COUNT(*) c FROM posts WHERE account_id = ? AND status = 'published' AND published_at >= ?")
    .get(account.id, kstStartOfDay(t)).c;
  if (todayCount >= cap) {
    return { delayTo: kstStartOfDay(t) + DAY + 9 * HOUR + Math.round(Math.random() * 60 * MIN), reason: `하루 상한(${cap}개) 도달` };
  }
  if (!post.dry_run) {
    try {
      const lim = await api.getPublishingLimit(token, account.threads_user_id);
      const used = Number(lim.quota_usage || 0);
      const total = Number(lim.config?.quota_total || 250);
      if (used >= total - 1) return { delayTo: t + HOUR, reason: 'Threads API 하루 한도 도달' };
    } catch (e) {
      if (e.authError) throw e; // 아래 공통 오류 처리로
    }
  }
  return null;
}

export async function processPost(postRow) {
  const post = db.prepare('SELECT * FROM posts WHERE id = ?').get(postRow.id);
  if (!post || !['scheduled', 'publishing'].includes(post.status)) return;
  const account = getAccount(post.account_id);
  const items = parseJson(post.threads_json, []);
  const prog = { step: 0, phase: 'create', ids: [], polls: 0, ...parseJson(post.progress_json, {}) };
  const dry = Boolean(post.dry_run || config.dryRun);
  const s = getSettings();
  try {
    if (!account || (!dry && account.status !== 'active')) {
      throw Object.assign(new Error(`계정 @${account?.username || '?'} 이(가) 연결되어 있지 않습니다`), { fatal: true });
    }
    const token = dry ? null : getAccountToken(account);
    if (!items.length) throw Object.assign(new Error('발행할 내용이 없습니다'), { fatal: true });

    if (prog.step === 0 && prog.phase === 'create') {
      const pf = await preflight(post, account, token);
      if (pf?.cancel) {
        savePost(post.id, { status: 'canceled', error: pf.cancel });
        refreshBatchStatus(post.batch_id);
        return;
      }
      if (pf?.delayTo) {
        savePost(post.id, { next_run_at: pf.delayTo, error: `${pf.reason} → ${formatKst(pf.delayTo)} 로 미룸` });
        return;
      }
    }
    if (post.status === 'scheduled') {
      savePost(post.id, { status: 'publishing' });
      refreshBatchStatus(post.batch_id);
    }

    const item = items[prog.step];
    const replyTo = prog.step > 0 ? prog.ids[prog.step - 1] : null;

    if (prog.phase === 'create') {
      if (dry) {
        prog.containerId = `dry_c_${post.id}_${prog.step}`;
        prog.hasVideo = false;
      } else {
        const r = await createItemContainer({ token, userId: account.threads_user_id, item, isRoot: prog.step === 0, replyTo, post });
        prog.containerId = r.containerId;
        prog.hasVideo = r.hasVideo;
      }
      const hasMedia = (item.mediaIds?.length || 0) + (item.imageUrls?.length || 0) > 0;
      prog.phase = hasMedia && !dry ? 'wait' : 'publish';
      prog.polls = 0;
      // 문서 권장: 미디어는 약 30초 기다린 뒤 발행. 텍스트는 짧게 대기.
      savePost(post.id, { progress_json: JSON.stringify(prog), next_run_at: now() + (hasMedia && !dry ? 30000 : 3000), error: null });
      return;
    }

    if (prog.phase === 'wait') {
      const st = await api.getContainerStatus(token, prog.containerId);
      if (st.status === 'ERROR' || st.status === 'EXPIRED') {
        prog.phase = 'create';
        savePost(post.id, { progress_json: JSON.stringify(prog) });
        throw Object.assign(new Error(`미디어 처리 실패: ${st.error_message || st.status}`), { fatal: true });
      }
      if (st.status !== 'FINISHED' && st.status !== 'PUBLISHED') {
        prog.polls += 1;
        if (prog.polls > 10) {
          prog.phase = 'create';
          savePost(post.id, { progress_json: JSON.stringify(prog) });
          throw new Error('미디어 처리가 10분 넘게 끝나지 않았습니다');
        }
        savePost(post.id, { progress_json: JSON.stringify(prog), next_run_at: now() + 60000 });
        return;
      }
      prog.phase = 'publish';
    }

    if (prog.phase === 'publish') {
      let mediaId;
      if (dry) mediaId = `dry_${post.id}_${prog.step}_${Math.random().toString(36).slice(2, 8)}`;
      else mediaId = (await api.publishContainer(token, account.threads_user_id, prog.containerId)).id;
      prog.ids[prog.step] = mediaId;
      prog.step += 1;
      prog.phase = 'create';
      prog.containerId = null;
      const fields = { progress_json: JSON.stringify(prog), attempts: 0, error: null };
      if (prog.step === 1) {
        fields.root_media_id = mediaId;
        fields.published_at = now();
      }
      if (prog.step >= items.length) {
        fields.status = 'published';
        if (!dry) {
          try { fields.permalink = (await api.getMedia(token, fields.root_media_id || post.root_media_id, 'id,permalink')).permalink || null; } catch { /* 링크는 없어도 됨 */ }
        }
        savePost(post.id, fields);
        refreshBatchStatus(post.batch_id);
        workerState.processed += 1;
        audit('post.published', { postId: post.id, account: account.username, dry });
        await notify({ level: 'success', event: 'published', title: `@${account.username} 발행 완료${dry ? ' (모의)' : ''}`, body: fields.permalink || post.permalink || '' });
        return;
      }
      fields.next_run_at = now() + jitterMs(post.thread_delay_ms, Boolean(post.jitter));
      savePost(post.id, fields);
    }
  } catch (e) {
    await handleFailure(post, account, prog, e, s);
  }
}

async function handleFailure(post, account, prog, e, s) {
  const attempts = post.attempts + 1;
  const msg = String(e.message || e).slice(0, 500);
  if (e.authError && account) {
    markAccount(account.id, 'expired', '토큰 오류 — 다시 연결하세요');
    await notify({ level: 'error', event: 'disconnected', title: `@${account.username} 연결 끊김`, body: msg });
  }
  const max = s.retry.maxAttempts || 3;
  if (!e.fatal && !e.authError && e.rateLimited && attempts <= max + 3) {
    savePost(post.id, { attempts, error: `한도 초과 — 30분 뒤 재시도: ${msg}`, next_run_at: now() + 30 * MIN, progress_json: JSON.stringify(prog) });
    return;
  }
  if (!e.fatal && !e.authError && attempts < max) {
    const wait = Math.min(30 * MIN, 2 ** attempts * MIN);
    savePost(post.id, { attempts, error: `재시도 예정(${attempts}/${max}): ${msg}`, next_run_at: now() + wait, progress_json: JSON.stringify(prog) });
    return;
  }
  const partial = prog.step > 0 ? ` (타래 ${prog.step}개는 이미 게시됨)` : '';
  savePost(post.id, { status: 'failed', attempts, error: msg + partial, progress_json: JSON.stringify(prog) });
  refreshBatchStatus(post.batch_id);
  audit('post.failed', { postId: post.id, error: msg });
  await notify({ level: 'error', event: 'failed', title: `@${account?.username || '?'} 발행 실패`, body: msg + partial });
}

export async function workerTick() {
  if (running) return;
  running = true;
  workerState.lastTickAt = now();
  try {
    const due = db.prepare("SELECT id FROM posts WHERE status IN ('scheduled','publishing') AND next_run_at <= ? ORDER BY next_run_at LIMIT 30").all(now());
    for (const p of due) await processPost(p);
    workerState.lastError = null;
  } catch (e) {
    workerState.lastError = e.message;
    console.error('[worker]', e);
  } finally {
    running = false;
  }
}
