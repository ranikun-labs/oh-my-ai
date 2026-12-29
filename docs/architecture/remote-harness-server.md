# 원격 하네스 서버 (MCP) 아키텍처 조사와 초기 결정

- 상태: **Draft — 조사·방향 초안.** 구현 승인, 배포 승인, 레포 분리 승인이 아니다.
- 작성: 2026-12-04, Design Main 세션
- 갱신: 2026-12-04, 원격 하네스 설계 세션 — §10 서버 이전 후보 분류, §11 Identity 인가 서버 설계안 추가, §8·§9 갱신
- 갱신: 2026-12-29, Owner의 Local 우선 방향(RPL-277)에 맞춰 §1 목표, §2 역할 분리, §3, §7, §9 8단계 문구를 고쳤다. 구현 승인이 아니다. §3.2 공통 규칙, §6 DEC-128 상태 안내, §10 앞 안내를 더했다.
- 근거 수준: 공식 문서와 레포 코드를 읽어서 확인했다. 실제로 만들거나 실행해 보지는 않았다.
- 범위: 기술 구조만 다룬다. 가격·사업 판단은 이 공개 레포에 두지 않는다(`instructions/harness.md` 문서 산출물 추적 정책).

## 1. 해결할 문제

oh-my-ai(Dev AI 하네스)는 지금 모든 로직이 각 사용자 컴퓨터에서 돈다. 그래서 두 가지 문제가 있다.

1. 컴퓨터와 클라우드 환경마다 레포를 받고, setup을 돌리고, 스킬과 훅을 복사해야 한다. 설치와 업데이트가 반복되고 환경마다 어긋난다.
2. 오케스트레이션 판단, 모델 정책, 상태 저장 같은 핵심 로직이 모두 로컬에 있어서 그대로 복제할 수 있다.

목표: **로컬 기본 기능은 로그인과 서버 없이 동작한다.** 원격은 계정·기기 간에 공유해야 하는 상태와 보호할 판단만 선택적으로 더한다. 상위 원칙은 [harness-v2-local-remote-execution-contract.md](../context/harness-v2-local-remote-execution-contract.md) 3·4절이다. 로컬을 얇은 원격 창구로 줄이지 않는다. 사용자는 커넥터 주소를 등록하고 로그인 한 번으로 Claude 앱, Claude Code, Codex에서 같은 원격 판단과 상태를 쓸 수 있다. 다만 훅·파일 작업·오프라인 가드까지 쓰려면 로컬 집행기(`oh-my-ai` 설치)가 따로 필요하다. 커넥터 등록만으로는 이 기능이 생기지 않는다(§3.1, §6.4).

## 2. 핵심 개념

- **MCP(Model Context Protocol)**: AI 클라이언트가 외부 기능(툴·리소스·프롬프트)을 쓰는 표준 규격이다.
- **원격 MCP 서버**: 인터넷에 있는 MCP 서버다. Claude에서는 "커스텀 커넥터"로 등록하고, Codex에서는 `url`로 등록한다. 서버는 우리가 직접 만들고 호스팅한다. Claude가 대신 돌려주지 않는다.
- **역할 분리**: 서버는 계정·기기 간에 공유해야 하는 상태와 보호할 판단(모델 정책, 공유 체크포인트, 결정 기록)을 맡는다. 로컬에도 기본 판단(라우팅, 절차, 차단)이 있어서 서버가 꺼져도 작업을 계속한다. 코드 읽기, 수정, 테스트 실행은 여전히 사용자 쪽 Claude나 Codex가 맡는 **손발**이다.

### 용어 (처음 읽는 사람용)

| 부르는 말 | 뜻 (이 문서에서) |
|---|---|
| 호스트 / 클라이언트 | Claude 앱, Claude Code, Codex. MCP 기능을 쓰는 쪽 |
| MCP 서버 | 원격 하네스 서버. 기능을 제공하는 쪽 |
| 툴(tool) | 서버가 AI에게 주는 함수. 예: 모델 정책 조회 |
| 전송(transport) | 연결 방식. 로컬은 stdio, 원격은 Streamable HTTP |
| 커넥터 | Claude에서 원격 MCP 서버를 등록하는 이름 |
| 인가 서버 / 리소스 서버 | 로그인 후 토큰을 주는 곳(Identity) / 토큰을 검사하고 기능을 주는 곳(하네스 서버) |
| 하네스(agent harness) | AI 주변의 규칙·훅·스킬·상태 전체 |
| 콜드 스타트 | 람다가 쉬다가 첫 요청에 생기는 지연 |
| 기본값(defaults) / 강제 요구(requirements) | 사용자가 바꿀 수 있는 시작 설정 / 사용자가 덮어쓸 수 없는 제약 (Codex 용어, §6.3) |

### 지킬 수 있는 것과 없는 것

| 서버에 둠 (보호 가능) | 로컬에 둠 (공개돼도 됨) |
|---|---|
| 일 분해, 배분, 재시도 판단(오케스트레이션) | 설치기, 훅, 커넥터 설정 |
| 모델·추론 강도·비용 정책 | 보고 형식, 표시 |
| 체크포인트, 세션 상태, 결정 기록 저장소 | 기본 스킬 문안 |
| 사용량·품질 데이터, 평가 | |
| Jira·GitHub 연동, 팀 공유 | |

이 표는 보호가 필요할 때의 후보 구분이며, 로컬 기본 기능(라우팅, 절차, 차단, 로컬 상태)을 서버로 옮긴다는 뜻이 아니다.

주의: AI에게 보내는 프롬프트와 스킬 문안은 서버에서 내려보내도 결국 클라이언트 컨텍스트에 들어간다. 그래서 추출할 수 있다. 보호 대상은 문안이 아니라 **서버 판단과 축적 데이터**다. 로컬 난독화는 효과가 낮고 신뢰 비용이 크므로 쓰지 않는다.

## 3. 목표 구조 (초안)

```
Claude 앱 / Claude Code / Codex
        │  https://<공개 호스트>/mcp   (Streamable HTTP, OAuth 2.1 Bearer)
        ▼
 [공개 입구]  TLS·Origin 검증·rate limit (함수 URL 또는 API Gateway, §6.1)
        ▼
 [하네스 서버]  Node + 공식 MCP SDK, Stateless HTTP/JSON (람다 또는 ECS, §6.1)
   ├ MCP 툴(tools/call 핸들러): 체크포인트 조회·저장, 작업 분해·배분 판단, 모델 정책 조회, 결정 기록
   ├ 상태 저장소: 체크포인트, 세션, 결정, 사용량
   └ 연동: Jira, GitHub
        ▲
 [Identity]  로그인, OAuth 인가 서버 역할 (아래 §5 공백)
```

로컬에는 기본 스킬, 라우팅, 절차, 훅, 설치기, 연결 설정이 있고, 원격 서버가 꺼져도 동작한다. 원격 서버는 계정·기기 간 공유 상태와 보호할 판단만 맡는다. 원격 기능은 사용자가 명시적으로 켠 경우에만 쓰고, 전송 전에 실행 위치와 전송 범위를 표시한다(상위 계약 3·4절).

### 3.1 호스트별 제공 기능과 신뢰 경계

> 커넥터를 등록하고 로그인한 호스트는 서버 판단과 계정 상태를 사용할 수 있다. 파일 수정·프로세스 실행·결정적 차단은 해당 호스트의 로컬 집행기가 제공한다. 로컬 집행기를 설치하지 않은 환경은 커넥터 기능만 제공한다. 서버는 액세스 토큰에서 사용자와 테넌트를 식별하고 각 요청의 대상에 대한 권한을 검사한다. 클라이언트가 보낸 실행 결과에는 출처와 확인 수준을 기록한다.

### 3.2 로컬과 원격 도구의 공통 규칙

같은 기능은 판정 코드와 계약을 공유하고, 실행 환경별 연결부(로컬 훅·CLI, 원격 MCP 도구)만 나눈다. 개발 업무용 절차 6개의 정본은 로컬 저장소에 있다. 5개는 Local Skill이고 `contracts/harness-procedures.v1.json`은 그 요약이다. 나머지 1개(`runtime_support`)는 `capabilities/runtime-capabilities.json`이 정본이다. 일상 질문용 5개는 `contracts/harness-procedures.v1.json`이 정본이다. Skill 5개의 원본에서 요약이 참조하는 절이 바뀌면 다시 확인하게 하는 시험은 제안 단계이며 아직 없다. 이용자 문서는 문서 허브 하나를 웹과 MCP가 함께 쓰는 방향이다. 허브 계약은 발효 전이며, MCP 문서 도구는 기본으로 꺼져 있다. 자동 전체 업로드, 별도 Knowledge 서버, 개념별 새 DB는 도입하지 않는다.

## 4. 확인한 외부 사실 (2026-12-04)

| 항목 | 사실 | 출처 |
|---|---|---|
| Spring AI | 2.0 GA(2026-06-12). Spring Boot 4.0/4.1, Spring Framework 7.0 대상 | https://spring.io/blog/2026/06/12/spring-ai-2-0-0-GA-available-now/ |
| Starter | `spring-ai-starter-mcp-server-webmvc`, `...-webflux` | https://docs.spring.io/spring-ai/reference/api/mcp/mcp-stateless-server-boot-starter-docs.html |
| Stateless | `spring.ai.mcp.server.protocol=STATELESS`. Streamable HTTP 기반이고 세션이 없다. 서버가 클라이언트에 먼저 요청하는 기능(sampling, elicitation, ping)은 쓸 수 없다 | 같은 문서 |
| 툴 등록 | `@McpTool`, `@McpResource`, `@McpPrompt` (Stateless에서 동작하는지는 UNKNOWN) | Spring AI 2.0 GA 블로그(검색 요약) |
| MCP 인가 스펙 | 2025-11-25판. OAuth 2.1 사용, MCP 서버는 resource server. Protected Resource Metadata(RFC 9728)는 MUST. 클라이언트 등록은 Client ID Metadata Document가 SHOULD, DCR이 MAY. resource indicator(RFC 8707)는 MUST | https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization.md |
| 전송 보안 | HTTP 서버는 Origin 헤더를 검증해야 하고, 실패하면 403 (DNS rebinding 방지) | https://modelcontextprotocol.io/specification/2025-11-25/basic/transports.md |
| Spring 보안 | MCP HTTP 엔드포인트는 기본이 무인증이다. `spring-ai-community/mcp-security`는 커뮤니티 WIP이고, resource server는 WebMVC에서만 동작한다 | https://spring.io/blog/2025/09/30/spring-ai-mcp-server-security/ , https://github.com/spring-ai-community/mcp-security |
| Claude 커넥터 | Streamable HTTP가 기본이다. OAuth callback은 `https://claude.ai/api/mcp/auth_callback`이고, Claude Code는 loopback을 쓴다. 공개 인터넷에서 접근할 수 있어야 한다. PRM의 `resource`는 사용자가 입력한 URL과 정확히 일치해야 한다 | https://claude.com/docs/connectors/custom/add-unlisted.md , https://claude.com/docs/connectors/building.md |
| Spring Security 7 AS | Boot 4 계열에서 인가 서버는 Spring Security 7.x 안의 `spring-security-oauth2-authorization-server`(문서 표기 7.2.0)다. OAuth2 Client Registration 엔드포인트(DCR)가 있다. resource server 쪽에는 Protected Resource Metadata 설정자가 있다 | https://docs.spring.io/spring-security/reference/servlet/oauth2/authorization-server/protocol-endpoints.html , https://docs.spring.io/spring-security/reference/servlet/oauth2/resource-server/protected-resource-metadata.html |
| Codex | `url`, `bearer_token_env_var`, `http_headers`를 지원한다. OAuth는 `codex mcp login` | https://developers.openai.com/codex/mcp.md |

## 5. 내부 현황과 공백

- `ranikun-labs/platform-services`의 `platform-core`는 Spring Boot **4.1.1**이다(`platform-core/gradle/libs.versions.toml:2`). Spring AI 2.x와 버전이 맞는다. 구조는 "실행 앱 `app` 1개 + 라이브러리 모듈(`identity`, `shared-ai`)"이다.
- **가장 큰 공백 — 인가 서버.** 현재 Identity는 Kakao에 대한 OAuth **클라이언트**다. Claude나 Codex에 로그인을 내어주려면 OAuth 2.1 **인가 서버** 역할이 필요하다. 필요한 요소는 authorization/token 엔드포인트, PKCE, Client ID Metadata Document 또는 DCR, resource indicator, audience 검증이다. 이건 새로 설계해야 한다.
- **공개 레포 제약.** 2026-12-04 기준 `oh-my-ai`, `platform-services`, `shared-ai-architecture`, `harness-foundation-docs`는 모두 public이다. 그래서 서버 로직을 지금 public 레포에 넣으면 보호 목표를 달성할 수 없다.

> 2026-12-11 Public-first 방침(harness-foundation-docs DEC-128, proposed)과 상충. 비공개 전환은 보호 대상 코드에 한정할지 Owner 재결정 대기.

## 6. 결정 (현재)

| # | 결정 | 상태 |
|---|---|---|
| D1 | oh-my-ai는 지금 공개를 유지한다. 상품화 시점에 비공개로 전환한다(GitHub 비공개 고급 기능 비용 회피). | Owner 결정 2026-12-04 · 2026-12-04 Owner 재확인: 지금은 공개 유지 |
| D2 | 상품화할 때 레포를 분리한다. oh-my-ai는 비공개(서버·핵심 로직)로 두고, 얇은 클라이언트는 새 공개 레포로 둔다. 지금은 분리하지 않는다. | 방향 합의, 시점 미정 · 2026-12-04 Owner 재확인: 지금은 공개 유지 |
| D3 | 서버 형태(스택). 처음 추천은 Spring Boot + Spring AI MCP Server(WebMVC, Stateless)였으나 **철회**했다. 옮길 로직이 이미 JS라 Java로 다시 써야 하기 때문이다(§6.1). | 독립 검토(2026-12-04, 기준 16f7f7c) 조건부 채택 추천: 정책 S3+CloudFront, 판단 Node ARM Lambda, 상태는 첫 쓰기 도구부터 DynamoDB. **Owner 확정 2026-12-04.** (경위: 2026-12-04 재검토 중 Owner 고민, §6.1 비교) |
| D4 | 서버 위치. 공개 레포인 `platform-services`의 공용 코어 서버에 넣지 않는다(보호 목표와 충돌, 제품 서비스와 장애 범위 혼합). 로그인(인가 서버, §11)은 보호 대상이 아니므로 코어 Identity에 둔다. 하네스 로직의 위치는 D3와 한 결정으로 묶는다. | 독립 검토(2026-12-04, 기준 16f7f7c) 조건부 채택 추천: 정책 S3+CloudFront, 판단 Node ARM Lambda, 상태는 첫 쓰기 도구부터 DynamoDB. **Owner 확정 2026-12-04.** (경위: 2026-12-04 재검토 중, 코어 제외는 기존 추천 유지) |
| D5 | 서버 장애·오프라인 동작은 **기본/고급 모드**로 한다. 서버가 꺼지면 로컬 기본 모드(차단 규칙, 기본 스킬, 마지막으로 받은 정책 캐시)로 작업을 계속하고, 서버 판단(오케스트레이션, 기기 간 상태, 누적 데이터 판단)만 빠진다. "모든 기능 계속"과 "핵심 로직 보호"는 동시에 성립하지 않으므로 보호를 택한다. | Owner 결정 2026-12-04 |
| D6 | 서버 언어는 Node. 처음에는 기존 JS를 그대로 옮기고, MCP 서버로 묶어 패키징이 되면 바로 TypeScript로 전환한다. 프레임워크는 뼈대에서 쓰지 않고(공식 MCP SDK + Node 기본 HTTP), 람다 시범에서 콜드 스타트·묶음 크기·ECS 이전성을 재고 정한다. 후보: Hono, Fastify. NestJS는 시작 비용이 커서 제외 | Owner 결정 2026-12-04 (프레임워크는 미정) |
| D7 | 레포 전략. 지금은 한 레포에서 경계만 나눈다. 상품화 때 기존 oh-my-ai를 비공개(서버+계정·결제 웹)로 전환하고, 클라이언트는 새 공개 레포로 추출한다. | **Owner 확정 2026-12-04** (독립 검토 추천안). 분리 시점·방법은 상품화 때 결정. 상세 §12 |

> 2026-12-11 Public-first 방침(harness-foundation-docs DEC-128, proposed)과 상충. 비공개 전환은 보호 대상 코드에 한정할지 Owner 재결정 대기.

