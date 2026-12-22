# 검수·병합 책임 계약 (RPL-401, 현행)

RPL-401 P1에서 검수 증명 체계(영수증·nonce·binding·모델/강도 증명·외부 해시·원격 판정)를 제거했다.
이 문서는 제거 후 현행 계약만 적는다. 이전 P0(RPL-544) 설계 본문은 git 이력에 남아 있다.

## 1. 결론

- 병합 가드가 보는 것은 "검수 결과가 증명됐는가"가 아니라 "병합 경계를 넘었는가"와 "REQUIRED 저장소의 검수 기록이 같은 HEAD에 있는가"다.
- 독립 검수는 기본 ADVISORY(권장)다. 검수가 없어도 일반 경로 PR은 병합 가드를 통과한다.
- REQUIRED는 AI 독립 검수 필수다(Writer AI와 Reviewer AI 분리, 같은 HEAD의 결과를 PR에 최소 기록).

## 2. 검수 모드

| 모드 | 기본값 | 의미 | 병합 가드 |
|---|---|---|---|
| `advisory` | 예 | AI 검수를 권장하고 실행 여부는 선택한다. | 검수 기록을 읽지 않는다(에픽 PR과 보호 대상 PR은 예외, 4·5절). |
| `required` | 아니오(저장소가 켠다) | AI 독립 검수를 반드시 실행한다. | 같은 HEAD의 검수 기록 4조건을 확인한다(3절). |
| AUTO | — | 자동 실행 옵션이다. 검수 정책이 아니다. | P1 범위 밖(미구현). |

- REQUIRED는 "다른 사람의 GitHub 승인"을 요구하지 않는다. 1인 개발자도 쓸 수 있다.
- 병합 가드의 REQUIRED 판정은 하네스 실행 정책 확인일 뿐 위조 방지·서버 강제가 아니다.
- 실제 조직의 GitHub 승인·필수 CI·보호 규칙은 별도 정책으로 존중한다.

## 3. REQUIRED 검수 기록 (PR 코멘트)

기록 형식(한 줄에 하나):

```
Review: MERGE_READY | CHANGES_REQUIRED | BLOCKED | NOT_RUN | SKIPPED
HEAD: <병합 HEAD 전체 SHA>
Writer: <Writer 식별자>
Reviewer: <Reviewer 식별자>
Findings: BLOCKER n / MAJOR n / MINOR n — 핵심 1~3줄
CI: <run 링크> <결과>
Knowledge: <후보 n건 | 없음>
```

통과 조건(같은 HEAD의 최신 기록 하나 기준):
- `Review`가 `MERGE_READY`다.
- `HEAD`가 병합 HEAD 전체 SHA와 같다.
- `Writer`와 `Reviewer`가 둘 다 비어 있지 않다.
- `Writer`와 `Reviewer`가 서로 다르다(대소문자 무시).

- 기록이 없거나, 다른 HEAD만 있거나, 최신 기록이 MERGE_READY가 아니거나, 기록을 읽지 못하면 거부한다(fail-closed).
- GitHub APPROVED·App check·허용 목록은 REQUIRED 조건이 아니다.
- REQUIRED 검수에서 나온 재사용 가능한 교훈은 기존 AI Knowledge로 수동 기록한다(계약: `docs/contracts/review-knowledge-push.md`). 자동 전송은 없고, 기록 실패는 병합을 막지 않는다.

## 4. 계속 유지되는 경계

- 통합 브랜치 목록과 등록된 에픽 밖의 base 거부, main 승격 거부(Owner 확인). 거부 문구는 main 승격, 등록되지 않은 브랜치·저장소, 에픽 형식 오류를 구분한다.
- 병합 방식 `rebase` 고정(순수 동기화 PR과 에픽 동기화 PR만 예외), 병합 HEAD SHA 고정.
- Owner 확인 경로(`delta.owner_confirm_paths`·보호 규칙 파일·신뢰 루트)는 모드와 무관하게 같은 HEAD의 신뢰 Owner APPROVED가 필요하다.
- 필수 CI 성공, 보호 규칙 스냅샷 승인 검사.
- 통합 브랜치 대상 일반 PR도 같은 HEAD의 체크가 실패했거나 끝나지 않았거나 조회되지 않으면 병합 가드가 거부한다. 체크가 0개인 PR은 훅에서 막지 않는다(`pr-finish`는 막는다). 훅은 check-runs만 보고, `pr-finish`는 commit status도 본다.

