// 스마트 멀티에디터 서버 로직: AI 초안 생성, 검증, 배치 저장/예약.
import { db, now, getSettings, audit, parseJson } from './db.js';
import { generatePosts } from './ai/content.js';
import { assembleThreads } from './affiliate.js';
import { imagesForAi } from './media.js';
import { checkBanned } from './presets/compliance.js';
import { threadsLength, similarity, extractUrls, mapLimit, THREADS_TEXT_LIMIT } from './lib/text.js';
import { planSchedule } from './planner.js';
import { MIN, parseKstLocal } from './lib/time.js';

function personaById(id) {
  return id ? db.prepare('SELECT * FROM personas WHERE id = ?').get(Number(id)) : null;
}

function templateBody(id, accountId) {
  let tplId = id;
  if (!tplId && accountId) tplId = db.prepare('SELECT default_template_id FROM accounts WHERE id = ?').get(accountId)?.default_template_id;
  const row = tplId ? db.prepare('SELECT body FROM affiliate_templates WHERE id = ?').get(Number(tplId)) : null;
  return row?.body || db.prepare('SELECT body FROM affiliate_templates ORDER BY is_preset DESC, id LIMIT 1').get()?.body;
}

/** 계정·글 순번별 페르소나: personaRotation[accountId][postIndex-1] → 없으면 계정 기본 → 없으면 공통 */
function personaFor(state, accountId, postIndex) {
  const rot = state.personaRotation?.[accountId] || [];
  const id = rot[postIndex - 1] || rot[0] || db.prepare('SELECT default_persona_id FROM accounts WHERE id = ?').get(accountId)?.default_persona_id || state.personaId;
  return personaById(id);
}

/**
 * state (UI 상태):
 * { accountIds, mode:'same'|'per_account', topic, highlights, guide, perAccountTopics:{[id]:{topic,highlights}},
 *   postType, products:[], linkPosition, templateId, regulatedCategory, referenceText, referencePost,
 *   threadCount, postsPerAccount, personaId, personaRotation:{[id]:[personaId...]}, versions:boolean,
 *   mediaIds:[], toggles:{vision, webSearch, coupangImage, linkPreview}, aiLabel, manualThreads:[...] }
 * 반환 drafts: [{accountId, postIndex, personaId, topicTag, items:[{text,kind,mediaIds,imageUrls}], warnings:[]}]
 */
