# 원격 하네스 로컬 클라이언트 연결 시험 (RPL-292)

이 문서는 Owner 컴퓨터에서 원격 하네스 MCP 서버(`model_policy`, `tech_hive_check_draft`)를 띄우고, 실제 Claude Code와 Codex에 붙여 도구 2개를 한 번씩 호출하는 절차다. 지금까지는 테스트 코드로만 확인했고 실제 클라이언트 연결은 한 번도 하지 않았다(NOT_RUN). 이 문서를 따라 한 번 실행하면 그 확인이 끝난다.

계약 근거: `docs/architecture/remote-harness-model-policy-contract.md` §8-2 "로컬 MCP 클라이언트에서 tools/list와 tools/call이 성공한다". 구현됨과 실제로 사용 가능함은 다르다. 이 문서의 기록표가 PASS여야 "실제로 사용 가능함"으로 보고한다.

표기 규칙
- "(확인됨)"은 이 저장소 코드·테스트나 이 환경의 CLI 도움말·실행으로 확인한 것이다. 근거를 함께 적는다.
- "(공식 문서로 확인 필요)"는 근거가 없는 항목이다. 확인된 사실로 쓰지 않는다.

---

## 1. 목적과 범위

확인하는 것
- 로컬 서버가 `127.0.0.1:8787`에서 뜨는지.
- curl로 initialize, tools/list, tools/call이 응답하는지.
- 토큰이 없거나 틀리면 401이 나는지.
- Claude Code와 Codex가 이 서버를 HTTP MCP 도구로 등록하고, 도구 2개를 호출해 값을 받는지.

확인하지 않는 것
- 람다(AWS) 배포와 함수 설정.
- 공개 주소(인터넷에서 접근하는 주소).
- 로그인(OAuth, PRM 메타데이터, 카카오 로그인).
- ChatGPT 연결.
- 개인 정책 파일의 판정이 맞는지 (정책 내용은 이 문서 범위 밖이다).

---

## 2. 준비

- Node 22 이상이 필요하다. 근거: `server/package.json`의 `engines.node >=22`. 이 검증 환경은 Node v22.23.5다.
- 저장소를 로컬에 clone한다. 예: `git clone <저장소 주소> <저장소 경로>` 후 `cd <저장소 경로>`.
- 서버 의존성을 설치한다.

  ```bash
  cd <저장소 경로>/server
  npm ci
  ```

- 테스트 토큰을 만든다. 셸 변수로만 둔다. 파일, 레포, 커밋, 문서에 값을 저장하지 않는다.

  ```bash
  export REMOTE_HARNESS_PILOT_TOKEN="$(openssl rand -hex 32)"
  ```

  - 명령 문자열에 토큰 값이 없으므로 셸 히스토리에 값이 남지 않는다.
  - 서버, curl, 클라이언트 등록을 모두 같은 셸 변수 값으로 해야 한다. 셸을 새로 열면 다시 `export`한다.
  - 토큰을 새로 만들면 Claude Code 등록을 다시 해야 한다 (5절 참고).

---

## 3. 서버 실행 2가지

실행 명령 근거: `server/package.json`의 `"start": "node src/http.mjs"`. 레포 `Makefile`에는 실행용 타깃이 없고, `test-remote-harness-server`는 테스트만 돌린다 (확인됨). 두 방식 중 하나만 켠다. 둘 다 포트 8787을 쓴다.

### 3-A. 토큰 없음 (로컬 기본)

```bash
unset REMOTE_HARNESS_PILOT_TOKEN
cd <저장소 경로>/server
npm start
```

기대 결과: 아래 한 줄이 stderr에 나온다 (확인됨: `server/src/http.mjs`의 `isMain` 블록).

```
model_policy MCP listening on http://127.0.0.1:8787/mcp
```

이 모드에서는 Authorization 헤더를 검사하지 않는다 (확인됨: `request-guard.mjs`, 토큰이 없으면 토큰 검사를 건너뜀).

### 3-B. 토큰 있음 (`REMOTE_HARNESS_PILOT_TOKEN`)

2절에서 `export`한 값이 있어야 한다.

