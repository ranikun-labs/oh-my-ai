# 원격 MCP 서버 클라이언트 제약 조사 (읽기 전용)

조사일: 2026-12-04. 방법: 공식 문서를 Bash curl로 내려받아 원문 확인. 레포 수정 없음.
표기: 확인됨 = 공식 원문 확인 / 추정 = 문서 근거로 한 추론 / UNKNOWN = 확인 못 함

## 1. Claude 커스텀 커넥터 (claude.ai / Desktop)

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| 전송 방식 | Streamable HTTP 권장, 레거시 HTTP+SSE 지원(폐지 예정) | "Use [Streamable HTTP]... Claude also supports the legacy HTTP+SSE transport, which is being deprecated" | https://claude.com/docs/connectors/building.md |
| SSE 선택 조건 | URL이 `/sse`로 끝나면 SSE | "A URL ending in `/sse` selects the older SSE transport." | https://claude.com/docs/connectors/custom/add-unlisted.md |
| 툴 호출 시간 제한 | 240초 (claude.ai·Desktop) | "Tool call timeout \| 240 seconds per tool call" | https://claude.com/docs/connectors/building.md |
| 툴 결과 크기 | 약 150,000자 (claude.ai·Desktop) | "Maximum tool result size \| ~150,000 characters" | https://claude.com/docs/connectors/building.md |
| 긴 작업 우회 | MCP tasks로 결과를 나중에 보고 | "If a tool starts a job that can outlast the timeout... see MCP tasks for server authors" | https://claude.com/docs/connectors/building.md |
| 동시 연결 수 | UNKNOWN (문서에 항목 없음) | - | - |
| 요청 단위 타임아웃 (커넥터 측 별도) | UNKNOWN (커넥터 문서에 없음. Claude Code 쪽 값은 아래 2번) | - | - |
| 파일 전송 제한 | 별도 페이지 링크만 있음, 미확인 | "follow the limits on file transfers" (files.md 미조회) | https://claude.com/docs/connectors/building.md |
| 커스텀 커넥터 등록 | Team/Enterprise는 Owner가 조직에 추가 | "an Owner adds the connector for the organization" | https://claude.com/docs/connectors/custom/add-unlisted.md |
| 방화벽 | 서버 앞 방화벽이면 Anthropic IP 대역 허용 필요 | "allow the outbound ranges on Anthropic's IP addresses page" | https://claude.com/docs/connectors/custom/add-unlisted.md |

## 2. Claude Code 원격 MCP (HTTP 서버)

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| 권장 전송 | HTTP (`streamable-http`는 `http`의 별칭) | "HTTP servers are the recommended option for connecting to remote MCP servers." | https://code.claude.com/docs/en/mcp.md |
| 시작(startup) 타임아웃 | 기본 30초 (`MCP_TIMEOUT`, ms) | "MCP_TIMEOUT \| ... (default: 30000, or 30 seconds)" | https://code.claude.com/docs/en/env-vars.md |
| 툴 실행 타임아웃 | 기본 약 28시간 (`MCP_TOOL_TIMEOUT`, 기본값 100000000 ms) | "(default: 100000000, about 28 hours)" | https://code.claude.com/docs/en/env-vars.md |
| 툴 호출별 서버 설정 | `.mcp.json`의 서버별 `timeout` (ms) | "a per-server `timeout` ... a hard wall-clock limit per tool call" | https://code.claude.com/docs/en/mcp.md |
| HTTP 요청별 타이머 | 기본 60초 (응답 첫 바이트까지) | "each request also times out after 60 seconds by default" | https://code.claude.com/docs/en/env-vars.md |
| 요청별 타이머 계산식 | max(60초, 서버 툴 타임아웃, MCP_TIMEOUT) | "the greatest of three values: 60 seconds, the tool timeout ..., and MCP_TIMEOUT" | https://code.claude.com/docs/en/mcp.md |
| 유휴(idle) 타임아웃 | HTTP 기본 5분 (진행 알림 없으면 중단) | "The idle window defaults to five minutes for HTTP, SSE, WebSocket..." | https://code.claude.com/docs/en/mcp.md |
| 연결 실패 재시도 | 최초 연결 실패 시 최대 3회 재시도 | "Claude Code retries up to three times." | https://code.claude.com/docs/en/mcp.md |
| 툴 결과 크기 | 기본 25,000 토큰 (`MAX_MCP_OUTPUT_TOKENS`) | "the default maximum is 25,000 tokens" | https://code.claude.com/docs/en/mcp.md |
| 텍스트 결과 파일 저장 임계 | 50,000자 초과 시 파일로 저장 | "once it's longer than 50,000 characters" | https://code.claude.com/docs/en/mcp.md |
| 서버가 툴별 상한 상향 | `_meta["anthropic/maxResultSizeChars"]`, 하드 상한 500,000자 | "up to a hard ceiling of 500,000 characters" | https://code.claude.com/docs/en/mcp.md |
| 장시간 호출 자동 백그라운드 | 2분 후 백그라운드 전환 | "default: 120000, or 2 minutes" | https://code.claude.com/docs/en/env-vars.md |
| 연결 수 제한 | UNKNOWN | - | - |

