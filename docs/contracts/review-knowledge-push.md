# 검수 교훈 Knowledge Push 계약 (RPL-294)

> 상태: **설계 확정(Owner 결정 D6, RPL-294 코멘트 12029, 2026-12-21), 구현 범위는 검수 프롬프트 후보 절과 이 계약 문서까지. RPL-355에서 로컬 후보 추출 명령(§12)을 추가했다.**
> 이 문서는 정본 문서에 자동으로 기록하는 스크립트·훅·DB를 만들지 않는다. 정본 기록은 Main이 기존 문서 흐름으로 수행한다. 로컬 후보를 모으는 `ohmyai lessons` 명령(§12)은 있으며, 정본 문서에는 쓰지 않는다.
> 관련: [검수·병합 책임 계약](review-merge-responsibility.md) · [Agent Review 스킬](../../skills/agent-review/SKILL.md) · [검수 프롬프트 템플릿](../../skills/agent-review/references/review-prompt-template.md)
>
> 범위: 이 문서는 검수 교훈(후보) 기록 계약이다. 같은 기록 흐름을 쓰는 "반복 실패 경험"(§10)과 "Research 결론"(§11)의 기록 규칙도 함께 정한다. 파일 이름은 바꾸지 않는다.

## 1. 결론

- 목적은 검수를 "통과 증명 기록"이 아니라 "개발 경험의 축적"으로 쓰는 것이다.
- 독립 검수에서 나온 교훈 중 다음 개발에 다시 쓸 가치가 있는 것만 **후보(candidate)** 로 남긴다.
- 후보는 병합 후 기록 위치에 모은다. 공통 하네스 교훈은 harness-foundation-docs의 `docs/history/review-lessons.md`, 제품 고유 교훈은 그 제품 docs 레포의 같은 경로다. 어느 쪽인지 애매하면 기록하지 않고 Owner에게 묻는다.
- 저장 실패는 로그 한 줄로 끝내고 개발·검수·병합을 막지 않는다(비차단).
- 새 DB, 벡터 DB, 감시용 Agent, 새 훅은 만들지 않는다.

## 2. 무엇을 남기고 무엇을 남기지 않나

남긴다. 대상은 5종이다.

| 종류 | 예 |
|---|---|
| 반복 결함 패턴 | 같은 유형의 누락이 여러 PR에서 반복됨 |
| 보안·동시성·데이터 정합성 불변식 | "이 값은 항상 서버에서 재검증" 같은 깨지면 안 되는 규칙 |
| 설계 Trade-off | 선택한 방식, 버린 방식, 숨은 비용 |
| 원인과 해결 | 증상이 아니라 근본 원인과 그 해결 |
| 재발 방지 | 다시 생기지 않도록 넣은 구조·테스트·검사 |

남기지 않는다.
- 정상 통과 PR (교훈이 없으면 기록하지 않는다)
- 전체 검수 로그, 실행 출력 원문
- 모델·effort·Fast mode 등 실행 증명 정보 (검수 기록의 증명 체계는 RPL-401에서 제거됐다)
- 비공개 결정, 가격·사업 판단, 개인정보, 시크릿, 내부 계획 내용

## 3. 후보 형식 (검수 출력의 선택 절)

검수 프롬프트의 "Knowledge 후보 절"(`skills/agent-review/references/review-prompt-template.md`)에 따른다.

- 해당 없으면 `없음` 한 줄만 쓴다.
- 후보 1건은 5줄이다. 줄마다 사실 하나만 쓴다.
  - 요지: 한 문장
  - 적용 범위: 모듈·경로·상황
  - 출처: Jira 키 · PR 번호 · 커밋 SHA (있는 것만)
  - 상태: `candidate` (검수 시점에는 항상 candidate)
  - 재확인 조건: 이 교훈이 다시 맞는지 볼 조건 한 줄
