# Jira 업무 티켓 계획 — FX·jira-ticket 제품 계약

**상태:** 정본 v1.4 구조에 맞춘 설계 문서. Runtime 구현·Jira 설정 적용은 미완료.\
**정본 발효 상태:** v1.4는 Owner 수락·`main` 병합·발효 기록이 모두 끝나야 발효한다. 그 전까지는 v1.3이 유효하다.\
**적용 범위:** oh-my-ai를 사용하는 모든 제품·기술 업무. AI 전용 업무 모델이 아니다.\
**계층 거버넌스 정본:** [harness-foundation-docs — Portfolio Work Management Governance v1.4](https://github.com/ranikun-labs/harness-foundation-docs/blob/main/docs/governance/portfolio-work-management-governance.md) (§3.8 업무 계층, §7 티켓·PR·완료·병합). 아래는 요약이며, 충돌하면 정본이 우선한다.

## 사용자가 원하는 결과

새 기능을 대화 속 설명에만 남기지 않고, 처음 보는 사람도 다음을 추적할 수 있게 한다.

- 어떤 큰 결과(Epic)를 위한 일인가?
- 이 일은 사용자가 얻는 성과(Story)인가, 시스템 기능(Feature)인가?
- 각 Story·Feature는 어떻게 완료를 확인하는가?
- 실제 Jira에서 Parent 관계가 저장됐는가?

## 티켓 구조 (정본 v1.4 §3.8)

```text
Epic                         달성할 큰 목표
├── Story                    사용자·내부 소비자가 얻는 검증 가능한 성과
│   └── Sub-task             필요할 때만 분리하는 실행 업무
├── Feature                  시스템이 제공하는 기능·역량
│   └── Sub-task
└── Task / Bug / Research / Tech Debt   독립 기술·운영 업무
    └── Sub-task
```

- **Epic:** 여러 작업이 함께 달성할 사용자·제품 결과.
- **Story와 Feature는 같은 층이다.** 서로를 Parent로 연결하지 않는다. 관련이 있으면 `Relates`·`Blocks` Link를 쓴다.
- **Story vs Feature 선택:** Story는 "사용자가 무엇을 할 수 있게 되는가", Feature는 "시스템이 어떤 기능을 제공하는가"로 고른다. 크기 차이가 아니다. 같은 범위를 둘로 중복 등록하지 않는다.
- **Sub-task:** Story·Feature·Task의 내부 실행 단계. 별도 실행 책임·완료 조건·상태 추적·인계가 필요할 때만 만든다. 독립 기능의 티켓을 대신하지 않는다.
- **Portfolio·Workstream:** Issue Type이 아니라 논리 관리 단위다.

## 실행 단위와 PR (정본 v1.4 §7.1)

- PR 하나는 **Primary Jira 하나**의 결과만 담는다. 범위가 여러 저장소나 독립 PR로 나뉘면 티켓을 나눈다.
- 브랜치와 PR 제목에는 대표 키 1개만 넣는다. 관련 키는 PR 본문에 적는다.
- 대표 키는 실제 실행 단위(Task·Sub-task·Bug, 또는 직접 실행되는 Story·Feature)다. 상위 Epic 키를 실행 PR의 대표 키로 쓰지 않는다.

## FX와 jira-ticket의 목표 흐름

```text
요청·설계 논의
  → 기존 Jira 검색과 중복 확인
  → Epic / Story·Feature 분류 (Story·Feature는 같은 층)
  → 한국어 F1 티켓 미리보기
  → 명시적 Jira 쓰기 승인
  → 현재 Jira가 지원하는 Parent 관계로 생성
  → Issue Type·Parent·수락 기준 재조회
  → 사용자가 실행을 요청한 경우에만 jira-work / Worker로 인계
```

미리보기에는 최소한 각 티켓의 유형·제목·목적·범위·수락 기준·검증 방법·정확한 Parent 후보(Epic 또는 없음)·의존성(`Relates`·`Blocks` 포함)이 보여야 한다. 여러 Story·Feature를 한 번에 제안해도 각 Issue를 구분해 보여주고, 기존 승인 경계를 따른다.

생성 시 필수 필드가 Create Metadata에 노출되지 않거나 값을 확정할 수 없으면 생성하지 않고 `BLOCKED`로 보고한다. Legacy 경로로 우회하거나 일부 필드만 저장하지 않는다(정본 §11.1).

티켓 작성은 승인 후 Jira 기록을 만드는 단계다. 브랜치, 코드, PR, 상태 전환, Merge, 배포를 자동으로 승인하거나 시작하지 않는다. 기존 `jira-ticket`과 `jira-work`의 역할 분리는 유지한다.

## 완료와 병합 요약 (정본 v1.4 §7.2·§7.3)

| 유형 | 완료 방식 |
|---|---|
| Sub-task, Task | Primary PR 병합 후 Merge Gate가 반영 SHA를 확인하면 자동 완료할 수 있다. AC에 배포·제품 적용이 포함되면 자동 완료하지 않는다. |
| Story, Feature, Epic | 자동 완료 금지. 하위 업무가 끝나도 상위 목표·통합 AC를 따로 검증하고, 근거를 완료 댓글에 남긴 뒤 닫는다. |
| Bug, Research, Tech Debt | 자동 완료 대상이 아니다. 병합 근거를 확인한 뒤 수동으로 닫는다. |

- PR Close·Draft·리뷰 완료·CI PASS는 Jira 완료가 아니다.
- 병합 방식은 정본 §7.3을 따른다. oh-my-ai는 현재 `master`만 쓰므로 루트 Git 규칙의 rebase 규칙을 적용한다.

## 현재 Jira와의 차이

2026-11-25 RPL Issue Type 계층 조회 기준(정본 §3.8 근거): Epic은 계층 1, Story(10011)·Feature(10009)는 계층 0, Sub-task(10008)는 계층 -1이다.

- Story와 Feature가 같은 층이라는 사실은 확인됐다.
- Epic→Story/Feature, Story/Feature/Task→Sub-task Parent가 RPL 프로젝트에서 실제로 저장되는지는 이 문서만으로 단정하지 않는다. **UNKNOWN**이며, Create Metadata와 생성 후 재조회로 확인한다.
- Jira의 Work Type Scheme 순서가 Parent 구조에 영향을 줄 수 있다. RPL의 연결 Scheme과 순서는 아직 확인되지 않았다.
- 확인되지 않은 Parent를 Issue Link나 Sub-task로 가장하지 않는다.
- Parent가 저장되지 않으면 Epic 아래 직접 배치 가능성과 관리자 변경 영향을 비교해 Owner 결정으로 올린다.
- Jira 전역 설정 변경은 이 설계 문서나 Skill 호출로 승인되지 않는다.

공식 참고: [Work Type Schemes](https://support.atlassian.com/jira-cloud-administration/docs/add-edit-and-delete-an-issue-type-scheme/) · [Work Type hierarchy](https://support.atlassian.com/jira-cloud-administration/docs/configure-the-issue-type-hierarchy/)

## 구현 상태와 필요한 Runtime 연결

현재 `jira-ticket`의 공통 티켓 계약에는 목표·범위·수락 기준 등 14개 필드는 있지만, 계층 유형과 Parent를 일관되게 해결·검증하는 계약은 확인되지 않았다. 이 문서만으로 동작이 바뀌지는 않는다.

후속 구현에서 확인·보완할 접점은 다음과 같다.

1. FX가 새 기능 제안을 기존 Jira 업무에 연결할 때, 중복 검색과 Epic·Parent 후보를 함께 고른다.
2. `jira-ticket` 미리보기가 Issue Type과 실제 Parent 후보를 필수 표시한다.
3. Jira Writer가 해당 Project·Issue Type 조합에서 Parent를 저장할 수 있는지 메타데이터로 검증한다.
4. Project Scheme을 확인하지 못했으면 지원 여부를 UNKNOWN으로 표시한다. 확인된 지원 관계만 사용하고, 연결 도구가 허용하지 않는 관계로 위장하지 않는다.
5. 생성 후 실제 Issue Type·Parent·본문을 다시 조회해 미리보기와 대조한다.
6. 각 Story·Feature가 독립 수락 기준과 검증 증거를 갖는지 확인하고, 같은 범위를 Story와 Feature로 중복 등록하지 않았는지 확인한다.

실제 Jira G3 Create 경로에는 기존 Writer와 진행 중인 변경이 있을 수 있다. 이 문서는 해당 코드를 인수하거나 수정하지 않으며, 구현은 현재 Writer·승인·G3 Gate를 확인한 별도 Delta로 진행해야 한다.

## Source 경계

- Jira가 티켓·Parent·상태의 실제 기록을 소유한다.
- harness-foundation-docs가 공통 계층·거버넌스 기준을 소유한다.
- oh-my-ai가 요청 인식, 티켓 초안, 승인된 Create 연결을 구현한다.
- Confluence는 이 정본들로 연결되는 요약·문서 색인이다.

**문서화 완료는 Jira 설정 완료·티켓 생성 자동화·FX/Native Skill 적용 완료를 뜻하지 않는다.**