## 3. Codex (Streamable HTTP 지원, 타임아웃)

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| Streamable HTTP 지원 | 지원 (`url` 설정) | "Streamable HTTP servers: Servers that you access at an address." | https://developers.openai.com/codex/mcp.md |
| startup_timeout_sec 기본값 | 10초 | "`startup_timeout_sec` (optional): Timeout (seconds) for the server to start. Default: `10`." | https://developers.openai.com/codex/mcp.md |
| tool_timeout_sec 기본값 | 60초 | "`tool_timeout_sec` (optional): Timeout (seconds) for the server to run a tool. Default: `60`." | https://developers.openai.com/codex/mcp.md |
| 설정 레퍼런스 확인 | 두 키 모두 레퍼런스에도 동일 명시 | "Override the default 60s per-tool timeout" | https://developers.openai.com/codex/config-reference.md |
| 공유 대기 시간 | 옵션 MCP 서버 초기 툴 카탈로그 대기 1000ms (기본) | "Defaults to `1000`." | https://developers.openai.com/codex/config-reference.md |
| 응답 크기 제한 | UNKNOWN | - | - |

## 4. MCP TypeScript SDK (공식)

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| 세션 없는 서버 예제 | 있음: `simpleStatelessStreamableHttp.ts` | "Streamable HTTP server (stateless). No session tracking; good for simple API-style servers." | https://ts.sdk.modelcontextprotocol.io/ |
| JSON 응답 전용 예제 | 있음: `jsonResponseStreamableHttp.ts` | "JSON response mode (no SSE). Streamable HTTP with JSON responses only" | https://ts.sdk.modelcontextprotocol.io/ |
| `sessionIdGenerator: undefined` | UNKNOWN (README·랜딩에서 옵션명 미확인. 예제 파일 원문 미조회) | - | https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/main/README.md |
| `enableJsonResponse` | UNKNOWN (옵션명 미확인, 위 예제명으로만 간접 확인) | - | - |
| 서버리스/람다 예제 | 공식 README에 람다 예제 없음. Express·Hono·Node http 미들웨어 패키지 안내만 있음 | "Optional middleware packages for specific runtimes/frameworks (Express, Fastify, Hono, Node.js HTTP)" | https://raw.githubusercontent.com/modelcontextprotocol/typescript-sdk/main/README.md |
| docs/ 폴더 직접 조회 | 실패 (raw 404, GitHub API 접근 차단). 상세 문서는 ts.sdk 사이트에서 확인 필요 | - | - |

## 5. MCP 스펙 2025-11-25 transports

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| POST에 JSON 단일 응답 허용 | 허용. 클라이언트는 두 형태 모두 지원해야 함 | "the server MUST either return `Content-Type: text/event-stream` ... or `Content-Type: application/json`, to return one JSON object. The client MUST support both these cases." | https://modelcontextprotocol.io/specification/2025-11-25/basic/transports.md |
| 세션 ID | 선택 사항(MAY). 세션 없이 운영 가능 | "A server ... MAY assign a session ID at initialization time" | 같은 URL, Session Management 절 |
| 알림만 온 POST | 202 Accepted | "the server MUST return HTTP status code 202" | 같은 URL |
| GET SSE 스트림 | 서버가 지원 안 하면 405 응답 가능 | "or else return HTTP 405 Method Not Allowed" | 같은 URL |

## 6. AWS Lambda / API Gateway

| 항목 | 확인된 값 | 원문 인용 | 출처 |
| --- | --- | --- | --- |
| 함수 URL 응답 스트리밍 런타임 | Node.js 관리형 런타임 네이티브 지원. Python 등은 직접 미지원(Lambda Web Adapter 등 우회) | "Lambda supports response streaming on Node.js managed runtimes. For other languages, including Python, you can use a ... Lambda Web Adapter" | https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html |
| 스트리밍 응답 크기 | 최대 200 MB (일반 응답 6 MB 대비) | "response streaming functions can return payloads up to 200 MB, compared to the 6 MB maximum" | 같은 URL |
| 스트리밍 대역폭 | 처음 6 MB 무제한, 이후 대역폭 제한 | "the first 6 MB of your function's response payload has uncapped bandwidth" | 같은 URL |
| 함수 실행 타임아웃 | 범위 3–900초 (15분) | "30 seconds (range 3–900)" (행 라벨은 "Function timeout / Maximum execution duration per MicroVM") | https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html |
| API Gateway HTTP API 통합 타임아웃 | 30초 (고정 상한 표) | "Maximum integration timeout \| 30 seconds" | https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html |
| API Gateway HTTP API 페이로드 | 10 MB | "Payload size \| 10 MB" | 같은 URL |
| 함수 URL 자체 요청 타임아웃 | UNKNOWN (함수 URL 전용 페이지 미조회) | - | - |

