# Execution Policy

파일을 직접 수정할지 여부는 사용자별 `execution mode`로 제어한다. shared harness는 특정 사용자의 코드 작성 방식을 강제하지 않는다.

## 기본값

shared 기본값은 `patch-with-approval`이다.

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

## 승인 레벨 (Approval level)

실행 모드(위)와 별개 축이다. 실행 모드는 "파일을 직접 고칠지", 승인 레벨은 "어디까지 Owner에게 묻고 어디부터 보고만 할지"를 정한다. 레벨은 옵션 묶음(preset)이고, 개별 옵션은 명시 지시로 덮어쓸 수 있다. 실행 모드는 레벨과 무관하게 따로 정한다.

키는 `HARNESS_APPROVAL_LEVEL`, 값은 `careful` | `report` | `delegate`, 기본값은 `report`다.

| 항목 | careful (꼼꼼) | report (보고형, 기본) | delegate (위임) |
|---|---|---|---|
| PR 생성·병합·Jira 쓰기 | 매번 Owner 확인 | 고정 목록만 확인. 나머지는 독립 Reviewer의 MERGE_READY와 같은 HEAD의 필수 체크 통과 후 병합하고 보고 | report와 같음 (병합 확인 범위는 같다) |
| 보고 시점 | 단계마다 | batch 끝 | batch 끝 |
| 결정 질문 | 하나씩 | 묶어서 | 되돌릴 수 있는 설계 선택은 AI 추천안으로 정하고 보고 |
| Jira 후속 티켓 | 확인 후 생성 | 제안 후 생성 | 묻지 않고 생성 |
| 다음 작업 | 매번 확인 | 확인 | 같은 승인 Objective 안의 READY 작업은 자동으로 이어감 |
| MINOR 후속 티켓 | 건별 질문 | 묶어서 1회 질문 | 자동 생성 후 보고 |
| 진행 보고 빈도 | 단계마다 | 묶음 끝에 1회 | 묶음 끝에 1회 |
| Writer·검수 모델 | 활성 모델 정책(개인 정책 파일)을 따름 | 활성 모델 정책을 따름 | 활성 모델 정책을 따름 |

`report`는 `instructions/harness.md`의 "보고만 하는 병합"(RPL-316) 규칙과 같고, `delegate`도 병합 확인 범위는 같다. `delegate`가 더 넓히는 것은 Jira 후속 티켓 생성, 같은 Objective 안의 다음 READY 작업 자동 진행, 되돌릴 수 있는 설계 선택뿐이다.

위 세 행(RPL-326)은 반복 질문을 기본값으로 정한 것이다. 진행 보고 빈도에서도 즉시 보고 경계(`docs/harness/batch-report-composition.md`)는 모든 레벨에서 유지한다. 모델은 개인 정책 파일 내용을 이 문서에 옮기지 않고 정책을 따른다는 사실만 둔다. 이 기본값 중 어느 것도 아래 고정 목록을 건너뛰게 하지 못하고, 새 세션 생성은 모든 레벨에서 Owner만 한다.

### 모든 레벨의 고정 목록 (완화 금지)

- 운영 배포·운영 설정, DB 마이그레이션, main 승격, 비밀값, 보호 규칙 파일, 실제 제품(서비스)의 보안·권한·인증
- 필수 체크나 보호 규칙 게이트를 없애거나 약화하는 변경
- 해당 여부가 애매한 경우 (Owner 확인으로 본다)
- 독립 검수는 항상 필요하다. 세션 간 전달(relay)은 병합 승인을 만들지 않는다(RPL-296). senior의 MAJOR 규칙도 그대로다.

### 레벨 결정 순서

1. 환경 변수 `HARNESS_APPROVAL_LEVEL`
2. `profiles/local/<profile>/PROFILE.md`의 `HARNESS_APPROVAL_LEVEL=<값>` 줄 (`HARNESS_PROFILE`이 있을 때)
3. 기본값 `report`

알 수 없는 값은 `report`로 취급하고 `ohmyai status`·`doctor`가 경고한다. 알 수 없는 값을 `delegate`로 올리지 않는다.

### 레벨 변경 금지

AI는 레벨을 바꾸지 않는다. 레벨 변경은 Owner만 한다. AI가 파일 편집이나 셸 명령으로 `HARNESS_APPROVAL_LEVEL`에 값을 대입하려 하면 Claude PreToolUse 훅(`scripts/lib/approval-level-guard.mjs`)이 거부한다. 키를 읽거나 검색하는 것은 허용한다.

이 훅은 실수 방지용 advisory이며 보안 경계가 아니다. base64 디코드·`eval`·스크립트 안에서 키 이름을 조립하는 간접 쓰기, 다른 도구나 MCP를 통한 쓰기는 막지 못한다.

## 공통 안전 규칙

모든 모드에서 다음은 금지한다.

- generated file을 source보다 먼저 직접 수정하기
- 기존 미커밋 변경을 확인 없이 덮어쓰기
- secret, token, credential을 커밋 가능한 파일에 쓰기
- destructive command를 승인 없이 실행하기
