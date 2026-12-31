# 원격 하네스 로컬 MCP 서버 (2단계 뼈대)

읽기 전용 도구(`model_policy`, `tech_hive_check_draft`, `knowledge_resolve`와 하네스 절차 도구 `harness_route`, `harness_procedure`, `harness_check`)를 MCP로 내보내는 서버다. `model_policy`는 기존 로컬 판정 함수(`scripts/lib/model-policy.mjs`)를, `tech_hive_check_draft`는 Tech Hive 게시 전 검사(`scripts/lib/tech-hive-publish-check.mjs`의 `checkPublishDraft`)를 그대로 호출하므로 같은 입력에 같은 답을 낸다.

- 전송: Streamable HTTP, `POST /mcp`, stateless, JSON 응답
- 주소: `127.0.0.1:8787` (`OH_MY_AI_MCP_PORT`로 포트만 바꿀 수 있다. 호스트는 고정)
- 계약: `docs/architecture/remote-harness-model-policy-contract.md` §5 (입출력 사본은 `contracts/model-policy.schema.json`, `contracts/tech-hive-check.schema.json`)

## 하네스 절차 도구 3개 (읽기 전용, RPL-277 V0.1)

자연어 요청이 절차(일상 질문의 쉬운 설명·글 다듬기·방법 평가·근거 확인·선택지 비교, 개발 업무의 보고·개발 흐름·사전 점검 등)를 필요로 할 때 Host(예: Claude)가 절차를 고르고 받아 쓰도록 돕는 도구 세 개다. 서버는 판단하거나 실행하지 않고, 공개 요약과 단순 일치 결과만 돌려준다.

- `harness_route`: 입력 `request`(1~2000자), `task_type?`(영문·숫자·`._-`, 64자 이하). 공개 절차 11개의 `route.keywords`·`task_types`를 단순 일치로 보고 후보 최대 3개를 준다. 후보는 항상 `procedure`(11개 enum 중 하나)와 `callable: true`를 가지며, `harness_procedure`로 바로 받을 수 있는 절차만 추천한다. 연결 절차가 없는 스킬(예: Jira·세션 연결)은 추천하지 않는다. `skills/skill-index.json`에서 `visibility: hidden`인 스킬과 연결된 절차는 제외한다. 요청 원문은 저장·로그·응답 어디에도 남기지 않는다.
- `harness_procedure`: 입력 `procedure` 하나. 개발 업무용 6개(`f1_report`, `korean_writing`, `dev_main_flow`, `senior_preflight`, `f4_goal_closure_basic`, `runtime_support`)와 일상 질문용 5개(`easy_explain`, `polish_korean`, `method_check`, `fact_check`, `compare_options`). 출력은 `procedure`, `title`, `when_to_use`, `steps[]`, `checklist[]`, `limits[]`, `source_version`. 내용은 `contracts/harness-procedures.v1.json`의 공개 요약만 쓴다. `runtime_support`는 `capabilities/runtime-capabilities.json`에서 런타임별 지원 상태와 제약만 덧붙이고, 검증 기록·식별 정보(`last_verified_by`, `evidence_refs`, `source` 등)는 주지 않는다. `f4_goal_closure_basic`의 `limits`에는 "서버가 자동 실행하지 않는다, Host에서 사용자가 승인한 범위만 한다"가 명시된다.
- `harness_check`: 입력 `check`(`f1_structure` | `korean_report`), `text`(1~20000자). 출력 `verdict`(PASS | FAIL), `findings[]`(최대 50개, 각 200자 이하), `advisory_only: true`, `metrics`(한국어 보고만). `f1_structure`는 `scripts/f1-report-advisory.mjs`의 `checkF1Report`, `korean_report`는 `scripts/lib/korean-report-guard.mjs`의 판정을 그대로 쓴다. 처리 시간은 2초 Worker 제한, 동시 실행은 2개까지다(넘으면 대기 없이 거부). 본문은 저장·로그하지 않는다. 단, `findings`의 F1 지적 문장에는 입력의 짧은 조각(200자 이하)이 들어갈 수 있다.

**일상 질문용 절차와 고위험 경계 (RPL-628)**