## 7. MCP 공식 SDK 목록

출처: https://modelcontextprotocol.io/docs/sdk.md 

| SDK | 저장소 | 등급(Tier) |
| --- | --- | --- |
| TypeScript | modelcontextprotocol/typescript-sdk | Tier 1 |
| Python | modelcontextprotocol/python-sdk | Tier 1 |
| C# | modelcontextprotocol/csharp-sdk | Tier 1 |
| Go | modelcontextprotocol/go-sdk | Tier 1 |
| Rust | modelcontextprotocol/rust-sdk | Tier 1 |
| Ruby | modelcontextprotocol/ruby-sdk | Tier 1 |
| Java | modelcontextprotocol/java-sdk | Tier 2 |
| Swift | modelcontextprotocol/swift-sdk | Tier 3 |
| PHP | modelcontextprotocol/php-sdk | Tier 3 |
| Kotlin | modelcontextprotocol/kotlin-sdk | Tier 3 |

- 문서 원문: "Official SDKs ... SDKs are classified into tiers based on feature completeness, protocol support, and maintenance commitment."
- 주의: 문서는 목록 전체를 "official SDK"로 표기하고 등급만 나눈다. 원문에 "커뮤니티 SDK" 구분은 없음.
- 등급 정의 페이지(https://modelcontextprotocol.io/community/sdk-tiers.md)는 미조회.

## 실행 형태·언어 선택에 주는 함의 (사실 기반)

1. 툴 호출은 claude.ai 기준 240초, 결과는 약 150,000자 안쪽이어야 한다. 넘는 작업은 MCP tasks 방식이 필요하다.
2. 세션 없이 POST마다 JSON 한 개로 답하는 구성은 스펙상 허용된다(확인됨). 상태 없는 서버 구성이 가능하다(추정: 람다와 궁합은 좋다).
3. API Gateway HTTP API 경유 시 통합 타임아웃이 30초라, 240초 툴 호출을 그대로 받기 어렵다(확인됨). 함수 URL 직접 호출이거나 상시 컨테이너 쪽이 여유가 크다(추정: 함수 URL 타임아웃은 UNKNOWN).
4. 람다 응답 스트리밍 네이티브는 Node.js만이다. Python·Go로 간다면 스트리밍이 필요할 때 Web Adapter 같은 우회가 필요하다(확인됨). 스트리밍이 필요 없다면 언어 제약은 크지 않다(추정).
5. Codex 기본 툴 타임아웃은 60초, 시작은 10초다(확인됨). 콜드스타트 + 실행이 60초를 넘으면 Codex 쪽에서 실패할 수 있다(추정: 람다 콜드스타트 시간은 미측정). Claude Code 기본 HTTP 요청 타이머는 60초다(확인됨).

## UNKNOWN 목록

- 커넥터 동시 연결 수, 커넥터 요청 단위 타임아웃(커넥터 문서에 없음)
- 커넥터·Codex 툴 결과 크기 상한 (Codex 쪽은 문서에서 찾지 못함, 없다고 단정하지 않음)
- 커넥터 파일 전송 제한(files.md 미조회)
- TS SDK의 `sessionIdGenerator: undefined`, `enableJsonResponse` 옵션 정확한 이름과 동작 (docs 원문 미확인)
- TS SDK 람다·서버리스 공식 예제 유무 (repo docs/ 원문 접근 실패, ts.sdk 사이트의 server.md 404)
- Lambda 함수 URL 자체의 요청 타임아웃
- SDK 등급 정의 세부(sdk-tiers.md 미조회)
- 로컬 환경에서 실측한 콜드스타트·응답 시간 (측정 안 함)

## 시도 기록

- 공식 문서 10종 curl 조회 1회씩. 재시도 없음(404는 원문 경로 문제로 판단하여 UNKNOWN 처리).
- GitHub API(api.github.com) 조회는 세션 접근 제한으로 실패 (add_repo 필요). raw.githubusercontent 일부 경로 404.
- WebFetch 미사용.
