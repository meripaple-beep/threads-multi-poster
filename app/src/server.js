// 서버 시작점: npm start
import express from 'express';
import path from 'node:path';
import { config, assertSecrets } from './config.js';

assertSecrets();

const { db, audit } = await import('./db.js');
const { loginHandler, logoutHandler, requireAuth, isLoggedIn } = await import('./auth.js');
const { consumeOAuthState, connectWithCode } = await import('./accounts.js');
const { accountsRouter } = await import('./routes/accounts.js');
const { groupsRouter } = await import('./routes/groups.js');
const { composeRouter } = await import('./routes/compose.js');
const { libraryRouter } = await import('./routes/library.js');
const { dataRouter } = await import('./routes/data.js');
const { settingsRouter } = await import('./routes/settings.js');
const { startJobs } = await import('./jobs.js');
const { uploadsDir } = await import('./media.js');

export const app = express();
app.set('trust proxy', 'loopback');
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  next();
});

// ---------- 공개 경로 ----------
app.get('/api/health', (_req, res) => res.json({ ok: true, version: config.version }));
app.post('/api/login', loginHandler);
app.post('/api/logout', logoutHandler);
app.get('/api/me', (req, res) => res.json({ loggedIn: isLoggedIn(req) }));

// Threads 가 사진·영상을 가져가는 공개 URL (추측 불가능한 토큰 포함)
app.get('/m/:token/:filename', (req, res) => {
  const m = db.prepare('SELECT * FROM media WHERE public_token = ?').get(req.params.token);
  if (!m) return res.status(404).end();
  res.setHeader('Content-Type', m.mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(path.join(uploadsDir(), m.filename));
});

// OAuth 콜백: Meta 앱 설정의 "리디렉션 콜백 URL" 에 PUBLIC_BASE_URL/oauth/callback 을 넣는다
app.get('/oauth/callback', async (req, res) => {
  if (req.query.error) return res.redirect(`/#/accounts?error=${encodeURIComponent(String(req.query.error_description || req.query.error))}`);
  if (!consumeOAuthState(req.query.state)) return res.redirect('/#/accounts?error=' + encodeURIComponent('연결 요청이 만료되었습니다. 다시 시도하세요.'));
  try {
    const a = await connectWithCode(String(req.query.code || ''));
    res.redirect(`/#/accounts?connected=${encodeURIComponent(a.username)}`);
  } catch (e) {
    res.redirect(`/#/accounts?error=${encodeURIComponent(e.message)}`);
  }
});
// Meta 앱 설정 필수 항목: 앱 제거 / 데이터 삭제 콜백
app.post('/oauth/deauthorize', express.urlencoded({ extended: false }), (_req, res) => { audit('oauth.deauthorize'); res.json({ ok: true }); });
app.post('/oauth/delete', express.urlencoded({ extended: false }), (_req, res) => {
  const code = `del_${Date.now()}`;
  audit('oauth.data_deletion', code);
  res.json({ url: `${config.publicBaseUrl}/`, confirmation_code: code });
});

// ---------- 로그인 필요 API ----------
app.use('/api', requireAuth);
app.use('/api/accounts', accountsRouter);
app.use('/api', groupsRouter);
app.use('/api', composeRouter);
app.use('/api', libraryRouter);
app.use('/api', dataRouter);
app.use('/api', settingsRouter);
app.use('/api', (_req, res) => res.status(404).json({ error: '없는 API 입니다' }));

app.use(express.static(path.join(config.root, 'public'), { index: 'index.html', maxAge: 0 }));

// 오류 처리 (Express 5 는 async 오류도 여기로 온다)
app.use((err, _req, res, _next) => {
  const status = err.status || (err.code === 'LIMIT_FILE_SIZE' ? 413 : (err.name === 'ThreadsApiError' || err.name === 'AiError') ? 502 : 500);
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `파일이 너무 큽니다(최대 ${config.uploadMaxMb}MB)` : err.message || '서버 오류' });
});

if (process.env.NODE_ENV !== 'test-import') {
  const server = app.listen(config.port, config.host, () => {
    console.log(`\n✅ 스레드 멀티 포스터 실행 중: http://localhost:${config.port}`);
    console.log(`   공개 주소(PUBLIC_BASE_URL): ${config.publicBaseUrl || '(미설정 — 사진/영상 발행·계정 연결 불가)'}`);
    if (config.dryRun) console.log('   ⚠️ DRY_RUN=1 — 실제로 Threads 에 올리지 않습니다');
  });
  server.requestTimeout = 15 * 60 * 1000;
  server.headersTimeout = 15 * 60 * 1000 + 1000;
  startJobs();
  const shutdown = () => { server.close(); db.close(); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
