import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testEnv } from './helpers.js';

testEnv();
const text = await import('../src/lib/text.js');
const time = await import('../src/lib/time.js');
const { planSchedule } = await import('../src/planner.js');
const { fillTemplate, assembleThreads, disclosureFor } = await import('../src/affiliate.js');
const { checkBanned, regulatedNotice } = await import('../src/presets/compliance.js');
const { coupangAuthorization, coupangSignedDate } = await import('../src/coupang.js');
const { encrypt, decrypt } = await import('../src/lib/crypto.js');
const { COUPANG_DISCLOSURE } = await import('../src/presets/templates.js');
const { flattenInsights, buildAuthorizeUrl } = await import('../src/threads/api.js');
const { parseRssItems } = await import('../src/trends.js');

test('Threads 글자 수: 이모지는 UTF-8 바이트로 센다', () => {
  assert.equal(text.threadsLength('안녕 😀'), 7);
  assert.equal(text.threadsLength('abc'), 3);
  assert.equal(text.threadsLength('👍🏻'), 8);
});

test('trimToLimit 는 500자 이하로 자른다', () => {
  const long = '가나다라마바사. '.repeat(100);
  const out = text.trimToLimit(long);
  assert.ok(text.threadsLength(out) <= 500);
  assert.ok(out.length > 300);
  const emo = '😀'.repeat(200);
  assert.ok(text.threadsLength(text.trimToLimit(emo)) <= 500);
});

test('유사도: 같은 글 1, 다른 글은 낮음', () => {
  assert.equal(text.similarity('오늘 날씨가 좋다', '오늘 날씨가 좋다'), 1);
  assert.ok(text.similarity('오늘 날씨가 좋다 산책 가자', '주식 시장이 폭락했다 큰일') < 0.1);
});

test('parseJsonLoose: 코드펜스·잡담 허용', () => {
  assert.deepEqual(text.parseJsonLoose('```json\n{"a":1}\n```'), { a: 1 });
  assert.deepEqual(text.parseJsonLoose('결과입니다: {"posts":[1]} 끝'), { posts: [1] });
  assert.throws(() => text.parseJsonLoose('없음'));
});

test('CSV 파서: 따옴표·쉼표·줄바꿈', () => {
  const rows = text.parseCsv('topic,highlights\n"a, b","c ""q"""\nd,e\n');
  assert.deepEqual(rows, [['topic', 'highlights'], ['a, b', 'c "q"'], ['d', 'e']]);
});

test('KST 변환과 방해 금지 시간', () => {
  const ms = time.parseKstLocal('2026-12-01T23:30');
  assert.equal(time.formatKst(ms), '2026-12-01 23:30');
  assert.equal(new Date(ms).toISOString(), '2026-12-01T14:30:00.000Z');
  assert.equal(time.inQuietHours(ms, '23:00', '08:00'), true);
  assert.equal(time.inQuietHours(time.parseKstLocal('2026-12-01T12:00'), '23:00', '08:00'), false);
  assert.equal(time.formatKst(time.quietEnd(ms, '23:00', '08:00')), '2026-12-02 08:00');
  assert.equal(time.formatKst(time.quietEnd(time.parseKstLocal('2026-12-02T03:00'), '23:00', '08:00')), '2026-12-02 08:00');
  assert.equal(time.kstDateStr(time.parseKstLocal('2026-12-01T00:10')), '2026-12-01');
});

test('발행 시간표: 계정 간격·글 간격·지터 없음', () => {
  const start = time.parseKstLocal('2026-12-02T09:00');
  const plan = planSchedule({ accountIds: [1, 2, 3], postsPerAccount: 2, startAt: start, accountGapMin: 20, postGapHours: 3, jitterMin: 0, now: start - 1000 });
  const fmt = plan.map((p) => `${p.accountId}#${p.postIndex} ${time.formatKst(p.at)}`);
  assert.deepEqual(fmt, ['1#1 2026-12-02 09:00', '1#2 2026-12-02 12:00', '2#1 2026-12-02 09:20', '2#2 2026-12-02 12:20', '3#1 2026-12-02 09:40', '3#2 2026-12-02 12:40']);
});

test('발행 시간표: 방해 금지 delay/skip, 지터 범위', () => {
  const start = time.parseKstLocal('2026-12-02T22:50');
  const quiet = { enabled: true, start: '23:00', end: '08:00', mode: 'delay' };
  const plan = planSchedule({ accountIds: [1, 2], postsPerAccount: 1, startAt: start, accountGapMin: 20, postGapHours: 3, jitterMin: 0, quiet, now: start - 1000, rng: () => 0 });
  assert.equal(time.formatKst(plan[0].at), '2026-12-02 22:50');
  assert.ok(plan[1].at >= time.parseKstLocal('2026-12-03T08:00'));
  assert.equal(plan[1].note, '방해 금지 시간 이후로 미룸');
  const skip = planSchedule({ accountIds: [1, 2], postsPerAccount: 1, startAt: start, accountGapMin: 20, postGapHours: 3, quiet: { ...quiet, mode: 'skip' }, now: start - 1000 });
  assert.equal(skip[1].skipped, true);
  const j = planSchedule({ accountIds: [1, 2, 3, 4], postsPerAccount: 1, startAt: time.parseKstLocal('2026-12-02T10:00'), accountGapMin: 20, postGapHours: 3, jitterMin: 5, now: 0 });
  j.forEach((p, i) => {
    const base = time.parseKstLocal('2026-12-02T10:00') + i * 20 * 60000;
    assert.ok(Math.abs(p.at - base) <= 5 * 60000, 'jitter within ±5min');
  });
  assert.equal(j[0].at, time.parseKstLocal('2026-12-02T10:00'), 'first post exactly at start');
});