```bash
cd <저장소 경로>/server
npm start
```

기대 결과: 3-A와 같은 한 줄. 토큰 값은 출력되지 않는다 (확인됨: `http.mjs` 주석, 토큰을 로그·오류 문구에 넣지 않음).

빈 문자열 토큰은 시작을 거부한다 (확인됨: `pilot-auth.test.mjs` (c)). 시작에 실패하면 `start failed: ...`가 stderr에 나온다.

포트 변경: `OH_MY_AI_MCP_PORT=<포트> npm start`. 이 경우 아래 모든 URL과 클라이언트 설정의 포트도 바꾼다. 호스트는 `127.0.0.1`로 고정이며 바꿀 수 없다 (확인됨).

---

## 4. curl로 먼저 확인

클라이언트를 붙이기 전에 서버가 계약대로 응답하는지 curl로 확인한다. 요청 형식은 `server/test/pilot-auth.test.mjs`와 `server/test/model-policy.test.mjs`의 요청 함수에서 가져왔다 (확인됨). 공통 헤더는 `Content-Type: application/json`과 `Accept: application/json, text/event-stream`이다.

이 문서의 curl 블록은 토큰 있음(3-B) 기준이다. 토큰 없음(3-A)이면 `Authorization` 줄만 뺀다.

### 4-1. 토큰 없이 호출하면 401 (토큰 있음 모드)

```bash
curl -i -X POST http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"runbook-check","version":"0"}}}'
```

기대 결과 (확인됨: `pilot-auth.test.mjs` (a), `request-guard.mjs`)
- 상태 코드 `401`.
- 헤더 `WWW-Authenticate: Bearer realm="oh-my-ai"`.
- 본문 `{"jsonrpc":"2.0","error":{"code":-32001,"message":"인증이 필요합니다."},"id":null}`.

틀린 토큰도 같은 401이다 (확인됨: `pilot-auth.test.mjs` (a)).

### 4-2. initialize (토큰 있음)

```bash
curl -i -X POST http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"runbook-check","version":"0"}}}'
```

기대 결과 (확인됨: `model-policy.test.mjs` (a))
- 상태 코드 `200`.
- 본문 `result.serverInfo.name`이 `dev-ai`, `result.serverInfo.title`이 `Dev AI`.
- 본문 `result.capabilities.tools`가 있다.
- `Mcp-Session-Id` 헤더가 없다 (stateless 서버).

토큰 없음 모드에서는 Authorization 없이 같은 요청을 보내면 같은 200이 나온다.

### 4-3. tools/list

```bash
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

기대 결과 (확인됨: `server/src/app.mjs`의 `buildTools`, `model-policy.test.mjs` (a))
- 상태 코드 `200`.
- `result.tools`에 이름이 `model_policy`와 `tech_hive_check_draft` 두 개다.
- 두 도구 모두 `annotations.readOnlyHint`가 `true`다.

### 4-4. tools/call: model_policy

```bash
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"model_policy","arguments":{"operation":"default","role":"review","runtime":"codex","risk":"high"}}}'
```

정책 파일 위치 (확인됨: `scripts/lib/model-policy.mjs`의 `resolveDefaultLocation`). 서버 쪽 로컬 경로이며 클라이언트가 경로를 넘길 수 없다.
- `XDG_CONFIG_HOME`이 절대 경로이면 `$XDG_CONFIG_HOME/oh-my-ai/model-policy.json`.
- 그 밖이면 `~/.config/oh-my-ai/model-policy.json`.

기대 결과
- 정책 파일이 없을 때 (확인됨: 이 환경에서 실측): 오류가 아니다. `result.isError`가 없고, `result.structuredContent.decision`이 `{"status":"DENY","code":"POLICY_MISSING", ...}`이고, `source`가 `"server"`다.
- 정책 파일이 있고 승인·활성 상태이며 `codex` 규칙이 있을 때 (확인됨: 이 환경에서 `model-policy.test.mjs` 상단의 고정 시험 정책을 임시 경로에 두고 실측, 12절 참고): `decision.status`가 `SELECTED`, `decision.code`가 `DEFAULT_SELECTED`, `selection`이 값을 가진다. 실제 모델명은 개인 정책 파일에 따라 다르다.

판정 값이 DENY여도 연결 확인은 성공이다. 연결 성공 기준은 "오류 없이 응답이 왔다"이고, 판정 값은 따로 적는다.

### 4-5. tools/call: tech_hive_check_draft

```bash
curl -s -X POST http://127.0.0.1:8787/mcp \
  -H "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"tech_hive_check_draft","arguments":{"draft":"# 결론\n\n연결 시험용 문장입니다."}}}'
