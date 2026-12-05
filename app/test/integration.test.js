// 통합 테스트: 실제 서버(Express) + 가짜 Threads API + AI 모의 모드로 전체 흐름을 검증한다.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { testEnv } from './helpers.js';
import { createMockThreads } from './mock-threads.js';

const mock = createMockThreads();
const mockPort = await mock.listen();
// 가짜 쿠팡 API
const coupangReqs = [];
const coupangMock = http.createServer((req, res) => {
  coupangReqs.push({ url: req.url, auth: req.headers.authorization });
  res.writeHead(200, { 'content-type': 'application/json' });
  if (req.url.includes('/products/search')) {
    return res.end(JSON.stringify({ rCode: '0', rMessage: '', data: { landingUrl: 'x', productData: [{ productId: 1, productName: '물티슈 100매', productPrice: 9900, productImage: 'https://img.example/1.jpg', productUrl: 'https://link.coupang.com/a/abc', isRocket: true, categoryName: '생활' }] } }));
  }
  if (req.url.includes('/reports/commission')) return res.end(JSON.stringify({ rCode: '0', data: [{ date: '20261130', commission: 1500 }, { date: '20261129', commission: 500 }] }));
  if (req.url.includes('/reports/clicks')) return res.end(JSON.stringify({ rCode: '0', data: [{ date: '20261130', click: 30 }] }));
  res.end(JSON.stringify({ rCode: '0', data: [] }));
});
await new Promise((r) => coupangMock.listen(0, '127.0.0.1', r));

testEnv({ THREADS_GRAPH_BASE: `http://127.0.0.1:${mockPort}`, COUPANG_API_BASE: `http://127.0.0.1:${coupangMock.address().port}` });
const { app } = await import('../src/server.js');
const { db, saveSettings, setSecret } = await import('../src/db.js');
const { workerTick, processPost } = await import('../src/publisher.js');
const { maintainAccounts } = await import('../src/accounts.js');

let server;
let base;
let cookie = '';

async function call(path, { method = 'GET', body, headers = {}, raw = false, noAuth = false, form } = {}) {
  const h = { 'x-app': '1', ...headers };
  if (cookie && !noAuth) h.cookie = cookie;
  let payload;
  if (form) payload = form;
  else if (body !== undefined) { h['content-type'] = 'application/json'; payload = JSON.stringify(body); }
  const res = await fetch(`${base}${path}`, { method, headers: h, body: payload, redirect: 'manual' });
  if (raw) return res;
  const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
  return { status: res.status, data, headers: res.headers };
}

/** 워커를 끝까지 돌린다 (타래 지연·대기 시간은 next_run_at 을 당겨서 건너뜀) */
async function drain(max = 60) {
  for (let i = 0; i < max; i++) {
    const pending = db.prepare("SELECT COUNT(*) c FROM posts WHERE status IN ('scheduled','publishing')").get().c;
    if (!pending) return;
    db.prepare("UPDATE posts SET next_run_at = 0 WHERE status IN ('scheduled','publishing')").run();
    await workerTick();
  }
}

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
  saveSettings({ quiet: { enabled: false } });
});
after(async () => {
  server.close();
  await mock.close();
  coupangMock.close();
});

test('정적 페이지와 헬스체크', async () => {
  const r = await call('/');
  assert.equal(r.status, 200);
  assert.match(r.data, /스레드 멀티 포스터/);
  for (const f of ['/js/app.js', '/js/core.js', '/js/compose.js', '/style.css']) assert.equal((await call(f)).status, 200, f);
  assert.equal((await call('/api/health')).data.ok, true);
});

test('로그인: 틀린 비번 401, 미로그인 401, X-App 없으면 403', async () => {
  assert.equal((await call('/api/accounts')).status, 401);
  assert.equal((await call('/api/login', { method: 'POST', body: { password: 'nope' } })).status, 401);
  const ok = await call('/api/login', { method: 'POST', body: { password: 'test-password' } });
  assert.equal(ok.status, 200);
  cookie = ok.headers.get('set-cookie').split(';')[0];
  assert.match(ok.headers.get('set-cookie'), /HttpOnly/);
  assert.match(ok.headers.get('set-cookie'), /Secure/);
  assert.equal((await call('/api/accounts')).status, 200);
  const noHeader = await fetch(`${base}/api/settings`, { method: 'PUT', headers: { cookie, 'content-type': 'application/json' }, body: '{}' });
  assert.equal(noHeader.status, 403);
});

