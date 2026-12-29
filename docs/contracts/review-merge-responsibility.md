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
| `advisory` | 예 | AI 검수를 권장하고 실행 여부는 선택한다. | 검수 기록을 읽지 않는다(에픽 PR, 보호 대상 PR, 8절의 PR은 예외). |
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
- 최신 정상 기록 뒤에 신뢰 작성자가 `Review`·`판정`·`verdict` 줄에 정해진 판정 어휘를 쓴 댓글이 형식과 다르게 달렸거나, 통과 기록 안에 다른 판정이 함께 있으면 거부한다. 이전 HEAD의 기록, 인용, 형식 안내 예시, 판정이 없는 댓글은 보지 않는다.
- 짧은 SHA로 쓴 기록은 통과로 인정하지 않는다. 짧은 SHA의 `HEAD` 한 줄뿐인 댓글은 검수 기록으로 보지 않는다.
- 푸는 법: 같은 HEAD의 판정을 위 형식 그대로 새 댓글로 남긴다. 판정을 바꿀 때도 기존 댓글을 고치지 않고 새 댓글을 단다(가드는 댓글 작성 순서로 최신을 정한다).
- GitHub APPROVED·App check·허용 목록은 REQUIRED 조건이 아니다.
- REQUIRED 검수에서 나온 재사용 가능한 교훈은 기존 AI Knowledge로 수동 기록한다(계약: `docs/contracts/review-knowledge-push.md`). 자동 전송은 없고, 기록 실패는 병합을 막지 않는다.

## 4. 계속 유지되는 경계

- 통합 브랜치 목록과 등록된 에픽 밖의 base 거부, main 승격 거부(Owner 확인). 거부 문구는 main 승격, 등록되지 않은 브랜치·저장소, 에픽 형식 오류를 구분한다.
- 통합 브랜치 기본값(`dev`)은 우리 소유 저장소(`ranikun-labs`, `aixion1506`)에만 쓴다. 다른 소유자의 저장소는 정책에 명시 등록되지 않았으면 대상 브랜치와 무관하게 거부하고 확인 창도 띄우지 않는다. 병합 방식은 그 저장소의 담당자가 정한다(RPL-629).
- 병합 방식 `rebase` 고정(순수 동기화 PR과 에픽 동기화 PR만 예외), 병합 HEAD SHA 고정.
- Owner 확인 경로(`delta.owner_confirm_paths`·보호 규칙 파일·신뢰 루트)는 모드와 무관하게 같은 HEAD의 신뢰 Owner APPROVED가 필요하다. 등록 저장소의 로그인·인증 코드만 8.2절 조건으로 대신한다.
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

## 7. 선택 검사 취소와 Owner 확인 창 (Owner 수락·구현, 등록 없음)

**구현이 병합되고 정책이 켜지기 전에는 현재 규칙(전부 성공·건너뜀·중립)을 따른다.** 등록 목록이 비어 있는 동안은 구현이 병합된 뒤에도 같다. 지금 목록은 비어 있다.

- 승인된 것: 이 절의 방향과 보호 파일 구현 위임(Owner, 2026-12-23, RPL-401). 필수 검증과 보안·인증·운영·Owner 확인은 그대로 둔다.
- 구현: `optionalCheckVerdict`(`scripts/lib/merge-boundary.mjs`)와 `askGate`(`scripts/lib/merge-boundary-guard.mjs`).
- 따로 승인받을 것: 선택 검사 등록. 항목마다 Owner가 병합하는 정책 PR이 필요하다.

### 7.1 문제

- 확인 창은 `scripts/lib/merge-boundary-guard.mjs`의 `askGate`가 만들고, 체크는 `scripts/lib/merge-boundary.mjs`의 `checksProblem`이 판정한다.
- `checksProblem`은 필수와 선택을 구분하지 않는다. 선택 검사 하나만 취소돼도 Owner가 결정할 창이 뜨지 않는다.
- 사례: PR #725에서 필수 체크 2개는 성공했지만 `user-local-state`가 제한 시간 15분을 넘겨 `cancelled`로 끝났다. 재실행해도 약 15분 만에 같은 결과였다.
- "필수가 아니면 무시"는 쓰지 않는다. 2026-12-23 조회 기준 `dev`의 필수 체크는 `All scripts/test-* on Node 22`와 `validate-source`뿐이고, `rules-snapshot-owner-approval` 같은 안전 검사도 서버에서는 필수가 아니다.