```

주의: 이 도구만 초안 본문을 서버로 보낸다 (확인됨: `README.md`, Owner 승인 예외). 실제 Tech Hive 게시글을 넣지 말고, 위처럼 시험용 문장만 넣는다.

기대 결과 (확인됨: 이 환경에서 실측)
- `result.structuredContent.verdict`가 `"BLOCK"`이다. 원본(`original`)을 주지 않았으므로 기본 기준만 검사하고, 원문 근거와 구조 자료가 없어 BLOCK이 나온다.
- `result.structuredContent.compared_against_original`이 `false`다.
- `result.content[0].text`에 한 줄 요약이 있다.

PASS 판정 값을 보려면 `original`에 같은 문장을 넣고 `draft`와 같게 보낸다. 이 경우의 PASS 여부는 이 문서에서 확인하지 않았다 (NOT_RUN).

---

## 5. Claude Code 연결

근거
- 명령 형식: 이 환경의 `claude mcp add --help` 출력 (Claude Code 2.1.337, 확인됨). `--transport http`, `--header`(`-H`) 옵션이 있고, 도움말 예시는 `claude mcp add --transport http <이름> <URL> --header "Authorization: Bearer ..."` 형태다.
- 레포 근거: `server/README.md`의 `claude mcp add --transport http model-policy http://127.0.0.1:8787/mcp` (헤더 없는 형태, 문서 작성 시점의 예시이며 실제 연결은 확인하지 않았다고 README에 적혀 있다). README 예시의 이름은 `model-policy`이지만, 이 문서는 Codex와 같은 `model_policy`로 통일한다. 등록·확인·제거 명령 모두 같은 이름을 써야 한다.

### 5-1. 등록

토큰 있음 모드:

```bash
claude mcp add --transport http model_policy http://127.0.0.1:8787/mcp --header "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN"
```

토큰 없음 모드: `--header ...` 부분을 빼고 등록한다.

- 기본 범위는 `local`이다 (확인됨: `--help`의 `-s, --scope`).
- 헤더 값은 셸이 등록 시점에 펼친다. 등록 뒤 설정에는 토큰 값이 그대로 들어간다고 보고 취급한다. 저장 위치, 마스킹 여부는 (공식 문서로 확인 필요).
- `--header`는 여러 값을 받는 옵션이다. 도움말 예시처럼 URL 뒤에 둔다 (확인됨: `--help` 예시 형식).

### 5-2. 연결 확인

- 터미널: `claude mcp list`에 `model_policy`가 나오고 연결 상태가 표시된다 (확인됨: `claude mcp --help`의 `list` 명령). 상태 표시 문구의 의미는 (공식 문서로 확인 필요).
- 등록 내용 확인: `claude mcp get model_policy` (확인됨: `claude mcp --help`의 `get` 명령).
- Claude Code 세션 안: `/mcp` 명령으로 목록을 본다 (근거 없음, 공식 문서로 확인 필요).

### 5-3. 도구 2개 호출

Claude Code 세션에 다음 프롬프트를 붙여 넣는다.

```
model_policy 도구를 operation=default, role=review, runtime=codex, risk=high 인자로 한 번 호출해. 응답의 decision.status, decision.code 값을 요약하지 말고 그대로 적어.
그다음 tech_hive_check_draft 도구를 draft="# 결론\n\n연결 시험용 문장입니다." 인자로 한 번 호출해. 응답의 verdict 값을 그대로 적어.
```