test('계정 연결(OAuth) 2개 + 대표 지정 + 토큰 암호화 저장', async () => {
  for (const code of ['codeA', 'codeB']) {
    const { data } = await call('/api/accounts/connect-url');
    const state = new URL(data.url).searchParams.get('state');
    const r = await call(`/oauth/callback?code=${code}%23_&state=${state}`);
    assert.equal(r.status, 302);
    assert.match(r.headers.get('location'), /connected=/);
  }
  const bad = await call('/oauth/callback?code=codeA&state=wrong');
  assert.match(bad.headers.get('location'), /error=/);
  const { data: accounts } = await call('/api/accounts');
  assert.deepEqual(accounts.map((a) => a.username), ['alice_test', 'bob_test']);
  assert.equal(accounts[0].is_primary, 1);
  assert.equal(accounts[0].token_enc, undefined, 'API 응답에 토큰이 나가면 안 됨');
  const row = db.prepare('SELECT token_enc FROM accounts WHERE id = ?').get(accounts[0].id);
  assert.match(row.token_enc, /^v1:/);
  assert.ok(!row.token_enc.includes('long_'));
  // 순서 바꾸기·대표 변경
  await call('/api/accounts/reorder', { method: 'POST', body: { ids: [accounts[1].id, accounts[0].id] } });
  await call(`/api/accounts/${accounts[1].id}`, { method: 'PATCH', body: { is_primary: true } });
  const { data: after2 } = await call('/api/accounts');
  assert.equal(after2[0].username, 'bob_test');
  assert.equal(after2[0].is_primary, 1);
  assert.equal(after2.filter((a) => a.is_primary).length, 1);
  await call('/api/accounts/reorder', { method: 'POST', body: { ids: [accounts[0].id, accounts[1].id] } });
});

test('계정 그룹: 생성·이름 변경·멤버 추가/중복 방지·삭제 시 계정 유지', async () => {
  const { data: accounts } = await call('/api/accounts');
  const [a1, a2] = accounts;
  assert.equal((await call('/api/account-groups', { method: 'POST', body: { name: '' } })).status, 400);
  assert.equal((await call('/api/account-groups', { method: 'POST', body: { name: 'x'.repeat(51) } })).status, 400);
  const g = await call('/api/account-groups', { method: 'POST', body: { name: '쇼핑' } });
  assert.equal(g.status, 200, JSON.stringify(g.data));
  const gid = g.data.id;
  assert.deepEqual(g.data.member_ids, []);
  // 멤버 추가 (중복 추가도 200, 멤버는 1명 유지)
  assert.equal((await call(`/api/account-groups/${gid}/members`, { method: 'POST', body: { accountId: a1.id } })).status, 200);
  assert.equal((await call(`/api/account-groups/${gid}/members`, { method: 'POST', body: { accountId: a1.id } })).status, 200);
  await call(`/api/account-groups/${gid}/members`, { method: 'POST', body: { accountId: a2.id } });
  let list = await call('/api/account-groups');
  let grp = list.data.find((x) => x.id === gid);
  assert.deepEqual(grp.member_ids, [a1.id, a2.id]);
  assert.equal(grp.members.length, 2);
  assert.equal(grp.members[0].username, 'alice_test');
  assert.equal((await call(`/api/account-groups/${gid}/members`, { method: 'POST', body: { accountId: 99999 } })).status, 404);
  assert.equal((await call('/api/account-groups/99999/members', { method: 'POST', body: { accountId: a1.id } })).status, 404);
  // 멤버 제거
  await call(`/api/account-groups/${gid}/members/${a2.id}`, { method: 'DELETE' });
  list = await call('/api/account-groups');
  assert.deepEqual(list.data.find((x) => x.id === gid).member_ids, [a1.id]);
  // 이름 변경
  assert.equal((await call(`/api/account-groups/${gid}`, { method: 'PATCH', body: { name: '쇼핑팀' } })).data.name, '쇼핑팀');
  assert.equal((await call(`/api/account-groups/${gid}`, { method: 'PATCH', body: { name: '' } })).status, 400);
  // 순서 변경
  const g2 = await call('/api/account-groups', { method: 'POST', body: { name: '일상' } });
  await call('/api/account-groups/reorder', { method: 'POST', body: { ids: [g2.data.id, gid] } });
  list = await call('/api/account-groups');
  assert.deepEqual(list.data.map((x) => x.id), [g2.data.id, gid]);
  // 그룹 삭제 → 계정은 그대로, 멤버십만 사라짐
  await call(`/api/account-groups/${gid}`, { method: 'DELETE' });
  await call(`/api/account-groups/${g2.data.id}`, { method: 'DELETE' });
  assert.equal((await call('/api/account-groups')).data.length, 0);
  assert.equal((await call('/api/accounts')).data.length, 2);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM account_group_members').get().c, 0);
});

