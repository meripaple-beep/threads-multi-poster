// DB 백업 (매일 1회 자동 + 수동). 토큰은 암호화된 상태 그대로 백업된다.
import fs from 'node:fs';
import path from 'node:path';
import { db, getSettings, audit } from './db.js';
import { config } from './config.js';
import { kstDateStr, DAY } from './lib/time.js';

export function backupDir() {
  return path.join(config.dataDir, 'backups');
}

export async function backupNow() {
  const file = path.join(backupDir(), `app-${kstDateStr(Date.now())}-${Date.now()}.db`);
  await db.backup(file);
  audit('backup.create', path.basename(file));
  pruneBackups();
  return file;
}

export function pruneBackups() {
  const keep = (getSettings().backup.keepDays || 14) * DAY;
  for (const f of fs.readdirSync(backupDir())) {
    const p = path.join(backupDir(), f);
    if (Date.now() - fs.statSync(p).mtimeMs > keep) fs.unlinkSync(p);
  }
}

export function lastBackupAt() {
  const files = fs.readdirSync(backupDir()).map((f) => fs.statSync(path.join(backupDir(), f)).mtimeMs);
  return files.length ? Math.max(...files) : 0;
}
