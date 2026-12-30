# Execution Policy

파일을 직접 수정할지 여부는 사용자별 `execution mode`로 제어한다. shared harness는 특정 사용자의 코드 작성 방식을 강제하지 않는다.

## 설정 목록 (카탈로그)

사람마다 바꿀 수 있는 설정을 한곳에 모은 요약표다. 상세는 아래 각 절에 둔다. **새 설정을 추가하면 이 표에 한 줄을 추가하는 것이 규칙이다.** 표는 요약이고 절이 상세다.

| 키 | 값 (기본값) | 효과 | 바꾸는 법 |
|---|---|---|---|
| `HARNESS_PRESET` | `careful` \| `standard` \| `delegate` (`standard`) | 아래 3개 설정의 기본값을 한 번에 고르는 묶음 | 환경 변수 또는 프로필 줄 |
| `HARNESS_EXECUTION_MODE` | `suggest-only` \| `patch-with-approval` \| `auto-apply` (`patch-with-approval`) | AI가 파일을 직접 고칠지, 승인 후 고칠지, 제안만 할지 | 환경 변수 또는 프로필 줄 |
| `HARNESS_APPROVAL_LEVEL` | `careful` \| `report` \| `delegate` (`report`) | 어디까지 Owner에게 묻고 어디부터 보고만 할지 | 환경 변수 또는 프로필 줄 |
| `HARNESS_RUN_MODE` | `goal` \| `step` (`goal`) | 끝까지 구현하고 검수는 마지막에 한 번 받을지, 작업 단위로 검수·확인할지 | 환경 변수 또는 프로필 줄 |

- 환경 변수는 셸에서 `HARNESS_RUN_MODE=step` 식으로 지정한다. 프로필 줄은 `profiles/local/<profile>/PROFILE.md`에 같은 형식으로 적고 `HARNESS_PROFILE=<profile>`을 지정한다.
- 현재 값과 출처(env | profile | preset | default)는 `ohmyai status`와 `ohmyai doctor`로 본다.
- 결정 순서는 모든 키가 같다. 개별 키(환경 변수 > 프로필 줄) > 기본값 묶음(`HARNESS_PRESET`) > 기본값.

## 기본값 묶음 (Preset)

`HARNESS_PRESET`은 위 3개 설정의 기본값을 한 번에 정하는 묶음이다 (RPL-350). 값은 `careful` | `standard` | `delegate`, 기본값은 `standard`다. `standard`는 묶음을 쓰지 않을 때의 기본값과 같다.

| 묶음 | HARNESS_EXECUTION_MODE | HARNESS_APPROVAL_LEVEL | HARNESS_RUN_MODE |
|---|---|---|---|
| careful (꼼꼼) | patch-with-approval | careful | step |
| standard (기본) | patch-with-approval | report | goal |
| delegate (위임) | auto-apply | delegate | goal |

- `careful`의 실행 모드가 `suggest-only`가 아닌 이유: 묶음은 "자주 묻는" 쪽이지 "AI가 파일을 못 고치는" 쪽이 아니다. 파일을 아예 고치지 않게 하려면 `HARNESS_EXECUTION_MODE=suggest-only`를 따로 지정한다.
- 개별 키를 지정하면 묶음보다 우선한다. 예: `HARNESS_PRESET=delegate`와 `HARNESS_RUN_MODE=step`을 함께 쓰면 진행 방식은 `step`이고 나머지는 `delegate` 묶음 값이다.
- **어떤 묶음도 아래 승인 레벨 절의 고정 Owner 확인 목록, 보호 규칙 파일 규칙, 병합 경계(통합 브랜치·rebase·SHA 고정·Owner 확인 경로)를 완화하지 않는다. 검수 결과 요구는 저장소의 `review.mode=required`가 정한다(RPL-401).** 묶음은 위 3개 키의 기본값만 정한다. 테스트(`scripts/test-approval-level.mjs`)가 이 사실과 표의 값이 코드(`PRESETS`)와 같음을 고정한다.
- 알 수 없는 값은 `standard`로 취급하고 `ohmyai status`·`doctor`가 경고한다. 알 수 없는 값을 `delegate`로 올리지 않는다.
- 묶음 결정 순서: 환경 변수 `HARNESS_PRESET` > 프로필의 `HARNESS_PRESET=<값>` 줄 > 기본값 `standard`.
- 변경 금지: AI는 이 값을 바꾸지 않는다. 승인 레벨 가드(`scripts/lib/approval-level-guard.mjs`)가 `HARNESS_PRESET` 대입도 같은 방식으로 거부하고 읽기·검색은 허용한다. 이 훅도 advisory이며 보안 경계가 아니다.

