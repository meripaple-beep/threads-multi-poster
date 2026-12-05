// 환경설정: .env 를 읽어서 한 곳에서 관리한다.
import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const trimSlash = (s) => String(s || '').replace(/\/+$/, '');
const publicBaseUrl = trimSlash(process.env.PUBLIC_BASE_URL);

export const DEFAULT_SCOPES = [
  'threads_basic',
  'threads_content_publish',
  'threads_manage_insights',
  'threads_manage_replies',
  'threads_read_replies',
  'threads_manage_mentions',
  'threads_delete',
];

export const config = {
  root,
  version: '1.0.0',
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  dataDir: path.resolve(root, process.env.DATA_DIR || 'data'),
  appPassword: process.env.APP_PASSWORD || '',
  sessionSecret: process.env.SESSION_SECRET || '',
  encryptionKey: process.env.ENCRYPTION_KEY || '',
  publicBaseUrl,
  threadsAppId: process.env.THREADS_APP_ID || '',
  threadsAppSecret: process.env.THREADS_APP_SECRET || '',
  threadsRedirectUri: process.env.THREADS_REDIRECT_URI || (publicBaseUrl ? `${publicBaseUrl}/oauth/callback` : ''),
  threadsScopes: (process.env.THREADS_SCOPES || DEFAULT_SCOPES.join(',')).split(',').map((s) => s.trim()).filter(Boolean),
  threadsGraphBase: trimSlash(process.env.THREADS_GRAPH_BASE || 'https://graph.threads.com'),
  threadsAuthBase: trimSlash(process.env.THREADS_AUTH_BASE || 'https://threads.com'),
  graphVersion: process.env.THREADS_GRAPH_VERSION || 'v1.0',
  workerIntervalMs: Number(process.env.WORKER_INTERVAL_MS || 15000),
  disableJobs: process.env.DISABLE_JOBS === '1',
  dryRun: process.env.DRY_RUN === '1',
  aiMock: process.env.AI_MOCK === '1',
  uploadMaxMb: Number(process.env.UPLOAD_MAX_MB || 300),
  cookieSecure: process.env.COOKIE_SECURE ? process.env.COOKIE_SECURE === '1' : publicBaseUrl.startsWith('https://'),
};

export function assertSecrets() {
  const missing = [];
  if (!config.appPassword) missing.push('APP_PASSWORD');
  if (!config.sessionSecret || config.sessionSecret.length < 32) missing.push('SESSION_SECRET(32자 이상)');
  if (!config.encryptionKey) missing.push('ENCRYPTION_KEY');
  if (missing.length) {
    console.error(`\n[설정 오류] .env 에 ${missing.join(', ')} 가 없습니다.\n먼저 "npm run setup" 을 실행해 주세요.\n`);
    process.exit(1);
  }
}