test('AI 키 저장 시 암호화 + 마스킹', async () => {
  const r = await call('/api/ai-keys', { method: 'POST', body: { provider: 'gemini', key: 'AIzaTESTKEY1234567890', label: '제미나이1' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.key_masked, 'AIza…7890');
  const row = db.prepare('SELECT key_enc FROM ai_keys').get();
  assert.ok(!row.key_enc.includes('AIza'));
});

test('글 생성(계정별 다른 버전) → 검증 → 즉시 발행(타래 체인 + 제휴 댓글 + 이미지 + 토픽태그 + AI라벨)', async () => {
  const { data: accounts } = await call('/api/accounts');
  // 이미지 업로드
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData();
  fd.append('files', new Blob([png], { type: 'image/png' }), '사진.png');
  const up = await call('/api/media', { method: 'POST', form: fd });
  assert.equal(up.status, 200);
  assert.match(up.data[0].publicUrl, /^https:\/\/example\.ts\.net\/m\//);
  const pub = await call(up.data[0].previewUrl);
  assert.equal(pub.status, 200, '공개 미디어 URL 은 로그인 없이 열려야 함');

  const state = {
    accountIds: accounts.map((a) => a.id), mode: 'same', postsPerAccount: 1, threadCount: 2, postType: 'coupang', topic: '물티슈 추천',
    products: [{ name: '물티슈 100매', price: 9900, link: 'https://link.coupang.com/a/abc', image: 'https://img.example/1.jpg', points: '두꺼움' }],
    linkPosition: 'reply', versions: true, aiLabel: true, mediaIds: [up.data[0].id], toggles: { vision: true, coupangImage: true, linkPreview: true },
  };
  const gen = await call('/api/compose/generate', { method: 'POST', body: state });
  assert.equal(gen.status, 200, JSON.stringify(gen.data));
  assert.equal(gen.data.drafts.length, 2);
  for (const d of gen.data.drafts) {
    assert.equal(d.items.length, 3, '본문 2 + 제휴 댓글 1');
    assert.equal(d.items[2].kind, 'affiliate');
    assert.match(d.items[2].text, /쿠팡 파트너스 활동의 일환/);
    assert.deepEqual(d.items[0].mediaIds, [up.data[0].id]);
  }
  assert.notEqual(gen.data.drafts[0].items[0].text, gen.data.drafts[1].items[0].text, '계정마다 다른 버전');
  assert.equal(gen.data.validation.ok, true);

  const plan = await call('/api/compose/plan', { method: 'POST', body: { accountIds: state.accountIds, postsPerAccount: 1, publish: { mode: 'now', accountGapMin: 20, jitterEnabled: false } } });
  assert.equal(plan.data.length, 2);
  assert.equal(Math.round((plan.data[1].at - plan.data[0].at) / 60000), 20);

  const save = await call('/api/batches', { method: 'POST', body: { title: '테스트', state, drafts: gen.data.drafts, publish: { mode: 'now', accountGapMin: 0, threadDelayMin: 0.5, jitterEnabled: false } } });
  assert.equal(save.status, 200, JSON.stringify(save.data));
  assert.equal(save.data.scheduled, 2);
  mock.state.requests.length = 0;
  await drain();
  const b = await call(`/api/batches/${save.data.id}`);
  assert.equal(b.data.status, 'done', JSON.stringify(b.data.posts.map((p) => p.error)));
  for (const p of b.data.posts) {
    assert.equal(p.status, 'published');
    assert.match(p.permalink, /threads\.com/);
  }
  const creates = mock.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/threads'));
  assert.equal(creates.length, 6, '계정 2개 × 타래 3개');
  const roots = creates.filter((r) => !r.params.reply_to_id);
  assert.equal(roots.length, 2);
  for (const r of roots) {
    assert.equal(r.params.media_type, 'IMAGE');
    assert.match(r.params.image_url, /^https:\/\/example\.ts\.net\/m\//, '업로드 이미지가 우선(쿠팡 이미지는 업로드가 없을 때만)');
    assert.equal(r.params.topic_tag, '살림꿀팁');
    assert.equal(r.params.is_made_with_ai, 'true');
  }
  const aff = creates.filter((r) => r.params.text?.includes('link.coupang.com'));
  assert.equal(aff.length, 2);
  for (const r of aff) {
    assert.ok(r.params.reply_to_id, '제휴 댓글은 답글');
    assert.equal(r.params.link_attachment, 'https://link.coupang.com/a/abc');
  }
  // 체인: 2번째 타래는 1번째 발행 ID 에 답글
  const pubIds = mock.state.published.map((p) => p.id);
  for (const r of creates.filter((x) => x.params.reply_to_id)) assert.ok(pubIds.includes(r.params.reply_to_id));
});

test('영상: 처리 대기(IN_PROGRESS → FINISHED) 후 발행', async () => {
  const { data: accounts } = await call('/api/accounts');
  const fd = new FormData();
  fd.append('files', new Blob([Buffer.from('fakevideo')], { type: 'video/mp4' }), 'v.mp4');
  const up = await call('/api/media', { method: 'POST', form: fd });
  mock.state.videoPollsBeforeFinish = 2;
  const drafts = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '영상 글', kind: 'body', mediaIds: [up.data[0].id], imageUrls: [] }] }];
  const save = await call('/api/batches', { method: 'POST', body: { title: '영상', state: { postType: 'manual' }, drafts, publish: { mode: 'now', jitterEnabled: false } } });
  await drain();
  const b = await call(`/api/batches/${save.data.id}`);
  assert.equal(b.data.posts[0].status, 'published', b.data.posts[0].error);
  const statusChecks = mock.state.requests.filter((r) => r.method === 'GET' && /^\/v1\.0\/\d+$/.test(r.path));
  assert.ok(statusChecks.length >= 2, '컨테이너 상태를 확인해야 함');
});

