// 업로드 미디어: 저장, 공개 URL(Threads 서버가 가져갈 수 있어야 함), AI 이미지 읽기용 base64.
import fs from 'node:fs';
import path from 'node:path';
import { db } from './db.js';
import { config } from './config.js';

export const ALLOWED_MIME = {
  'image/jpeg': 'IMAGE', 'image/png': 'IMAGE',
  'video/mp4': 'VIDEO', 'video/quicktime': 'VIDEO',
};

export function uploadsDir() {
  return path.join(config.dataDir, 'uploads');
}

export function mediaPublicUrl(m) {
  if (!config.publicBaseUrl) throw new Error('PUBLIC_BASE_URL 이 없어 사진·영상을 Threads 에 보낼 수 없습니다(.env 확인).');
  return `${config.publicBaseUrl}/m/${m.public_token}/${encodeURIComponent(m.filename)}`;
}

export function getMediaRows(ids = []) {
  if (!ids.length) return [];
  const rows = db.prepare(`SELECT * FROM media WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids);
  const byId = new Map(rows.map((r) => [r.id, r]));
  return ids.map((id) => byId.get(Number(id))).filter(Boolean);
}

/** AI 비전용: 이미지(최대 4장, 각 7MB 이하)만 base64 로 */
export function imagesForAi(ids = []) {
  return getMediaRows(ids)
    .filter((m) => ALLOWED_MIME[m.mime] === 'IMAGE' && m.size <= 7 * 1024 * 1024)
    .slice(0, 4)
    .map((m) => ({ mime: m.mime, base64: fs.readFileSync(path.join(uploadsDir(), m.filename)).toString('base64') }));
}
