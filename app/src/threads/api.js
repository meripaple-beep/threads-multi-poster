// Threads Graph API 클라이언트 (graph.threads.com/v1.0). 모든 호출은 서버에서만 한다.
import { config } from '../config.js';

export class ThreadsApiError extends Error {
  constructor(message, info = {}) {
    super(message);
    this.name = 'ThreadsApiError';
    Object.assign(this, info);
  }
}

const RATE_CODES = new Set([4, 17, 32, 613]);

function toError(status, body) {
  const e = body?.error || body || {};
  const code = Number(e.code ?? body?.code ?? 0);
  const subcode = Number(e.error_subcode ?? 0);
  const message = e.error_user_msg || e.message || body?.error_message || `HTTP ${status}`;
  const authError = code === 190 || code === 102 || (status === 401);
  const rateLimited = status === 429 || RATE_CODES.has(code);
  const retryable = rateLimited || status >= 500 || e.is_transient === true || code === 1 || code === 2;
  return new ThreadsApiError(`[Threads ${status}/${code}${subcode ? '/' + subcode : ''}] ${message}`, {
    status, code, subcode, authError, rateLimited, retryable,
  });
}

async function request(method, pathname, { token, params = {}, base = 'versioned', timeoutMs = 30000 } = {}) {
  const root = base === 'versioned' ? `${config.threadsGraphBase}/${config.graphVersion}` : config.threadsGraphBase;
  const url = new URL(`${root}/${String(pathname).replace(/^\//, '')}`);
  const all = { ...params };
  if (token) all.access_token = token;
  const clean = Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined && v !== null && v !== ''));
  const init = { method, signal: AbortSignal.timeout(timeoutMs) };
  if (method === 'POST') {
    init.body = new URLSearchParams(clean);
    init.headers = { 'content-type': 'application/x-www-form-urlencoded' };
  } else {
    for (const [k, v] of Object.entries(clean)) url.searchParams.set(k, String(v));
  }
  let res;
  try {
    res = await fetch(url, init);
  } catch (err) {
    throw new ThreadsApiError(`Threads 네트워크 오류: ${err.message}`, { status: 0, retryable: true });
  }
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { error: { message: text.slice(0, 300) } }; }
  if (!res.ok || body.error || body.error_message) throw toError(res.status, body);
  return body;
}

// ---------- OAuth ----------
export function buildAuthorizeUrl(state) {
  const u = new URL(`${config.threadsAuthBase}/oauth/authorize`);
  u.searchParams.set('client_id', config.threadsAppId);
  u.searchParams.set('redirect_uri', config.threadsRedirectUri);
  u.searchParams.set('scope', config.threadsScopes.join(','));
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('state', state);
  return u.toString();
}

export async function exchangeCode(code) {
  return request('POST', 'oauth/access_token', {
    base: 'root',
    params: {
      client_id: config.threadsAppId,
      client_secret: config.threadsAppSecret,
      grant_type: 'authorization_code',
      redirect_uri: config.threadsRedirectUri,
      code: String(code).replace(/#_$/, ''),
    },
  });
}

export async function exchangeLongLived(shortToken) {
  return request('GET', 'access_token', {
    base: 'root',
    params: { grant_type: 'th_exchange_token', client_secret: config.threadsAppSecret, access_token: shortToken },
  });
}

export async function refreshLongLived(longToken) {
  return request('GET', 'refresh_access_token', {
    base: 'root',
    params: { grant_type: 'th_refresh_token', access_token: longToken },
  });
}

// ---------- 프로필 / 글 ----------
export function getMe(token) {
  return request('GET', 'me', { token, params: { fields: 'id,username,name,threads_profile_picture_url,threads_biography' } });
}

export function getUserThreads(token, userId, limit = 25) {
  return request('GET', `${userId}/threads`, {
    token,
    params: { fields: 'id,text,timestamp,permalink,media_type,topic_tag,is_quote_post', limit },
  });
}

export function getMedia(token, mediaId, fields = 'id,permalink,timestamp,text') {
  return request('GET', mediaId, { token, params: { fields } });
}

export function deleteMedia(token, mediaId) {
  return request('DELETE', mediaId, { token });
}

// ---------- 발행 ----------
/** params: media_type, text, image_url, video_url, is_carousel_item, children, reply_to_id, link_attachment, topic_tag, is_made_with_ai */
export function createContainer(token, userId, params) {
  return request('POST', `${userId}/threads`, { token, params, timeoutMs: 60000 });
}

export function getContainerStatus(token, containerId) {
  return request('GET', containerId, { token, params: { fields: 'id,status,error_message' } });
}

export function publishContainer(token, userId, creationId) {
  return request('POST', `${userId}/threads_publish`, { token, params: { creation_id: creationId }, timeoutMs: 60000 });
}

export async function getPublishingLimit(token, userId) {
  const r = await request('GET', `${userId}/threads_publishing_limit`, {
    token, params: { fields: 'quota_usage,config,reply_quota_usage,reply_config' },
  });
  return r.data?.[0] || {};
}

// ---------- 답글 / 멘션 ----------
const REPLY_FIELDS = 'id,text,username,permalink,timestamp,media_type,media_url,has_replies,root_post,replied_to,is_reply,is_reply_owned_by_me,hide_status';

export function getReplies(token, mediaId) {
  return request('GET', `${mediaId}/replies`, { token, params: { fields: REPLY_FIELDS, reverse: 'false' } });
}

export function getConversation(token, mediaId) {
  return request('GET', `${mediaId}/conversation`, { token, params: { fields: REPLY_FIELDS, reverse: 'false' } });
}

export function manageReply(token, replyId, hide) {
  return request('POST', `${replyId}/manage_reply`, { token, params: { hide: hide ? 'true' : 'false' } });
}

export function getMentions(token, userId) {
  return request('GET', `${userId}/mentions`, { token, params: { fields: 'id,text,username,permalink,timestamp,media_type' } });
}

// ---------- 인사이트 ----------
export function getMediaInsights(token, mediaId) {
  return request('GET', `${mediaId}/insights`, { token, params: { metric: 'views,likes,replies,reposts,quotes,shares' } });
}

export function getUserInsights(token, userId, metric, since, until) {
  return request('GET', `${userId}/threads_insights`, { token, params: { metric, since, until } });
}

/** insights 응답(data 배열)을 {metric: number} 로 평탄화 */
export function flattenInsights(resp) {
  const out = {};
  for (const m of resp?.data || []) {
    let v = 0;
    if (m.total_value && typeof m.total_value.value === 'number') v = m.total_value.value;
    else if (Array.isArray(m.link_total_values)) v = m.link_total_values.reduce((s, x) => s + (Number(x.value) || 0), 0);
    else if (Array.isArray(m.values)) v = m.values.reduce((s, x) => s + (Number(x.value) || 0), 0);
    out[m.name] = v;
  }
  return out;
}
