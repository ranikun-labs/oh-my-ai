# 워크플로 프리셋 설정 계약 (S/O/U)

> 상태: 문서 계약. 이 문서는 새 설정, 새 검사기, 동작 변경을 추가하지 않는다. 현재 코드와 정책 문서에 있는 값만 정리한다.
> Jira: RPL-511 (남은 완료 조건 3: 설정 분류·우선순위 계약 문서화)
> 요약 정본: `instructions/execution-policy.md` "설정 분류와 우선순위 (S/O/U, RPL-511)" 절

## 목적

저장소마다 다른 통합 브랜치(PR을 합치는 대상)와 병합 방식을 `config/review-policy.json`으로 바꿀 수 있게 한다.
대신 병합 안전 계약(승격 브랜치 금지, 검수 HEAD SHA 고정, 병합 방식 고정, 보호 파일 Owner 확인)은 어떤 설정으로도 끌 수 없게 한다.
설정이 안전 계약보다 넓어지면 병합 게이트가 약해지므로, 값마다 "바꿀 수 있는 곳"을 분류해 둔다.

## 기본값

Ranikun 기본 동작을 유지한다. 정책 파일의 값은 코드 기본값과 같다(`scripts/test-rpl511-preset-defaults.mjs`가 확인).

- 통합 브랜치: `ranikun-labs/oh-my-ai`는 `dev`(기본)이며 목록에 `master`도 전환 기간 동안 남아 있다. `ranikun-labs/platform-infra`는 `dev`(RPL-629, `guarded_integration_branches`).
- 에픽 브랜치: `ranikun-labs/platform-services`, `ranikun-labs/harness-foundation-docs` 두 저장소만 연다(RPL-629).
- 병합 방식: `rebase`(커밋 단위 이력 보존). merge commit은 순수 동기화 PR(main → 통합 브랜치)과 에픽 동기화 PR(dev → 에픽)에만 허용된다.

## 분류 정의

### S (안전 계약): 코드에 고정, 설정으로 바꿀 수 없음

바꾸려면 코드 변경이 필요하고, 그 변경은 Owner 확인 대상이다.

- 승격 이름(`main`, `master`, `release*`, `prod*`, `production*`)은 통합 브랜치가 될 수 없다. 예외는 기준 표에 이미 있는 oh-my-ai의 `master` 하나뿐이다.
  - 근거: `scripts/lib/merge-boundary.mjs` `isPromotionBranchName`, `FALLBACK_INTEGRATION_BASES`. RPL-401로 영수증 체계는 제거됨.
- 통합 브랜치 목록과 등록된 에픽 밖의 base 브랜치는 거부한다. 근거: `scripts/lib/merge-boundary.mjs` `classifyMergeBase`.
- 에픽 이름은 `epic/RPL-<번호>-<소문자 slug>`만 받는다. 정책으로 넓힐 수 없다. 근거: `scripts/lib/merge-boundary-reads.mjs` `EPIC_NAME_RE`.
- `platform-infra`는 경로 허용 목록을 읽지 못하면 어떤 브랜치도 열지 않는다. 근거: `scripts/lib/merge-boundary.mjs` `PATH_GUARD_REQUIRED_REPOS`.
- 통합 브랜치 병합 방식은 `rebase`만 허용한다. 다른 값(squash, merge, 오타)은 경고하고 `rebase`로 처리하며 넓히지 않는다. 근거: `scripts/lib/merge-boundary.mjs` `MERGE_METHODS`.
- 병합 방식을 생략하거나 다른 방식을 쓰면 병합 가드가 거부한다. 근거: `scripts/lib/merge-boundary-guard.mjs`.
- 병합 시 검수 고정 HEAD SHA를 함께 넘긴다(`sha=`). 근거: `scripts/pr-finish.mjs` 255행.

### O (조직 정책): `config/review-policy.json`에 둠

병합 판정은 신뢰 기준 `origin/dev`의 버전을 읽는다(`BASE_REF`, `scripts/lib/merge-boundary.mjs`). PR head의 수정본은 병합 판정에 쓰지 않는다.
정책 파일 자체가 `owner_confirm_paths` 대상이므로, 정책 값을 바꾸는 PR도 Owner 확인을 거친다.

- `integration_branches`: 저장소별 통합 브랜치 목록. 기본값 `["dev"]`는 이 목록에 따로 적지 않은 우리 소유 저장소(소유자 목록은 `scripts/lib/jira-tracking-guard.mjs` `isRanikunRepoSlug`)에만 적용된다. 다른 소유자의 저장소는 정책에 등록되지 않았으면 base가 `dev`여도 병합 가드가 거부한다(RPL-629). 근거: `scripts/lib/merge-boundary.mjs` `usesDefaultBases`, `classifyMergeBase`.
- `guarded_integration_branches.repos.<repo>`: 경로 허용 목록이 필수인 저장소(`platform-infra`)의 실제 통합 브랜치. `integration_branches`의 같은 저장소 값을 대체하며, 없거나 형식이 틀리면 그 저장소를 닫는다.
  - 값이 두 곳인 이유: 정책 파일은 아직 갱신하지 않은 설치본도 읽는다. `integration_branches`의 `develop`은 그 설치본의 판정을 그대로 두기 위한 이전 값이고, 갱신한 설치본은 쓰지 않는다. 소스 병합과 정책 활성화를 나누기 위해서다.
  - 합치는 시점: 모든 설치본이 이 키를 읽는 버전으로 갱신된 것을 확인한 뒤, `integration_branches`를 `dev`로 바꾸고 이 키를 없애는 별도 PR로 한다.
