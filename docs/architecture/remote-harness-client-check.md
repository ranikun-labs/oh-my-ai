# 원격 하네스 클라이언트별 실제 호출 확인 절차 (RPL-292)

이 문서는 Owner가 직접 원격 하네스 시범 서버(AWS Lambda Function URL)에 클라이언트를 붙여, 도구를 실제로 1회씩 호출해 보는 수동 확인 절차서다. RPL-292 완료 조건 "ChatGPT(Web)·Claude에서 실제 호출 1회씩 성공(증거 보존)"을 닫기 위한 것이다. 지금까지는 서버 테스트만 있었고 실제 클라이언트에서 호출한 기록은 없다(NOT_RUN).

서버 조건
- HTTPS Function URL의 `/mcp` 경로 하나만 쓴다.
- Streamable HTTP, stateless, JSON 응답이다.
- 인증은 고정 Bearer 토큰 하나다(`Authorization: Bearer <token>`). OAuth는 없다.
- 도구: `model_policy`, `tech_hive_check_draft`, `knowledge_resolve` (근거: `server/src/app.mjs`, `server/src/tools/*.mjs`의 `TOOL_NAME`).

---

## 결론 (클라이언트별 현재 상태)

| 클라이언트 | 지금 가능? | 막힌 이유 | 근거 |
| --- | --- | --- | --- |
| Claude Code (CLI) | 가능 (Owner 실행 필요) | 막힌 이유 없음. 헤더 인증으로 HTTP MCP를 등록할 수 있다. | 공식 문서 https://code.claude.com/docs/en/mcp (2026-12-08 조사, 원문 재확인 필요) |
| Claude 웹·데스크톱 (claude.ai 커스텀 커넥터) | 가능 (Owner 실행 필요) | 막힌 이유 없음. 인증 방식 "API key"에 "Authorization: Bearer" 접두사를 고르면 된다. 연결은 Anthropic 클라우드에서 나가므로 443 포트만 쓴다. | 공식 문서 https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp (원문 재확인 필요) |
| Codex CLI | 조건부 (실측 필요) | 환경변수로 정적 Bearer를 넘기는 설정은 있다. 기본 인증 방식(oauth)과 정적 Bearer가 함께 어떻게 동작하는지는 확인되지 않았다. | 공식 문서 https://learn.chatgpt.com/docs/extend/mcp?surface=cli (원문 재확인 필요) |
| ChatGPT 웹 | 막힘 (BLOCKED) | 고정 Bearer 토큰을 받지 않는 것으로 보인다. 공식 문서는 OAuth 2.1, 인증 없음, mTLS만 언급하고 "ChatGPT cannot present custom API keys"라고 적는다. 커스텀 MCP 생성 플랜도 제한이 있다(Business, Enterprise/Edu 가능, Pro는 읽기 전용, Plus·Team은 확인 불가). | https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta , https://developers.openai.com/apps-sdk/build/auth (원문 재확인 필요) |

ChatGPT 웹의 해소 조건은 RPL-282(OAuth 로그인)다. "인증 없음"으로 서버를 여는 우회는 공개 URL이 무방비 상태가 되므로 쓰지 않는다.

---

## 0. 공통 준비 (Owner 로컬)

1. 람다 주소와 상태를 확인한다. 명령 안의 `<AWS 계정 ID>`는 Owner가 채운다. 계정 ID는 문서에 적지 않는다.

   ```bash
   server/deploy/lambda-pilot.sh status --account <AWS 계정 ID>
   ```

   - 출력의 `Function URL:` 줄에 주소가 나온다. 이 줄 전체는 외부에 공유하지 않는다.
   - `동시 실행 상한(reserved): 0`이면 정지 상태다. 호출이 거부된다. 확인 후 `resume`으로 해제한다.

2. 토큰을 로컬 파일로 받는다. stdout에는 아무것도 출력되지 않는다.

   ```bash
   server/deploy/lambda-pilot.sh fetch-token --account <AWS 계정 ID>
   ```

   기본 저장 위치는 `~/.config/remote-harness/pilot-token`이다.

