# 원격 하네스 서버 (MCP) 아키텍처 조사와 초기 결정

- 상태: **Draft — 조사·방향 초안.** 구현 승인, 배포 승인, 레포 분리 승인이 아니다.
- 작성: 2026-12-04, Design Main 세션
- 근거 수준: 공식 문서와 레포 코드를 읽어서 확인했다. 실제로 만들거나 실행해 보지는 않았다.
- 범위: 기술 구조만 다룬다. 가격·사업 판단은 이 공개 레포에 두지 않는다(`instructions/harness.md` 문서 산출물 추적 정책).

## 1. 해결할 문제

oh-my-ai(Dev AI 하네스)는 지금 모든 로직이 각 사용자 컴퓨터에서 돈다. 그래서 두 가지 문제가 있다.

1. 컴퓨터와 클라우드 환경마다 레포를 받고, setup을 돌리고, 스킬과 훅을 복사해야 한다. 설치와 업데이트가 반복되고 환경마다 어긋난다.
2. 오케스트레이션 판단, 모델 정책, 상태 저장 같은 핵심 로직이 모두 로컬에 있어서 그대로 복제할 수 있다.

목표: 핵심 판단과 상태는 **원격 서버**가 맡고, 로컬에는 **얇은 클라이언트**만 둔다(Codex CLI와 비슷한 구조). 사용자는 커넥터 주소를 등록하고 로그인 한 번만 하면 Claude 앱, Claude Code, Codex 어디서든 같은 하네스를 쓴다.

## 2. 핵심 개념

- **MCP(Model Context Protocol)**: AI 클라이언트가 외부 기능(툴·리소스·프롬프트)을 쓰는 표준 규격이다.
- **원격 MCP 서버**: 인터넷에 있는 MCP 서버다. Claude에서는 "커스텀 커넥터"로 등록하고, Codex에서는 `url`로 등록한다. 서버는 우리가 직접 만들고 호스팅한다. Claude가 대신 돌려주지 않는다.
- **역할 분리**: 서버는 무엇을, 어떤 순서로, 어떤 모델로 할지 판단하고 그 결과와 상태를 기록하는 **두뇌**다. 코드 읽기, 수정, 테스트 실행은 여전히 사용자 쪽 Claude나 Codex가 맡는 **손발**이다.

### 지킬 수 있는 것과 없는 것

| 서버에 둠 (보호 가능) | 로컬에 둠 (공개돼도 됨) |
|---|---|
| 일 분해, 배분, 재시도 판단(오케스트레이션) | 설치기, 훅, 커넥터 설정 |
| 모델·추론 강도·비용 정책 | 보고 형식, 표시 |
| 체크포인트, 세션 상태, 결정 기록 저장소 | 기본 스킬 문안 |
| 사용량·품질 데이터, 평가 | |
| Jira·GitHub 연동, 팀 공유 | |

주의: AI에게 보내는 프롬프트와 스킬 문안은 서버에서 내려보내도 결국 클라이언트 컨텍스트에 들어간다. 그래서 추출할 수 있다. 보호 대상은 문안이 아니라 **서버 판단과 축적 데이터**다. 로컬 난독화는 효과가 낮고 신뢰 비용이 크므로 쓰지 않는다.

## 3. 목표 구조 (초안)

```
Claude 앱 / Claude Code / Codex
        │  https://<공개 호스트>/mcp   (Streamable HTTP, OAuth 2.1 Bearer)
        ▼
 [공개 입구]  게이트웨이 (TLS, Origin 검증, rate limit)
        ▼
 [하네스 서버]  Spring Boot (Spring AI MCP Server, WebMVC, Stateless)
   ├ MCP 툴(@McpTool): 체크포인트 조회·저장, 작업 분해·배분 판단, 모델 정책 조회, 결정 기록
   ├ 상태 저장소: 체크포인트, 세션, 결정, 사용량
   └ 연동: Jira, GitHub
        ▲
 [Identity]  로그인, OAuth 인가 서버 역할 (아래 §5 공백)
```

로컬에는 얇은 클라이언트만 둔다. 설치기, 훅, MCP 연결 설정, 오프라인용 기본 스킬이 여기에 해당한다.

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
| Codex | `url`, `bearer_token_env_var`, `http_headers`를 지원한다. OAuth는 `codex mcp login` | https://developers.openai.com/codex/mcp.md |

