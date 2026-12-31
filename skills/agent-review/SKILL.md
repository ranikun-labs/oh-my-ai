---
name: agent-review
description: Claude Code에서 고정 HEAD PR 또는 patch를 별도 서브에이전트(independent-reviewer)로 독립 검수(첫 검수 R1 또는 Delta 재검수)할 때 쓴다. Codex 독립 검수를 쓸 수 없을 때의 Claude 대체 경로다. 명시 호출(/agent-review)과 AI 제안으로만 실행한다. 질문·설명·단순 조회에는 쓰지 않는다.
metadata:
  source: born-here
  summary: Codex 없이 Claude 서브에이전트(independent-reviewer)로 고정 HEAD 독립 검수를 senior 기준에 맞춰 디스패치하고 결과를 PR 기록 형식으로 남긴다
---

# /agent-review — Claude 서브에이전트 독립 검수 디스패치

Writer 결과를 Writer와 다른 컨텍스트에서 고정 HEAD 기준으로 검수하게 한다.
이 Skill은 **디스패치 전략**만 소유한다. 누가 띄우는지, 프롬프트를 어떻게 만드는지, 결과를 어떻게 남기는지다.

## 경계 (정본 참조, 복사 금지)
- 검수 기준은 `skills/senior/SKILL.md`가 정본이다. 여기서 "R1"은 첫 검수(senior Review 모드)를 뜻한다. 심각도, MAJOR 4유형, Finding 판정(CLOSED / OPEN / UNKNOWN), 재검수 범위가 senior 소관이다.
- 검수가 필요한지와 등급 추천 기준은 `instructions/harness.md`의 위험도별 검수 깊이 절이 정한다. 검수는 기본 ADVISORY 이며, 저장소가 `review.mode=required`를 켜면 필수다(RPL-401).
- 프롬프트 본문은 `references/review-prompt-template.md`다.
- 검수에서 얻은 교훈(Knowledge 후보)의 형식과 병합 후 기록 흐름은 `docs/contracts/review-knowledge-push.md`가 정본이다.
- 검수 주체는 PR 작성자와 달라야 한다. required 저장소의 병합 가드는 같은 HEAD의 검수 기록(PR 코멘트)을 확인한다. 하네스 실행 정책 확인이며 위조 방지가 아니다.

## 절차
1. 대상 확정: PR 번호, 고정 HEAD 전체 SHA, Base 전체 SHA와 ref, 검수 범위를 정한다. 검수 대상 HEAD가 바뀌면 이전 결과는 그 HEAD에 대한 것이 아니다.
2. 프롬프트 작성: `references/review-prompt-template.md`의 첫 검수 또는 Delta 템플릿에 자리표시자를 채운다. 건네기 전 `senior` Prompt Preflight를 1회 거친다. 변경 성격은 diff에서 실제로 바뀌는 동작을 보고 Main이 적는다. 확장자나 저장소 이름만으로 정하거나 위험 등급을 추론하지 않는다. 맞는 기존 전문 Skill이 있으면 저장소의 `skills/<이름>/SKILL.md` 경로를 적고(예: Backend Auth → skills/springboot-security, DB Migration → skills/database-migration, Frontend UI → skills/design), 없으면 `없음`. 자동 분류 도구는 만들지 않는다.
3. 디스패치: 이 검수를 포함하는 Owner 승인(명시 호출 포함)이 있을 때만 `independent-reviewer` 서브에이전트를 띄운다. 승인이 없으면 `dev-main-flow`의 검수 경로 선택 절을 따른다. 같은 HEAD의 유효한 검수가 있으면 다시 띄우지 않는다. 승인 범위 안에서 `independent-reviewer` 서브에이전트를 1회 띄운다. model과 effort를 항상 직접 지정한다. 발효된 모델 정책 밖의 값이면 실행 전에 거부되므로 `ohmyai models default --role reviewer --runtime claude --grade <등급>`으로 허용 값을 확인한다. 실패하면 같은 호출을 반복하지 않고 오류 원문과 함께 멈춘다.
4. 결과 수집: 에이전트가 돌려준 판정 본문(판정 어휘, Finding, 실행 위치, 실제 HEAD)을 그대로 받는다. 실제 HEAD가 요청과 다르면 BLOCKED로 보고한다. Coverage가 미완료이거나, `결과 종류`가 중단이거나 없거나, 확인·미확인 파일이 없거나, 계획·상태만 온 답은 검수 완료로 보지 않는다. 근거와 지적은 보존하고, 같은 HEAD면 PR마다 미확인 범위만 이어서 요청한다(새 검수 호출의 승인 규칙은 그대로다). 순서는 같은 세션 이어하기 1회, 다른 독립 검수 세션 인계, 진전 없으면 멈추고 Owner에게 보고다. 세부는 `references/review-prompt-template.md`의 외부 검수 요청문 절을 따른다. 외부 결과를 받으면 Main은 전체를 다시 검수하지 않는다. PR·Base·HEAD·Writer·Reviewer 일치, 확인 대상마다 증거가 있는지, 지적과 핵심 근거가 가리키는 원문, 같은 HEAD의 CI만 확인한다. HEAD가 다르면 쓰지 않고, 증거가 부족하면 미완료로 두고 빠진 항목만 요청한다. 이 확인은 공식 검수 인정이 아니다.
5. PR 기록: Main이 아래 형식의 PR 코멘트를 1개 남긴다. 검수하지 않았으면 같은 형식으로 `NOT_RUN` 또는 `SKIPPED`를 적고 PASS·MERGE_READY로 쓰지 않는다.
6. 수정이 생기면 Delta 재검수를 같은 방식으로 한다. 변경 범위만 본다.