- 판정(`MERGE_READY` / `CHANGES_REQUIRED` / `BLOCKED`)과 Finding 형식은 바뀌지 않는다. 후보 절은 그 뒤에 덧붙이는 선택 항목이다.

## 4. 기록 흐름 (병합 후 비동기)

1. 검수 결과에 후보가 있으면 Main이 PR 기록에 `Knowledge: <후보 n건 | 없음>` 한 줄을 남긴다(`skills/agent-review/SKILL.md` PR 기록 형식).
2. PR이 병합된 뒤 Main이 §1에 정한 `docs/history/review-lessons.md`(공통 또는 제품 고유)에 후보를 추가한다.
   - 다음 docs PR 묶음에 함께 넣는다. docs PR마다 따로 열지 않는다.
   - 파일 실제 생성은 harness-foundation-docs PR로 진행 중이다(생성 PR 진행 중). 파일이 없는 동안 기록할 후보는 그 PR이 머지된 뒤 추가한다.
3. 항목 추가 전에 같은 요지가 이미 있는지 해당 `docs/history/review-lessons.md`를 검색한다. 있으면 새 항목을 만들지 않고 기존 항목의 출처에 PR·커밋을 덧붙인다.
4. 기록 실패(docs 레포 접근 불가, 연결 없음, 쓰기 실패)는 로그 한 줄만 남긴다. 병합과 개발 흐름을 멈추지 않는다.

기존 자산 재사용
- 현재 유효한 docs 위치 확인: `knowledge-resolve` 스킬 (`ohmyai knowledge resolve`). 정본 질문은 이 명령을 먼저 쓴다.
- 기록 위치: 대상 docs 레포의 `docs/history/` 디렉터리 규칙을 따른다.
- 새 저장소, 새 인덱스, 새 자동화는 만들지 않는다.
- 다시 찾는 방법: `ohmyai knowledge resolve --types spec,adr,decision,history --topic "<단어>"`.
  - 기본 조회(`--types` 생략)에는 `history`가 포함되지 않는다(기본값 spec·adr·decision). 교훈을 찾으려면 `history`를 명시한다.
  - 교훈은 후보 기록일 뿐이므로 찾은 뒤에도 정식 문서(spec·ADR·결정 기록)를 먼저 확인한다.

교훈과 정식 계약의 관계
- 교훈(`history`)은 후보 기록이다. spec·ADR·결정 기록을 바꾸거나 대신하지 않는다.
- 교훈과 정식 계약이 어긋나면 정식 계약이 우선한다. 교훈은 그 자리에서 무시하고, 어긋남은 Owner에게 알린다.
- 교훈을 규칙으로 올리려면 정식 문서를 고치는 별도 절차(계약 변경, 결정 기록)를 거친다. 교훈 파일을 고쳐서 규칙이 되게 하지 않는다.

## 5. 상태 전이 (candidate → verified)

| 전이 | 조건 | 누가 |
|---|---|---|
| candidate → verified | 같은 패턴이 다른 PR에서 다시 확인됨 | Main이 확인 근거(PR·커밋)를 항목에 추가하고 상태를 바꾼다 |
| candidate → verified | Owner가 수락 | Owner 결정을 받은 뒤 Main이 기록한다 |
| 유지 | 재확인 조건이 아직 확인되지 않음 | 아무도 바꾸지 않는다 |

- verified는 "맞다고 확인됨"이다. 자동으로 적용되는 규칙이 아니다. 다음 개발의 검토 입력으로만 쓴다.
- 후보를 검수 프롬프트가 verified로 쓰지 않는다. 검수자는 항상 candidate로 쓴다.

## 6. 모드별 적용

- ADVISORY 모드(`review.mode=advisory`, 기본값): 실제 독립 검수를 했을 때만 선택적으로 후보 절을 쓴다. 검수를 하지 않았으면 기록할 것이 없다.
- REQUIRED 모드: 검수가 필수이므로 후보 절이 함께 나온다. 후보가 없으면 `없음`을 쓴다.
- 두 모드 모두 병합 가드는 이 기록을 읽지 않는다. 후보 유무는 병합 조건이 아니다.