- 1차 방어는 절차 본문이다. `harness_procedure`는 질문을 받지 않아 위험을 판단할 수 없으므로, 다섯 절차 모두 `steps` 첫 줄에 같은 안전 확인을 둔다. 건강·법률·투자 판단은 일반 정보, 확인할 곳, 전문가에게 물을 질문까지만 돕고, 급한 위험 신호가 있으면 119 등 도움받을 곳을 먼저 말한다.
- `harness_route`는 보조다. 건강·법률·투자·위급 표현이 있으면 이 다섯 절차를 `low`로 안내하지 않고(`medium`) `note`에 안전 안내를 넣는다. 일상 절차가 후보에 있으면 `note`에 "등급은 키워드 기준이며 질문의 위험을 판정한 것이 아니다"를 항상 넣는다. 한국어 표현 목록이라 놓치거나 넓게 잡을 수 있다. 분류용 모델은 쓰지 않는다. 출력 구조는 그대로이고 `procedure`가 가질 수 있는 값만 늘었다.
- 기존 6개 절차의 내용과 추천 순서는 바뀌지 않는다. 일상 절차는 항상 기존 절차 뒤에 놓인다.
- `source_version`: `contracts/harness-procedures.v1.json`의 절차 내용이 바뀌면 함께 올린다. 절차 추가와 문구 수정은 `v1.1`처럼 뒤 숫자를, 출력 구조가 달라지면 앞 숫자를 올린다.

**DEV 시험 방법**

로컬 서버로 베타와 같은 도구 3개를 확인한다.

```bash
cd server && npm ci
OH_MY_AI_BETA_MODE=1 npm start
```

다른 터미널에서 절차 하나를 받아 본다. `steps` 첫 줄이 안전 확인이고 `source_version`이 파일과 같으면 정상이다.

```bash
curl -s http://127.0.0.1:8787/mcp -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"harness_procedure","arguments":{"procedure":"fact_check"}}}'
```

자동 선택은 Claude Code에 붙여 도구 이름 없이 물어 확인한다: `claude mcp add --transport http dev-ai http://127.0.0.1:8787/mcp`. DEV 배포는 이 변경에 들어 있지 않으며 Owner가 따로 실행한다.

**서버 안내문과 도구 설명 (RPL-628)**

- MCP `initialize` 응답의 선택 필드 `instructions`로 이 서버가 무엇을 주고 언제 유용한지 알린다(`server/src/app.mjs`의 `SERVER_INSTRUCTIONS`, 512자 이하). 이 필드를 읽지 않는 클라이언트는 그대로 동작한다.
- 도구 설명은 언제 쓰는지로 시작하고, 행동 지시·다른 도구 유도·입증하지 않은 효과는 쓰지 않는다.
- `harness_procedure`는 사용자의 질문을 받지 않는다. 검색하거나 답을 만들지 않고 절차만 돌려준다. 한 질문에 두 유형이 섞여 있으면 절차마다 한 번씩 받을 수 있다.

계약 사본: `contracts/harness-route.schema.json`, `contracts/harness-procedure.schema.json`, `contracts/harness-check.schema.json`.

**한계 (반드시 읽을 것)**

- MCP는 Host가 이 도구를 부르도록 강제할 수 없다. 자연어 요청에서 고를지는 Host와 description에 달려 있다.
- `harness_check`는 형식과 언어만 본다. F2·F3·F6 판정(사실 근거, 독립 검토, 게이트 통과 여부)은 제공하지 않는다. URL·SHA·테스트 결과의 진위도 확인하지 않는다.
- F4(목표 연속 실행)는 서버가 실행하지 않는다. `harness_procedure`는 절차 요약만 준다.
- `harness_route`는 공개 절차 11개에 연결된 것만 추천한다(`callable: true`, `next`는 `harness_procedure`). 연결 절차가 없는 스킬은 추천하지 않는다.
- 일상 절차 5개만 키워드의 띄어쓰기 차이를 허용한다("뭐가나아", "팩트 체크"). 기존 6개는 글자 그대로 비교한다.
- 매칭은 단순 키워드·의도 일치다. 의미 이해나 순위 학습은 없다.
- 베타 모드(`OH_MY_AI_BETA_MODE`)에서는 허용 목록(`BETA_TOOL_NAMES`: 하네스 도구 3개)만 보인다. `knowledge_resolve`는 공개 베타에 넣지 않는다(RPL-357). `model_policy`와 `tech_hive_check_draft`는 목록에도 호출에도 나오지 않는다. 자연어 4문장 시험은 서버의 키워드 연결만 확인하며, Host가 실제로 고르는지는 증명하지 않는다.
- 배포 패키지에는 `skills/skill-index.json`, `capabilities/runtime-capabilities.json`, 새 계약 파일과 `scripts/f1-report-advisory.mjs`를 넣었다. 실제 배포는 하지 않았다 (NOT_RUN).

