// 저장 데이터 암호화(AES-256-GCM). 토큰·API 키는 항상 암호화해서 DB 에 넣는다.
import crypto from 'node:crypto';
import { config } from '../config.js';

let cachedKey = null;
function getKey() {
  if (cachedKey) return cachedKey;
  const raw = config.encryptionKey.trim();
  const buf = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (buf.length !== 32) throw new Error('ENCRYPTION_KEY 는 32바이트(16진수 64자)여야 합니다. npm run setup 으로 다시 만드세요.');
  cachedKey = buf;
  return cachedKey;
}

export function encrypt(plain) {
  if (plain === null || plain === undefined || plain === '') return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const enc = Buffer.concat([cipher.update(String(plain), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1:' + Buffer.concat([iv, tag, enc]).toString('base64');
}

export function decrypt(value) {
  if (!value) return null;
  if (!String(value).startsWith('v1:')) throw new Error('알 수 없는 암호문 형식');
  const buf = Buffer.from(String(value).slice(3), 'base64');
  const iv = buf.subarray(0, 12);
  const tag = buf.subarray(12, 28);
  const enc = buf.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

export function mask(value) {
  if (!value) return '';
  const s = String(value);
  return s.length <= 8 ? '****' : `${s.slice(0, 4)}…${s.slice(-4)}`;
}

export function randomToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function hmacHex(secret, message) {
  return crypto.createHmac('sha256', secret).update(message).digest('hex');
}

export function safeEqual(a, b) {
  const ba = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}