> 2026-12-29 Local 우선 방향(RPL-277)에서 D3·D5는 그대로다. D1·D2·D7(상품화 때 비공개 전환과 저장소 분리)은 harness-foundation-docs DEC-128에 따라 Owner 재결정 대기이며, 여기의 "얇은 클라이언트"라는 말은 로컬 기능을 줄이는 근거로 쓰지 않는다. DEC-128의 현재 상태는 accepted_with_constraints(2026-12-22)다. 위 2026-12-11 문단의 "proposed"는 작성 당시 값이다.

### 6.1 D3·D4 재검토: 서버 형태 비교 (결정 전)

독립 검토(2026-12-04, 기준 16f7f7c) 결과: **조건부 채택 추천 → Owner 확정(2026-12-04).** 단, 아래 조건(출시 차단 항목)은 해당 단계 전에 풀어야 한다. 구성안은 아래 `#### 독립 검토 추천 구성`을 본다.

공통 전제: 로그인은 코어 Identity가 맡는다(§11). Identity는 **로그인할 때만** 호출된다. 하네스 서버는 툴을 호출할 때마다 공개키(JWKS)로 토큰을 스스로 검증한다. 요청마다 코어를 거치지 않는다.

확인한 사실 (2026-12-04, 코드 읽기):
- 서버 이전 1순위 로직은 이미 JavaScript다. `scripts/lib/model-policy.mjs`, `f4-auto-continue.mjs`, `pending-handoff-core.mjs`, `jira-ticket-create-workflow.mjs`, `role-usage-summary.mjs` 5개만 약 2,600줄이다.
- `platform-infra`는 ECS, 트래픽이 없으면 0대로 줄이는 모듈(`modules/idle-scale-to-zero`), 람다와 함수 URL(`environments/dev/ecs-wake/main.tf`)을 이미 운영한다.

| 안 | 장점 | 비용·위험 | 메모 |
|---|---|---|---|
| A. 공용 코어 서버(`platform-services`)에 MVC로 추가 | 배포 단위가 늘지 않는다 | 공개 레포라 보호 목표와 충돌한다. 제품 서비스와 배포·장애 범위가 섞인다 | 비추천 |
| B. 별도 Spring 앱(MSA) | 기존 Spring 운영 방식과 같다 | JS 로직을 Java로 다시 써야 하고, 옮기는 동안 두 벌을 관리한다. 상시 실행 비용과 운영 부담이 있다 | 처음 D3 추천안 |
| C. 별도 Node(TypeScript) 람다 | 기존 JS 재사용. 사용량이 적고 몰릴 때만 몰리며 요청끼리 상태를 공유하지 않는 형태에 맞다. 람다 운영 경험이 있다 | 커스텀 도메인에 CloudFront 필요. 상태 저장소(DynamoDB 또는 Postgres) 결정 필요. 서버가 먼저 요청하는 기능 불가(B의 Stateless도 같다) | MCP 처리 코드를 람다 전용으로 묶지 않으면 ECS(0대 축소)로 옮길 수 있다 |

결정 전에 확인할 것 (확인 못 함, UNKNOWN):
- Claude 커넥터·Codex의 요청 시간 제한 (§6.2 표에 공식 문서 값은 있음. 단계별 실제 동작은 미확인)
- 공식 TypeScript MCP SDK의 Stateless(세션 없음) Streamable HTTP 응답 방식(JSON 응답 가능 여부): SDK v1.x 소스에서 `sessionIdGenerator` 미설정과 `enableJsonResponse` 옵션은 확인했다. 고정 패키지 버전과 Lambda 어댑터를 조합한 동작은 미확인
- 상태 저장소 선택 기준(체크포인트·인계 기록의 동시 갱신 처리 방식)

#### 독립 검토 추천 구성

| 구성 | 추천 결정 | 버리는 안과 이유 |
|---|---|---|
| 정책 배포 | 비공개 S3 원본+CloudFront. 버전별 번들은 불변 객체로, 최신 버전을 가리키는 작은 manifest는 짧은 캐시와 조건부 GET으로 제공한다. 세션 시작 때 캐시를 즉시 사용하고 갱신은 백그라운드로 보낸다. | 매 훅 원격 조회는 한 턴에 지연과 장애 지점을 반복한다. 사용자별 권한·유료 판정 로직을 공통 번들에 넣으면 파일을 받은 사람이 내용을 보관할 수 있다. |
| 판단 엔드포인트 | 프레임워크 없는 Node+공식 SDK, ARM64, 짧은 Stateless HTTP/JSON으로 시작한다. 인증, `initialize`, `tools/list`, `tools/call`, 응답 본문 없는 알림까지 전송 계약에 포함한다. 함수 URL이 1안이며, 시범 앞단은 함수 URL 단독으로 확정했다(2026-12-07, CloudFront·WAF·API Gateway 없음). | 공용 Spring 앱은 JS 재작성·배포 결합 비용이 크다. 별도 상시 ECS는 Owner 1인·간헐 호출에 이르다. **API Gateway HTTP API는 유효한 차선책**이다. 목표가 수 초이면 30초 통합 제한 자체는 탈락 사유가 아니다. 사용자 도메인·Bearer 전달 때문에 함수 URL 앞단이 복잡해지면 이쪽이 단순하다. 단 요청 제한은 이유가 되지 않는다: HTTP API도 IP별 제한과 WAF를 지원하지 않는다(계약 문서 §3.6 "한도 집행 위치"). |
| 상태 | 첫 모델 정책 조회는 DB 없이 한다. 첫 공유 체크포인트부터 DynamoDB 온디맨드·단일 리전을 사용한다. 테넌트와 작업 기준 조회, 예상 revision 조건부 갱신, 이벤트 중복 제거를 먼저 설계한다. | 로컬 파일 원장은 기기 간 경합을 중재하지 못한다. Postgres는 관계형 조회·정산 요구가 구체화될 때 재검토한다. 통계 조회마다 전체 이벤트를 Scan하는 구조도 피한다. |
| 네트워크 | Lambda는 기본 비-VPC 배치로 공개 JWKS와 DynamoDB에 접근한다. Identity의 Redis를 매 호출 조회하지 않는다면 NAT가 필요 없다. VPC가 필요해지면 같은 리전 DynamoDB에는 gateway endpoint를 쓴다. | 폐기 확인 때문에 사설 Redis 접근을 추가하면 "요청마다 코어 의존 없음"과 NAT 없는 구성의 전제가 달라진다. 즉시 폐기가 필요하면 별도 전파 방식·비용·장애 정책부터 선택한다. [DynamoDB endpoint](https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-ddb.html) |

- 함수 URL 앞단은 Bearer 헤더, POST 본문, 401 challenge가 끝까지 보존되는 구성에 한해 채택한다. CloudFront OAC로 함수 URL을 잠그면 SigV4의 `Authorization` 처리와 POST 본문 해시 요건이 생겨 Bearer 전달과 충돌할 수 있다. 그래서 정책 CDN과 MCP 진입점은 별개로 정한다. 2026-12-07 확정: 시범의 MCP 진입점은 CloudFront 없이 함수 URL 단독이다. 함수 URL이 인터넷의 유일한 진입점이므로 고정 토큰 검사가 비즈니스 로직 접근을 막는다. 다만 비밀 헤더와 NONE 인증은 람다 호출 자체와 실행 비용을 막지 못하므로 '완전한 원본 우회 차단'으로 표현하지 않는다. 비밀 헤더 방식은 출시 앞단 검토 항목으로 남긴다(계약 문서 §2.2 후보 f).
- `/mcp` 경로는 공유 캐시를 끈다. 사용자별 응답과 인증 오류도 캐시하지 않는다.
- 정책 번들은 §6.3 계약(대상·스키마·단조 증가 버전·유효기간)을 따른다.

### 6.2 서비스 특성 (측정·Owner 답변, 2026-12-04)

실행 형태와 언어를 정하기 전에, 하네스가 **언제·얼마나 자주·얼마나 빨리** 불려야 하는지부터 정리한다.

**Owner 답변**

| 질문 | 답 | 설계에 주는 의미 |
|---|---|---|
| 사용자 규모 | 당분간 Owner 혼자 | 규모보다 비용·운영 단순함이 기준. 쓰지 않을 때 비용이 0에 가까워야 한다 |
| 서버 장애 시 | 기능은 계속 돌아야 함 | D5 기본/고급 모드 |
| 차단 규칙 위치 | 판단 보류. 다른 도구가 어디에 두는지 보고 정하기로 함 | Claude Code·Codex 모두 "서버가 정하고 로컬이 집행"(§6.3). 아래 0층 참고 |
| 서버로 보낼 데이터 | 최대한 적게 | 메타데이터(SHA, 상태값, 횟수, 결정 기록)만. 프롬프트·코드 원문은 보내지 않는다 |
| 사용량 집계 | 실시간 불필요 | 원본 이벤트만 쌓고 조회할 때 집계한다. 로컬은 세션 종료 시 묶어서 보낸다 |

**측정치** (이 클라우드 컨테이너, 4 vCPU, Node 22, 20회 중앙값. Owner Mac 값은 다를 수 있다)

| 항목 | 값 |
|---|---|
| 훅 1회 실행 | 47~119ms (UserPromptSubmit 119, PreToolUse Bash 83, PostToolUse 48, SessionStart 67) |
| 그중 Node 시작 + 모듈 로딩 고정비 | 약 52ms. 실제 로직은 약 10ms 이하 |
| 가장 큰 절감 지점 | UserPromptSubmit·PreToolUse가 자식 Node 프로세스를 하나 더 띄운다(각 약 62ms, 35ms) |
| 훅 경로의 네트워크 호출 | 기본 설정에서는 없음 (자동 업데이트를 켜면 SessionStart의 git fetch만) |
| 턴당 도구 호출 | 이 세션 중앙값 15회. 다른 클라우드 세션 9개 표본은 사람 턴 10개에 도구 호출 161회(약 16회/턴). 대부분 Bash |
| 턴당 훅 호출(추정) | 약 20회 (이 세션 21.3회). 표본이 작다. Owner Mac 기록 집계로 확정할 것 |

**클라이언트 제약** (공식 문서 확인)

| 클라이언트·인프라 | 제한 |
|---|---|
| Claude 앱 커넥터 | 툴 호출 240초, 툴 결과 약 150,000자. Streamable HTTP 권장 |
| Claude Code | HTTP 요청 1건 60초, MCP 연결 30초, 툴 결과 기본 25,000 토큰 |
| Codex | 툴 호출 60초, 시작 10초 |
| MCP 스펙 | POST에 JSON 한 번 응답 허용, 세션 ID 선택 → 세션 없는 서버 가능 |
| AWS | API Gateway HTTP API 통합 30초 고정. 람다 응답 스트리밍은 Node 관리형 런타임만 기본 지원 |

출처: https://claude.com/docs/connectors/building.md , https://code.claude.com/docs/en/env-vars.md , https://developers.openai.com/codex/mcp.md , https://modelcontextprotocol.io/specification/2025-11-25/basic/transports.md , https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-quotas.html , https://docs.aws.amazon.com/lambda/latest/dg/configuration-response-streaming.html

**층 분류**

| 층 | 무엇 | 빈도 | 허용 지연 | 위치 |
|---|---|---|---|---|
| 0. 도구 호출 길목 | 사전 차단·사후 기록 훅 | 턴당 약 20회 | 수십 ms | **로컬.** 네트워크가 끼면 느리고 오프라인이면 차단이 풀린다. 규칙 묶음은 서버가 서명해 내려보내고 로컬이 캐시·집행한다 |
| 1. 턴 길목 | 프롬프트 라우팅, 세션 시작 맥락 | 턴당 1회 | 수백 ms 이하 | 로컬 집행 + 서버 정책 캐시 |
| 2. 판단 툴 | 모델 정책, 연속 실행 판정, Jira 생성 판정, 체크포인트 | 작업당 몇 회 (AI가 MCP 툴로 호출) | 수 초 허용 (시간 제한은 클라이언트·단계별로 다름. 위 클라이언트 제약 표 참고) | **서버** |
| 3. 비동기 | 사용량 업로드·집계, 평가 | 세션 종료 시 | 상관없음 | 서버 (조회 시 집계) |

**함의 (결정 아님)**
- "매우 빨라야 하는 곳"은 서버가 아니라 **로컬 클라이언트(0·1층)**다. 지금 비용의 대부분은 Node 시작 고정비다. 단일 프로세스로 합치거나, Go·Rust 단일 실행 파일로 바꾸면 줄일 수 있다(효과 크기는 측정 전).
- 서버(2·3층)의 지연은 네트워크 왕복과 콜드 스타트가 대부분이다. 언어 차이는 작다. 기존 JS 재사용 측면에서 TypeScript가 유력하다.
- 모델은 서버가 아니라 사용자 쪽 Claude·Codex가 돌린다. 그래서 "AI 기능이면 Python"은 해당하지 않는다.
- 람다를 고르면 API Gateway(30초)가 아니라 함수 URL로 받는다. VPC 밖 람다 + DynamoDB면 NAT Gateway 비용이 없다. VPC 안 Postgres를 고르면 람다도 VPC 안에 들어가 외부 호출에 NAT나 엔드포인트가 필요하다.
- 아직 확인 못 한 것(UNKNOWN): Owner Mac 실측 호출 빈도, 커넥터 동시 연결 수. (해소: 함수 URL 자체 요청 제한 — 공식 문서상 수단은 예약 동시성뿐이며 상한은 예약 동시성 × 10 RPS다. 분당 한도는 코드가 맡는다, 계약 문서 §3.6)

#### 6.2.1 호출 시점별 배치

| 호출 시점 | 로컬 | 서버 |
|---|---|---|
| 도구 실행 전후 | 필수 가드·실제 실행 능력 확인·감사 이벤트 적재 | 동기 호출 없음 |
| 프롬프트 제출 | 캐시된 규칙으로 라우팅·문안 주입 | 규칙 발행 |
| 세션 시작·주기 갱신 | 내장 기본 또는 검증된 캐시로 즉시 시작 | 서명 manifest·번들 제공 |
| 작업 판단 | 필요한 관찰값만 추출, 로컬 실행 직전 승인 범위 재확인 | 모델 선택·공유 체크포인트·중앙 Claim |
| 종료·다음 접속 | 이벤트를 배치 전송하고 미전송분을 제한된 로컬 큐에 보존 | 이벤트 ID로 중복 제거, 기간별 집계 |

> SessionStart는 세션당, UserPromptSubmit은 턴당, Pre/PostToolUse는 매칭 도구당 발생한다. SessionEnd 누락도 정상 복구 경로에 포함한다. 서버 장애 시 로컬 기본 작업은 계속한다. 오프라인에서 생성한 기록은 복구 후 원장 revision과 대조하며, 전역 소유권이 필요한 작업은 보류한다.

- **곱셈 금지.** 턴당 훅 약 20회(추정)를 Lambda 호출 수에 곱하지 않는다. 훅 지연은 측정했지만 훅 횟수는 추정이다. 세션 표본의 161회는 도구 호출 수다. 작업당 판단 횟수도 용량을 보장하는 실측값이 아니다.
- **시간 제한.** 60초를 모든 클라이언트의 공통 제한으로 가정하지 않는다. 제한은 클라이언트·단계별로 다르다. 서버 목표 지연은 클라이언트 제한과 별도로 정한다.
- **메타데이터만 전송.** 로컬에서 허용 필드만 추출해 보낸다. 허용 필드는 이벤트 ID·종류·카운터·시각·버전 같은 메타데이터다. Jira 본문, 티켓 미리보기, 생성 payload는 로컬에 둔다. 서버에는 대상·승인 범위·내용 digest만 보내 판정하게 한다.

#### 운영 초깃값 (제안)