## 도구: tech_hive_check_draft (Tech Hive 게시 전 검사)

로컬에서 CLI나 훅을 실행할 수 없는 클라이언트(예: ChatGPT Web)가 원본 보존 검사를 쓰도록 만든 읽기 전용 도구다.
Claude Code·Codex는 로컬 CLI·훅을 그대로 쓰고, 이 도구는 로컬 실행이 불가한 클라이언트용이다.

- 입력: `draft`(초안, 비어 있지 않은 문자열), `original`(승인 원본, 선택). 알 수 없는 필드는 입력 오류다.
- 출력: `verdict`(PASS 또는 BLOCK)과 누락·형식 변경·렌더링 미확인 목록. 판정 로직은 CLI와 같은 함수다.
- 본문 전송 예외 (Owner 승인, RPL-292): 이 도구만 초안과 원본 본문을 서버로 보낸다. 서버는 본문을 저장하지 않고 로그에도 남기지 않으며, 판정만 돌려준다. 누락 항목의 `detail`에는 원본 문장의 짧은 인용이 들어갈 수 있다 (기존 검사 동작).
- 로컬 `model_policy`와 달리 본문이 네트워크를 거치므로, 이 서버를 루프백 밖에 노출하지 않는다.

## 도구: knowledge_resolve (읽기 전용, RPL-357 3단계)

docs 레포 4개(`config/knowledge-repos.json`, 입력으로 바꿀 수 없음)에서 주제에 맞는 현재 유효 문서를 고른다. 설계는 `docs/architecture/knowledge-mcp-tools.md` §5.1·§7·§9다.

- 판정: `scripts/lib/knowledge-core.mjs`의 `judgeSnapshot`을 그대로 쓴다. 파일 읽기만 GitHub 어댑터(`scripts/lib/knowledge-github.mjs`)가 맡는다. 판정 규칙은 CLI와 같고, 차이는 제외 방향으로만 난다(`.git/info/exclude` 미반영, 하위 `.gitignore` 시 레포 제외).
- 고정 SHA: 요청마다 각 레포의 기본 브랜치 헤드 커밋을 한 번 고정하고, 그 커밋의 트리·blob만 읽는다.
- 예산: 호출 한 번의 전체 시간 7초(4개 레포 합계), 요청 한 건 4초, GET 총합 200회를 넘지 않는다. 람다 제한시간은 10초다. 예산을 다 쓴 레포는 `timeout`으로 남는다.
- 캐시: (레포, 커밋 SHA, 토큰 범위)별로 트리·blob 내용을 메모리에 둔다(최대 8개, 8 MiB, LRU). 같은 커밋이면 두 번째 호출은 ref 조회 1회만 한다. 실패한 결과는 캐시하지 않는다.
- 입력: `topic`(선택), `repos`(허용 4개 중 부분집합), `types`(기본 `spec,adr,decision`), `include_draft`(기본 false), `include_partial`(기본 true). `offline` 입력은 없다. 알 수 없는 필드와 허용 밖 repo는 거부한다.
- 출력: `coverage[레포]` = `{state, reason, manifest_sha, verified}`, `results`, `excluded`, `warnings`, `truncated_results`, `counts`, `note`. 결과는 최대 50개씩이다(넘치면 `truncated_results`로 표시).
- 실패는 레포 단위로 닫힌다(fail-closed). 결과에서 빠지고 `coverage.reason`에 이유가 남는다.
  - `unreachable`: `github_unauthorized`(401), `github_forbidden`(403), `github_rate_limited`(429·403 한도), `github_not_found`(404), `github_unavailable`(5xx), `network_error`, `timeout`, `github_unexpected`, `repo_not_allowed`(허용 목록 밖, GitHub 호출 전 거부), `repo_not_public`(공개로 확인되지 않음 또는 확인 실패)
  - `structure_error`: `tree_truncated`, `gitignore_unsupported`, `nested_gitignore`, `too_large`, `internal_error`
  - `drift`, `manifest_missing`는 CLI와 같은 뜻이다.
