---
name: harness-automation
description: Use after deciding to automate a recurring/manual task — to evaluate whether it's ripe, pick the right form (skill vs slash-command vs agent vs script), structure it, and manage its lifecycle. The detection/nudge trigger lives in CLAUDE.md; this skill is the post-confirmation structuring method.
metadata:
  source: born-here
  summary: 반복 업무를 감지하고 적절한 자동화 형태로 구조화
---

# 반복 업무 자동화 — 구조화 양식

## 전제
**감지·넛지 트리거는 CLAUDE.md(상시 로드)에 있다.** 이 스킬은 그 넛지가 **컨펌된 뒤** — "이걸 자동화하자"가 정해진 다음의 평가·형태선택·구조화·정리를 다룬다.

## 착수 게이트 (만들기 전 확인)
1. **3회+ 반복**했는가 (rule of three). 1~2회면 local 후보 로그만.
2. **흐름이 안정**됐는가. 아직 바뀌는 중이면 보류 — 만들고 곧 4번 고칠 거면 이르다.
3. **ROI > 유지비**인가.

미달이면 현재 대화에서 일반화 가능한 아이디어만 요약한다. Prompt-routing hook은 원문을 저장하지 않고, 요청을 정규화한 의도 해시별 count·first_seen·last_seen만 Harness clone/worktree별 user-local state의 `automation/candidates.json`에 세며(3회 이상이면 hook이 자동화 후보 안내를 붙인다), 해시에서 원래 요청을 복원하거나 후보 설명으로 취급하지 않는다. `automation-backlog.md`는 사용자가 확인한 항목만 수동 승격하는 tracked backlog로 둔다.

## 형태 선택 — 하나만 추천 (survey 금지)
| 형태 | 언제 |
|------|------|
| 슬래시 커맨드 | 메인 세션에서 사용자가 실행하는 다단계 워크플로 (조회→가공→출력) |
| 에이전트 | 독립 위임해 결과만 받는 작업, 병렬화 이득 있을 때 |
| 스킬 | 특정 도메인 지식·판단 패턴을 반복 적용 (절차/규율) |
| 셸 스크립트·alias | 판단 불필요한 결정적 명령 시퀀스 |

## 구조화
컨펌된 형태로 만든다. 스킬을 만들/고칠 땐 `writing-skills` 절차를 따른다. 에이전트를 만들/고칠 땐 `references/agent-development.md`를 따른다(목적 확인 → 정의 검사 → 실행 기록 확인 → 기본 AI와 비교). oh-my-ai 레포에 작성 후 커밋·푸시 전 현재 `remote`, `branch`, `author`, GitHub 인증 계정을 확인한다.

**스킬 변경 Eval 프로토콜 (러너 없음, RPL-385 후속):** 스킬 SKILL.md를 바꾸면 그 스킬의 `evals/evals.json` 케이스를 변경 전 base와 변경 후 HEAD에 같은 조건으로 각각 돌려 품질(함정 회피), 정확도(정답 일치), 비용(호출 수·관측 가능한 토큰)을 비교한다. 두 결과를 PR 검증 칸에 적는다. 본문 시험과 호출 시험의 구분, 보류 조건, NOT_RUN 표기는 `references/skill-change-criteria.md`를 따른다.

**만든 직후 단일 원본 등록:** `SKILL.md` frontmatter에 날카로운 `description`, `metadata.source`, `metadata.summary`를 작성한다. 반드시 상시 발동해야 할 때만 `metadata.route`를 추가하고 `make instructions`를 실행한다. 라우팅 표와 `MINE.md`는 직접 편집하지 않는다.

## 불편 신호 구분 (RPL-352)
- **반복·구조 문제 → 하네스 개선 티켓 제안:** 같은 불편이 2회 이상 반복, 규칙·도구 결함, 다른 세션에도 생길 문제.
- **일회성 취향 → 세션 안에서 처리, 티켓 없음:** 표현 선호, 이번 한 번만 필요한 조정.
- 티켓은 판단 후 제안만 한다. 불편 표현만으로 자동 생성하지 않는다.

## 수명 관리
Skill을 개선·생성·분리·통합·보류·삭제할지는 `references/skill-change-criteria.md`로 판정한다. 사용 기록이나 크기만으로 지우지 않으며, 생성·통합·삭제와 책임 범위 변경은 Owner가 정한다. 커맨드·스크립트도 기록 0건만으로 정리하지 않는다.

## 자기 개선 (이 시스템 자체도 보완 대상)
방법론이 빗나가면 그 자체를 toil 신호로 보고 고친다. 미스별 수정 위치:
- **오탐**(게이트 통과시켜 만들었는데 곧 prune됨) → 이 스킬의 **착수 게이트**를 조인다.
- **누락**(사용자가 "또/매번/귀찮" 했는데 못 짚음) → **CLAUDE.md의 트리거 신호**에 그 패턴을 추가. (트리거는 여기 아니라 CLAUDE.md다.)
- **형태 오선택** → 이 스킬의 **형태 선택 표**에 분별 기준 보강.

규칙:
- **회고 한 줄 형식:** `YYYY-MM-DD | 상황(원문·민감정보 제외) | 교정 | 재발 방지 위치`. 장기적으로 유효한 재발·구조 문제만 남기고, 일회성 취향은 세션 안에서 끝낸다. Prompt-routing state에는 prompt digest만 저장되며, 회고 후보는 사용자 확인 후 `automation-backlog.md`로 수동 승격한다.
- **반복·구조 미스는 PR로 반영한다 (DEC-076).** 즉석 직접 수정은 하지 않는다. 작업 브랜치에서 고치고 테스트·독립 검수를 거쳐 병합하며, 병합 조건은 `instructions/harness.md`의 "보고만 하는 병합" 규칙을 따른다.
- **비대화 금지.** 새 규칙을 넣으면 낡거나 겹치는 줄을 지워 분량을 일정하게 유지한다.
