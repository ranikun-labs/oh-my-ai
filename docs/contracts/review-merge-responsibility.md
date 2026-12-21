# 검수·병합 책임 계약 (RPL-401, 현행)

RPL-401 P1에서 검수 증명 체계(영수증·nonce·binding·모델/강도 증명·외부 해시·원격 판정)를 제거했다.
이 문서는 제거 후 현행 계약만 적는다. 이전 P0(RPL-544) 설계 본문은 git 이력에 남아 있다.

## 1. 결론

- 병합 가드가 보는 것은 "검수 기록이 맞는지"가 아니라 "병합 경계를 넘었는지"다.
- 독립 검수는 기본 ADVISORY(권장)다. 검수가 없어도 일반 경로 PR은 병합 가드를 통과한다.
- 저장소가 `review.mode=required`를 켜면 같은 HEAD의 승인 판정이 필수다.

## 2. 검수 모드

| 모드 | 기본값 | 병합 조건 |
|---|---|---|
| `advisory` | 예 | 검수 결과를 읽지 않는다. Owner 확인 경로와 나머지 경계는 그대로 본다. |
| `required` | 아니오(저장소가 켠다) | 아래 3절의 증거 중 하나가 같은 병합 HEAD에 있어야 한다. |

- REQUIRED는 "GitHub 코드 리뷰 필수"다. "AI 독립 검수 필수"가 아니다.
- GitHub APPROVED는 PR 작성자가 아닌 사람이 같은 HEAD를 승인했다는 사실일 뿐, AI 독립 검수를 실제로 했다는 증명이 아니다.
- PR 코멘트(`Review: MERGE_READY` 등)는 기록용이다. REQUIRED 증거로 쓰지 않는다.
- RPL-541 Advisory 검수 결과는 REQUIRED 증거로 자동 승격되지 않는다.

## 3. REQUIRED 증거 (둘 중 하나)

- (a) GitHub 리뷰: 작성자가 아닌 login의 최신 확정 리뷰가 `APPROVED`이고 `commit_id`가 병합 HEAD 전체 SHA다. 최신 리뷰가 `CHANGES_REQUESTED`·`DISMISSED`면 거부한다.
- (b) App check-run: `config/review-policy.json`의 `review.required_check_apps` 항목과 다음 다섯 조건이 모두 맞아야 한다.
  - `app.slug`와 `app.id`가 항목의 `app_slug`·`app_id`와 같다
  - `name`이 `check_name`과 정확히 같다
  - `head_sha`가 병합 HEAD 전체 SHA와 같다
  - `status=completed`이고 `conclusion=success`다(neutral·skipped·action_required 거부)
  - 같은 check의 최신 run(id 최대)이 success여야 한다
- 허용 목록 항목 형식: `{ "app_slug": "...", "app_id": <양의 정수>, "check_name": "..." }`.
- 허용 목록 기본값은 `[]`다. 키가 없거나, 배열이 아니거나, 항목 필드가 빠지거나 타입이 틀리면 check를 하나도 인정하지 않는다(fail-closed).

## 4. 계속 유지되는 경계

- 통합 브랜치 목록 밖 base 거부, main 승격 거부(Owner 확인).
- 병합 방식 `rebase` 고정(순수 동기화 PR만 예외), 병합 HEAD SHA 고정.
- Owner 확인 경로(`delta.owner_confirm_paths`·보호 규칙 파일·신뢰 루트)는 ADVISORY여도 같은 HEAD의 신뢰 Owner APPROVED가 필요하다.
- 필수 CI 성공, 보호 규칙 스냅샷 승인 검사.

## 5. 롤백

- 제거 커밋 한 개를 revert하면 삭제된 파일과 이전 정책이 함께 돌아온다.
