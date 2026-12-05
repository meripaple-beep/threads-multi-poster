// 추천 제휴 댓글 템플릿. {제품명} {가격} {혜택} {제휴링크} {심의문구} 치환자를 쓴다.
export const COUPANG_DISCLOSURE = '이 포스팅은 쿠팡 파트너스 활동의 일환으로, 이에 따른 일정액의 수수료를 제공받습니다.';
export const GENERIC_DISCLOSURE = '이 게시물은 제휴 마케팅 활동의 일환으로, 구매 시 일정액의 수수료를 제공받을 수 있습니다.';

export const PRESET_TEMPLATES = [
  { key: 'tpl_asked', name: '너무 많이 물어봐서', body: '너무 많이 물어봐서 아래 링크 달게 👇\n{제품명}\n{제휴링크}\n\n{심의문구}' },
  { key: 'tpl_curious', name: '궁금하면 링크 확인', body: '이 제품이 궁금하면 아래 링크 확인해 👇\n{제품명} {가격}\n{제휴링크}\n\n{심의문구}' },
  { key: 'tpl_recommend', name: '꼭 구매 추천', body: '{제품명}은 꼭 구매를 추천해!\n{혜택}\n{제휴링크}\n\n{심의문구}' },
  { key: 'tpl_info', name: '정보 궁금하신 분들', body: '정보 궁금하신 분들은 아래 링크 참고해봐! 👇\n{제휴링크}\n\n{심의문구}' },
];