## 기본값

shared 기본값은 `patch-with-approval`이다. (`HARNESS_PRESET`을 쓰면 묶음의 값이 이 기본값을 대신한다. 위 "기본값 묶음" 참고.)

## 모드

### `suggest-only`
- 파일을 직접 수정하지 않는다.
- 변경 전/후, diff, patch, 명령어만 제시한다.
- 사용자가 직접 타이핑하거나 별도로 적용한다.
- 학습 목적이나 강한 통제 선호에 적합하다.

### `patch-with-approval`
- 변경 계획과 diff 또는 적용 범위를 먼저 제시한다.
- 사용자 승인 후 파일을 수정한다.
- shared harness의 기본값이다.

### `auto-apply`
- 명시된 작업 범위 안에서 파일을 직접 수정한다.
- destructive command, secret 노출, generated file 직접 수정, 기존 미커밋 변경 덮어쓰기는 금지한다.
- 수정 후 변경 파일, 검증 결과, 남은 리스크를 보고한다.

## Override

- 환경 변수: `HARNESS_EXECUTION_MODE=suggest-only|patch-with-approval|auto-apply`
- profile 문서: `profiles/local/<profile>/PROFILE.md` 또는 레포 밖 private profile
- 명시적 사용자 지시가 있으면 해당 지시가 우선한다.
- 결정 순서: 환경 변수 > 프로필 줄 > `HARNESS_PRESET` 묶음 값 > 기본값.

## 승인 레벨 (Approval level)

실행 모드(위)와 별개 축이다. 실행 모드는 "파일을 직접 고칠지", 승인 레벨은 "어디까지 Owner에게 묻고 어디부터 보고만 할지"를 정한다. 레벨은 옵션 묶음(preset)이고, 개별 옵션은 명시 지시로 덮어쓸 수 있다. 실행 모드는 레벨과 무관하게 따로 정한다.

키는 `HARNESS_APPROVAL_LEVEL`, 값은 `careful` | `report` | `delegate`, 기본값은 `report`다.

| 항목 | careful (꼼꼼) | report (보고형, 기본) | delegate (위임) |
|---|---|---|---|
| PR 생성·병합·Jira 쓰기 | 매번 Owner 확인 | 고정 목록만 확인. 나머지는 같은 HEAD의 필수 체크 통과 후 병합하고 보고(검수 모드가 required인 저장소는 같은 HEAD의 검수 기록(PR 코멘트, Writer·Reviewer 분리)도 필요. GitHub 승인은 요구하지 않는다). Jira 신규 생성은 Preview 승인(아래 Jira 티켓 생성 계약. Task 상시 범위 조건이 맞으면 생략) | report와 같음 (병합 확인 범위는 같다). Jira 신규 생성은 Preview 승인(아래 Jira 티켓 생성 계약. Task 상시 범위 조건이 맞으면 생략) |
| 보고 시점 | 단계마다 | batch 끝 | batch 끝 |
| 결정 질문 | 하나씩 | 묶어서 | 되돌릴 수 있는 설계 선택은 AI 추천안으로 정하고 보고 |
| Jira 후속 티켓 | 확인 후 생성 | 제안 후 생성 | 기존 티켓 재사용은 묻지 않음. 신규 생성은 Preview 승인(preview_id) 후 생성(Task 상시 범위 예외는 아래 "Jira 티켓 생성 계약") |
| 다음 작업 | 매번 확인 | `goal`이면 승인된 Objective 안의 READY는 묻지 않고 이어감. `step`이거나 Objective·승인 범위 밖이면 확인 | 같은 승인 Objective 안의 READY 작업은 자동으로 이어감 |
| MINOR 후속 티켓 | 건별 질문 | 묶어서 1회 질문 | 재사용은 묻지 않음. 신규 생성은 Preview 승인 후 생성하고 보고 |
| 진행 보고 빈도 | 단계마다 | 묶음 끝에 1회 | 묶음 끝에 1회 |
| Writer·검수 모델 | 활성 모델 정책(개인 정책 파일)을 따름 | 활성 모델 정책을 따름 | 활성 모델 정책을 따름 |

