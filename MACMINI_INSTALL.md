# 스레드 멀티 포스터 — 맥미니 설치 가이드

> 앱: Node.js + Express + SQLite, 셀프호스팅 Threads 멀티 계정 포스터 (DREATHS 대체)
> 이 파일의 앱은 검증 완료: `npm install` 성공, 린트 0 오류, 자동 테스트 36/36 통과, 서버 기동·로그인·홈·답글 화면 헤드리스 브라우저 확인 완료.

## 0. 준비물

- 맥미니에 Node.js 20.12 이상 (권장 22/24 LTS) — `node --version` 으로 확인
- Tailscale 설치·로그인 완료 (soi BBUBBU 때 쓰던 것)
- `threads-multi-poster.zip` 파일

## 1. 압축 풀기 + 설치

```bash
# 원하는 위치에 풀기 (예: 홈 폴더)
cd ~
unzip threads-multi-poster.zip
cd threads-multi-poster/app
npm install
```

## 2. 공개 주소 만들기 (Tailscale Funnel)

```bash
tailscale funnel --bg 3000
tailscale funnel status
```

- 처음이면 허용 링크가 나옵니다 → Tailscale 관리자 페이지에서 Funnel 권한 켜기.
- 나오는 주소가 공개 주소입니다. 예: `https://macmini.tailXXXX.ts.net` (끝에 `/` 없이).
- 이 주소는 **인터넷 전체에 공개**됩니다. 앱은 비밀번호 로그인으로 보호됩니다 (5번 틀리면 5분 잠김).

## 3. 설정 (`npm run setup`)

```bash
npm run setup
```

차례로 물어봅니다. 엔터만 누르면 `[괄호]` 안 기본값을 씁니다.

| 물음 | 입력할 것 |
|---|---|
| 로그인 비밀번호 | 앱 접속용 비밀번호 (6자 이상, 기억할 것) |
| 포트 | `3000` (그대로 엔터) |
| 공개 주소 | 2번에서 나온 Funnel 주소 (`https://macmini.tailXXXX.ts.net`) |
| Threads 앱 ID | 4번에서 만든 Meta 앱의 **Threads 앱 ID** (나중에 입력해도 됨) |
| Threads 앱 시크릿 | 같은 앱의 **Threads 앱 시크릿** (나중에 입력해도 됨) |

- `SESSION_SECRET`, `ENCRYPTION_KEY`는 자동으로 랜덤 생성됩니다.
- 다시 실행해도 `ENCRYPTION_KEY`는 그대로 유지됩니다 (바꾸면 저장된 토큰·키를 못 읽습니다).
- ⚠️ `.env` 파일은 절대 다른 사람에게 보내지 마세요. `ENCRYPTION_KEY`는 따로 안전한 곳에 백업해 두세요.

## 4. Meta 개발자 앱 만들기 (처음 한 번)

1. https://developers.facebook.com 접속 → 페이스북 계정 로그인 → (처음이면) 개발자 등록(휴대폰 인증).
2. **내 앱 → 앱 만들기** → 앱 이름(예: `ThreadsMulti`) → 연락처 이메일 입력.
3. 사용 사례에서 **"Threads API 액세스"** 선택 → 비즈니스 포트폴리오는 "연결 안 함" → 앱 만들기.
4. 왼쪽 **사용 사례 → Threads API 액세스 → 맞춤 설정**:
   - **권한**: `threads_basic` 외에 모두 추가 — `threads_content_publish`, `threads_manage_insights`, `threads_manage_replies`, `threads_read_replies`, `threads_manage_mentions`, `threads_delete`
   - **설정** (리디렉션 콜백 URL):
     - `https://맥미니주소/oauth/callback`
     - 앱 제거 콜백: `https://맥미니주소/oauth/deauthorize`
     - 삭제 콜백: `https://맥미니주소/oauth/delete`
     - 저장 후 목록에 끝에 `/`가 붙었는지 확인 (붙었으면 `.env`의 `THREADS_REDIRECT_URI`도 똑같이 맞추기)
5. **앱 설정 → 기본 설정**에서 **"Threads 앱 ID"**와 **"Threads 앱 시크릿"**을 복사합니다.
   ⚠️ 페이스북 "앱 ID"와 **다른 값**입니다. 반드시 *Threads*라고 적힌 칸을 쓰세요.