첫 외부 사용자 등록 전에 정할 값이다. 실측값이 아니며, 금액·가격 판단은 포함하지 않는다.
- 예약 동시성: Owner 시범 전용 함수 `2`(실측 아님). 함수 URL의 초당 상한은 예약 동시성 × 10 RPS다(공식 문서). 계정의 예약 가능 동시성은 확인한다. 예약 동시성은 최대 실행 속도와 동시 실행 수의 상한이며 월간 비용 상한이 아니다(계약 문서 §3.6 최악 비용 계산).
- 429 처리: 제한된 지수 백오프와 지터. 장기 요청은 동시 실행 슬롯을 점유하므로 SDK·외부 의존성·함수 순서로 시간 예산을 정하고, 클라이언트 제한 전에 종료한다.
- 비용 계산 항목: 판단 호출 + MCP 초기화·목록·재시도 + 업로드의 요청 수, 메모리 GB × 실행 초, DynamoDB 읽기·쓰기·저장, CDN 요청·전송, 로그·백업. 공개 URL의 인증 실패도 함수에 도달하면 비용에 포함한다. 예산액은 Owner가 정한다.
- 알람: 예산의 50%·80%·100%와 예상 초과. 예산 알림에는 지연이 있어 실시간 차단을 보장하지 않으므로 노출 제한은 예약 동시성, 요청 한도(시범: 서버 전체 분당 30회 + IP별 분당 20회, 코드 근사, 로그인 후 사용자당 — 계약 문서 §3.6), 요청 크기, 로그 보존 기간으로 따로 집행한다.
- 운영 지표: p95, cold start, throttle, 인증 실패, DynamoDB 조건 충돌, 업로드 적체.
- ECS 전환 기준: 지속 부하에서 월비용이 역전될 때, 콜드 스타트로 p95 목표를 어길 때, 장시간 연결·서버 발신 기능의 실수요가 생길 때 중 하나. 전환 때는 판단 함수를 Lambda 이벤트 형식에서 분리하고 같은 핸들러를 Node HTTP 어댑터에서 호출한다. 공개 MCP URL·issuer·audience·DynamoDB 키를 유지하면 재로그인이나 데이터 이관 없이 되돌릴 수 있다.
- 영구 MCP 주소: 첫 외부 사용자 등록 전에 정한다. 이후 주소를 바꾸면 연결한 모든 클라이언트가 다시 등록해야 한다.

### 6.3 참고 설계: Claude Code와 Codex는 무엇을 어디에 두나 (2026-12-04 조사)

근거 수준: 공식 문서를 읽어 확인했다. 수집은 에이전트 2개가 했고, 아래 ★ 항목은 Main이 원문 사본으로 다시 대조했다. 코드 실행·동작 확인은 하지 않았다.

| 기능 | Claude Code | Codex | 집행 위치 |
|---|---|---|---|
| 훅·차단 | 명령 훅은 로컬 프로세스, exit 2로 차단 | hooks/notify 로컬 | 로컬 |
| 샌드박스 | macOS Seatbelt, Linux bubblewrap | macOS Seatbelt, Linux bwrap+seccomp, Windows 네이티브 | 로컬 (OS 기능) |
| 조직 정책 | 서버 관리형 설정을 **시작 시 받고 세션 중 1시간마다 갱신**, 받은 설정을 캐시해 다음 성공 전까지 유지 ★ | requirements를 클라우드 번들·`/etc/codex/requirements.toml`·MDM에서 받아 **로컬 클라이언트가 강제, 사용자 덮어쓰기 불가** ★. 번들도 캐시도 없으면 시작하지 않고 오류 ★ | **서버가 정하고 로컬이 집행** |
| 기본값과 강제 구분 | (관리형 설정 우선순위) | defaults는 사용자가 바꿀 수 있고 requirements는 못 바꿈 ★. 자체 HTTPS 엔드포인트로 배포 가능 | 서버가 정하고 로컬이 집행 |
| 보호된 서버 판단 | 자동 모드의 서버 분류기가 동작을 판정하고, **판정이 없으면 Claude Code가 그 동작을 거부** ★ | — | 서버 판단 + 로컬 집행, 동작 단위 fail-closed |
| 원격 MCP 토큰 | 로컬에 저장(정확한 위치 확인 못 함) | `~/.codex/auth.json` 또는 OS 키링 | 로컬 |
| 대화 기록 | 로컬 `~/.claude/projects` (원격 제어 중에는 서버에도) | 로컬 세션 기록 | 로컬 |
| 클라우드 실행 | Anthropic 관리 VM, 프록시가 GitHub 자격 증명·네트워크 secret 주입 | OpenAI 관리 컨테이너, 설치 단계만 네트워크, secret은 프록시 치환 | 서버 (제품 회사가 운영) |
| 사용량 | OpenTelemetry를 로컬에서 내보냄 | OTel 지원 | 로컬 수집 → 지정 목적지 |
| 로컬 클라이언트 언어 | — | Rust. 선택 이유의 공식 근거는 찾지 못함. musl 정적 바이너리 배포, bwrap 내장은 사실 | — |

출처: https://code.claude.com/docs/en/server-managed-settings.md , https://code.claude.com/docs/en/permission-modes.md , https://code.claude.com/docs/en/hooks.md , https://code.claude.com/docs/en/sandboxing.md , https://code.claude.com/docs/en/cloud-environments.md , https://learn.chatgpt.com/docs/enterprise/managed-configuration.md , https://learn.chatgpt.com/docs/config-file/config-reference.md , https://raw.githubusercontent.com/openai/codex/main/README.md

**우리가 가져올 것 (추천)**

1. **정책 묶음 = 기본값 + 강제 요구.** 서버는 규칙 묶음을 두 종류로 나눠 서명해 내려보낸다. 기본값(모델 정책 기본, 라우팅 안내)은 사용자가 바꿀 수 있다. 강제 요구(Jira 추적, git 계정 가드 등 게이트)는 로컬이 강제한다. §6.2 0·1층이 이 구조다.
2. **받기·캐시 주기는 Claude 방식.** 세션 시작 시 받고 1시간마다 갱신한다. 실패하면 마지막 캐시를 쓴다. 한 번도 받은 적이 없으면 레포에 든 공개 기본 묶음으로 시작한다(D5 기본 모드). Codex처럼 "번들 없으면 시작 거부"는 D5와 맞지 않아 쓰지 않는다.
3. **보호할 판단은 Claude 자동 모드 분류기 방식.** 서버가 판정하고 로컬이 집행한다. 판정을 못 받으면 **그 동작만** 막거나 사람에게 묻는다(예: Jira 생성 승인 판정). 클라이언트 전체를 멈추지 않는다. §6.2 2층이 이 구조다.
4. **정책 배포에는 서버 연산이 필요 없다.** Codex도 "자체 HTTPS 엔드포인트"에서 정적 파일을 받는다. 정책 묶음은 서명된 정적 JSON(S3 + CloudFront)으로 두고, 람다는 2층 판단에만 쓴다. 비용과 장애 범위가 같이 준다.
5. **대화 기록·토큰은 로컬에 둔다.** 두 제품 모두 그렇다. 서버로는 메타데이터만 보낸다(§6.2 Owner 답변과 일치).
6. **클라우드 실행 환경은 만들지 않는다.** 코드 실행은 Claude·Codex 클라우드가 이미 한다. 우리 서버는 판단과 상태만 맡는다.
7. 사용량은 OpenTelemetry를 받는 방안을 후보로 둔다. 자체 JSONL 업로드와 비교는 시범 뒤로 미룬다.
8. **정책 번들 계약.** 번들에는 대상, 스키마, 단조 증가 버전, 유효기간, 최소 클라이언트 버전을 넣는다. 클라이언트는 서명과 스키마를 검증한 뒤 새 번들로 원자 교체한다. 검증에 실패하면 기존 캐시를 유지한다. 정책 배포 키와 OAuth 서명 키는 분리해 관리한다.

**가져오지 않거나 보류할 것**
- 로컬 클라이언트 Rust 전환: Codex의 공식 이유를 찾지 못했고, 우리 측정상 훅 비용의 대부분은 Node 시작 고정비(약 52ms)다. 먼저 자식 프로세스를 합쳐 줄이고, 설치 불편이나 지연이 실제 문제로 확인되면 다시 본다.
- 확인 못 한 것(UNKNOWN): Claude Code의 MCP OAuth 토큰 정확한 저장 위치, HTTP 훅 호출 주체, Codex 서버 장애 시 CLI 동작, 문서 개정 이력

### 6.4 사용자가 만나는 화면과 로그인 (2026-12-04)

MCP는 AI가 툴을 부르는 통로다. 가입·결제 화면을 그리는 규격이 아니다. 그래서 사용자가 만나는 화면은 세 곳이다.

| 화면 | 용도 | 만들 것 |
|---|---|---|
| Claude·Codex | 일하는 곳 | 없음 (커넥터 등록만) |
| 브라우저 웹 페이지 | 로그인, 계정, 결제 | 로그인 페이지(코어 Identity 인가 서버, §11), 작은 계정·결제 사이트 |
| 터미널 | 설치 1회 | 지금 있는 `oh-my-ai` 설치 명령. Codex·Claude Code 같은 대화형 CLI는 만들지 않는다 |

**로그인은 하나다.** "웹사이트 로그인"과 "MCP 로그인"은 같은 로그인 페이지를 쓴다. 다른 것은 로그인 뒤 열쇠(토큰)를 누가 받느냐뿐이다.
- 웹사이트: 브라우저가 로그인 상태(쿠키)를 받는다.
- MCP: Claude·Codex가 커넥터를 추가할 때 같은 로그인 페이지를 브라우저로 열고, 로그인이 끝나면 Claude·Codex가 토큰을 받는다(OAuth). 다른 앱에서 "구글로 로그인"을 누르는 것과 같은 구조다.
- MCP 서버는 토큰에 담긴 사용자·플랜을 보고 툴 사용 여부만 판단한다.
- 기능 범위는 설치 여부로 나뉜다. 커넥터만 연결하면 판단과 계정 상태 조회를 쓴다. 로컬 집행기(`oh-my-ai` 설치)까지 설치하면 훅·파일 작업·오프라인 가드가 더해진다. 근거: `claude/settings.json`의 훅은 `~/.local/bin/oh-my-ai`가 없으면 입력을 버리고 종료한다. 로컬 가드가 켜졌는지는 사용자가 확인할 수 있어야 한다.
- 확인 못 한 것(UNKNOWN): MCP 규격의 URL 방식 elicitation(사용자를 웹 페이지로 보내는 기능) 범위와, 세션 없는 서버에서 쓸 수 있는지
- 가격·결제 방식 같은 사업 판단은 이 공개 문서에 쓰지 않는다.

## 7. 위험과 숨은 비용

- **클라이언트 보고를 실행 사실로 오인 (가장 큰 위험)**: 로그인한 클라이언트가 보낸 결과(예: Jira 생성 완료, 체크포인트 저장 완료)를 서버가 실제 실행 사실로 믿으면 승인·완료 판정이 위조될 수 있다. 서버는 사용자를 인증할 수 있어도 외부 작업이 실제로 일어났는지는 확인하지 못한다. 관찰값에는 출처와 확인 수준(예: `client_reported`)을 기록하고, 판정에 쓰는 값과 보존만 하는 값을 나눈다.
- **외부 작업 결과 불명확**: Jira 생성처럼 외부에 쓴 뒤 응답이 유실되면 재시도가 중복 생성을 낳을 수 있다. 결과가 불명확하면 `outcome_unknown`으로 두고, 조회·대조 후에만 재개한다. 자동 재시도는 하지 않는다.
- **서버 운영**: 원격 기능만 멈춘다. 로컬 기본 기능은 계속 돌아야 한다(D5). 오프라인에서는 로컬 기본 기능으로 대체(fallback)해야 한다.
- **데이터 경계**: 고객 코드나 맥락이 서버로 가면 보안 검토 요구가 생긴다. 서버로는 코드 본문을 보내지 않고 메타데이터만 보내는 원칙이 필요하다.
- **보안 기본값**: MCP 엔드포인트의 무인증 기본값, Origin 검증 누락, 토큰 audience 미검증이 대표적인 사고 경로다.
- **라이브러리 성숙도**: Spring MCP 보안 라이브러리는 커뮤니티 WIP다. 직접 구현을 일부 감수해야 할 수 있다.
- **게이트웨이**: Streamable HTTP의 응답 시간 제한값을 정해야 한다(UNKNOWN).

## 8. 확인 못 한 것 (UNKNOWN)

- Stateless 모드에서 `@McpTool`이 동작하는지, 기본 엔드포인트 경로
- 기존 MVC 앱에 MCP를 같은 프로세스로 넣는 공식 예제
- 토큰 passthrough 금지와 서버 audience 검증 요건의 스펙 원문
- 게이트웨이·LB 시간 제한 기준값
- 현재 Codex에서 원격 OAuth를 쓸 때 플래그가 필요한지
- 인가 서버 설계 UNKNOWN은 전체 15개 중 U5·U6·U14가 해소되어 12개가 남았다(§11.14). 시범 전에 꼭 풀어야 할 것은 §8.1 표의 'OAuth 시범 전' 행과 같다: U1·U3·U13, U10 중 시범용 토큰 TTL. 독립 검토 후 정정한 상태는 아래 표를 참고한다.
- 분류 UNKNOWN은 §10.4에 둔다(pending-handoff CAS 구현 위치, 대형 스크립트의 S/L 비율 근사치)

### 8.1 독립 검토 후 상태 (2026-12-04, 기준 16f7f7c)

| 시점 | 항목 | 상태 |
|---|---|---|
| 이번 검토에서 해소 | pending-handoff CAS 구현 위치(§10.4), U5, U6, U14 | CAS는 `scripts/lib/pending-handoff-store.mjs`의 두 갱신 경로에서 `expectedRevision`을 비교한다. U6: Codex 공유 CIMD는 `http://127.0.0.1/callback`, `http://localhost/callback` 두 개를 선언한다. RFC 9207 issuer 응답은 원문으로 확인했다. U14: 제품 refresh는 어댑터가 원문을 저장·조회하고 엔티티가 문자열 컬럼에 보관한다. |
| OAuth 시범 전 | U1·U3·U13, U10 일부 | 대상 Boot BOM의 정확한 Security 버전에서 공개 client 등록, refresh 발급, authorize→token의 `resource` 보존, 필터 체인 우선순위를 확인한다. Kakao 콜백이 AS 세션을 어떻게 복구할지 설계한다. 시범용 TTL은 정하되 최적값 확정은 미뤄도 된다. |
| 클라이언트별 출시 전 | U2·U7·U12·U15 | 고정 클라이언트 사전 등록 시범이면 CIMD 지원은 선행 조건이 아니다. URL만으로 온보딩한다고 약속하면 등록 방식별 성공 조건을 확인한다. 공식 MCP 주소 하나와 슬래시 정책을 먼저 고정한다. Claude Code CIMD 원문은 이번 접근에서 403이어서 최신 선언값은 미확인이다. |
| 함수 URL 확정 전 | §6.1 SDK, §6.2 함수 URL·동시 연결, U9 | SDK 소스는 확인했지만 고정 버전·Lambda 어댑터·앞단을 조합한 동작은 미확인이다. 선택 경로의 Bearer 전달, POST, 202, 401 challenge, timeout을 확인한다. |
| 상태 쓰기·유료 출시 전 | U4·U10·U11, 신규 권한·원장 항목 | U4 조사 대상은 SAS 1.5.8이 아니라 실제 채택 버전으로 한다. 합격 기준을 정한다: refresh 동시 소비, 키 유출 차단 기한, private key 접근 주체, 테넌트 교차 접근, Claim 경합·결과 유실, 결제 취소 전파. 첫 읽기 전용 도구에는 DynamoDB 쓰기 설계가 필요 없다. |
| 결정을 막지 않음 | U8, Owner Mac 빈도, 대형 스크립트 S/L 비율, Spring MCP 예제, URL elicitation | Gateway의 finance 경로는 Redis 오류를 503으로 바꾸고, 일반 경로는 오류를 전파한다. 제품 Gateway를 우회하는 MCP 시범의 차단 요건은 아니다. Mac 수치와 세부 S/L 비율은 최적화나 해당 기능 이전 시점에 확인한다. |

- 남은 것: 함수 URL 경로의 실제 동작, OAuth 시범 항목, 상태 쓰기 합격 기준은 확인 전까지 결정 근거로 쓰지 않는다.
- 시범 권장 순서: 공개 URL과 고정 클라이언트 버전으로 Claude 앱·Codex 각각에서 로그인 → `model-policy` 조회 → 토큰 갱신 후 재조회를 한 번의 상호운용 시범으로 묶는다. 이 시범이 등록·콜백·Bearer 전달·공개 클라이언트 갱신이라는 출시 차단 조건을 가장 많이 가린다.

## 9. 다음 단계 (2026-12-04 Owner 승인 순서)

