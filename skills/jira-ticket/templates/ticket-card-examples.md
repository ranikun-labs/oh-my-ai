# Ticket card Before / After examples (RPL-198)

Fixture only. These are illustrations; no Jira Issue is created from them.
Card format source: `docs/harness/communication-spec.md` §4.
Rule: the Jira key never appears in a title.

## Case 1 — Task

- Type: Task
- Before title: `jira-ticket 템플릿 수정`
- After title: `티켓 맨 위에 10초 카드를 붙여 처음 보는 사람도 무엇·왜·지금을 바로 알게 한다`
- Before body: Product 머리말 바로 뒤에 `## Summary` 등 14개 필드가 이어진다.
- After body: 카드 → 머리말 → 왜/무엇/기준 → 접힌 14개 필드.

> **💡 한 줄** · 티켓을 처음 여는 사람이 10초 안에 목적을 안다
> **✨ 끝나면** · 맨 위 네 줄만 읽어도 무엇·왜·지금·할 일을 안다
> **🚦 지금** · ⚪ 대기 · 스킬 문서 반영 전
> **🙋 Owner 할 일** · 지금은 없음

## Case 2 — Bug

- Type: Bug
- Before title: `로그인 오류`
- After title: `만료된 토큰으로 접속해도 빈 화면이 떠 사용자가 다시 로그인하지 못하는 문제를 고친다`
- Before body: 재현 단계와 기대 동작이 14개 필드 안에 흩어져 있다.
- After body: 카드에 증상과 기대 결과를 올리고, 본문 `왜 하나`에 현재 동작 대 기대 동작과 재현 단계를 둔다.

> **💡 한 줄** · 만료 토큰 접속 시 로그인 화면으로 돌려보낸다
> **✨ 끝나면** · 사용자가 빈 화면 없이 바로 다시 로그인한다
> **🚦 지금** · 🟢 진행 중 · 재현 확인
> **🙋 Owner 할 일** · 지금은 없음

## Case 3 — Research

- Type: Research
- Before title: `캐시 조사`
- After title: `캐시 도입 여부를 정하기 위해 현재 응답 지연의 원인과 효과 범위를 확인한다`
- Before body: 조사 항목만 나열되고 결과가 어떤 결정에 쓰이는지 없다.
- After body: 카드 `끝나면`에 "도입 여부 결정 근거"를 쓰고, 열어 본 문서 링크만 한 줄 설명과 함께 둔다.

> **💡 한 줄** · 캐시를 넣을지 말지 정할 근거를 모은다
> **✨ 끝나면** · 도입·보류 중 하나를 근거와 함께 Owner가 고른다
> **🚦 지금** · ⚪ 대기 · 질문 정리 전
> **🙋 Owner 할 일** · 조사 끝난 뒤 도입 여부 결정

## Case 4 — Tech Debt

- Type: Tech Debt
- Before title: `utils.ts 리팩터링`
- After title: `중복된 날짜 변환 로직을 한 곳으로 모아 수정 때 누락되는 일을 없앤다`
- Before body: 파일명과 작업 목록만 있다.
- After body: `왜 하나`에 누락이 생긴 사례를 쓰고 `끝났다고 보는 기준`을 `- [ ]`로 쓴다.

> **💡 한 줄** · 날짜 변환 로직을 한 곳에서만 고치게 한다
> **✨ 끝나면** · 날짜 형식을 한 번만 고쳐도 모든 화면에 반영된다
> **🚦 지금** · ⚪ 대기 · 범위 확인 전
> **🙋 Owner 할 일** · 지금은 없음

## Case 5 — High risk

- Type: Task (high risk: 권한)
- Before title: `권한 변경`
- After title: `관리자 외 계정이 환자 기록을 지울 수 없게 막아 실수로 인한 데이터 손실을 방지한다`
- Before body: 위험·되돌리기·승인자가 본문에 없다.
- After body: 카드 `Owner 할 일`에 승인 요청을 쓰고, 본문에 영향 범위, 되돌리는 방법, Owner 결정 줄을 더한다.

> **💡 한 줄** · 환자 기록 삭제를 관리자만 하게 한다
> **✨ 끝나면** · 일반 의료진 계정은 기록을 지울 수 없다
> **🚦 지금** · ⚪ 대기 · Owner 승인 전
> **🙋 Owner 할 일** · 권한 변경 범위 승인