- `epic_branches.repos.<repo>`: 에픽 병합을 여는 저장소. `overrides.<에픽 이름>`에 `to_integration: "owner_confirm"`과 `basis`를 적으면 그 에픽 → 통합 브랜치 병합은 보호 파일이 없어도 Owner 확인이다. 판정 규칙은 `docs/contracts/review-merge-responsibility.md` 5절.
- `merge_methods.integration`: 통합 브랜치 병합 방식. 값은 `rebase`만 유효하다.
- `integration_path_guard.repos.<repo>.allow_globs`: 경로 허용 목록. `platform-infra`는 `docs/**`, `README.md`만 허용한다. 목록 밖 파일이 있으면 Owner 확인 대상이며, 확인 창 조건(같은 HEAD의 검수 기록, 체크 통과, 표준 명령)을 모두 통과할 때만 확인 창으로 넘긴다.
- `owner_approval.repos.<repo>.logins`: Owner 승인 병합 켜기. 빈 목록은 꺼짐이며, 이 경우 AI는 병합을 실행하지 않는다. 보호 경로 PR은 확인 카드 조건을 모두 통과할 때만 Claude Code 확인 창으로 넘기고, Owner가 허용하면 AI가 같은 HEAD를 rebase 병합한다.
- `owner_ask_optional_checks.repos.<repo>`: 취소돼도 Owner 확인 창을 막지 않을 선택 검사 목록. 항목은 `name`, `basis`, `applies_from`(UTC)이 모두 있어야 한다. 기본값은 빈 목록이다. 형식이 틀리면 목록 전체를 버리고 정책 경고를 내며, 경고가 있으면 확인 창을 만들지 않는다. AI 자동 병합·`pr-finish`·CLI에는 쓰지 않는다. 판정 규칙은 `docs/contracts/review-merge-responsibility.md` 7절.
- `delta.boundary_paths`, `delta.owner_confirm_paths`, `delta.owner_confirm_exceptions`: 경계 파일과 Owner 확인 경로 목록. 실제 판정 정본은 코드(`isOwnerConfirmPath`, `scripts/lib/merge-boundary.mjs`)다. 문장과 코드가 다르면 더 엄격한 쪽을 따른다.

규칙:

- 값이 없거나 형식이 틀리면 코드 기본값을 쓴다(출처 `default`). 통합 브랜치 기본값은 이때도 우리 소유 저장소에만 적용되며, 아래 빈 목록 규칙과 우선순위 3번도 같다.
- 정책 파일을 아예 읽지 못하면(없음·git 실패·JSON 파싱 실패) 병합을 거부한다(fail-closed). 정책의 브랜치·경로 설정만 손상되었거나 경로 허용 목록이 없으면 fail-safe 기준(oh-my-ai는 `dev`만, RPL-612 이전에는 `master`)으로 줄인다(출처 `failsafe`). 기준 표보다 넓어지지 않는다. 이때 에픽과 `platform-infra`는 모두 닫는다.
- `epic_branches`가 없거나 모르는 키·값이 하나라도 있으면 에픽 대상 병합과 에픽 → 통합 브랜치 병합을 모두 거부한다(예외 등록이 조용히 빠지지 않게).
- 빈 목록은 허용이 아니라 기본값으로 돌아간다.

### U (사용자 설정): 병합 게이트 판정에 쓰지 않음

- `HARNESS_PRESET`, `HARNESS_EXECUTION_MODE`, `HARNESS_APPROVAL_LEVEL`, `HARNESS_RUN_MODE`: 환경 변수 또는 프로필 줄로 정한다. 근거: `instructions/execution-policy.md` 설정 목록(5-19행).
- `~/.config/oh-my-ai/config.json`의 `update.policy`, `context.inject`, `context.preload`.
- 개인 설정은 검수 판정과 병합 가드를 바꾸지 않는다.
- 미확인: `HARNESS_APPROVAL_LEVEL`은 병합 전에 Owner에게 무엇을 묻는지를 정한다(승인 레벨 절). 따라서 "병합 게이트 영향 없음"이라는 문장과 완전히 같은 뜻은 아니다. 검수 판정·병합 가드는 바꾸지 않지만, Owner 질문 범위는 바꾼다. 이 차이를 한 문장으로 맞추는 작업은 후속으로 남긴다.

