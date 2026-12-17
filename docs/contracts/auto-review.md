# AUTO 독립 검수 계약 (RPL-541, Advisory PoC)

## 1. 목적과 현재 상태

이 문서는 Owner가 위임한 PR·Task·F4 범위에서 Writer의 테스트·CI가 끝난 뒤, 독립 검수를 API로 자동 실행하는 선택형 경로(AUTO)의 계약이다.

- 현재 상태: **Advisory PoC**. 결과는 독립 검수 증거로 기록하지 않는다. 결과 필드는 항상 `advisory: true`다.
- 기본 경로는 MANUAL(기존 외부 독립 검수)이다. AUTO는 명시 위임이 있을 때만 열린다.
- 이번 단계에서 하지 않는 것: API Key 등록, 실제 유료 API 호출, workflow 파일 추가, GitHub 설정 변경, Required Check 지정, 검수 적격성 정책(`config/review-policy.json`) 변경.

## 2. 검수 모드

| 모드 | 조건 | 동작 |
|---|---|---|
| MANUAL | 기본값. 환경 변수 없음·알 수 없는 값·위임 범위 없음 | 기존 외부 독립 검수만 사용. AI 검수 실행 안 함 |
| AUTO | `HARNESS_AUTO_REVIEW=AUTO` 이고 위임 범위(`scope` = PR·TASK·F4, `id`, `owner`)가 모두 있음 | 실행 전 가드 통과 시에만 Reviewer 1회 호출 |

규칙:
- 모든 Push·PR에서 자동 실행하지 않는다. 위임 범위 밖의 변경은 AUTO 대상이 아니다.
- MANUAL↔AUTO 전환은 PR·Task·F4 단위로 하며, 전환 이력과 실패 장부(RPL-534)는 유지한다.
- 모드 해석 실패는 MANUAL로 떨어진다(fail-safe). AUTO로 넓히지 않는다.

## 3. 실행 Adapter 설계 비교 (완료 조건 1)

후보 셋을 비교한다. 이번 PoC의 구현 대상은 가드와 결과 계약이며, 실제 Adapter 선택은 별도 승인 후 확정한다.

| 방식 | 장점 | 단점·위험 | 판정 |
|---|---|---|---|
| workflow_dispatch + Messages API | 고정 HEAD를 워크플로 입력으로 넘기기 쉽고, Secret은 Actions 환경에만 둔다. 실행 로그가 남는다 | API Key 등록과 workflow 추가가 필요해 별도 승인 경계. 비용이 Actions와 API 두 곳에서 발생 | 1순위 후보(승인 후) |
| Agent SDK | 도구 호출·추론 설정을 코드로 통제 | 실행 환경이 로컬에 묶여 감사 로그와 Secret 격리가 약하다 | 보류 |
| `claude -p` | 설치가 단순하다 | 추론 강도·실제 적용 모델을 런타임에서 확인하기 어렵다(RPL-544 문제 재발) | 제외 |

## 4. 보호 장치 (완료 조건 2, 구현 위치: `scripts/lib/auto-review.mjs`)

실행 전 `guardAutoReview`가 모든 조건을 확인한다. 하나라도 실패하면 transport를 호출하지 않는다.

1. 모드가 AUTO이고 위임 범위(scope·id·owner)가 있다.
1-1. 위임 검증은 `validateDelegation` 하나만 쓴다. 모드 해석과 실행 가드가 같은 함수를 공유한다. 빈 객체, `scope`·`id`·`owner` 누락, `PR·TASK·F4` 밖의 scope는 모두 MANUAL이며 transport 0회다. 신규 인증 시스템은 도입하지 않는다.
2. 고정 HEAD: 검수 대상 HEAD SHA가 `expectedHeadSha`와 정확히 같고, 기존 계약대로 소문자 40자 전체 SHA여야 한다. 형식이 다르거나 확인 불가면 거부.
3. 보호 경로 금지: `scripts/ci/`, `.github/workflows/`, `config/review-policy.json`, `scripts/test-git-rules-contract.mjs`가 변경 파일에 하나라도 있으면 AUTO로 검수하지 않는다. 이 경로는 Owner 확인 대상이다.
4. 변경 파일 목록이 비어 있거나 확인 불가면 거부(판정 불가를 통과로 보지 않는다).
5. 독립성: Writer ID와 Reviewer ID가 같거나 식별 불가면 거부.
6. 중복 실행 방지(M-02): 같은 `dedupeKey`(범위 + HEAD)가 진행 중이면 거부한다. 키가 없거나, 호출자가 준 진행 키 목록을 알 수 없으면 판정 불가로 거부한다.
   - 이 PoC의 최소 구현은 프로세스 내 진행 키 선점이다. 같은 키의 동시 호출은 transport를 한 번만 부른다. 실패로 끝나도 키를 해제한다.
   - 프로세스 간 중복, 재시작 후 중복, 이미 끝난 실행의 재실행 제한은 **Adapter 책임**이다. Redis·DB·분산 락은 도입하지 않는다. 실제 Adapter를 연결하기 전에 Adapter가 지속 키 저장소와 실행 전 확인을 보장한다는 증거가 필요하다.
