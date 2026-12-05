// 제휴 댓글 템플릿 치환과 타래 조립(본문 + 제휴 댓글 + 심의 고지문).
import { COUPANG_DISCLOSURE, GENERIC_DISCLOSURE } from './presets/templates.js';
import { regulatedNotice } from './presets/compliance.js';
import { threadsLength, THREADS_TEXT_LIMIT } from './lib/text.js';

export function formatPrice(p) {
  if (p === undefined || p === null || p === '') return '';
  const n = Number(String(p).replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && n > 0 ? `${n.toLocaleString('ko-KR')}원` : String(p);
}

/**
 * @param {string} body 템플릿 본문
 * @param {{products?: {name:string, price?:any, benefit?:string, link?:string}[], disclosure?: string}} v
 */
export function fillTemplate(body, { products = [], disclosure = '' } = {}) {
  const names = products.map((p) => p.name).filter(Boolean).join(', ');
  const price = products.length === 1 ? formatPrice(products[0].price) : '';
  const benefit = products.map((p) => p.benefit).filter(Boolean).join(' / ');
  const links = products.length === 1
    ? (products[0].link || '')
    : products.filter((p) => p.link).map((p, i) => `${i + 1}) ${p.name}\n${p.link}`).join('\n');
  let out = String(body || '')
    .replaceAll('{제품명}', names)
    .replaceAll('{가격}', price)
    .replaceAll('{혜택}', benefit)
    .replaceAll('{제휴링크}', links)
    .replaceAll('{심의문구}', disclosure);
  if (disclosure && !out.includes(disclosure)) out = `${out.trim()}\n\n${disclosure}`;
  return out.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function disclosureFor(postType, products = []) {
  const isCoupang = postType === 'coupang' || products.some((p) => /coupang|쿠팡/i.test(`${p.platform || ''} ${p.link || ''}`));
  return isCoupang ? COUPANG_DISCLOSURE : GENERIC_DISCLOSURE;
}

/**
 * 본문 타래 + 제휴 댓글 + 심의 고지를 하나의 타래 배열로 만든다.
 * item: {text, kind:'body'|'affiliate'|'notice', mediaIds:number[], imageUrls:string[]}
 */
export function assembleThreads({ bodyTexts, postType, products = [], templateBody, linkPosition = 'reply', regulatedCategory, mediaIds = [], coupangImage = false }) {
  const items = bodyTexts.map((text, i) => ({ text, kind: 'body', mediaIds: i === 0 ? [...mediaIds] : [], imageUrls: [] }));
  const warnings = [];
  if (coupangImage && items.length && !mediaIds.length) {
    const imgs = products.map((p) => p.image).filter(Boolean).slice(0, 3);
    items[0].imageUrls = imgs;
  }
  const isAff = (postType === 'affiliate' || postType === 'coupang') && products.some((p) => p.link);
  if (isAff) {
    const comment = fillTemplate(templateBody || '{제품명}\n{제휴링크}\n\n{심의문구}', { products, disclosure: disclosureFor(postType, products) });
    const last = items[items.length - 1];
    if (linkPosition === 'body_end' && last && threadsLength(`${last.text}\n\n${comment}`) <= THREADS_TEXT_LIMIT) {
      last.text = `${last.text}\n\n${comment}`;
    } else {
      if (linkPosition === 'body_end') warnings.push('본문 마지막에 넣으면 500자를 넘어서 답글로 옮겼습니다.');
      items.push({ text: comment, kind: 'affiliate', mediaIds: [], imageUrls: [] });
    }
  }
  if (postType === 'regulated' && regulatedCategory) {
    const notice = regulatedNotice(regulatedCategory);
    if (notice) items.push({ text: notice, kind: 'notice', mediaIds: [], imageUrls: [] });
  }
  return { items, warnings };
}