`report`는 `instructions/harness.md`의 "보고만 하는 병합"(RPL-316) 규칙과 같고, `delegate`도 병합 확인 범위는 같다. `delegate`가 더 넓히는 것은 기존 티켓 재사용, 되돌릴 수 있는 설계 선택, 그리고 진행 방식이 `step`이어도 같은 Objective 안의 다음 READY 작업을 자동으로 이어가는 것이다. `goal`에서는 `report`도 같은 READY를 이어간다. 신규 티켓 생성은 `delegate`에서도 Preview 승인이 필요하다(아래 Jira 티켓 생성 계약).

위 세 행(RPL-326)은 반복 질문을 기본값으로 정한 것이다. 진행 보고 빈도에서도 즉시 보고 경계(`docs/harness/batch-report-composition.md`)는 모든 레벨에서 유지한다. 모델은 개인 정책 파일 내용을 이 문서에 옮기지 않고 정책을 따른다는 사실만 둔다. 이 기본값 중 어느 것도 아래 고정 목록을 건너뛰게 하지 못하고, 새 세션 생성은 모든 레벨에서 Owner만 한다.

### 모든 레벨의 고정 목록 (완화 금지)

- 운영 배포·운영 설정, PROD DB 마이그레이션(DEV는 사전 검사 통과 시 CD 자동 적용, 파괴적 변경은 승인 주석 필수), main 승격, 비밀값, 보호 규칙 파일, 실제 제품(서비스)의 보안·권한·인증
- PROD = 운영 트래픽·운영 데이터를 가진 DB. PROD와 같은 DB·클러스터를 공유하거나 판정이 애매하면 PROD로 본다.
- DEV 자동 적용은 해당 저장소 CD에 사전 검사가 있을 때만 한다. 없으면 Owner 확인.
- dev 병합은 PROD 적용 승인이 아니다.
- 필수 체크나 보호 규칙 게이트를 없애거나 약화하는 변경
- 병합 가드가 Owner 확인 경로로 판정하는 파일(보호 규칙 파일·신뢰 루트·`owner_confirm_paths`·보안 키워드). 정본은 `instructions/harness.md` "보고만 하는 병합"과 코드(`isOwnerConfirmPath`)다.
- 해당 여부가 애매한 경우 (Owner 확인으로 본다)
- 독립 검수는 권장(ADVISORY 기본)이다. 저장소가 `review.mode=required`를 켜면 AI 독립 검수가 필수다(Writer·Reviewer 분리, 같은 HEAD의 검수 기록을 PR에 최소 기록. 하네스 실행 정책 확인이며 위조 방지·서버 강제가 아니다. 다른 사람의 GitHub 승인은 요구하지 않는다). 검수를 하지 않으면 NOT_RUN/SKIPPED로 적고 PASS·MERGE_READY로 쓰지 않는다. 세션 간 전달(relay)은 병합 승인을 만들지 않는다(RPL-296). senior의 MAJOR 규칙도 그대로다.

