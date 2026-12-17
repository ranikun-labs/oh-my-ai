# 검수·병합 책임 분리 계약 (RPL-544, C안 P0)

## 1. 결론

- 모델·추론 강도를 "실제로 관측했다"는 증거가 없다는 이유만으로 병합을 막는 검사가, 검수 품질과 무관한 병합 차단의 주원인이다.
- C안은 이 검사를 병합 필수 조건에서 기록용 메타데이터로 옮긴다(P2). 실행 전 모델 선택 정책, 요청한 모델·강도의 등급 적격성, 독립성, 검수 판정, Owner Gate는 그대로 둔다.
- 이 문서(P0)와 P1 호환 계층은 병합 동작을 바꾸지 않는다. 실제 판정 변경은 P2 이후 단계별 독립 검수를 거친다.
- 기준 SHA: `origin/dev` 218b9e6. 줄 번호는 이 SHA 기준이다(P1 커밋으로 `scripts/lib/review-receipt.mjs` 739행 이후는 약 17행 밀린다).

## 2. 책임 네 가지

| 책임 | 하는 일 | 하지 않는 일 | 시점 |
|---|---|---|---|
| Dispatch | 작업·등급에 맞는 검수자(provider·model·effort)를 비공개 모델 정책에서 고른다 | 병합 허용 여부 판단 | 검수 실행 전 |
| Review | 고정 HEAD를 독립 컨텍스트에서 읽고 판정·지적·등급을 낸다 | 모델·강도 증명, 병합 | 검수 중 |
| Receipt | 판정·지적·독립성(reviewer/writer id)·출처·요청값·관측값을 기록한다. 요청값의 정책 적격성은 기록·판정 시 확인한다 | 관측 불가 값을 지어내기, 출처 문자열을 증거로 취급 | 검수 직후 |
| Merge Guard | 승인된 검수 결과 + 필수 병합 안전 조건(HEAD·base·CI·Owner 승인·병합 방식)을 판정한다 | 모델 선택 최적화, 런타임 관측값 강제(P2 이후) | 병합 직전 |

용어:
- 요청값(requested): Dispatch 가 검수자에게 지정한 모델·강도. 자기 신고(self_reported)와 같은 신뢰 수준이다.
- 관측값(runtime_observed): 런타임 결과에서 바인딩(repo·PR·HEAD·검수자)과 함께 확인된 값. 현재 Codex 실행 결과(`codex_runner_binding`)만 해당한다.
- 두 값은 섞지 않는다. 요청값을 관측값 필드에 복사하지 않는다.

## 3. 유지 불변조건 (변경 없음)

