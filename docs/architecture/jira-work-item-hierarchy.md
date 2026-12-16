# Jira 업무 티켓 계획 — FX·jira-ticket 제품 계약

**상태:** 사용자 승인 방향을 문서화한 설계. Runtime 구현·적용은 미완료.\
**적용 범위:** oh-my-ai를 사용하는 모든 제품·기술 업무. AI 전용 업무 모델이 아니다.\
**계층 거버넌스 정본:** [Portfolio Work Management Governance v1.4 §3.8 (harness-foundation-docs main)](https://github.com/ranikun-labs/harness-foundation-docs/blob/main/docs/governance/portfolio-work-management-governance.md) — 2026-12-14 발효. 이 문서의 계층 설명은 §3.8을 따른다.

## 사용자가 원하는 결과

새 기능을 대화 속 설명에만 남기지 않고, 처음 보는 사람도 다음을 추적할 수 있게 한다.

- 어떤 큰 결과(Epic)를 위한 일인가?
- 중간 Story로 묶을 만큼의 사용자 결과가 있는가?
- 어떤 Feature를 각각 만들고 어떻게 완료를 확인하는가?
- 실제 Jira에서 부모·자식 관계가 저장됐는가?

## 티켓 구조

```text
Epic                          (계층 1) 달성할 큰 목표
├── Story                     (계층 0) 사용자·내부 소비자가 얻는 검증 가능한 성과
│   └── Sub-task              (계층 -1) 필요할 때만 분리하는 실행 업무
├── Feature                   (계층 0) 시스템이 제공하는 기능·역량
│   └── Sub-task
└── Task / Bug / Research / Tech Debt   (계층 0) 독립 기술·운영 업무
    └── Sub-task
```

- **Epic:** 여러 작업이 함께 달성할 사용자·제품 결과.
- **Story:** 사용자·내부 소비자가 얻는 검증 가능한 성과. Feature와 같은 층이며 Feature의 Parent가 아니다.
- **Feature:** 시스템이 제공하는 기능·역량으로, 독립된 목표·범위·수락 기준·검증 증거를 갖는다. Story와 같은 층이며 Story의 Child가 아니다.
- **Story와 Feature를 연결할 때:** Parent로 묶지 않는다. 관련이 있으면 `Relates`·`Blocks` Link를 쓴다.
- **Sub-task:** 별도 실행 책임·완료 조건이 필요할 때만 만드는 실행 단계. 독립 기능의 티켓을 대신하지 않는다.

## FX와 jira-ticket의 목표 흐름

```text
요청·설계 논의
  → 기존 Jira 검색과 중복 확인
  → Epic / 선택적 Story / Feature 분류
  → 한국어 F1 티켓 미리보기
  → 명시적 Jira 쓰기 승인
  → 현재 Jira가 지원하는 Parent 관계로 생성
  → Issue Type·Parent·수락 기준 재조회
  → 사용자가 실행을 요청한 경우에만 jira-work / Worker로 인계
```

미리보기에는 최소한 각 티켓의 유형·제목·목적·범위·수락 기준·검증 방법·정확한 Parent 후보·의존성이 보여야 한다. 여러 Feature를 한 번에 제안해도 각 Issue를 구분해 보여주고, 기존 승인 경계를 따른다.

티켓 작성은 승인 후 Jira 기록을 만드는 단계다. 브랜치, 코드, PR, 상태 전환, Merge, 배포를 자동으로 승인하거나 시작하지 않는다. 기존 `jira-ticket`과 `jira-work`의 역할 분리는 유지한다.

## 현재 Jira와의 차이

Governance v1.4 §3.8(2026-11-25 RPL 계층 조회 기준)은 Epic을 계층 1, Story(10011)·Feature(10009)를 계층 0, Sub-task를 계층 -1로 둔다. Story와 Feature는 같은 층이므로 서로를 Parent로 연결하지 않는다. 이 규칙으로 2026-11-13 메타데이터 기준의 Story→Feature UNKNOWN 판정은 대체됐다.

- Story→Feature Parent 구조는 만들지 않는다. 관계가 필요하면 `Relates`·`Blocks` Link를 쓴다.
- Epic→Feature(계층 1→0)와 Epic→Story 관계의 실제 Parent 저장·재조회 가능성은 Create 전 실제 Create Metadata와 생성 후 재조회로 확인한다. 확인 전에는 지원으로 단정하지 않는다.
- 확인되지 않은 Parent를 Issue Link나 Sub-task로 가장하지 않는다.
- Parent 저장이 지원되지 않으면 왜곡 없는 직접 배치 가능성과 관리자 변경 영향을 비교해 Owner 결정으로 올린다.
- Jira 전역 설정 변경은 이 설계 문서나 Skill 호출로 승인되지 않는다.

공식 참고: [Work Type Schemes](https://support.atlassian.com/jira-cloud-administration/docs/add-edit-and-delete-an-issue-type-scheme/) · [Work Type hierarchy](https://support.atlassian.com/jira-cloud-administration/docs/configure-the-issue-type-hierarchy/)

## 구현 상태와 필요한 Runtime 연결

현재 `jira-ticket`의 공통 티켓 계약에는 목표·범위·수락 기준 등 14개 필드는 있지만, 계층 유형과 Parent를 일관되게 해결·검증하는 계약은 확인되지 않았다. 이 문서만으로 동작이 바뀌지는 않는다.

후속 구현에서 확인·보완할 접점은 다음과 같다.

1. FX가 새 기능 제안을 기존 Jira 업무에 연결할 때, 중복 검색과 Parent 후보를 함께 고른다.
2. `jira-ticket` 미리보기가 Issue Type과 실제 Parent 후보를 필수 표시한다.
3. Jira Writer가 해당 Project·Issue Type 조합에서 Parent를 저장할 수 있는지 메타데이터로 검증한다.
4. Project Scheme을 확인하지 못했으면 지원 여부를 UNKNOWN으로 표시한다. 확인된 지원 관계만 사용하고, 연결 도구가 허용하지 않는 관계로 위장하지 않는다.
5. 생성 후 실제 Issue Type·Parent·본문을 다시 조회해 미리보기와 대조한다.
6. 각 Feature가 독립 수락 기준과 검증 증거를 갖는지 확인한다.

실제 Jira G3 Create 경로에는 기존 Writer와 진행 중인 변경이 있을 수 있다. 이 문서는 해당 코드를 인수하거나 수정하지 않으며, 구현은 현재 Writer·승인·G3 Gate를 확인한 별도 Delta로 진행해야 한다.

## Source 경계

- Jira가 티켓·Parent·상태의 실제 기록을 소유한다.
- harness-foundation-docs가 공통 계층·거버넌스 기준을 소유한다.
- oh-my-ai가 요청 인식, 티켓 초안, 승인된 Create 연결을 구현한다.
- Confluence는 이 정본들로 연결되는 요약·문서 색인이다.

**문서화 완료는 Jira 설정 완료·티켓 생성 자동화·FX/Native Skill 적용 완료를 뜻하지 않는다.**