## 7. 실패 모드와 대응

| 실패 | 영향 | 대응 |
|---|---|---|
| 같은 교훈이 여러 번 기록됨 (중복 기록) | 문서가 부풀고 같은 패턴이 과대평가됨 | 기록 전 검색, 기존 항목에 출처 추가 (4절 3번) |
| 민감정보·시크릿이 후보에 섞임 | 공개 레포 노출 | 후보에는 요지·경로·키만 쓴다. 출력 원문·토큰·내부 주소를 넣지 않는다. 검수자는 원문을 복사하지 않는다 |
| 비공개 결정이 공개 레포에 기록됨 | 정책 위반 | 비공개 결정은 공개 레포에 쓰지 않는다. 문서 산출물 추적 정책(`CLAUDE.md`의 "문서 산출물 추적 정책")을 따르고, 비공개 위치에만 남긴다 |
| docs 기록 실패로 병합이 막힘 | 개발 흐름 정지 | 비차단. 로그 한 줄만 남기고 넘어간다 |
| 후보가 너무 많아 노이즈가 됨 | 교훈의 가치 하락 | 5종 해당하는 것만 쓴다. 정상 통과 PR은 기록하지 않는다 |
| 오래된 교훈이 현재 코드와 맞지 않음 | 잘못된 가이드 | 재확인 조건을 항상 적고, verified 전환 시 재확인 근거를 남긴다 |

## 8. 숨은 비용

- 사람이 기록을 빠뜨리면 축적이 끊긴다. 정본 기록은 자동이 아니므로 Main의 수행 규칙에 의존한다. 로컬 후보 추출(§12)은 후보만 모을 뿐 정본을 채우지 않는다.
- 후보 절이 검수 출력을 길게 만든다. 해당 없으면 `없음` 한 줄로 끝내 비용을 막는다.
- docs 레포와 이 레포가 나뉘어 있어, 교훈의 출처 링크가 깨질 수 있다. 출처에는 PR 번호와 커밋 SHA를 같이 적는다.

## 9. 범위 밖

- `docs/history/review-lessons.md` 실제 파일 생성: harness-foundation-docs PR로 진행 중이다(생성 PR 진행 중, 이 저장소 범위 밖).
- `docs/history/failure-lessons.md` 실제 파일 생성: 기록할 실제 사례가 생길 때 Main이 만든다. 사례 없이 미리 만들지 않는다.
- 정본 문서에 자동으로 쓰는 스크립트, 훅, config 변경 (이 구현에서 하지 않는다. 로컬 후보 추출 명령은 §12에 있다)
- 후보의 검색 인덱스, 벡터 저장소, 감시 Agent

## 10. 반복 실패 경험

실행 장애(도구·명령 실패)를 복구하면서 얻은 원인과 방지 규칙을 다음 작업에서 다시 찾을 수 있게 남긴다. 장애 처리 자체(재시도 상한, 대피 경로)는 `skills/execution-recovery/SKILL.md`가 정본이다.

- 대상: 같은 원인이 2회 이상 반복됐거나, 중대한 장애였던 경우만. 한 번 나고 끝난 실패는 기록하지 않는다.
- 담당: 복구를 수행한 세션의 Main이 쓴다. Writer·Reviewer가 임의로 쓰지 않는다.
- 기록 항목 5개: 원인, 영향, 방지 규칙, 검증, 적용 범위. 한 항목에 사실 하나만 쓴다.
- 상태: `candidate`로 시작한다. `verified` 전환 조건은 §5와 같다(같은 패턴이 다시 확인되거나 Owner가 수락).
- 위치: 공통 하네스 실패는 harness-foundation-docs `docs/history/failure-lessons.md`, 제품 고유 실패는 그 제품 docs 레포의 같은 경로다.
- 금지: 개인 장부 원문, 기기 경로, 비밀값, 비공개 결정. 요지·원인·규칙만 쓴다.
- 중복 방지: 기록 전에 같은 원인을 `ohmyai knowledge resolve --types history --topic "<단어>"`로 조회한다. 있으면 새 항목을 만들지 않고 기존 항목의 출처에 사례를 덧붙인다.
- 개인 장부와의 관계: 개인 장부는 그대로 개인 것이다. 이 절은 그중 조건(§10 대상)을 채운 것만 요지로 옮기는 절차다. 기존 `docs/incidents/` 문서는 옮기지 않는다.