7. API 예산: `used >= limit`이거나 값을 알 수 없으면 거부.

결과 계약:
- `status`: `BLOCKED`(가드 차단, 호출 0회) · `COMPLETED`(호출 1회 성공) · `ERROR`(호출 1회 실패).
- 실패는 PASS로 바꾸지 않는다. `failureKind: API_OR_USAGE`로 분류한다.
- API 한도·장애 횟수는 결함 반복 횟수(CRITICAL_REPORT 판정)와 따로 센다(RPL-541 Jira 본문 기준, 실패 장부 RPL-534 재사용).
- 관측 모델은 런타임 응답에 있을 때만 기록한다. 없으면 `null`(UNKNOWN)이다. 요청 모델을 관측 모델로 복사하지 않는다.
- 비밀값(API Key)은 결과·로그·증거 어디에도 쓰지 않는다.

## 5. 독립 검수 증거 인정 조건 (완료 조건 3)

AUTO 결과가 향후 승인된 위험 등급에서 독립 검수 증거로 인정되려면 아래 조건을 **모두** 충족해야 한다. `evaluateEvidenceAcceptance`가 누락 항목을 `missing`으로 돌려준다.

| 항목 | 누락 시 의미 |
|---|---|
| `runtime_observed_model` | 실제 적용 모델을 런타임 응답으로 확인하지 못함 → UNKNOWN |
| `runtime_observed_reasoning` | 실제 추론 강도를 확인하지 못함 → UNKNOWN |
| `pinned_head` | 검수 결과가 정확한 HEAD SHA에 결속되지 않음 |
| `independent_reviewer` | Writer와 Reviewer가 같거나 식별 불가 |
| `budget_evidence` | 예산 상한 준수 증거 없음 |
| `dedupe_evidence` | 중복 실행 방지 증거 없음 |
| `approved_risk_grade` | Owner가 해당 위험 등급에서 AUTO 증거 인정을 승인하지 않음 |

- `UNKNOWN` 문자열과 빈 값은 관측 증거가 아니다. 누락으로 센다.

PoC 단계 규칙:
- 이 함수는 **미래 적격성 계산**이다. 현재 AUTO 결과는 `CURRENT_ADVISORY_STATUS`(`ADVISORY_NOT_ACCEPTED`)로 고정되며, 이 함수 결과로 현재 결과를 인정하지 않는다.
- 보호 경로 목록의 완전성(정책 파일 경로를 빠짐없이 덮는지)은 실제 Adapter 연결 및 증거 인정 전 필수 조건이다. 현재 목록은 PoC 기준이며 완전하다고 보지 않는다.
- `approved_risk_grade`는 Owner 승인 전까지 항상 누락이다. 따라서 PoC 결과는 인정되지 않는다.
- 위 조건은 **인정 조건 계산**만 한다. 기존 외부 검수 인정 조건(`externalCoverProblem`)과 Review Receipt 정책은 바꾸지 않는다.
- 보호 경로·Owner Gate 대상은 AUTO로 열리지 않는다(조건 3번과 가드 3번). 이 경로는 어떤 승인이 있어도 AUTO 증거로 인정하지 않는다는 점을 별도 결정으로 확정해야 한다.

## 6. 남은 Owner Gate

- API Key 발급·등록, 실제 유료 API 호출 승인.
- workflow_dispatch 추가와 GitHub 설정 변경.
- Required Check 지정, 검수 적격성 정책 변경.
- 위험 등급별 `approved_risk_grade` 승인.
- 완료 조건 4(GPT 사례 비교)는 실제 API 호출이 필요하므로 이번 범위가 아니다(NOT_RUN).

## 7. 검증 상태

- 직접 실행 PASS: `scripts/test-auto-review.mjs` 46개 항목(가짜 transport만 사용, transport 호출 횟수 직접 단언).
- 변경 전 FAIL 증거(1차): 구현 파일이 없는 상태에서 `ERR_MODULE_NOT_FOUND`로 실패.
- 변경 전 FAIL 증거(2차, R2 반례): 위임 빈 객체·필드 누락 9건, 고정 HEAD 형식 2건, 키 상태·키 없음 2건이 FAIL. 같은 키 동시 호출은 두 호출이 모두 transport에 들어가 대기하다 교착(FAIL).
- 기존 MANUAL 기본값, advisory 표시, 실패 분류(API_OR_USAGE)는 유지하며 PASS로 확인됨.
- NOT_RUN: 실제 API 호출, 실제 workflow 실행, 실제 모델 추론 강도 확인(외부 비용·승인 경계).