## PR 기록 형식 (검수했을 때 PR 코멘트 1개)
```
Review: MERGE_READY | CHANGES_REQUIRED | BLOCKED | NOT_RUN | SKIPPED
HEAD: <전체 SHA>
Writer: <Writer 식별자>
Reviewer: <Reviewer 식별자>
Findings: BLOCKER n / MAJOR n / MINOR n — 핵심 1~3줄
Coverage: 완료 | 미완료 — 확인 n/전체 n, 미확인: <없음 | 파일·범위>
CI: <run 링크> <결과>
Knowledge: <후보 n건 | 없음>
```
- Coverage가 미완료면 Review에 MERGE_READY를 쓰지 않는다. 병합 가드는 이 줄을 읽지 않으므로 기록하는 Main이 확인한다.
- 외부 AI 검수의 경로와 인정 조건은 `skills/dev-main-flow/SKILL.md`를 따른다. 요청문은 `references/review-prompt-template.md`의 "외부 검수 요청문" 절로 만든다.
- 이 코멘트가 병합 가드가 읽는 검수 기록이다(required 저장소). 같은 HEAD의 최신 기록이 Review: MERGE_READY이고 Writer·Reviewer가 서로 달라야 한다. 위조 방지나 서버 강제가 아니다.
- 형식과 다르게 쓴 판정은 병합 가드가 거부한다. 판정을 바로잡거나 바꿀 때는 기존 댓글을 고치지 말고 위 형식 그대로 새 댓글을 단다(`docs/contracts/review-merge-responsibility.md` 3절).

## 인정되지 않은 외부 결과 기록 예
외부 AI 결과가 공식 증거로 인정되지 않을 때는 아래처럼 `Review: NOT_RUN`으로 남기고 결과는 참고로만 적는다. 참고 판정은 `Review:`·`판정:`·`verdict:` 줄에 쓰지 않는다.
```
Review: NOT_RUN
HEAD: <전체 SHA>
Writer: <Writer 식별자>
Reviewer: <외부 검수 식별자>
Findings: BLOCKER n / MAJOR n / MINOR n — 핵심 1~3줄
Coverage: 완료 | 미완료 — 확인 n/전체 n, 미확인: <없음 | 파일·범위>
CI: <run 링크> <결과>
Knowledge: <후보 n건 | 없음>
참고 검수: <외부 AI 이름과 표시된 모델> — <판정>
참고 Coverage: 완료 | 미완료 — 확인 n/전체 n
추론 강도: 요청 <값|지정 안 함> / 실제 <값|UNKNOWN>
```

## 한계
- 공유 GitHub 계정이면 작성자와 검수자를 기술적으로 구분할 수 없다.
- 병합 가드는 어느 AI가 검수했는지 구분하지 못한다. 기록하는 Main이 외부 결과의 인정 여부를 확인한다.
- 문구로 외부 AI의 강제 종료나 사용량 한도는 막지 못한다. 그때는 이어하기 요청문을 쓴다.
- 다른 세션에 인계해도 완료가 보장되지 않는다. 여러 세션의 확인을 합쳐도 자동으로 공식 검수가 되지 않는다.
- 검수 강도(모델·effort)는 검수자 자기 보고다. 서버가 검증하지 않는다.
- 로컬 기록에는 서명이 없다. 강제 장치는 GitHub 서버 측 리뷰·필수 check와 병합 경계 가드가 맡는다.