### 7.2 규칙

정책 파일에 저장소별 목록을 둔다. 기본값은 빈 목록이고, 빈 목록이면 지금과 똑같이 동작한다.

```json
"owner_ask_optional_checks": { "repos": { "<owner>/<repo>": [{ "name": "<체크 이름>", "basis": "<선택 검사로 보는 근거>", "applies_from": "YYYY-MM-DDTHH:MM:SSZ" }] } }
```

아래를 모두 만족할 때만 등록된 검사의 `cancelled`가 확인 창을 막지 않는다. 하나라도 어긋나면 지금의 엄격한 판정을 쓴다.

1. 체크 이름이 목록과 정확히 같고 GitHub Actions가 만든 실행이다. 와일드카드는 받지 않는다.
2. 결론이 `cancelled`다. `failure`·`timed_out`·`action_required`·`startup_failure`·`stale`·모르는 값·진행 중은 막는다.
3. 같은 HEAD에서 이름이 같은 실행은 이전 시도까지 모두 `cancelled`·`success`·`skipped`·`neutral` 중 하나다. 하나라도 실패·진행 중·모르는 값이면 막는다. 기본 체크 조회는 최신 시도만 주어 "실패 → 재실행 → 취소"의 실패가 보이지 않으므로, 이전 시도를 따로 읽는다(7.5절). 읽지 못했거나 목록이 잘렸으면 막는다.
4. 대상 브랜치의 서버 규칙에서 필수 체크 목록을 읽었고, 등록된 이름이 그 목록에 없다.
5. 필수 체크가 1개 이상이고, 각각 같은 HEAD에 있으며 `success`다. 규칙이 체크를 만든 앱까지 지정했으면 앱도 같아야 한다. 건너뜀·중립·없음은 이 예외의 근거가 되지 않는다.
6. 나머지 체크는 모두 지금처럼 성공·건너뜀·중립이다. 체크 목록이 잘렸으면 막는다.
7. GitHub의 PR 생성 시각(`created_at`)이 적용 시작 시각보다 뒤다. 같은 시각도 막는다. 시각이 없거나, 읽을 수 없거나, 미래면 막는다.

소급 적용 금지(조건 7):

- 적용 시작 시각은 두 값 중 늦은 쪽이다. 항목의 `applies_from`, 그리고 정책 파일이 `origin/dev`에서 마지막으로 바뀐 시각.
- 두 번째 값은 git 이력에서 읽는다. 그래서 `applies_from`에 과거 시각을 적어도 등록이 dev에 들어가기 전에 만든 PR에는 적용되지 않는다. 고정된 미래 시각만 쓰면 병합이 늦어졌을 때 소급될 수 있어 이 방법을 쓴다.
- 대가: 정책 파일을 다른 이유로 고쳐도 시작 시각이 뒤로 밀린다. 그때 열려 있던 PR은 엄격한 판정으로 돌아간다.

- 등록 금지: 안전·승인·규칙·보안·권한·비밀값·마이그레이션 검사. 알려진 이름(`rules-snapshot-owner-approval`, `rules-snapshot-owner-approval-pr` 등)은 코드의 고정 금지 목록으로 막는다.
- 등록 금지: 다른 작업이 `needs`로 의존하는 검사. 이 검사가 취소되면 뒤의 작업이 건너뛰어질 수 있고, 건너뜀은 통과로 세므로 실행되지 않은 검사가 가려진다. 등록 PR에서 워크플로의 `needs`를 확인해 `basis`에 적는다.
- 이름에 `approval`·`rules`·`snapshot`·`secur`·`codeql`·`auth`·`permission`·`secret`·`migration`·`guard`·`gate`가 들어간 검사도 코드가 거부한다.
- 체크 이름을 주지 않는 서버 필수 검사 규칙(`workflows`·`code_scanning`·`code_quality`)이 있으면 예외를 쓰지 않는다.
- 이름만으로 검사의 역할을 다 알 수는 없다. 그래서 `basis`를 필수로 하고, 등록은 Owner가 병합하는 정책 PR로만 한다.
- 목록 형식이 틀렸거나 금지된 이름이 있으면 목록 전체를 버리고 정책 경고를 낸다. 정책 경고가 있으면 확인 창을 만들지 않는 기존 규칙이 그대로 적용된다.
- 정책은 지금처럼 신뢰 기준(`origin/dev`)에서 읽는다. 목록을 바꾸는 PR은 자기 변경의 혜택을 받지 못한다.

