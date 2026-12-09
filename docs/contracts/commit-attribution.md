# Commit Attribution Contract

> **Status:** Draft. Owner 결정 전 추천안이다. 이 문서는 어떤 가드·훅·CI도 바꾸지 않는다. 실제 값과 적용 여부는 Owner 결정 후 별도 변경으로 확정한다.

## 1. 문제와 목표

- 목표: 커밋을 보고 "AI가 쓴 내용", "Owner가 실제로 기여한 내용", "AI 모델이 적용됐다는 사실"을 구분할 수 있게 한다. 그래야 GitHub 기여 집계가 실제 기여와 맞는다.
- 지금 문제: 런타임마다 커밋 trailer가 다르게 붙는다(모델 trailer, 세션 trailer 자동 부착). 작성자 필드만으로는 Owner 기여와 Owner 승인을 구분할 수 없다.
- 이 문서의 범위: 용어, 추천 규칙, 런타임 관측값, 검증 계획, 열린 Owner 결정. 실행 로직은 `scripts/attribution-report.mjs`(읽기 전용 관측)만 가진다.

## 2. 용어 (Git 필드와 역할을 구분한다)

| 용어 | Git 위치 | 의미 | 예 |
|---|---|---|---|
| Author | `%an` / `%ae` | 커밋 내용을 실제로 작성한 주체 | AI 런타임 신원 |
| Committer | `%cn` / `%ce` | 커밋을 만들어 기록한 실행 주체 | 커밋을 실행한 환경 |
| Co-authored-by | `Co-authored-by:` trailer | 실제 내용(문장·코드·설계 결정)에 기여한 추가 주체 | Owner의 noreply 주소 |
| 작업 책임자(Owner) | Git 필드 아님 | Jira 담당, PR 승인으로 표시한다 | Jira 담당자, PR 승인 리뷰 |

- 승인·지시·리뷰 코멘트는 Co-authored-by가 아니다. 내용에 기여한 것만 해당한다.

## 3. 추천 규칙 (Draft, Owner 미확정)

1. Author는 실제로 작성한 AI 런타임 신원 그대로 둔다. 사람 이름으로 바꾸지 않는다.
2. Owner가 내용에 실제로 기여한 커밋에만 Owner의 승인된 GitHub noreply 주소로 `Co-authored-by`를 추가한다.
   - 기여 판정 기준: Owner가 직접 쓴 문장·코드·설계 결정이 diff에 반영된 경우.
   - 제외: 단순 승인, 지시, 방향 제안, 리뷰 코멘트.
3. Owner 주소는 비공개 프로필(레포 밖 `git-identity.json`의 `owner_noreply` 필드)에서 읽는다. 공개 문서와 예시에는 `<owner-noreply>` 자리표시자만 쓴다. 실제 이메일·계정 ID는 쓰지 않는다. 회사 저장소와 개인 저장소는 값을 분리한다.
4. 모델 trailer `Co-Authored-By: Claude <모델> <noreply@anthropic.com>`은 실제 적용된 모델만 적는다. 기여자 식별이 아니라 모델 식별 용도다. 사람 기여 집계에 넣지 않는다.
5. 세션 ID trailer(`Claude-Session:`)는 공개 저장소에서 생략을 추천한다. 세션 URL이 외부에 노출되고 기여 집계에 쓸모가 없다. 런타임이 이 trailer를 끌 수 있는지는 **UNKNOWN**이다.

## 4. 트레이드오프와 숨은 비용

- Owner 공동 기여 표기는 사람 판단이다. 기준을 적용하는 사람이 달라지면 과잉 표기나 누락이 생긴다. 자동화하지 않는 것을 추천하는 이유다.
- 모델 trailer는 런타임 동작에 의존한다. 런타임이 바뀌면 문서와 실제가 어긋난다. 관측 스크립트로 주기 확인이 필요하다.
- 현재 병합 방식은 rebase merge다. trailer는 커밋 메시지에 그대로 남는다. 나중에 squash merge로 바꾸면 trailer가 사라지거나 합쳐지므로, 병합 방식을 바꾸는 결정에 이 문서를 함께 검토해야 한다.
- 집계 가드(`ai_author_emails` 등)에 Owner 주소를 넣으면 그 주소를 AI로 오인하는 가드 변경이 된다. 보호 대상 변경이므로 Owner Gate다.

## 5. 실패 모드

- 주소 노출: 실제 이메일이나 계정 ID를 공개 커밋·문서에 쓰면 과거 커밋을 고칠 수 없다(rewrite 금지). 방지: 리포트는 주소를 출력하지 않고 `@` 출력 여부를 테스트가 확인한다.
- 잘못된 Owner 주소 부착: 다른 사람 기여로 집계된다. 정정은 이후 커밋에서 하고 과거 커밋은 건드리지 않는다.
- 공동 기여 과잉 표기: 승인만 한 커밋에 붙으면 기여 그래프가 왜곡된다. 기준 3항을 따른다.
- 보호 파일 변경: 가드·승인 검사 스크립트를 바꾸면 Owner 승인 재평가 대상이다.

## 6. 런타임 매트릭스 (관측값과 UNKNOWN)

관측 명령: `git log -5 --format='%an|%cn|%G?'` (이메일은 기록하지 않는다).

| 런타임 | author 이름 | committer 이름 | 서명 상태 | 비고 |
|---|---|---|---|---|
| Claude Cloud | 관측: `Claude` | 관측했으나 개인 계정 식별자 형태라 생략 | 관측: `N` (서명 없음) | 최근 5개 커밋 모두 동일 |
| Claude Local | UNKNOWN | UNKNOWN | UNKNOWN | 미관측 |
| Codex Cloud | UNKNOWN | UNKNOWN | UNKNOWN | 미관측 |
| Codex Local | UNKNOWN | UNKNOWN | UNKNOWN | 미관측 |

- 모델 trailer, 세션 trailer 부착 여부는 Claude Cloud에서 이 Writer가 붙인 커밋으로만 확인된다. 그 외 런타임은 UNKNOWN이다.

## 7. 금지

- 과거 커밋 rewrite, force push.
- 전역 Git 설정 변경.
- 무단 훅 설치.
- 실제 이메일·계정 ID·비공개 정책 값을 공개 문서나 커밋에 기록.

## 8. 검증 계획 (전부 NOT_RUN)

1. 대표 신규 커밋 1건에 Owner 기여 trailer를 표기한다. 전제: Owner 주소 확정.
2. rebase merge 후 trailer가 보존되는지 `git log --format=%B`로 확인한다.
3. GitHub 기여 집계에 Owner가 반영되는지 확인한다.
4. `node scripts/attribution-report.mjs --range <병합 후 범위>`로 집계가 기대와 맞는지 확인한다.

## 9. 열린 Owner 결정

1. Owner 공동 기여 표기를 수동으로 할지 자동화할지. 추천: 수동, 자동화는 보류.
2. 기여 판정 기준을 diff 반영 기준으로 확정할지. 추천: diff 반영 기준 유지.
3. 공개 저장소의 세션 ID trailer를 생략할지. 추천: 생략.
4. 회사·개인 저장소별 `owner_noreply` 분리 방식. 추천: 저장소별 프로필로 분리.
5. 모델 trailer를 실제 적용 모델만 적는 형식으로 유지할지. 추천: 유지.
6. 가드 `ai_author_emails`에 Owner 주소를 넣을지. Owner Gate, 추천: 넣지 않고 별도 판정 로직으로 분리.
