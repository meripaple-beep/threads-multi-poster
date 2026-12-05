// 단일 사용자 비밀번호 로그인 (서명된 쿠키 세션) + 간단한 CSRF 방어 + 로그인 시도 제한.
import { config } from './config.js';
import { hmacHex, safeEqual } from './lib/crypto.js';
import { audit } from './db.js';

const COOKIE = 'tmp_session';
const MAX_AGE_MS = 30 * 24 * 3600 * 1000;
const attempts = new Map();

function sign(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${data}.${hmacHex(config.sessionSecret, data)}`;
}

function verify(token) {
  const [data, sig] = String(token || '').split('.');
  if (!data || !sig || !safeEqual(sig, hmacHex(config.sessionSecret, data))) return null;
  try {
    const p = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    return p.exp > Date.now() ? p : null;
  } catch {
    return null;
  }
}

function readCookie(req, name) {
  const raw = req.headers.cookie || '';
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

export function isLoggedIn(req) {
  return Boolean(verify(readCookie(req, COOKIE)));
}

export function loginHandler(req, res) {
  const ip = req.ip || 'unknown';
  const a = attempts.get(ip) || { n: 0, until: 0 };
  if (a.until > Date.now()) return res.status(429).json({ error: '로그인 시도가 너무 많습니다. 5분 뒤 다시 시도하세요.' });
  const ok = safeEqual(String(req.body?.password || ''), config.appPassword);
  if (!ok) {
    a.n += 1;
    if (a.n >= 5) { a.until = Date.now() + 5 * 60000; a.n = 0; }
    attempts.set(ip, a);
    audit('auth.login_failed', { ip });
    return res.status(401).json({ error: '비밀번호가 틀렸습니다' });
  }
  attempts.delete(ip);
  const token = sign({ exp: Date.now() + MAX_AGE_MS });
  res.setHeader('Set-Cookie', `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_MS / 1000}${config.cookieSecure ? '; Secure' : ''}`);
  audit('auth.login', { ip });
  res.json({ ok: true });
}

export function logoutHandler(_req, res) {
  res.setHeader('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
  res.json({ ok: true });
}

/** /api 보호: 로그인 필요 + 변경 요청은 X-App 헤더 필수(다른 사이트에서 위조 요청 차단) */
export function requireAuth(req, res, next) {
  if (!isLoggedIn(req)) return res.status(401).json({ error: '로그인이 필요합니다' });
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.get('x-app') !== '1') {
    return res.status(403).json({ error: '잘못된 요청입니다(X-App 헤더 없음)' });
  }
  next();
}