기대 결과
- model_policy: 정책 파일이 없으면 `DENY` / `POLICY_MISSING`. 정책이 있으면 `SELECTED` / `DEFAULT_SELECTED`. 4-4의 curl 결과와 같아야 한다.
- tech_hive_check_draft: `BLOCK`. 4-5의 curl 결과와 같아야 한다.
- 도구 호출 기록이 화면에 어떻게 표시되는지는 (공식 문서로 확인 필요).

---

## 6. Codex 연결

근거
- 레포 문서: `docs/architecture/remote-harness-server.md` §4 표에 "Codex는 `url`, `bearer_token_env_var`, `http_headers`를 지원한다"고 적혀 있고, 출처는 `developers.openai.com/codex/mcp.md`다. 원문은 이 환경에서 열어 확인하지 않았다.
- 명령 형식: 이 환경의 `codex mcp add --help` 출력 (codex-cli 0.174.0, 확인됨). `--url`, `--bearer-token-env-var`를 받는다. `list`, `get`, `remove` 하위 명령도 있다.
- 레포 예시: `server/README.md`의 `[mcp_servers.model_policy]` / `url = ...` (Bearer 설정은 없다).

### 6-1. 등록

토큰 있음 모드 (토큰은 환경변수에서만 읽는다):

```bash
codex mcp add model_policy --url http://127.0.0.1:8787/mcp --bearer-token-env-var REMOTE_HARNESS_PILOT_TOKEN
```

토큰 없음 모드: `--bearer-token-env-var ...` 부분을 빼고 등록한다.

등록 후 `~/.codex/config.toml`에 생기는 설정의 모양 (키 이름은 CLI 옵션과 레포 문서 근거, 파일의 정확한 형식은 (공식 문서로 확인 필요)):

```toml
[mcp_servers.model_policy]
url = "http://127.0.0.1:8787/mcp"
bearer_token_env_var = "REMOTE_HARNESS_PILOT_TOKEN"
```

- 설정 파일에는 환경변수 이름만 남고 토큰 값은 남지 않는다고 `--help`의 설명("environment variable to read for a bearer token")으로 추정한다. 실제 저장 내용은 등록 뒤 설정 파일을 직접 열어 확인한다 (공식 문서로 확인 필요).
- 따라서 Codex는 `REMOTE_HARNESS_PILOT_TOKEN`이 설정된 셸에서 실행해야 한다.

### 6-2. 연결 확인

```bash
codex mcp list
codex mcp get model_policy
```

확인됨: `codex mcp --help`의 `list`, `get` 하위 명령. 출력 문구의 의미는 (공식 문서로 확인 필요).

Codex TUI 안에서 `/mcp`로 목록을 보는 방법은 (공식 문서로 확인 필요).

### 6-3. 도구 2개 호출

5-3과 같은 프롬프트를 Codex 세션에 준다. 기대 결과도 5-3과 같다 (`DENY`/`POLICY_MISSING` 또는 `SELECTED`/`DEFAULT_SELECTED`, `BLOCK`).

---

## 7. 기록표

실행자가 채운다. 결과는 `PASS`, `FAIL`, `NOT_RUN` 중 하나다. 실행하지 않았으면 `NOT_RUN`과 이유를 적는다. 오류 원문은 그대로 적되, 토큰 값은 지우고 `<TOKEN>`으로 바꾼다.

환경

| 항목 | 값 |
|---|---|
| 날짜 | |
| OS | |
| Node 버전 (`node -v`) | |
| Claude Code 버전 (`claude --version`) | |
| Codex 버전 (`codex --version`) | |

항목별 결과

| 항목 | 결과 (PASS/FAIL/NOT_RUN) | 메모 (오류 원문, 토큰 제거) |
|---|---|---|
| 3-A 서버 시작 (토큰 없음) | | |
| 3-B 서버 시작 (토큰 있음) | | |
| 4-1 토큰 없이 401 | | |
| 4-2 initialize 200 | | |
| 4-3 tools/list 도구 2개 | | |
| 4-4 tools/call model_policy | | 판정 값 (DENY/POLICY_MISSING 또는 SELECTED): |
| 4-5 tools/call tech_hive_check_draft | | verdict 값: |
| 5-1 Claude Code 등록 | | |
| 5-2 Claude Code 연결 확인 | | |
| 5-3 Claude Code model_policy 호출 | | 판정 값: |
| 5-3 Claude Code tech_hive_check_draft 호출 | | verdict 값: |
| 6-1 Codex 등록 | | |
| 6-2 Codex 연결 확인 | | |
| 6-3 Codex model_policy 호출 | | 판정 값: |
| 6-3 Codex tech_hive_check_draft 호출 | | verdict 값: |

