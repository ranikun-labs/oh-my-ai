# 원격 하네스 로컬 MCP 서버 (2단계 뼈대)

읽기 전용 도구 두 개를 MCP로 내보내는 로컬 서버다. `model_policy`는 기존 로컬 판정 함수(`scripts/lib/model-policy.mjs`)를, `tech_hive_check_draft`는 Tech Hive 게시 전 검사(`scripts/lib/tech-hive-publish-check.mjs`의 `checkPublishDraft`)를 그대로 호출하므로 같은 입력에 같은 답을 낸다.

- 전송: Streamable HTTP, `POST /mcp`, stateless, JSON 응답
- 주소: `127.0.0.1:8787` (`OH_MY_AI_MCP_PORT`로 포트만 바꿀 수 있다. 호스트는 고정)
- 계약: `docs/architecture/remote-harness-model-policy-contract.md` §5 (입출력 사본은 `contracts/model-policy.schema.json`, `contracts/tech-hive-check.schema.json`)

## 도구: tech_hive_check_draft (Tech Hive 게시 전 검사)

로컬에서 CLI나 훅을 실행할 수 없는 클라이언트(예: ChatGPT Web)가 원본 보존 검사를 쓰도록 만든 읽기 전용 도구다.
Claude Code·Codex는 로컬 CLI·훅을 그대로 쓰고, 이 도구는 로컬 실행이 불가한 클라이언트용이다.

- 입력: `draft`(초안, 비어 있지 않은 문자열), `original`(승인 원본, 선택). 알 수 없는 필드는 입력 오류다.
- 출력: `verdict`(PASS 또는 BLOCK)과 누락·형식 변경·렌더링 미확인 목록. 판정 로직은 CLI와 같은 함수다.
- 본문 전송 예외 (Owner 승인, RPL-292): 이 도구만 초안과 원본 본문을 서버로 보낸다. 서버는 본문을 저장하지 않고 로그에도 남기지 않으며, 판정만 돌려준다. 누락 항목의 `detail`에는 원본 문장의 짧은 인용이 들어갈 수 있다 (기존 검사 동작).
- 로컬 `model_policy`와 달리 본문이 네트워크를 거치므로, 이 서버를 루프백 밖에 노출하지 않는다.

## 실행

```bash
cd server
npm ci
npm start
```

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

## 현재 한계

- 로그인·토큰 검사가 없다. 로컬 루프백에서만 받는다 (Host 헤더가 루프백이 아니면 403).
- 서버가 가진 실행 환경 능력 표(`src/runtime-capabilities.mjs`)는 빈 표다. 그래서 `check`는 항상 `RUNTIME_UNSUPPORTED`로 거부된다 (계약 C-B1 미해결). `default`는 이 표를 보지 않으므로 영향이 없다.
- 응답 크기 64 KB 제한과 잘라내기(`truncated`)는 구현하지 않았다. 정책 검증 오류 목록이 아주 길면 응답이 커질 수 있다.
- 요청 본문이 256 KB를 넘으면 413을 보내고 응답 뒤 연결을 닫는다. 넘친 뒤의 본문은 더 읽지 않는다.
- 판정 라이브러리 정규식 O(n²) — 서버는 Worker 시간 제한(기본 2초)으로 차단한다. 근본 정규식 수정은 별도 후속 티켓이다 (`scripts/lib/tech-hive-publish-check.mjs`, 이 변경 범위 밖).
- Tech Hive 검사 동시 실행 상한은 기본 2다 (`techHiveMaxConcurrent`). 넘치면 대기하지 않고 "검사 요청이 많아 잠시 후 다시 시도해 주세요."로 거부한다. 슬롯 계수기는 서버 인스턴스 하나가 공유한다. 이 상한은 Lambda 한 인스턴스 안의 상한이며, 여러 인스턴스 전체 상한은 아니다.
  - 주의: 시간 초과 때 슬롯은 Worker를 끊으라고 요청한 시점에 돌아온다. Worker 스레드가 완전히 멈추기까지는 잠깐 더 CPU를 쓸 수 있다.
- Worker 메모리 상한은 `maxOldGenerationSizeMb 64`, `maxYoungGenerationSizeMb 16`이다 (`techHiveResourceLimits`). 한도를 넘으면 Worker가 "검사 실행 실패"로 끝나고 서버는 계속 응답한다. 단, 이 한도가 실제로 메모리 초과를 일으키는지는 이 환경(Node 22.23.5)에서 재현하지 못해 검증하지 않았다. 정상 256KB 본문은 같은 한도에서 통과하는 것을 테스트로 확인했다.
- CLI(`scripts/lib` 직접 호출)는 같은 정규식 영향이 남는다.
- AWS·DynamoDB·람다 배포는 없다 (3~4단계 범위).