정책에 등록된 저장소의 로그인·인증 코드를 dev에 병합할 때만 `docs/contracts/review-merge-responsibility.md` 8.2절 조건(같은 HEAD의 보안 검수와 체크 통과)이 Owner 확인을 대신한다(RPL-674). 승인 레벨과 무관하다.

### 레벨 결정 순서

1. 환경 변수 `HARNESS_APPROVAL_LEVEL`
2. `profiles/local/<profile>/PROFILE.md`의 `HARNESS_APPROVAL_LEVEL=<값>` 줄 (`HARNESS_PROFILE`이 있을 때)
3. `HARNESS_PRESET` 묶음 값 (묶음을 명시했을 때)
4. 기본값 `report`

알 수 없는 값은 `report`로 취급하고 `ohmyai status`·`doctor`가 경고한다. 알 수 없는 값을 `delegate`로 올리지 않는다.

### 레벨 변경 금지

AI는 레벨을 바꾸지 않는다. 레벨 변경은 Owner만 한다. AI가 파일 편집이나 셸 명령으로 `HARNESS_APPROVAL_LEVEL`에 값을 대입하려 하면 Claude PreToolUse 훅(`scripts/lib/approval-level-guard.mjs`)이 거부한다. 키를 읽거나 검색하는 것은 허용한다.

이 훅은 실수 방지용 advisory이며 보안 경계가 아니다. base64 디코드·`eval`·스크립트 안에서 키 이름을 조립하는 간접 쓰기, 다른 도구나 MCP를 통한 쓰기는 막지 못한다.

## Jira 티켓 생성 계약 (RPL-225)

승인 레벨과 무관하게 적용한다. 정본 절차는 `skills/jira-ticket/SKILL.md`다. 이 절은 세 문서가 같은 말을 하도록 정한 요약이다.