### 7.3 적용 범위

| 경로 | 변경 |
|---|---|
| Owner 확인 창(`askGate`) | 7.2를 적용한다. 검수 기록, HEAD 고정, 권한 모드, 하위 에이전트·포크 거부, 명령 형태 조건은 그대로다 |
| AI 자동 병합(`verifyMergeBoundary`) | 없음. 선택 검사 취소도 거부한다 |
| `pr-finish`, CLI | 없음 |
| 서버의 필수 체크·보호 규칙 | 없음 |

`checksProblem`의 기본 동작은 바꾸지 않는다. 예외는 `askGate`만 부르는 별도 판정으로 둔다. 공용 함수를 느슨하게 하면 AI 자동 병합까지 바뀌기 때문이다.

### 7.4 확인 창 문구

- `통과하지 않은 선택 검사: <이름>(취소 또는 시간 초과)`를 등록 근거와 함께 보여 준다. 해당 검사를 모두 적고 줄이지 않는다.
- 이때 `체크: n개 모두 완료(성공·건너뜀·중립)` 문구는 쓰지 않는다. 필수 체크 성공 수와 통과하지 않은 선택 검사 수를 나눠 적는다.
- 예외를 적용한 창에는 건너뛴(`skipped`) 체크의 이름도 모두 적는다. 실행되지 않은 검사를 Owner가 볼 수 있게 하기 위해서다.
- 이 검사는 결과를 모르는 상태다. 끝까지 돌았다면 실패했을 수도 있다는 점을 창에 적는다. 통과로 세지 않는다.
- GitHub Actions의 작업 시간 초과도 결론은 `cancelled`일 수 있어 결론 값만으로는 사람의 취소와 구분되지 않는다. PR #725처럼 실행 주석(annotation)에는 시간 초과가 적힐 수 있지만, 자유 문구이고 조회가 더 필요하므로 판정에 쓰지 않는다.

### 7.5 시간 예산과 조회 실패

- 훅의 내부 예산은 프로세스 시작부터 3.8초(`HOOK_BUDGET_MS`)로, 약 4초 안에 답해야 한다. 예산은 늘리지 않는다.
- 추가 조회는 최대 두 번이다. 2026-12-23에 `gh`로 한 번씩 쟀고, 표본이 하나씩이라 상한이 아니다.
  - 필수 체크 목록: `GET repos/<owner>/<repo>/rules/branches/<base>`, 약 0.3초.
  - 이전 시도: `GET repos/<owner>/<repo>/commits/<HEAD>/check-runs?filter=all&per_page=100`, 약 0.4초. 등록된 검사가 여럿 취소돼도 이 한 번으로 읽는다. 전체 수가 받은 수와 다르면 잘린 것으로 본다. PR #725의 `user-local-state`는 기본 조회에서 1건, `filter=all`에서 2건이었다.
- 두 조회 모두 등록된 검사가 실제로 `cancelled`일 때만 한다. 목록이 비었거나 전부 통과한 PR에는 추가 조회가 없다.
- 대상 브랜치와 체크 결과를 알아야 하므로 `scripts/lib/merge-boundary-reads.mjs`의 2차 동시 읽기에 넣어 두 조회를 함께 한다. 전체 예산과 별도로 각각 짧은 상한을 두어, 느린 응답이 뒤의 PR 재확인을 밀어내지 않게 한다.
- 조회 실패·시간 초과·형식 오류·목록 잘림이면 다시 읽지 않고 엄격한 판정으로 돌아간다.

### 7.6 구현 범위와 완료 조건

범위(보호 파일이 들어 있어 Owner가 병합한다):

