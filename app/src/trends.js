// 트렌드: 구글 트렌드(한국), 구글 뉴스 RSS, 네이버 뉴스 검색 API, 네이버 데이터랩 쇼핑인사이트.
import { decodeXml, stripHtml } from './lib/text.js';
import { getSecret } from './db.js';
import { kstDateStr, DAY } from './lib/time.js';

const cache = new Map();
async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  const value = await fn();
  cache.set(key, { at: Date.now(), value });
  return value;
}

async function getText(url, headers = {}) {
  const res = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0 (ThreadsMulti)', ...headers }, signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`HTTP ${res.status} (${url})`);
  return res.text();
}

function tag(xml, name) {
  const m = new RegExp(`<${name}[^>]*>([\\s\\S]*?)</${name}>`).exec(xml);
  return m ? decodeXml(m[1]).trim() : '';
}

export function parseRssItems(xml) {
  const items = [];
  const re = /<item>([\s\S]*?)<\/item>/g;
  let m;
  while ((m = re.exec(xml))) {
    const it = m[1];
    const news = [];
    const nre = /<ht:news_item>([\s\S]*?)<\/ht:news_item>/g;
    let n;
    while ((n = nre.exec(it))) news.push({ title: tag(n[1], 'ht:news_item_title'), url: tag(n[1], 'ht:news_item_url'), source: tag(n[1], 'ht:news_item_source') });
    items.push({
      title: tag(it, 'title'),
      link: tag(it, 'link'),
      pubDate: tag(it, 'pubDate'),
      source: tag(it, 'source'),
      traffic: tag(it, 'ht:approx_traffic'),
      news,
    });
  }
  return items;
}

/** 구글 트렌드 한국 일간 인기 검색어 (RSS) */
export function googleTrends() {
  return cached('gtrends', 30 * 60000, async () => parseRssItems(await getText('https://trends.google.com/trending/rss?geo=KR')).slice(0, 25));
}

/** 구글 뉴스 RSS (q 가 없으면 주요 뉴스) */
export function googleNews(q = '') {
  const url = q
    ? `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=ko&gl=KR&ceid=KR:ko`
    : 'https://news.google.com/rss?hl=ko&gl=KR&ceid=KR:ko';
  return cached(`gnews:${q}`, 15 * 60000, async () => parseRssItems(await getText(url)).slice(0, 20));
}

function naverHeaders() {
  const id = getSecret('naver_client_id');
  const secret = getSecret('naver_client_secret');
  if (!id || !secret) throw Object.assign(new Error('네이버 API 키가 없습니다. 설정 › 제휴·외부 키에서 네이버 Client ID/Secret 을 입력하세요.'), { status: 400 });
  return { 'X-Naver-Client-Id': id, 'X-Naver-Client-Secret': secret };
}

export function naverNews(q) {
  return cached(`nnews:${q}`, 15 * 60000, async () => {
    const res = await fetch(`https://openapi.naver.com/v1/search/news.json?query=${encodeURIComponent(q)}&display=20&sort=date`, {
      headers: naverHeaders(), signal: AbortSignal.timeout(15000),
    });
    const j = await res.json();
    if (!res.ok) throw new Error(`네이버 뉴스 오류: ${j.errorMessage || res.status}`);
    return (j.items || []).map((i) => ({ title: stripHtml(i.title), link: i.originallink || i.link, pubDate: i.pubDate, description: stripHtml(i.description) }));
  });
}

export const NAVER_SHOPPING_CATEGORIES = [
  { name: '패션의류', cid: '50000000' }, { name: '패션잡화', cid: '50000001' }, { name: '화장품/미용', cid: '50000002' },
  { name: '디지털/가전', cid: '50000003' }, { name: '가구/인테리어', cid: '50000004' }, { name: '출산/육아', cid: '50000005' },
  { name: '식품', cid: '50000006' }, { name: '스포츠/레저', cid: '50000007' }, { name: '생활/건강', cid: '50000008' },
];

/** 쇼핑 분야별 최근 30일 클릭 추이 → 최근 7일 평균 vs 이전 7일 평균 상승률 */
export function naverShoppingThemes() {
  return cached('nshop', 6 * 3600000, async () => {
    const end = kstDateStr(Date.now() - DAY);
    const start = kstDateStr(Date.now() - 30 * DAY);
    const out = [];
    // 데이터랩 쇼핑 분야 API 는 한 번에 최대 3개 분야
    for (let i = 0; i < NAVER_SHOPPING_CATEGORIES.length; i += 3) {
      const group = NAVER_SHOPPING_CATEGORIES.slice(i, i + 3);
      const res = await fetch('https://openapi.naver.com/v1/datalab/shopping/categories', {
        method: 'POST',
        headers: { ...naverHeaders(), 'content-type': 'application/json' },
        body: JSON.stringify({ startDate: start, endDate: end, timeUnit: 'date', category: group.map((g) => ({ name: g.name, param: [g.cid] })) }),
        signal: AbortSignal.timeout(15000),
      });
      const j = await res.json();
      if (!res.ok) throw new Error(`네이버 데이터랩 오류: ${j.errorMessage || res.status}`);
      for (const r of j.results || []) {
        const vals = (r.data || []).map((d) => d.ratio);
        const last7 = vals.slice(-7);
        const prev7 = vals.slice(-14, -7);
        const avg = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
        const growth = avg(prev7) ? ((avg(last7) - avg(prev7)) / avg(prev7)) * 100 : 0;
        out.push({ name: r.title, growth: Math.round(growth * 10) / 10, series: r.data });
      }
    }
    return out.sort((a, b) => b.growth - a.growth);
  });
}

/** 참고 URL 본문 가져오기 (전문성글) */
export async function fetchReference(url) {
  if (!/^https?:\/\//i.test(url)) throw new Error('http(s) 주소만 가능합니다');
  const html = await getText(url);
  const title = stripHtml(tag(html, 'title'));
  const main = /<article[\s\S]*?<\/article>/i.exec(html)?.[0] || /<main[\s\S]*?<\/main>/i.exec(html)?.[0] || html;
  return { title, text: stripHtml(main).slice(0, 8000) };
}