---

## 8. 문제 해결

401 (헤더가 없거나 틀림)
- 4-2 curl이 같은 토큰으로 200이 나오는지 먼저 본다. curl도 401이면 셸 변수 값이 서버 시작 때 값과 다르다. 서버를 같은 값으로 다시 시작한다.
- Claude Code: 등록할 때 넣은 헤더 값이 기준이다. 토큰을 바꿨으면 `claude mcp remove model_policy` 후 다시 등록한다.
- Codex: `codex`를 띄운 셸에 `REMOTE_HARNESS_PILOT_TOKEN`이 있는지 본다.

403 (Host 또는 Origin)
- Host가 허용 목록에 없다는 뜻이다. URL의 호스트를 `127.0.0.1` 또는 `localhost`로 쓴다 (확인됨: 이 환경에서 `Host: evil.example`은 403, `localhost`는 200).
- Origin 헤더가 붙은 요청은 허용 목록이 비어 있으므로 403이다 (확인됨: `model-policy.test.mjs`의 Origin 테스트). 클라이언트가 Origin을 보내는지는 (공식 문서로 확인 필요). 이 경우 서버 설정 변경이 필요하며 이 문서의 범위 밖이다.

연결 거부 (서버가 안 뜨거나 포트가 다름)
- 서버 터미널에 `model_policy MCP listening ...` 줄이 있는지 확인한다.
- 포트 충돌이면 시작 오류가 `start failed: EADDRINUSE`처럼 나온다 (확인됨: `http.mjs`가 `error.code`를 출력). 다른 프로세스를 끄거나 `OH_MY_AI_MCP_PORT`를 바꾸고 URL을 같이 바꾼다.
- 서버가 살아 있는지 보는 방법: `curl -i http://127.0.0.1:8787/mcp`가 `405`이면 서버는 떠 있다 (확인됨: GET은 405).

429 (요청 한도)
- 토큰이 맞는 요청만 센다. 같은 IP가 1분에 20회를 넘거나, 서버 전체가 1분에 30회를 넘으면 429와 `Retry-After`가 온다 (확인됨: `request-guard.mjs`, 고정 1분 창, 인스턴스 메모리).
- `Retry-After` 초만큼 기다린 뒤 다시 한다. 서버를 재시작하면 카운터가 0이 된다.

도구가 목록에 안 보임
- 먼저 4-3 curl로 서버가 두 도구를 주는지 본다. 서버가 두 개를 주는데 클라이언트에 없으면 클라이언트 쪽 문제다.
- 등록 값을 `claude mcp list`, `codex mcp get model_policy`로 확인한다 (URL, 헤더·환경변수 이름이 맞는지).
- 클라이언트를 재시작하거나 다시 연결한다. 목록 캐시 여부는 (공식 문서로 확인 필요).

정책 DENY (POLICY_MISSING 등)
- 연결 문제가 아니다. 판정 값이다. 정책 파일 경로(4-4 설명)를 확인한다. 정책 파일이 없으면 이 응답이 정상이다.

---

## 9. 정리