export async function generateDrafts(state) {
  const s = getSettings();
  const accountIds = (state.accountIds || []).map(Number).filter(Boolean);
  if (!accountIds.length) throw new Error('계정을 1개 이상 선택하세요');
  const threadCount = Math.min(10, Math.max(1, Number(state.threadCount) || 1));
  const postsPerAccount = Math.min(10, Math.max(1, Number(state.postsPerAccount) || 1));
  const toggles = state.toggles || {};
  const images = toggles.vision ? imagesForAi(state.mediaIds || []) : [];
  const products = (state.products || []).slice(0, 3);
  const baseSpec = {
    postType: state.postType || 'simple', topic: state.topic, highlights: state.highlights, guide: state.guide,
    products, regulatedCategory: state.regulatedCategory, referenceText: state.referenceText, referencePost: state.referencePost,
  };
  if (baseSpec.postType !== 'manual' && !baseSpec.topic && state.mode !== 'per_account' && !products.length) throw new Error('주제를 입력하세요');
  if ((baseSpec.postType === 'affiliate' || baseSpec.postType === 'coupang') && !products.some((p) => p.name)) throw new Error('제품을 1개 이상 입력하세요');
  if (baseSpec.postType === 'affiliate' && products.some((p) => p.name && !p.points)) throw new Error('제휴마케팅은 제품마다 셀링포인트(특징)가 필요합니다');
  if (baseSpec.postType === 'regulated' && !state.regulatedCategory) throw new Error('심의 업종을 선택하세요');

  const bodyFor = new Map(); // key `${accountId}:${postIndex}` → {threads, topic_tag}
  if (baseSpec.postType === 'manual') {
    const manual = (state.manualThreads || []).map((t) => String(t || '')).filter((t) => t.trim());
    if (!manual.length) throw new Error('직접 작성 모드에서는 타래 내용을 입력하세요');
    for (const id of accountIds) for (let k = 1; k <= postsPerAccount; k++) bodyFor.set(`${id}:${k}`, { threads: manual, topic_tag: state.topicTag || '' });
  } else {
    const perAccount = state.mode === 'per_account';
    const distinct = perAccount || state.versions !== false;
    const jobs = distinct ? accountIds.map((id, i) => ({ id, versionNo: accountIds.length > 1 ? i + 1 : 0 })) : [{ id: accountIds[0], versionNo: 0 }];
    const results = await mapLimit(jobs, s.ai.concurrency || 3, async (job) => {
      const spec = perAccount ? { ...baseSpec, ...(state.perAccountTopics?.[job.id] || {}) } : baseSpec;
      // 같은 계정의 글 1..N 은 한 번에 생성 (페르소나는 1번 글 기준; 순번별 페르소나가 다르면 글마다 따로 생성)
      const personas = Array.from({ length: postsPerAccount }, (_, k) => personaFor(state, job.id, k + 1));
      const samePersona = personas.every((p) => (p?.id || 0) === (personas[0]?.id || 0));
      if (samePersona) {
        return { id: job.id, posts: await generatePosts({ spec, persona: personas[0], threadCount, postsCount: postsPerAccount, images, webSearch: Boolean(toggles.webSearch), versionNo: job.versionNo }) };
      }
      const posts = [];
      for (let k = 0; k < postsPerAccount; k++) {
        const [p] = await generatePosts({ spec, persona: personas[k], threadCount, postsCount: 1, images, webSearch: Boolean(toggles.webSearch), versionNo: job.versionNo });
        posts.push(p);
      }
      return { id: job.id, posts };
    });
    if (distinct) {
      for (const r of results) r.posts.forEach((p, k) => bodyFor.set(`${r.id}:${k + 1}`, p));
      if (s.similarity.enabled && accountIds.length > 1 && !perAccount) await dedupeSimilar({ accountIds, postsPerAccount, bodyFor, baseSpec, state, threadCount, images, toggles });
    } else {
      for (const id of accountIds) results[0].posts.forEach((p, k) => bodyFor.set(`${id}:${k + 1}`, p));
    }
  }

  const drafts = [];
  for (const accountId of accountIds) {
    for (let k = 1; k <= postsPerAccount; k++) {
      const body = bodyFor.get(`${accountId}:${k}`);
      if (!body) continue;
      const { items, warnings } = assembleThreads({
        bodyTexts: body.threads, postType: baseSpec.postType, products, templateBody: templateBody(state.templateId, accountId),
        linkPosition: state.linkPosition || s.compose.linkPosition, regulatedCategory: state.regulatedCategory,
        mediaIds: state.mediaIds || [], coupangImage: Boolean(toggles.coupangImage) && baseSpec.postType === 'coupang',
      });
      drafts.push({ accountId, postIndex: k, personaId: personaFor(state, accountId, k)?.id || null, topicTag: body.topic_tag || '', items, warnings });
    }
  }
  return { drafts, validation: validateDrafts(drafts, state.regulatedCategory) };
}

async function dedupeSimilar({ accountIds, postsPerAccount, bodyFor, baseSpec, state, threadCount, images, toggles }) {
  const th = getSettings().similarity.threshold || 0.55;
  for (let k = 1; k <= postsPerAccount; k++) {
    const seen = [];
    for (const id of accountIds) {
      const key = `${id}:${k}`;
      const cur = bodyFor.get(key);
      const text = cur.threads.join('\n');
      const tooClose = seen.filter((t) => similarity(t, text) >= th);
      if (tooClose.length) {
        try {
          const [p] = await generatePosts({ spec: baseSpec, persona: personaFor(state, id, k), threadCount, postsCount: 1, images, webSearch: Boolean(toggles.webSearch), versionNo: accountIds.indexOf(id) + 1, avoidTexts: tooClose });
          bodyFor.set(key, p);
        } catch { /* 재생성 실패하면 원본 유지 (검증에서 경고) */ }
      }
      seen.push(bodyFor.get(key).threads.join('\n'));
    }
  }
}