1. 기존 티켓 검색과 재사용은 묻지 않는다. 같은 범위의 티켓이 있으면 그 번호를 쓴다(Owner 승인 2026-12-20). 검색은 RPL 프로젝트 전체(JQL)이며 특정 에픽·상위·세션으로 제한하지 않고, 상위가 없는 티켓도 포함한다.
2. 신규 생성은 `jira-ticket`의 Preview와 현재 `preview_id` 승인이 있어야 한다. `careful`이면 건별 Preview 승인이다. `report`·`delegate`는 Task이고 정본 §8.3 상시 범위 근거(start 입력 `authority`, 구조화된 필수 항목. 설정 레벨보다 높이지 않는다)·발효·중복 없음·메타데이터 검증·요청 ID 사용 가능이 모두 맞을 때만 건별 승인 없이 생성한다(RPL-225). 조건 밖이면 건별 승인이다. Bug도 발효된 정본 §8.3-X와 Bug 전용 상시 범위 근거(`authority.issue_type: "Bug"`)가 맞으면 같은 기준이다. Task의 발효·승인 근거로 Bug를 만들 수 없고 그 반대도 안 된다. 담당자·시작일 근거나 본문 3항목(현재 동작·기대 동작·재현 조건)이 없으면 승인으로 우회하지 않고 막고 묻는다. Sub-task는 정본 확장 발효 뒤에만 대상이다. 중복 검색·메타데이터 검증·Create 1회·결과 검증은 그대로다. 승인 객체에 standing 근거를 넣는 호출은 거부한다.
3. 생성 승인은 구현 승인이 아니다. 생성 후 반환 Key를 read-back으로 확인하고, 실행 권한은 따로 판정한다. 기존 티켓·상위와 별개인 완료 조건이 있을 때만 새로 만들고(없으면 기존 티켓에 기록), 신규 티켓은 Preview에서 상위(Parent, 없으면 이유)와 관련 이슈 링크를 정하고, 생성 후 read-back으로 상위·링크가 승인된 Preview와 같은지 확인한다(계층 기준은 Foundation Portfolio Governance v1.4 §3.8을 따른다). 이 절차는 세션이 Jira 도구를 직접 호출해 티켓을 만들 때도 같다.
4. 실행 권한 판정(연결 조건, 네 가지 모두 충족. 예외 대상은 jira-ticket Preview 승인으로 생성·read-back 확인된 티켓): (a) 승인된 Preview의 parent 키가 현재 위임된 Objective의 Primary Jira와 같다, (b) 그 Objective에 대한 Owner 원문(승인 기록)이 이 하위 작업 종류를 포함한다. 연결할 때 보고에 Owner 원문 인용 1줄과 출처(Jira 코멘트 ID 또는 대화 위치)를 남기고, 인용할 수 없으면 확인 못 함으로 보고하고 1회 묻는다. (c) Repo가 같다. (d) 작업할 Writer가 위임된 Objective의 Writer와 같다. 넷이 모두 확인되면 착수 질문 없이 `dev-main-flow`로 잇되, 작업 대상은 위임된 parent Primary 그대로다(Primary). 새 하위 티켓은 추적·기록용 참조로만 연결하고, 그 티켓을 자기 Primary로 하는 별도 실행은 새 Writer 배정으로 하며, 한 Writer 세션은 Primary를 바꾸지 않는다(Foundation harness-foundation-docs docs/governance/ai-session-governance.md §3, §4.1). 기존 Owner 승인 원문이 그 하위 작업을 포함하면 새 Owner 승인이나 착수 질문 없이 배정해 진행하고, 포함 근거로 Owner 원문 인용 1줄과 출처를 남긴다. 포함하지 않거나 인용할 수 없으면 새 Owner 승인을 1회 묻는다. 하위 작업 1개는 PR 1개다. 이 별도 실행은 Writer 동일 조건과 무관하다(그 조건은 parent Primary 연결에만 적용). 하나라도 확인하지 못하면 연결하지 않고 티켓 번호와 함께 착수 여부를 1회 묻는다. 이 조건은 `docs/harness/communication-spec.md` 6.2.1 좁은 예외와 같다.
5. 이 연결은 권한을 늘리지 않는다. 고정 목록(보호 경로·보안·권한·인증·PROD 등)과 Owner Gate는 그대로 적용된다.
6. Codex에서는 `dev-main-flow` 암묵 호출이 금지이므로(`allow_implicit_invocation: false`), 이어서 실행할 명시 호출을 1회 제안하고 기다린다.

## 진행 방식 (Run mode)

실행 모드·승인 레벨과 별개 축이다. 정하는 것은 "언제 멈추고, 언제 검수하고, 언제 보고하는지"다.

키는 `HARNESS_RUN_MODE`, 값은 `step` | `goal`, 기본값은 `goal`이다 (RPL-349, Owner 결정 2026-12-08).

- `goal`: 승인된 Objective 안의 일을 끝까지 구현하고 검수는 마지막에 한 번만 받는다.
  - 구현을 모두 먼저 하고, 독립 작업은 병렬로 한다.
  - Writer가 테스트와 CI까지 확인한다.
  - 독립 검수는(기본 권장, required 저장소와 고위험 필수 게이트는 필수) 마지막에 1번, 그 목표의 모든 PR과 고정 HEAD를 묶어서 받는다.
  - BLOCKER나 게이트 MAJOR가 나오면 같은 Writer가 고치고, 바뀐 부분만 Delta 검수를 1번 받는다.
  - 병합은 승인 레벨 규칙을 따른다.
  - 보고는 목표 단위로 1번 한다.
  - 멈추는 조건은 아래 최소 목록이다. 이 목록은 최소치이며, dev-main-flow·adaptive-goal-closure의 Stop/Block 조건과 `careful` 레벨은 그대로 따른다. 반드시 멈추는 경우:
    - 고정 목록의 Owner 확인 대상
    - 승인·범위·담당이 없거나 모호할 때 (해당 범위만 BLOCKED로 두고, 독립된 나머지는 계속한다)
    - 고정 목록 밖이지만 Owner 결정이 필요한 새 범위나 설계 판단 (티켓을 먼저 제안한다)
    - 전체 Run을 막는 실제 차단(모든 쓰기·읽기 불가 등). 개별 Writer·Lane 차단은 해당 Lane만 BLOCKED로 두고 독립 READY를 계속한다
    - 예산·Runtime 한도 도달
    - 같은 작업 2회 실패 (해당 Lane만 BLOCKED. 전체 Run 종료 사유가 아니다)
  - 결과가 불명확한 원격 쓰기는 자동으로 재시도하지 않는다. 2회 실패 규칙은 재시도 허용이 아니라 멈추는 시점을 정할 뿐이다.
