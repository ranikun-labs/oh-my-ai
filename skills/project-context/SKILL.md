---
name: project-context
description: Use when starting a new session on a codebase, resuming interrupted work, after making an architectural or design decision, or before ending a session or creating a PR — to create, update, or checkpoint human-confirmed durable docs/context/ project context files.
metadata:
  source: born-here
  summary: 세션 간 설계 배경과 작업 상태를 이어주는 컨텍스트 관리
  routing:
    visibility: contextual
    risk_level: low
    task_types:
      - project-context
      - design-record
      - context-checkpoint
    triggers:
      - kind: keyword
        values:
          - docs/context
          - project-context
          - 하네스 context
          - 하네스 컨텍스트
          - context 기능
          - 컨텍스트 기능
          - 설계 저장
          - 설계를 파일에 저장
          - 결정 로그
      - kind: intent
        values:
          - preserve_design_context
          - update_project_context
    keywords:
      ko:
        - 컨텍스트
        - 설계 저장
        - 결정 로그
      en:
        - docs/context
        - project context
        - design record
    use_when:
      - 설계·결정 맥락을 docs/context에 장기 보존해야 하는 경우
      - 사용자가 하네스 context 기능이나 컨텍스트 파일 저장을 직접 언급한 경우
    do_not_use_when:
      - 단기 세션 전환용 붙여넣기 프롬프트만 필요한 경우
      - 일반 설계 상담만 요청했고 파일 저장·문서화 의도가 없는 경우
    requires:
      - human_confirmed_design_context
---

# Project Context — 생성·업데이트·체크포인트

## Overview

세션 간 컨텍스트 단절 문제를 해결하는 Human-confirmed Durable Context 관리 스킬.
`docs/context/<도메인>/<서비스>.md`를 생성·업데이트·체크포인트해서 장기 설계 배경과 결정 맥락을 보존한다.

**핵심 원칙: Context는 대화 Raw Log나 작업 전달 Artifact가 아니다.** 사용자 확인을 거친 결정 로그·설계 배경·파일 맵만 Durable Context로 저장한다.

- `CONTEXT CHECKPOINT`는 Structured Handoff Candidate가 아니다.
- Worker에게 현재 Task 실행을 위임할 때는 `handoff-prompt`를 사용한다.
- Context는 사용자 확인을 거쳐 Durable Context로 저장한다.

---

## 모드 선택

```
docs/context/ 파일 있음? ─── YES ──→ [UPDATE] 또는 [CONTEXT CHECKPOINT]
        │                                    │
        NO                          세션 끝/PR 전? ─── YES ──→ [CONTEXT CHECKPOINT]
        │                                    │
        ↓                                   NO
    [CREATE]                            [UPDATE] (결정 로그만)
```

---

## 파일 경로 규칙

```
docs/context/<도메인>/<서비스>.md
```

**도메인 결정 순서:**
1. 현재 git 브랜치 → 이슈 트래커 항목 → 상위 작업 (`<ISSUE-123>` → parent `<EPIC-456>` → `<domain-name>`)
2. 작업 디렉토리명 (`audit/`, `url-scanner/` 등)
3. 모호하면 사용자에게 확인

**예시:**
- `docs/context/db-migration/audit.md`
- `docs/context/url-scanner/request-collapsing.md`
- `docs/context/console/audit-targetid.md`

---

## [CREATE] 신규 생성

컨텍스트 파일이 없을 때.

1. 도메인·서비스명 결정 (위 경로 규칙 따라)
2. 아래 템플릿으로 생성
3. 현재 브랜치·이슈 트래커·알려진 상태로 채움
4. 사용자 확인 후 파일 작성

### 템플릿

