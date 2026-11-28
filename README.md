# 낱말 크로스워드

사전 속 3~6글자 낱말 30개로 만드는 한글 크로스워드 게임입니다.
이지(글자 5개 공개) · 일반 · 하드(5개 단어에 힌트 없음) 난이도, 망치 아이템, 타임 어택, 기록·통계를 지원합니다.

배포 구성: **Vercel**(화면 + API 함수) + **Turso**(SQLite 호환 DB)

## 구조

| 파일 | 역할 |
|---|---|
| `index.html`, `admin.html`, `css/`, `js/` | 브라우저 화면 (Vercel 에서는 `scripts/build-static.js` 가 `public/` 으로 모아 정적 파일로 배포) |
| `app.js` | `/api/*` 요청 처리기 (사용자·문제·진행·기록·통계·관리자) |
| `api/index.js` | Vercel 함수. 모든 `/api/*` 요청을 `app.js` 로 넘김 |
| `db.js` | 저장소. `TURSO_DATABASE_URL` 이 있으면 Turso, 없으면 로컬 SQLite 파일 |
| `server.js` | 로컬 서버 (정적 파일 + `app.js`, `vercel.json` 과 같은 주소 규칙) |
| `vercel.json` | 빌드 설정과 주소 규칙 (`/p/<ID>` → 게임, `/admin` → 관리자, `/api/*` → 함수) |

## 로컬 실행

Node.js 22 이상이 필요합니다.

```bash
npm install
node server.js            # http://localhost:8765  (데이터: data/crossword.db)
npm test                  # 서버 테스트 + 퍼즐 생성 검증
```

- 데이터 폴더는 `node server.js <포트> <데이터 폴더>` 또는 환경 변수 `CROSSWORD_DATA` 로 바꿀 수 있습니다.
- `TURSO_DATABASE_URL`·`TURSO_AUTH_TOKEN` 을 설정하고 실행하면 로컬 서버도 Turso 를 씁니다.
- 검증 모드: `http://localhost:8765/?verify`

## 사용자 구분

브라우저 쿠키(`cw_uid`, HttpOnly)의 비밀 토큰으로 사용자를 구분합니다. 같은 와이파이를 쓰는 다른 사람은 다른 사용자가 되고,
휴대폰처럼 IP가 바뀌어도 같은 사용자로 유지됩니다. 화면과 API가 같은 도메인이라 Vercel 에서도 쿠키가 그대로 동작합니다.
접속 IP는 `TRUST_PROXY` 설정에 따라 정합니다 (`vercel` = X-Real-IP, `1` = X-Forwarded-For, 없음 = 소켓 주소).
Vercel 함수에서는 자동으로 `vercel` 을 씁니다.

## 관리자 화면

`/admin` 에서 클리어 기록을 검색하고 삭제할 수 있습니다 (문제 ID·사용자 이름 검색, 난이도 필터,
기록 한 건 삭제, 한 사용자의 기록 모두 삭제). 삭제는 순위표·통계에 바로 반영되며 되돌릴 수 없습니다.

- 환경 변수 `ADMIN_TOKEN`(16자 이상)을 설정해야 켜집니다. 없으면 `/api/admin/*` 는 404 입니다.
- 로그인할 때 이 토큰을 입력합니다. 토큰은 그 브라우저 탭에만 보관되고(sessionStorage), 탭을 닫으면 로그아웃됩니다.
- 같은 IP에서 인증에 15분 안에 10번 실패하면 15분 동안 막힙니다 (실패 횟수는 DB 에 기록).
- 로컬: `ADMIN_TOKEN=<토큰> node server.js` 후 `http://localhost:8765/admin`

## Vercel + Turso 배포

`main` 에 push 하면 Vercel 의 GitHub 연동이 자동으로 배포합니다.
GitHub Actions([.github/workflows/test.yml](.github/workflows/test.yml))는 테스트만 실행합니다.

### 1. Turso DB 만들기

[Turso CLI](https://docs.turso.tech/cli/installation) 설치 후:

```bash
turso auth login
turso db create korean-crossword --location aws-ap-northeast-1   # 도쿄 (Vercel 함수 지역과 맞춤)
turso db show korean-crossword --url                              # → TURSO_DATABASE_URL
turso db tokens create korean-crossword                           # → TURSO_AUTH_TOKEN
```

테이블은 첫 요청 때 자동으로 만들어집니다. (사용할 수 있는 지역 이름은 `turso db locations` 로 확인)

### 2. Vercel 프로젝트 만들기

1. [vercel.com](https://vercel.com) → **Add New → Project** → 이 GitHub 저장소를 가져옵니다.
   Framework Preset 은 **Other** 로 두면 됩니다 (빌드 설정은 `vercel.json` 에 있음).
2. **Settings → Environment Variables** 에 등록합니다 (Production·Preview 모두).
   - `TURSO_DATABASE_URL` — 1번의 URL (`libsql://...`)
   - `TURSO_AUTH_TOKEN` — 1번의 토큰
   - `ADMIN_TOKEN` — 관리자 토큰 (16자 이상 무작위 값, 예: `openssl rand -base64 24`)
3. **Settings → Functions → Function Region** 을 Turso DB 와 가까운 곳(예: Tokyo `hnd1`)으로 바꿉니다.
4. 다시 배포(Deployments → Redeploy)하면 `https://<프로젝트>.vercel.app` 에서 열립니다.

토큰들은 저장소에 넣지 마세요. 로컬에서 쓸 때는 `.claude/` 처럼 git 이 무시하는 곳의 env 파일에 두고
`node --env-file=<파일> server.js` 로 실행할 수 있습니다.

### 3. 기존 데이터 옮기기 (Fly.io → Turso)

```bash
fly ssh sftp get /data/crossword.db ./fly-crossword.db -a korean-crossword
TURSO_DATABASE_URL=libsql://... TURSO_AUTH_TOKEN=... node scripts/import-to-turso.js ./fly-crossword.db
```

같은 ID 는 건너뛰므로 여러 번 실행해도 중복되지 않습니다. 옮긴 뒤 Vercel 주소에서 기록·통계가 보이는지 확인하고,
Fly.io 앱은 필요 없으면 `fly apps destroy korean-crossword` 로 지웁니다 (되돌릴 수 없으니 데이터를 옮긴 뒤에).

### 운영 메모

- Vercel 무료(Hobby) 플랜은 비상업적 용도만 허용합니다.
- 오래 접속이 없으면 첫 요청이 조금 느릴 수 있습니다 (함수 시작).
- 백업: `turso db shell korean-crossword .dump > backup.sql`
