// 가짜 Threads API 서버 (테스트·데모용). 단독 실행: npm run mock → http://localhost:4010
// 서버를 THREADS_GRAPH_BASE=http://127.0.0.1:4010 THREADS_AUTH_BASE=http://127.0.0.1:4010 로 띄우면 실제 Meta 없이 계정 연결부터 발행까지 볼 수 있다.
import http from 'node:http';

export function createMockThreads() {
  const state = {
    requests: [],
    users: {
      codeA: { id: '1001', username: 'alice_test', name: 'Alice' },
      codeB: { id: '1002', username: 'bob_test', name: 'Bob' },
    },
    tokens: {}, // token → userId
    containers: {}, // id → {userId, params, polls}
    published: [], // {id, userId, params}
    failNext: [], // [{match: (path)=>bool, status, body}]
    videoPollsBeforeFinish: 1,
    quota: 0,
    seq: 5000,
    authCount: 0,
  };
  const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
  const userFor = (token) => state.tokens[token];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = Object.fromEntries(new URLSearchParams(body));
    const q = Object.fromEntries(url.searchParams);
    const params = { ...q, ...form };
    const path = url.pathname;
    state.requests.push({ method: req.method, path, params });

    const fi = state.failNext.findIndex((f) => f.match(path, req.method, params));
    if (fi >= 0) {
      const f = state.failNext.splice(fi, 1)[0];
      return json(res, f.status, f.body);
    }
    // OAuth: 데모용 로그인 화면 대신 바로 되돌려 보냄 (THREADS_AUTH_BASE=http://127.0.0.1:4010 일 때)
    if (path === '/oauth/authorize' && req.method === 'GET') {
      const codes = Object.keys(state.users);
      const code = q.code || codes[state.authCount++ % codes.length];
      const back = new URL(q.redirect_uri || 'http://localhost:3000/oauth/callback');
      back.searchParams.set('code', code);
      if (q.state) back.searchParams.set('state', q.state);
      res.writeHead(302, { location: `${back.toString()}#_` });
      return res.end();
    }
    // OAuth
    if (path === '/oauth/access_token' && req.method === 'POST') {
      const u = state.users[params.code];
      if (!u) return json(res, 400, { error_type: 'OAuthException', code: 400, error_message: 'Matching code was not found or was already used' });
      const t = `short_${u.id}`;
      state.tokens[t] = u.id;
      return json(res, 200, { access_token: t, token_type: 'bearer', user_id: Number(u.id) });
    }
    if (path === '/access_token') {
      const uid = state.tokens[params.access_token];
      if (!uid || params.grant_type !== 'th_exchange_token' || !params.client_secret) return json(res, 400, { error: { message: 'bad exchange', code: 190 } });
      const t = `long_${uid}_${state.seq++}`;
      state.tokens[t] = uid;
      return json(res, 200, { access_token: t, token_type: 'bearer', expires_in: 5183944 });
    }
    if (path === '/refresh_access_token') {
      const uid = state.tokens[params.access_token];
      if (!uid || params.grant_type !== 'th_refresh_token') return json(res, 400, { error: { message: 'bad refresh', code: 190 } });
      const t = `long_${uid}_${state.seq++}`;
      state.tokens[t] = uid;
      return json(res, 200, { access_token: t, token_type: 'bearer', expires_in: 5183944 });
    }
    if (!path.startsWith('/v1.0/')) return json(res, 404, { error: { message: 'not found' } });
    const uid = userFor(params.access_token);
    if (!uid) return json(res, 400, { error: { message: 'Invalid OAuth access token', type: 'OAuthException', code: 190 } });
    const parts = path.slice('/v1.0/'.length).split('/');
    const user = Object.values(state.users).find((u) => u.id === uid);

    if (parts[0] === 'me' && parts.length === 1) return json(res, 200, { id: uid, username: user.username, name: user.name, threads_profile_picture_url: null });
    if (parts[1] === 'threads' && req.method === 'POST') {
      if (params.text && [...params.text].length > 500) return json(res, 400, { error: { message: 'text too long', code: 100 } });
      if (params.media_type === 'IMAGE' && !/^https?:\/\//.test(params.image_url || '')) return json(res, 400, { error: { message: 'image_url required', code: 100 } });
      if (params.reply_to_id && !state.published.some((p) => p.id === params.reply_to_id)) return json(res, 400, { error: { message: 'reply_to_id not found', code: 100 } });
      const id = String(state.seq++);
      state.containers[id] = { userId: parts[0], params, polls: 0 };
      return json(res, 200, { id });
    }
    if (parts[1] === 'threads_publish') {
      const c = state.containers[params.creation_id];
      if (!c) return json(res, 400, { error: { message: 'container not found', code: 24 } });
      if (c.params.media_type === 'VIDEO' && c.polls < state.videoPollsBeforeFinish) return json(res, 400, { error: { message: 'media not ready', code: 9007 } });
      const id = `m${state.seq++}`;
      state.published.push({ id, userId: parts[0], params: c.params });
      state.quota += 1;
      return json(res, 200, { id });
    }
    if (parts[1] === 'threads' && req.method === 'GET') {
      return json(res, 200, { data: state.published.filter((p) => p.userId === parts[0]).map((p) => ({ id: p.id, text: p.params.text || '샘플 글입니다. 오늘도 살림 꿀팁 하나 공유해요!', timestamp: new Date().toISOString(), permalink: `https://www.threads.com/@x/post/${p.id}` })) });
    }
    if (parts[1] === 'threads_publishing_limit') return json(res, 200, { data: [{ quota_usage: state.quota, config: { quota_total: 250, quota_duration: 86400 }, reply_quota_usage: 0, reply_config: { quota_total: 1000, quota_duration: 86400 } }] });
    if (parts[1] === 'threads_insights') {
      const metrics = String(params.metric).split(',');
      return json(res, 200, { data: metrics.map((m) => {
        if (m === 'views') return { name: 'views', period: 'day', values: [{ value: 10, end_time: 'x' }, { value: 5, end_time: 'y' }] };
        if (m === 'clicks') return { name: 'clicks', period: 'day', link_total_values: [{ value: 3, link_url: 'https://a' }] };
        if (m === 'followers_count') return { name: 'followers_count', period: 'day', total_value: { value: 120 } };
        return { name: m, period: 'day', total_value: { value: 2 } };
      }) });
    }
    if (parts[1] === 'insights') return json(res, 200, { data: ['views', 'likes', 'replies', 'reposts', 'quotes', 'shares'].map((m) => ({ name: m, period: 'lifetime', values: [{ value: m === 'views' ? 100 : 1 }] })) });
    if (parts[1] === 'replies' || parts[1] === 'conversation') {
      return json(res, 200, { data: [{ id: 'r1', text: '이거 어디서 사요?', username: 'fan1', timestamp: new Date().toISOString(), hide_status: 'NOT_HUSHED', is_reply_owned_by_me: false }] });
    }
    if (parts[1] === 'manage_reply') return json(res, 200, { success: true });
    if (parts[1] === 'mentions') return json(res, 200, { data: [{ id: 'mm1', text: '@alice_test 이거 봐', username: 'friend', timestamp: new Date().toISOString() }] });
    if (parts.length === 1 && req.method === 'DELETE') return json(res, 200, { success: true, deleted_id: parts[0] });
    if (parts.length === 1 && req.method === 'GET') {
      const c = state.containers[parts[0]];
      if (c) {
        c.polls += 1;
        const done = c.params.media_type !== 'VIDEO' || c.polls >= state.videoPollsBeforeFinish;
        return json(res, 200, { id: parts[0], status: done ? 'FINISHED' : 'IN_PROGRESS' });
      }
      const p = state.published.find((x) => x.id === parts[0]);
      if (p) return json(res, 200, { id: p.id, permalink: `https://www.threads.com/@${user.username}/post/${p.id}` });
      return json(res, 404, { error: { message: 'unknown object', code: 100 } });
    }
    return json(res, 404, { error: { message: `mock: unhandled ${req.method} ${path}` } });
  });

  return {
    state,
    server,
    listen: (port = 0) => new Promise((r) => server.listen(port, '127.0.0.1', () => r(server.address().port))),
    close: () => new Promise((r) => server.close(r)),
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const m = createMockThreads();
  const port = await m.listen(Number(process.env.MOCK_PORT || 4010));
  console.log(`가짜 Threads API: http://127.0.0.1:${port}  (OAuth code: codeA / codeB)`);
}
