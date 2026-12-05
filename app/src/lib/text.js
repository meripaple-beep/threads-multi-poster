// 글자 수 계산·자르기·유사도 등 텍스트 도우미.
export const THREADS_TEXT_LIMIT = 500;
const EMOJI_RE = /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u200d|\ufe0f|\u20e3|[\u{1f3fb}-\u{1f3ff}]/u;

/** Threads 기준 길이: 일반 글자는 1, 이모지는 UTF-8 바이트 수로 센다(Meta 문서 기준). */
export function threadsLength(text) {
  let n = 0;
  for (const ch of String(text || '')) {
    n += EMOJI_RE.test(ch) ? Buffer.byteLength(ch, 'utf8') : 1;
  }
  return n;
}

/** 500자 안으로 자른다. 가능하면 문장/줄 경계에서 자른다. */
export function trimToLimit(text, limit = THREADS_TEXT_LIMIT) {
  const s = String(text || '').trim();
  if (threadsLength(s) <= limit) return s;
  let out = '';
  for (const ch of s) {
    if (threadsLength(out + ch) > limit - 1) break;
    out += ch;
  }
  const cut = Math.max(out.lastIndexOf('\n'), out.lastIndexOf('. '), out.lastIndexOf('다.'), out.lastIndexOf('요.'), out.lastIndexOf('!'), out.lastIndexOf('?'));
  if (cut > out.length * 0.6) out = out.slice(0, cut + 1);
  return out.trim();
}

const URL_RE = /https?:\/\/[^\s<>"')\]]+/gi;
export function extractUrls(text) {
  return [...new Set(String(text || '').match(URL_RE) || [])];
}

/** 글자 3-gram 자카드 유사도 (0~1). 계정 간 글이 너무 비슷한지 확인할 때 사용 */
export function similarity(a, b) {
  const grams = (s) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    const set = new Set();
    for (let i = 0; i < t.length - 2; i++) set.add(t.slice(i, i + 3));
    return set;
  };
  const A = grams(a);
  const B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter++;
  return inter / (A.size + B.size - inter);
}

export function stripHtml(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

export function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'").replace(/&amp;/g, '&');
}

/** AI 응답에서 JSON 만 뽑아 파싱 (```json 펜스, 앞뒤 잡담 허용) */
export function parseJsonLoose(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try { return JSON.parse(s); } catch { /* 아래에서 재시도 */ }
  const starts = [s.indexOf('{'), s.indexOf('[')].filter((i) => i >= 0);
  if (!starts.length) throw new Error('AI 응답에 JSON 이 없습니다');
  const start = Math.min(...starts);
  const end = Math.max(s.lastIndexOf('}'), s.lastIndexOf(']'));
  return JSON.parse(s.slice(start, end + 1));
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 동시에 limit 개까지만 실행 */
export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

/** 간단 CSV 파서 (따옴표, 쉼표, 줄바꿈 지원) */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let q = false;
  const s = String(text || '').replace(/^\ufeff/, '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"' && s[i + 1] === '"') { field += '"'; i++; } else if (c === '"') q = false; else field += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(field); field = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((f) => f.trim() !== '')) rows.push(row);
      row = [];
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f.trim() !== '')) rows.push(row);
  return rows;
}