/** 빈 타래, 500자 초과, 링크 5개 초과, 금지 표현, 계정 간 유사도 */
export function validateDrafts(drafts, regulatedCategory) {
  const errors = [];
  const warnings = [];
  const th = getSettings().similarity.threshold || 0.55;
  drafts.forEach((d, di) => {
    if (!d.items?.length) errors.push({ draft: di, msg: '타래가 없습니다' });
    (d.items || []).forEach((it, ti) => {
      const len = threadsLength(it.text);
      const hasMedia = (it.mediaIds?.length || 0) + (it.imageUrls?.length || 0) > 0;
      if (!String(it.text || '').trim() && !hasMedia) errors.push({ draft: di, thread: ti, msg: `${ti + 1}번째 타래가 비어 있습니다` });
      if (len > THREADS_TEXT_LIMIT) errors.push({ draft: di, thread: ti, msg: `${ti + 1}번째 타래가 ${len}자입니다(최대 500자)` });
      if (extractUrls(it.text).length > 5) errors.push({ draft: di, thread: ti, msg: '링크는 한 타래에 5개까지만 가능합니다' });
      const media = (it.mediaIds?.length || 0) + (it.imageUrls?.length || 0);
      if (media > 20) errors.push({ draft: di, thread: ti, msg: '사진·영상은 20개까지만 가능합니다' });
      if (it.kind === 'body') {
        const hits = checkBanned(it.text, regulatedCategory);
        if (hits.length) warnings.push({ draft: di, thread: ti, msg: `주의 표현: ${hits.join(', ')}` });
      }
    });
  });
  for (let i = 0; i < drafts.length; i++) {
    for (let j = i + 1; j < drafts.length; j++) {
      if (drafts[i].accountId === drafts[j].accountId || drafts[i].postIndex !== drafts[j].postIndex) continue;
      const a = drafts[i].items.filter((x) => x.kind === 'body').map((x) => x.text).join('\n');
      const b = drafts[j].items.filter((x) => x.kind === 'body').map((x) => x.text).join('\n');
      const sim = similarity(a, b);
      if (sim >= th) warnings.push({ draft: j, msg: `다른 계정 글과 너무 비슷합니다(유사도 ${Math.round(sim * 100)}%). 스팸 판정 위험이 있어요.` });
    }
  }
  return { ok: errors.length === 0, errors, warnings };
}

export function publishOptions(input = {}) {
  const p = getSettings().publish;
  return {
    mode: input.mode === 'now' || input.mode === 'schedule' ? input.mode : 'draft',
    startAt: input.mode === 'schedule' ? (typeof input.startAt === 'number' ? input.startAt : parseKstLocal(input.startAt)) : Date.now(),
    accountGapMin: Number(input.accountGapMin ?? p.accountGapMin),
    postGapHours: Math.min(24, Math.max(1, Number(input.postGapHours ?? p.postGapHours))),
    threadDelayMin: Math.max(0.5, Number(input.threadDelayMin ?? p.threadDelayMin)),
    jitterEnabled: Boolean(input.jitterEnabled ?? p.jitterEnabled),
    jitterMin: Number(input.jitterMin ?? p.jitterMin),
    dryRun: Boolean(input.dryRun),
  };
}

export function previewPlan(accountIds, postsPerAccount, opts) {
  const s = getSettings();
  return planSchedule({
    accountIds, postsPerAccount, startAt: opts.startAt, accountGapMin: opts.accountGapMin, postGapHours: opts.postGapHours,
    jitterMin: opts.jitterEnabled ? opts.jitterMin : 0, quiet: s.quiet,
  });
}