test('캐러셀: 사진 2장 → 자식 컨테이너 2 + CAROUSEL', async () => {
  const { data: accounts } = await call('/api/accounts');
  mock.state.requests.length = 0;
  const drafts = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '캐러셀', kind: 'body', mediaIds: [], imageUrls: ['https://img.example/a.jpg', 'https://img.example/b.jpg'] }] }];
  await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'now', jitterEnabled: false } } });
  await drain();
  const creates = mock.state.requests.filter((r) => r.method === 'POST' && r.path.endsWith('/threads'));
  assert.equal(creates.filter((c) => c.params.is_carousel_item === 'true').length, 2);
  const car = creates.find((c) => c.params.media_type === 'CAROUSEL');
  assert.equal(car.params.children.split(',').length, 2);
});

test('일시 오류(500)는 재시도 후 성공, 토큰 오류(190)는 계정 끊김 + 실패 + 알림', async () => {
  const { data: accounts } = await call('/api/accounts');
  mock.state.failNext.push({ match: (p, m) => m === 'POST' && p.endsWith('/threads'), status: 500, body: { error: { message: 'temporary', code: 2, is_transient: true } } });
  const d1 = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '재시도 테스트', kind: 'body' }] }];
  const s1 = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts: d1, publish: { mode: 'now', jitterEnabled: false } } });
  await drain();
  const b1 = await call(`/api/batches/${s1.data.id}`);
  assert.equal(b1.data.posts[0].status, 'published');

  mock.state.failNext.push({ match: (p, m) => m === 'POST' && p.endsWith('/threads'), status: 400, body: { error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 } } });
  const d2 = [{ accountId: accounts[1].id, postIndex: 1, items: [{ text: '토큰 오류', kind: 'body' }] }];
  const s2 = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts: d2, publish: { mode: 'now', jitterEnabled: false } } });
  await drain();
  const b2 = await call(`/api/batches/${s2.data.id}`);
  assert.equal(b2.data.posts[0].status, 'failed');
  assert.equal(b2.data.status, 'failed');
  const acc = (await call('/api/accounts')).data.find((a) => a.id === accounts[1].id);
  assert.equal(acc.status, 'expired');
  const notis = await call('/api/notifications');
  assert.ok(notis.data.items.some((n) => n.title.includes('연결 끊김')));
  // 상태 확인으로 복구 (토큰은 실제로 유효) → 다시 시도
  await call(`/api/accounts/${accounts[1].id}/sync`, { method: 'POST' });
  assert.equal((await call('/api/accounts')).data.find((a) => a.id === accounts[1].id).status, 'active');
  const retry = await call(`/api/posts/${b2.data.posts[0].id}/retry`, { method: 'POST' });
  assert.equal(retry.status, 200);
  await drain();
  assert.equal((await call(`/api/batches/${s2.data.id}`)).data.posts[0].status, 'published');
  // 실패 필터
  const failed = await call('/api/batches?filter=failed');
  assert.ok(Array.isArray(failed.data));
});