## 11. Research 결론

Research 결과를 다음 작업에서 다시 쓰기 위해 Owner가 확정한 결정만 기존 결정 기록에 남긴다. 새 결론 저장소를 만들지 않는다.

- 대상: Owner가 확정했고 공개해도 되는 결정만 쓴다. 미확정·보류 결론은 쓰지 않는다.
- 위치와 형식: `instructions/harness.md`의 "spec·결정·세션 — 원칙" 절에 있는 결정 한 줄 규칙을 따른다(여기서 복사하지 않는다). 그 줄에 결정, 근거 링크, 출처, 재검토 조건을 함께 둔다.
- 비공개 경계: 비공개 연구 본문, 사업 판단, 가격, 내부 정책은 공개 저장소에 적지 않는다. 승인된 비공개 위치에만 남긴다.
- Tech Hive 게시 절차와 승인 경계는 그대로다. 이 절은 게시 승인을 대신하지 않는다.

## 12. 로컬 후보 추출 명령 (RPL-355)

- 명령: `ohmyai lessons extract|list|clear`. 검수 기록(PR 코멘트의 `Review:`·`Knowledge:` 줄)에서 후보를 뽑아 이 PC의 상태 폴더에 모은다. 모델을 부르지 않는다.
- 후보 생성과 정본 기록은 나뉜다. 이 명령은 정본 문서(`docs/history/review-lessons.md`)를 쓰지 않고, 승격(candidate → verified)도 하지 않는다. 정본에 옮기는 것은 사람(Main)이 §4 절차로 한다.
- 입력: `--input <JSON 배열 파일|->`(GitHub 코멘트 형식) 또는 `--repo <owner/name> --pr <번호>`(gh api 읽기 전용, 100개씩 끝까지). 기본은 미리보기이고 `--save`일 때만 저장한다.
- 5줄 블록: `Knowledge:` 뒤가 비었거나 "후보 n건"이고, 바로 아래(또는 "Knowledge 후보" 제목 아래)에 `- 요지:` 블록이 온다. 필드 줄은 `  적용 범위:`와 `- 적용 범위:`를 모두 받는다.
- 출처: 저장소·PR·코멘트 번호는 코멘트 URL(https://github.com/<owner>/<repo>/pull 또는 issues/<n>#issuecomment-<id>)이 정한다. URL의 코멘트 번호가 id와 다르면 제외한다(source_mismatch). URL이 있는데 --repo·--pr·항목의 repo 필드와 다르면 제외한다(source_mismatch, 개수에 표시). URL이 없을 때만 명시값을 쓴다.
- 원인 미확정: 검수 기록 본문의 다른 줄(Knowledge 줄 제외)이 원인을 추정·미확정·재현 못 함이라고 밝히고, 그 교훈이 규칙 서술이면 `hold`로 둔다. UNKNOWN 단어 하나만으로는 hold로 만들지 않는다.
- 진행 상태: "지적을 닫음"·"부분 종결"·"~할 예정이다" 같은 처리 메모는 status_note로 제외한다. 단어 "남음"이 문장 중간에만 있으면 메모가 아니다.
- 저장 위치: `${XDG_STATE_HOME:-~/.local/state}/oh-my-ai/lesson-candidates/<owner>__<name>.json`. 폴더 0700, 파일 0600. 임시 파일을 쓴 뒤 rename하고, 저장 파일 단위 잠금으로 동시 저장이 서로 덮어쓰지 않게 한다. 깨진 파일은 덮어쓰지 않고 멈춘다.
- 분류: `candidate` · `hold` · `none` · `needs_review`(사람 확인) · `excluded`(environment·one_off·status_note·secret·secret_suspect·injection·malformed·untrusted_author·source_mismatch) · `duplicate`(기존 후보에 출처 추가, 또는 `--known` 문서와 중복).
- 저장 기준(교훈임이 분명한 것만 저장): 비밀·주입 검사를 통과하고, 문장 끝이 현재형 규칙 서술(~ㄴ다: 한다·않는다·된다·둔다 등)이어야 `candidate`로 저장한다. 조건 어미(~하면·~면)만으로는 규칙이 아니다.
- 사람 확인(`needs_review`): 규칙 서술이 없거나 과거형 사건만 말하거나, 과거 사건과 규칙이 섞여 환경·외부 장애 쪽이면 저장하지 않고 화면·`--json`에만 요지와 출처를 보인다. 개수는 따로 센다. 확실하지 않은 제외는 `excluded` 대신 이 분류로 보낸다(진짜 교훈을 조용히 버리지 않기 위해서다).
- `excluded`는 확실한 경우만 쓴다: 처리 메모(예정·닫음·남음·종결)는 status_note, 오늘·이번 PR 사건은 one_off, 과거 환경 사건은 environment.
- 저장되는 것은 `candidate`와 `hold`뿐이다. `needs_review`·`excluded`는 저장하지 않는다. `verified`는 어디서도 만들지 않으며, 입력의 `verified`는 거부한다(malformed).
- 신뢰: `author_association`이 OWNER·MEMBER·COLLABORATOR가 아니면 제외한다. 필드가 없으면 `author_unverified: true`로 표시하고 제외한다.
- 비밀·주입: 원문을 출력하거나 저장하지 않고 종류와 코멘트 id만 남긴다. 알려진 모양(GitHub·AWS·Slack·Stripe·Google·OpenAI/Anthropic·npm 토큰, URL 자격증명, 라벨 뒤 값)은 `secret`이다. 그 밖에 공백 없는 20자 이상 토큰이 영문+숫자이거나 숫자·하이픈 덩어리인데 git SHA·URL·파일 경로·점·밑줄 식별자로 설명되지 않으면 `secret_suspect`로 제외한다. 주입은 AI·Main·검수자·Owner에게 승인·병합·승격·무시·실행을 시키는 명령문(~하라·~해라·~하세요)만 해당한다. "사람이 확인한다" 같은 일반 규칙은 해당하지 않는다. 검사 중 예외가 나면 거부한다(fail-closed). `needs_review` 원문도 내보내기 전에 같은 검사를 거친다.
- 저장 금지 규칙은 Hermes Agent(NousResearch, MIT, a6a705983d77be85fa50121eb5f7768f4f6c321d, agent/background_review.py)의 "저장하지 말 것" 목록 취지를 참고해 새로 썼다. 문구와 코드는 복사하지 않았다.
- 정본 옮기기: `ohmyai lessons list`로 후보를 보고, §4 절차(중복 검색, 출처 PR·커밋 기록)로 `review-lessons.md`에 옮긴다. 옮긴 뒤 `ohmyai lessons clear --id <id>`로 로컬 후보를 지울 수 있다.
- 숨은 비용: 후보는 이 PC에만 있어 다른 PC와 공유되지 않는다. 사람이 옮기지 않으면 축적되지 않는다. 임계값(글자쌍 Jaccard 0.8)은 표현만 다른 같은 교훈을 일부 따로 남길 수 있다. 다른 교훈을 합치지 않는 쪽을 택했기 때문이다.
