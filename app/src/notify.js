// 알림: 앱 안 알림함 + 텔레그램 + 웹훅(선택).
import { db, getSettings, getSecret, now } from './db.js';

export async function sendTelegram(text, { token, chatId } = {}) {
  const botToken = token || getSecret('telegram_bot_token');
  const chat = chatId || getSettings().notify.telegramChatId;
  if (!botToken || !chat) throw Object.assign(new Error('텔레그램 봇 토큰과 채팅 ID 를 먼저 설정하세요'), { status: 400 });
  const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000), disable_web_page_preview: true }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.ok === false) throw new Error(`텔레그램 전송 실패: ${body.description || res.status}`);
  return true;
}

/**
 * @param {{level?: 'info'|'success'|'warn'|'error', title: string, body?: string, event?: string}} n
 * event: published | failed | disconnected | tokenExpiring (설정에서 끈 이벤트는 외부로 안 보냄)
 */
export async function notify({ level = 'info', title, body = '', event }) {
  db.prepare('INSERT INTO notifications (at, level, title, body) VALUES (?, ?, ?, ?)').run(now(), level, title, body);
  const s = getSettings().notify;
  if (event && s.events && s.events[event] === false) return;
  if (!event && level !== 'error') return;
  const text = `[스레드 멀티] ${title}${body ? `\n${body}` : ''}`;
  const jobs = [];
  if (s.telegramEnabled) jobs.push(sendTelegram(text));
  if (s.webhookUrl) {
    jobs.push(fetch(s.webhookUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ level, title, body, event, at: new Date().toISOString() }),
      signal: AbortSignal.timeout(10000),
    }));
  }
  const results = await Promise.allSettled(jobs);
  for (const r of results) if (r.status === 'rejected') console.warn('[notify]', r.reason?.message || r.reason);
}
