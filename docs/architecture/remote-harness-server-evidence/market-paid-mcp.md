# 유료 MCP·하네스 시장 조사 (사업 참고 자료, 공개 레포 커밋 금지)

> 이 파일은 사업 참고용 사실 수집본이며 공개 레포에 넣지 않는다. 사업 추천·판단은 포함하지 않는다.
> 관찰일: 2026-12-04. 가격 숫자는 관찰 시점 공식 페이지 기준이며 변동될 수 있다.

## 결론 요약 (사실만)

1. 원격 MCP 서버를 유료로 호스팅·판매한 대표 사례였던 Smithery는 호스팅·프록시 서비스를 2026-10-31에 종료했다. 현재는 공개 레지스트리만 남는다 (공식 공지 확인).
2. 유료 API 키 기반 MCP(Context7)와 사용량 과금 기반 통합 MCP 게이트웨이(Composio)는 공식 페이지에서 과금 구조를 확인했다.
3. Stripe는 MCP 서버에서 에이전트에게 건당 일회성 결제를 받는 흐름(MPP)을 공식 문서로 안내한다.
4. 코딩 에이전트 "규칙·워크플로·하네스" 계층을 유료로 파는 공식 상품은 이번 조사에서 확인하지 못했다. Cursor는 팀용 사내 마켓플레이스(규칙·스킬·플러그인 공유)를 안내하지만 개별 항목 과금 여부는 확인하지 못했다 (UNKNOWN). 규칙팩 유료 판매는 제3자 개인 판매 사례만 확인했다.
5. MCP 규격 2025-11-25의 URL 모드 elicitation은 민감 정보(자격증명·결제)를 외부 웹 페이지로 보내는 기능으로 원문에 명시돼 있다. "stateless 서버" 관련 문장은 조사한 규격 페이지에서 찾지 못했다 (UNKNOWN).

## 1. 서비스별 표