- `.gitignore`: 루트 파일의 단순 패턴만 해석한다. 부정(`!`), `**`, `[]`, `?`, 백슬래시는 해석하지 못하므로 그 레포를 제외한다. 하위 디렉터리 `.gitignore`가 있어도 제외한다. `.git/info/exclude`는 API로 볼 수 없어 반영하지 않는다.
- 토큰: 환경변수 `OHMYAI_GITHUB_TOKEN`이 있으면 `Authorization: Bearer`로만 보낸다. 없으면 비인증(공개 레포 한도가 낮다). 토큰은 응답·오류·로그에 나오지 않는다.
- 공개 베타 설정(RPL-357):
  - `OHMYAI_KNOWLEDGE_PUBLIC_ALLOWLIST`: 쉼표로 구분한 `owner/repo` 목록. 기본은 빈 값이며 빈 값이면 모든 레포를 거부한다. 형식이 틀린 항목은 버린다.
  - `OH_MY_AI_BETA_MODE`: `1` 또는 `true`면 허용 목록 3개(`BETA_TOOL_NAMES`: `harness_route`, `harness_procedure`, `harness_check`)만 노출한다. `harness_check`는 요청마다 Worker를 실행한다(2초 제한, 동시 2개). 미설정·빈 값·`0`·`false`만 끈 상태이고, 그 밖의 값은 켠 것으로 본다(fail-closed).
  - `OHMYAI_KNOWLEDGE_TOOL` (RPL-357 노출 게이트): 값이 정확히 `on`일 때만 `knowledge_resolve`를 등록한다. 미설정·`ON`·`true`·`1`·공백 포함 값은 모두 미등록이다(fail-closed). 베타 모드가 켜지면 이 값과 무관하게 미등록이다. 내부 개발·검증 경로에서만 켠다. 공개 베타 배포에는 설정하지 않는다.
  - `OHMYAI_KNOWLEDGE_TARBALL` (RPL-294, 기본 꺼짐): 값이 정확히 `on`일 때만 첫 조회에서 파일별 요청 대신 커밋을 고정한 압축 묶음을 받는다(`codeload.github.com`, 토큰 보내지 않음). 파일마다 git blob SHA를 트리와 대조하고, 묶음을 쓸 수 없으면 파일별 읽기로 넘어간다. 판정과 응답은 같다. 되돌리기: 값을 지운다.
- 호출은 GET만 한다. 쓰기 경로(`knowledge_init`)는 구현하지 않았다.
- 한계: 이 도구는 Lambda에서 실행하지 않았다(람다 배포·함수 URL 확인은 NOT_RUN, 4단계). 4개 실제 레포 조회도 실행하지 않았다(테스트는 모두 가짜 fetch).

## 요청 앞단 검사 (시범, RPL-292)

검사 로직은 `src/request-guard.mjs`의 순수 함수다. 입력은 요청 메타데이터(host, origin, authorization, contentLength, sourceIp, path, method)이고, 출력은 통과 또는 `{status, code, message, headers}`다. Node 서버(`src/http.mjs`)와 이후 람다 어댑터가 같은 함수를 쓴다.

검사 순서 (계약 `remote-harness-model-policy-contract.md` §3.6):