1. 서버 종료: 서버를 띄운 터미널에서 Ctrl+C.
2. Claude Code 설정 제거: `claude mcp remove model_policy`.
3. Claude Code 제거 확인: `claude mcp list`와 `claude mcp get model_policy`에 `model_policy`가 나오지 않아야 한다. 아직 나오면 제거가 실패한 것이므로 토큰을 폐기하지 않고 제거를 다시 한다.
4. Codex 설정 제거: `codex mcp remove model_policy`.
5. Codex 제거 확인: `codex mcp list`와 `codex mcp get model_policy`에 `model_policy`가 나오지 않아야 한다. 그리고 `~/.codex/config.toml`에 `[mcp_servers.model_policy]` 블록이 남지 않았는지 직접 본다.
6. 토큰 폐기: 2~5단계의 확인이 모두 끝난 뒤에만 토큰을 폐기된 것으로 본다. `unset REMOTE_HARNESS_PILOT_TOKEN`으로 셸 변수를 지우고, 이 토큰은 다시 쓰지 않는다. Claude Code는 `--header`로 넣은 값이 설정 파일에 평문으로 남을 수 있으므로(5-1 참고), 제거 확인 전에는 폐기로 보지 않는다.
7. 임시 정책 파일을 만들어 시험했다면 그 파일을 삭제한다.

---

## 10. 이 문서가 확인하지 않은 것

- 람다, 공개 주소, 로그인, ChatGPT 절차.
- 클라이언트 화면의 표시 문구와 `/mcp` 명령 동작 (공식 문서로 확인 필요).
- Claude Code 헤더 값 저장 위치와 마스킹 (공식 문서로 확인 필요).
- Codex `config.toml`의 정확한 형식과 환경변수 로딩 시점 (공식 문서로 확인 필요).
- 클라이언트가 Origin, MCP-Protocol-Version 헤더를 보내는지 (서버는 두 헤더 없이도 curl에서 정상 응답함을 확인했다).

## 11. 공식 문서로 확인 필요 목록

- Claude Code의 `/mcp` 세션 명령과 목록 표시 형식.
- `claude mcp list` 출력의 연결 상태 문구.
- Claude Code의 `--header` 값 저장 위치와 마스킹 여부.
- Claude Code 도구 호출 기록의 표시 방식.
- Codex `config.toml`의 `[mcp_servers.<이름>]` 정확한 형식과 `bearer_token_env_var` 동작 세부.
- Codex TUI의 `/mcp` 명령.
- 두 클라이언트의 도구 목록 캐시 여부.
- 두 클라이언트의 Origin 헤더 전송 여부.

## 12. 이 환경의 서버 측 실측 (참고)

이 문서 작성 환경에서 서버 측만 실행했다 (Node v22.23.5, 루프백 127.0.0.1:8787, 토큰은 셸 변수로만 만들었고 값은 출력하지 않았다). 클라이언트 연결은 실행하지 않았다 (NOT_RUN). 아래 값은 실행자가 같은 절차를 반복할 때 비교용이다. 단 `serverInfo.name`은 실측 뒤 `dev-ai`로 바뀌었으므로(RPL-527) 4-2절의 기대 결과와 비교한다.

토큰 있음 모드 (4절 curl 그대로 실행)

| 확인 | 실측 결과 |
|---|---|
| 4-1 토큰 없이 initialize | 401, `WWW-Authenticate: Bearer realm="oh-my-ai"`, 본문 `error.code` -32001 |
| 4-1b 틀린 토큰 | 401 |
| 4-2 맞는 토큰 initialize | 200, `serverInfo.name` = `oh-my-ai-remote-harness`, `Mcp-Session-Id` 없음 |
| 4-3 tools/list | 도구 2개: `model_policy`, `tech_hive_check_draft` (둘 다 `readOnlyHint` true) |
| 4-4 model_policy, 정책 파일 없음 | 오류 아님, `DENY` / `POLICY_MISSING` |
| 4-4 model_policy, 시험 정책 파일 있음 (임시 경로, 저장소 밖) | `SELECTED` / `DEFAULT_SELECTED`, `policy_version` = `FIXTURE-1`, selection `example-large` / high / standard |
| 4-5 tech_hive_check_draft (원본 없음) | `verdict` `BLOCK`, `compared_against_original` false |
| 4-x model_policy 허용 밖 값(`risk: extreme`) | `isError` true, "input.risk: enum" |
| 서버 로그에 토큰 값 | 0회 |
| 서버 종료 후 접속 | 연결 실패 |

토큰 없음 모드 (3-A, Authorization 없이)

