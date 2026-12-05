// 발행 시간표 계산: 계정 간 시차, 글 간 간격, 랜덤 지터, 방해 금지 시간.
import { MIN, HOUR, quietEnd, inQuietHours } from './lib/time.js';

/**
 * @param {{accountIds:number[], postsPerAccount:number, startAt:number, accountGapMin:number, postGapHours:number,
 *          jitterMin?:number, quiet?:{enabled:boolean,start:string,end:string,mode:'delay'|'skip'}, now?:number, rng?:()=>number}} o
 * @returns {{accountId:number, postIndex:number, at:number, skipped?:boolean, note?:string}[]}
 */
export function planSchedule(o) {
  const rng = o.rng || Math.random;
  const nowMs = o.now ?? Date.now();
  const jitter = Math.max(0, Number(o.jitterMin) || 0) * MIN;
  const gap = Math.max(0, Number(o.accountGapMin) || 0) * MIN;
  const postGap = Math.max(0, Number(o.postGapHours) || 0) * HOUR;
  const start = Math.max(Number(o.startAt) || nowMs, nowMs);
  const out = [];
  const lastByAccount = new Map();
  o.accountIds.forEach((accountId, i) => {
    for (let k = 0; k < o.postsPerAccount; k++) {
      let at = start + i * gap + k * postGap;
      // 첫 글은 지정한 시각(또는 지금) 그대로, 나머지에만 ± 지터
      if (jitter && !(i === 0 && k === 0)) at += Math.round((rng() * 2 - 1) * jitter);
      at = Math.max(at, nowMs + 5000);
      let note;
      let skipped = false;
      if (o.quiet?.enabled && inQuietHours(at, o.quiet.start, o.quiet.end)) {
        if (o.quiet.mode === 'skip') {
          skipped = true;
          note = '방해 금지 시간이라 건너뜀';
        } else {
          at = quietEnd(at, o.quiet.start, o.quiet.end) + i * Math.min(gap, 10 * MIN) + Math.round(rng() * Math.max(jitter, MIN));
          note = '방해 금지 시간 이후로 미룸';
        }
      }
      const prev = lastByAccount.get(accountId);
      if (prev !== undefined && postGap > 0 && at < prev + postGap / 2) at = prev + postGap / 2;
      lastByAccount.set(accountId, at);
      out.push({ accountId, postIndex: k + 1, at: Math.round(at), skipped, note });
    }
  });
  return out;
}