| 불변조건 | 근거 |
|---|---|
| repo·PR·고정 HEAD 일치 | `scripts/lib/review-receipt.mjs:1380-1385`, PR 사실 HEAD·base·base SHA 대조 `:1491-1494` |
| MERGE_READY 판정 | `:19`, `:1396` |
| BLOCKER·MAJOR 0건 | `:1399-1402` |
| 검수자 ≠ Writer(외부는 기록자 포함) | `:1426-1440`, Delta 기준 full 도 `:1084-1085` |
| 위험 등급 하향 금지(PR 최대 등급) | `:1405-1410`, Delta 등급 하향 조건 `:1107-1122` |
| Delta 규칙(최신 full 위, 같은 SHA 금지, 경계 파일이면 하향 불가) | `:1047-1124` |
| 신뢰 정책·보호 경로(origin/dev 고정 스냅샷, Owner 확인 경로) | `:556-588`, `:1232-1249` |
| 필수 CI | `scripts/pr-finish.mjs` 체크 확인 후 `:170`, `:248` |
| Owner 승인(보호 경로 변경 시 같은 HEAD APPROVED) | `:1499-1514`, `config/review-policy.json:18-24` |
| main 승격·Source Merge Owner Gate | `:1386-1389`(비통합 base 거부), `instructions/harness.md:64`, `:66` |
| 병합 방식 rebase + SHA 고정 | `scripts/pr-finish.mjs:262`, `scripts/lib/review-receipt-merge-guard.mjs:511` |
| Writer·Reviewer 분리, 동일 세션 자체 점검은 독립 검수 아님 | Foundation `ai-session-governance.md:198-212` |
| Codex 실행 결과 바인딩(repo·PR·HEAD·검수자) 불일치 거부, 불일치 시 관측 강도 불인정 | `review-receipt.mjs:1377-1379`, `runnerBindingMatches :709-714`, `effortFields :700-705`, CLI `scripts/review-receipt.mjs:118-137` |
| full 이력 정합(최신 기록 = 이력 마지막 full, append-only, 깨진 이력 전체 거부) | `:1390-1392`, `buildCheckContext :867-882`, `loadPrHistory :849-864`, `writeReviewReceipt :1586-1611` |
| base 가 통합 브랜치(oh-my-ai master·dev, 승격 이름 불가, 신뢰 정책 못 읽으면 fail-safe 기준) | `:1386-1389`, `isIntegrationBase :365-371`, `FAILSAFE_INTEGRATION_BASES :97-100`, 병합 판정 base 필수 `:1483-1485` |
| 경로 허용 목록(목록 밖 파일 = Owner 확인, 목록 깨지면 통합 브랜치 축소) | `pathGuardProblem :482-488`, `:1495-1498`, `loadBranchPolicy :249-274` |
| 외부 검수 원문 sha256·구조화 요약 해시·Owner 확인이 요약 해시를 가리킴(Delta 기준 외부 full 포함) | `:1441-1446`, `externalSummaryProblem :1145-1158`, `ownerReferencesSummary :1160-1164`, Delta 기준 `:1072-1079` |
| AUTO 검수 결과는 Advisory(독립 검수 증거로 기록 안 함, `advisory: true`), 명시 위임 시에만 실행, 보호 경로는 AUTO 불가 | RPL-541 `feat/RPL-541-auto-review-poc:docs/contracts/auto-review.md` §1·§4·§5 (#493 Advisory 유지) |

## 4. 검사 분류표

분류: 필수 불변(유지) / 요청 적격성(유지, Dispatch·기록 시점) / 관측 메타데이터(P2에서 병합 비차단 예정) / 중복(P4 후보).

| 검사 | 위치 | 분류 | 메모 |
|---|---|---|---|
| 형식 검사 | `review-receipt.mjs:742-790` | 필수 불변 | P1 R2: `source` 형식은 판정 형식 검사에 넣지 않고 기록 시점(`sourceShapeProblem`, `writeReviewReceipt`, CLI)에만 검사한다. 판정은 잘못된 source 를 unspecified 로 읽는다 |
| HEAD·repo·PR 일치 | `:1380-1385` | 필수 불변 | |
| 판정·BLOCKER·MAJOR | `:1396-1402` | 필수 불변 | |
| 등급 하향 금지 | `:1405-1410` | 필수 불변 | |
| 독립성 | `:1426-1440` | 필수 불변 | |
| Delta 규칙 | `:1047-1124` | 필수 불변 | |
| Codex 바인딩 불일치 거부 | `:1377-1379` | 필수 불변 | 다른 검수 결과 혼입 차단 |
| 비활성(금지) 모델·닮은 이름 차단 | `:979-982`, `resolveModelAlias :631-657` | 요청 적격성 | 모델 정책 위반 허용 금지 |
| STRICT 등급 정식 ID 요구, 별칭 정규화 거부 | `:984-986`, `strictAliasProblem :1363-1370` | 요청 적격성 | |
| 요청 모델·강도 → 등급(비공개 `review_grades`) | `:1003-1010` | 요청 적격성 | P2는 관측 UNKNOWN 시 이 경로를 요청 강도로 탄다 |
| 요청 강도가 모델에서 비활성 | `:918-921` | 요청 적격성 | |
| legacy 모델 서열·최소 강도 | `:1017-1031`, `config/review-policy.json:89-115` | 요청 적격성 | 비공개 정책 미설치 시 |
| 관측 강도 UNKNOWN 시 "켜진 모든 강도가 등급 이상" 증명 | `effortIndependentCover :903-956` | 관측 메타데이터 | 병합 차단의 주원인. P2에서 차단 제거 |
| evidence_mode STRICT/ADVISORY(등급별 UNKNOWN 허용) | `:353-357`, `:374-378`, `loadBranchPolicy :288-311` | 관측 메타데이터 | P2 이후 UNKNOWN 허용 분기 자체가 불필요해질 수 있음 |
| `effort_evidence`·`reviewer_effort_effective` 짝 검사 | `:764-773` | 필수 불변(형식) | 자기 신고와 관측 혼동 방지. 유지 |
| 서버 측 UNKNOWN 판정 | `:961-971`(`skipReviewerPolicy`) | 관측 메타데이터 | 원격 모듈. D5 범위라 변경 안 함 |
| 외부 검수 모델·강도 UNKNOWN 강제 | `review-receipt.mjs`(CLI) `:86-88`, lib `:774-784` | 필수 불변(형식) | 지어낸 값 금지 |
| 외부 검수 인정 조건(등급·경계·Owner 경로·dev) | `externalCoverProblem :1192-1224`, `gateExternalProblem :1262-1279` | 필수 불변 | RPL-511·RPL-526(코멘트 11610) |
| 외부 원문 sha256·구조화 요약 해시·Owner 확인 | `:1441-1446` | 필수 불변 | 완화는 D4 별도 Gate |
| 독립성 검사 중복 | `checkReceipt :1426-1440` 과 `independenceProblem :1035-1044` | 중복(P4 후보) | 같은 규칙 두 벌 |
| 경고·라벨(`via`, `EVIDENCE_PATH`) | `:1451-1457`, `:76-88` | 관측 메타데이터 | 판정 출력 표시용 |
| `eligibility` CLI 와 `review-mode` 외부 적격성 | `scripts/review-receipt.mjs:236-269` | 필수 불변 | 같은 `externalCoverProblem` 단일 원본 |

외부 대조:
- `skills/agent-review/SKILL.md:27` — Dispatch 시 비공개 정책 `review_grades` 에서 검수자 선택. Dispatch 책임과 일치.
- `skills/agent-review/SKILL.md:34` — 관측하지 못하면 `--reviewer-effort-effective` 생략, standard 이상은 증거 부족으로 차단. P2에서 문구 갱신 대상(차단 → 기록).
- `instructions/harness.md:59-60` — 독립 Reviewer 고정 HEAD MERGE_READY + 필수 체크. 불변.
- RPL-526 Owner 승인 계약(코멘트 11610) — GATE 외부 검수의 일반 경계 허용, Owner 보호 경로는 계속 거부(`:327-341`, `:1203-1213`). 변경 없음.
- RPL-541 AUTO(`feat/RPL-541-auto-review-poc` 의 `docs/contracts/auto-review.md`) — Advisory PoC, 결과는 독립 검수 증거로 기록하지 않음. 인정 조건에 `runtime_observed_model`·`runtime_observed_reasoning` 포함. P3에서 D1 과 맞출 때 이 두 항목을 "기록 필수, 병합 비차단"으로 바꿀지는 별도 결정이며, 이번 범위 아님. #493 은 Advisory 유지.
- 비공개 모델 정책: 키 구조(`models[].{id,provider,family,enabled,efforts,modes}`, `review_grades`, `roles`, `substitutions`, `status`)만 참조했다. 값·모델 ID 는 이 문서에 적지 않는다.

## 5. Owner 보호 범위 정합 (RPL-540, 근거 RPL-387·RPL-316)

- 판정 정본(코드): `scripts/lib/review-receipt.mjs` `isOwnerConfirmPath`(1314-1331).
  - 입력은 `scripts/ci/check-rules-snapshot-approval.mjs` `PROTECTED_PATHS`(25-30, 보호 규칙 파일 4개), 신뢰 루트 `GATE_OWNER_TRUST_ROOTS`(67-74), `config/review-policy.json` `delta.owner_confirm_paths`(158-197), 보안 키워드 `delta.boundary_path_keywords`(auth·permission·migration·secret), 예외 `delta.owner_confirm_exceptions`(198-214, advisory 항목만).
  - 보호 규칙 파일과 신뢰 루트는 예외로 풀 수 없다(예외 검사 전에 반환).
- 병합 적용 위치: `verifyReviewReceipt`의 Owner 확인 블록(1588-1603). Owner 확인 경로가 바뀐 PR은 `owner_approval`이 켜진 저장소에서만 AI가 병합할 수 있고, 꺼졌으면 거부한다(1591-1594).
- 외부 검수 경로도 같은 판정을 쓴다: `externalCoverProblem`(1291-1295), `gateExternalProblem`(1356-1359).
- oh-my-ai는 `config/review-policy.json` `owner_approval.repos.ranikun-labs/oh-my-ai.logins`(18-24)가 빈 목록이다. 따라서 Owner 확인 경로를 바꾼 PR은 AI가 병합하지 않고 Owner가 직접 병합한다.
- `instructions/harness.md`는 분류를 설명하는 문서다("보고만 하는 병합"의 "코드가 지키는 보호 목록" bullet). 두 표현이 다르면 더 엄격한 쪽(코드)을 따른다. 이번 정합은 보호 범위를 줄이지 않았고, 문장이 코드 범위를 따라오도록 맞췄다.
- 이전 drift 기록의 "하네스 가드·훅을 report-only로 본다"는 문장은 정정됐다. 가드·병합 훅은 `owner_confirm_paths`에 있어 Owner 확인 대상이다. advisory 항목만 예외다.
- 남은 결정(Owner 대기):
  - D3a: Owner 보호 경로 범위를 줄일지. 이번 정합에서는 축소 없음.
  - D3b: oh-my-ai `owner_approval.logins`에 Owner 계정 등록. AI 실행 계정과 분리해야 한다. 등록 전까지 Owner 확인 경로 변경은 Owner가 직접 병합한다.
- 이 PR도 `scripts/lib/review-receipt*.mjs`를 바꾸지 않으므로 코드 판정 대상이 아니다(문서·테스트 문구만 변경, 코드·config 수정 없음).

## 6. 단계 계획과 Rollback

| 단계 | 내용 | 병합 동작 변경 | Rollback |
|---|---|---|---|
| P0 | 이 문서 | 없음 | 문서 커밋 revert |
| P1 | `source{kind,ref}` 선택 필드, `replay` 읽기 전용 재평가. 후보 판정은 "요청 적격성"(`checkReceipt` 의 `eligibilityEffort:"requested"`, 재평가 전용)이며 관측 증거로 표시하지 않는다. 관측 강도는 UNKNOWN 그대로 출력한다. Delta 기준 full 에도 같은 계약 | P1 당시: 없음(판정은 source 를 쓰지 않음, 병합 경로는 `eligibilityEffort` 를 넘기지 않음). 현재(P2 이후): 병합 경로는 `eligibilityEffort: "requested"` 를 넘긴다(§6-1). 이 P1 서술은 역사 기록이다 | P1 커밋 revert. 기존 기록에 `source` 가 없으므로 데이터 영향 없음. `source` 를 넣어 기록한 영수증은 revert 후 형식 검사에서 무시된다(알 수 없는 키는 형식 오류가 아님) |
| P2 | RPL-544 A-1(`fix/RPL-544-effort-self-reported`) 재사용. self_reported/runtime_observed 구분, 관측 UNKNOWN 만으로의 차단 제거, 요청 적격성 유지. #490·#491 자료를 회귀 테스트에 재사용 | 있음(별도 독립 검수) | P2 PR revert 로 현행 판정 복귀. 과거 기록은 수정하지 않으므로 재평가 결과만 바뀐다 |
| P3 | RPL-511·RPL-541 계약을 `source.kind` 기준으로 통합. 출처 문자열은 증거 아님. AUTO 는 명시 호출만 | 있음(별도 독립 검수) | P3 PR revert |
| P4 | 실제 중복·미사용 코드만 제거 | 없어야 함 | P4 PR revert. 삭제 범위는 사전 제시 후 별도 승인 |

P4 삭제 후보(후보일 뿐, 확정 아님):
- `checkReceipt` 의 독립성 인라인 검사와 `independenceProblem` 중복 → 한 함수로 합치기.
- P2 이후 쓰이지 않게 될 수 있는 UNKNOWN 완화 분기(`unknownEffortAllowedFor`, `effortIndependentCover` 의 relaxed 경로, evidence_mode 파싱). 외부 검수 판정이 `unknownEffortAllowedFor` 를 쓰므로(`:1220`) 그대로 지울 수 없다.
- 원격 모듈 UNKNOWN 판정은 D5(원격 모듈 삭제) Gate 라 P4 범위 밖.

## 6-1. P2 구현 내용 (RPL-544 P2)

병합 경로(`verifyReviewReceipt`, `eligibilityEffort:"requested"`)의 판정 규칙:

- 관측 강도가 UNKNOWN 이면 요청 강도(requested)가 정책상 적격인 경우에만 통과한다. 근거 라벨은 `requested-eligible`이고, 관측 값은 UNKNOWN 그대로 남긴다. 요청값을 관측값으로 복사하지 않는다.
- 요청값이 없거나(requested UNKNOWN), 비활성·금지 모델·별칭·정책에 없는 강도면 차단한다(EVIDENCE_INSUFFICIENT). 요청값이 없는 옛 기록은 fail-closed 가 된다.
- `runtime_observed` 는 `codex_runner_binding`(repo·PR·HEAD·검수자 일치)이 있는 Codex 실행 결과에서만 인정한다. 바인딩 없는 수동 `--reviewer-effort-effective` 는 `self_reported`(자기 신고)로 취급해 관측 UNKNOWN 과 같다.
- Codex 실행 결과가 SUCCEEDED 가 아니면(NOT_SUCCEEDED, PROCESS_TREE_UNCONFIRMED, THREAD_ID_MISSING, TURN_ID_MISSING, EFFECTIVE_MISSING, BINDING_MISSING, MODEL_MISMATCH, EFFORT_MISMATCH 등) 요청 적격성으로도 통과하지 않는다. 이 경우 기록의 `codex_runner_observation.ok` 가 참이 아니므로 차단한다.
- 통합 브랜치(oh-my-ai master·dev) 대상 통과에는 RPL-511 ADVISORY 경고(`REQUESTED_INTEGRATION_WARNING`)를 붙인다. 통과 자체를 막지는 않는다.
- 서버 미러(원격 `skipReviewerPolicy` 경로)는 P2 규칙을 받지 않고 기존 해석을 유지한다(D5 범위). 로컬 병합 가드보다 엄격하다.

P2 현재 동작 요약(코드 기준):

- 병합 경로(`verifyReviewReceipt`, `scripts/lib/review-receipt.mjs` 약 1656행)는 `eligibilityEffort: "requested"` 를 넘겨 요청 적격성을 판정한다. 기록 직후 사전 판정(`scripts/review-receipt.mjs` 약 239행)도 같은 기준을 쓴다.
- 정책에 등록되지 않은 모델은 요청 적격 경로에서 차단한다(478ab93 에서 ADVISORY 완화 통과를 막았다). 비활성·금지 모델, 별칭, 정책에 없는 강도도 차단한다.
- 관측 강도가 UNKNOWN 이라는 이유만으로는 차단하지 않는다. 요청 강도가 정책상 적격이면 `requested-eligible` 라벨로 통과하고, 관측 값은 UNKNOWN 으로 남긴다.
- 원격 서버 판정(`skipReviewerPolicy`)은 기존 관측 기준을 그대로 쓴다.
- 런타임에서 이 판정을 끄는 장치(kill switch)는 없다. 되돌릴 때는 P2 커밋을 revert 한다.
- 이 문서는 설치본(로컬 설치된 하네스)에 이 동작이 실제로 반영됐는지 보증하지 않는다. 설치본 반영 여부는 별도로 확인한다.

P2 에서 바뀐 기대값(테스트 수정, 근거 주석 포함, 약화 없음):

- A 의도된 P2 변경: 관측 UNKNOWN 이고 요청 강도가 적격인 통합 대상 gate 는 통과(기존 차단). 수동 `runtime_observed` 는 `self_reported` 로 분류.
- B 같은 차단, 사유 코드만 변경: 비활성·별칭·최대 강도 초과·정책 미등록 모델 케이스가 `review_receipt_insufficient` 등으로 바뀜.
- C 실제 회귀: 없음(발견 시 구현을 고쳤다).
- D 픽스처 불일치: 바인딩 없는 advisory 픽스처는 자기 신고가 맞다는 근거로 기대값 조정. cross-runtime 은 수동 플래그 대신 `--codex-runner-result` 입력으로 바꿨고 기대값은 그대로다.
- E 근거 부족: 없음.

Replay(읽기 전용, 기록 68건, 판정 재계산만 함): 현재 차단 → 후보 통과 32건(의도된 완화), 현재 통과 → 후보 차단 5건(요청 강도 UNKNOWN 인 옛 low·standard 기록). 같은 결과 유지 31건. 약화(통과 증가 중 적격 근거 없는 건) 0건. #490·#491 은 과거 예외 자료이며 정상 검수 완료로 제시하지 않는다.

신뢰 한계(P2 기준, 기록·판정이 보장하지 못하는 것):

1. 요청값은 자기 선언이다. 거짓 입력을 판정으로 구별하지 못한다.
2. 영수증 재사용: PR·HEAD 바인딩은 판정에서 대조하지만, 같은 검수자가 준 요청값의 진위는 확인하지 않는다.
3. 외부 검수 인정 조건과 내부 요청 적격성은 다르다. 외부 경로는 기존 `externalCoverProblem` 을 그대로 쓴다.
4. 설치된 런타임과 저장소 코드의 드리프트: 로컬 설치본이 오래되면 판정 규칙이 다를 수 있다.
5. 로컬 가드는 GitHub 서버 보호(Ruleset·Required Check)를 대체하지 않는다.

롤백과 옛 기록 호환: P2 PR revert 로 현행 판정으로 돌아간다. 과거 기록은 수정하지 않는다. 요청값이 없는 옛 기록은 P2 에서 차단되며 재평가 결과만 바뀐다.

## 7. 이번 승인으로 자동 승인되지 않는 것

- D3a Owner 보호 경로 축소, D3b GitHub Owner 승인 계정 변경.
- D4 외부 검수 해시 검증 완화, D5 원격 모듈 삭제.
- GitHub Ruleset·Required Check 변경.
- Source Merge, 전역 런타임 적용.
