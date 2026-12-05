// 백그라운드 작업 스케줄러 (발행 워커, 토큰 갱신, 인사이트 수집, 백업).
import { config } from './config.js';
import { workerTick } from './publisher.js';
import { maintainAccounts } from './accounts.js';
import { collectAll } from './insights.js';
import { backupNow, lastBackupAt } from './backup.js';
import { getSettings } from './db.js';
import { HOUR, DAY } from './lib/time.js';

const timers = [];
const busy = {};

function every(name, ms, fn, firstDelay = 5000) {
  const run = async () => {
    if (busy[name]) return;
    busy[name] = true;
    try { await fn(); } catch (e) { console.error(`[job:${name}]`, e.message); } finally { busy[name] = false; }
  };
  timers.push(setTimeout(run, firstDelay));
  timers.push(setInterval(run, ms));
}

export function startJobs() {
  if (config.disableJobs) {
    console.log('[jobs] DISABLE_JOBS=1 — 백그라운드 작업 꺼짐');
    return;
  }
  every('worker', config.workerIntervalMs, workerTick, 3000);
  every('accounts', 6 * HOUR, maintainAccounts, 30000);
  every('insights', 3 * HOUR, async () => { if (getSettings().insights.autoCollect) await collectAll(); }, 2 * 60000);
  every('backup', HOUR, async () => { if (Date.now() - lastBackupAt() > DAY) await backupNow(); }, 60000);
}

export function stopJobs() {
  for (const t of timers) { clearTimeout(t); clearInterval(t); }
  timers.length = 0;
}