```markdown
---
module: <서비스명>
last_updated: <YYYY-MM-DD>
issue_parent: <EPIC-456> (<상위 작업 제목>)
branch: <현재 브랜치>
---

## 현재 상태

| 작업 | 이슈 | 상태 | 비고 |
|------|------|------|------|
| ...  | ...  | ⏳   |      |

## 핵심 결정 로그

> 결정 칸에는 결정 제목 + docs 레포 기록 링크만, 이유 칸에는 근거 링크만 둔다. 원문을 여기 복사하지 않는다(ADR-0008 §4, [UPDATE] 절과 같은 규칙).

| 날짜 | 결정 | 이유 |
|------|------|------|

## 파일 맵

```
<서비스>/
├── ...  # 주요 파일과 역할
```

## 남은 태스크

| # | 작업 | 파일 |
|---|------|------|

## CONTEXT CHECKPOINT

> 이어받는 쪽: 현재 HEAD가 "검수·시험이 묶인 SHA"와 다르면 `git diff --stat <SHA>..HEAD`를 본다. 맥락 문서만 바뀌었으면 시험은 다시 돌리지 않고 그 사실을 적고, 아니면 다시 확인한다. 검수 결과는 새 HEAD의 것으로 옮겨 적지 않는다. 결정의 이유는 이미 읽을 수 있는 범위의 원문에서 확인한다(권한 요청·clone·전체 검색 금지, 비공개 원문을 공개 저장소에 옮기지 않음). 목록 조회가 막혀도 경로를 알면 파일 읽기를 한 번 시도하고, 안 되면 추측하지 말고 "이유 미확인"으로 적는다.

- 마지막 확인 시점: <YYYY-MM-DD>
- 관측한 HEAD: <전체 SHA> (<YYYY-MM-DDTHH:MM:SSZ>, 이 문서를 커밋하기 전. 사람이 보는 값이며 체크포인트 재사용 판정 근거로 넣지 않는다)
- 검수·시험이 묶인 SHA: <검수·시험 이름과 결과> @ <전체 SHA> (안 했으면 NOT_RUN)
- 하지 말 것: <바꾸거나 실행하면 안 되는 것 또는 없음>
- 확인된 현재 상태: <완료·진행·미착수 상태>
- 확인된 주요 결정: <결정 제목 + docs 레포 기록 링크> (원문·이유를 직접 쓰지 않는다)
- 확인된 Risk·Blocker: <장기 보존할 위험 또는 없음>
- Promotion Source: <사용자가 검토한 Result/PR/결정 출처>
```

---

## [UPDATE] 결정 로그 추가

세션 중 아키텍처·설계 결정을 내렸을 때.

1. 기존 파일 Read
2. 결정 원문은 연결된 docs 레포의 Owner 결정 기록에 한 번만 적는다(ADR-0008 §4). 연결 docs 레포가 불확실하면 원문을 쓰지 말고 Owner에게 묻는다.
3. `핵심 결정 로그` 테이블에 행 추가:
   - 날짜: 오늘
   - 결정: 결정 제목 + docs 레포 기록 링크 (원문 복사 금지)
   - 이유: 근거 링크 (근거 원문 복사 금지)
4. `현재 상태` 표 상태 변경 있으면 업데이트
5. Risk·Blocker 또는 구현·검증 상태 변경이 있으면 관련 섹션 갱신
6. 사용자 확인 후 반영하고 `last_updated` 갱신

---

## [CONTEXT CHECKPOINT] 세션 종료·PR 전

현재까지 확인된 Durable Context가 실제 작업 상태보다 오래되지 않도록 체크포인트를 갱신한다.

1. 기존 파일 Read
2. `현재 상태` 표 갱신 (이번 세션에서 완료된 것 ✅, 새로 시작된 것 🔄)
3. `남은 태스크` 갱신
4. `CONTEXT CHECKPOINT` 갱신:
   - 사용자가 확인한 현재 상태와 주요 결정
   - 관측한 HEAD 전체 SHA와 시각, 검수·시험이 묶인 SHA, 하지 말 것. 예전 문서에 이 칸이나 "이어받는 쪽" 안내가 없으면 템플릿대로 추가한다
   - 장기 보존해야 하는 Risk·Blocker
   - Promotion Source
5. docs 레포에 기록되지 않은 Owner 결정 목록을 사용자에게 보여준다(없으면 "없음"). 목록만 보여주고 결정 원문은 여기 적지 않는다(ADR-0008 §3.5).
6. `last_updated` 갱신
7. 사용자 확인 후 Durable Context로 저장
8. Durable Context 저장이 성공한 뒤에만 Guard 상태를 해결(`BASE_REF`는 그 저장소의 통합 브랜치로 바꾼다. 예시의 `dev`는 oh-my-ai 기준):