1. Host: 루프백(`127.0.0.1`, `localhost`, `::1`)과 `allowedHosts`에 있는 호스트명만 허용한다. 소문자로 비교하고 포트는 무시한다. 밖이면 403.
2. Origin: `allowedOrigins`와 정확히 일치해야 한다. Origin이 없으면 통과한다.
3. 경로·메서드: `POST /mcp`만 받는다. 그 밖은 404 또는 405.
4. 크기: Content-Length가 256 KB를 넘으면 토큰 검사 전에 413. 스트리밍 256 KB 제한은 그대로 둔다.
5. 고정 토큰: `pilotToken`이 설정되어 있으면 `Authorization: Bearer <토큰>`을 확인한다. 두 값을 sha256으로 같은 길이로 만든 뒤 `crypto.timingSafeEqual`로 비교한다. 없거나 틀리거나 다른 스킴(Basic 등)이면 401, `WWW-Authenticate: Bearer realm="oh-my-ai"`, 본문은 고정 JSON-RPC 오류다. 이때 본문을 읽지 않고 로그도 남기지 않는다. 실패 횟수만 `httpServer.guardStats.authFailed`로 센다.
6. 요청 한도: 고정 토큰 모드에서는 고정 1분 창 메모리 카운터다. 서버 전체 30회, IP당 20회를 넘으면 429와 `Retry-After`(창이 끝날 때까지 남은 초)를 보낸다. IP는 `req.socket.remoteAddress`를 쓴다. `X-Forwarded-For`는 믿지 않는다. 창이 바뀌면 카운터와 IP 맵을 비운다. 한도는 인증 뒤에 세므로 토큰이 틀린 요청은 카운터를 건드리지 않는다.
7. 본문 파싱과 MCP 처리.

토큰 면제 경로 목록(`exemptTokenPaths`)은 기본값이 빈 목록이다. 5단계 PRM 경로가 생기면 여기에 넣는다. 지금은 없는 경로를 만들지 않는다.

옵션 (`createHttpServer`):

| 옵션 | 기본값 | 뜻 |
|---|---|---|
| `allowedHosts` | `[]` | 루프백 밖에 추가로 허용할 호스트명. 비-루프백이 있으면 `pilotToken`이 필수다 (없거나 빈 문자열이면 생성 시 던진다) |
| `pilotToken` | 없음 | 고정 토큰. 없으면 토큰 검사를 하지 않는다 (로컬 루프백 개발 호환) |
| `allowedOrigins` | `[]` | 허용할 Origin 문자열 |
| `exemptTokenPaths` | `[]` | 토큰 검사에서 뺄 경로 |
| `requestLimit` | `pilotToken`이 있으면 `{serverPerMinute: 30, ipPerMinute: 20}`, 없으면 끔 | `false`로 끌 수 있다. `now`(시계 주입, 테스트용)를 받을 수 있다 |

환경변수: CLI(`npm start`)는 `REMOTE_HARNESS_PILOT_TOKEN`에서 토큰을 읽는다. 값이 빈 문자열이면 시작하지 않는다. 토큰 값은 코드, 로그, 오류 문구, 문서에 쓰지 않는다. CLI는 `127.0.0.1`에만 연다.

## 실행

```bash
cd server
npm ci
npm start
```

시범 토큰을 켜려면 `REMOTE_HARNESS_PILOT_TOKEN`을 설정하고 시작한다. 토큰 없이 시작하면 기존 로컬 동작이다.

정책 파일은 서버 쪽 로컬 경로에서 읽는다. 기본 위치는 `${XDG_CONFIG_HOME}/oh-my-ai/model-policy.json`(없으면 `~/.config/oh-my-ai/model-policy.json`)이고, 실행 경로 해석 규칙을 그대로 따른다.

## 테스트

```bash
make test-remote-harness-server
```

`node --test server/test`와 경계 검사(`scripts/ci/check-server-boundary.mjs`, server/ 밖 코드가 server/를 import하면 실패)를 함께 돌린다.

## 연결 예시 (확인 전)

Claude Code:

```bash
claude mcp add --transport http model-policy http://127.0.0.1:8787/mcp
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.model_policy]
url = "http://127.0.0.1:8787/mcp"
```

위 두 예시는 문서 작성 시점의 설정 형태다. 실제 Claude Code·Codex에 붙여 `tools/list`·`tools/call`이 도는지는 아직 확인하지 않았다 (구현됨 ≠ 실제 연결 확인).

## 람다 연결부 (RPL-292 4단계 준비)