test('검증: 500자 초과·빈 타래는 예약 거부', async () => {
  const { data: accounts } = await call('/api/accounts');
  const drafts = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '가'.repeat(501), kind: 'body' }, { text: '', kind: 'body' }] }];
  const v = await call('/api/compose/validate', { method: 'POST', body: { drafts } });
  assert.equal(v.data.ok, false);
  assert.equal(v.data.errors.length, 2);
  const s = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'now' } } });
  assert.equal(s.status, 400);
});

test('모의 발행(Dry-run)은 Threads 를 호출하지 않는다', async () => {
  const { data: accounts } = await call('/api/accounts');
  mock.state.requests.length = 0;
  const drafts = accounts.map((a) => ({ accountId: a.id, postIndex: 1, items: [{ text: `모의 ${a.username}`, kind: 'body' }, { text: '답글', kind: 'body' }] }));
  const s = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'now', dryRun: true, jitterEnabled: false } } });
  await drain();
  const b = await call(`/api/batches/${s.data.id}`);
  assert.equal(b.data.status, 'done');
  assert.equal(b.data.dry_run, 1);
  assert.equal(mock.state.requests.length, 0);
});

test('예약 → 취소, 임시저장 → 수정, 재발행, 복사', async () => {
  const { data: accounts } = await call('/api/accounts');
  const drafts = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '예약 글', kind: 'body' }] }];
  const future = new Date(Date.now() + 9 * 3600000 + 2 * 86400000).toISOString().slice(0, 16); // KST 기준 +2일 문자열
  const s = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'schedule', startAt: future, jitterEnabled: false } } });
  assert.equal(s.status, 200, JSON.stringify(s.data));
  const sched = await call('/api/batches?filter=scheduled');
  assert.ok(sched.data.some((b) => b.id === s.data.id));
  const cal = await call('/api/schedule');
  assert.ok(cal.data.some((x) => x.batch_id === s.data.id));
  const c = await call(`/api/batches/${s.data.id}/cancel`, { method: 'POST' });
  assert.equal(c.data.canceled, 1);
  assert.equal((await call(`/api/batches/${s.data.id}`)).data.status, 'canceled');

  const d = await call('/api/batches', { method: 'POST', body: { title: '초안', state: { postType: 'simple', topic: 'x' }, drafts: [], publish: { mode: 'draft' } } });
  const upd = await call(`/api/batches/${d.data.id}`, { method: 'PUT', body: { title: '초안2', state: { postType: 'simple', topic: 'y' }, drafts, publish: { mode: 'draft' } } });
  assert.equal(upd.status, 200);
  const drafts2 = await call('/api/batches?filter=drafts');
  assert.ok(drafts2.data.some((b) => b.id === d.data.id && b.title === '초안2'));

  const re = await call(`/api/batches/${s.data.id}/republish`, { method: 'POST', body: { publish: { mode: 'now', dryRun: true } } });
  assert.equal(re.status, 200);
  await drain();
  assert.equal((await call(`/api/batches/${re.data.id}`)).data.status, 'done');
  const dup = await call(`/api/batches/${s.data.id}/duplicate-draft`, { method: 'POST' });
  assert.equal((await call(`/api/batches/${dup.data.id}`)).data.status, 'draft');
  assert.equal((await call(`/api/batches/${dup.data.id}`, { method: 'DELETE' })).status, 200);
});

