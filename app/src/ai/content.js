// 글 생성 프롬프트와 결과 검증(타래 수, 500자 제한).
import { aiGenerate } from './providers.js';
import { threadsLength, trimToLimit, THREADS_TEXT_LIMIT } from '../lib/text.js';
import { REGULATED } from '../presets/compliance.js';

const TARGET = 430; // 이모지 바이트 계산 여유분을 두고 430자 목표

export const POST_TYPES = {
  simple: '간편 글',
  manual: '직접 작성',
  affiliate: '제휴마케팅',
  coupang: '쿠팡파트너스',
  expert: '전문성글',
  regulated: '심의 업종 글',
};

const BASE_RULES = `
[공통 규칙]
- 결과는 반드시 JSON 만 출력한다. 설명, 코드펜스 금지.
- 한국어로 쓴다. 각 타래(thread)는 ${TARGET}자 이하(공백 포함). 이모지는 한 타래에 3개 이하.
- 마크다운 금지(**, ##, -, * 글머리표). 줄바꿈으로만 호흡을 나눈다.
- 첫 타래 첫 줄은 스크롤을 멈추게 하는 훅이어야 한다.
- 링크(URL)는 본문에 넣지 않는다. 링크·고지문은 시스템이 따로 붙인다.
- 해시태그는 쓰지 않는다. 대신 topic_tag 에 주제 태그 1개(50자 이하, 마침표·& 금지, # 없이)를 넣는다.
- 사실이 불확실한 수치·효능·수익은 단정하지 않는다.`;

export function personaSystem(persona) {
  const p = persona?.system_prompt || '자연스럽고 친근한 한국어 SNS 말투로 쓴다.';
  return `너는 스레드(Threads) 전문 카피라이터다.\n[페르소나]\n${p}\n${BASE_RULES}`;
}

function productLines(products = []) {
  return products.map((p, i) => `${i + 1}) 제품명: ${p.name}${p.price ? ` / 가격: ${p.price}` : ''}${p.platform ? ` / 판매처: ${p.platform}` : ''}\n   특징·셀링포인트: ${p.points || '(없음)'}${p.benefit ? `\n   혜택: ${p.benefit}` : ''}`).join('\n');
}

export function typeInstructions(spec) {
  const t = spec.postType;
  if (t === 'simple') return '[글 종류: 간편 글] 가볍고 짧게. 각 타래 120~300자.';
  if (t === 'affiliate' || t === 'coupang') {
    return `[글 종류: 제휴마케팅] 아래 제품을 광고처럼 보이지 않게 실제 사용 경험·문제 해결 관점으로 소개한다. 가격은 바뀔 수 있으니 "지금 가격" 같은 단정은 피한다. 마지막 타래는 자연스럽게 "링크는 댓글에" 정도로 유도한다.\n${productLines(spec.products)}`;
  }
  if (t === 'expert') {
    return `[글 종류: 전문성글] 아래 참고 자료를 바탕으로 정확한 정보글을 쓴다. 자료에 없는 사실은 만들지 않는다. 핵심 → 근거 → 실천 팁 순서.\n[참고 자료]\n${String(spec.referenceText || '(자료 없음 — 일반 지식으로 쓰되 단정 금지)').slice(0, 6000)}`;
  }
  if (t === 'regulated') {
    const c = REGULATED[spec.regulatedCategory];
    return `[글 종류: 심의 업종 글 — ${c?.label || ''}] 광고 심의를 고려해 보수적으로 쓴다. 다음 표현은 절대 쓰지 않는다: ${(c?.banned || []).join(', ')}. 효과·수익을 보장하거나 단정하지 않는다. 필수 고지문은 시스템이 마지막 댓글에 붙이므로 본문에 쓰지 않는다.`;
  }
  return '';
}