| 구분 | 단계 | 상태 |
|---|---|---|
| 완료 | 서버로 옮길 목록 만들기 | **완료(Draft).** 분류됨(§10) |
| 완료 | Identity 인가 서버 설계 | **완료(Draft).** 설계됨(§11). 동작 확인 없음 |
| 완료 | 독립 검토 1회 | **완료(Astra, 문서 검토만, 동작 확인 아님).** 조건부 채택 → Owner 확정 |
| 0 | 결정 확정(D3·D4·D7), 로그인 수단 일반화(§11.1.1) | **완료** |
| 1 | 읽기 전용 `model_policy` 연결 계약 | **Draft 작성** → [`remote-harness-model-policy-contract.md`](remote-harness-model-policy-contract.md) |
| 2 | 로컬 MCP 뼈대 (Node, JS, 로그인·AWS 없음) | 승인 전 |
| 3 | TypeScript 전환·묶기 | 4 뒤 (2026-12-07 순서 변경: 시범 확인 항목과 무관하고 지금 Node 코드로 배포할 수 있다) |
| 4 | 람다 시범 (함수 URL 단독 공개 주소, 고정 토큰, 예약 동시성 2, 요청 한도(전체·IP별, 코드 근사), 예산 알람. CloudFront·WAF 없음, 2026-12-07) | 승인 전 (AWS 변경) |
| 5 | 로그인 붙이기 (Identity, platform-services PR) | 승인 전, 고위험 게이트. 선행: §11 출시 차단 항목 |
| 6 | 실제 연결 시험: Claude 앱·Codex 각각 로그인 → 조회 → 갱신 → 재조회 | 5 뒤 1회 |
| 7 | DynamoDB와 상태 쓰기 도구 (소유권·격리 테스트) | 승인 전 |
| 8 | 기기 간 공유나 보호가 실제로 필요한 기능만 기능별로 검토한다. 전체를 옮기지 않으며 로컬 기본 기능은 없애지 않는다 (후보: 연속 실행, Jira 판정, 사용량 집계. §10 참고) | 기능별 별도 승인 |
| 9 | 상품화: 레포 분리(§12), 비공개 전환, 결제 웹 | 그때 결정 |

> 2026-12-11 Public-first 방침(harness-foundation-docs DEC-128, proposed)과 상충. 비공개 전환은 보호 대상 코드에 한정할지 Owner 재결정 대기.

브랜치(작성 당시 기준): 상품화 전까지 `master` + 단계별 작업 브랜치(단계 1개 = 티켓 1개 = PR 1개). 코드는 `server/`(판단 서버), `contracts/`(공유 계약), 기존 `scripts/`·`skills/`(클라이언트)로 폴더 경계를 둔다. 상세 §12.5.

> 아래 §10 분류는 이전 후보 분류일 뿐 이전 계획이나 승인이 아니다.

## 10. 서버 이전 후보 분류 (Draft)

> 상태: **분류됨 / 코드 읽기 수준.** 파일 앞부분과 frontmatter를 읽고 판정했다. 옮겨 보거나 실행하지 않았다.

기준 커밋: 739de35 (읽기 전용 분석, 레포 수정·커밋 없음)
분류: **S** 서버 판단 후보 / **L** 로컬 실행 / **T** 문안(클라이언트 컨텍스트로 들어가므로 보호 불가)
복합 항목은 `S+L`처럼 쓰고, 어느 부분이 어디인지 비고에 적었다.
범위 정정: `skills/` 아래 스킬 디렉터리는 49개가 아니라 **48개**이고, `skill-index.json`은 파일이다.

### 10.1 요약

- 분류 행 수: S 15행 / L 29행 / T 2행 / 복합 32행 (총 78행, 스킬 29개를 묶은 T 행 포함). 스킬 48개는 S+T 8, S+L 4, L+S+T 1, L 2, L+T 4, T 29개다.
- 서버 이전 1순위 후보 (판단·상태가 레포 밖 기록과 맞물림):
  1. 모델 정책 판정 `scripts/lib/model-policy.mjs` (`resolveModelSelection`, `validateModelPolicy`, `selectDefault`). 순수 판정 함수라 I/O 없이 옮기기 쉽고, 아키텍처 문서 §2의 "모델·추론 강도 정책"과 정확히 일치한다.
  2. 사용량 집계 `scripts/lib/role-usage-summary.mjs`, `scripts/lib/usage-f1.mjs`, `scripts/role-usage.mjs`, `scripts/lib/app-server-usage*.mjs`. 로컬이 허용 필드(이벤트 ID·종류·카운터·시각·버전)만 추출해 보내고, 집계·비교는 서버가 맡으면 여러 기기 데이터를 모을 수 있다.
  3. F4 연속 실행 판정 `scripts/lib/f4-auto-continue.mjs`, `f4-scope-preservation-checkpoint.mjs`, `f4-execution-capability.mjs`. 체크포인트 상태와 승인 게이트가 핵심인데, 현재는 로컬 파일 저장이라 기기 간 공유가 안 된다.
  4. Jira 생성 판정 `scripts/lib/jira-ticket-create-workflow.mjs`, `jira-ticket-pure-preview.mjs`, `jira-ticket-g3-trusted-gate.mjs`. 중복 검색·승인 확인·1회 Create 결정은 서버 연동 판단의 대표 사례다. 실제 Jira 호출은 클라이언트 MCP가 계속 맡는다.
  5. 핸드오프 상태 전이 `scripts/lib/pending-handoff-core.mjs`, `pending-handoff-integrity.mjs`, `pending-handoff-manual-resume.mjs`, `pending-handoff-claim-lease.mjs`. 상태 전이와 무결성 판정은 서버 원장으로 옮기되, 중복 Claim 방지는 조건부 쓰기(§10.3)가 있을 때만 성립한다.
- 옮기면 안 되는 것: 훅(결정적 차단), git 조작, 로컬 secret, 저장소 파일 본문. 경계 주의에 자세히 적었다.

### 10.2 분류표