6. 앱은 **개발 모드 그대로** 둡니다. 내 계정에만 쓰므로 앱 검수(App Review)가 필요 없습니다.

## 5. 테스터 등록 (계정마다 한 번)

1. 앱 대시보드 **앱 역할 → 역할 → "Threads 테스터 추가"** → Threads 아이디(@ 없이) 입력 → 계정 수만큼 반복.
2. 각 Threads 계정으로 로그인해서 초대 수락: threads.com(웹) 또는 앱 → **설정 → 계정 → 웹사이트 권한 → 초대** → 수락. (수락 안 하면 연결 시 "권한 없음" 오류)

## 6. 서버 실행 (pm2, 항상 켜둠)

```bash
# pm2가 없으면 먼저 설치
npm i -g pm2

# 앱 폴더에서
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup   # 나온 안내 문구대로 한 번 더 실행
```

- 재시작: `pm2 restart threads-multi`
- 로그 보기: `pm2 logs threads-multi`
- 접속: `https://맥미니주소` → 설정한 비밀번호로 로그인

## 7. Threads 계정 연결

1. 앱 → **더보기 → 계정 관리 → + 계정 연결** → Threads 로그인/허용 → "연결 완료".
2. **다음 계정 연결 전에** 같은 브라우저에서 threads.com 로그아웃 → 다음 계정으로 로그인 → 다시 **+ 계정 연결**.
   - 요령: 크롬 "게스트 창"이나 시크릿 창에서 1계정씩 하면 편합니다. 연결은 서버에 저장되므로 창을 닫아도 유지됩니다.
3. 토큰은 60일짜리이고, 앱이 **7일마다 자동 갱신**합니다.

## 7-1. 계정 그룹 + 하루 발행 상한 (버튼으로 관리)

- 화면: **계정 관리** (`#/accounts`) 맨 위 "계정 그룹" 섹션.
- 그룹 만들기: 이름 입력 → **[그룹 만들기]** 버튼. 그룹 카드마다 **[+ @계정이름]** 버튼을 눌러 멤버 추가, 멤버 옆 **[×]** 버튼으로 제거, **[이름 변경]**·**[삭제]** 버튼으로 관리합니다. 그룹을 지워도 계정은 지워지지 않습니다.
- 글쓰기 1단계에서 그룹 버튼(칩)을 누르면 그 그룹 계정만 한 번에 선택되고, 다시 누르면 해제됩니다. 끊긴 계정은 자동으로 빼고, 칩에 "n개 중 m개 선택 가능"으로 표시됩니다. 개별 계정 체크박스도 그대로 쓸 수 있습니다.
- 하루 발행 상한: 계정 관리 화면 각 계정 카드의 "하루 최대 글 수" — **[-] [+] 버튼**으로 조절하거나 숫자를 직접 입력합니다. 비워두면 기본값 10개입니다. 상한에 닿은 계정의 글은 다음 날로 자동 미뤄집니다. 그룹 멤버 목록에서도 각 계정의 상한(`@이름 · 하루 N개`)을 볼 수 있습니다.

## 8. 매일 댓글 답글 (지금 바로 필요한 기능)

- 화면: 하단 탭 **더보기 → 답글·멘션** (`#/replies`)
- 계정 선택 → **내 글** → 달린 답글 목록에서 **숨기기 / 답글 달기 / AI 답글 초안** 사용, **멘션** 탭에서 나를 언급한 글 확인.
- ⚠️ 먼저 7번대로 Threads 계정을 연결해야 답글이 보입니다. 연결 전에는 "연결된 계정이 없습니다"만 뜹니다.

## 참고

- 테스트 모드: `.env`에 `DRY_RUN=1`을 넣으면 실제로 올리지 않고 모의 발행만 합니다. 실전에서는 `DRY_RUN=0` (또는 줄 삭제).
- AI 글 생성: 설정 → AI 키에 Gemini 키를 넣으면 됩니다 (무료 한도). 키가 없어도 직접 작성·예약·발행은 됩니다.
- 백업: 설정 → 백업에서 DB 다운로드. `data/` 폴더와 `.env`는 맥미니에만 두고, 다른 PC로 복사하지 마세요.
- 문제 생기면: `pm2 logs threads-multi` 로그 확인 후, `~/threads-multi-poster/app` 폴더 그대로 전달하면 됩니다.