function userPrompt(spec, { threadCount, postsCount, versionNo, avoidTexts }) {
  const lines = [
    `주제: ${spec.topic || '(자유)'}`,
    spec.highlights ? `꼭 담을 내용(하이라이트): ${spec.highlights}` : '',
    spec.guide ? `작성 가이드: ${spec.guide}` : '',
    typeInstructions(spec),
    spec.referencePost ? `[참고 글 — 구조와 훅 스타일만 참고하고 문장은 절대 베끼지 마]\n${String(spec.referencePost).slice(0, 2000)}` : '',
    spec.imagesNote ? `첨부 이미지가 함께 제공된다. 이미지에 보이는 실제 내용을 반영한다.` : '',
    versionNo ? `이 글은 같은 주제의 ${versionNo}번째 버전이다. 다른 버전과 첫 문장·구성·표현이 겹치지 않게 완전히 새롭게 쓴다.` : '',
    avoidTexts?.length ? `[아래 글과 비슷하면 안 된다 — 다른 훅, 다른 전개로]\n${avoidTexts.map((t) => t.slice(0, 300)).join('\n---\n')}` : '',
    `글 ${postsCount}개를 만든다. 글마다 서로 다른 각도로 쓴다. 각 글은 정확히 ${threadCount}개의 타래로 구성한다.`,
    `출력 형식(JSON): {"posts":[{"threads":["1번째 타래","2번째 타래"],"topic_tag":"주제태그"}]}`,
  ];
  return lines.filter(Boolean).join('\n\n');
}

function mockPosts(spec, { threadCount, postsCount, versionNo }) {
  return {
    posts: Array.from({ length: postsCount }, (_, i) => ({
      threads: Array.from({ length: threadCount }, (_, j) => `[모의 v${versionNo || 1}] ${spec.topic || '주제'} 글${i + 1} 타래${j + 1} — ${Math.random().toString(36).slice(2, 10)}`),
      topic_tag: '살림꿀팁',
    })),
  };
}

