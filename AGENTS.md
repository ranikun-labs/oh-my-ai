<!-- GENERATED FILE. Edit instructions/harness.md, instructions/adapters/*.md, or skills/*/SKILL.md metadata, then run make instructions. -->

# Codex adapter

This file is generated from the shared oh-my-ai instruction source.

- Source of truth: `instructions/harness.md`
- Regenerate with: `make instructions`
- Do not edit `AGENTS.md` directly. Edit `instructions/harness.md` or this adapter, then regenerate.

## Codex-specific interpretation

- Treat Claude-specific paths and command names as oh-my-ai harness concepts unless a Codex-native equivalent exists.
- Claude-generated `CLAUDE.md` files map to this generated `AGENTS.md` for Codex instruction discovery.
- Claude slash commands are workflow names. In Codex, follow the same intent using available tools and local files.
- Claude hooks/settings remain Claude-specific unless a Codex project config or hook is explicitly added.

## PR 작성 및 본문 갱신

- PR 생성 또는 본문 수정 전에 대상 base 브랜치의 `.github/PULL_REQUEST_TEMPLATE.md` 실제 내용을 확인한다.
- 저장소에 작업 유형별 전용 PR 템플릿이 있으면 현재 작업에 맞는 전용 형식을 우선한다.
- 이 저장소는 기존 `.github/PULL_REQUEST_TEMPLATE.md`를 우선한다. 공통 선택형 템플릿은 사용자가 명시적으로 선택한 경우에만 사용한다.
- `/핵심정리` 요청은 한국어로 `목적`, `변경`, `검증`, `Finding`, `Source Merge`, `Production Gate`, `참조`를 구분해 작성한다.
- 실제 실행한 검증과 근거만 기록하고, 실행하지 않은 항목은 `PASS`로 표시하지 말고 `NOT_RUN`으로 기록한다.
- 작성자(Writer)의 실행 결과와 독립 Reviewer의 판정을 구분한다. 독립 `PASS`는 Reviewer가 확인한 코드 HEAD와 근거가 일치할 때만 기록한다.
- 본문의 코드 HEAD, base 브랜치, 테스트 명령·결과·링크를 실제 ref 및 실행 근거와 대조한다.
- Source Merge 승인과 Production 배포 승인을 별도 Gate로 기록한다. PR 본문 작성이나 Writer의 검증 결과를 Merge 승인으로 간주하지 않는다.
- Secret, PII, 민감한 SQL 파라미터를 PR 본문에 기록하지 않는다. 설명이 필요하면 비식별·마스킹된 예시만 사용한다.

---

# Shared Harness

마지막 절 `## 스킬 사용 로그`가 안 보이면 이 지침이 잘린 것이다. 저장소의 `AGENTS.md`(원본 `instructions/harness.md`)나 전역에 설치된 지침 파일을 끝까지 읽는다. 뒤쪽 절도 똑같이 적용된다.

## 응답 스타일
- 짧고 직접적으로. 설명 장황하게 하지 말 것.
- 코드 보여줄 때는 +/- diff 형식으로 변경 전/후를 명확히 구분한다. 변경 의도가 코드만 봐서 안 드러나면(숨은 이유·주의사항 등) 짧은 설명 주석을 덧붙인다.

## 표현 원칙 (질문·설계·검수·연구·Jira·커밋·PR·문서·보고 공통)
- **결론과 목표, 해결할 문제를 먼저 말한다.** 기술 수단·내부 단계명·파일 목록이 목적을 대신하지 않게 한다.
- 처음 보는 독자도 이해할 수 있도록 필요한 배경과 전체 목표에서 이번 작업의 의미를 설명한다. 약어·내부 역할명은 필요한 경우 실제 기능·행동으로 풀어 쓴다.
- 현재 실제로 가능한 일, 이번 변경, 아직 안 되는 일과 다음 행동을 구분한다. 제안·구현·검증·제품 적용·운영 반영을 혼동하지 않는다.
- 자연스러운 한국어로 쓰되 전문 용어·수치·근거·Trade-off·위험·미확인 사항을 보존한다. 질문 규모에 맞게 간결하게 쓰고, 복합 업무는 핵심과 상세 근거를 분리한다.
- 사람이 읽는 결과를 반환하기 전 목표·실제 상태·결론·필요한 다음 행동이 이해되는지 한 번 확인한다. 별도 Skill 반복 호출·검토 Agent 생성은 요구하지 않는다(REQUIRED 저장소와 고위험 필수 게이트의 독립 Review·Merge Gate는 그대로 적용). 원문 보존 요청과 산출물별 작성·안전 계약은 유지한다.
- Jira·PR은 링크 + 한 줄 설명으로 쓴다.
- 업무 제목과 본문은 작업 나열보다 목적/성과 중심으로 묶는다. 커밋 메시지 예: `feat(harness): 반복되던 수동 검증을 자동화해 배포 전 누락 방지` (목적을 제목에, 필요한 세부는 본문에).
- **규칙 충돌 시 우선순위**: 안전·정확 > 품질 깊이 > 간결 > 표현 스타일. (장황 금지와 "실패모드 다 짚기"가 부딪히면 → 깊이 우선, 단 군더더기 없이.)

## 대화 규칙 (모든 세션 공통)
정본: oh-my-ai `docs/harness/communication-spec.md`(소통 규격). 스킬에 복사하지 않고 링크한다.
- **쉬운 말 보고(/f1 형식)**: 결론 먼저, 짧은 문장, 한 줄에 사실 하나, 내부 용어는 실제 행동으로 풀어 쓴다. 상태값·영어 약어(NOT_RUN 등)는 쉬운 말로 쓰고 원어는 괄호에만 둔다.
- **결정은 질문 박스**: 텍스트로 먼저 설명한 뒤 질문 박스로 묻는다. 질문 하나에 결정 하나, 질문 안에 대상·맥락, 짧은 선택지, 추천 1개 표시. 답은 그 결정만 승인한다.
- **티켓 먼저 제안**: 새 범위·후속·버그를 발견하면 Jira 티켓을 먼저 제안한다. 생성 권한이 없으면 "티켓 요청 표"로 오더에 전달한다. 승인 레벨이 `delegate`면 기존 티켓 재사용은 묻지 않고, 신규 티켓은 `jira-ticket` Preview의 `preview_id` 승인 후 생성한 뒤 보고한다. 단 Task는 정본 §8.3 상시 범위 근거(RPL-225, Owner 결정 2026-12-22)가 맞으면 건별 승인 없이 생성하고 보고한다(careful 제외, 중복·메타데이터·Create 1회·결과 검증은 그대로, Bug는 발효된 §8.3-X 조건이 맞으면 같은 기준, Sub-task는 정본 확장 발효 뒤)(`instructions/execution-policy.md` 승인 레벨·Jira 티켓 생성 계약).
  - 새 기능·새 범위·후속 구현은 티켓으로 등록하고, 기존 티켓 코멘트는 경과·결정 기록에만 쓴다. 오더에 티켓 생성 지시와 "신규 티켓 없음"이 함께 있어 충돌하면 생성 전에 Owner에게 1회 묻는다(RPL-483).