test('제휴 템플릿 치환 + 쿠팡 대가성 문구 자동 추가', () => {
  const out = fillTemplate('너무 많이 물어봐서 아래 링크 달게 👇\n{제품명} {가격}\n{제휴링크}', { products: [{ name: '물티슈', price: 12900, link: 'https://link.coupang.com/a/x' }], disclosure: COUPANG_DISCLOSURE });
  assert.match(out, /물티슈 12,900원/);
  assert.match(out, /https:\/\/link.coupang.com\/a\/x/);
  assert.ok(out.endsWith(COUPANG_DISCLOSURE));
  const multi = fillTemplate('{제휴링크}\n{심의문구}', { products: [{ name: 'A', link: 'https://a' }, { name: 'B', link: 'https://b' }], disclosure: 'D' });
  assert.equal(multi, '1) A\nhttps://a\n2) B\nhttps://b\nD');
  assert.equal(disclosureFor('affiliate', [{ platform: '올리브영', link: 'https://oy' }]).includes('제휴 마케팅'), true);
});

test('타래 조립: 답글/본문 끝/심의 고지/쿠팡 이미지', () => {
  const products = [{ name: '물티슈', link: 'https://link.coupang.com/a/x', image: 'https://img/1.jpg' }];
  const r1 = assembleThreads({ bodyTexts: ['본문1', '본문2'], postType: 'coupang', products, templateBody: '{제휴링크}', linkPosition: 'reply', coupangImage: true });
  assert.equal(r1.items.length, 3);
  assert.equal(r1.items[2].kind, 'affiliate');
  assert.deepEqual(r1.items[0].imageUrls, ['https://img/1.jpg']);
  const r2 = assembleThreads({ bodyTexts: ['본문1'], postType: 'coupang', products, templateBody: '{제휴링크}', linkPosition: 'body_end' });
  assert.equal(r2.items.length, 1);
  assert.match(r2.items[0].text, /본문1\n\nhttps:\/\/link.coupang.com/);
  const r3 = assembleThreads({ bodyTexts: ['가'.repeat(480)], postType: 'coupang', products, templateBody: '{제휴링크}', linkPosition: 'body_end' });
  assert.equal(r3.items.length, 2);
  assert.equal(r3.warnings.length, 1);
  const r4 = assembleThreads({ bodyTexts: ['보험 이야기'], postType: 'regulated', regulatedCategory: 'insurance' });
  assert.equal(r4.items[1].kind, 'notice');
  assert.equal(r4.items[1].text, regulatedNotice('insurance'));
});

test('심의 금지 표현 검사', () => {
  assert.deepEqual(checkBanned('이거 먹으면 완치! 부작용 없어요', 'health_food').sort(), ['부작용 없', '완치'].sort());
  assert.deepEqual(checkBanned('평범한 글', 'finance'), []);
});

test('쿠팡 HMAC 서명 (파이썬으로 독립 계산한 값과 일치)', () => {
  const date = new Date(Date.UTC(2026, 11, 1, 1, 30, 0));
  assert.equal(coupangSignedDate(date), '261201T013000Z');
  const auth = coupangAuthorization({ method: 'GET', path: '/v2/providers/affiliate_open_api/apis/openapi/products/search', query: new URLSearchParams({ keyword: '물티슈', limit: 10 }).toString(), accessKey: 'ak', secretKey: 'secret123', date });
  assert.equal(auth, 'CEA algorithm=HmacSHA256, access-key=ak, signed-date=261201T013000Z, signature=527ad1e84a3ccdaa36aeaa644e5c8dc804eba589a20036ba4800940aec5a4f08');
});

test('암호화 왕복 + 변조 감지', () => {
  const c = encrypt('my-token');
  assert.notEqual(c, 'my-token');
  assert.equal(decrypt(c), 'my-token');
  const broken = c.slice(0, -4) + (c.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  assert.throws(() => decrypt(broken));
});

test('인사이트 응답 평탄화 (시계열/총합/링크)', () => {
  const r = flattenInsights({ data: [
    { name: 'views', values: [{ value: 10 }, { value: 20 }] },
    { name: 'likes', total_value: { value: 5 } },
    { name: 'clicks', link_total_values: [{ value: 3 }, { value: 4 }] },
  ] });
  assert.deepEqual(r, { views: 30, likes: 5, clicks: 7 });
});

test('OAuth 인증 URL 에 필요한 권한이 모두 들어간다', () => {
  const u = new URL(buildAuthorizeUrl('st'));
  assert.equal(u.origin + u.pathname, 'https://threads.com/oauth/authorize');
  assert.equal(u.searchParams.get('redirect_uri'), 'https://example.ts.net/oauth/callback');
  for (const s of ['threads_basic', 'threads_content_publish', 'threads_manage_insights', 'threads_manage_replies', 'threads_read_replies', 'threads_manage_mentions', 'threads_delete']) {
    assert.ok(u.searchParams.get('scope').split(',').includes(s), s);
  }
  assert.equal(u.searchParams.get('response_type'), 'code');
});

test('구글 트렌드 RSS 파싱', () => {
  const xml = `<rss><channel><item><title>스페이스x</title><ht:approx_traffic>200+</ht:approx_traffic><link>l</link><ht:news_item><ht:news_item_title>뉴스 &apos;제목&apos;</ht:news_item_title><ht:news_item_url>https://n</ht:news_item_url><ht:news_item_source>매경</ht:news_item_source></ht:news_item></item></channel></rss>`;
  const items = parseRssItems(xml);
  assert.equal(items[0].title, '스페이스x');
  assert.equal(items[0].traffic, '200+');
  assert.equal(items[0].news[0].title, "뉴스 '제목'");
});