| 항목 | 분류 | 서버로 옮길 부분(있으면) | 근거 경로 |
|---|---|---|---|
| adaptive-goal-closure (스킬) | S+T | 승인 범위 내 READY/BLOCKED 판정, 재개 조건 (본문 문안은 T) | skills/adaptive-goal-closure/SKILL.md, scripts/lib/f4-auto-continue.mjs |
| batch-report (스킬) | S+T | 여러 결과 취합 상태 판정 (보고 문안은 T) | skills/batch-report/SKILL.md → §10.5에서 수정 |
| dev-main-flow (스킬) | S+T | 승인 게이트·진입 판정 (진입 안내 문안은 T) | skills/dev-main-flow/SKILL.md |
| jira-work (스킬) | S+T | 실행 준비 게이트 판정 (templates/*.md는 T) | skills/jira-work/SKILL.md, skills/jira-work/templates/ticket-gate-report.md |
| senior (스킬) | S+T | 설계·위험 검토 판정, Prompt Preflight 판정 (체크리스트 문안은 T) | skills/senior/SKILL.md → §10.5에서 수정 |
| spec-to-implementation (스킬) | S+T | 명세 승인·독립 검수 단계 판정 | skills/spec-to-implementation/SKILL.md |
| tech-hive (스킬) | S+T | 발행 게이트·지식 등록 판정 (연구 문안은 T) | skills/tech-hive/SKILL.md, scripts/tech-hive-publish-check.mjs |
| work-assignment (스킬) | S+T | 담당 세션·실행 방식·티켓 배분 판정 (evals/evals.json은 T) | skills/work-assignment/SKILL.md, skills/work-assignment/evals/evals.json |
| cross-runtime-delegate (스킬) | S+L | S: 승인 ref·모델·강도 판정 / L: Codex worktree 실행 | skills/cross-runtime-delegate/SKILL.md, scripts/cross-runtime-codex-run.mjs |
| jira-ticket (스킬) | S+L | S: 중복·미리보기·승인 판정 / L: Jira MCP 호출(클라이언트 커넥터) | skills/jira-ticket/SKILL.md, scripts/lib/jira-ticket-create-workflow.mjs |
| project-context (스킬) | S+L | S: 체크포인트 저장 목적지·판정 / L: docs/context/ 파일 쓰기 | skills/project-context/SKILL.md, scripts/lib/context-checkpoint-state.mjs |
| work-record-sync (스킬) | S+L | S: 갱신 범위 승인 판정 / L: 기존 Jira·Confluence 읽기·쓰기 | skills/work-record-sync/SKILL.md |
| work-start (스킬) | L+S+T | L: repo 컨텍스트 수집 (scripts/work-start.sh) / S: 실행 상태 저장 (scripts/lib/work-start-execution-state.mjs) / T: 플레이북 | skills/work-start/SKILL.md, scripts/work-start.sh |
| completion-notify (스킬) | L | 없음 (macOS 알림, 로컬 전용) | skills/completion-notify/SKILL.md, scripts/completion-notify-macos.sh |
| git-work-preflight (스킬) | L | 없음 (git 읽기 점검, 로컬 저장소 필요) | skills/git-work-preflight/SKILL.md, scripts/git-work-preflight.sh |
| cloud-local-session-bridge (스킬) | T+L | 없음 (로컬 Remote Control 연결은 클라이언트) | skills/cloud-local-session-bridge/SKILL.md |
| f1 (스킬) | T+L | 없음 (구조 검사 advisory는 로컬 실행) | skills/f1/SKILL.md, scripts/f1-report-advisory.mjs |
| local-search (스킬) | L+T | 없음 (rg/find 로컬 탐색) | skills/local-search/SKILL.md |
| springboot-verification (스킬) | L+T | 없음 (빌드·테스트 실행은 로컬) | skills/springboot-verification/SKILL.md |
| daily-report, database-migration, engineering-communication-ko, execution-recovery, find-skills, golang-dependency-injection, golang-error-handling, golang-grpc, handoff-prompt, harness-automation, healthcare-emr-patterns, healthcare-phi-compliance, hipaa-compliance, jpa-patterns, kotlin-coroutines-flows, kotlin-ktor-patterns, kotlin-patterns, kotlin-testing, kubernetes-skill, legacy-modernizer, postgres, redis-development, release-note, research, springboot-patterns, springboot-security, springboot-tdd, worklog-note, 한글화 (스킬 29개, 묶음) | T | 없음. 기술·도메인 문안이며 클라이언트 컨텍스트로 들어간다. kubernetes-skill은 외부 프로젝트 전체가 vendored되어 있다(provenance 메타데이터 없음). research/evals/*.mjs는 L(테스트) | skills/*/SKILL.md, skills/kubernetes-skill/, skills/research/evals/check-routing.mjs |
| skills/skill-index.json | T | 없음. 라우팅 메타데이터에서 생성되는 파생 산출물 (생성기는 L) | skills/skill-index.json, scripts/render-skill-index.mjs |
| hooks/pre-commit | L | 없음 (git hook, make instructions 재실행) | hooks/pre-commit |
| hooks/git-identity/pre-commit, pre-push | L | 없음 (git 입력은 로컬. pre-push는 Jira 추적 검사를 호출) | hooks/git-identity/pre-push |
| install (설치 부트스트랩) | L | 없음 | install, scripts/lib/one-command-install.mjs, scripts/merge-runtime-hooks.mjs |
| capabilities/runtime-capabilities.json | S | 런타임 기능 선언은 공개 데이터이므로 서버 판단 입력으로 옮기기 쉽다 | capabilities/runtime-capabilities.json, scripts/validate-capabilities.mjs → §10.5에서 수정 |
| profiles/example/ | L+S | S: model-policy.json.example (정책 값 원본) / L: push-guard.sh, commit-helper.sh, claude-settings*.json (계정·경로 의존) | profiles/example/PROFILE.md, profiles/example/model-policy.json.example |
| scripts/model-policy.mjs, scripts/lib/model-policy.mjs | S+L | S: validate/resolve/selectDefault (판정) / L: 정책 파일 읽기·apply·rollback | scripts/model-policy.mjs, scripts/lib/model-policy.mjs |
| scripts/role-usage.mjs, scripts/lib/role-usage-summary.mjs, scripts/lib/usage-f1.mjs | S | 사용량 집계·F1 셀 생성. 입력은 기기별 허용 필드 추출본이라 서버 집계가 맞다 | scripts/role-usage.mjs, scripts/lib/role-usage-summary.mjs, scripts/lib/usage-f1.mjs → §10.5에서 수정 |
| scripts/app-server-usage-jsonl.mjs, scripts/lib/app-server-usage.mjs, app-server-usage-segments.mjs, app-server-turn-usage.mjs | S+L | S: 구간 합산·판정 / L: App Server 알림 수신 | scripts/app-server-usage-jsonl.mjs, scripts/lib/app-server-usage-segments.mjs |
| scripts/lib/f4-auto-continue.mjs | S+L | S: 다음 READY 작업 선택, 중복 이벤트 거부, 자동 재시도 금지 판정 / L: Writer lease와 Runner 호출 | scripts/lib/f4-auto-continue.mjs |
| scripts/lib/f4-execution-capability.mjs | S | 작업 요구 능력과 관찰값 비교 판정 | scripts/lib/f4-execution-capability.mjs → §10.5에서 수정 |
| scripts/lib/f4-scope-preservation-checkpoint.mjs | S | Checkpoint 투영·검증 | scripts/lib/f4-scope-preservation-checkpoint.mjs |
| scripts/lib/f4-source-observer.mjs | S | Jira/GitHub 상태를 refresh 형태로 정규화 (조회 자체는 호출자) | scripts/lib/f4-source-observer.mjs |
| scripts/lib/f4-scope-preservation-checkpoint-user-local-store.mjs, f4-physical-state-binding.mjs | L | 없음. 로컬 물리 저장소 경로와 바인딩 | scripts/lib/f4-physical-state-binding.mjs |
| scripts/lib/f4-native-runtime-composition.mjs, f4-app-server-completion.mjs | S+L | S: 조립 규칙 / L: App Server turn/completed 수신 | scripts/lib/f4-app-server-completion.mjs |
| scripts/lib/pending-handoff-core.mjs, candidate.mjs, integrity.mjs, claim-lease.mjs, manual-resume.mjs, manual-resume-attempt-outcome.mjs, delivery-consumption.mjs, identity.mjs | S | 상태 전이·무결성·Claim 판정. 중복 Claim 방지는 중앙 원장에 조건부 쓰기(§10.3)를 더해야 성립 | scripts/lib/pending-handoff-core.mjs, scripts/lib/pending-handoff-claim-lease.mjs → §10.5에서 수정 |
| scripts/lib/pending-handoff-store.mjs, identity-composition.mjs, session-resolution.mjs, runtime-composition 계열, user-local-provider.mjs, store-adapter.mjs, claude-runtime-adapter.mjs, codex-runtime-adapter.mjs | L | 로컬 파일 원장(lock 디렉터리)과 세션 식별. 서버 원장으로 바꾸려면 이 저장소 경계만 교체 | scripts/lib/pending-handoff-store.mjs, scripts/lib/pending-handoff-session-resolution.mjs |
| scripts/lib/pending-handoff-secret-provider.mjs | L | 없음. 서명 키 공급 경계이므로 옮기지 않는다 | scripts/lib/pending-handoff-secret-provider.mjs |
| scripts/lib/jira-ticket-create-workflow.mjs | S+L | S: 중복 검색 결과 판정, 미리보기·승인 확인, 1회 Create 결정 / L: MCP 호출 | scripts/lib/jira-ticket-create-workflow.mjs |
| scripts/lib/jira-ticket-pure-preview.mjs, jira-ticket-preview-contract.mjs, jira-ticket-g3-create-payload.mjs | S | 순수 미리보기·승인 경계 파싱·payload 구성 | scripts/lib/jira-ticket-pure-preview.mjs → §10.5에서 수정 |
| scripts/lib/jira-ticket-g3-trusted-gate.mjs | S | 서명 envelope 검증 게이트. 검증 키는 서버에, 로컬에는 공개키만 둔다 | scripts/lib/jira-ticket-g3-trusted-gate.mjs → §10.5에서 수정 |
| scripts/lib/jira-ticket-g3-authority-reader.mjs | S | 읽기 전용 권한·Board/Filter 해석 | scripts/lib/jira-ticket-g3-authority-reader.mjs |
| scripts/lib/jira-ticket-g3-supervised-adapter.mjs | S+L | S: 어댑터 판정 / L: 의존성 결선 | scripts/lib/jira-ticket-g3-supervised-adapter.mjs |
| scripts/lib/jira-ticket-g3-jira-connector.mjs, jira-ticket-g3-read-only-runtime.mjs, jira-ticket-runtime-entry.mjs, jira-ticket-runtime-normalization.mjs, jira-ticket-g3-file-ledger.mjs, jira-ticket-g3-ledger-recovery.mjs, jira-ticket-fake-mcp-adapter.mjs | L | 없음 (커넥터 브리지·파일 원장·복구는 클라이언트에 남는다) | scripts/lib/jira-ticket-g3-file-ledger.mjs, scripts/lib/jira-ticket-runtime-entry.mjs |
| scripts/jira-ticket-g3-read-only-runtime.mjs, scripts/jira-ticket-g3-task-pilot-dry-run.mjs | L | 없음 (로컬 파일 읽기·dry-run) | scripts/jira-ticket-g3-task-pilot-dry-run.mjs |
| scripts/lib/jira-observations.mjs, source-observation-timestamp.mjs, work-tree-view.mjs, work-state-observation-view.mjs | S | 입력 관찰값 정규화·뷰 생성 | scripts/lib/jira-observations.mjs, scripts/lib/work-tree-view.mjs |
| scripts/lib/jira-tracking-guard.mjs, scripts/jira-tracking-pre-push.mjs | L | 없음. PreToolUse·pre-push 결정적 차단은 로컬이어야 한다 (서버 조회 지연·오프라인 시 우회 위험) | scripts/lib/jira-tracking-guard.mjs, scripts/jira-tracking-pre-push.mjs |
| scripts/lib/jira-create-field-guard.mjs | L | 없음. PreToolUse 필드 검사 | scripts/lib/jira-create-field-guard.mjs |
| scripts/lib/jira-first-development-intent.mjs | L | 없음 (훅 입력 의도 감지, advisory) | scripts/lib/jira-first-development-intent.mjs |
| scripts/prompt-routing-hook.mjs, scripts/lib/routing-status.mjs, routing-prompt-source.mjs | L+S | L: UserPromptSubmit 주입 / S: 라우팅 규칙 판정 후보 | scripts/prompt-routing-hook.mjs, scripts/lib/routing-status.mjs → §10.5에서 수정 |
| scripts/prompt-preflight-hook.mjs | L | 없음 (위임 프롬프트 advisory 훅) | scripts/prompt-preflight-hook.mjs |
| scripts/lib/portfolio-briefing-snapshot.mjs, portfolio-briefing-mcp-adapter.mjs | S | F6 브리핑 정규화 (MCP 결과 수신은 클라이언트) | scripts/lib/portfolio-briefing-snapshot.mjs |
| scripts/lib/rpl-118-capability-preflight-mvp.mjs | S+L | S: 능력 판정 / L: 실제 프로브 | scripts/lib/rpl-118-capability-preflight-mvp.mjs |
| scripts/cross-runtime-codex-run.mjs, scripts/lib/cross-runtime-codex-exec.mjs, cross-runtime-codex-observe.mjs | L | 없음. 프로세스 spawn·worktree·PID 확인 | scripts/lib/cross-runtime-codex-exec.mjs |
| scripts/lib/cross-runtime-codex-runner.mjs | S+L | S: 모델 정책 게이트 (거절은 spawn 전) / L: spawn·락 | scripts/lib/cross-runtime-codex-runner.mjs |
| scripts/codex-app-server-f1.mjs, scripts/lib/app-server-live-f1.mjs | L | 없음. 실시간 App Server 관찰 | scripts/codex-app-server-f1.mjs |
| scripts/compare-pilot-observations.mjs | S | 근거 재사용 판정 (SHA 일치 여부) | scripts/compare-pilot-observations.mjs |
| scripts/lib/agent-manifest-guard.mjs, scripts/validate-agent-manifest.mjs | S | 위임 dispatch 승인 계약 판정 (fail-closed) | scripts/lib/agent-manifest-guard.mjs → §10.5에서 수정 |
| scripts/validate-capabilities.mjs, validate-result-basic.mjs, validate-truthfulness.mjs | S+L | S: 규격 판정 규칙 / L: 로컬·CI CLI 실행 | scripts/validate-truthfulness.mjs |
| scripts/ci/check-rules-snapshot-approval.mjs | S | GitHub 승인 판정 (이미 CI에서 base 브랜치 기준으로 실행됨) | scripts/ci/check-rules-snapshot-approval.mjs → §10.5에서 수정 |
| scripts/work-start.sh, scripts/codex-work-start-entry.sh | L | 없음. repo 파일 수집 엔진 | scripts/work-start.sh |
| scripts/lib/work-start-execution-state.mjs, scripts/work-start-skill-match.mjs | S | 작업 시작 상태 저장·스킬 매칭 판단 | scripts/lib/work-start-execution-state.mjs, scripts/work-start-skill-match.mjs |
| scripts/lib/context-checkpoint-state.mjs | S+L | S: 체크포인트 상태 판정·저장 / L: git 조회 (훅 5초 예산) | scripts/lib/context-checkpoint-state.mjs → §10.5에서 수정 |
| scripts/lib/context-checkpoint-claude.mjs, context-checkpoint-codex.mjs | L | 없음 (훅 어댑터) | scripts/lib/context-checkpoint-codex.mjs |
| scripts/notice.mjs | S+L | S: 활성 공지 선택 / L: 렌더·로컬 lock·dismiss | scripts/notice.mjs |
| scripts/harness-event.mjs | L | 로컬 사용 로그 기록. 서버 업로드 후 집계는 S | scripts/harness-event.mjs |
| scripts/tech-hive-publish-check.mjs, scripts/lib/tech-hive-publish-check.mjs | S+L | S: 발행 게이트 판정 / L: 초안·원본 파일 읽기 | scripts/tech-hive-publish-check.mjs |
| scripts/tech-hive-publish-ledger.mjs | S+L | S: 발행 원장 기록 / L: 로컬 DB 파일 | scripts/tech-hive-publish-ledger.mjs |
| scripts/lib/hook-failure-state.mjs, scripts/lib/user-local-state.mjs | L | 없음 (로컬 상태 물리 계층) | scripts/lib/user-local-state.mjs |
| scripts/oh-my-ai.mjs, scripts/lib/oh-my-ai-facade.mjs, oh-my-ai-config.mjs, oh-my-ai-context.mjs | L | 없음 (CLI 파사드·설정 파일·훅 연결) | scripts/oh-my-ai.mjs, scripts/lib/oh-my-ai-facade.mjs |
| scripts/lib/session-start-auto-update.mjs | L | 없음 (git fetch/merge) | scripts/lib/session-start-auto-update.mjs |
| scripts/git-identity-guard.mjs, git-identity-runtime-guard.mjs, scripts/lib/git-identity-policy.mjs | L | 없음 (git 설정·훅, mistake blocker) | scripts/git-identity-runtime-guard.mjs |
| scripts/git-work-preflight.sh, scripts/lib/git-work-preflight-tree.mjs | L | 없음 (git 읽기 점검) | scripts/lib/git-work-preflight-tree.mjs |
| scripts/render-instructions.sh, render-skill-index.mjs, check-skill-exposure-links.mjs, check-skill-source-boundary.mjs, skill-pilot-check.mjs, check-work-start-runtime-contract.mjs, cascade-check.sh, fix-plugin-install-paths.sh, scripts/lib/skill-discovery.mjs, skill-frontmatter-validation.cjs, skill-invocation-policy.cjs, yaml-dependency.mjs | L | 없음 (로컬 파일 렌더·검사) | scripts/render-instructions.sh, scripts/lib/skill-discovery.mjs |
| scripts/completion-notify-*.sh, scripts/completion-notify.py | L | 없음 (OS 알림) | scripts/completion-notify-dispatcher.sh |
| scripts/communication-term-advisory.mjs, scripts/f1-report-advisory.mjs | L | 없음 (문서 advisory 검사. 규칙 본문은 T) | scripts/f1-report-advisory.mjs |
| scripts/ci/run-all-tests.mjs, test-exclusions.txt, test-timeouts.txt, test-serial.txt, test-tail.txt | L | 없음 | scripts/ci/run-all-tests.mjs |
| scripts/test-*.mjs, test-*.sh (111개), scripts/fake-codex.mjs, scripts/fixtures/ | L | 없음. 서버 판정 테스트는 서버 측 계약 테스트로 따로 옮긴다 | scripts/test-model-policy.mjs, scripts/fixtures/git-rules-section.snapshot.md (T) |

### 10.3 경계 주의: 서버로 옮기면 안 되는 것

- **훅과 결정적 차단 (L).** `jira-tracking-guard`, `jira-create-field-guard`, `git-identity-runtime-guard`, `context-checkpoint-state`는 도구 호출 직전·직후에 돈다. 서버 왕복이 끼면 지연되고, 오프라인이면 차단이 풀린다. `context-checkpoint-state.mjs`는 훅 5초 예산을 쓴다. `git-identity-guard`는 스스로 "mistake blocker, not bypass-proof"라고 밝힌다. 서버화해도 이 한계는 없어지지 않는다.
- **secret과 서명 키.** `pending-handoff-secret-provider.mjs`(키 공급), `profiles/example/push-guard.sh`·`claude-settings*.json`(계정·경로)은 로컬에 둔다. `jira-ticket-g3-trusted-gate.mjs`의 검증 키는 서버 측 신뢰 앵커로 두고, 클라이언트에는 공개키만 둔다. 키를 기록하거나 옮기면 안 된다.
- **저장소 파일 본문.** git 조작, worktree, PID, 락, `docs/context/` 쓰기, `work-start.sh`의 repo 수집은 로컬이다. 서버에는 본문이 아니라 판정용 요약·SHA·관찰값만 보낸다. 본문까지 올리면 프라이버시와 비용이 함께 커진다.
- **클라이언트 MCP 호출.** Jira/GitHub 실제 호출은 클라이언트 세션의 커넥터가 한다. 서버는 "무엇을 호출할지"와 "결과가 승인 조건을 만족하는지"만 판단한다. 호출 결과를 서버가 직접 신뢰하면 위조 가능성이 생긴다. 관찰값에 서명이나 출처 기록을 붙여야 한다.
- **문안은 보호되지 않는다 (T).** 스킬 본문, `skill-index.json`, `instructions/`, `fixtures/git-rules-section.snapshot.md`는 세션 컨텍스트로 들어가므로 추출할 수 있다. 보호 대상은 판정 로직과 누적 데이터다.
- **승인 경계.** `scripts/ci/check-rules-snapshot-approval.mjs`와 `agent-manifest-guard.mjs`는 승인 판정이다. 서버로 옮기면 "승인 철회 전 초록 검사" 규칙(Git 원칙)을 재평가하는 경로도 같이 옮겨야 한다. 그렇지 않으면 기존 CI 게이트가 빈 껍데기가 된다.
- **로컬 상태 물리 계층.** `user-local-state.mjs`, `pending-handoff-store.mjs`는 lock 디렉터리와 atomic write에 의존한다. 서버 원장으로 교체할 땐 CAS·Claim 의미(중복 Claim 방지, revision 비교)를 그대로 보존해야 한다. 아니면 이전 버그가 되살아난다.
- **클라이언트 보고 결과의 출처.** 클라이언트가 보고한 실행 결과는 출처와 검증 수준을 붙이고, 독립 확인이 안 되면 `client_reported`로 보존한다. 서버는 이를 확인된 사실로 승격하지 않는다.
- **저장 키와 권한.** 저장 키는 서버가 검증한 주체·테넌트로 만들고, 도구마다 소유권·scope·이용 권한을 확인한다. 클라이언트가 보낸 식별자로 키를 만들지 않는다.
- **외부 작업 중복은 중앙 원장만으로 막히지 않는다 (정정).** 원장은 상태를 한 곳에 모을 뿐이다. DynamoDB 조건부 쓰기로 revision·lease 소유자·세대를 검사하고, 요청 ID와 결과를 보존한다. 결과가 불명확하면 `outcome_unknown`으로 두고 조회·대조 후에만 재개한다. 서버 장애(D5) 중에는 새 전역 Claim을 로컬에서 발급하지 않는다.

### 10.4 분류에서 확인 못 한 것 (UNKNOWN)

- (해소) CAS 구현 위치: `scripts/lib/pending-handoff-store.mjs:324`, `:393`에서 `expectedRevision`을 비교한다(Main이 직접 확인). 별도 `pending-handoff-revision-cas` lib 파일은 없다.
- `skills/kubernetes-skill/`은 외부 프로젝트 전체가 들어 있다. 문서·CI·마켓플레이스 파일이 포함돼 있어 원 출처가 맞는지 frontmatter 메타데이터만으로는 확인되지 않는다(`metadata.source` 없음).
- `scripts/validate-*.mjs` 세 개와 `scripts/f1-report-advisory.mjs`(약 1800줄)는 머리 주석만 읽었다. 규칙 본문을 정독하지 않았으므로 S/L 비율은 근사치다.
- `scripts/lib/oh-my-ai-facade.mjs`(1232줄), `scripts/lib/pending-handoff-*`의 세부 함수는 머리 주석과 import만 보고 판단했다.
- 이번 분석 범위 밖: `instructions/`, `docs/`, `Makefile`, `.github/` 워크플로. 필요하면 별도로 본다.
- 스킬 목록의 `notion-feat`는 이 레포 `skills/`에 디렉터리가 없어 분류에서 뺐다.

### 10.5 독립 검토에 따른 분류 수정 (2026-12-04)

| 기존 행 | 수정안 |
|---|---|
| `capabilities/runtime-capabilities.json` S, `f4-execution-capability` S | 공개 기능 선언과 버전은 공유 계약, 현재 호스트에서 실제로 쓸 수 있는지는 L, 여러 후보 중 선택은 S. spawn 직전 L이 재확인한다. |
| `role-usage*` S, `jira-ticket-*-preview/payload` S | 수집·파싱·민감정보 제거·미리보기·payload 생성은 L, 허용된 집계와 승인 범위 판정만 S. |
| `routing-*`, `context-checkpoint-state` S+L | L의 훅에서는 캐시와 로컬 상태만 읽는다. S는 규칙 발행과 공유 상태 동기화를 맡는다. §10.2와 §10.3의 체크포인트 설명을 이 경계로 통일한다. |
| `pending-handoff-*`, `jira-ticket-g3-trusted-gate` S | 상태 전이 규칙, 중앙 원장 쓰기, 로컬 증거 검증을 나눈다. 현재 G3 코드는 공개키로 서명을 검증한다. 검증은 소비 위치마다 가능하며 개인키 소유자와 증거 발행 주체를 따로 명시한다. [G3 검증 함수](https://github.com/ranikun-labs/oh-my-ai/blob/16f7f7c/scripts/lib/jira-ticket-g3-trusted-gate.mjs#L82) |
| `agent-manifest-guard`, CI 승인 검사, `senior`·`batch-report` 등 | CI와 런타임은 기존 집행 위치를 유지한다. 스킬 문안은 T로 남기고, 구조화한 입력·결정 규칙·출력·호출자가 정의된 부분만 S 후보로 승격한다. CI의 최종 승인을 원격 판단 응답 하나로 대체하지 않는다. |

## 11. Identity 인가 서버 설계안 (Draft)

> 상태: **설계됨 / 문서 확인 수준.** 이 절의 어떤 항목도 실행·연결로 확인하지 않았다. 내부 사실은 코드 읽기로, 외부 사실은 공식 스펙·문서 원문으로 확인했다. 구현 승인, 배포 승인이 아니다.
> 확인 날짜: 2026-12-04. 표기: `[내부 파일:줄]`은 `platform-services` 레포 기준, `[URL]`은 원문 확인, `UNKNOWN`은 미확인.

### 11.1 결론과 추천

> **독립 검토(2026-12-04) 결과:** OAuth 시범과 Identity 통합에 출시를 막는 항목 2개가 있다. Owner 시범은 고정 클라이언트 사전 등록을 우선한다.
> 조건은 §11.2(Identity 콜백)와 §11.4(클라이언트 등록)를 본다.

| 항목 | 내용 |
|---|---|
| 해결할 문제 | Claude 앱·Claude Code·Codex가 하네스 MCP 서버에 로그인하려면 Identity가 OAuth 2.1 **인가 서버(AS)** 역할을 해야 한다. 지금 Identity는 Kakao의 OAuth **클라이언트**만 한다. |
| 추천 | **Identity 앱 안에 Spring Authorization Server(SAS)를 별도 `SecurityFilterChain`으로 붙이고** (Boot 4.1 계열에선 Spring Security 7.x에 포함된 `org.springframework.security:spring-security-oauth2-authorization-server` 아티팩트, 문서 표기 7.2.0 [URL-SEC7-AS]), MCP 토큰의 서명 키·issuer·audience·refresh 저장소를 제품 토큰과 전부 분리한다. Kakao는 "사용자 신원 확인"을 맡는 상류(upstream) 로그인으로 둔다. |
| 이유 | 사용자·계정 모델과 Kakao 연동 코드가 이미 Identity에 있다. 새 배포 단위를 늘리지 않는다. SAS는 RFC 8414 메타데이터, PKCE, 등록 엔드포인트, 토큰 폐기·내성(introspection)을 공식 문서에 명시한다 [URL-SAS]. |
| 트레이드오프 | Identity 앱 장애 범위가 넓어진다(제품 로그인과 MCP 로그인이 같은 프로세스·DB 풀을 쓴다). Spring Boot 4.1 호환과 CIMD 지원은 문서로 확인하지 못했다(UNKNOWN). |
| 버리는 것 | (a) 별도 AS 앱: 운영 주체·배포·키 관리가 하나 더 생긴다. 지금 규모에선 과하다. 나중에 분리 가능하도록 AS 경계(포트·설정 프리픽스)만 분리해 둔다. (b) 외부 IdP(Auth0·Keycloak·Cognito) 위임: Kakao를 페더레이션해야 하고 벤더·데이터 위치 의존이 생긴다. (c) 직접 구현: 스펙 항목이 많아 실수 위험이 가장 크다. |
| 숨은 비용 | SAS 설정이 제품 `jwt.*`(HS256) 키와 섞이면 제품 토큰 경계가 무너진다(11.8). |

### 11.1.1 로그인 수단은 Identity 안에 숨긴다 (2026-12-04)

- 상류 로그인 수단은 카카오에 한정하지 않는다. 구글·네이버·자체(아이디·비밀번호) 로그인도 Identity 안에서 추가한다.
- Claude·Codex·MCP 판단 서버는 Identity가 발급한 MCP 토큰만 본다. 로그인 수단을 추가해도 MCP 서버·람다·DynamoDB·클라이언트 설정은 바뀌지 않는다.
- 한 사람이 여러 수단으로 로그인하면 계정이 갈라져 DynamoDB의 사용자 칸(`USER#<sub>`)이 둘이 될 수 있다. 계정 하나에 수단 여러 개를 연결하는 규칙을 둔다.
- 이메일이 같다는 이유만으로 자동 병합하지 않는다(계정 탈취 위험). 로그인한 상태에서 사용자가 직접 수단을 추가 연결한다.
- 이번에 코드로 확인한 상류 경로는 카카오뿐이다. 다른 수단의 존재 여부는 확인 못 함(UNKNOWN).
- 기존 제품 로그인을 풀지 않는다는 조건(§11.2)은 모든 수단에 같다.

### 11.2 엔드포인트와 제공 주체

| 엔드포인트 | 제공 | 비고 |
|---|---|---|
| `GET /.well-known/oauth-protected-resource[/mcp]` (PRM, RFC 9728) | **MCP 서버** | `authorization_servers`에 Identity 주소 1개. MCP 스펙이 MUST로 요구 [URL-MCP-AUTH] |
| `GET /.well-known/oauth-authorization-server` (RFC 8414) | **Identity(AS)** | 클라이언트 탐색 순서는 스펙이 정한 대로 (아래 표 아래 참고) [URL-MCP-AUTH] |
| `GET /.well-known/openid-configuration` (OIDC Discovery) | **Identity(AS)** | 위와 같은 메타데이터를 같이 노출. 스펙이 둘 다 시도하도록 요구 [URL-MCP-AUTH] |
| `GET /oauth/jwks` (JWKS) | **Identity(AS)** | 공개키만. `kid` 기반 다중 키 (11.11) |
| `GET /oauth/authorize` | **Identity(AS)** | 클라이언트 검증 → Kakao 로그인으로 우회 → 인가 코드 발급 |
| `POST /oauth/token` | **Identity(AS)** | `authorization_code`, `refresh_token` 두 grant만 허용. client credentials 불가 [URL-CLAUDE-AUTH] |
| `POST /oauth/register` (DCR, RFC 7591) | **Identity(AS)** | 출시 단계 등록 후보 (11.4, 시범은 사전 등록). 속도 제한 필수 |
| 클라이언트 메타데이터 문서 (CIMD) | **클라이언트가 호스팅**, Identity는 **fetch** | 목표 등록 방식 (11.4) |
| `/mcp` (Streamable HTTP) | **MCP 서버** | 토큰 검증은 JWKS로 로컬에서. Identity 호출 없음 |

MCP 서버 탐색 순서 요약(스펙 MUST): 401의 `WWW-Authenticate: Bearer resource_metadata="..."`를 먼저 쓰고, 없으면 `/.well-known/oauth-protected-resource/<mcp-path>` → `/.well-known/oauth-protected-resource` 순서로 조회한다 [URL-MCP-AUTH][URL-RFC9728].
Authorization Server 메타데이터는 issuer에 path가 없으면 `oauth-authorization-server` → `openid-configuration` 순서다 [URL-MCP-AUTH].
Claude는 PRM의 `authorization_servers` 중 **첫 항목만** 쓴다 [URL-CLAUDE-AUTH].

#### 흐름 (시퀀스 텍스트)

1. 클라이언트 → MCP `/mcp` (토큰 없음) → 401 + `WWW-Authenticate: Bearer resource_metadata=".../.well-known/oauth-protected-resource/mcp"`
2. 클라이언트 → PRM 조회 → `authorization_servers=[Identity]` 확인
3. 클라이언트 → Identity AS 메타데이터 조회 → `authorization_endpoint`, `token_endpoint`, `jwks_uri`, `registration_endpoint`(DCR일 때) 확인
4. 클라이언트 → (CIMD면 `client_id` URL을 Identity가 fetch / DCR이면 `POST /oauth/register`로 등록)
5. 클라이언트 → 브라우저 → `GET /oauth/authorize?response_type=code&client_id&redirect_uri&code_challenge&code_challenge_method=S256&resource=<MCP URI>&state&scope`
6. Identity: client·redirect_uri·PKCE·resource 검증 실패 시 **리다이렉트하지 않고** 오류 페이지 표시 (11.12 오픈 리다이렉트)
7. Identity: 승인 요청 전체를 Redis에 저장(키 `mcp:authreq:<id>`, TTL 5분 — 기존 `oauth.state.ttl` 기본 5m과 맞춤 [내부 OAuthAuthorizationService.java:87-89])
8. Identity 로그인 세션 없음 → Kakao로 우회. 기존 `OAuthAuthorizationService.startAuthorization`를 재사용해 Kakao state·redirect를 만든다 [내부 OAuthAuthorizationService.java:49-79]. `returnTo`는 `/oauth/authorize/resume?req=<id>` 같은 상대 경로만 쓴다 [내부 ReturnToValidator.java:31-37]
9. Kakao → 기존 Kakao 콜백 → Identity가 계정을 확인하고(기존 로직) 인증 결과를 기록
10. Identity: 인가 코드 발급(32바이트 난수, Redis `GETDEL` 1회 사용, TTL 60초, 코드에 client_id·redirect_uri·code_challenge·resource·account_id 바인딩)
11. Identity → `redirect_uri?code=...&state=<클라이언트 state>&iss=<AS issuer>` (iss는 RFC 9207 — 11.8, 11.12)
12. 클라이언트 → `POST /oauth/token` (`code`, `code_verifier`, `redirect_uri`, `client_id`, `resource`) → access token(aud=resource) + refresh token(family 발급)
13. 클라이언트 → `/mcp` `Authorization: Bearer ...` → MCP 서버가 JWKS로 서명·iss·aud·만료 검증

Kakao는 **신원 확인 1회**만 맡는다. 토큰 발급·갱신은 Kakao를 호출하지 않는다. 그래서 Kakao 장애는 신규 로그인만 막는다(11.9).

#### Kakao 콜백 재사용 인수 조건 (검토 2026-12-04, 출시 차단)

- 기존 Kakao 콜백을 재사용하려면 상류 신원 확인과 제품 세션·제품 토큰 발급을 분리해야 한다. 현 경로(`OAuthLoginService`)는 state 소비·계정 확인·CRM 조건 확인 뒤 제품 토큰을 발급하고, 제품 refresh는 기존 계정 세션을 교체한다. [OAuthLoginService](https://github.com/ranikun-labs/platform-services/blob/44dd4d7/platform-core/identity/src/main/java/com/ranikunlabs/platform/identity/application/oauth/OAuthLoginService.java#L44)
- AS 브라우저 세션과 원래 인가 요청(`mcp:authreq:<id>`)을 묶는다. Kakao 콜백은 이 결합이 맞을 때만 인가 결과로 이어진다.
- 인가 요청은 동의·거부 뒤 한 번만 소비한다.
- 인수 조건: MCP 로그인 전후로 기존 제품 refresh 토큰이 계속 유효해야 한다.

### 11.3 PKCE

| 항목 | 결정 | 근거 |
|---|---|---|
| 방식 | `S256`만 허용. `plain`은 요청 자체를 `invalid_request`로 거부 | MCP는 S256 사용을 MUST로 정함 [URL-MCP-AUTH] |
| 필수 여부 | 모든 `/oauth/authorize`에 `code_challenge` 필수 | Claude도 모든 요청에 S256을 보냄 [URL-CLAUDE-AUTH] |
| 메타데이터 | `code_challenge_methods_supported: ["S256"]` 광고 | 광고가 없으면 MCP 클라이언트가 진행을 거부한다 [URL-MCP-AUTH] |
| 검증 | 토큰 요청에서 `SHA256(code_verifier)`를 저장된 challenge와 비교, 불일치 시 `invalid_grant` | OAuth 2.1 표준 |
| Kakao 구간 | Kakao는 PKCE 미지원 — `supportsPkce=false` [내부 KakaoOAuthProviderAdapter.java:41-43]. Kakao 구간은 서버 저장 state(GETDEL)로만 보호 [내부 RedisOAuthStateStore.java:43] | 클라이언트 구간(Claude/Codex↔Identity)과 Kakao 구간을 분리해서 본다 |

### 11.4 클라이언트 등록: CIMD 우선, DCR은 출시 단계 후보

| 방식 | 스펙 | 추천 | 이유 |
|---|---|---|---|
| CIMD (Client ID Metadata Document) | MCP SHOULD [URL-MCP-AUTH][URL-CIMD] | **목표** | 등록 호출이 없다. 클라이언트 수가 늘어도 AS에 레코드가 쌓이지 않는다. Claude는 "고객 수가 많으면 CIMD를 권장"한다고 명시 [URL-CLAUDE-AUTH] |
| DCR (RFC 7591) | MCP MAY [URL-MCP-AUTH] | **출시 단계 후보** (시범은 사전 등록) | SAS 1.5.x 문서에 OIDC 등록 엔드포인트가 있다고 명시 [URL-SAS]. CIMD 지원은 문서에서 확인하지 못했다(UNKNOWN). |

- 시범과 출시를 나눈다 (검토 2026-12-04, 출시 차단):
  - 시범(Owner 1인): **고정 클라이언트를 사전 등록**한다. Spring DCR 예제는 `client.create` 초기 액세스 토큰을 요구한다. 공개 클라이언트 PKCE 가이드는 기본 경로에서 refresh token을 발급하지 않는다고 명시한다. 대상 Boot 버전의 실제 동작은 미확인이다 [URL-SAS-DCR][URL-SAS-PKCE].
  - 완료 조건은 둘로 나눈다: (a) 최초 로그인 후 툴 호출, (b) 액세스 토큰 만료 뒤 갱신과 재조회. 둘 다 통과해야 시범 완료다.
  - 출시(고객이 URL만 입력): CIMD 또는 실제로 지원되는 DCR 등록 정책을 검증한 뒤 연다.
- 조건부 선택: Claude는 AS 메타데이터가 `client_id_metadata_document_supported: true`와 `token_endpoint_auth_methods_supported`의 `none`을 **둘 다** 광고할 때만 CIMD를 쓰고, 아니면 DCR로 간다 [URL-CLAUDE-AUTH]. Codex도 같은 두 값을 보고 CIMD를 고른다 [URL-CODEX-MCP]. 따라서 CIMD를 광고하지 않으면 두 클라이언트 모두 DCR로 간다.
- 권장 순서: (1) 시범은 사전 등록으로 연다. DCR은 출시 전에 정책을 검증하고 등록 속도 제한을 건다. (2) SAS가 CIMD를 지원하는지 확인한다. 미지원이면 CIMD fetch를 자체 구현한다.
- 자체 CIMD fetch의 위험(SSRF): 공개 URL을 서버가 가져오므로 (a) `https`만, (b) 사설·루프백·링크로컬 IP 차단(DNS 재해석 포함), (c) 타임아웃·응답 크기 제한, (d) `client_id`와 문서 내 `client_id` 일치 검사(스펙 MUST) [URL-MCP-AUTH], (e) 초기에는 허용 호스트 목록으로 제한(Claude 문서 URL, Codex용 `chatgpt.com/oauth/codex/...`)을 둔다.

### 11.5 허용 redirect_uri 정책

| 클라이언트 | redirect_uri | 확인 상태 |
|---|---|---|
| Claude 앱·웹·데스크톱 | `https://claude.ai/api/mcp/auth_callback` (정확히 일치) | **확인됨** [URL-CLAUDE-AUTH] |
| Claude Code | `http://localhost/callback`, `http://127.0.0.1/callback`을 자기 CIMD에 선언. 포트는 세션마다 달라지므로 **포트를 무시하고** 호스트·경로만 맞춘다 (RFC 8252 §7.3) | **확인됨** [URL-CLAUDE-AUTH][URL-RFC8252] |
| Codex | issuer-bound 응답을 지원하면 공유 `/callback`, 아니면 서버별 `http://127.0.0.1/callback/<callback_id>`. 포트는 로그인 때 고른 값을 넣는다. `callback_id`는 MCP 서버 URL에서 파생. 경로는 **정확히** 맞춘다 (`/callback/` 접두 매칭 금지) | 경로 규칙 **확인됨** [URL-CODEX-MCP]. issuer-bound 지원 여부는 Codex 측 확인 필요 |
| Codex 공유 CIMD | `http://127.0.0.1/callback`, `http://localhost/callback` 두 개를 선언 ([공유 CIMD](https://chatgpt.com/oauth/codex/client.json)) | **확인됨** (검토 2026-12-04) |
| Codex 사용자 지정 `mcp_oauth_callback_url` | 사용자 설정값 (예: `https://<host>/callback`) | UNKNOWN — 정책 밖. 기본 거부하고 필요 시 Owner 승인 후 한 개씩 추가 |
| 그 외 | 전부 거부 | — |

정책: (1) 문자열 **정확 일치**(호스트·경로·스킴). 접두·와일드카드 금지. (2) 루프백만 포트 무시. `localhost`와 `127.0.0.1`은 별개로 등록한다. (3) `http`는 루프백 호스트에만 허용. (4) 프래그먼트·userinfo가 있으면 거부. (5) 등록(CIMD/DCR) 문서에 없는 URI는 그 클라이언트에서 거부.
동의 화면: Claude 문서는 AS 동의 화면에 redirect_uri 호스트를 분명히 보이라고 요구한다 [URL-CLAUDE-AUTH]. MCP 스펙도 루프백 리다이렉트 위험 경고를 권장한다 [URL-MCP-AUTH].

### 11.6 resource indicator (RFC 8707)

- `resource` 파라미터: `/oauth/authorize`와 `/oauth/token` **둘 다 필수**. 없으면 `invalid_request` [URL-MCP-AUTH]. 값은 절대 URI, 프래그먼트 없음 [URL-RFC8707].
- 정규형: `https://<host>/mcp`(트레일링 슬래시 없이 — 스펙이 일관성을 권장) [URL-MCP-AUTH]. 스킴·호스트는 소문자로 정규화.
- 허용 목록: 설정에 정확한 URI 목록만 둔다. MVP는 1개(MCP 엔드포인트). 목록에 없으면 `invalid_target` [URL-RFC8707].
- 발급: access token의 `aud`에 `resource` 값을 정확히 넣는다. 여러 resource를 한 토큰에 넣지 않는다.
- 갱신: refresh 요청에도 `resource`를 받아 같은 값인지 확인한다(다르면 거부). 원래 family의 resource와 다르면 `invalid_target`.
- 위험: `resource` 생략을 허용하면 MCP 서버 aud 검사가 우회될 수 있다. 생략은 거부한다.

### 11.7 Protected Resource Metadata (RFC 9728)와 MCP 서버 쪽 검증

PRM 문서(MCP 서버가 제공):

```json
{
  "resource": "https://<host>/mcp",
  "authorization_servers": ["https://<identity-host>"],
  "scopes_supported": ["mcp:tools"],
  "bearer_methods_supported": ["header"]
}
```

- `resource` 값은 **사용자가 커넥터에 입력한 URL과 정확히 일치**해야 한다 [URL-RFC9728][URL-CLAUDE-AUTH]. 그래서 입력 URL을 정규형으로 바꾸면 안 된다. 커넥터 URL 정책(트레일링 슬래시 등)은 11.14 UNKNOWN U12으로 남긴다.
- 401 응답: `WWW-Authenticate: Bearer resource_metadata="https://<host>/.well-known/oauth-protected-resource/mcp", scope="mcp:tools"`. 스펙은 scope를 권장한다 [URL-MCP-AUTH].

MCP 서버 쪽 검증 (스펙 원문 인용, [URL-MCP-AUTH] Token Handling / Security):

> "MCP servers **MUST** validate that access tokens were issued specifically for them as the intended audience"
> "MCP servers **MUST NOT** accept or transit any other tokens."
> "The MCP server **MUST NOT** pass through the token it received from the MCP client."

검증 순서: (1) 서명 — JWKS의 `kid`로 공개키 선택, 알고리즘 허용 목록(예: `RS256`/`ES256`만, `none`·HS256 거부). (2) `iss`가 Identity AS issuer와 같은지. (3) `aud`가 **자기 resource URI와 정확히 같은지**. (4) `exp`/`nbf`(시계 오차 60초 이내). (5) `scope`로 도구별 권한 판단. (6) 미인증·무효 토큰(서명·iss·aud·exp 실패)은 401(+ `WWW-Authenticate: Bearer error="invalid_token"`) [URL-MCP-AUTH]. (7) 유효한 토큰이지만 도구에 필요한 scope가 없으면 403 `insufficient_scope`로 답한다. 401과 구분해야 클라이언트가 재로그인이 아니라 추가 동의를 요청한다. (8) timeout·429·503은 401로 바꾸지 않는다. 클라이언트가 로그인을 처음부터 다시 시작하지 않도록 재시도 가능한 응답으로 둔다.
- 토큰 passthrough 금지: MCP 서버가 Jira·GitHub 같은 하류 API를 호출할 때 받은 토큰을 그대로 넘기지 않는다. 하류 호출은 서버가 따로 가진 자격증명을 쓴다 [URL-MCP-AUTH].

### 11.8 기존 제품 토큰과 MCP 토큰 분리

현재 제품 토큰의 실제 상태 (내부 확인):

| 항목 | 현재 값 | 근거 |
|---|---|---|
| 서명 | HMAC 대칭키(`signWith(secretKey)`). 실제 알고리즘은 배포 설정에 의존하며, 코드에서 HS256 고정은 단정하기 어렵다. 문자열 설정에서 생성 | `identity/.../adapter/token/JwtTokenProvider.java:40`, `IdentityJwtProperties.java:12` |
| 액세스 토큰 클레임 | `sub`, `organizationId`, `role`, `publicId`, `iat`, `exp`. **`iss`·`aud` 없음** | `JwtTokenProvider.java:47-58` |
| 리프레시 토큰 | `sub`, `jti`(난수), `iat`, `exp`. `aud` 없음 | `JwtTokenProvider.java:61-70` |
| 검증 | 서명 + UUID 클레임 형식만 확인. `iss`·`aud` 검사 없음 | `JwtTokenProvider.java:98-109`, `IdentityBearerAuthenticationFilter.java:45` |
| Gateway 검증 | **같은 대칭키**로 서명만 확인. `iss`·`aud` 검사 없음 | `gateway-app/.../filter/JwtVerifier.kt:18-20`, `GatewayConfig.kt:14` |
| 키 최소 길이 | Gateway는 32바이트 이상 요구 | `GatewayJwtKeyFactory.kt:24` |

이 상태에서 MCP 토큰을 같은 키로 발급하면 **Gateway와 Identity가 MCP 토큰을 제품 토큰으로 받아들인다.** 그러므로 분리는 필수다.

설계 규칙:

| 구분 | 제품 토큰 (기존) | MCP 토큰 (신규) |
|---|---|---|
| 발급자 | Identity 제품 경로 | Identity AS (`/oauth`) |
| iss | 없음 (유지) | 단일 공개 HTTPS issuer 하나. discovery 문서, authorize 응답의 `iss`, 토큰의 `iss`가 모두 같은 값이다. URN 후보는 철회 |
| aud | 없음 (유지) | MCP resource URI (예: `https://<host>/mcp`) |
| 서명 키 | 공유 HMAC 키(알고리즘은 배포 설정 의존) | **비대칭 키 전용**(RS256 또는 ES256), 개인키는 AS만 보유 |
| 검증 주체 | Gateway·Identity (같은 대칭키 보유) | MCP 서버는 **공개키(JWKS)만** 보유 |
| 저장소 | `refresh_token` 테이블 (계정당 1행) | 별도 테이블 `mcp_refresh_family` / `mcp_refresh_token` |
| 폐기 목록 | Redis `blacklist:<원문 토큰>` | 별도 prefix `mcp:revoked:jti:<jti>` (Gateway 키와 섞지 않음) |
| 검증 실패 시 | 기존 로직 | 다른 발급자 토큰은 MCP 서버에서 거부 |

- 선례: Finance reference 토큰은 이미 별도 키·issuer·audience를 쓴다 [내부 FinanceReferenceJwtAccessTokenIssuer.java:25,38-39][내부 FinanceReferenceProfileGuard.kt:20-21]. MCP도 같은 패턴을 따른다.
- 금지 사항: (1) MCP 토큰으로 `/api/v1/auth/**`나 제품 API 호출 허용 금지. (2) 제품 공유 HMAC 키를 MCP 서명에 재사용 금지. (3) Gateway가 MCP 토큰을 통과시키도록 설정 변경 금지 — MCP 토큰은 Gateway 키로 검증되지 않으므로 Gateway에서 거부되는 것이 정상이다.
- Kakao 콜백 재사용 인수 조건(11.2): 콜백이 제품 토큰을 발급하거나 제품 세션을 교체하면 안 된다. MCP 로그인 전후로 기존 제품 refresh가 계속 유효해야 한다.
- 장기 과제(범위 밖): 제품 토큰에도 `aud`를 넣으면 혼동이 줄어든다. 하지만 기존 클라이언트와 Gateway 변경이 필요하므로 이번 설계에 넣지 않는다(숨은 비용: 제품 토큰 마이그레이션 기간 동안 두 형식이 공존).

### 11.9 장애 처리

| 장애 | MCP 서버 동작 | Identity/AS 동작 | 근거·비고 |
|---|---|---|---|
| AS 다운 | 캐시된 JWKS로 **만료 전 토큰을 계속 검증** | 신규 로그인·갱신만 실패 | 토큰 검증에 AS 호출이 없다. JWKS는 `Cache-Control` 존중, 최대 캐시 시간 설정(UNKNOWN 값) |
| JWKS 캐시 만료 + AS 다운 | 마지막으로 성공한 JWKS를 **최대 stale 시간까지만** 유지 (fail-closed 아님, 값은 U10) | — | 알 수 없는 `kid`가 와도 JWKS 재조회는 **1회·속도 제한** 후 실패 처리 (무한 재조회 방지) |
| Redis 다운 (AS state·code) | — | 로그인·코드 교환 실패 (fail-closed) | `RedisOAuthStateStore`가 `OAuthStateStoreUnavailableException`으로 바꿈 [내부 RedisOAuthStateStore.java:33-37] |
| Redis 다운 (폐기 목록) | 폐기 확인 불가 → **정책 결정 필요** | — | Gateway의 blacklist 조회가 Redis 실패 시 어떻게 되는지 확인하지 못함 [내부 JwtGlobalFilter.kt:96-116] (UNKNOWN). MCP는 기본 fail-closed를 추천 |
| Kakao 다운 | 영향 없음 | 신규 로그인 실패, 기존 refresh는 계속 동작 (Kakao 미호출) | 11.2 흐름 8-9 |
| 액세스 토큰 폐기(즉시) | 폐기 목록 조회 시 거부 | 가능 | JWT는 로컬 검증이므로 TTL을 짧게(10~15분 권장, 값은 Owner 결정) |

### 11.10 Refresh token 회전과 재사용 탐지

- 회전 필수: public client는 refresh token을 회전해야 한다(MUST) [URL-MCP-AUTH]. 갱신 때마다 새 refresh를 발급하고 이전 값은 `used`로 표시한다.
- family: 최초 발급 때 `family_id`를 만든다. 모든 회전이 같은 family를 잇는다.
- 재사용 탐지: `used` 표시된 토큰이 다시 오면 **그 family만 폐기**하고 `invalid_grant`를 반환한다. 해당 연결만 재로그인시키고 다른 family와 제품 세션은 건드리지 않는다. Claude는 무효 refresh에 `invalid_grant`를 기대한다 [URL-CLAUDE-AUTH].
- 현재 제품 경로의 한계: 계정당 refresh 1행이고 회전 시 값을 **덮어쓴다**. 옛 토큰은 조회가 안 될 뿐이고 family 개념이 없어 탐지·일괄 폐기가 불가능하다 [내부 TokenSessionJpaAdapter.java:37-41, 51-57]. 또 **로그인 때마다 계정의 모든 세션을 교체**한다 [내부 AuthTokenIssuanceService.java:24, 35-39]. MCP를 제품 테이블에 넣으면 Claude 로그인이 앱 세션을 끊는다. 그래서 MCP는 별도 테이블을 쓴다.
- 토큰 저장: MCP refresh는 **해시(SHA-256) 저장**. 제품 경로는 조회가 원문 값으로 이뤄져 원문 저장으로 보인다 [내부 TokenSessionJpaAdapter.java:46-47] — 이 기존 방식은 이번 범위 밖이며 별도 점검 대상으로 남긴다.
- 숨은 비용: family 테이블 증가와 정리 배치가 필요하다. 만료된 family는 TTL 삭제.
- 동시 사용: 클라이언트는 refresh 갱신 주체를 하나로 둔다(단일 갱신). 서버는 회전(조회·`used` 표시·새 토큰 발급)을 원자적으로 처리한다. 두 프로세스가 같은 refresh를 동시에 쓰거나 갱신 응답을 잃으면 정상 사용자도 재사용 탐지에 걸릴 수 있다. 이 경우를 합격 기준(U4)에 넣는다.
- 결제 상태 변경(권한 반영): 결제 이벤트는 서명을 검증하고 이벤트 ID로 중복을 제거한다. 역순으로 도착한 이벤트는 공급자 상태와 대조한다. 토큰에 실린 플랜 값은 해지·환불 뒤에도 만료까지 남으므로 권한 반영 기한(SLA)을 정한다(값은 Owner 결정).

### 11.11 키 교체

| 항목 | 설계 |
|---|---|
| 키 형식 | 비대칭(RS256 또는 ES256). 알고리즘은 구현 전 SAS 기본값과 MCP 서버 검증 라이브러리 지원 확인 (UNKNOWN) |
| JWKS | 여러 키 동시 노출. 각 키에 `kid`. 토큰 헤더의 `kid`로 선택 |
| 평시 교체 | (1) 새 키 생성·JWKS 추가 → (2) 새 키로 서명 시작 → (3) 옛 키는 **겹침 기간** 동안 JWKS 유지 → (4) 겹침 기간 = 최대 access TTL + JWKS 캐시 시간 + 시계 오차 여유 → (5) 옛 키 제거 |
| 긴급 폐기 | JWKS에서 즉시 제거 → 해당 키로 서명된 모든 토큰은 MCP 서버에서 즉시 실패. 해당 키로 발급된 refresh family 일괄 폐기 |
| 개인키 보관 | AS 런타임 시크릿 저장소(환경변수 또는 KMS, 선택은 UNKNOWN). 레포·로그·응답에 노출 금지 |
| 주의 | JWKS 캐시가 길면 긴급 폐기가 늦어진다. 긴급 폐기 때는 MCP 서버 캐시 강제 무효화 경로가 필요하다 (숨은 비용: 운영 절차 추가) |

정기 교체와 긴급 교체를 나눈다.
- 정기 교체: 새 공개키 배포 → 검증기 캐시 전파 확인 → 새 키로 서명 시작 → 옛 키 제거(위 평시 교체 순서).
- 긴급 교체: 유출 `kid`를 검증기에서 차단하고, 차단이 실제로 적용된 시각을 기록한다.
- 유출 키 거부 전파 기한: 긴급 차단 후 모든 검증기가 거부할 때까지의 기한을 정한다. 기한은 JWKS 최대 stale 시간 이내로 둔다(값은 U10).
- 알 수 없는 `kid` 재조회 제한: 재조회 간격을 두고 실패 처리한다. 간격 값은 U10과 함께 정한다.
- JWKS 최대 stale 시간: AS 장애 때 캐시된 JWKS로 검증하는 상한이다. 값은 Owner 결정(U10).

### 11.12 보안 위험 상위 목록

| # | 위험 | 대응 |
|---|---|---|
| 1 | 오픈 리다이렉트 (`/oauth/authorize`가 미등록 `redirect_uri`로 보냄) | 정확 일치, 실패 시 리다이렉트 없이 오류 페이지 (11.5) |
| 2 | mix-up (여러 AS 사이에서 코드가 바뀜) | 응답에 `iss` 포함(RFC 9207 원문 확인, 이번 검토. Codex의 issuer 응답 지원 여부는 `authorization_response_iss_parameter_supported` 언급 [URL-CODEX-MCP]으로 확인 필요). 클라이언트별 코드 바인딩 |
| 3 | audience 혼동 (다른 resource용 토큰을 MCP가 수락) | `aud` 정확 검사, 발급 시 resource 허용 목록 (11.6, 11.7) |
| 4 | 토큰 passthrough (MCP가 받은 토큰을 하류 API에 전달) | 금지 규칙, 하류는 별도 자격증명 (11.7) |
| 5 | 제품 토큰과 MCP 토큰 혼용 (같은 키) | 키·iss·aud·저장소 분리 (11.8) |
| 6 | CSRF / state 재사용 (Kakao 콜백) | Redis GETDEL 1회 사용 state [내부 RedisOAuthStateStore.java:43]. 클라이언트 `state`는 그대로 되돌려주고 AS가 해석하지 않음 |
| 7 | 인가 코드 재사용·가로채기 | 1회 사용(GETDEL), TTL 60초, PKCE 필수 |
| 8 | DCR 등록 폭주 | 속도 제한, 미사용 클라이언트 정리 |
| 9 | CIMD fetch SSRF | 11.4 (a)~(e) |
| 10 | Origin 미검증 (DNS rebinding) | MCP 전송 스펙이 Origin 검증을 요구하고 실패 시 403 [URL-MCP-TRANSPORT] (background 문서 §4 인용) |
| 11 | 루프백 리다이렉트 가장 (같은 머신의 다른 프로세스가 코드를 받음) | PKCE 필수로 코드 단독 사용 불가. 동의 화면에 호스트 표시 [URL-CLAUDE-AUTH] |
| 12 | 로그 누출 (토큰·code·refresh 원문) | 로그에 `jti` 또는 해시만. `IdentityJwtProperties.toString()`의 REDACTED 패턴 유지 [내부 IdentityJwtProperties.java:17-21] |

### 11.13 "설계됨"과 "동작 확인됨"

| 구분 | 이번 범위 상태 |
|---|---|
| 설계됨 | 11.1~11.12, 11.17 전부 |
| 문서 확인됨 | 외부 스펙 인용 항목 (MCP 인가, Claude 커넥터 문서, Codex MCP 문서, RFC 8707·9728·8252 본문, SAS 1.5.8 기능 목록) |
| 코드 읽기로 확인됨 | 11.8 표의 내부 사실, 11.9·11.10의 현재 제품 경로 동작 |
| **동작 확인됨** | **없음.** 실제 AS 기동, 토큰 발급, Claude 또는 Codex 연결, MCP 검증 어느 것도 실행하지 않았다 |

### 11.14 확인 못 한 것 (UNKNOWN)

검토 결과(2026-12-04)에 따라 아래 구분 표를 앞에 둔다. 항목 본문은 그대로 둔다.

| 분류 | 해당 항목 | 의미 |
|---|---|---|
| 이번 검토에서 해소 | U5, U6, U14 | RFC 9207 원문, Codex 공유 CIMD의 두 URI, 제품 refresh 원문 저장을 확인했다 |
| OAuth 시범 전 | U1·U3·U13, U10 일부 | 고정 클라이언트 시범의 선행 조건. U10은 시범용 TTL만 정한다 |
| 클라이언트별 출시 전 | U2·U7·U12·U15 | 사전 등록 시범에는 선행 조건이 아니다. URL만으로 온보딩한다고 약속할 때 필요하다 |
| 상태 쓰기·유료 출시 전 | U4·U10·U11 | 쓰기·결제 기능의 합격 기준 |
| 결정을 막지 않음 | U8 | 시범의 차단 요건이 아니다 |
| 함수 URL 확정 전 (§6 범위) | U9 | 이 절의 결정과 무관한 §6 항목 |

| # | 항목 | 확인 방법 |
|---|---|---|
| U1 | ~~SAS 1.5.8의 Boot 4.1.1 호환~~ → 부분 해소: Spring Security 7.2 문서에 AS 아티팩트·OAuth2 Client Registration 엔드포인트(DCR)가 있다 [URL-SEC7-AS]. Boot 4.1.1이 관리하는 정확한 Security 버전과 실제 기동은 미확인 | `platform-core` 의존성 트리, 샘플 기동 |
| U2 | Spring Security 7.2 AS의 CIMD(`client_id_metadata_document_supported`) 지원 여부 — 프로토콜 엔드포인트 문서에서 찾지 못함 | 소스·이슈 확인 |
| U3 | SAS의 RFC 8707 `resource` 처리 (없으면 자체 구현) | 샘플 확인 |
| U4 | 실제 채택 버전(Boot 4.1.1이 관리하는 Security 버전)의 refresh 재사용 탐지 기본 동작 (1.5.8 표기에서 정정) | 소스 확인 |
| U5 | RFC 9207(`iss` 응답 파라미터) 본문 | RFC 9207 원문 fetch (이번엔 시도하지 않음) |
| U6 | Codex 공유 CIMD의 정확한 redirect_uri 목록 | 해소: `http://127.0.0.1/callback`, `http://localhost/callback` 확인 |
| U7 | Codex `mcp_oauth_callback_url` 사용자 지정 시 허용 정책 | Owner 결정 |
| U8 | Gateway의 Redis 장애 시 blacklist 처리 동작 | `JwtGlobalFilter.kt` 오류 경로 읽기 |
| U9 | Gateway·MCP 경로 사이 HTTP 응답 시간 제한 | 게이트웨이 설정 |
| U10 | 액세스 토큰 TTL, JWKS 캐시 시간, 코드 TTL의 최종 값 | Owner 결정 + 부하 기준 |
| U11 | 개인키 보관 방식(환경변수 vs KMS) | 인프라 결정 |
| U12 | PRM의 커넥터 URL 정규형(트레일링 슬래시 등) 처리 | Claude 커넥터 등록 실험 |
| U13 | Kakao 기존 콜백 경로와 Identity 로그인 세션 방식(SAS 전용 체인의 세션 정책) | 기존 콜백 컨트롤러 읽기 + 설계 |
| U14 | 제품 경로 refresh 원문 저장 여부 (RefreshTokenEntity 컬럼 확인 필요) | 엔티티·DDL 확인 |
| U15 | Claude Code가 CIMD에 선언하는 URI 목록의 최신 값 | 원문 `https://claude.ai/oauth/claude-code-client-metadata` fetch (이번엔 미시도) |

UNKNOWN 합계: 15개.

### 11.15 확인에 쓴 외부 출처

- [URL-MCP-AUTH] https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization.md
- [URL-MCP-TRANSPORT] https://modelcontextprotocol.io/specification/2025-11-25/basic/transports.md (background 문서 §4 인용)
- [URL-CLAUDE-AUTH] https://claude.com/docs/connectors/building/authentication.md
- [URL-CODEX-MCP] https://developers.openai.com/codex/mcp.md
- [URL-SAS] https://docs.spring.io/spring-authorization-server/reference/ (1.5.8 표시 페이지, 기능 목록)
- [URL-SEC7-AS] https://docs.spring.io/spring-security/reference/servlet/oauth2/authorization-server/getting-started.html , .../protocol-endpoints.html (7.2.0, Main 세션이 curl로 확인)
- [URL-SEC7-PRM] https://docs.spring.io/spring-security/reference/servlet/oauth2/resource-server/protected-resource-metadata.html (`ProtectedResourceMetadataConfigurer`, Main 세션 확인)
- [URL-RFC8707] https://www.rfc-editor.org/rfc/rfc8707.txt
- [URL-RFC9728] https://www.rfc-editor.org/rfc/rfc9728.txt
- [URL-RFC8252] https://www.rfc-editor.org/rfc/rfc8252.txt
- [URL-CIMD] https://datatracker.ietf.org/doc/draft-ietf-oauth-client-id-metadata-document/ (Active Internet-Draft, 만료 2027-05-06 표기)
- [URL-SAS-DCR] https://docs.spring.io/spring-authorization-server/reference/guides/how-to-dynamic-client-registration.html (DCR 예제, `client.create` 초기 액세스 토큰 요구)
- [URL-SAS-PKCE] https://docs.spring.io/spring-authorization-server/reference/guides/how-to-pkce.html (공개 클라이언트 PKCE, 기본 경로의 refresh token 미발급)
- [URL-RFC9207] https://www.rfc-editor.org/rfc/rfc9207 (authorization response의 `iss`)
- [URL-CODEX-CIMD] https://chatgpt.com/oauth/codex/client.json (Codex 공유 CIMD, redirect URI 두 개)

### 11.16 내부 출처 (파일:줄)

- 모두 `platform-services` 기준. 본문 각 표에 파일:줄을 인라인으로 적었다.
- Identity: `platform-core/identity/src/main/java/com/ranikunlabs/platform/identity/` 아래 `adapter/token/JwtTokenProvider.java`, `application/AuthTokenIssuanceService.java`, `adapter/persistence/TokenSessionJpaAdapter.java`, `adapter/redis/RedisOAuthStateStore.java`, `application/oauth/OAuthAuthorizationService.java`, `application/oauth/OAuthLoginService.java`
- Gateway: `gateway-app/src/main/kotlin/com/ranikunlabs/platform/gateway/` 아래 `filter/JwtVerifier.kt`, `filter/JwtGlobalFilter.kt`, `config/GatewayConfig.kt`
- 빌드: `platform-core/identity/build.gradle.kts:21-29`, `platform-core/gradle/libs.versions.toml:2`

### 11.17 인증·인가 실패 계약

> AS는 단일 HTTPS issuer, 정확한 MCP resource, 등록된 redirect URI, S256 PKCE를 사용한다. 코드는 client·redirect URI·challenge·resource·계정·승인 scope에 결합한다. PKCE 비교값은 `BASE64URL(SHA256(ASCII(code_verifier)))`이다. Claude 웹 콜백은 `https://claude.ai/api/mcp/auth_callback`과 정확히 일치시킨다. 네이티브 루프백은 등록된 호스트·경로를 유지하고 지원하는 루프백 프로필에 한해 포트 변동을 허용한다. Codex의 공유 `/callback`은 issuer-bound 응답을, 서버별 경로는 정확한 callback ID를 요구한다. 사용자 지정 콜백은 별도 등록한다. [Claude 커넥터 안내](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp) · [Codex 등록·콜백](https://developers.openai.com/codex/mcp.md) · [RFC 8252 §7.3](https://www.rfc-editor.org/rfc/rfc8252#section-7.3)
>
> PRM·AS 메타데이터·JWKS는 로그인 없이 조회 가능해야 한다. PRM의 resource, 클라이언트에 안내한 URL, 발급한 audience는 일치해야 한다. 유효하지 않은 Origin이 있으면 403으로 거부한다. Origin을 보내지 않는 네이티브 클라이언트는 Bearer와 권한 검사를 거친다. 발견 문서가 실패하거나 알 수 없는 키의 서명을 검증할 수 없으면 서버 작업은 실행하지 않고 로컬 기본 모드로 전환한다. 코드·토큰·콜백 쿼리는 애플리케이션·프록시 로그에서 제외한다. [MCP 인가](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization) · [MCP 전송](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
>
> 정기 키 교체는 새 공개키 배포와 캐시 전파 뒤에 새 키로 서명을 시작한다. 긴급 교체는 유출 `kid` 차단을 검증기에 전파하고 실제 차단 시각을 기록한다. 액세스 서명 키 유출과 refresh 저장소 유출의 대응 범위를 구분한다. `invalid_grant`는 해당 연결 재인증, `insufficient_scope`는 추가 동의, 429·일시적 5xx는 제한된 재시도로 처리한다.

## 12. 레포·브랜치 전략 (Draft)

> 상태: **Draft. 독립 검토 결과 반영(2026-12-04, 기준 16f7f7c).** 레포 생성·분리·브랜치 변경 승인이 아니다. 분리 시점과 방법은 상품화 때 정한다(D7).

### 12.1 결론

추천은 지금 한 레포에서 경계를 만들고, 상품화 때 공개 계약을 경계로 분리하는 방식이다. 최종 구성은 세 부분이다.

> 2026-12-11 Public-first 방침(harness-foundation-docs DEC-128, proposed)과 상충. 비공개 전환은 보호 대상 코드에 한정할지 Owner 재결정 대기.

1. 기존 `oh-my-ai` 비공개 레포: 하네스 서버와 계정·결제 웹
2. 새 공개 클라이언트 레포: 설치기·훅·기본 스킬·공유 계약
3. 기존 `platform-services`: Identity 인가 서버(AS)

웹과 서버는 같은 비공개 레포에 있어도 따로 배포한다. 브라우저 번들에 들어가는 코드는 공개되는 것으로 취급한다.

### 12.2 보호 한계

- 현재 `LICENSE`는 Apache-2.0이다. 비공개 전환이나 브랜치 삭제로 이미 배포된 사본의 이용 허락을 회수할 수 없다.
- 기존 버전은 공개 기준선으로 취급한다.
- 보호할 새 판단 규칙·평가 데이터는 비공개 전환 이후에 넣는다.
- 이미 공개 브랜치에 올라간 자료의 노출은 소급해 없앨 수 없다.

### 12.3 공유 계약 소유와 버전

- 정본: 분리 전에는 공개 영역의 `contracts/`, 분리 후에는 공개 클라이언트 레포의 같은 디렉터리다.
- 검토: 서버 쪽은 도구 의미와 인가 변경을, 클라이언트 쪽은 호환성을 검토한다.
- 발행: 도구 입출력·오류, 정책 번들 스키마와 서명 형식, 호환 예시를 버전별로 발행한다.
- 고정: 서버와 클라이언트는 정확한 버전과 digest를 고정한다.
- 버전 분리: MCP 프로토콜 버전, 계약 버전, 정책 내용 버전을 따로 관리한다.
- major 규칙: 필수 필드 추가나 의미 변경은 새 major로 도입한다. 이전 클라이언트의 지원 종료 시점을 명시한다.

### 12.4 단계별 순서

| 단계 | 내용 | 시점 |
|---|---|---|
| 1 | 기존 공개 로직을 순수 판단, 로컬 I/O, 전송 계약으로 나눈다. 개발 가능한 첫 시범은 이미 공개된 `model-policy`다. | 작성 당시 `master` |
| 2 | 계약 소유권을 확정한다(§12.3). | 분리 전 |
| 3 | `platform-services`에는 AS·세션·키 관리만 확장한다. `oh-my-ai`에는 D6 순서대로 기존 JS 판단 함수와 전송 어댑터를 묶고, 패키징 직후 TypeScript로 전환한다. 서버 모듈은 제품 HMAC 키, 로컬 경로, 브라우저 세션 저장소를 참조하지 않는다. | §9 단계 1~4 뒤 |
| 4 | 공개할 파일을 허용 목록으로 추출해 새 공개 레포를 만든다. 원래 라이선스와 필요한 고지를 보존하고, vendored 스킬은 출처를 확인한다. 자동 업데이트 코드(`scripts/lib/session-start-auto-update.mjs`)가 `CANONICAL_ORIGIN`(`https://github.com/ranikun-labs/oh-my-ai.git`)으로 현재 레포를 고정하므로, 새 설치 URL과 업그레이드 경로를 먼저 배포한 뒤 기존 레포를 비공개로 바꾼다. 기존 설치가 모두 자동으로 따라온다고 가정하지 않는다. | 상품화 직전 |
| 5 | Identity가 로그인·동의를 맡고, 비공개 레포의 웹 앱이 계정·연결 해제·결제 상태를 보여준다. 서버는 검증된 결제 이벤트로 이용 권한을 갱신한다. 별도 웹 페이지로 충분하므로 MCP URL elicitation은 출시 의존성에서 뺀다. | 로그인·결제 웹 출시 |
| 6 | 검증한 `master` 커밋에 첫 릴리즈 태그를 찍고, 그 지점에서 `main`과 `dev`를 시작한다(§12.5). | 첫 릴리즈 |

### 12.5 브랜치 규칙

- 지금: `dev`와 목적별 작업 브랜치를 쓴다. 작업 브랜치는 `dev` 위로 rebase해 병합한다. 스택 PR이면 부모 브랜치 위로 rebase한다.
- 첫 릴리즈: 태그를 찍은 커밋에서 `main`과 `dev`를 시작한다.
- 일상 변경: 짧은 작업 브랜치 → `dev`.
- 릴리즈: `dev` → 보호된 `main`(merge commit) → 불변 태그.
- 긴급 수정: `main`에서 내고 `dev`에 즉시 반영한다.
- `master` 퇴역 조건: 기본 브랜치, CI, 설치 URL, 열린 PR의 base를 모두 확인한 뒤 퇴역시킨다.
- `review/*`: 채택한 결론만 정본에 반영하고 출처 SHA를 남긴 뒤 닫는다. 근거 브랜치 전체를 병합할 필요는 없다.

#### 12.5.1 기본 브랜치 전환일 체크리스트 (RPL-499)

확정 방향(2026-12-22 Owner 결정 기준): 개인 Cloud 하네스는 dev를 추적하고, 외부 안정 릴리스는 main을 기준으로 한다. master는 전환 완료 후 2주 관찰을 기본값으로 하고, 삭제는 별도 Owner 승인이다. 외부 사용자 업데이트 기준은 main 승격 뒤에만 바꾼다.

현재 확인된 상태: `config/review-policy.json`에 dev가 이미 있고, GitHub 기본 브랜치는 dev다(2026-12-22 API 확인). RPL-499 호환 작업(커밋 127d171)은 dev·main을 CI·보호·자율 병합 경로에 미리 추가했고, 이미 origin/dev에 있다. 별도 초안 문서 PR은 #459이며 열려 있다. 아래 항목은 **전환일(코드 기본 ref를 master에서 dev·main 기준으로 바꾸는 날)** 에 함께 처리한다. 이 PR은 아래 항목을 바꾸지 않는다. 항목 옆 표기는 확인한 결과이며, 표기 없는 항목은 미확인이다.

- 기본 브랜치 변경은 완료(GitHub 기본 브랜치 dev, 2026-12-22 API 확인). ruleset 조정은 확인하지 않았다(미확인). 저장소 설정은 Owner가 바꾸며 AI는 바꾸지 않는다.
- 열린 PR의 base를 `master`에서 `dev`로 옮긴 뒤 병합 순서를 확인한다. (NOT_RUN: 이 PR에서 열린 PR base는 확인하지 않았다)
- 설치·업데이트 기준을 바꾼다. 외부 사용자 기준은 main 승격 뒤에만 `main`으로 바꾼다: `scripts/lib/oh-my-ai-facade.mjs`의 `DEFAULT_BRANCH`(확인: 현재 값 `"master"`, 미완료)와 `update` 기본 ref(RPL-612 완료: 현재 브랜치 upstream이 `origin/dev`·`origin/main`·`origin/master`이고 이름이 같을 때 그 ref를 쓰고, 그 밖에는 `origin/master`를 쓴다. 기준 브랜치가 원격에서 삭제됐으면 옛 로컬 기록으로 비교하지 않고 확인 불가로 끝낸다. 외부 사용자 기본값 전환은 main 승격 뒤의 미완료 항목이다), `scripts/lib/session-start-auto-update.mjs`의 fast-forward 기준(`origin/master`, 미완료).
- 설치 안내 URL을 `main`으로 바꾼다: `skills/dev-main-flow/SKILL.md`의 `blob/master` 링크와 README 설치 가이드의 raw 링크.
- 검수 신뢰 기준: `scripts/lib/merge-boundary.mjs`의 `BASE_REF`는 현재 `origin/dev`다(확인 완료, 전환 완료 표시 불필요). 값을 바꾸는 것은 보호 파일 변경이므로 Owner 확인 후 바꾼다.
- `baseline-all-tests.yml`의 `git branch --force master origin/master`는 fixture가 master를 찾는 동안 그대로 둔다. 전환 후 기본 ref 기반으로 바꾸되 master fallback을 남긴다.
- `remote-harness-lambda-deploy.yml`의 `refs/heads/master` 조건(확인: 41행, 현재 master)과 `server/deploy/*`, lambda-pilot 환경은 배포 게이트다. Owner 결정 전까지 바꾸지 않는다.
- CI 필수 check 이름(`All scripts/test-* on Node 22`, `validate-source`)은 바꾸지 않는다. 이름이 바뀌면 필수 check가 끊긴다.
- master는 전환 후 삭제 전까지 읽기 전용이다. push 가드와 deny 패턴의 master 항목은 제거하지 않는다.
- main은 승격 전용이다. rebase 자동 병합 대상에 넣지 않는다(merge commit + Owner 확인).

### 12.6 버리는 안과 이유

| 버리는 안 | 버리는 이유 |
|---|---|
| 지금부터 서버·웹·계약을 각각 독립 레포로 만든다. | Owner 한 명이 계약 변경마다 여러 릴리즈를 맞춰야 한다. |
| 상품화한 뒤에도 공개·비공개 코드를 한 Git 레포의 디렉터리로만 나눈다. | Git 접근 권한과 이력을 디렉터리 단위로 분리할 수 없어 D2의 보호 경계를 만들지 못한다. |
