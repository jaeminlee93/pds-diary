# Plan-Do-See 다이어리

SKT ALEPH 과제 6·7 · 계획(Plan)·실행(Do)·회고(See) 데이터 연계, 로그인과 사용자별 접근 제어

## 버전과 주소

| 버전 | 화면 | 서버(API) | DB | 소스 |
|---|---|---|---|---|
| 과제 6 (로그인 없음, 고정) | https://jaeminlee93.github.io/pds-diary/ | https://pds-diary-api.jaeminlee93.workers.dev | D1 `pds-diary` | 저장소 맨 위 화면 파일, 서버 코드는 과제 6 제출 commit `664ada2` |
| 과제 7 (로그인·접근 제어) | https://jaeminlee93.github.io/pds-diary/v2/ | https://pds-diary-v2.jaeminlee93.workers.dev | D1 `pds-diary-v2` (과제 6 DB 복사본 + `0002_auth.sql`) | `v2/` 화면, `worker/` 서버 |

- 과제 6 결과물은 채점이 끝날 때까지 그대로 둡니다. 그래서 과제 7은 같은 저장소에서 주소·서버·DB를 따로 둡니다.
- 과제 7 DB는 과제 6 DB를 내보내 복사한 뒤 인증 테이블을 더했습니다. 과제 6에서 입력한 본인 기록은 회원가입 뒤 `worker/scripts/claim-legacy.sql.example`로 본인 계정에 옮겼습니다.
- 과제 7에서는 로그인한 사용자만 자기 기록을 볼 수 있습니다. 인증·세션·접근 제어 규칙은 `API-CONTRACT.md`에 있습니다.

## 구조

| 구성 요소 | 위치 | 하는 일 |
|---|---|---|
| 화면 | GitHub Pages (`index.html`, `app.js`, `style.css`, `config.js`) | 계획·할 일·실행 기록·회고 화면 |
| 서버 | Cloudflare Workers (`worker/src/app.js`, `worker/src/auth.js`) | 로그인·세션, 사용자별 접근 제어, 입력 검사, 저장, 회고 집계, 5일 관찰, 내보내기 |
| DB | Cloudflare D1 (`worker/migrations/0001_init.sql`, `0002_auth.sql`) | 실제 데이터 보관 |
| DB 설명서 | `contracts/pds-schema-v2.json` | 테이블·칼럼·관계·날짜 규칙 |
| API 계약 | `API-CONTRACT.md` | 화면과 서버가 함께 따르는 요청·응답 규칙 |

브라우저에는 서버 주소만 있고 DB 접근 열쇠가 없습니다. DB는 서버(Workers) 안의 바인딩으로만 접근합니다.

## 테이블

| 테이블 | 담는 것 | 핵심 규칙 |
|---|---|---|
| `plans` | 계획 (기간·우선순위·성공 기준·예상 시간) | 반영한 회고 개선점(`applied_retro_id`) 연결 |
| `plan_revisions` | 계획 수정 이력 | 1번이 최초 계획. 수정할 때마다 새 행만 추가하고 기존 행은 바꾸지 않음 |
| `todos` | 할 일 (마감일·우선순위·태그·예상 시간·상태) | 삭제는 `deleted_at` 표시. 목록·집계에서 빠짐 |
| `completions` | 완료 기록 | `todo_id` UNIQUE, `idempotency_key` UNIQUE → 완료를 여러 번 눌러도 1건 |
| `run_logs` | 실행 기록 (시작·종료·실제 분·막힘 사유) | 계획·할 일 값을 덮어쓰지 않음 |
| `retros` | 회고 개선점 | 다음 계획이 이 개선점을 반영 |

## 회고 집계 규칙

대상은 해당 계획의 할 일 중 삭제되지 않은 것입니다. 숫자는 저장하지 않고 볼 때마다 서버가 계산합니다. 각 숫자를 누르면 근거 기록으로 이동합니다.

| 값 | 규칙 |
|---|---|
| 계획 수 | 대상 할 일 수 |
| 완료 수 | 현재 완료 상태인 대상 수 |
| 지연 수 | 미완료이면서 마감일이 오늘(Asia/Seoul)보다 앞선 대상 수. 완료한 할 일은 넣지 않음 |
| 막힘 수 | 막힘 사유가 적힌 실행 기록이 하나 이상인 대상 수 |
| 예상 시간 | 대상 할 일 예상 시간(분) 합 |
| 실제 시간 | 대상 할 일 실행 기록 실제 시간(분) 합 |
| 차이 | 실제 − 예상. 대상이 없으면 0 |

## 시간 규칙

- 시각은 ISO 8601 UTC로 저장하고, 화면에는 Asia/Seoul로 표시합니다.
- 날짜(기간·마감일)는 `YYYY-MM-DD`이고 "오늘"은 서울 기준입니다.
- 모든 시간 값의 단위는 분(정수)입니다.

## 보안 점검

| 항목 | 방법 | 결과 |
|---|---|---|
| 스크립트 삽입(XSS) | 할 일 제목에 `<script>alert(1)</script>` 저장 | 글자 그대로 표시, 실행 안 됨. 화면은 `textContent`로만 그림 |
| 비밀값 노출 | 저장소 전체에서 키·토큰·비밀번호 검색 | 0건. 브라우저·응답·Git 이력에 비밀값 없음 |
| 중복 완료 | 같은 할 일 완료 3회(2회 동시) | 완료 기록 1건, 회고 완료 수 +1 |
| 입력 검사 | 숫자·날짜·길이·우선순위 검사 | 잘못된 값은 400과 한국어 안내 |
| 출처 제한(CORS) | 허용 출처만 응답 | GitHub Pages·localhost만 허용 |

## 직접 실행

```bash
npm test                                   # 서버 자동 검사 44개 (의존성 없음, Node 22 이상)
node dev-server.mjs                        # 메모리 DB 개발 서버 (127.0.0.1:8787)
python -m http.server 8000                 # 화면: http://localhost:8000/?api=http://127.0.0.1:8787
```

## 배포

```bash
cd worker
npx wrangler login
npx wrangler d1 create pds-diary           # 나온 database_id를 wrangler.toml에 입력
npx wrangler d1 migrations apply pds-diary --remote
npx wrangler deploy                        # 나온 주소를 config.js의 API_BASE에 입력
```

Windows PowerShell에서 실행 정책 오류가 나면 `npx` 대신 `npx.cmd`를 씁니다.
