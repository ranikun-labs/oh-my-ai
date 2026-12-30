<!--
작성 규칙
- 해당 없는 절은 지운다. 단, 보안·권한·병합·승인·DB·운영 변경은 "영향 범위와 불변식", "위협 모델", "검증", "독립 검수 기록"의 상세 근거를 지우지 않는다. 확실하지 않으면 남긴다.
- 요약은 PR 첫 화면에서 문제·결과·검증이 보이게 쓴다. 줄마다 1~2문장.
- PR 유형: 결함을 고치면 파일 종류와 상관없이 "버그 수정"을 고른다. "새 동작 추가"는 기능이 새로 생기는 경우만 고른다.
-->

## 요약
- 기존 문제:
- 실제 변경과 결과:
- 검증 완료 / 미검증: (미실행은 NOT_RUN과 이유. 병합·설치·실사용은 구분해서 적는다)
- 남은 위험:
- Owner 결정 사항: (없으면 "없음")

Jira: (링크 또는 RPL 키)
Spec: (링크, 또는 "영향 없음" + 사유)

## PR 유형
<!-- 해당하는 것 모두 체크 (하나에 걸치는 PR도 있음). 결함을 고치면 파일 종류와 상관없이 버그 수정을 고른다. -->
- [ ] 버그 수정 (기존 동작의 결함을 고침)
- [ ] 기능 개발 (새 동작 추가: 훅/스크립트에 새 로직 추가·확장)
- [ ] 문서 (안내·ADR·계약 문구)
- [ ] 환경/안전 구성 (실행 환경·인프라 수리, 샌드박스/권한/복구)
- [ ] 스킬/메타데이터 보강 (SKILL.md 콘텐츠·routing metadata 등 선언적 데이터)
- [ ] 원칙/표현 정의 (harness.md 상시 규칙·응답 스타일 등)
- [ ] 하네스 운영/정리 (브랜치·PR 정책, 백로그 정리, 문서 산출물 추적)
- [ ] 외부 소스/벤더 (벤더 스킬 승격, provenance, 마켓플레이스 동기화)
- [ ] 세션/위임 자동화 (sub-session delegation, handoff 자동화) — *아직 검증 안 된 후보 카테고리, 반복 안 되면 제거*

## 영향 범위와 불변식 (Blast Radius)
<!-- 이 변경이 닿는 호출자·데이터·권한 경계와, 바뀌면 안 되는 조건(불변식)을 적는다. -->
- 영향 범위:
- 지켜야 할 불변식:

## 위협 모델 (게이트·안전 경계 변경 PR만)
<!-- 보안·권한·병합·승인 경계를 바꾸는 PR은 "위협 모델(범위 안/범위 밖)"을 적는다. 범위 밖은 이유를 함께 적는다. -->
- 위협 모델(범위 안):
- 위협 모델(범위 밖, 이유):

## PR 의존성
- [ ] base branch:
- [ ] 선행 PR 없음
- [ ] 선행 PR 있음: (번호/브랜치, merge 순서)
- [ ] stacked PR인 경우 base/head 관계와 merge 순서를 설명함

## 영향 표면
<!-- 해당하는 것 체크 -->
- [ ] hook/runtime 동작 변경 (prompt-routing-hook.mjs, work-start-skill-match.mjs 등)
- [ ] skill routing / skill-index 변경
- [ ] generated instruction 파일 변경 (CLAUDE.md, AGENTS.md, MINE.md 등)
- [ ] 설치/setup/doctor/pre-commit 동작 변경

## 변경 범위
- [ ] 변경 파일이 아래 목록과 정확히 일치함
  -
- [ ] 목록 밖 파일(무관한 dirty 파일, 다른 세션 작업) 미포함

## Generated Artifacts (해당 시)
- [ ] `make instructions` 실행함
- [ ] 실제로 바뀐 파일만 diff에 있음: `skill-index.json` / `CLAUDE.md` / `claude/CLAUDE.md` / `AGENTS.md` / `MINE.md` 중 ( )

## Routing / Hook 변경 (해당 시)
발동해야 하는 입력:
-

발동하면 안 되는 입력:
-

## 이번 PR에서 건드리지 않은 것
<!-- 예: prompt-routing-hook.mjs, work-start SKILL.md, vendor/openclaw metadata 등 -->
- [ ]

## 검증
<!-- 실행한 검증은 명령·결과·대상 HEAD와 함께 적습니다. 미실행 항목은 NOT_RUN과 이유를 남깁니다. -->
- [ ] `git diff --check`
- [ ] (해당 시) `node --check` / `bash -n` / `make doctor`
- [ ] 기능 스모크 테스트:

## 동시 세션 위생
<!-- 이 레포는 여러 세션이 같은 워킹트리를 공유할 수 있음 -->
- [ ] 작성 시점 기준 `git status --short`에 무관 dirty/untracked 파일 없음
- [ ] base branch 기준으로 이 PR용 커밋만 포함됨 (`git log --oneline <base>..HEAD`)
- [ ] 다른 세션의 stash / untracked 파일을 건드리지 않음
- [ ] PR에 포함하지 않을 파일을 명시적으로 제외함

## 리뷰 포커스
<!-- 리뷰어가 특히 봐야 할 부분 -->
-

## 머지 계획
- [ ] draft / ready 전환 필요
- [ ] self-merge 예정 (작업 브랜치 → dev: rebase merge / dev → main 승격: merge commit, PR로만)

## 이번 PR 밖으로 미룬 것
<!-- 방향 결정은 위 "요약"의 Owner 결정 사항에 적는다. 여기에는 이번 PR 범위 밖으로 미룬 작업만 적는다. -->