- `step`: 지금 방식이다. 작업 단위로 검수·보고하고, 다음 작업으로 넘어갈 때 확인한다.

자연어 요청으로도 끝까지 진행하는 것은 Claude 기준이다. Codex는 Codex 정책대로 긴 실행은 명시 호출만 한다.

한 번만 덮어쓰기: `/dev-main-flow goal`·`/dev-main-flow step` (Codex는 `$dev-main-flow goal|step`). 그 실행에만 적용한다.

goal의 연속 실행은 Owner가 승인한 Objective에만 적용한다. 명시 호출이든 자연어 요청이든 같다(2026-12-08 Owner 결정, RPL-349 Jira 코멘트 11182). 승인된 Objective가 없거나 범위가 모호하면 실행하지 않고 묻는다. AI가 스스로 제안한 dev-main-flow 호출(암묵 호출)은 여전히 제안만 한다. Codex `allow_implicit_invocation: false`는 그대로다.

### 진행 방식 결정 순서

1. 환경 변수 `HARNESS_RUN_MODE`
2. `profiles/local/<profile>/PROFILE.md`의 `HARNESS_RUN_MODE=<값>` 줄 (`HARNESS_PROFILE`이 있을 때)
3. `HARNESS_PRESET` 묶음 값 (묶음을 명시했을 때)
4. 기본값 `goal`

알 수 없는 값은 `step`으로 취급한다. 더 조심하는 쪽이다. `ohmyai status`·`doctor`가 경고한다.

### 다른 설정과의 관계

- 진행 방식은 승인 범위를 넓히지 않는다.
- 승인 레벨이 `careful`이면 단계마다 확인한다. 두 설정이 부딪히면 더 자주 멈추는 쪽을 따른다. `goal`은 승인된 목표 안의 작업을 잇는 실행 방식이며 승인 레벨을 올리지 않는다. `careful`이 아니면 허용된 작업은 잇고, 별도 Owner Gate가 필요한 작업만 멈춘다.
- 위 고정 목록, 즉시 보고 경계(`docs/harness/batch-report-composition.md`), required 저장소의 같은 HEAD 검수 기록 요구와 고위험 필수 게이트의 독립 검수 요구, senior MAJOR 규칙, 세션 간 전달(relay) 규칙은 모든 값에서 그대로다.
- 하위 세션이 승인된 Objective 안의 일반 개발을 이어가는 규칙(위임)은 `docs/harness/communication-spec.md` §6.2.1이 정본이다. `goal`·`delegate`의 "같은 Objective 안의 READY 작업은 이어감"과 같은 뜻이며, 전달의 "1회용"은 같은 전달 ID 재실행 금지이지 업무 범위 소진이 아니다. 병합·고정 목록은 위임 대상이 아니다.
- 알려진 비용: 검수를 끝에 몰면 앞 작업의 결함을 늦게 발견해 재작업이 커질 수 있다. 서로 의존하는 작업이 많으면 Owner가 `step`을 고를 수 있다.

### 병렬·백그라운드 실행 (RPL-482)

목적: 배경 작업이 도는 동안에도 Main이 Owner 메시지를 바로 처리할 수 있게 한다.

