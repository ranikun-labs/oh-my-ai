<!-- GENERATED FILE. Edit instructions/mine.md or skills/*/SKILL.md metadata, then run make instructions. -->

# 커스텀 산출물 인덱스 (MINE)

이 dotfiles 레포에서 **사용자가 추가한 커스텀 산출물**만 모아 보는 인덱스.
(커뮤니티/기본 스킬과 구분용. 커스텀 스킬은 `SKILL.md`의 `metadata`를 채우고 `make instructions`로 등록한다.)

## 스킬
스킬은 frontmatter `metadata.source` 로 출처 표기 (born-here / 외부 origin).

### born-here (처음부터 이 레포에서 만든 것)
- `skills/adaptive-goal-closure/` — 승인된 목표를 READY→실행→검증→독립 검수→재개까지 이어가는 F4 명시 호출 플레이북
- `skills/agent-review/` — Codex 없이 Claude 서브에이전트(independent-reviewer)로 고정 HEAD 독립 검수를 senior 기준에 맞춰 디스패치하고 결과를 PR 기록 형식으로 남긴다
- `skills/batch-report/` — 병렬 에이전트 결과를 Main이 검증하고 다음 판단을 내릴 수 있도록 근거를 보존해 묶고, 사용자에게 종합 1개로 전달
- `skills/ci-watch/` — push·PR 생성 뒤 CI 완료를 백그라운드로 기다리고, 이미 병합 조건을 충족한 PR만 검수 SHA에 고정해 마무리하는 절차
- `skills/cloud-local-session-bridge/` — 클라우드 세션과 로컬(Mac·Windows) 세션 사이 연결이 막힐 때 막힌 방향을 진단하고 필요한 승인만 받아 인계하는 플레이북
- `skills/completion-notify/` — Codex·Claude Turn 완료 알림을 opt-in으로 안전하게 설치·점검·제거하는 로컬 통합
- `skills/cross-runtime-delegate/` — Owner-approved Codex worker delegation (read-only default, single approved Writer in linked worktree) for RPL-118
- `skills/daily-report/` — Optional Slack/Notion 일일보고 workflow
- `skills/design/` — UI·UX 카피·장식 그래픽·모션의 제작과 규칙 기반 검수를 한 진입점으로 묶는 디자인 플레이북
- `skills/dev-main-flow/` — 기존 개발 기능·승인·실행·범용 인계·서비스별 보고를 연결하는 임시 진입 안내
- `skills/engineering-communication-ko/` — 개발 결과를 사용자 관점과 검증 근거 중심으로 한국어 보고
- `skills/execution-recovery/` — 도구·권한·샌드박스 장애의 재시도 폭주를 차단하고 안전하게 대피
- `skills/f1/` — 일반 질문·설계·연구의 핵심정리와 개발 F1 보고를 구분하고 정식 보고서의 구조 검사를 유지
- `skills/git-work-preflight/` — Git Mutation 전 공통으로 소비하는 읽기 전용 Repository 안전 Gate
- `skills/handoff-prompt/` — 세션 전환 시 다음 AI 세션에 붙여넣을 handoff prompt를 사람이 직접 작성하도록 안내
- `skills/harness-automation/` — 반복 업무를 감지하고 적절한 자동화 형태로 구조화
- `skills/jira-ticket/` — Jira MCP-backed Create Workflow로 중복·승인·반환 Evidence를 fail-closed 처리
- `skills/jira-work/` — Main Contract와 Repository Reality를 검증하는 preferred high-risk execution readiness gate
- `skills/knowledge-resolve/` — 설계·계약 작업 전 docs 레포의 현재 유효 문서(spec·ADR·decision)를 리졸버로 먼저 확인
- `skills/local-search/` — rg/find와 Jikji의 역할을 분리하는 로컬 파일·문서 탐색 플레이북
- `skills/project-context/` — 세션 간 설계 배경과 작업 상태를 이어주는 컨텍스트 관리
- `skills/release-note/` — Optional Jira/Confluence 릴리즈 노트 workflow
- `skills/report/` — 겪은 문제를 기록 계약에 따라 초안으로 정리하고, 중복과 저장 위치를 확인한 뒤 승인받아서만 쓴다
- `skills/research/` — 공식 근거 기반 기술 조사·비교·검토·보완·추천
- `skills/senior/` — 시니어 수준 설계·계약·위험을 Preflight·독립 Review·Delta Closure 3모드와 작업 프롬프트 1회 사전 보정(Prompt Preflight)으로 검토
- `skills/spec-to-implementation/` — 큰 변경을 승인 가능한 명세부터 독립 검수와 PR Gate까지 이끄는 구현 절차
- `skills/strategy/` — 목표·근거를 바탕으로 전략 대안을 비교하고 추천 1개·성공지표·중단조건까지 정리하는 범용 전략 판단
- `skills/tech-hive/` — 초기 심층 기술 조사·요청 기반 적용 검토·지식 등록
- `skills/work-assignment/` — 작업 착수 전 담당 세션·실행 방식·티켓을 정해 세션 난립과 PR 뒤섞임을 막는 분담 절차
- `skills/work-record-sync/` — 기존 Jira·Confluence 기록을 승인·동시성 확인·범위 읽기 후 제한적으로 갱신
- `skills/work-start/` — 작업 시작 시 외부 맥락 회수 → repo 컨텍스트 수집 → 중간 점검 → 컨펌의 conversation-native 플레이북
- `skills/worklog-note/` — Optional Notion 업무일지 정리 workflow
- `skills/전략/` — /전략 명시 호출을 strategy Skill로 연결하는 얇은 별칭(본문 복제 없음)
- `skills/한글화/` — 의미·수치·코드·링크·구조를 보존한 채 문장을 자연스러운 한국어로 변환

### 외부 파생 (외부 베이스 + 사용자 context, 승격됨)
- (아직 없음 — 외부 스킬을 커스터마이즈하기 시작하면 여기로 승격 + `source: <origin>` 표기)

## 데이터/기타
- `instructions/harness.md` — Claude/Codex 공통 운영 정책 원본 (문서 산출물 추적·작업 라우팅·Git 원칙)
- `instructions/mine.md` — `MINE.md` 자동 생성용 템플릿
- `instructions/execution-policy.md` — 파일 수정 방식 선택을 위한 execution mode 정책
- `automation-backlog.md` — harness-automation 용 toil 후보 누적장 (SessionStart 훅이 매 세션 띄움)
- `claude/settings.json` UserPromptSubmit 훅 — toil·스킬 라우팅 신호를 감지해 컨텍스트 주입
- `codex/hooks.json` UserPromptSubmit 훅 — Codex에서 toil·스킬 라우팅 신호를 감지해 컨텍스트 주입
- `claude/settings.json` SessionStart 훅 #2 — 현재 디렉토리의 docs/context/ 파일 목록 자동 주입
- `docs/harness-design.md` — 하네스 설계·결정·현황 기록 (WHY 중심, 상태표)
- `docs/incidents/2026-06-24-bwrap-retry-loop.md` — 편집 도구 장애의 재시도·토큰 폭주 incident와 방지 규칙
- `docs/devcontainer-workflow.md` — oh-my-ai/심링크/계정 워크플로 상세 (CLAUDE.md에서 강등)
- `scripts/oh-my-ai.mjs` — 공유 설정 파일 위치에 의존하지 않는 런타임 훅 진입점
- `scripts/harness-event.mjs` + XDG state — Claude/Codex SkillStart를 Git 저장소 단위로 기록·집계 (횟수는 참고용)
- `scripts/prompt-routing-hook.mjs` — UserPromptSubmit에서 toil·handoff·project-context 신호를 결정적으로 보강
- `profiles/example/PROFILE.md` — 개인 profile 분리 예시 템플릿
- `profiles/example/commit-helper.sh.example` — 개인 커밋 helper 예시 템플릿
- `profiles/example/push-guard.sh.example` — 개인 push guard 예시 템플릿
- `scripts/cascade-check.sh` — 커스텀 비스킬 산출물 MINE.md 등록 검사
- `scripts/render-instructions.sh` — 스킬 메타데이터와 공용 원본으로 MINE/Claude/Codex 산출물 생성
- `scripts/work-start.sh` — 작업 시작 시 외부 맥락과 repo 컨텍스트를 회수하는 진입점
- `scripts/fix-plugin-install-paths.sh` — devcontainer/host `$HOME` 불일치로 깨진 `~/.claude/plugins/installed_plugins.json`의 installPath를 진단·교정

## 공유 파일의 커스텀 편집분 (참고)
- `CLAUDE.md` — 표현 원칙 / 반복 업무 자동화 트리거 / devcontainer 심링크 구조 명시
- `claude/settings.json` — SessionStart 훅 (automation-backlog 주입) + UserPromptSubmit 훅 (prompt routing)