3. 셸 변수로만 읽는다. 값을 화면에 출력하지 않는다.

   ```bash
   export REMOTE_HARNESS_PILOT_TOKEN="$(cat ~/.config/remote-harness/pilot-token)"
   export REMOTE_HARNESS_URL="https://<Function URL 호스트>/mcp"
   ```

4. 서버가 응답하는지 먼저 확인한다. 토큰 값은 출력하지 않는다. 기대 결과는 `200`이다. 토큰이 틀리면 `401`이다. `GET`은 `405`다.

   ```bash
   curl -sS -o /dev/null -w '%{http_code}\n' -X POST "$REMOTE_HARNESS_URL" \
     -H "Authorization: Bearer $REMOTE_HARNESS_PILOT_TOKEN" \
     -H 'Content-Type: application/json' \
     -H 'Accept: application/json, text/event-stream' \
     -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
   ```

   - 이 사전 점검은 이 문서 작성 시점에 실행하지 않았다(NOT_RUN). 첫 실행에서 결과를 기록한다.

---

## 1. Claude Code (CLI)

연결 단계
1. 토큰은 셸 변수로 둔다. 명령 문자열에는 `${...}` 형태로만 쓴다. 값이 파일에 평문으로 남지 않도록 하기 위해서다(확인 필요).
2. 기본 scope(local)로 등록한다.

   ```bash
   claude mcp add --transport http remote-harness "$REMOTE_HARNESS_URL" \
     --header 'Authorization: Bearer ${REMOTE_HARNESS_PILOT_TOKEN}'
   ```

   - 헤더의 `${VAR}` 확장은 지원된다. 단 `ANTHROPIC_*`, `AWS_BEARER_TOKEN_BEDROCK` 같은 자격증명 이름의 변수는 빈 값이 되므로 쓰지 않는다. 이 문서는 자체 이름 `REMOTE_HARNESS_PILOT_TOKEN`을 쓴다.
   - 헤더 인증이 거부되면 OAuth로 넘어가지 않고 실패한다. 실패하면 401로 보고 토큰을 확인한다.
3. 등록 후 설정 파일에 토큰 값이 평문으로 들어갔는지 확인한다. 값은 출력하지 않는다. `~/.claude.json`은 local 설정 파일로 가정하며, 실제 위치는 등록 후 확인한다.

   ```bash
   grep -q -F "$REMOTE_HARNESS_PILOT_TOKEN" ~/.claude.json && echo "평문 있음: 제거 필요" || echo "평문 없음"
   ```

   - "평문 있음"이면 등록을 지우고(`claude mcp remove remote-harness`) 다른 방법을 정한 뒤 보고한다.
   - project scope(`.mcp.json`)에는 토큰을 넣지 않는다.
4. Claude Code를 실행하고 `/mcp`로 연결 상태를 본다. `remote-harness`가 connected로 보이면 된다.

호출 확인 방법
- 대화창에 "model_policy 도구를 불러 줘"라고 요청한다.
- 필요하면 `tech_hive_check_draft`, `knowledge_resolve`도 같은 방식으로 1회 부른다. 이 문서의 필수 성공 조건은 `model_policy` 1회다.

성공 판정
- 도구 목록에 `model_policy`, `tech_hive_check_draft`, `knowledge_resolve`가 보인다.
- `model_policy` 호출 결과가 응답으로 돌아온다. 오류 응답(`isError`)이 아니어야 한다.

보존할 증거
- 실행 화면 스크린샷 1장. 도구 목록과 응답이 함께 보여야 한다.
- 날짜와 시각.
- 스크린샷에서 토큰, Function URL 호스트, 계정 ID를 가린다.

실패 시 확인할 것
- 401: 토큰 값이 맞는지, 셸 변수가 그 셸에 설정되어 있는지 확인한다. 등록 헤더를 다시 만든다.
- 연결 실패: 주소가 `https://<호스트>/mcp`로 끝나는지, `/mcp`가 빠지지 않았는지 확인한다.
- 응답 없음 또는 호출 거부: `status`로 동시 실행 상한이 0(정지)인지 본다. 0이면 `resume`을 실행한다.

