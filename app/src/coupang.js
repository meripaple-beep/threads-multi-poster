// 쿠팡 파트너스 Open API (HMAC 서명). 키는 파트너스 › 추가기능 › Open API 에서 발급(실적 조건 있음).
import crypto from 'node:crypto';
import { getSecret } from './db.js';

const HOST = process.env.COUPANG_API_BASE || 'https://api-gateway.coupang.com';
const BASE = '/v2/providers/affiliate_open_api/apis/openapi';

export const COUPANG_CATEGORIES = {
  1001: '여성패션', 1002: '남성패션', 1010: '뷰티', 1011: '출산/유아동', 1012: '식품', 1013: '주방용품', 1014: '생활용품',
  1015: '홈인테리어', 1016: '가전디지털', 1017: '스포츠/레저', 1018: '자동차용품', 1019: '도서/음반/DVD', 1020: '완구/취미',
  1021: '문구/오피스', 1024: '헬스/건강식품', 1025: '국내여행', 1026: '해외여행', 1029: '반려동물용품', 1030: '유아동패션',
};

/** signed-date 형식: yyMMdd'T'HHmmss'Z' (UTC) */
export function coupangSignedDate(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${String(d.getUTCFullYear()).slice(2)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

export function coupangAuthorization({ method, path, query = '', accessKey, secretKey, date = new Date() }) {
  const signedDate = coupangSignedDate(date);
  const message = `${signedDate}${method}${path}${query}`;
  const signature = crypto.createHmac('sha256', secretKey).update(message).digest('hex');
  return `CEA algorithm=HmacSHA256, access-key=${accessKey}, signed-date=${signedDate}, signature=${signature}`;
}

export function coupangConfigured() {
  return Boolean(getSecret('coupang_access_key') && getSecret('coupang_secret_key'));
}

async function call(method, path, params = {}, body) {
  const accessKey = getSecret('coupang_access_key');
  const secretKey = getSecret('coupang_secret_key');
  if (!accessKey || !secretKey) throw Object.assign(new Error('쿠팡 파트너스 API 키가 없습니다. 설정 › 제휴·외부 키에서 입력하세요.'), { status: 400 });
  const query = new URLSearchParams(Object.entries(params).filter(([, v]) => v !== undefined && v !== '')).toString();
  const authorization = coupangAuthorization({ method, path, query, accessKey, secretKey });
  const res = await fetch(`${HOST}${path}${query ? `?${query}` : ''}`, {
    method,
    headers: { authorization, 'content-type': 'application/json;charset=UTF-8' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(20000),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok || (json.rCode && json.rCode !== '0')) {
    throw new Error(`쿠팡 API 오류(${res.status}): ${json.rMessage || json.message || '알 수 없음'}`);
  }
  return json.data;
}

function normalize(p) {
  return {
    productId: p.productId,
    name: p.productName,
    price: p.productPrice,
    image: p.productImage,
    link: p.productUrl,
    isRocket: Boolean(p.isRocket),
    category: p.categoryName || '',
    platform: '쿠팡',
  };
}

export async function searchProducts(keyword, limit = 10) {
  const data = await call('GET', `${BASE}/products/search`, { keyword, limit: Math.min(10, Number(limit) || 10) });
  return (data?.productData || []).map(normalize);
}

export async function goldbox() {
  const data = await call('GET', `${BASE}/products/goldbox`);
  return (Array.isArray(data) ? data : []).map(normalize);
}

export async function bestCategory(categoryId, limit = 20) {
  const data = await call('GET', `${BASE}/products/bestcategories/${encodeURIComponent(categoryId)}`, { limit });
  return (Array.isArray(data) ? data : []).map(normalize);
}

export async function deeplink(urls) {
  const data = await call('POST', `${BASE}/v1/deeplink`, {}, { coupangUrls: urls });
  return (data || []).map((d) => ({ original: d.originalUrl, short: d.shortenUrl, landing: d.landingUrl }));
}

/** 수익 리포트: kind = commission | clicks | orders | cancels, 날짜 yyyyMMdd */
export async function report(kind, startDate, endDate) {
  const data = await call('GET', `${BASE}/reports/${kind}`, { startDate, endDate });
  return Array.isArray(data) ? data : [];
}