test('방해 금지(delay) 와 하루 상한', async () => {
  const { data: accounts } = await call('/api/accounts');
  const drafts = [{ accountId: accounts[0].id, postIndex: 1, items: [{ text: '방해금지', kind: 'body' }] }];
  const s = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'now', dryRun: true, jitterEnabled: false } } });
  saveSettings({ quiet: { enabled: true, start: '00:00', end: '23:59', mode: 'delay' } });
  db.prepare("UPDATE posts SET next_run_at = 0 WHERE batch_id = ?").run(s.data.id);
  await workerTick();
  let p = db.prepare('SELECT * FROM posts WHERE batch_id = ?').get(s.data.id);
  // 00:00~23:59 구간이면 23:59 이후 실행 시 구간 밖일 수 있으므로 둘 중 하나
  if (p.status === 'scheduled') assert.match(p.error, /방해 금지/);
  saveSettings({ quiet: { enabled: false }, caps: { dailyCap: 1 } });
  db.prepare("UPDATE posts SET next_run_at = 0, error = NULL WHERE batch_id = ?").run(s.data.id);
  await processPost({ id: p.id });
  p = db.prepare('SELECT * FROM posts WHERE id = ?').get(p.id);
  assert.equal(p.status, 'scheduled');
  assert.match(p.error, /하루 상한/);
  saveSettings({ caps: { dailyCap: 10 } });
  db.prepare("UPDATE posts SET status = 'canceled' WHERE id = ?").run(p.id);
});

test('계정별 하루 상한(daily_cap)이 전체 기본값보다 우선한다', async () => {
  const { data: accounts } = await call('/api/accounts');
  const a = accounts[0]; // 앞선 테스트에서 이미 오늘 발행한 글이 있는 계정
  const publishedToday = db.prepare("SELECT COUNT(*) c FROM posts WHERE account_id = ? AND status = 'published' AND published_at >= ?")
    .get(a.id, Date.now() - 86400000).c;
  assert.ok(publishedToday >= 1, '전제: 오늘 발행한 글이 있어야 함');
  await call(`/api/accounts/${a.id}`, { method: 'PATCH', body: { daily_cap: 1 } });
  const drafts = [{ accountId: a.id, postIndex: 1, items: [{ text: '계정 상한 테스트', kind: 'body' }] }];
  const s = await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'now', dryRun: true, jitterEnabled: false } } });
  const post = db.prepare('SELECT * FROM posts WHERE batch_id = ?').get(s.data.id);
  db.prepare('UPDATE posts SET next_run_at = 0 WHERE id = ?').run(post.id);
  await processPost({ id: post.id });
  const p = db.prepare('SELECT * FROM posts WHERE id = ?').get(post.id);
  assert.equal(p.status, 'scheduled');
  assert.match(p.error, /하루 상한\(1개\)/);
  await call(`/api/accounts/${a.id}`, { method: 'PATCH', body: { daily_cap: null } });
  db.prepare("UPDATE posts SET status = 'canceled' WHERE id = ?").run(p.id);
});