- `scripts/lib/merge-boundary.mjs`: 정책 읽기·형식 검사, 확인 창 전용 체크 판정
- `scripts/lib/merge-boundary-guard.mjs`: `askGate` 연결, 창 문구
- `scripts/lib/merge-boundary-reads.mjs`: 조건부 규칙 조회와 이전 시도 조회
- `config/review-policy.json`: 빈 목록 추가. 실제 등록은 다른 PR로 나눈다
- 시험: `scripts/test-owner-ask-merge.mjs`, `scripts/test-merge-boundary.mjs`, `scripts/test-prefetch-merge-facts.mjs`, `scripts/test-prefetch-read-order.mjs`
- 감사 기록(RPL-650): 확인 창을 낸 병합은 상태 디렉터리의 `owner-confirm-audit.log`에 `requested` 한 줄을 남기고, 같은 `tool_use_id`의 Bash가 끝나면 `merged`(응답 `merged:true`·종료 코드 0) 또는 `ended`(그 밖, 병합 여부 확인 필요) 한 줄을 남긴다. 명령 원문·비밀값은 남기지 않는다. 1MB를 넘으면 `.1`로 한 번 옮긴다. 허용한 사람은 이 기록으로 증명되지 않는다. auto 모드에서도 PreToolUse의 ask는 공식 문서상 사람 확인 창으로 가지만 이것은 보장 문구가 아니다. 결과 줄(`merged`·`ended`)이 없으면 결과를 모르는 것이다(병합됐다고 쓰지 않는다). 모듈은 `scripts/lib/merge-boundary-owner-confirm-audit.mjs`(보호 경로). 시험: `scripts/test-owner-confirm-audit.mjs`(판정 표, 기록, 실패 응답, 기록 실패 시 판정 불변, 회전, 전이 보호 목록).
- 문서: 이 문서, `docs/contracts/workflow-preset-settings.md`, `instructions/harness.md`의 확인 창 조건 문장과 생성물

완료 조건(시험):

| 상황 | 기대 |
|---|---|
| 목록이 비었거나 없음 + 선택 검사 `cancelled` | 거부(지금과 같음), 추가 조회 0회 |
| 등록된 검사만 `cancelled`, 필수 전부 성공 | 확인 창. 이름과 "취소 또는 시간 초과" 표시, "모두 완료" 문구 없음 |
| 등록되지 않은 검사 `cancelled` | 거부 |
| 등록된 검사가 `failure`·`timed_out`·`action_required`·`startup_failure`·`stale`·모르는 값·진행 중 | 각각 거부 |
| 같은 이름 실행이 `cancelled` + 실패 또는 진행 중 | 거부 |
| 실패 후 재실행·취소(기본 조회에는 `cancelled`만 보임) | 거부 |
| 등록된 검사가 `cancelled`이고, 이전 시도 조회가 실패·시간 초과·형식 오류·잘림 | 각각 거부 |
| 등록된 검사가 `cancelled`이고 건너뛴 체크가 있음 | 창에 건너뛴 체크 이름을 모두 표시 |
| 이름은 같지만 GitHub Actions가 만들지 않은 `cancelled` 실행 | 거부 |
| 등록된 이름이 서버 필수 체크이고 `cancelled` | 거부 |
| 등록된 검사가 `cancelled`이고, 필수 체크가 없음·건너뜀·중립·실패이거나 서버 필수 목록이 빔 | 각각 거부 |
| 등록된 검사가 `cancelled`이고, 규칙 조회가 실패·시간 초과·형식 오류·잘림 | 각각 거부 |
| 모든 체크가 성공·건너뜀·중립 | 확인 창(지금과 같음), 추가 조회 0회 |
| PR 생성 시각이 적용 시작 시각과 같거나 앞, 또는 정책이 dev에 들어온 시각과 같거나 앞 | 각각 거부 |
| PR 생성 시각·`applies_from`·정책 적용 시각이 없음·깨짐·미래 | 각각 거부(`applies_from` 없음·깨짐은 정책 경고) |
| 금지된 이름 등록, `basis` 없음, 형식 오류 | 정책 경고, 확인 창 없음 |
| 등록된 검사가 `cancelled`인 AI 자동 병합·`pr-finish`·CLI | 거부(지금과 같음) |
| 검수 기록 없음, 하위 에이전트, 포크, 다른 HEAD | 거부(지금과 같음) |
| 두 추가 조회가 느림 | 훅이 예산 안에 답함 |

구현 PR은 병합 경계 변경이므로 게이트 등급의 독립 검수를 받는다. 되돌리기는 목록을 비우는 정책 PR 또는 구현 revert이며, 둘 다 지금의 엄격한 판정으로 돌아간다.

### 7.7 남은 결정과 한계