- 배경이 기본: 서로 독립인 Worker는 예상 시간과 관계없이 한 메시지에서 배경(`run_in_background=true`)으로 띄우고 완료 알림으로 결과를 받는다. 전면 Worker는 다음 행동이 그 결과에만 달려 있고, 다른 READY가 없고, 1분 안에 끝날 것으로 보일 때만 쓴다.
- 전면 대기 금지: CI 완료 대기, 1분을 넘길 수 있는 명령, 같은 상태를 되풀이해 묻는 조회는 배경에서 돌린다(Bash `run_in_background`, `ci-watch`의 `pr-finish` 등). Main은 전면에서 `sleep`·`until` 반복으로 기다리지 않는다. 필요한 시험과 검사 자체는 줄이지 않는다.
- 조사 위임: 여러 번 조회해야 끝나는 독립 조사는 가벼운 Worker 하나에 묶어 맡긴다. Main은 한두 번 읽어 끝나는 확인과 즉시 판단이 필요한 일만 직접 한다.
- Owner 우선: 남은 일이 배경 결과뿐이면 턴을 끝내 Owner 메시지를 받을 수 있게 둔다. 진행 중 Owner 메시지가 오면 먼저 답하고 이어 간다.
- 미완료 깨어남: 배경 결과로 깨어나면 그 결과로 새로 열린 READY와 남아 있는 독립 READY를 이어 간다. 둘 다 없고 즉시 보고 항목도 없으면 도구를 부르지 않고 `[묶음] n/m` 한 줄만 쓰고 턴을 끝낸다. 전체 맥락을 다시 읽거나 같은 보고를 되풀이하지 않는다.
- 막힌 작업: BLOCKED·OWNER_GATE는 그 작업만 격리하고 다른 READY를 계속한다.
- 시간 초과: 남은 결과를 기다리지 않은 채 PASS로 처리하거나 검증을 생략하지 않는다. 받지 못한 결과는 UNKNOWN 또는 NOT_RUN으로 둔다.
- 런타임 차이: 배경 실행이나 완료 알림이 없는 런타임에서는 지원한다고 쓰지 않는다. 짧은 단위로 나눠 실행하고 확인하지 못한 동작은 UNKNOWN으로 적는다.
- 알려진 비용: 결과마다 깨어나 호출 수가 늘 수 있다. 호출 수·토큰은 `oh-my-ai usage session --arm before|after`로, 응답성은 Main의 전면 점유 시간과 Owner 메시지의 첫 응답 시간으로 잰다. 재기 전에는 개선됐다고 쓰지 않는다.

### 진행 방식 변경 금지

AI는 이 값을 바꾸지 않는다. 승인 레벨 가드(`scripts/lib/approval-level-guard.mjs`)가 `HARNESS_RUN_MODE` 대입도 같은 방식으로 거부하고, 읽기·검색은 허용한다. 이 훅도 advisory이며 보안 경계가 아니다.

## 새 설정 후보와 판단 (RPL-350, 조사만, 구현 없음)

| 후보 | 판단 | 이유 |
|---|---|---|
| 보고 상세도 (짧게/자세히) | 보류 | `/f1` 기본 구조와 "자세히" 요청으로 요청 시점에 이미 고를 수 있다. 상시 설정으로 두면 보고 계약이 값마다 갈라진다. |
| 검수 깊이 (1라운드/끝까지 반복) | 보류 | 위험도로 정해지는 안전 규칙이다. 사람이 낮출 수 있게 하면 게이트 약화에 가깝다. 읽기 전용 표시 정도만 검토한다. |
| 언어 (한국어/영어) | 추가 후보 | 배포 대상이 넓어지면 필요하다. 다만 지금 정본 문서가 한국어라 번역 체계가 먼저 필요하다. 첫 외부 사용자 요청이 오면 추가한다. |
| 진행 보고 빈도 (단계/묶음) | 보류 | 승인 레벨이 이미 정한다 (careful=단계마다, 그 외=묶음 끝). 별도 키는 두 설정이 부딪힐 때 해석만 늘린다. |