/** 배치 저장 + (예약/즉시면) posts 생성 */
export function saveBatch({ batchId, title, state, drafts, publish }) {
  const opts = publishOptions(publish);
  if (opts.mode === 'schedule' && !Number.isFinite(opts.startAt)) throw new Error('예약 시간을 확인하세요');
  const t = now();
  const postType = state?.postType || 'simple';
  const run = db.transaction(() => {
    let id = batchId;
    const stateJson = JSON.stringify({ ...(state || {}), drafts });
    if (id) {
      const b = db.prepare('SELECT status FROM batches WHERE id = ?').get(id);
      if (!b) throw new Error('배치를 찾을 수 없습니다');
      if (b.status !== 'draft') throw new Error('이미 예약/발행된 배치는 수정할 수 없습니다. [재발행]을 쓰세요.');
      db.prepare('UPDATE batches SET title=?, post_type=?, state_json=?, publish_json=?, dry_run=?, updated_at=? WHERE id=?')
        .run(title || null, postType, stateJson, JSON.stringify(opts), opts.dryRun ? 1 : 0, t, id);
    } else {
      id = db.prepare('INSERT INTO batches (title, post_type, status, state_json, publish_json, dry_run, created_at, updated_at) VALUES (?, ?, \'draft\', ?, ?, ?, ?, ?)')
        .run(title || null, postType, stateJson, JSON.stringify(opts), opts.dryRun ? 1 : 0, t, t).lastInsertRowid;
    }
    if (opts.mode === 'draft') return { id: Number(id), scheduled: 0 };

    const v = validateDrafts(drafts, state?.regulatedCategory);
    if (!v.ok) throw Object.assign(new Error(`검증 실패: ${v.errors.map((e) => e.msg).join(' / ')}`), { status: 400 });
    const order = [...new Set(drafts.map((d) => Number(d.accountId)))];
    const postsPer = Math.max(...drafts.map((d) => d.postIndex));
    const plan = previewPlan(order, postsPer, opts);
    const ins = db.prepare(`INSERT INTO posts (batch_id, account_id, post_index, persona_id, status, threads_json, topic_tag, ai_label, link_preview,
      thread_delay_ms, jitter, scheduled_at, next_run_at, error, dry_run, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let n = 0;
    for (const d of drafts) {
      const slot = plan.find((p) => p.accountId === Number(d.accountId) && p.postIndex === d.postIndex);
      const at = slot?.at ?? Date.now();
      const status = slot?.skipped ? 'canceled' : 'scheduled';
      ins.run(id, d.accountId, d.postIndex, d.personaId || null, status, JSON.stringify(d.items), d.topicTag || null,
        state?.aiLabel ? 1 : 0, state?.toggles?.linkPreview === false ? 0 : 1, Math.round(opts.threadDelayMin * MIN),
        opts.jitterEnabled ? 1 : 0, at, at, slot?.note || null, opts.dryRun ? 1 : 0, t, t);
      n++;
    }
    db.prepare("UPDATE batches SET status='scheduled', updated_at=? WHERE id=?").run(t, id);
    return { id: Number(id), scheduled: n };
  });
  const r = run();
  audit(opts.mode === 'draft' ? 'batch.save_draft' : 'batch.schedule', { batchId: r.id, posts: r.scheduled, dryRun: opts.dryRun });
  return r;
}

/** 기존 배치 내용을 새 배치로 다시 예약 */
export function republish(batchId, publish) {
  const b = db.prepare('SELECT * FROM batches WHERE id = ?').get(batchId);
  if (!b) throw new Error('배치를 찾을 수 없습니다');
  const state = parseJson(b.state_json, {});
  let drafts = state.drafts;
  if (!drafts?.length) {
    drafts = db.prepare('SELECT * FROM posts WHERE batch_id = ? ORDER BY account_id, post_index').all(batchId)
      .map((p) => ({ accountId: p.account_id, postIndex: p.post_index, personaId: p.persona_id, topicTag: p.topic_tag, items: parseJson(p.threads_json, []) }));
  }
  return saveBatch({ title: `${b.title || '배치'} (재발행)`, state, drafts, publish: { ...publish, mode: publish?.mode === 'schedule' ? 'schedule' : 'now' } });
}