```bash
BASE_REF=refs/remotes/origin/dev
printf '{"base":"%s","head":"%s","tree":"%s"}\n' \
  "$(git rev-parse "$BASE_REF")" "$(git rev-parse HEAD)" "$(git rev-parse 'HEAD^{tree}')" \
  | oh-my-ai context-checkpoint resolve checkpointed \
    --promotion-source context-checkpoint-<YYYYMMDD>-<short-slug> \
    --evidence-stdin --base-ref "$BASE_REF"
```

`promotion-source`는 절대 경로, URL, Secret·Token·Credential이 아닌 opaque local identifier
또는 sanitized local reference만 사용한다. 명령이 실패하면 `checkpointed`로 보고하지 않고
Guard 상태를 unresolved로 유지한다.

`CONTEXT CHECKPOINT`는 장기 맥락 갱신이며 Worker 실행 지시문이 아니다. 현재 Task를 다음 Worker Session에 전달해야 하면 최신 Context를 준비한 뒤 `handoff-prompt`로 Structured Handoff Candidate를 별도 생성한다.

세션 간 전달 시에는 결정·현재 상태·다음 행동에 각각 원본 경로와 revision 또는 관측 시각을 연결한다. 다음 세션은 원본과 현재 업무 상태를 확인해 내용을 이어받는다. 결정의 소유자나 적용 범위를 확인하지 못한 항목은 미확인으로 표시한다. 유효한 기록이 상충하면 선택한 값으로 덮지 말고 근거와 새 판단이 필요한 지점을 남긴다.

고정 Git 근거를 재사용하기 전 기존 체크포인트의 `base`, `head`, `tree` 전체 SHA를 담은 JSON을 다음 읽기 전용 사전 점검에 전달할 수 있다. `--base-ref`에는 현재 목적에 맞는 로컬 브랜치 또는 원격 추적 ref를 지정한다.

```bash
oh-my-ai context-checkpoint handoff-preflight --recorded-source --base-ref refs/remotes/origin/dev --json
```

`LOCAL_SOURCE_MATCH`일 때만 `reuse_eligible: true`다. `NOT_REUSABLE`이면 `reuse_eligible: false`, `allow_handoff: false`, `hard_block: true`가 되어 Handoff가 막히고 해당 근거는 재사용하지 않는다. 재사용 판정(`handoff-preflight`)의 기준값은 마지막 해결 때 기록된 source다. 현재 Git 상태로 기준을 다시 만들지 않는다. `--evidence-stdin`은 호출자의 주장일 뿐이며 기록된 값과 같아야 한다(`evidence_mismatch`). 기록이 없으면 `checkpoint_source_not_recorded`로 재사용을 주장하지 않고 Handoff는 advisory로 유지된다. Source 기록은 `resolve checkpointed|no-update --evidence-stdin --base-ref <local-ref>`로 한다. 근거가 `NOT_REUSABLE`이면 상태 기록 전에 해결을 거부한다(`reason_code: source_evidence_not_reusable`). 근거 옵션을 생략한 해결은 source를 기록하지 않는다.

Git이 일부 경로의 변경을 숨길 수 있는 index 설정(`assume-unchanged`, `skip-worktree`)은 확인 불가로 거부한다. Git 명령이 시간 초과되면 `git_timeout`, 출력 한도를 넘으면 `git_output_limit`, 그 밖의 실패는 `git_unavailable`·`git_failed`로 구분해 보고하며 모두 거부한다. 출력 한도는 64 MiB다.

**검사 범위 밖**: `.gitignore`로 제외된 경로(ignored path)의 변경은 `git status --untracked-files=all`이 보고하지 않으므로 이 검사가 판정하지 않는다. 생성물·캐시처럼 ignore된 파일이 근거 판단에 필요하면 별도로 확인한다.

승인 효력은 항상 `NOT_VERIFIED`이며, 원격 ref의 최신 여부·Writer 소유권·Native Resume/Compact는 별도 확인한다.