추가로 결정되면 "설정 목록" 표에 한 줄을 넣고 해당 절을 만든다. 새 설정도 고정 Owner 확인 목록을 완화할 수 없다.

## 설정 분류와 우선순위 (S/O/U, RPL-511)

병합 게이트에 영향을 주는 값은 출처에 따라 세 부류로 나눈다. 값이 충돌하면 위에서 아래 순서로 이긴다.

| 분류 | 뜻 | 값 | 바꾸는 법 |
|---|---|---|---|
| S (안전 계약) | 코드에 고정. 설정으로 바꿀 수 없다 | 승격 이름(main·master·release*·prod*·production*)은 통합 브랜치가 될 수 없음(oh-my-ai의 기준 표 master만 예외이며 전환 기간 동안만 둔다), 목록 밖 base 거부, SHA 고정, 병합 방식 미지정 거부, 통합 브랜치 병합 방식은 rebase만 | 코드 변경만 (Owner 확인 대상) |
| O (조직 정책) | `config/review-policy.json`에 둔다. 신뢰 기준(`origin/dev`)의 버전을 읽는다. 작업 트리(PR head)의 수정은 병합 판정에 쓰지 않는다 | `integration_branches`(기본 dev. platform-infra는 `guarded_integration_branches`의 dev와 경로 허용 목록. oh-my-ai 항목은 현재 master·dev 둘 다 담는다. master는 전환 기간 동안만 남긴다). 정책은 목록을 좁히거나 승격 이름이 아닌 이름만 추가할 수 있다. `epic_branches`(에픽을 여는 저장소 등록. 이름 형식은 코드 고정, RPL-629). `merge_methods.integration`은 rebase만 유효하며, 다른 값(squash·merge·오타)은 경고하고 rebase로 처리한다(넓어지지 않는다) | 정책 파일 PR (보호 파일이면 Owner 확인) |
| U (사용자 설정) | 개인 설정. 병합 게이트에는 영향을 주지 않는다 | `HARNESS_*`, `~/.config/oh-my-ai/config.json`의 `update.policy`·`context.inject`·`context.preload` | 환경 변수·프로필·`config set` |

우선순위 규칙:

- S가 O와 U를 이긴다. 정책 파일에 `main`을 쓰거나 목록 밖 값을 써도 S가 거부하거나 무시한다.
- O 값이 없거나 형식이 틀리면 코드의 기본값을 쓴다(출처 `default`). 형식 오류는 경고로 `status`·`doctor`에 보인다. 빈 목록은 허용이 아니라 기본값으로 돌아간다.
- 정책 파일 값(O)은 `status`·`doctor`에 실제 값과 출처(`policy-file` | `default`)로 표시된다.
- U 값은 병합 게이트를 바꾸지 않는다. 병합 게이트는 S와 O로만 판정한다.
- 검수자의 실제 추론 강도는 병합 차단 조건이 아니다. 관측하지 못하면 UNKNOWN으로 기록한다. 그 사실만으로 검수 결과를 낮추지 않고, UNKNOWN을 확인됨이나 PASS로 바꿔 적지도 않는다. HEAD 고정·독립 검수·필수 CI·Owner 확인 조건은 그대로다. (RPL-401, 2026-12-21 Owner 결정)
- 상세 계약(분류표, 근거 파일:줄, 미확인 항목)은 `docs/contracts/workflow-preset-settings.md`를 본다.

## 공통 안전 규칙

모든 모드에서 다음은 금지한다.

- generated file을 source보다 먼저 직접 수정하기
- 기존 미커밋 변경을 확인 없이 덮어쓰기
- secret, token, credential을 커밋 가능한 파일에 쓰기
- destructive command를 승인 없이 실행하기