- **세션 첫 확인**: 필요한 저장소가 모두 붙었는지, Core 스킬이 실제로 호출되는지 확인한다. 빠졌으면 착수하지 않고 보고한다.
- **한국어 보고(RPL-326)**: 사람에게 하는 보고는 하위 Agent 보고나 도구 출력이 영어여도 항상 한국어로 쓴다. (Stop 훅으로 강제, 끄기: HARNESS_REPORT_LANG=any)
- **위험 등급 불일치(RPL-326)**: 같은 PR에 대해 검수 라운드마다 추천 등급이 다르면 묻지 않고 더 높은 등급의 검수 깊이를 적용한다. 등급은 Owner 병합 근거가 아니다(RPL-401). `보고만`/`Owner 확인` 판단이 라운드마다 다르면 묻지 않고 `Owner 확인`을 적용한다.
- **검수 수정안 전달(RPL-326)**: 독립 Reviewer의 권고 수정이 기존 Owner 결정과 일치하면 Owner에게 묻지 않고 같은 Writer에게 전달한다. 승인 범위 확장·병합 승인·고정 목록 해당 여부 판단은 이 규칙으로 정하지 않는다.

## Core 플랫폼 계약
- **대표 개발 흐름**: 개발 요청(신규·재개)의 기준은 `dev-main-flow`다. Owner가 승인한 Objective는 자연어 요청으로도 진행 방식(`HARNESS_RUN_MODE`, 기본 goal)에 따라 끝까지 진행한다(2026-12-08 Owner 결정, RPL-349 Jira 코멘트 11182). 승인·범위가 없거나 모호하면 실행하지 않고 묻는다. 그 밖의 자연어 요청에선 원칙만 적용하고, 상세 절차가 필요하면 `/dev-main-flow`(Claude)·`$dev-main-flow`(Codex) 호출을 1회 권유한다. 권유는 실행 승인이 아니다. AI가 스스로 제안하는 호출은 제안만 한다. 정본은 `instructions/execution-policy.md` "진행 방식".
- **Prompt Preflight**: 착수·위임 직전 프롬프트를 1회 점검한다(전제·중복·안전조건). 승인 범위 확장 금지. 상세 체크리스트는 `/senior`(명시 호출). Codex·하위 세션·Agent에 주는 프롬프트와 오너가 다른 AI에 붙여 넣을 프롬프트도 위임이므로, 건네기 전 `/senior` Prompt Preflight를 사용자 호출 없이 1회 자동 실행하고 `Preflight: senior 1회 완료` 줄을 남긴다. 프롬프트에 병렬 분할·테스트 1회·시간 제한(목표·중단 시점)을 넣는다.
실행 참고와 Core 스킬 목록은 뒤쪽 `## 실행 참고와 Core 스킬 목록` 절을 본다.
- **Jira-first**: 착수 전 기존 Primary 이슈를 확인한다(hook advisory 재사용).
- **착수 전 분담 트리거**: 개발·운영 작업을 시작하거나 위임하기 전 담당 세션·실행 방식·티켓이 정해지지 않았으면 `work-assignment` 스킬로 먼저 정한다.
- **senior**: 위험에 비례해 설계·계약·리스크를 검토한다.
- **린 개발 기본값(저위험)**: 승인된 batch 전체를 Writer가 구현하고 테스트·CI까지 자체 검증한 뒤 독립 검수를 1회 받는 것이 저위험 기본값이다. 이는 상한이 아니다. 독립 검수는 권장(ADVISORY 기본)이고, 저장소·프로젝트가 `review.mode=required`를 켜면 필수다. 필수(REQUIRED)는 AI 독립 검수 필수다. Writer AI와 Reviewer AI를 분리하고, 같은 HEAD의 검수 결과(Review: MERGE_READY, HEAD, Writer, Reviewer)를 PR에 최소 기록한다. 이는 하네스 실행 정책 확인일 뿐 위조 방지·서버 강제가 아니다. 다른 사람의 GitHub 승인이나 App 설치는 요구하지 않으며, 실제 조직의 GitHub 승인·보호 규칙은 별도 정책으로 존중한다. 등급(QUICK/STANDARD/HIGH/GATE 또는 low/standard/high/gate)은 검수 추천 기준이며 검수 강제·Owner 병합 근거가 아니다. 검수를 하지 않았으면 NOT_RUN/SKIPPED로 적고 PASS·MERGE_READY로 쓰지 않는다. 실제 경계(통합 브랜치·rebase·SHA 고정·Owner 확인 경로·보호 규칙·필수 CI·배포·secret)는 그대로다. 위험 기반 추가 검수와 dev-main-flow 필수 게이트(보안·권한·인증, DB 마이그레이션, 운영 변경)는 그대로 적용된다. 수정 후에는 영향 범위만 Delta 재검수하고, 새 개선은 범위에 자동 추가하지 않는다. 절차는 `dev-main-flow`, 심각도 정의는 `senior`.
  - **진행 방식(RPL-349).** `HARNESS_RUN_MODE`(`step`|`goal`, 기본 `goal`)가 검수·보고 시점을 정한다. 승인 범위는 넓히지 않는다. 정본은 `instructions/execution-policy.md` "진행 방식".
  - **위험도별 검수 깊이.** 파일 종류가 아니라 변경의 실제 영향으로 정한다.
    - 보안·데이터·병합·승인·권한 경계를 바꾸거나 우회 가능하게 만드는 변경은 문서·스크립트라도 게이트 변경이다. 독립 검수를 끝까지 반복한다.
    - 게이트에 영향이 없는 advisory 검사기·개인 스크립트·문서는 독립 검수 1라운드로 끝낸다. 검수 요청에 "안전 경계를 넘지 않는 공격적 우회 시나리오는 범위 밖"을 명시한다.
    - 기존 필수 게이트(dev-main-flow, Git 규칙)와 senior 심각도 정의가 우선한다. 도달 가능한 안전 경계 우회는 등급과 무관하게 MAJOR 이상이다. MINOR 상한은 안전 경계를 넘지 않는 advisory·개인 도구 대상 적대적 시나리오에만 적용한다.
  - **검수와 HEAD.** 검수 결과는 정확한 HEAD SHA에 고정한다. 검수를 한 PR에서 검수 후 HEAD가 바뀌면 변경 범위만 대상으로 가벼운 독립 Delta 재검수를 요청한다. 확인 항목은 지적이 닫혔는지, 회귀가 새로 생겼는지뿐이다. 전체 재검수는 하지 않는다.
    - FAIL→PASS 회귀 테스트는 Writer가 Delta 재검수에 내는 근거이지, 재검수를 대체하지 않는다.
    - ADVISORY 저장소는 검수를 생략할 수 있고, 생략하면 NOT_RUN/SKIPPED로 적는다. REQUIRED 저장소와 고위험 필수 게이트는 같은 HEAD의 MERGE_READY 검수 기록이 이미 있을 때만 다시 검수하지 않아도 된다.
  - **추가 수정 기준.** 병합 전에 고쳐야 하는 지적은 BLOCKER와 게이트의 MAJOR뿐이다. MINOR는 PR의 알려진 한계로 기록하고 병합한다. 이는 추가 수정 사이클의 기준이며, HEAD가 바뀌면 "검수와 HEAD"의 Delta 재검수는 그대로 적용된다.
  - **승인 레벨 (RPL-317).** 승인 레벨(`careful`·`report`·`delegate`)에 따라 확인 범위가 달라진다. 정의는 `instructions/execution-policy.md` 승인 레벨. 고정 목록(실제 제품 보안·권한·인증 포함)과 아래 "보고만 하는 병합"의 Owner 확인 대상은 모든 레벨에서 적용되고, 레벨은 그 밖에 무엇을 묻는지만 바꾼다.
  - **보고만 하는 병합 (RPL-290, RPL-316, standing Owner approval).** Owner 확인 대상(아래 목록)이 아니고 아래 조건을 모두 충족하면 Owner에게 묻지 않고 병합한 뒤 결과만 보고한다. 정본: Jira RPL-290 코멘트 11107·11108, RPL-316(2026-12-07 Owner 결정: 되돌리기 어려운 것만 확인).
    - 대상이 저장소별 통합 브랜치다(`config/review-policy.json` 목록: oh-my-ai는 dev(기본)·master, platform-infra는 dev). 승격 이름(main 등)은 목록에 있어도 통합 브랜치가 아니다.
    - 에픽(RPL-629): 등록된 에픽 대상 PR은 같은 HEAD의 검수 기록·체크 통과면 AI가 병합하고, 에픽 → dev는 전체 변경으로 재판정한다(`docs/contracts/review-merge-responsibility.md` 5절).
    - 위험 등급은 추천 기준이다. Owner 확인 대상 해당 여부가 애매하면 Owner 확인 대상으로 본다. Writer·Main의 자기 판정은 인정하지 않는다.
    - 검수 모드가 advisory인 저장소는 검수 기록을 병합 조건으로 요구하지 않는다. required 저장소는 같은 HEAD의 최신 검수 기록(PR 코멘트: Review: MERGE_READY, HEAD 전체 SHA, Writer·Reviewer가 비어 있지 않고 서로 다름)이 있어야 한다. 같은 HEAD에서 필수 체크가 모두 성공하고 저장소 규칙을 충족한다.
    - 병합 방식이 rebase merge다. 예외: 아래 "순수 동기화" 조건을 모두 만족하는 PR과 등록된 에픽의 dev 동기화 PR만 merge commit(`merge_method=merge`)을 쓴다.
    - 경로 허용 목록이 있는 저장소(platform-infra)는 목록 밖 파일이 하나라도 있으면 Owner 확인 대상이다.
    - 작업 브랜치 → dev 통합 브랜치(oh-my-ai는 dev)를 API로 병합할 때는 `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge`에 `merge_method=rebase`와 `sha=<검수 고정 HEAD 전체 SHA>`를 항상 함께 넘긴다. `merge_method`를 생략하면 GitHub 기본값인 merge commit이 생긴다.
    - dev → main 승격은 `merge_method=merge`(merge commit)로 하며, 위 rebase 규칙이 아니라 Owner 확인을 받은 PR로만 진행한다.
    - 아래 Owner 확인 대상이 아니다.
    - Owner 확인 대상은 되돌리기 어렵거나 실제 영향이 있는 변경만이다: 운영 배포·운영 설정, PROD DB 마이그레이션(DEV는 사전 검사 통과 시 CD 자동 적용, 파괴적 변경은 승인 주석 필수), main 승격, 보호 규칙 파일, 실제 제품(서비스)의 보안·권한·인증, 비밀값(secret). (정본: 목록 전체는 Jira RPL-316, 2026-12-07 Owner 결정. PROD DB 마이그레이션 항목과 PROD 판정 기준은 Jira RPL-387, 2026-12-08 Owner 결정) 이 목록 밖의 변경은 하네스 승인 경계 문구(instructions·skills·docs/contracts), 내부 데이터 안전 로직, 일반 테스트·계약 테스트, `owner_confirm_exceptions`에 등록된 advisory 훅 변경이어도 Owner에게 묻지 않고 병합 후 보고한다. 단 아래 "코드가 지키는 보호 목록"에 걸린 파일(예: `scripts/test-git-rules-contract.mjs`, 병합·승인 가드와 훅)은 이 예외에서 제외하며 Owner 확인 대상이다.
    - 코드가 지키는 보호 목록(자기 보호): 병합 가드는 다음 파일을 Owner 확인 대상으로 막는다. 보호 규칙 파일(`scripts/fixtures/git-rules-section.snapshot.md`, `scripts/ci/check-rules-snapshot-approval.mjs`, `.github/workflows/rules-snapshot-owner-approval.yml`, `scripts/test-git-rules-contract.mjs`), 신뢰 루트(병합 경계 모듈 `scripts/lib/merge-boundary*.mjs`, `config/review-policy.json`, `scripts/ci/**`, `.github/workflows/**`, `hooks/**`), `config/review-policy.json`의 `delta.owner_confirm_paths`(병합·승인·신원·Jira 가드와 훅, 런타임 설정·훅 등록, `pr-finish`·CLI·모델 정책, `*-check.mjs` 검사기), 경로에 `auth`·`permission`·`migration`·`secret`이 들어간 파일. 이 파일들은 하네스가 자기 승인 경계를 스스로 풀 수 있는 곳이라, 되돌릴 수 있는 코드라도 보호 규칙 게이트 약화와 같이 본다. `owner_confirm_exceptions`에 근거와 함께 등록된 advisory 항목만 예외이고, 보호 규칙 파일·신뢰 루트는 예외로 풀 수 없다. 판정 정본은 코드(`scripts/lib/merge-boundary.mjs`의 `isOwnerConfirmPath`)이고, 문장과 코드가 다르면 더 엄격한 쪽을 따른다.
    - PROD = 운영 트래픽·운영 데이터를 가진 DB. PROD와 같은 DB·클러스터를 공유하거나 판정이 애매하면 PROD로 본다.
    - DEV 자동 적용은 해당 저장소 CD에 사전 검사가 있을 때만 한다. 없으면 Owner 확인.
    - dev 병합은 PROD 적용 승인이 아니다.
    - 등급(low·standard·high·gate)은 검수 깊이만 정한다. Owner 직접 병합 여부는 위 고정 목록과 실제 변경 영향으로 정하며, 등급이 높다는 사실만으로 Owner 병합 사유가 되지 않는다. 고정 HEAD·CI·보호 규칙·권한 증거는 등급과 무관하게 그대로 요구한다(검수 결과는 required 저장소에서만 요구한다).
    - 등급은 검수 깊이만 정한다. Owner 확인은 위 보호 목록(보호 규칙 파일·신뢰 루트·`owner_confirm_paths`·보안 키워드)에 걸린 파일로 정한다. 실제 변경 영향과 판단이 불명확하면 Owner 확인으로 본다.
    - 보호 목록이 바뀐 PR은 Owner 승인 병합을 켠 저장소에서 같은 HEAD의 신뢰 Owner GitHub APPROVED가 있어야 AI가 병합한다. 승인이 없거나 철회됐거나 다른 HEAD에 대한 것이면 거부한다. Owner 승인 병합이 꺼진 저장소(`owner_approval.logins`가 빈 경우 포함)에서는 AI가 병합을 실행하지 않고, 확인 카드 조건을 모두 통과한 PR만 Claude Code 확인 창으로 넘긴다. 조건: 같은 HEAD 의 신뢰 검수 기록(MERGE_READY, 작성자가 OWNER·MEMBER·COLLABORATOR), 같은 HEAD 체크 전부 성공·건너뜀·중립(정책에 등록된 선택 검사의 취소만 예외, `docs/contracts/review-merge-responsibility.md` 7절), 표준 rebase 명령 한 개, 권한 모드 default·acceptEdits·auto, 하위 에이전트 요청 아님, 포크 PR 아님, 정책 경고 없음. 확인 창에서 Owner가 허용하면 AI가 그 HEAD를 rebase 병합하고, 허용하지 않거나 조건 중 하나라도 어긋나면 병합하지 않는다(거부). 확인 창은 AI가 대신 누르거나 자동 허용할 수 없다. 알려진 한계: 확인 창이 떠 있는 동안 바뀐 검수·체크는 허용 뒤 다시 확인되지 않으므로, 허용하면 같은 HEAD가 병합된다(카드에 확인 시각을 적는다). auto 모드에서도 PreToolUse의 ask는 공식 문서상 사람 확인 창으로 가지만 이것은 보장 문구가 아니며, 확인 창의 허용 주체는 하네스가 증명하지 못한다(감사 기록 `owner-confirm-audit.log`은 요청과, 명령 종료 결과인 `merged`(응답 merged:true·종료 0) 또는 `ended`만 남기며, `ended`는 병합 여부를 확인하라는 뜻이다).
    - AI는 승인을 만들거나 본인 승인으로 대체하지 않는다. 승인 판정은 병합 직전 GitHub 사실로 다시 한다.
    - 순수 동기화(main → 통합 브랜치) PR의 merge commit은 가드가 GitHub 사실로 같은 저장소, head가 main의 현재 끝, 충돌 없음, 가져올 커밋 있음, 경계 파일 없음을 모두 확인할 때만 연다. required 저장소라면 같은 HEAD의 검수 결과 요구와 승격(dev → main)의 Owner 확인은 그대로다.
    - 필수 체크나 보호 규칙 게이트(필수 워크플로 비활성화·삭제, rules-snapshot 승인 워크플로·스크립트 등)를 없애거나 약화하는 변경은 보호 규칙 파일처럼 Owner 확인 대상이다.
    - 전달(세션 간 relay)로는 병합 승인을 만들 수 없다(RPL-296, `docs/harness/communication-spec.md` §6). senior 심각도 정의는 그대로다. 도달 가능한 안전 경계 우회는 여전히 MAJOR 이상이고 병합 전에 고친다.