| 확인 | 실측 결과 |
|---|---|
| initialize | 200 |
| model_policy (정책 파일 없음) | `DENY` / `POLICY_MISSING`, 오류 아님 |
| Host `evil.example` | 403 |
| GET /mcp | 405 |
| Host `localhost` | 200 |

주의: 시험 정책 파일은 임시 경로에만 두었고 저장소와 홈 디렉터리에 두지 않았다. 시험 정책으로 다시 돌린 실행에서는 4-4(판정 값)와 4-5를 출력으로 확인했다. 4-1~4-3은 그 실행에서도 같은 서버를 대상으로 했지만 출력 필터로 줄였으므로, 위 표의 값은 정책 없음 실행의 전체 출력을 근거로 한다.

## 부록: 람다 파일럿 배포 (별도 문서)

함수 URL로 올리는 배포 명령과 긴급 정지 절차는 `server/deploy/README.md`(배포·긴급 정지 절차)를 따르고, 배포 후 연결 절차는 이 문서 13절을 따른다. 이 문서의 로컬 시험과 별개이며, 배포는 Owner 승인 사항이라 아직 실행하지 않았다 (NOT_RUN).

## 13. 배포 후 (AWS Lambda Function URL, 시범)

이 절은 `server/deploy/lambda-pilot.sh deploy`로 시범 서버를 올린 뒤의 연결 절차다. 배포 명령과 긴급 정지 절차는 `server/deploy/README.md`에 있다.
상태: 이 절의 명령은 아직 실제 계정에서 실행하지 않았다 (NOT_RUN). 실행 결과는 Main 검수 뒤에 기록한다.

### 13-1. 주소를 Function URL로 바꾼다

- 로컬 주소 `http://127.0.0.1:8787/mcp` 대신 배포 결과의 Function URL을 쓴다. 형식은 `https://<호스트>/mcp`다.
- 호스트는 AWS가 정한다. 주소를 문서나 저장소에 적지 않는다.
- 이 URL은 공개 주소다. 토큰 없이는 401이다(13-3).

### 13-2. 토큰 파일을 만든다

```bash
server/deploy/lambda-pilot.sh fetch-token --account <계정 ID> --region ap-northeast-2
```

- `~/.config/remote-harness/pilot-token`에 권한 600으로 저장된다. stdout에는 아무것도 나오지 않는다.
- 셸 변수로 옮기지 않아도 된다. 아래처럼 파일 내용을 바로 헤더에 넣는다.

### 13-3. 토큰 없이 호출하면 401인지 확인한다

```bash
curl -i -X POST "https://<호스트>/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

- 기대 결과: 상태 코드 `401`, `WWW-Authenticate: Bearer realm="oh-my-ai"`, 본문 오류 코드 -32001.
- 403이 나오면 서버 코드가 아니라 AWS가 막은 것이다. 공개 호출 권한이 부족할 수 있다 (`server/deploy/README.md`의 UNKNOWN 항목). 이 경우 Main에 보고하고 진행하지 않는다.
- 500이 나오면 허용 호스트가 비어 있거나 설정이 잘못된 것이다. `status`로 확인한다.

### 13-4. 토큰을 넣고 도구 목록을 본다

```bash
curl -i -X POST "https://<호스트>/mcp" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H "Authorization: Bearer $(cat ~/.config/remote-harness/pilot-token)" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
```

- 기대 결과: 상태 코드 `200`, 도구 2개(`model_policy`, `tech_hive_check_draft`).
- 응답 헤더와 본문을 기록할 때 `Authorization` 줄은 가리고 적는다.
- 로컬 클라이언트 등록(5절, 6절)은 주소만 바꿔 같은 절차로 한다. 등록에 쓰는 토큰은 값을 직접 넣지 않고 파일에서 읽는다.

### 13-5. 정리

- 시험이 끝나면 9절 정리를 먼저 하고, 그다음 `server/deploy/README.md`의 긴급 정지 절차(stop → delete-url → destroy)를 따른다.
- 정지 뒤에는 `status`로 동시 실행 0, URL 없음을 확인한다.
- 비용은 `status`의 Budgets 항목으로 확인한다. 알림은 실시간이 아니다.