test('인사이트 수집 + 요약 + 추천 시간', async () => {
  const r = await call('/api/insights/collect', { method: 'POST' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.errors, []);
  const s = await call('/api/insights/summary?days=7');
  assert.equal(s.status, 200, JSON.stringify(s.data));
  assert.ok(s.data.total.views > 0);
  assert.equal(s.data.total.followers, 240);
  assert.ok(s.data.topPosts.length > 0);
  assert.equal(s.data.topPosts[0].views, 100);
  const one = await call(`/api/insights/summary?days=14&accountId=${(await call('/api/accounts')).data[0].id}`);
  assert.equal(one.status, 200, JSON.stringify(one.data));
  assert.equal(one.data.perAccount.length, 1);
  const bt = await call('/api/insights/best-times');
  assert.ok(bt.data.top.length >= 1);
});

test('답글 목록·숨기기·답글 달기·멘션·한도 조회', async () => {
  const { data: accounts } = await call('/api/accounts');
  const id = accounts[0].id;
  const posts = await call(`/api/replies/posts?accountId=${id}`);
  assert.ok(posts.data.length > 0);
  const replies = await call(`/api/replies/${posts.data[0].id}?accountId=${id}&all=1`);
  assert.equal(replies.data[0].id, 'r1');
  assert.equal((await call('/api/replies/r1/hide', { method: 'POST', body: { accountId: id, hide: true } })).data.ok, true);
  const sug = await call('/api/replies/suggest', { method: 'POST', body: { postText: 'a', replyText: 'b' } });
  assert.ok(sug.data.text.length > 0);
  const resp = await call('/api/replies/respond', { method: 'POST', body: { accountId: id, replyToId: posts.data[0].id, text: '감사해요!' } });
  assert.equal(resp.status, 200, JSON.stringify(resp.data));
  const men = await call(`/api/mentions?accountId=${id}`);
  assert.equal(men.data[0].id, 'mm1');
  const lim = await call(`/api/threads/limit?accountId=${id}`);
  assert.equal(lim.data.config.quota_total, 250);
});

test('페르소나: 프리셋 15개, 글로 만들기, 계정 글로 만들기, 다듬기, 샘플, 복제, 프리셋 삭제 금지', async () => {
  const list = await call('/api/personas');
  assert.equal(list.data.filter((p) => p.is_preset).length, 15);
  const f = await call('/api/persona-folders', { method: 'POST', body: { name: '살림' } });
  const t = await call('/api/personas/from-text', { method: 'POST', body: { text: '오늘 산 물티슈 진짜 두꺼워서 놀람. 아기 엉덩이 닦을 때 한 장이면 끝.\n---\n이거 쓰고 설거지 시간 반으로 줄었음 ㄹㅇ', name: '내말투', folder_id: f.data.id } });
  assert.equal(t.status, 200, JSON.stringify(t.data));
  assert.equal(t.data.folder_id, f.data.id);
  const { data: accounts } = await call('/api/accounts');
  const fa = await call('/api/personas/from-account', { method: 'POST', body: { accountId: accounts[0].id } });
  assert.equal(fa.status, 200, JSON.stringify(fa.data));
  assert.equal(fa.data.source, 'account');
  const ref = await call('/api/personas/refine', { method: 'POST', body: { system_prompt: '반말' } });
  assert.match(ref.data.system_prompt, /반말/);
  const smp = await call(`/api/personas/${t.data.id}/sample`, { method: 'POST', body: { topic: '수납' } });
  assert.ok(smp.data.text);
  const preset = list.data.find((p) => p.is_preset);
  assert.equal((await call(`/api/personas/${preset.id}`, { method: 'DELETE' })).status, 400);
  const dup = await call(`/api/personas/${preset.id}/duplicate`, { method: 'POST' });
  assert.equal(dup.data.is_preset, 0);
  // 계정 기본 페르소나 지정 → 생성 시 사용
  await call(`/api/accounts/${accounts[0].id}`, { method: 'PATCH', body: { default_persona_id: t.data.id } });
  const gen = await call('/api/compose/generate', { method: 'POST', body: { accountIds: [accounts[0].id], topic: 'x', postType: 'simple', threadCount: 1, postsPerAccount: 2, personaRotation: { [accounts[1].id]: [] } } });
  assert.equal(gen.data.drafts.length, 2);
  assert.equal(gen.data.drafts[0].personaId, t.data.id);
  // 순번별 페르소나 로테이션
  const gen2 = await call('/api/compose/generate', { method: 'POST', body: { accountIds: [accounts[0].id], topic: 'x', postType: 'simple', threadCount: 1, postsPerAccount: 2, personaRotation: { [accounts[0].id]: [preset.id, dup.data.id] } } });
  assert.deepEqual(gen2.data.drafts.map((d) => d.personaId), [preset.id, dup.data.id]);
});

test('제휴 템플릿 4개 + 미리보기 + CRUD', async () => {
  const list = await call('/api/templates');
  assert.equal(list.data.filter((t) => t.is_preset).length, 4);
  const pv = await call('/api/templates/preview', { method: 'POST', body: { body: '{제품명} {가격}\n{제휴링크}' } });
  assert.match(pv.data.text, /예시 제품 19,900원/);
  assert.match(pv.data.text, /쿠팡 파트너스/);
  const c = await call('/api/templates', { method: 'POST', body: { name: '내 템플릿', body: '{제휴링크}' } });
  assert.equal((await call(`/api/templates/${c.data.id}`, { method: 'PATCH', body: { body: '링크: {제휴링크}' } })).data.body, '링크: {제휴링크}');
  assert.equal((await call(`/api/templates/${list.data[0].id}`, { method: 'DELETE' })).status, 400);
});

test('쿠팡 검색·리포트 (가짜 쿠팡 API, HMAC 헤더 확인)', async () => {
  assert.equal((await call('/api/coupang/search?keyword=물티슈')).status, 400, '키 없으면 400');
  setSecret('coupang_access_key', 'ak');
  setSecret('coupang_secret_key', 'sk');
  const r = await call(`/api/coupang/search?keyword=${encodeURIComponent('물티슈')}`);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data[0].name, '물티슈 100매');
  assert.equal(r.data[0].link, 'https://link.coupang.com/a/abc');
  assert.match(coupangReqs.at(-1).auth, /^CEA algorithm=HmacSHA256, access-key=ak, signed-date=\d{6}T\d{6}Z, signature=[0-9a-f]{64}$/);
  const rep = await call('/api/coupang/report?days=7');
  assert.equal(rep.data.totalCommission, 2000);
  assert.equal(rep.data.totalClicks, 30);
  const sec = await call('/api/secrets');
  assert.equal(sec.data.coupang_access_key, '****');
});