`src/lambda.mjs`는 같은 검사(`request-guard.mjs`)와 같은 MCP 서버(`app.mjs`)를 람다 함수 URL 이벤트에서 실행하는 연결부다. 바뀌는 것은 전송뿐이다 (Node `http` 대신 Web 표준 `WebStandardStreamableHTTPServerTransport`).

- handler: `src/lambda.mjs`의 `handler`. 모듈 로드 시 `process.env`로 한 번만 만든다. 테스트용으로 `createLambdaHandler(env, options)`를 export한다.
- 입력: 함수 URL 이벤트 (payload format 2.0). 출력: `{statusCode, headers, body}`.
- 환경변수:
  - `REMOTE_HARNESS_PILOT_TOKEN`: 고정 토큰
  - `REMOTE_HARNESS_ALLOWED_HOSTS`: 쉼표로 구분한 허용 호스트명 (함수 URL 호스트). 루프백만 있으면 거부한다.
  - `OPENAI_APPS_CHALLENGE` (선택, RPL-605): ChatGPT 공식 앱 제출 때 OpenAI 소유 확인 값. 값이 있으면 `GET /.well-known/openai-apps-challenge`가 `200`, `text/plain; charset=utf-8`, `Cache-Control: no-store`로 값을 그대로 돌려준다(줄바꿈 없음, `HEAD`는 본문 없이 같은 헤더, 그 밖의 메서드는 `405`). 이번에 새로 여는 경로는 이 하나다(기존 oauth-protected-resource 경로도 로그인 없이 응답한다). 값이 없거나 출력 가능한 ASCII 1~512자(공백·줄바꿈 없음)가 아니면 이 경로만 `404`이고 기동은 실패하지 않는다. 값은 로그·응답 오류 문구에 넣지 않는다. API Gateway 뒤에 둘 때는 이 경로 `GET`(과 `HEAD`)을 MCP 함수로 연결해야 한다.
  - API Gateway 라우트와 함수 호출 권한은 따로 필요하다. 라우트만 있고 호출 권한이 없으면 실패할 수 있다(NOT_RUN: 실제 배포에서 확인하지 않았다).
  - `lambda-pilot.sh`로 재배포하면 함수 환경변수 전체가 다시 쓰여 이 값이 지워진다. 재배포 뒤에 값을 다시 넣어야 한다.
- fail closed: 토큰이 없거나 빈 값이거나, 허용 호스트가 없거나 루프백뿐이거나, 항목이 잘못됐으면 모든 요청에 `500`과 고정 문구를 준다. 모듈 로드는 던지지 않는다. 람다가 init 실패를 요청마다 다시 시도하면 비용과 로그가 늘기 때문이다. 응답과 로그에 설정값은 없다.
- 요청 순서: 검사(Host·Origin·경로·메서드·Content-Length·토큰·한도) → 본문 디코딩 → 실제 바이트가 256 KB를 넘으면 413 → JSON 파싱 실패면 400 → MCP 처리. 검사에서 거부되면 본문을 읽지 않는다. OAuth 모드에서는 순서가 인증 → 크기 → JSON 해석 → 계정 한도다. 계정 한도는 JSON 파싱 뒤에 센다(묶음이면 메시지 수만큼).
- 한도는 인스턴스 메모리에만 있다. 인스턴스마다 따로 센다. 고정 토큰 모드는 전체 분당 30회와 IP별 분당 20회다. OAuth 모드에서는 인증된 계정별 분당 30회(IP가 아니라 검증된 계정으로 센다)와 인스턴스별 분당 120회다. OAuth 모드의 이 두 값은 Open Beta 시범값이다(Owner 승인 2026-12-28, harness-foundation-docs DEC-218). 인스턴스 메모리 근사이며 계정·서버 전체의 전역 한도를 보장하지 않는다. 계약 3.6절의 행을 따르며, 인스턴스가 여러 개면 합계가 더 커질 수 있고 공유 카운터는 아직 없다. 인스턴스 전체 상한은 계정 한도를 넘는 요청을 세지 않으므로 한 계정이 상한 카운터를 혼자 다 쓰지 못한다. 묶음 요청은 담긴 메시지 수만큼 센다.
- 로컬 검증: `cd server && npm test`. `test/lambda.test.mjs`는 이벤트 객체로 handler를 직접 부르고, 같은 요청을 로컬 HTTP 서버에 보낸 결과와 JSON-RPC `result`를 비교한다.

