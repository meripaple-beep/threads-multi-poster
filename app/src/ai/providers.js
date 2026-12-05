// AI 호출: Gemini / OpenAI / NVIDIA(OpenAI 호환). 키 여러 개를 돌려 쓰고 한도·오류 시 다음 키로 넘어간다.
import { db, getSettings, now } from '../db.js';
import { decrypt } from '../lib/crypto.js';
import { config } from '../config.js';
import { parseJsonLoose } from '../lib/text.js';

export class AiError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AiError';
  }
}

const OPENAI_BASE = { openai: 'https://api.openai.com/v1', nvidia: 'https://integrate.api.nvidia.com/v1' };

class KeyError extends Error {
  constructor(message, kind) {
    super(message);
    this.kind = kind; // 'dead' | 'temp' | 'request'
  }
}

function classify(status, message) {
  const m = String(message || '');
  if (status === 401 || status === 403 || status === 402 || /API key not valid|invalid api key|PERMISSION_DENIED|billing|insufficient_quota/i.test(m)) return 'dead';
  if (status === 429 || status >= 500 || status === 0 || /RESOURCE_EXHAUSTED|overloaded|timeout/i.test(m)) return 'temp';
  return 'request';
}

async function httpJson(url, init) {
  let res;
  try {
    res = await fetch(url, { ...init, signal: AbortSignal.timeout(120000) });
  } catch (e) {
    throw new KeyError(`네트워크 오류: ${e.message}`, 'temp');
  }
  const text = await res.text();
  let body = {};
  try { body = JSON.parse(text); } catch { body = { raw: text.slice(0, 300) }; }
  if (!res.ok) {
    const msg = body?.error?.message || body?.message || body?.detail || body?.raw || `HTTP ${res.status}`;
    throw new KeyError(`HTTP ${res.status}: ${msg}`, classify(res.status, msg));
  }
  return body;
}

async function callGemini({ key, model, system, user, images, json, webSearch }) {
  const parts = [{ text: user }];
  for (const img of images || []) parts.push({ inline_data: { mime_type: img.mime, data: img.base64 } });
  const body = {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts }],
    generationConfig: json && !webSearch ? { responseMimeType: 'application/json' } : {},
  };
  if (webSearch) body.tools = [{ google_search: {} }];
  const r = await httpJson(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
  });
  const cand = r.candidates?.[0];
  const text = (cand?.content?.parts || []).filter((p) => !p.thought && typeof p.text === 'string').map((p) => p.text).join('');
  if (!text) throw new KeyError(`Gemini 빈 응답 (${cand?.finishReason || r.promptFeedback?.blockReason || 'unknown'})`, 'request');
  return text;
}

async function callOpenAiCompatible({ provider, key, model, system, user, images, json }) {
  const content = images?.length
    ? [{ type: 'text', text: user }, ...images.map((i) => ({ type: 'image_url', image_url: { url: `data:${i.mime};base64,${i.base64}` } }))]
    : user;
  const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content }] };
  if (json && provider === 'openai') body.response_format = { type: 'json_object' };
  const r = await httpJson(`${OPENAI_BASE[provider]}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const text = r.choices?.[0]?.message?.content;
  if (!text) throw new KeyError('빈 응답', 'request');
  return text;
}

export function orderedKeys() {
  const s = getSettings().ai;
  const rows = db.prepare('SELECT * FROM ai_keys ORDER BY sort_order, id').all();
  const pref = s.defaultProvider;
  return rows
    .filter((k) => k.status !== 'unusable' && (k.cooldown_until || 0) <= now())
    .sort((a, b) => (a.provider === pref ? 0 : 1) - (b.provider === pref ? 0 : 1));
}

function modelFor(key) {
  return key.model || getSettings().ai.models[key.provider];
}

export async function callWithKey(key, opts) {
  const plain = decrypt(key.key_enc);
  const model = modelFor(key);
  if (key.provider === 'gemini') return callGemini({ ...opts, key: plain, model });
  return callOpenAiCompatible({ ...opts, provider: key.provider, key: plain, model });
}

function markKey(id, status, err, cooldownMs = 0) {
  db.prepare(`UPDATE ai_keys SET status=?, last_error=?, cooldown_until=?, fail_count = CASE WHEN ?='ok' THEN 0 ELSE fail_count+1 END,
    last_used_at=? WHERE id=?`).run(status, err || null, cooldownMs ? now() + cooldownMs : 0, status, now(), id);
}

/**
 * @param {{system: string, user: string, images?: {mime:string, base64:string}[], json?: boolean, webSearch?: boolean, mock?: () => any}} opts
 * json=true 이면 파싱된 객체를 돌려준다.
 */
export async function aiGenerate(opts) {
  const { json = true } = opts;
  if (config.aiMock) {
    if (!opts.mock) throw new AiError('AI_MOCK 모드인데 mock 응답이 없습니다');
    const m = opts.mock();
    return json ? m : String(m);
  }
  const keys = orderedKeys();
  if (!keys.length) throw Object.assign(new AiError('사용 가능한 AI 키가 없습니다. 설정 › AI 키에서 키를 추가하거나 [상태 초기화]를 누르세요.'), { status: 400 });
  const errors = [];
  for (const key of keys) {
    try {
      const text = await callWithKey(key, { ...opts, json });
      markKey(key.id, 'ok', null);
      if (!json) return text;
      try {
        return parseJsonLoose(text);
      } catch {
        errors.push(`${key.label || key.provider}: JSON 파싱 실패`);
        continue;
      }
    } catch (e) {
      const kind = e instanceof KeyError ? e.kind : 'request';
      errors.push(`${key.label || key.provider}: ${e.message}`);
      if (kind === 'dead') markKey(key.id, 'unusable', e.message.slice(0, 300));
      else if (kind === 'temp') markKey(key.id, 'temp_error', e.message.slice(0, 300), /429/.test(e.message) ? 5 * 60000 : 60000);
      // 'request' 오류(모델명 오타 등)는 키를 막지 않고 다음 키로 넘어간다
    }
  }
  throw new AiError(`모든 AI 키가 실패했습니다.\n${errors.join('\n')}`);
}

/** 키 한 개만 테스트 (설정 화면용) */
export async function testKey(keyRow) {
  try {
    const text = await callWithKey(keyRow, { system: 'Reply with JSON only.', user: '{"ok": true} 를 그대로 출력', json: true });
    markKey(keyRow.id, 'ok', null);
    return { ok: true, sample: String(text).slice(0, 100) };
  } catch (e) {
    const kind = e instanceof KeyError ? e.kind : 'request';
    markKey(keyRow.id, kind === 'dead' ? 'unusable' : 'temp_error', e.message.slice(0, 300), kind === 'temp' ? 60000 : 0);
    return { ok: false, error: e.message };
  }
}