- `user-local-state`는 검토했고 등록하지 않는다. 필수 체크 `All scripts/test-* on Node 22`도 같은 시험 파일 4개를 건너뛰지 않고 실행하지만 조건이 다르므로, 빠지는 검증이 있는 "필수 검증"으로 본다.
  - Node 버전: `user-local-state`는 24, 필수 체크는 22다. 이 시험 4개를 Node 24에서 실행하는 워크플로는 이것뿐이다.
  - 상태 폴더: `user-local-state`만 `OH_MY_AI_STATE_ROOT`를 따로 지정한다.
  - 대상 커밋: `user-local-state`는 기본 checkout(PR 병합 결과), 필수 체크는 PR HEAD다.
- 기존에 열린 PR에는 적용하지 않는다(Owner 결정, 2026-12-23). 과거의 거부 판정도 바꾸지 않는다.
- 시간 초과의 원인 해결은 별개이며 RPL-520에서 다룬다. 근거 없이 제한 시간을 늘리지 않는다. 등록이 원인 해결을 대신하지 않는다.
- 한계: 규칙 조회는 저장소 규칙(ruleset)만 다룬다. 예전 방식의 브랜치 보호만 쓰거나 규칙과 함께 쓰는 저장소는 필수 목록이 빠질 수 있으므로 이 예외를 적용하지 않는다. 훅은 이 설정을 자동으로 알아내지 못하므로 등록 PR에서 확인한다.
- 한계: 창이 떠 있는 동안 바뀐 체크는 지금처럼 다시 확인하지 않는다.

## 8. 로그인·인증 PR의 dev 병합과 이름 단어 예외 (RPL-674, DEC-223)

목적: 제품의 로그인·인증 PR은 독립 보안 검수 뒤 AI가 dev에 병합할 수 있게 하고, 일반 안내서와 시험 파일은 이름의 단어만으로 Owner 확인 대상이 되지 않게 한다. 그 밖의 승인 경계는 넓히지 않는다.

### 8.1 이름 단어 예외

`auth`·`permission`·`migration`·`secret`이 이름에 들었다는 이유만으로 걸린 파일 중 아래를 뺀다. 목록은 `config/review-policy.json`의 `delta.owner_confirm_name_exceptions`에 있다.

| 종류 | 조건 |
|---|---|
| 일반 안내서 | `guide_globs` 안의 `.md` 파일 |
| 일반 시험 파일 | `test_globs` 안에 있고 이름이 `.test.*`·`.spec.*`·`*Test.java`·`*Test.kt` 모양이다(Java·Kotlin은 `src/test/` 안만). 이름에 `migration`이 든 폴더, 경로에 `secret`이 든 파일, `src/main/` 아래 파일은 빼지 않는다 |

- 보호 규칙 파일, 신뢰 루트, `owner_confirm_paths`는 먼저 판정하며 이 예외를 받지 않는다. `boundary_paths`에 든 파일(`docs/contracts/**`, `scripts/test-*.mjs` 등)도 받지 않는다.
- 이름에 계약·정책·거버넌스·ADR·결정·보안·가드·게이트·경계·병합·승인·규칙을 뜻하는 단어가 있으면 예외가 없다. 한글은 NFC로 맞춘 뒤 비교한다.
- F4 목표의 보호 경로 검사(`scripts/lib/f4-goal-approval.mjs`)도 같은 판정 함수를 쓰므로 이 예외가 적용된다. 8.2절은 적용되지 않는다.
- 상위 이동(`..`)·절대 경로·빈 구간·역슬래시가 있으면 예외가 없다. 정책 키가 없거나 형식이 틀리면 예외가 전부 꺼진다.
- 이 저장소(oh-my-ai)의 `server/test/**`는 등록하지 않았다. 검수 기록만으로 인증 시험을 통과시키지 않기로 정한 기존 시험(RPL-533, `scripts/test-owner-ask-merge.mjs`)이 있어, 바꾸려면 Owner가 따로 정한다.
- 시험 파일 예외를 쓴 PR은 검수 모드와 무관하게 같은 HEAD의 `MERGE_READY` 기록이 있어야 한다(인증 시험을 검수 없이 약화하지 못하게).

### 8.2 로그인·인증 코드 PR