test('설정 저장·연결 상태·CSV 일괄 등록·백업·감사 로그', async () => {
  const s = await call('/api/settings', { method: 'PUT', body: { publish: { accountGapMin: 25 } } });
  assert.equal(s.data.publish.accountGapMin, 25);
  assert.equal(s.data.publish.postGapHours, 3, '다른 값은 유지');
  const st = await call('/api/status');
  assert.equal(st.data.threadsConfigured, true);
  assert.equal(st.data.publicBaseUrlHttps, true);
  const csv = await call('/api/batches/import-csv', { method: 'POST', body: { csv: 'topic,highlights,type\n"겨울 결로, 이렇게",뽁뽁이,simple\n수납 꿀팁,,expert\n', accountIds: [] } });
  assert.equal(csv.data.created, 2);
  const bk = await call('/api/backup/now', { method: 'POST' });
  assert.match(bk.data.file, /\.db$/);
  const list = await call('/api/backup/list');
  assert.ok(list.data.length >= 1);
  const dl = await call(`/api/backup/download/${list.data[0].file}`, { raw: true });
  assert.equal(dl.status, 200);
  assert.equal((await call('/api/backup/download/..%2F.env', { raw: true })).status, 404);
  const audit = await call('/api/audit');
  assert.ok(audit.data.some((a) => a.action === 'batch.schedule'));
});

test('토큰 자동 갱신(7일 지난 토큰)', async () => {
  const a = db.prepare('SELECT * FROM accounts ORDER BY id LIMIT 1').get();
  db.prepare('UPDATE accounts SET token_refreshed_at = ? WHERE id = ?').run(Date.now() - 8 * 86400000, a.id);
  await maintainAccounts();
  const b = db.prepare('SELECT * FROM accounts WHERE id = ?').get(a.id);
  assert.ok(b.token_refreshed_at > a.token_refreshed_at);
  assert.notEqual(b.token_enc, a.token_enc);
  assert.ok(mock.state.requests.some((r) => r.path === '/refresh_access_token'));
});

test('계정 삭제: 예약 글 있으면 409, force 면 삭제', async () => {
  const { data: accounts } = await call('/api/accounts');
  const drafts = [{ accountId: accounts[1].id, postIndex: 1, items: [{ text: '남은 예약', kind: 'body' }] }];
  const future = new Date(Date.now() + 9 * 3600000 + 86400000).toISOString().slice(0, 16);
  await call('/api/batches', { method: 'POST', body: { state: { postType: 'manual' }, drafts, publish: { mode: 'schedule', startAt: future } } });
  assert.equal((await call(`/api/accounts/${accounts[1].id}`, { method: 'DELETE' })).status, 409);
  assert.equal((await call(`/api/accounts/${accounts[1].id}?force=1`, { method: 'DELETE' })).status, 200);
  assert.equal((await call('/api/accounts')).data.length, 1);
});
