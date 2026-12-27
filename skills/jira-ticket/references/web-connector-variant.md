# Web 커넥터 전용 대체 경로 (RPL-118)

이 문서는 Node·Shell을 실행할 수 없는 Runtime(ChatGPT Web, Claude Web)에서
연결된 Jira 커넥터만으로 RPL 티켓 1건을 만드는 경로다.
Owner 조건부 승인(RPL-118, 2026-12-19)에 따른다.
목적은 V0.1 기본 실행 가능성 확보다. 엔터프라이즈 수준 보증은 범위 밖이다.
이 경로의 계약 근거는 RPL-118 Owner 승인이다. RPL-428은 설계 선례로만 본다.

## 0. 적용 조건 (진입 근거)

진입하려면 아래 둘 중 하나가 기록돼야 한다.

- (a) `node --version` 실행 오류 원문 — Node 미설치로 인한 오류만 인정한다.
- (b) 현재 Runtime에 Node·Shell 실행 Capability(도구)가 없다는 확인

(a)에서 권한 거부, sandbox 거부, 일시 오류는 (a)로 인정하지 않는다.
둘 다 없으면 진입하지 않는다. 기존 로컬 경로로 돌린다.

Runtime 이름이나 Shell 보유 여부 판정이 (a)보다 우선한다.
Node·Shell 실행이 가능한 Runtime(Claude Code, Codex 등)에서는 (a)가 있어도 이 경로를 사용하지 않는다.
로컬 경로(`oh-my-ai jira-ticket --json`)가 의무다.
이 경로는 로컬 경로를 우회하는 수단이 아니다.

## 1. 허용 범위

- RPL 프로젝트 티켓 단건 생성만 한다.
- 허용 Issue Type: Task, Feature, Story, Bug, Research, Tech Debt.
- 허용 목록 밖의 Issue Type은 Create 0이다.
- Epic은 이 경로에서 금지다. Epic 요청은 BLOCKED로 보고하고 Search·Create를 하지 않는다.
- 금지: 묶음 생성(Bundle Create, RPL-286).
- 금지: G3 Target Create(E.1).
- 금지: §8.3 일반 Task 경로(E.2).
- 금지: 하위 작업 생성.
- 금지 경로가 필요하면 이 경로를 쓰지 않고 BLOCKED로 보고한다.

## 2. 단계 순서

1. 진입 근거(0절)를 기록한다.
2. SKILL.md의 Ticket Contract gate(막는 표시값 포함)를 그대로 적용한다.
3. 커넥터 중복 검색을 한다.
4. Ticket Contract 14필드와 Preview 전문을 보여준다.
5. 사용자의 명시 승인을 받는다.
6. 생성 직전 검사를 한다.
7. Create를 1회 호출한다.
8. Read-back으로 검증한다.
9. 보고 표기를 붙인다.

## 3. 중복 검색 (커넥터)

- 커넥터 검색으로 Summary 키워드, Product, Repository, Area를 검색한다.
- 결과 페이지를 끝까지 읽는다.
- 검색이 불완전하면 Create 0이다. 불완전은 실패, 시간 초과, 부분 응답을 모두 포함한다.
- 정확히 같은 기존 Issue가 있으면 재사용하고 Create 0이다.
- 비슷한 Issue가 있으면 사람 판단이 필요하고 Create 0이다.

## 4. Preview 승인

- 같은 대화에서 Preview 전문을 보여준다. Preview에는 14필드 전체를 넣는다.
- 승인은 Preview 전문에 대한 명시 승인만 인정한다.
- 일반적 긍정·이전 대화 승인은 불인정이다.
- Preview가 바뀌면 재승인을 받는다.
- 승인 없이는 Create 0이다.
- 상시 범위(standing scope, RPL-225) 자동 승인은 이 Web 경로에 적용하지 않는다. 판정 코드는 Node·Shell 경로에만 있다. Web에서는 Preview마다 명시 승인을 받는다.

## 5. 생성 직전 검사

- 최소 입력은 SKILL.md E절 목록을 그대로 따른다.
- 최소 입력 7종: Project, Issue Type, Summary, Assignee, Priority, Product, Primary Repository.
- 단, 실제 Create Metadata에 `priority` 필드가 없으면 Priority는 요구하지 않고 요청에도 넣지 않는다(RPL-569).
- Assignee·Labels도 화면에 없으면 요청에서 빼고, Preview와 최종 보고에 보내지 않은 필드로 적는다.
- 화면이 Product `customfield_10108`·Component `customfield_10109`를 필수로 요구하면 이 경로로 만들지 않는다(Create 0). Task는 SKILL.md E.2 §8.3 경로를, Bug는 E.3 §8.3-X 경로를 쓰고, 그 밖의 유형은 유형별 활성화(Owner 결정)가 필요하다. 이슈 유형 ID는 Preview와 요청에 넣는다.
- Area는 최소 입력이 아니다.
- Area가 없으면 Description에 Not Verifiable로 적고, Create를 차단하지 않는다.
- 필수 필드 누락 시 Create 0이다.
- 실제 생성 요청 값이 승인된 Preview 원문과 일치하는지 대조한다.
- 불일치하면 Create 0이고 재승인을 받는다.

## 6. Create 1회

- 커넥터 생성 호출은 1회만 한다.
- 응답이 불명확하면 자동 재시도 금지다.
- 같은 조건으로 재검색한다.
- 재검색 후에도 불명확하면 BLOCKED로 남긴다.
- 보상 생성 금지다. 다른 티켓을 만들어 되돌리지 않는다.

## 7. Read-back 검증 (Project·Summary·URL 비교)

- 반환 Key가 `^RPL-[1-9][0-9]*$`에 맞는지 본다.
- Project가 RPL인지 본다.
- Summary가 승인된 값과 같은지 본다.
- URL이 반환 Key의 `/browse/` 경로인지 본다.
- 하나라도 다르면 성공으로 보지 않는다.

## 8. 보고 표기

- preview_id 해시 결합: NOT_RUN (이 경로는 SHA-256을 계산하지 않는다).
- Create 1회 Ledger: UNVERIFIED (외부 원장을 확인하지 않는다).
- 필수 필드 Hook: NOT_RUN (Hook을 실행하지 않는다).
- 최종 상태: 생성됨 · 1회 보장 미검증(UNVERIFIED).
- PASS·DONE 표기는 금지한다.
- 로컬 경로와 동등하다고 쓰지 않는다. 이 경로의 보증 수준은 로컬 경로보다 낮다.