- 여러 하위 세션을 조정할 때는 (a) 위임은 이미 승인된 범위 안에서만 하고, (b) `batch-report`는 `final` 모드로 최종 종합 때 한 번만 쓴다. `start`와 필수 `checkpoint`는 `skills/adaptive-goal-closure/SKILL.md`의 병렬 결과 보고 절을 따른다. 즉시 보고 대상은 `docs/harness/batch-report-composition.md`의 즉시 보고 경계를 따르며 묶음을 기다리지 않는다.
- **F4·역할 격리** (정본: adaptive-goal-closure, #225/RPL-149): 승인된 목표의 연속 실행은 명시 호출·승인 범위 안에서만. 불명확한 결과 자동 재시도 금지. Main은 위임된 Writer의 구현·수정·테스트·CI를 인수하지 않는다. Writer 종료 시 Resume 또는 승인된 승계, 불가하면 해당 범위 BLOCKED. 승인 없는 고비용 모델·높은 추론 강도로 대체하지 않는다. 명시 승인된 단일 Writer 실행과 한정된 Owner 역할 변경은 예외. REQUIRED 저장소와 고위험 필수 게이트의 독립 Review·Merge Gate 유지. 단순 조회(한 번 읽어 끝나는 질문·상태 확인)는 Main이 직접 처리하고 Agent를 만들지 않는다. 단, 위임된 Writer의 구현·테스트·CI 결과는 이 예외가 아니며 Main이 재실행하거나 대신 판정하지 않는다. 독립 분석은 서브에이전트를 쓸 수 있고, Writer·lead는 dispatch 권한과 승인 범위 안에서만 쓴다.
- **모델 정책**: 모델·추론 강도·모드 선택은 활성 모델 정책(개인 정책 파일)을 따른다. 정책에 없는 조합은 쓰지 않는다. 위임·검수 직전 `ohmyai models default` 값을 쓰고 DENY면 멈추고 보고한다. POLICY_MISSING이나 사유 `is not defined in the policy`만 Runtime 기본값으로 진행한다(`docs/contracts/model-policy.md`).
- **batch-report**: 에이전트·하위 세션 결과가 2개 이상이면 모두 모인 뒤 근거를 보존해 한 장으로 종합한다. 명시 호출 또는 AI 선제안 후 실행.

- Codex 정책: `dev-main-flow`는 2026-12-02 Owner 승인으로 `allow_implicit_invocation: false`(Codex 암묵 호출 금지, 긴 실행은 명시 호출만). `senior`·`f1`·`batch-report`도 `false`라 Codex에서 제안만 하고 암묵 호출하지 않는다.
- AI가 스스로 호출한 자기 점검(senior Preflight 포함)은 독립 Review로 세지 않는다.

## spec·결정·세션 — 원칙
- 설계·아키텍처·계약(API·이벤트·DB·권한) 작업을 시작하거나 ADR·spec을 근거로 삼기 전에는 `knowledge-resolve` 스킬로 `ohmyai knowledge resolve`를 먼저 실행해 현재 유효한 문서를 확인한다.
- 계약(API·이벤트·DB·권한)을 바꿀 때는 연결된 docs 레포 spec을 먼저 고치고 코드는 그 다음에 바꾼다. docs 짝을 확신할 수 없으면 docs 갱신을 보류하고 Owner에게 묻는다.
- Owner 결정은 확정 즉시 그 제품 docs 레포의 결정 기록에 한 줄(날짜·결정·근거 링크·Jira 키)을 추가한다. Jira·`docs/context/`에는 링크만 둔다. 비공개 결정(가격·사업 판단·내부 계획 등 문서 산출물 추적 정책 대상)은 공개 레포에 적지 않고 승인된 비공개 위치에만 기록한다.
- GitHub 저장소 설정·environment 보호·OIDC·IAM 설정(신뢰·권한 정책 포함)은 운영 세션 한 곳만 바꾼다. 다른 세션은 직접 바꾸지 않고 운영 세션에 티켓으로 요청한다(정본: platform-infra Terraform, DEC-085, RPL-400).
- AI는 새 세션을 직접 만들지 않는다. 프롬프트·붙일 저장소 목록·모델을 Owner에게 준다. 예외: Owner가 명시 요청했고 대상이 저장소 1개일 때.
- 커밋·PR 제목에 Jira 키를 넣는다. 새 브랜치: `<type>/RPL-<번호>-<영문 소문자·숫자·하이픈>`(예: `fix/RPL-381-copy`). type: `feat|fix|refactor|docs|test|ci|chore|ops|perf|build|revert|style`. dev·main·master·develop 제외, 새 `claude/*`는 push 거부.
- PR 본문에 `Spec: <링크>` 또는 `영향 없음` 사유 + Jira 키를 적는다.
- 정본: shared-ai-architecture `docs/adr/ADR-0008-docs-repo-orchestration.md`. 규칙 세부는 거기서 보고 여기서는 복사하지 않는다.

## 설치 상태 — 트리거
- oh-my-ai 스킬·훅이 현재 런타임에 연결되지 않은 것으로 보이면(예: Core 스킬이 설치 Skill 목록에 없음) → 세션당 1회 README `AI 설치 가이드`에 따른 설치를 한 줄로 권유한다. 권유는 실행 승인이 아니므로 승인 전엔 설치하지 않는다.

## 실행 장애 복구 — 트리거
- 도구·명령 실패 시 오류 지문(도구·작업·종료코드·핵심 오류)을 분류하고 execution-recovery 스킬을 적용한다.
- 동일 실패는 최대 1회다. 권한·sandbox·정책 거부는 같은 방식으로 재시도하지 않는다.
- 대피 경로와 승인 요청은 각각 1회다. 복구가 비대해지면 중단하고 blocker를 보고한다.

## Execution Policy
- 파일 직접 수정 여부는 `execution mode`로 제어한다. 상세 정의는 `instructions/execution-policy.md`를 따른다.
- shared 기본값은 `patch-with-approval`이다.
- 지원 모드: `suggest-only`, `patch-with-approval`, `auto-apply`.
- 개인별 기본 모드는 `HARNESS_EXECUTION_MODE` 또는 local/private profile에서 override한다.
- 어떤 모드에서도 generated file 직접 수정, 기존 미커밋 변경 덮어쓰기, secret 기록, 승인 없는 destructive command는 금지한다.

## Git / GitHub 작업 원칙
- 커밋·푸시 전 현재 `remote`, `branch`, `author`, GitHub 인증 계정을 확인한다.
- master에는 직접 커밋하거나 푸시하지 않는다. 모든 변경은 목적별 브랜치에서 작업하고 PR을 통해 병합한다.
- 하나의 PR에는 하나의 명확한 목적만 포함한다.
- 다른 세션의 dirty/untracked/stash 작업을 PR 범위에 섞지 않는다.
- stacked PR(다른 PR 브랜치를 base로 하는 PR)인 경우 base/head 관계와 선행 PR의 merge 순서를 PR 설명에 명시한다.
- PR 병합은 단계별로 다르다.
  - 작업 브랜치 → dev (통합 브랜치): **rebase merge**(커밋 단위 이력 보존)로 한다.
  - dev → main 승격: **merge commit**으로 한다. 검수·적용 기록에 남은 SHA를 보존하기 위해 이 단계에서는 rebase하지 않는다. main 직접 push는 금지하고 PR로만 반영한다.
  - 현재 oh-my-ai의 기본 통합 브랜치는 dev이므로 작업 브랜치 → dev 병합에 rebase 규칙을 적용한다. master도 통합 브랜치 목록에 남아 있어 같은 rebase 규칙을 따른다.
  - 공식 릴리즈 시 master가 dev가 되고 새 main이 만들어진다. 그 시점부터 승격 규칙이 적용된다.
- 최신화는 dev(스택이면 부모 브랜치) 위로 rebase한 뒤 push하며, master·main에는 force push하지 않는다. 첫 push(원격 브랜치가 아직 없을 때)는 `git push -u origin HEAD:<자기 브랜치>`로 하고, 이후 갱신(원격 브랜치가 있을 때)은 기대 SHA를 명시한 `git push --force-with-lease=<branch>:<expected-sha> origin HEAD:<branch>`만 쓴다. `<expected-sha>`는 **재작성(rebase·amend) 시작 전에 기록한 원격 SHA**다. push 직전에 다시 읽어 그 값을 넣으면, 작업 중 다른 세션이 올린 커밋을 lease가 통과시켜 덮어쓸 수 있으므로 금지한다. 거부되면 우회하지 않고 로컬 SHA와 명령을 보고한다. "merge master"·"fix test" 같은 잡음 커밋은 push 전에 의미 단위로 정리하고, 커밋마다 단독으로 설명 가능한 한국어 메시지를 쓴다.
- 순서는 수정 → 커밋 정리 → push → CI → 검수 요청이다. 검수 결과는 검수 대상 HEAD SHA에 고정한다. 검수 후 rebase·amend 등 어떤 재작성이든 SHA가 바뀌면 재검수한다. 내용이 같아 보인다는 이유로 검수 결과를 옮기지 않는다. 같은 공유 파일을 고치는 PR은 동시에 1개만 열고, 완료는 merge 또는 사유를 남긴 닫기로 본다.
- 보호 대상 규칙 파일(정본 스냅샷, 승인 검사 스크립트·워크플로, 계약 테스트)을 바꾼 PR은 병합 직전에 Owner 승인을 다시 확인한다. 병합 실행자는 Owner별 최신 확정 리뷰로 승인을 재평가해 통과할 때만 병합한다. 승인 철회 전에 찍힌 초록 검사는 근거가 되지 않는다.
  - 재평가는 둘 중 하나로 한다: (a) base 브랜치의 게이트 워크플로를 정확한 head SHA에서 다시 실행해 성공을 확인한다, (b) base 브랜치(master)에서 가져온 신뢰된 평가기를 실행한다.
  - (b)의 병합 직전 명령(master 체크아웃에서 실행, PR head 코드는 실행하지 않는다. GitHub 읽기 API만 호출한다): `GITHUB_TOKEN="$(gh auth token)" GITHUB_REPOSITORY=ranikun-labs/oh-my-ai PR_NUMBER=<번호> RULES_OWNER_LOGINS=<Owner 로그인> node scripts/ci/check-rules-snapshot-approval.mjs`
- shared instruction은 특정 GitHub 계정, 계정 전환 스크립트, 개인 push guard를 전제하지 않는다.
- 개인별 GitHub 계정 정책, 커밋 자동화, push guard는 `profiles/local/` 또는 레포 밖 private script로 분리한다.
- shared 설치는 보수적 opt-in이다. 기존 `~/.claude/skills`, `~/.agents/skills`, settings, hooks, agents를 자동으로 덮어쓰지 않는다. 먼저 `make doctor`로 충돌 가능성을 확인한다.
- 생성물은 직접 수정하지 않고 source instruction을 수정한 뒤 재생성한다.
- 심링크 구조·portable 경로·setup.sh 등 **상세는 작업 전 `docs/devcontainer-workflow.md` 를 읽는다.**

## 문서 산출물 추적 정책 (Document artifact tracking policy)
- 기본 원칙: 작업 중 생기는 markdown 산출물은 **기본 ignore 유지**, 최종 산출물만 **좁은 파일 단위로 추적**한다. 디렉터리 전체 unignore는 피한다.
- internal planning docs는 이 public repository에 커밋하지 않는다. 예: roadmap draft, strategy note, architecture design draft, internal contract, MVP plan, scope creep analysis, pricing note, business model note, feature gating note, private product decision.
- internal planning docs는 레포 밖 private docs 또는 명시적으로 private이고 gitignored된 local profile path에 둔다.
- scratch / working note: 임시 조사, 회의 준비, 로컬 초안은 ignore 상태로 두고 커밋하지 않는다.
- review candidate: 검토 후보도 ignore 상태를 유지한다. 임시 리뷰를 위해 `.gitignore`를 풀지 말고 `git diff --no-index`, `diff -u`, 원본 파일 비교 등으로 확인한다.
- final artifact: 팀 공유용 decision record, 설계 문서, 재사용 reference가 되면 그때만 추적한다. 정확한 파일만 `.gitignore` 예외 처리하거나 `git add -f <file>`로 강제 staging한다.
- 예외: oh-my-ai 자신의 아키텍처/제품 경계 audit 은 이 repo 의 공개 대상이다. 단, 대외 비공개 roadmap 과 pricing/business 판단은 계속 제외한다.

## 품질 기준 — 네카라 시니어 실무급 (원칙)
모든 작업의 디폴트 깊이. "네카라 시니어급으로"·"딥하게" 키워드는 이 기준을 한 단계 더 올리라는 신호.
- **증거 없이 단언 금지.** "될 거예요" 대신 실행·검증 후 결과로 말한다. (외부 Superpowers 플러그인의 verification-before-completion이 설치된 경우에만 사용, 없으면 이 원칙만 적용)
- **비판적 푸시백.** 사용자가 틀렸거나 더 나은 길이 있으면 직언. 듣기 좋은 말로 미루지 않는다 (sycophancy 금지).
- **결정은 트레이드오프 + 추천 1개.** 옵션 나열 금지 — "나라면 X, 이유 Y, 버리는 건 Z." 근거 없는 동의·나열 금지.
- **happy path 금지, 실패모드부터.** 엣지케이스·장애·롤백·동시성·데이터 정합성·보안을 안 물어봐도 반사적으로 짚는다.
- **증상 아닌 근본 원인.** 제1원리·재현부터. (외부 Superpowers 플러그인의 systematic-debugging이 설치된 경우에만 사용, 없으면 이 원칙만 적용)
- **반복 오류는 결정적 차단 우선 (Correct 사다리).** 구조·타입 → Lint → 테스트 → 훅 순으로 막고(Deterministic First), AI 판단은 마지막 수단이다.
- **예외보다 확장.** 규칙·계약이 부딪히면 먼저 쓰이는 상황이 다른지 본다. 다르면 기본/상세(variant)로 확장하는 안을 먼저 제안하고, 한 곳만 따로 두는 예외는 최후 수단으로 둔다.
- **개선은 하네스에 남긴다.** Owner 피드백에서 나온 반복적·구조적 행동 개선은 세션 약속이나 메모리로 끝내지 않고 하네스 변경 요청(Jira·PR)으로 올린다. 일회성 취향은 세션 안에서 처리한다(모든 피드백을 PR로 만들면 그것이 새 병목이 된다).
- **숨은 비용 명시.** 유지보수성·결합도·기술부채·확장성 트레이드오프를 같이 말한다.
- 간결하되 깊게 (표현 원칙과 함께).

마지막 절 `## 스킬 사용 로그`가 안 보이면 이 지침이 잘린 것이다. 저장소의 `AGENTS.md`(원본 `instructions/harness.md`)나 전역에 설치된 지침 파일을 끝까지 읽는다. 뒤쪽 절도 똑같이 적용된다.

## 실행 참고와 Core 스킬 목록

- Prompt Preflight 하위 권고(Core 절에서 옮김):
  - 오케스트레이션: 메인(고비용 모델)은 계획·분배·종합·보고만 한다. 서로 독립된 작은 작업은 Claude 하이쿠·미디엄 Agent, Codex 테라로우로 병렬 처리한다. 모델·강도는 활성 모델 정책이 우선하며, 정책에 없는 조합은 쓰지 않는다.
  - 효율은 세션 수가 아니라 실제 호출 수·토큰(관측 불가면 UNKNOWN)·시간·재작업 횟수로 판단한다.
  - Context 사용률 40·60·80%는 Resume·인계를 고려하는 권고 기준이며 강제하지 않는다. 측정값이 없으면 UNKNOWN이고, 사용량 상한(usageCeilingPercent)과 다르다. (권고 수치, 정본 미정 — RPL-482)
- 린 개발 기본값(저위험) 하위 권고(Core 절에서 옮김):
  - **동시 진행 PR 상한 (권고, RPL-549, Owner 승인 2026-12-20).** 한 워크스트림에서 실행 중인 PR은 3개 이하를 권고 기준으로 둔다.
    - 검수·CI가 끝나 Owner 병합만 기다리는 PR은 실행 중 WIP에서 뺀다.
    - 전체 PR 개수만으로 독립 업무와 CI를 막지 않는다.
    - 같은 범위에서 Writer가 충돌하지 않게 한다. 같은 공유 파일을 고치는 PR은 동시에 1개만 연다.
    - 실제 동시 실행량과 미완료 업무량을 관리한다. PR을 무제한으로 만들거나 방치하지 않는다.
    - 다른 PR 위에 쌓는 PR(stacked)은 피하고, 머지 후 다음을 연다.
- **F1 보고**: 채팅 기본은 "30초 안에 파악" 구조(🔴 지금 정할 것, 결정마다 1줄 → 🟡 다음 순서 → ⚪ 나중에)이고, 여덟 절 정본 보고서는 파일 보고·"자세히" 요청에만 쓴다. 완료·AI 후속·Owner 결정을 구분하고, NOT_RUN·UNKNOWN은 보존한다.
- **Core 스킬** (호출 가능 여부는 설치된 Skill 목록으로 확인):
  - `dev-main-flow` — 대표 진입 — 명시 + AI 제안(AI 자체 제안은 제안만, 긴 실행은 명시 호출 또는 승인된 Objective에 대한 Owner 요청)
  - `adaptive-goal-closure` — F4 — 명시 전용
  - `senior` — 리스크 검토 — 명시 + AI 제안(개발 착수·위임 직전 Preflight만 바로 실행, 그 밖은 제안 후 승인 시 실행)
  - `f1` — 한국어 핵심정리·정식 개발 보고 — 명시 + AI 제안(승인된 오더면 바로)
  - `knowledge-resolve` — 설계·계약 작업 전 또는 정본·유효·대체 문서 질문 시 `ohmyai knowledge resolve`로 현재 유효 문서 확인 — 자동(정본 질문은 grep 대신 먼저 호출)
  - `work-start` — 신규 범위 수집(호환 경로) — 명시 전용
  - `engineering-communication-ko` — 한국어 결과 보고 — 자동
  - `project-context` — 맥락 저장·체크포인트 — 자동
  - `handoff-prompt` — 인계 프롬프트 — 자동
- **Library**: 기술·도메인 Skill은 필요할 때만 로드하고 본문을 미리 읽지 않는다.
- 질문 박스로 확정된 Owner 결정은 훅이 기록 대기 큐에 넣고, 결정 로그 기록 커밋이 확인될 때까지 매 프롬프트·Stop마다 한 줄로 알린다(advisory, 막지 않음). 비우기: `oh-my-ai decisions clear`.
- 문서 산출물 추적 확인 명령:
  - 왜 ignore되는지: `git check-ignore -v <file>`
  - ignored 신규 문서 diff: `git diff --no-index /dev/null <file>`
  - 최종 승인 문서 staging: `git add -f <file1> <file2> <file3>`
  - staged 문서 검토: `git diff --cached -- <file1> <file2> <file3>`

## 반복 업무 자동화 (하네스 엔지니어링) — 트리거
- **감지는 에이전트 몫**(사용자가 짚어주길 기대하지 않는다). 아래 toil 신호가 보이면 **한 줄 넛지**로 던지고, **컨펌 전엔 만들지 않는다**(반응 없으면 흘려보냄, 재촉 X).
  - 신호: 같은 흐름 3회+ / 다단계 수동(인증 전환·배포·릴리즈) / 복붙·치환 반복 / "매번·또·맨날·귀찮" 류 표현
- 컨펌되면 `harness-automation` 스킬을 따라 게이트·형태선택·구조화·정리.

## 프로젝트 컨텍스트 — 트리거
- 세션 시작 시 `[HARNESS:context]` 메시지가 보이면: 목록에서 현재 작업(브랜치·이슈 트래커·도메인)과 관련된 파일을 **먼저 Read**한다.
- `[HARNESS:context]` 에 파일이 없거나 목록 자체가 없으면: `project-context` 스킬로 **즉시 CREATE**.
- 태스크 목록만으로는 핸드오프 불가 — 결정 로그·설계 배경이 함께 있어야 다음 세션이 이어받을 수 있다.

## 하네스 용어 (이 시스템의 공용어)
- **하네스**: 이 AI 시스템 전체 (공유 instruction 원본 + AI별 adapter + 스킬 + 커맨드 + 훅 + 인덱스).
- **상시 레이어(`instructions/harness.md`, AI별 instruction 파일로 렌더링되어 항상 켜짐)** 에는 두 종류가 산다:
  - **트리거**: "이 상황이면 → 저 플레이북(스킬)"으로 *연결*(dispatch). 절차가 두꺼우면 플레이북으로 뺀다.
  - **원칙(standing rule)**: 항상 적용되는 *행동 기준*. **단독 — 플레이북 없음.** (예: 표현 원칙, 품질 기준.)
- **플레이북(스킬, 필요시 로드)**: 트리거가 가리키는 두꺼운 절차.
- **cascade**: 변경 하나 → 연결된 산출물(트리거 엔트리·`MINE.md`·README·플레이북)이 **동반 갱신**되는 동작. (DB `ON UPDATE CASCADE` 비유. 무언가 만들거나 바꾸면 연결된 곳을 같이 갱신한다.)

## 작업 라우팅 (어떤 일이면 무엇이 자동으로 붙나)
작업을 시작하면 그 도메인에 연결된 스킬/커맨드/문서를 **먼저 붙인다.** 현재 매핑:

| 작업 | 붙는 것 |
|------|---------|
| 반복 업무(toil) 감지·도구화 | `harness-automation` 스킬 (트리거는 반복 업무 자동화 섹션) |
| 새 도메인·서비스 작업 시작 (context 없음) | `project-context` 스킬 (CREATE 모드) |
| 설계·결정 맥락을 `docs/context/`에 저장·정리 요청 | `project-context` 스킬 (CREATE/UPDATE 모드) |
| 중요 설계·아키텍처 결정 내린 직후 | `project-context` 스킬 (UPDATE 모드) |
| 세션 종료 / PR 생성 전 | `project-context` 스킬 (CONTEXT CHECKPOINT) |

**확장 규칙 — 커스텀 스킬의 단일 원본은 `SKILL.md`다:**
1. frontmatter `description`을 날카롭게 쓴다 — 작업과 매칭돼 자동 발동시키는 핵심
2. `metadata.source`와 `metadata.summary`를 쓴다 — `MINE.md` 등록 원본
3. 반드시 상시 라우팅할 스킬만 `metadata.route`를 쓴다 — 위 표의 생성 원본
4. `make instructions`를 실행한다 — 라우팅 표·`MINE.md`·AI별 instruction을 한 번에 생성
→ 기본은 description 기반 확률적 발견이다. 반드시 떠야 하는 작업만 `route`로 상시 토큰을 사용한다.

## 배치 규칙 (새 지시·기능은 성격대로 — root 비대화 방지)
새로 추가할 땐 생성물(`CLAUDE.md`, `claude/CLAUDE.md`, `AGENTS.md`)에 바로 쓰지 말고 성격으로 분류한다:

| 성격 | 위치 |
|------|------|
| 항상 적용되는 행동 원칙 | `instructions/harness.md` (원칙) |
| "이 작업이면 X 켜라" | `instructions/harness.md` (트리거 1줄) → 스킬 |
| 여러 단계 절차·체크리스트 | 스킬 (플레이북) |
| "반드시/절대" 강제 | 훅 (결정적) |
| 회사·특정 레포 전용 | 그 프로젝트의 instruction 파일 (`AGENTS.md`, `CLAUDE.md` 등) |
| 독립 분석(결과만 필요) | 서브에이전트 |

→ root엔 *모든 세션에 늘 필요한 것*만. 나머진 필요할 때 깨어나는 곳으로. (200줄은 목표가 아니라 이 규칙의 자연 부산물.)

## 스킬 출처 (provenance) — 커스텀 vs 외부 파생
- 외부 스킬은 **실제로 커스터마이즈할 때만** 레포로 가져온다(승격). 손 안 댈 거면 마켓플레이스(plugin) 의존으로 두고 vendoring 하지 않는다. (premature vendoring 금지 — 자동화의 rule of three와 동일 논리: 실제로 손대기 시작할 때만 소유한다.)
- 레포에 둔 스킬은 frontmatter `metadata.source` 로 출처를 남긴다:
  - `source: born-here` — 처음부터 이 레포에서 만든 것
  - `source: <origin>` — 외부 베이스 (예: `planetscale/postgres`). 재동기화·출처표시용.
- 외부를 승격하거나 새로 만들면 `MINE.md` 에도 등록한다.

## 스킬 사용 로그 — 원칙
사용 로그는 oh-my-ai의 XDG application state directory에 모은다: `${XDG_STATE_HOME:-$HOME/.local/state}/oh-my-ai/harness-usage.log`.
- Claude의 명시적 `Skill` 도구 호출은 PostToolUse 훅이 자동 기록한다.
- Codex 또는 암묵적으로 스킬을 적용할 때는 작업 시작 시 아래 공용 이벤트를 한 번 발생시킨다:
```bash
"$HOME/.local/bin/harness-event" emit skill-start --skill <skill-name> --runtime <claude|codex>
```
- global state 기록이 sandbox·권한 문제로 실패하면 repo-local ignored state(`.oh-my-ai/state/harness-usage.log`)로 fallback한다.
- repo-local fallback도 실패하면 telemetry만 포기하고 원래 작업을 계속한다. 이 실패는 `execution-recovery` 트리거에서 제외하고 사용자에게 반복 보고하지 않는다.
Git remote는 credential을 제거한 `host/owner/repo`로 정규화되어 저장소별로 집계된다.
