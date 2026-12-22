# Deploy Approval Contract

> **Status:** Draft. 문서 계약만 있다. 실행 코드·워크플로 연결·승인 API는 아직 없다.
> 실제 AWS 계정·IAM·Environment 설정은 운영 담당 세션이 맡는다. 이 문서에는 그 값이 없다.

## 문제와 목표

배포를 "빌드 → 사람 승인 → 배포 → 검증" 네 단계로 나누면, 승인자는 자기가 본 것과 똑같은 파일이 배포되는지 확인할 수 있다.
이 계약은 각 단계가 무엇을 주고받는지, 어떤 기록을 남기는지, 실패하면 어디서 멈추는지를 정한다.
목표는 "승인 뒤에 파일이 바뀌어 배포되는 일"을 막는 것이다.

> **현재와 목표의 차이:** 현재 운영 방식은 병합이 배포를 실행하지 않는다. `remote-harness-lambda-deploy.yml`에는 push 트리거가 없고(RPL-459 제거), Owner가 `workflow_dispatch`로 직접 실행한다. 승인 버튼은 없으며, job 조건은 아직 `refs/heads/master`다. 이 계약은 build·승인·배포를 분리하는 Draft 목표 상태다.

## 책임 경계

| 영역 | 담당 | 내용 |
|---|---|---|
| 범용 계약(이 문서) | oh-my-ai | 단계, 추적 필드, 상태값, stale 정책 |
| 패키지 빌드 | oh-my-ai | `scripts/deploy/build-package.sh`: 같은 커밋에서 같은 sha256이 나오는지 확인 |
| 실제 AWS·IAM·Environment | 운영 담당 세션 | 역할, 신뢰 정책, 보호 Environment, 승인자 목록, 함수명·리전·계정 값 |

AI는 배포 승인 API를 호출하지 않는다. 승인은 사람(Owner)이 한다. AI는 승인 요청과 결과 보고만 한다.

## 단계

| 단계 | 권한 | 하는 일 | 산출물 |
|---|---|---|---|
| build | 자격 없음(AWS 권한 없음, Environment 없음) | 고정 HEAD로 패키지를 만들고 sha256을 두 번 비교한다 | artifact, artifact_sha256 |
| approve | 사람(Owner) | build 산출물의 digest와 PR·검수 HEAD를 보고 승인 또는 거절한다 | 승인자, 승인 시각 |
| deploy | 배포 권한(승인 뒤에만 열림) | 승인된 digest와 실제 패키지 digest를 대조한 뒤에만 배포한다 | 배포 전·후 버전 |
| verify | 배포 권한 또는 읽기 권한 | 배포된 함수를 점검한다 (인증 없는 요청 거부, 동시 실행 값 등) | 검증 결과 |
| report | 쓰기 권한 없음 | 위 필드를 한 줄 기록으로 남긴다 | run URL |

- build 단계는 배포 자격을 받지 않는다. 그래서 build가 뚫려도 AWS에 아무 변경을 못 한다.
- deploy 단계는 digest가 승인 기록과 다르면 아무것도 바꾸지 않고 `DIGEST_MISMATCH`로 끝낸다.

## 추적 필드

한 배포 시도마다 아래 필드를 남긴다. 값이 없으면 빈 칸이 아니라 `UNKNOWN`으로 적는다.

| 필드 | 설명 |
|---|---|
| `pr_number` | 변경을 담은 PR 번호 |
| `reviewed_head_sha` | 독립 검수가 판정한 고정 HEAD 전체 SHA |
| `merge_sha` | 병합 후 기준 커밋 SHA (병합 전이면 `UNKNOWN`) |
| `artifact_sha256` | build 단계 zip의 sha256 |
| `approver` | 승인자 로그인 |
| `approved_at` | 승인 시각 (UTC, ISO 8601) |
| `version_before` | 배포 전 함수 버전 또는 digest |
| `version_after` | 배포 후 함수 버전 또는 digest |
| `verify_result` | `PASS`, `FAIL`, 또는 `NOT_RUN` (사유 포함) |
| `run_url` | 실행 기록 링크 |
| `status` | 아래 상태값 중 하나 |

## 상태값

| 상태 | 뜻 | 다음 행동 |
|---|---|---|
| `SUPERSEDED` | 승인 뒤 더 새 빌드가 나와 이 승인은 쓸 수 없다 | 새 빌드를 승인 요청한다 |
| `DIGEST_MISMATCH` | 승인된 sha256과 배포 직전 패키지 sha256이 다르다 | 배포 중단. 빌드를 다시 하고 재승인 |
| `VERIFY_FAILED` | 배포는 됐지만 검증이 실패했다 | 정지 절차 검토, 이전 버전으로 되돌리기 판단 |
| `DEPLOY_FAILED` | 배포 명령이 실패했다 | 원인 확인 후 재시도 여부 결정 |
| `ROLLED_BACK` | 검증 실패 뒤 이전 버전으로 되돌렸다 | 되돌린 버전과 원인을 기록 |
| `FAIL_CLOSED` | 판단할 근거가 부족해 아무것도 하지 않고 멈췄다 | 누락 근거를 채운 뒤 다시 시작 |

## Stale 정책

- 기본은 **latest-only**다. 승인 대상은 가장 최근의 검수된 빌드 하나다. 더 새 빌드가 승인되면 이전 승인은 `SUPERSEDED`가 된다.
- **다운그레이드 차단**: 이미 배포된 버전보다 오래된 `merge_sha` 또는 artifact는 배포하지 않는다.
- 같은 digest를 다시 배포하는 것은 막지 않는다(재시도). 다만 `version_before`와 `version_after`를 같이 기록한다.

## 금지

- 제품 값(계정 ID, ARN, 함수명, 리전, 도메인)을 이 문서나 워크플로에 하드코딩하지 않는다. 값은 Environment 변수나 운영 담당 설정에만 둔다.
- build 단계에 AWS 자격, `environment`, `id-token` 권한, secret을 주지 않는다.
- 승인 기록 없이 deploy를 실행하지 않는다. 승인 철회 전에 찍힌 초록 검사는 근거가 되지 않는다.
- 로그에 토큰·계정 ID를 남기지 않는다.

## 열린 항목 (UNKNOWN)

- 승인 기록을 어디에 저장할지(PR 코멘트, Environment 승인 로그, 별도 저장소) 정하지 않았다. 운영 담당 세션과 정한다.
- 검증 단계의 인증 없는 요청 점검이 배포 권한 없이 가능한지는 운영 설정 확정 뒤 확인한다.
- 여러 함수가 한 패키지를 공유할 때의 stale 기준은 정하지 않았다.