function normalizeTopicTag(tag) {
  const t = String(tag || '').replace(/^#/, '').replace(/[.&]/g, '').trim();
  return t ? t.slice(0, 50) : '';
}

/** AI 가 지키지 못한 길이·개수를 바로잡는다 (초과 타래는 한 번 줄이고, 그래도 넘으면 자른다) */
export async function enforceLimits(posts, { threadCount, persona }) {
  const out = [];
  for (const p of posts) {
    let threads = (Array.isArray(p.threads) ? p.threads : [p.text || '']).map((t) => String(t || '').trim()).filter(Boolean);
    if (threads.length > threadCount) {
      const extra = threads.slice(threadCount - 1).join('\n');
      threads = [...threads.slice(0, threadCount - 1), extra];
    }
    const fixed = [];
    for (const t of threads) {
      if (threadsLength(t) <= THREADS_TEXT_LIMIT) { fixed.push(t); continue; }
      let shorter = t;
      try {
        shorter = await rewriteText({ text: t, instruction: `${TARGET}자 이내로 줄여줘. 핵심과 말투는 유지.`, persona });
      } catch { /* 실패하면 아래에서 자른다 */ }
      fixed.push(trimToLimit(shorter));
    }
    out.push({ threads: fixed, topic_tag: normalizeTopicTag(p.topic_tag) });
  }
  return out;
}

/**
 * 계정 1개(또는 공통) 분량의 글 생성.
 * @returns {Promise<{threads:string[], topic_tag:string}[]>}
 */
export async function generatePosts({ spec, persona, threadCount = 3, postsCount = 1, images = [], webSearch = false, versionNo = 0, avoidTexts = [] }) {
  const s = { ...spec, imagesNote: images.length > 0 };
  const opts = { threadCount, postsCount, versionNo, avoidTexts };
  const r = await aiGenerate({
    system: personaSystem(persona),
    user: userPrompt(s, opts),
    images,
    webSearch,
    json: true,
    mock: () => mockPosts(spec, opts),
  });
  const posts = Array.isArray(r?.posts) ? r.posts : Array.isArray(r) ? r : [];
  if (!posts.length) throw new Error('AI 가 글을 만들지 못했습니다. 다시 시도해 주세요.');
  return enforceLimits(posts.slice(0, postsCount), { threadCount, persona });
}

export async function rewriteText({ text, instruction, persona }) {
  const r = await aiGenerate({
    system: personaSystem(persona),
    user: `아래 타래 글을 다시 써줘.\n요청: ${instruction || '더 자연스럽고 후킹되게, 같은 길이로'}\n${TARGET}자 이하.\n출력 형식(JSON): {"text":"..."}\n\n[원문]\n${text}`,
    json: true,
    mock: () => ({ text: `[다듬음] ${String(text).slice(0, 200)}` }),
  });
  const out = String(r?.text || '').trim();
  if (!out) throw new Error('AI 응답이 비었습니다');
  return trimToLimit(out);
}

export async function personaFromTexts({ texts, name }) {
  const joined = texts.map((t, i) => `(${i + 1}) ${String(t).slice(0, 600)}`).join('\n').slice(0, 12000);
  const r = await aiGenerate({
    system: '너는 SNS 문체 분석가다. JSON 만 출력한다.',
    user: `아래 글들의 말투를 분석해서, 같은 사람이 쓴 것처럼 글을 쓰게 하는 "페르소나 지침"을 만들어줘.\n지침에는 화자 설정, 어미(반말/존댓말), 문장 길이, 줄바꿈 습관, 자주 쓰는 표현, 이모지 사용량, 첫 줄 훅 스타일, 금지할 것을 구체적으로 적는다. 원문 문장을 그대로 복사하지 않는다.\n출력 형식(JSON): {"name":"짧은 이름","description":"한 줄 설명","system_prompt":"지침 전문"}\n\n${joined}`,
    json: true,
    mock: () => ({ name: name || '내 말투', description: '모의 분석', system_prompt: '반말, 짧은 문장, 이모지 1개.' }),
  });
  if (!r?.system_prompt) throw new Error('페르소나 분석 결과가 비었습니다');
  return { name: name || r.name || '내 말투', description: r.description || '', system_prompt: String(r.system_prompt) };
}

export async function refinePersonaPrompt(prompt) {
  const r = await aiGenerate({
    system: '너는 프롬프트 엔지니어다. JSON 만 출력한다.',
    user: `아래 SNS 글쓰기 페르소나 지침을 더 구체적이고 일관되게 다듬어줘. 의미는 유지하고 화자, 말투, 문장 길이, 이모지, 훅, 금지사항 항목을 갖추게 해.\n출력 형식(JSON): {"system_prompt":"..."}\n\n${prompt}`,
    json: true,
    mock: () => ({ system_prompt: `${prompt}\n(다듬음)` }),
  });
  return String(r?.system_prompt || prompt);
}

export async function samplePost(persona, topic) {
  const posts = await generatePosts({ spec: { topic: topic || '요즘 잘 쓰는 살림템', postType: 'simple' }, persona, threadCount: 1, postsCount: 1 });
  return posts[0].threads[0];
}

export async function topicIdeas({ trends = [], niche = '', count = 5 }) {
  const r = await aiGenerate({
    system: '너는 스레드 콘텐츠 기획자다. JSON 만 출력한다.',
    user: `현재 트렌드: ${trends.slice(0, 30).join(', ') || '(없음)'}\n내 계정 분야: ${niche || '생활/살림/육아 꿀템'}\n트렌드와 내 분야를 자연스럽게 연결한 스레드 글 주제 ${count}개를 제안해. 억지 연결은 빼.\n출력 형식(JSON): {"ideas":[{"topic":"주제","highlights":"담을 포인트","trend":"연결한 트렌드"}]}`,
    json: true,
    mock: () => ({ ideas: [{ topic: '모의 주제', highlights: '포인트', trend: trends[0] || '' }] }),
  });
  return Array.isArray(r?.ideas) ? r.ideas.slice(0, count) : [];
}

export async function suggestReply({ postText, replyText, persona }) {
  const r = await aiGenerate({
    system: personaSystem(persona),
    user: `내 글에 달린 댓글에 답글을 써줘. 짧고 친근하게(150자 이내), 질문이면 성실히 답한다. 링크 금지.\n출력 형식(JSON): {"text":"..."}\n\n[내 글]\n${String(postText || '').slice(0, 800)}\n\n[댓글]\n${replyText}`,
    json: true,
    mock: () => ({ text: '댓글 고마워요! 😊' }),
  });
  return trimToLimit(String(r?.text || ''));
}