한계:
- 실제 함수 URL에서는 검증하지 않았다 (NOT_RUN). 배포는 Owner 승인 사항이다.
- zip 패키징 방법은 다음 단계다. 이 변경은 의존성과 빌드 스크립트를 추가하지 않는다.

## 도구: 문서 허브 6개 + 고치기·지우기 2개 (발효 전, 기본 꺼짐, RPL-633)

로그인해 연결한 사람이 자기 문서를 찾고(`document_hub_search`), 읽고(`document_hub_get`), 새로 저장한다(`document_hub_create`). 카테고리 목록과 생성, 사용량 도구가 더 있다. 고치기, 지우기, 옮기기, 이름 바꾸기는 없다. 고치기(`document_hub_update`)와 지우기(`document_hub_delete`)는 `OAUTH_DOCUMENT_SCOPES=crud`일 때만 목록에 보인다. 옮기기, 이름 바꾸기, 여러 건 처리, 강제 덮어쓰기는 없다. 입력과 출력은 [도구 계약](../contracts/document-hub-tools.schema.json)이 정한다.

- 켜는 조건: 로그인 방식(`OAUTH_MCP_AUTH`)이 켜져 있고 아래 두 값이 모두 맞을 때만 등록한다. 하나라도 틀리면 도구 목록과 안내문이 지금과 같다. 고정 토큰 방식과 로컬 서버에서는 켜지지 않는다.
  - `OHMYAI_DOCUMENT_HUB_TOOLS`: 정확히 `on`
  - `OHMYAI_DOCUMENT_HUB_FUNCTION`: 허브 함수 이름. ARN과 `이름:별칭`은 받지 않는다. 별칭은 코드에 `mcp`로 고정돼 있다.
- 베타 모드의 허용 목록(`BETA_TOOL_NAMES`)과 따로 정한다. 이 스위치를 켜면 베타 모드에서도 보인다.
- 배포: `lambda-pilot.sh`가 이 두 값과 `OAUTH_DOCUMENT_SCOPES`, `OAUTH_DOCUMENT_SCOPES_SINCE`를 받는다. 주지 않으면 함수에 있던 값을 유지한다. 빠지거나 틀린 값, 모르는 문서 허브 설정이 있으면 쓰기 전에 멈춘다. 자세한 것은 `deploy/README.md`에 있다.
- 필요한 AWS 권한(적용하지 않음): MCP 함수 역할에 `lambda:InvokeFunction`, 대상은 `arn:aws:lambda:<리전>:111122223333:function:<허브 함수>:mcp` 하나.
- 권한 단계(`OAUTH_DOCUMENT_SCOPES`): `on`은 `documents:read`·`documents:create`(도구 6개), `crud`는 여기에 `documents:update`·`documents:delete`를 더한다(도구 8개). 그 밖의 값은 꺼짐이다. 권한이 모자라면 `RECONNECT_REQUIRED`이고 허브를 부르지 않는다. 기존 도구에는 영향이 없다.
- `on`에서 `crud`로 바꿀 때 기준 시각(`OAUTH_DOCUMENT_SCOPES_SINCE`)은 그대로 둔다. 기존 동의에는 고치기·지우기 권한이 없으므로 이용자가 다시 동의해야 생긴다. `crud`에서 `on`으로 내리면 MCP 서버를 먼저 내린다.
- 고치기·지우기: `expected_version`(과 지우기의 `expected_title`)이 맞을 때만 바꾼다. 고치기는 `old_text`가 정확히 한 번 나올 때만 부분 수정하고, `content`(전체 교체)와 함께 쓰지 않는다. 응답을 잃으면 `RESULT_UNKNOWN`이며 같은 요청을 자동으로 다시 보내지 않고 문서를 다시 읽거나 찾아서 확인하라고 안내한다. 지우기는 되돌릴 수 없다.
- 실패: 자동으로 다시 보내지 않는다. 응답을 잃은 생성은 `RESULT_UNKNOWN`이며 같은 `request_id`로 다시 보내면 된다. 쓰기가 멈춰 있으면 생성은 `WRITES_PAUSED`(저장되지 않음)를 돌려주고, 조회 도구는 일시 오류로 거른다. 정상적인 중단은 장애 기록으로 남기지 않는다. 허브는 최대 5초, 함수의 남은 시간이 더 짧으면 1초를 남기고 그만 기다린다.
- 로그: 허브가 답을 주지 못했을 때(`document_hub_call_failed`)와 켜졌는데 도구를 준비하지 못했을 때(`document_hub_prepare_failed`)만 한 줄을 남긴다. 동작 이름, 고정 코드(`HUB_TIMEOUT`, `HUB_ACCESS_DENIED` 등), 걸린 시간뿐이다. 이용자 글, 계정, `request_id`, 요청과 응답은 남기지 않는다.