## 우선순위와 충돌 규칙

위에서 아래 순서로 이긴다.

1. S(코드 고정)가 O와 U를 이긴다. 정책 파일에 `main`을 쓰거나 목록 밖 값을 써도 S가 거부하거나 무시한다.
2. O 값이 있으면 O 값을 쓴다(정책 파일, `origin/dev` 기준).
3. O 값이 없거나 형식이 틀리면 코드 기본값 또는 fail-safe 기준을 쓴다.
4. U는 병합 게이트 판정에서 가장 낮다. 검수 판정과 병합 가드를 바꾸지 않는다.

`HARNESS_PRESET`은 "조직 프리셋"이 아니다. 개인 실행 방식 3개 값(실행 모드, 승인 레벨, 진행 방식)을 한 번에 고르는 묶음이며 U 분류다. 조직 단위 값은 O(`config/review-policy.json`)에만 있다.

현재 값과 출처는 `scripts/lib/oh-my-ai-facade.mjs`의 `branchPolicyView`·`branchPolicyLines`(800-856행)와 `policyLines`(843행)가 `status`·`doctor`에 표시한다. 출처 표기는 `policy-file`, `default`, `failsafe` 중 하나다.

## 안전 계약은 설정으로 끌 수 없음

정책 문서에 이미 있는 문장을 근거로 한다.

- S 분류: "코드에 고정. 설정으로 바꿀 수 없다" (`instructions/execution-policy.md` 180행).
- 모든 레벨의 고정 목록은 완화할 수 없다. 독립 검수는 기본 권장(ADVISORY)이다. required 저장소와 고위험 필수 게이트(보안·권한·인증, DB 마이그레이션, 운영 변경)는 필수이고, 병합 가드가 같은 HEAD의 검수 기록을 확인하는 것은 required 저장소와 `docs/contracts/review-merge-responsibility.md` 2·5·8절의 PR이다 (`instructions/execution-policy.md` 87-96행).
- 필수 체크나 보호 규칙 게이트를 없애거나 약화하는 변경은 Owner 확인 대상이다 (`instructions/harness.md` 66-73행의 "보고만 하는 병합" 보호 목록).
- 보호 목록에 걸린 파일(보호 규칙 파일, 신뢰 루트, `owner_confirm_paths`)은 설정으로 예외를 만들 수 없다. `owner_confirm_exceptions`는 근거가 있는 advisory 항목만 예외로 등록한다(`instructions/harness.md` 67행).
- 도달 가능한 안전 경계 우회는 MAJOR 이상이며 병합 전에 고친다 (`instructions/harness.md` 73행 부근의 relay·senior 규칙).

## 근거 파일과 줄

| 파일 | 줄 | 내용 |
|---|---|---|
| `instructions/execution-policy.md` | 5-19 | 설정 목록 (U) |
| `instructions/execution-policy.md` | 20-36 | `HARNESS_PRESET` 묶음 |
| `instructions/execution-policy.md` | 87-96 | 모든 레벨의 고정 목록 |
| `instructions/execution-policy.md` | 174-190 | S/O/U 분류와 우선순위 (요약 정본) |
| `instructions/harness.md` | 66-73 | 보고만 하는 병합, 보호 목록, Owner 확인 조건 |
| `config/review-policy.json` | `integration_branches`, `guarded_integration_branches`, `epic_branches`, `integration_path_guard`, `owner_approval`, `merge_methods` | O 값 (통합 브랜치, 에픽, 경로 허용, Owner 승인, 병합 방식) |
| `config/review-policy.json` | `delta.boundary_paths`, `delta.owner_confirm_paths`, `delta.owner_confirm_exceptions` | 경계 파일, Owner 확인 경로, 예외 목록 |
| `scripts/lib/merge-boundary.mjs` | (줄 번호 생략) | 기준 표, fail-safe 기준, 병합 방식, 승격 이름 규칙, `BASE_REF` |
| `scripts/lib/merge-boundary.mjs` | (줄 번호 생략) | 정책 로딩, 병합 방식 파싱, 통합 base 판정, Owner 확인 경로 판정 |
| `scripts/lib/merge-boundary-guard.mjs` | (줄 번호 생략) | 통합 브랜치 병합 방식 검사, 순수 동기화 예외 |
| `scripts/pr-finish.mjs` | 254-255 | 병합 방식과 SHA 전달 |
| `scripts/lib/oh-my-ai-facade.mjs` | 800-856 | `status`·`doctor` 표시 (값과 출처) |
| `scripts/test-rpl511-preset-defaults.mjs` | 전체 | 정책 파일 값과 코드 기본값 일치 검사 |

## 미확인

- 승인 레벨이 병합 전 Owner 질문 범위를 정하는 방식과 "U는 병합 게이트에 영향 없음" 문장의 정확한 경계는 이 문서에서 한 문장으로 확정하지 않았다.