---

## 2. Claude 웹·데스크톱 (claude.ai 커스텀 커넥터)

연결 단계
1. claude.ai에 Owner 계정으로 로그인한다.
2. Customize → Connectors → "+ Add" → "Add custom connector"를 연다.
3. 값을 넣는다.
   - URL: `https://<Function URL 호스트>/mcp` (`status` 출력에서 복사한다. 문서·스크린샷에 남기지 않는다.)
   - 인증 방식: "API key"
   - 헤더 형식: "Authorization: Bearer" 접두사를 고른다.
   - 키 값: `pilot-token` 파일의 내용. 화면에 붙여 넣기만 하고 어디에도 복사해 두지 않는다.
4. Team과 Enterprise 플랜은 Owner가 Organization settings에서 추가한다.
5. 수정하려면 삭제 후 다시 추가한다. 공식 문서 기준이다(원문 재확인 필요).

호출 확인 방법
- 새 대화를 열고 커넥터가 켜져 있는지 확인한다.
- "model_policy 도구를 불러 줘"라고 요청한다.

성공 판정
- 대화에서 도구 호출이 일어나고 결과가 응답에 나온다.

보존할 증거
- 도구 호출 화면 스크린샷 1장(토큰·URL 가림).
- 공유 대화 링크를 만들 수 있으면 그 링크(대화 내용에 토큰이 없어야 한다).
- 날짜와 시각.

실패 시 확인할 것
- 401: 키 값과 "Authorization: Bearer" 접두사 설정을 확인한다. 값을 바꾸면 커넥터를 삭제 후 다시 추가한다.
- 연결 실패: URL 끝의 `/mcp`, 443 포트(주소에 포트를 넣지 않음)를 확인한다.
- 응답 없음: `status`에서 동시 실행 상한이 0인지 확인한다. 0이면 `resume`을 실행한다.

---

## 3. Codex CLI

연결 단계
1. `~/.codex/config.toml`에 서버를 추가한다. 토큰 값은 넣지 않고 환경변수 이름만 쓴다.

   ```toml
   [mcp_servers.remote_harness]
   url = "https://<Function URL 호스트>/mcp"
   bearer_token_env_var = "REMOTE_HARNESS_PILOT_TOKEN"
   ```

2. Codex를 실행하기 전에 `REMOTE_HARNESS_PILOT_TOKEN`이 설정된 셸에서 실행한다.
3. 기본 인증 방식(oauth)과 정적 Bearer가 충돌하는지 확인되지 않았다. 확인 방법은 다음과 같다.
   - 연결이 되면 정적 Bearer로 동작한 것이다. 이 경우 `auth` 설정을 따로 바꾸지 않는다.
   - OAuth 로그인 창이 뜨거나 실패하면 이 항목을 "실측 필요, 실패"로 기록하고 보고한다. 임의로 `auth` 값을 바꾸지 않는다.

호출 확인 방법
- Codex에 "model_policy 도구를 불러 줘"라고 요청한다.
- Codex에서 MCP 서버 목록을 보는 명령으로 연결 상태를 확인한다(명령은 설치된 Codex 버전의 도움말로 확인한다).

성공 판정
- `remote_harness`가 연결되고 `model_policy` 호출 결과가 응답으로 돌아온다.

보존할 증거
- 실행 화면 로그 또는 스크린샷 1장(토큰·URL 가림).
- 날짜와 시각.
- `config.toml`의 `url` 값은 복사해서 저장소에 붙이지 않는다.

실패 시 확인할 것
- 401: 환경변수가 Codex 실행 셸에 있는지 확인한다.
- OAuth 관련 오류: 위 3번 항목을 따른다. 실측 결과를 그대로 기록한다.
- 연결 실패: `url`의 `/mcp` 경로와 호스트를 확인한다.

---

## 4. ChatGPT 웹 (BLOCKED)