`delta.auth_dev_merge`에 등록된 저장소만 대상이다. 항목은 `repo`, `path_globs`(로그인·인증 경로), `companion_globs`(함께 바꿔도 되는 일반 화면·시험 경로), `dev_auto_publish`(정확히 `false`), `basis`다. 형식이 하나라도 틀리면 등록이 전부 꺼진다. 아래를 모두 만족할 때만 Owner 확인 없이 병합하고, 하나라도 빠지면 지금처럼 Owner 확인이다.

1. 같은 저장소의 작업 브랜치에서 `dev`로 가는 열린 PR이고 rebase 병합이다. main 대상, 에픽, 동기화, 포크는 아니다.
2. Owner 확인 파일이 모두 `auth` 단어 때문에만 걸렸고 `path_globs` 안이다.
3. PR의 모든 파일(이름을 바꾸기 전 경로 포함)이 `path_globs`나 `companion_globs` 안의 코드·스타일 파일이거나 8.1절의 일반 안내서다. 빌드·배포 스크립트, 의존성, 설정, JSON은 목록 밖이므로 Owner 확인이다. 목록 안이어도 권한·접근 제어·마이그레이션·비밀값·키·결제·관리자·역할·인가·법률 문구를 뜻하는 이름이 있으면 Owner 확인이다. OAuth 동의와 구분이 애매한 `authorization`·`grant`도 Owner 확인이다.
4. 파일 목록이 완전하다.
5. 같은 HEAD의 최신 신뢰 기록이 `MERGE_READY`이고 `Scope: security` 줄이 있다.
6. 같은 HEAD의 체크 런이 1개 이상이고 모두 성공·건너뜀·중립이며, 실제 성공이 1개 이상이다. `pr-finish`도 같다(commit status만으로는 통과하지 않는다).

보안 검수 표시는 보안 관점으로 독립 검수한 Reviewer의 기록에만 넣는다. 3절 형식의 `Reviewer:` 줄 바로 아래에 한 줄을 더한다. `Review:` 줄부터 `키: 값` 줄이 끊기지 않고 이어진 묶음에서만 읽으며, 빈 줄이나 설명 문장 뒤의 줄은 읽지 않는다.

```
Scope: security
```

### 8.3 등록 상태

| 저장소 | 상태 | 이유 |
|---|---|---|
| `ranikun-labs/oh-my-ai-fe` | 등록 | 공개 웹의 Production 브랜치가 `main`이라 dev 병합은 공개되지 않는다(그 저장소 `docs/deploy/cloudflare.md` 6장) |
| `ranikun-labs/platform-services` | 등록 안 함 | dev push가 Gateway·Core를 DEV에 자동 배포한다(`.github/workflows/dev-ecs-release.yml`). 등록은 Owner가 따로 정한다 |
| `ranikun-labs/oh-my-ai` | 등록 안 함 | dev push에 연결된 DEV Lambda 자동 배포 워크플로가 있고 저장소 변수로 꺼져 있을 뿐이다. 가드는 그 변수를 읽지 못한다 |

- `oh-my-ai-fe`의 Production 브랜치를 `dev`로 바꾸기 전에(그 저장소 `docs/deploy/cloudflare.md` 11장의 계획) 이 등록을 먼저 지워야 한다. 지우지 않으면 AI의 dev 병합이 곧 공개 화면 변경이 된다.
- 등록·변경은 Owner가 확인하는 정책 PR로만 한다. 정책은 `origin/dev`에서 읽으므로 이 규칙을 넣는 PR 자신은 혜택을 받지 못한다.

### 8.4 한계

- `dev_auto_publish`는 사람이 적은 값이다. 가드는 배포 서비스의 실제 설정을 확인하지 못한다.
- 이름으로 판정한다. 권한·결제 로직이 평범한 이름의 파일에 들어 있으면 가드는 모른다. 보안 검수에서 확인한다.
- 필수 체크의 이름은 확인하지 않는다. 있는 체크가 모두 통과했는지만 보므로, 필수 체크가 아예 실행되지 않은 경우는 서버의 보호 규칙이 막아야 한다.
- `Scope: security`는 검수가 실제로 보안을 봤다는 증명이 아니다(3절과 같은 한계).
- 되돌리기: `auth_dev_merge`를 빈 배열로 하고 `owner_confirm_name_exceptions`를 지우면 이전 판정으로 돌아간다.
