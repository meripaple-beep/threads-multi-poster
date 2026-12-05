// 테스트 공통: 임시 DATA_DIR + 테스트용 비밀값을 환경변수로 넣는다 (모듈 import 전에 호출)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function testEnv(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tmp-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test-import',
    DATA_DIR: dir,
    APP_PASSWORD: 'test-password',
    SESSION_SECRET: 'x'.repeat(64),
    ENCRYPTION_KEY: 'a'.repeat(64),
    PUBLIC_BASE_URL: 'https://example.ts.net',
    THREADS_APP_ID: '123',
    THREADS_APP_SECRET: 'appsecret',
    DISABLE_JOBS: '1',
    AI_MOCK: '1',
    ...extra,
  });
  return dir;
}
