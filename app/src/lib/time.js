// 한국시간(KST, UTC+9, 서머타임 없음) 도우미. DB 에는 항상 epoch ms 로 저장한다.
export const KST_OFFSET_MS = 9 * 3600 * 1000;
export const MIN = 60 * 1000;
export const HOUR = 60 * MIN;
export const DAY = 24 * HOUR;

const pad = (n) => String(n).padStart(2, '0');

export function kstParts(ms) {
  const d = new Date(ms + KST_OFFSET_MS);
  return {
    y: d.getUTCFullYear(), m: d.getUTCMonth() + 1, d: d.getUTCDate(),
    hh: d.getUTCHours(), mm: d.getUTCMinutes(), dow: d.getUTCDay(),
  };
}

export function kstDateStr(ms) {
  const p = kstParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)}`;
}

export function formatKst(ms) {
  if (!ms) return '';
  const p = kstParts(ms);
  return `${p.y}-${pad(p.m)}-${pad(p.d)} ${pad(p.hh)}:${pad(p.mm)}`;
}

export function kstStartOfDay(ms) {
  return Math.floor((ms + KST_OFFSET_MS) / DAY) * DAY - KST_OFFSET_MS;
}

/** '2026-12-01T09:00' 또는 '2026-12-01 09:00' 을 KST 로 해석해 ms 로 바꾼다. */
export function parseKstLocal(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/.exec(String(str || ''));
  if (!m) return NaN;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - KST_OFFSET_MS;
}

/** 'YYYY-MM-DD' (KST) 의 0시 ms */
export function kstDateToMs(dateStr) {
  return parseKstLocal(`${dateStr}T00:00`);
}

function hmToMin(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || ''));
  if (!m) return null;
  return (+m[1]) * 60 + (+m[2]);
}

/** 방해 금지 시간인지 (start > end 이면 자정을 넘는 구간) */
export function inQuietHours(ms, start, end) {
  const s = hmToMin(start);
  const e = hmToMin(end);
  if (s === null || e === null || s === e) return false;
  const p = kstParts(ms);
  const cur = p.hh * 60 + p.mm;
  return s < e ? cur >= s && cur < e : cur >= s || cur < e;
}

/** ms 가 방해 금지 구간 안이면 그 구간이 끝나는 시각(ms), 아니면 ms 그대로 */
export function quietEnd(ms, start, end) {
  if (!inQuietHours(ms, start, end)) return ms;
  const e = hmToMin(end);
  const dayStart = kstStartOfDay(ms);
  let candidate = dayStart + e * MIN;
  if (candidate <= ms) candidate += DAY;
  return candidate;
}
