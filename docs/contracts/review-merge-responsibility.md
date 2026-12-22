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
| `advisory` | 예 | AI 검수를 권장하고 실행 여부는 선택한다. | 검수 기록을 읽지 않는다. |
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

- 통합 브랜치 목록 밖 base 거부, main 승격 거부(Owner 확인).
- 병합 방식 `rebase` 고정(순수 동기화 PR만 예외), 병합 HEAD SHA 고정.
- Owner 확인 경로(`delta.owner_confirm_paths`·보호 규칙 파일·신뢰 루트)는 모드와 무관하게 같은 HEAD의 신뢰 Owner APPROVED가 필요하다.
- 필수 CI 성공, 보호 규칙 스냅샷 승인 검사.

## 5. 롤백

- 제거 커밋(1fc9ac9)과 문서 커밋을 revert하면 삭제된 파일과 이전 정책이 함께 돌아온다.