예를 들어 승인된 Git 설계의 새 revision에서 완료 기준이 바뀌었지만 Confluence 요약의 최신 읽기 버전에 이전 기준이 남아 있다면, 두 원본의 경로와 revision/버전, 달라진 조건, 담당 Owner를 함께 남긴다. 다음 세션에서는 이를 갱신 후보로 읽는다. 실제 문서 갱신은 대상 문서와 승인 범위를 확인한 뒤 `work-record-sync`의 쓰기 전 재조회와 변경 후 검증 절차를 따른다.



---

## Context 갱신 사건

모든 대화를 저장하지 않는다. 다음 사건에서 기존 CREATE 또는 UPDATE 흐름을 사용한다.

- 작업 시작
- Scope 또는 주요 Decision 변경
- Risk·Blocker 발견
- 구현 또는 검증 완료
- PR·Merge 전
- Session 종료 또는 Handoff 전

---

## Result Promotion 경계

Worker Result는 Durable Context가 아니라 Evidence Candidate다. 다음 순서를 지킨다.

```text
Result
→ Context Update Candidate
→ Human Review
→ Promotion
```

- Promotion 승인 주체는 사용자다.
- Promotion Source를 Context에 기록한다.
- 기존 Durable Context와 충돌하면 자동으로 덮어쓰지 않고 사용자에게 충돌을 제시한다.
- Reject된 Result는 Promotion하지 않는다.
- 승인 전 Candidate를 Confirmed Fact나 Durable Context로 표현하지 않는다.

## 연결 작업 보기

여러 작업 도구의 현황을 한눈에 볼 필요가 있으면 Jira, PR, CI, 독립 리뷰, merge, runtime, handoff와 evidence의 기존 출처를 연결한 짧은 사람용 보기를 만들 수 있다. 이 보기는 원본 기록을 대체하지 않는 읽기 전용 요약이며, 새 레코드를 만들거나 갱신하지 않는다.

- 보기를 모은 실제 시각(`observed_at`)과 각 원본의 `updated_at`은 따로 적는다. 원본 갱신 시각을 관찰 시각으로 대신 쓰지 않는다. 관찰 시각을 확인할 수 없으면 `UNKNOWN`으로 남긴다.
- Jira의 업무 상태와 Source/PR, 검증, merge, runtime, handoff 상태를 서로 다른 사실로 표시한다. 한 상태에서 다른 상태를 추론하지 않는다.
- 각 사실에 원본 링크 또는 식별자, 관찰 시각, 그리고 적용되는 경우 원본 `updated_at`을 붙인다. `UNKNOWN`이나 `NOT_RUN`은 그대로 표시하고 성공으로 간주하지 않는다.
- 그 보기의 정보를 바탕으로 행동하기 전에는 해당 출처를 다시 열어 결정에 필요한 사실을 새로 확인한다. 갱신되지 않은 관찰은 오래된 정보로 표시한다.
- 보기의 생성·갱신은 Context의 자동 쓰기나 승격 권한을 주지 않는다. Durable Context에 저장하거나 기존 기록을 바꾸려면 각각의 기존 사용자 확인 및 승인 경계를 따른다.

---

## 발동 시점 요약

| 상황 | 모드 |
|------|------|
| 세션 시작 + `[HARNESS:context]` 목록 보임 | 목록에서 관련 파일 Read |
| 세션 시작 + context 파일 없음 | CREATE (사용자 확인 후 저장) |
| 중요 결정 내린 직후 | UPDATE (결정 로그) |
| Scope·Risk·구현·검증 상태 변경 | UPDATE |
| 세션 종료 / PR 생성 전 | CONTEXT CHECKPOINT |
| 새 기능·서비스 착수 | CREATE |

---

## 흔한 실수

| 실수 | 올바른 방법 |
|------|-------------|
| 대화 Raw Log를 그대로 저장 | 사용자 확인을 거친 장기 맥락만 선별 |
| Context에 Worker 실행 지시문 작성 | `handoff-prompt`로 Structured Handoff Candidate 생성 |
| Result를 자동 반영 | Candidate → Human Review → Promotion 순서 준수 |
| 세션 끝에 체크포인트 누락 | PR 커밋 전에 Context 최신성 확인 |
| 도메인 구분 없이 flat하게 | `docs/context/<도메인>/` 하위로 분류 |