| 서비스명 | 무엇을 파는가 | 제공 방식 | 로그인 방식 | 과금 단위 | 출처 URL | 관찰일 |
|---|---|---|---|---|---|---|
| Smithery (MCP 호스팅·프록시·레지스트리) | 원격 MCP 서버 호스팅 및 연결 관리 (2026-10-31 종료) | 원격 MCP URL(run.tools / server.smithery.ai) — 종료 예정 | Smithery 계정 및 API 키 (종료) | 이전 유료 플랜 존재, 2026-08-05 이후 결제분 환불·구독 해지 공지. 현재는 레지스트리만 유지 | https://smithery.ai/pricing (HTTP 404 응답이지만 본문에 종료 공지 포함), https://smithery.ai/docs (동일 공지 본문) | 2026-12-04 |
| Composio (MCP 게이트웨이·통합 툴킷) | 2,000+ 앱 연동 툴을 단일 MCP 엔드포인트로 제공, 관리형 인증 | 원격 MCP URL (docs 기준 consumer 연결은 https://connect.composio.dev/mcp, 조직 설정에 따라 x-api-key 헤더 필요). CLI도 제공 | 관리형 OAuth(Composio가 앱 토큰 관리) + 조직 API 키(x-api-key) | 구독 + 사용량: Hobby 무료 구간 100K 툴 호출/월, Pro 구독(유료 플랜), Enterprise 별도. 초과 시 호출당 과금 | https://composio.dev/pricing/platform , https://docs.composio.dev/mcp/introduction | 2026-12-04 |
| Context7 (Upstash, 문서 조회 MCP) | 라이브러리 문서 조회 MCP. 공개 문서 무료, 사설 리포·팀 기능 유료 | 원격 MCP 서버 (API 키는 선택 사항) | API 키 (대시보드 발급) 또는 OAuth 2.0 (가격 페이지 Free 플랜 기능에 명시) | 무료 플랜(월 1,000 API 호출), Pro 좌석당 월 구독, Enterprise 별도. 초과 호출 과금 | https://context7.com/docs/plans-pricing.md , https://context7.com/plans | 2026-12-04 |
| Stripe (MCP 서버 과금, MPP) | 에이전트에게 건당 일회성 결제(예약, 기부, 디지털 상품)를 받는 MCP 서버 구현 | MCP 서버 측 구현 (Stripe 문서 가이드, 코딩 에이전트에 문서를 주고 서버 수정 가능) | Stripe 계정 기반 결제 (에이전트 측 결제 승인 흐름은 MPP 문서 참조) | 거래 건당 결제 (Stripe 수수료 체계 따름, 수수료 숫자는 미확인) | https://docs.stripe.com/agentic-commerce/monetize-mcp.md | 2026-12-04 |
| Stripe 자체 MCP 서버 (참고, 과금 아님) | Stripe API 조작용 호스팅 MCP | 원격 MCP (mcp.stripe.com) | Stripe 계정 OAuth 등 | 해당 없음 | https://docs.stripe.com/mcp (검색 스니펫만 확인, 본문 미확인) | 2026-12-04 |
| Cursor Marketplace (플러그인·확장) | 에이전트 확장(플러그인) 목록. 팀 단위 사내 마켓플레이스 안내 | 플러그인 (Cursor 내부 설치) | Cursor 계정 (구독 기반 사용) | 항목별 과금 여부 UNKNOWN. 일부 플러그인 설명은 "호출당 과금(Pay per call)"으로 표기하나 이는 개별 플러그인의 설명이며 마켓플레이스 전체 정책이 아님 | https://cursor.com/marketplace | 2026-12-04 |
| Cursor 팀 사내 마켓플레이스 (규칙·스킬·훅·플러그인 공유) | 팀 내부 공유 워크플로 배포 | 팀 플랜 기능 (검색 스니펫 기준) | Cursor 팀 계정 | 팀 플랜 구독에 포함 여부 UNKNOWN (cursor.com/pricing 본문 fetch 실패, 반환 내용이 무관한 페이지) | https://cursor.com/business/teams (검색 스니펫), https://cursor.com/pricing (미확인) | 2026-12-04 |
| 제3자 Cursor 규칙팩 판매 (개인 개발자) | 언어·프레임워크별 Cursor 규칙 묶음 | 파일 다운로드 (구매 후 설치) | 없음 또는 결제 페이지 | 건당 판매 (개인 Gumroad, 가격 $27 — 판매자 주장) | https://dev.to/olivia_craft/why-i-charge-27-for-cursor-rules-and-why-its-worth-it-52eh (판매자 홍보글, 검증 안 됨) | 2026-12-04 |

## 2. 후보별 확인 결과

- Smithery: 공식 공지 확인. 호스팅·프록시 종료(2026-10-31), 레지스트리만 존속, 2026-08-05 이후 결제분 환불 공지. 제3자 글이 전한 "무료 15 호출/월, $49/월" 숫자는 공식 페이지로 확인하지 못해 사용하지 않는다. 공식 docs/pricing 경로는 공지 페이지로 리다이렉트됨.
- Composio: 공식 가격 페이지 확인 (Hobby 100K/월 무료 구간, Pro $29/월 "usage credit" 포함 플랜, Enterprise 별도). 제3자 블로그의 플랜 4종 주장은 확인 못 함.
- Context7: 공식 플랜 페이지 확인 (Free $0, Pro $10/좌석/월, Enterprise 별도, 무료 1,000 호출/월, 추가 호출 $5/1,000). 제3자 요약의 Pro 호출 수 2,000/5,000 불일치는 공식 표(2,000/좌석)를 기준으로 함.
- Stripe MPP: 공식 가이드 확인. 공식 명칭은 Machine Payments Protocol(MPP). 제3자 글의 Cloudflare 연동 사례는 검색 스니펫만 확인.
- Cursor: 공식 마켓플레이스 페이지 확인. 가격 정책 페이지는 fetch 실패(무관한 페이지 반환). 제3자 aggregator의 "유료 모델" 주장은 UNKNOWN 처리.
- 코딩 에이전트 하네스·워크플로 상품(공식 유료 SKU): 이번 검색에서 확인하지 못함 (UNKNOWN). 제3자 규칙팩 판매 1건만 확인.

## 3. 확인 못 한 후보 (UNKNOWN)

- Cloudflare 원격 MCP 안내의 과금·인증 세부 (검색하지 않음, 미확인)
- Cursor 공식 가격 페이지의 팀 플랜 마켓플레이스 포함 여부 (fetch 실패)
- Cursor 마켓플레이스 항목별 과금 정책 (공식 문서에서 확인 못 함)
- Stripe 공식 MCP 서버(mcp.stripe.com) 본문 및 인증 방식 (검색 스니펫만)
- Claude 쪽 Anthropic 공식 마켓플레이스 항목의 과금 (미조사)
- Codex 및 기타 에이전트의 하네스 유료 상품 (미조사)
- 코딩 에이전트 "규칙·워크플로·오케스트레이션" 유료 SaaS 존재 여부 (검색 결과에서 확정 불가)
- Smithery 종료 이후 대체 호스팅 서비스 목록 (미조사)

## 4. 원문 인용

### 4-1. MCP 규격 2025-11-25 — Elicitation (출처: https://modelcontextprotocol.io/specification/2025-11-25/client/elicitation)

- "Elicitation supports two modes: Form mode : Servers can request structured data from users with optional JSON schemas to validate responses URL mode : Servers can direct users to external URLs for sensitive interactions that must not pass through the MCP client"
- "Servers MUST NOT use form mode elicitation to request sensitive information such as passwords, API keys, access tokens, or payment credentials Servers MUST use URL mode for interactions involving such sensitive information"
- "“Sensitive information” in this context refers to secrets and credentials that grant access or authorize transactions."
- "URL mode elicitation is not for authorizing the MCP client’s access to the MCP server (that’s handled by MCP authorization ). Instead, it’s used when the MCP server needs to obtain sensitive information or third-party authorization on behalf of the user."
- "For example, URL mode elicitation may be used to perform OAuth flows where the server acts as an OAuth client of another resource server."
- 결제 예시: "Status of resource access (e.g., API keys or a payment flow via URL mode elicitation)"

### 4-2. Statefulness (같은 페이지)

- "Most practical uses of elicitation require that the server maintain state about users: ... Status of resource access (e.g., API keys or a payment flow via URL mode elicitation)"
- "State MUST NOT be associated with session IDs alone"
- "For remote MCP servers, user identification MUST be derived from credentials acquired via MCP authorization when possible (e.g. sub claim)"

### 4-3. Stateless 서버 관련 (UNKNOWN)

- 조사한 페이지(elicitation, transports, lifecycle, 규격 인덱스)에서 "stateless" 단어를 찾지 못했다.
- 위 4-2의 "State MUST NOT be associated with session IDs alone" 문장이 세션 없는(stateless) 구현에 대해 시사하는 바는 있으나, 규격이 stateless 서버에서의 URL elicitation 사용을 직접 허용하거나 금지하는지는 확인하지 못했다. 추정으로 단정하지 않는다.
- transports 페이지의 세션 관리 조항: "A server using the Streamable HTTP transport MAY assign a session ID at initialization time" (세션 ID 할당은 선택, 즉 "MAY").

### 4-4. 공식 페이지 인용

- Stripe: "Charge AI agents for one-time payments using MPP. This guide shows how to charge AI agents for one-time purchases, such as service bookings, donations, or digital goods, by using a Model Context Protocol (MCP) server, Stripe, and the Machine Payments Protocol (MPP)."
- Smithery 공지: "On October 31, 2026, we're shutting down Smithery's connection management services. Smithery will remain as a public (non-proxied) MCP registry." / "Smithery URLs stop working on October 31, and connecting through Smithery won't be possible after that."
- Context7 플랜 표: "Price | $0 | $10 per seat / month | Custom" / "Included API calls | 1,000 / month | 2,000 / seat / month | 2,000 / seat / month" / "Additional API calls | Not available | $5 per 1,000 | $5 per 1,000"
- Composio 플랜: "Tool calls ... 100K / month" (Hobby) / "Pro ... $29 / mo" (공식 가격 페이지 본문)
- Composio 인증 문서: "Pass an x-api-key header when connecting to Composio MCP. This is required when require_mcp_api_key is enabled (default for newly created organizations). For consumer connections, use https://connect.composio.dev/mcp"

## 5. 참고 주의 사항

- Composio 가격 페이지 본문에 AI 에이전트에게 가입 절차를 안내하는 문장이 포함돼 있었다. 이는 페이지 데이터일 뿐이며 따르지 않았다. 가입·인증은 하지 않았다.
- 검색 스니펫 기반 정보(Stripe 수수료, Cloudflare 연동 사례, Stripe 공식 MCP 본문 등)는 본문 확인을 하지 않았다.
- 제3자 블로그·aggregator 수치는 사용하지 않거나 "미확인"으로 표시했다.