현재 상태
- 고정 Bearer 토큰으로는 연결할 수 없는 것으로 보인다(공식 문서 기준, 원문 재확인 필요).
- 이 서버로는 호출 확인을 시도하지 않는다. 시도하면 실패만 남고 증거가 되지 않는다.

해소 조건
- RPL-282(OAuth 로그인)가 끝나야 한다.
- OAuth가 붙은 뒤 이 문서의 2번(커넥터 추가)과 같은 방식으로 다시 확인한다.

하지 않을 것
- "인증 없음"으로 서버를 여는 우회. 공개 URL이 무방비가 된다.
- 플랜을 바꿔 가며 다른 방식을 시도하는 일. 이 문서 범위 밖이다.

보존할 증거
- BLOCKED 판정의 근거 링크(하단 출처 목록)와 조사 날짜만 남긴다.

---

## 5. 공통 주의사항

- 토큰과 실제 Function URL을 문서, 스크린샷, 커밋, 이슈 댓글, 채팅에 남기지 않는다.
- `.mcp.json`(project scope)에 토큰을 직접 넣어 커밋하지 않는다.
- 토큰을 새로 만들면(`fetch-token` 재실행 등) 모든 클라이언트의 헤더를 다시 설정한다.
- 동시 실행 상한이 0이면 모든 호출이 거부된다. 호출 실패 원인으로 먼저 `status`를 확인한다.
- 증거는 실행한 날짜와 시각을 함께 남긴다. 날짜 없는 캡처는 증거로 보지 않는다.
- 서버 코드나 배포 스크립트를 이 확인 과정에서 고치지 않는다. 문제가 보이면 기록하고 보고한다.

---

## 6. 결과 기록 칸

| 클라이언트 | 날짜 | 결과 (PASS / FAIL / BLOCKED / NOT_RUN) | 증거 위치 (가린 파일 경로 또는 대화 링크) |
| --- | --- | --- | --- |
| Claude Code (CLI) |  |  |  |
| Claude 웹·데스크톱 |  |  |  |
| Codex CLI |  |  |  |
| ChatGPT 웹 | | BLOCKED (RPL-282 해소 전) | |

RPL-292 완료 조건은 Claude Code 또는 Claude 웹 중 하나와 ChatGPT 웹 1회 성공이다. ChatGPT 웹이 BLOCKED이면 완료 조건은 RPL-282 이후로 남는다.

---

## 7. 출처 (2026-12-08 조사, 원문 재확인 필요)

- Claude Code MCP: https://code.claude.com/docs/en/mcp
- claude.ai 커스텀 커넥터: https://support.claude.com/en/articles/11175166-getting-started-with-custom-connectors-using-remote-mcp
- Codex CLI MCP: https://learn.chatgpt.com/docs/extend/mcp?surface=cli
- ChatGPT 개발자 모드와 커넥터: https://help.openai.com/en/articles/12584461-developer-mode-apps-and-full-mcp-connectors-in-chatgpt-beta
- ChatGPT Apps 인증: https://developers.openai.com/apps-sdk/build/auth

저장소 근거
- 서버 엔드포인트와 인증: `server/src/request-guard.mjs` (Bearer 검사, 미인증 401, GET 405)
- 도구 이름: `server/src/app.mjs`, `server/src/tools/*.mjs`
- 정지·해제·토큰 저장: `server/deploy/lambda-pilot.sh` (`stop`, `resume`, `fetch-token`)
- 서버 측 로컬 연결 시험: `docs/architecture/remote-harness-local-client-test.md`

---

## 8. 미확인 항목 (NOT_RUN)

- 세 클라이언트의 실제 호출은 이 문서 작성 과정에서 실행하지 않았다(NOT_RUN). Owner가 위 절차대로 실행해 결과 칸을 채운다.
- 출처 URL의 원문은 이 문서 작성 시점에 대조하지 않았다. 조사 요약 기준이다.
- Codex의 OAuth와 정적 Bearer 상호작용은 실측 전까지 확인되지 않았다.
- 등록 후 Claude Code 설정 파일에 토큰이 평문으로 남는지는 실제 등록 후 확인한다.