## 5. 에픽 브랜치 (RPL-629)

| 병합 | 검수 기록·체크 | 보호 대상 파일 | 병합 방식 |
|---|---|---|---|
| 작업 브랜치 → 에픽 | 검수 모드와 무관하게 같은 HEAD로 필수 | Owner 확인 없음(에픽 → dev에서 다시 판정) | `rebase`, dev 동기화 PR은 `merge` |
| 에픽 → dev | 통합 PR의 같은 HEAD로 필수. 하위 PR의 기록은 쓰지 않는다 | 누적된 전체 변경 파일로 판정해 있으면 Owner 확인 | `rebase` |
| 에픽 → dev(`to_integration: owner_confirm`) | 위와 같음 | 파일과 무관하게 Owner 확인 | `rebase` |
| 작업 브랜치 → dev | 기존과 같음(2·4절) | 있으면 Owner 확인 | `rebase` |
| dev → main | AI 병합 거부 | — | Owner가 처리 |

- 포크 PR, 에픽끼리의 병합, 등록되지 않은 저장소, 형식이 다른 이름은 거부한다.
- 변경 파일 목록이 비었거나 잘렸을 수 있으면 거부한다.
- 에픽 동기화 PR은 다음 중 하나일 때다: head가 dev 이력 안에 있다, 또는 head가 병합 커밋이고 첫 부모는 에픽 이력, 둘째 부모는 dev 이력 안에 있다.
- 에픽은 반드시 등록된 에픽 브랜치에서 직접 dev로 PR을 연다.
- `to_integration: owner_confirm` 에픽은 브랜치 이름뿐 아니라 커밋 이력과 변경 내용으로 함께 판정한다. dev에 아직 없는 그 에픽의 작업이 들어 있으면 dev 대상은 Owner 확인, 다른 에픽 대상은 거부다.
  - 이력: dev에 없는 커밋끼리 SHA 또는 원저작 정보(author 이메일·시각)가 같으면 같은 작업으로 본다.
  - 내용: PR이 바꾼 파일의 내용이 에픽이 바꾼 파일과 하나라도 같으면 같은 작업으로 본다. 삭제된 파일과 빈 파일은 근거로 쓰지 않는다.
  - 파일 목록이 잘려(300개 이상) 끝까지 확인하지 못하면 들어 있는 것으로 다룬다.
  - 한계: 사람이 내용을 고쳐 새로 쓴 변경과 아직 에픽에 병합되지 않은 작업은 자동으로 알아내지 못한다. 검수에서 확인한다.
- 이 판정에 필요한 이력을 읽지 못하면 거부하고 다시 실행하게 한다. 등록된 에픽 브랜치가 원격에 없으면 그 저장소의 병합을 거부한다. 에픽이 끝나면 브랜치를 지우기 전에 `overrides`에서 그 항목을 정리한다(Owner 확인을 거친 정책 PR).
- 에픽 동기화 여부를 읽지 못하면 병합 방식을 추측하지 않고 거부한다.
- 경로 허용 목록이 있는 저장소에서 목록 밖 파일이 있거나 Owner 확인이 필요한 에픽이면, Claude Code 확인 창 조건을 모두 통과한 요청만 확인 창으로 넘긴다. `pr-finish`와 CLI는 거부한다.

## 6. 롤백

- 제거 커밋(1fc9ac9)과 문서 커밋을 revert하면 삭제된 파일과 이전 정책이 함께 돌아온다.