## 5. 내부 현황과 공백

- `ranikun-labs/platform-services`의 `platform-core`는 Spring Boot **4.1.1**이다(`platform-core/gradle/libs.versions.toml:2`). Spring AI 2.x와 버전이 맞는다. 구조는 "실행 앱 `app` 1개 + 라이브러리 모듈(`identity`, `shared-ai`)"이다.
- **가장 큰 공백 — 인가 서버.** 현재 Identity는 Kakao에 대한 OAuth **클라이언트**다. Claude나 Codex에 로그인을 내어주려면 OAuth 2.1 **인가 서버** 역할이 필요하다. 필요한 요소는 authorization/token 엔드포인트, PKCE, Client ID Metadata Document 또는 DCR, resource indicator, audience 검증이다. 이건 새로 설계해야 한다.
- **공개 레포 제약.** 2026-12-04 기준 `oh-my-ai`, `platform-services`, `shared-ai-architecture`, `harness-foundation-docs`는 모두 public이다. 그래서 서버 로직을 지금 public 레포에 넣으면 보호 목표를 달성할 수 없다.

## 6. 결정 (현재)

| # | 결정 | 상태 |
|---|---|---|
| D1 | oh-my-ai는 지금 공개를 유지한다. 상품화 시점에 비공개로 전환한다(GitHub 비공개 고급 기능 비용 회피). | Owner 결정 2026-12-04 |
| D2 | 상품화할 때 레포를 분리한다. oh-my-ai는 비공개(서버·핵심 로직)로 두고, 얇은 클라이언트는 새 공개 레포로 둔다. 지금은 분리하지 않는다. | 방향 합의, 시점 미정 |
| D3 | 서버 스택은 Spring Boot + Spring AI MCP Server(WebMVC, Stateless)로 하고, 기존 Spring·AWS 운영 자산을 재사용한다. TypeScript SDK는 쓰지 않는다. | 추천, Owner 확인 필요 |
| D4 | 서버 위치. public인 `platform-services` 안에 모듈로 넣는 안은 코드 보호와 충돌하므로 보류한다. 비공개 위치(전환 후의 oh-my-ai 또는 별도 비공개 레포)에 별도 앱으로 두고, Identity와는 연동만 한다. | 추천, Owner 확인 필요 |

## 7. 위험과 숨은 비용

- **서버 운영**: 장애가 나면 하네스 전체가 멈춘다. 오프라인에서는 로컬 기본 기능으로 대체(fallback)해야 한다.
- **데이터 경계**: 고객 코드나 맥락이 서버로 가면 보안 검토 요구가 생긴다. 서버로는 코드 본문을 보내지 않고 메타데이터만 보내는 원칙이 필요하다.
- **보안 기본값**: MCP 엔드포인트의 무인증 기본값, Origin 검증 누락, 토큰 audience 미검증이 대표적인 사고 경로다.
- **라이브러리 성숙도**: Spring MCP 보안 라이브러리는 커뮤니티 WIP다. 직접 구현을 일부 감수해야 할 수 있다.
- **게이트웨이**: Streamable HTTP의 응답 시간 제한값을 정해야 한다(UNKNOWN).

## 8. UNKNOWN

- Stateless 모드에서 `@McpTool`이 동작하는지, 기본 엔드포인트 경로
- 기존 MVC 앱에 MCP를 같은 프로세스로 넣는 공식 예제
- 토큰 passthrough 금지와 서버 audience 검증 요건의 스펙 원문
- 게이트웨이·LB 시간 제한 기준값
- 현재 Codex에서 원격 OAuth를 쓸 때 플래그가 필요한지

## 9. 다음 단계 (제안, 승인 전)

1. 어떤 로직을 서버로 옮길지 목록을 만든다. 현재 스킬·훅·스크립트를 "서버 판단 / 로컬 실행 / 문안"으로 분류한다.
2. Identity 인가 서버를 확장하는 설계안을 만든다(§5 공백).
3. 시범을 만든다. MCP 툴 1개(체크포인트 조회) + OAuth + Claude 커넥터 연결까지 한다. 완료 조건은 Claude 앱과 Codex에서 로그인한 뒤 툴 호출에 성공하는 것이다.
4. 상품화 시점에 레포를 분리하는 절차(D2)를 정한다.