## 현재 한계

- 로그인이 없다. 고정 토큰(시범)과 Host 허용 목록으로만 막는다. 토큰은 5단계 로그인이 붙으면 폐기한다.
- 한도는 인스턴스마다 따로 센다. 여러 인스턴스 합계를 보장하지 않으며, 인스턴스 재기동 시 카운터는 0이 된다. 사용자별 한도는 OAuth 모드에서 인증된 계정별로 적용한다(RPL-667).
- 인증 실패 요청도 함수 호출이므로 예약 동시성 슬롯을 차지할 수 있다. 공격이 계속되면 Owner 요청이 throttle될 수 있다. 완화책은 조기 401이고, 계속되면 긴급 차단 절차(계약 §3.6)를 쓴다.
- 토큰이 틀린 요청은 한도 대상이 아니다. 따라서 공격 상한은 예약 동시성 × 10 RPS다.
- 서버가 가진 실행 환경 능력 표(`src/runtime-capabilities.mjs`)는 빈 표다. 그래서 `check`는 항상 `RUNTIME_UNSUPPORTED`로 거부된다 (계약 C-B1 미해결). `default`는 이 표를 보지 않으므로 영향이 없다.
- 응답 크기 64 KB 제한과 잘라내기(`truncated`)는 구현하지 않았다. 정책 검증 오류 목록이 아주 길면 응답이 커질 수 있다.
- 요청 본문이 256 KB를 넘으면 413을 보내고 응답 뒤 연결을 닫는다. 넘친 뒤의 본문은 더 읽지 않는다.
- 판정 라이브러리 정규식 O(n²)은 RPL-373에서 선형 스캐너로 근본 수정했다 (`scripts/lib/tech-hive-publish-check.mjs`). 닫는 태그·괄호가 없는 250KB 입력은 1초 안에 끝나며 회귀 테스트가 있다. Worker 시간 제한(기본 2초)은 이중 방어로 그대로 둔다.
- Tech Hive 검사 동시 실행 상한은 기본 2다 (`techHiveMaxConcurrent`). 넘치면 대기하지 않고 "검사 요청이 많아 잠시 후 다시 시도해 주세요."로 거부한다. 슬롯 계수기는 서버 인스턴스 하나가 공유한다. 이 상한은 Lambda 한 인스턴스 안의 상한이며, 여러 인스턴스 전체 상한은 아니다.
  - 주의: 시간 초과 때 슬롯은 Worker를 끊으라고 요청한 시점에 돌아온다. Worker 스레드가 완전히 멈추기까지는 잠깐 더 CPU를 쓸 수 있다.
- Worker 메모리 상한은 `maxOldGenerationSizeMb 64`, `maxYoungGenerationSizeMb 16`이다 (`techHiveResourceLimits`). 한도를 넘으면 Worker가 "검사 실행 실패"로 끝나고 서버는 계속 응답한다. 단, 이 한도가 실제로 메모리 초과를 일으키는지는 이 환경(Node 22.23.5)에서 재현하지 못해 검증하지 않았다. 정상 256KB 본문은 같은 한도에서 통과하는 것을 테스트로 확인했다.
- 선형 스캐너 전환 후에도 판정 결과는 원본 정규식과 같아야 한다. 무작위 입력 차분 검증으로 확인했고, 그 검증 도구는 레포에 넣지 않았다.
- AWS·DynamoDB·람다 배포는 없다 (3~4단계 범위).
