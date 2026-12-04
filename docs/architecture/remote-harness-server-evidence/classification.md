# oh-my-ai 서버/로컬 분류표

기준 커밋: 739de35 (읽기 전용 분석, 레포 수정·커밋 없음)
분류: **S** 서버 판단 후보 / **L** 로컬 실행 / **T** 문안(클라이언트 컨텍스트로 들어가므로 보호 불가)
복합 항목은 `S+L`처럼 쓰고, 어느 부분이 어디인지 비고에 적었다.
범위 정정: `skills/` 아래 스킬 디렉터리는 49개가 아니라 **48개**이고, `skill-index.json`은 파일이다.

## 1) 요약

- 분류 행 수: S 15행 / L 29행 / T 2행 / 복합 32행 (총 78행, 스킬 29개를 묶은 T 행 포함). 스킬 48개는 S+T 8, S+L 4, L+S+T 1, L 2, L+T 4, T 29개다.
- 서버 이전 1순위 후보 (판단·상태가 레포 밖 기록과 맞물림):
  1. 모델 정책 판정 `scripts/lib/model-policy.mjs` (`resolveModelSelection`, `validateModelPolicy`, `selectDefault`). 순수 판정 함수라 I/O 없이 옮기기 쉽고, 아키텍처 문서 §2의 "모델·추론 강도 정책"과 정확히 일치한다.
  2. 사용량 집계 `scripts/lib/role-usage-summary.mjs`, `scripts/lib/usage-f1.mjs`, `scripts/role-usage.mjs`, `scripts/lib/app-server-usage*.mjs`. 로컬은 원시 JSONL만 올리고 집계·비교는 서버가 맡으면 여러 기기 데이터를 모을 수 있다.
  3. F4 연속 실행 판정 `scripts/lib/f4-auto-continue.mjs`, `f4-scope-preservation-checkpoint.mjs`, `f4-execution-capability.mjs`. 체크포인트 상태와 승인 게이트가 핵심인데, 현재는 로컬 파일 저장이라 기기 간 공유가 안 된다.
  4. Jira 생성 판정 `scripts/lib/jira-ticket-create-workflow.mjs`, `jira-ticket-pure-preview.mjs`, `jira-ticket-g3-trusted-gate.mjs`. 중복 검색·승인 확인·1회 Create 결정은 서버 연동 판단의 대표 사례다. 실제 Jira 호출은 클라이언트 MCP가 계속 맡는다.
  5. 핸드오프 상태 전이 `scripts/lib/pending-handoff-core.mjs`, `pending-handoff-integrity.mjs`, `pending-handoff-manual-resume.mjs`, `pending-handoff-claim-lease.mjs`. 상태 전이와 무결성 판정은 서버 원장으로 옮기면 중복 Claim을 한 곳에서 막을 수 있다.
- 옮기면 안 되는 것: 훅(결정적 차단), git 조작, 로컬 secret, 저장소 파일 본문. 경계 주의에 자세히 적었다.

## 2) 분류표

| 항목 | 분류 | 서버로 옮길 부분(있으면) | 근거 경로 |
|---|---|---|---|
| adaptive-goal-closure (스킬) | S+T | 승인 범위 내 READY/BLOCKED 판정, 재개 조건 (본문 문안은 T) | skills/adaptive-goal-closure/SKILL.md, scripts/lib/f4-auto-continue.mjs |
| batch-report (스킬) | S+T | 여러 결과 취합 상태 판정 (보고 문안은 T) | skills/batch-report/SKILL.md |
| dev-main-flow (스킬) | S+T | 승인 게이트·진입 판정 (진입 안내 문안은 T) | skills/dev-main-flow/SKILL.md |
| jira-work (스킬) | S+T | 실행 준비 게이트 판정 (templates/*.md는 T) | skills/jira-work/SKILL.md, skills/jira-work/templates/ticket-gate-report.md |
| senior (스킬) | S+T | 설계·위험 검토 판정, Prompt Preflight 판정 (체크리스트 문안은 T) | skills/senior/SKILL.md |
| spec-to-implementation (스킬) | S+T | 명세 승인·독립 검수 단계 판정 | skills/spec-to-implementation/SKILL.md |
| tech-hive (스킬) | S+T | 발행 게이트·지식 등록 판정 (연구 문안은 T) | skills/tech-hive/SKILL.md, scripts/tech-hive-publish-check.mjs |
| work-assignment (스킬) | S+T | 담당 세션·실행 방식·티켓 배분 판정 (evals/evals.json은 T) | skills/work-assignment/SKILL.md, skills/work-assignment/evals/evals.json |
| cross-runtime-delegate (스킬) | S+L | S: 승인 ref·모델·강도 판정 / L: Codex worktree 실행 | skills/cross-runtime-delegate/SKILL.md, scripts/cross-runtime-codex-run.mjs |
| jira-ticket (스킬) | S+L | S: 중복·미리보기·승인 판정 / L: Jira MCP 호출(클라이언트 커넥터) | skills/jira-ticket/SKILL.md, scripts/lib/jira-ticket-create-workflow.mjs |
| project-context (스킬) | S+L | S: 체크포인트 저장 목적지·판정 / L: docs/context/ 파일 쓰기 | skills/project-context/SKILL.md, scripts/lib/context-checkpoint-state.mjs |
| work-record-sync (스킬) | S+L | S: 갱신 범위 승인 판정 / L: 기존 Jira·Confluence 읽기·쓰기 | skills/work-record-sync/SKILL.md |
| work-start (스킬) | L+S+T | L: repo 컨텍스트 수집 (scripts/work-start.sh) / S: 실행 상태 저장 (scripts/lib/work-start-execution-state.mjs) / T: 플레이북 | skills/work-start/SKILL.md, scripts/work-start.sh |
| completion-notify (스킬) | L | 없음 (macOS 알림, 로컬 전용) | skills/completion-notify/SKILL.md, scripts/completion-notify-macos.sh |
| git-work-preflight (스킬) | L | 없음 (git 읽기 점검, 로컬 저장소 필요) | skills/git-work-preflight/SKILL.md, scripts/git-work-preflight.sh |
| cloud-local-session-bridge (스킬) | T+L | 없음 (로컬 Remote Control 연결은 클라이언트) | skills/cloud-local-session-bridge/SKILL.md |
| f1 (스킬) | T+L | 없음 (구조 검사 advisory는 로컬 실행) | skills/f1/SKILL.md, scripts/f1-report-advisory.mjs |
| local-search (스킬) | L+T | 없음 (rg/find 로컬 탐색) | skills/local-search/SKILL.md |
| springboot-verification (스킬) | L+T | 없음 (빌드·테스트 실행은 로컬) | skills/springboot-verification/SKILL.md |
| daily-report, database-migration, engineering-communication-ko, execution-recovery, find-skills, golang-dependency-injection, golang-error-handling, golang-grpc, handoff-prompt, harness-automation, healthcare-emr-patterns, healthcare-phi-compliance, hipaa-compliance, jpa-patterns, kotlin-coroutines-flows, kotlin-ktor-patterns, kotlin-patterns, kotlin-testing, kubernetes-skill, legacy-modernizer, postgres, redis-development, release-note, research, springboot-patterns, springboot-security, springboot-tdd, worklog-note, 한글화 (스킬 29개, 묶음) | T | 없음. 기술·도메인 문안이며 클라이언트 컨텍스트로 들어간다. kubernetes-skill은 외부 프로젝트 전체가 vendored되어 있다(provenance 메타데이터 없음). research/evals/*.mjs는 L(테스트) | skills/*/SKILL.md, skills/kubernetes-skill/, skills/research/evals/check-routing.mjs |
| skills/skill-index.json | T | 없음. 라우팅 메타데이터에서 생성되는 파생 산출물 (생성기는 L) | skills/skill-index.json, scripts/render-skill-index.mjs |
| hooks/pre-commit | L | 없음 (git hook, make instructions 재실행) | hooks/pre-commit |
| hooks/git-identity/pre-commit, pre-push | L | 없음 (git 입력은 로컬. pre-push는 Jira 추적 검사를 호출) | hooks/git-identity/pre-push |
| install (설치 부트스트랩) | L | 없음 | install, scripts/lib/one-command-install.mjs, scripts/merge-runtime-hooks.mjs |
| capabilities/runtime-capabilities.json | S | 런타임 기능 선언은 공개 데이터이므로 서버 판단 입력으로 옮기기 쉽다 | capabilities/runtime-capabilities.json, scripts/validate-capabilities.mjs |
| profiles/example/ | L+S | S: model-policy.json.example (정책 값 원본) / L: push-guard.sh, commit-helper.sh, claude-settings*.json (계정·경로 의존) | profiles/example/PROFILE.md, profiles/example/model-policy.json.example |
| scripts/model-policy.mjs, scripts/lib/model-policy.mjs | S+L | S: validate/resolve/selectDefault (판정) / L: 정책 파일 읽기·apply·rollback | scripts/model-policy.mjs, scripts/lib/model-policy.mjs |
| scripts/role-usage.mjs, scripts/lib/role-usage-summary.mjs, scripts/lib/usage-f1.mjs | S | 사용량 집계·F1 셀 생성. 입력은 기기별 JSONL이라 서버 집계가 맞다 | scripts/role-usage.mjs, scripts/lib/role-usage-summary.mjs, scripts/lib/usage-f1.mjs |
| scripts/app-server-usage-jsonl.mjs, scripts/lib/app-server-usage.mjs, app-server-usage-segments.mjs, app-server-turn-usage.mjs | S+L | S: 구간 합산·판정 / L: App Server 알림 수신 | scripts/app-server-usage-jsonl.mjs, scripts/lib/app-server-usage-segments.mjs |
| scripts/lib/f4-auto-continue.mjs | S+L | S: 다음 READY 작업 선택, 중복 이벤트 거부, 자동 재시도 금지 판정 / L: Writer lease와 Runner 호출 | scripts/lib/f4-auto-continue.mjs |
| scripts/lib/f4-execution-capability.mjs | S | 작업 요구 능력과 관찰값 비교 판정 | scripts/lib/f4-execution-capability.mjs |
| scripts/lib/f4-scope-preservation-checkpoint.mjs | S | Checkpoint 투영·검증 | scripts/lib/f4-scope-preservation-checkpoint.mjs |
| scripts/lib/f4-source-observer.mjs | S | Jira/GitHub 상태를 refresh 형태로 정규화 (조회 자체는 호출자) | scripts/lib/f4-source-observer.mjs |
| scripts/lib/f4-scope-preservation-checkpoint-user-local-store.mjs, f4-physical-state-binding.mjs | L | 없음. 로컬 물리 저장소 경로와 바인딩 | scripts/lib/f4-physical-state-binding.mjs |
| scripts/lib/f4-native-runtime-composition.mjs, f4-app-server-completion.mjs | S+L | S: 조립 규칙 / L: App Server turn/completed 수신 | scripts/lib/f4-app-server-completion.mjs |
| scripts/lib/pending-handoff-core.mjs, candidate.mjs, integrity.mjs, claim-lease.mjs, manual-resume.mjs, manual-resume-attempt-outcome.mjs, delivery-consumption.mjs, identity.mjs | S | 상태 전이·무결성·Claim 판정. 중복 Claim 방지는 중앙 원장이 있어야 성립 | scripts/lib/pending-handoff-core.mjs, scripts/lib/pending-handoff-claim-lease.mjs |
| scripts/lib/pending-handoff-store.mjs, identity-composition.mjs, session-resolution.mjs, runtime-composition 계열, user-local-provider.mjs, store-adapter.mjs, claude-runtime-adapter.mjs, codex-runtime-adapter.mjs | L | 로컬 파일 원장(lock 디렉터리)과 세션 식별. 서버 원장으로 바꾸려면 이 저장소 경계만 교체 | scripts/lib/pending-handoff-store.mjs, scripts/lib/pending-handoff-session-resolution.mjs |
| scripts/lib/pending-handoff-secret-provider.mjs | L | 없음. 서명 키 공급 경계이므로 옮기지 않는다 | scripts/lib/pending-handoff-secret-provider.mjs |
| scripts/lib/jira-ticket-create-workflow.mjs | S+L | S: 중복 검색 결과 판정, 미리보기·승인 확인, 1회 Create 결정 / L: MCP 호출 | scripts/lib/jira-ticket-create-workflow.mjs |
| scripts/lib/jira-ticket-pure-preview.mjs, jira-ticket-preview-contract.mjs, jira-ticket-g3-create-payload.mjs | S | 순수 미리보기·승인 경계 파싱·payload 구성 | scripts/lib/jira-ticket-pure-preview.mjs |
| scripts/lib/jira-ticket-g3-trusted-gate.mjs | S | 서명 envelope 검증 게이트. 검증 키는 서버에, 로컬에는 공개키만 둔다 | scripts/lib/jira-ticket-g3-trusted-gate.mjs |
| scripts/lib/jira-ticket-g3-authority-reader.mjs | S | 읽기 전용 권한·Board/Filter 해석 | scripts/lib/jira-ticket-g3-authority-reader.mjs |
| scripts/lib/jira-ticket-g3-supervised-adapter.mjs | S+L | S: 어댑터 판정 / L: 의존성 결선 | scripts/lib/jira-ticket-g3-supervised-adapter.mjs |
| scripts/lib/jira-ticket-g3-jira-connector.mjs, jira-ticket-g3-read-only-runtime.mjs, jira-ticket-runtime-entry.mjs, jira-ticket-runtime-normalization.mjs, jira-ticket-g3-file-ledger.mjs, jira-ticket-g3-ledger-recovery.mjs, jira-ticket-fake-mcp-adapter.mjs | L | 없음 (커넥터 브리지·파일 원장·복구는 클라이언트에 남는다) | scripts/lib/jira-ticket-g3-file-ledger.mjs, scripts/lib/jira-ticket-runtime-entry.mjs |
| scripts/jira-ticket-g3-read-only-runtime.mjs, scripts/jira-ticket-g3-task-pilot-dry-run.mjs | L | 없음 (로컬 파일 읽기·dry-run) | scripts/jira-ticket-g3-task-pilot-dry-run.mjs |
| scripts/lib/jira-observations.mjs, source-observation-timestamp.mjs, work-tree-view.mjs, work-state-observation-view.mjs | S | 입력 관찰값 정규화·뷰 생성 | scripts/lib/jira-observations.mjs, scripts/lib/work-tree-view.mjs |
| scripts/lib/jira-tracking-guard.mjs, scripts/jira-tracking-pre-push.mjs | L | 없음. PreToolUse·pre-push 결정적 차단은 로컬이어야 한다 (서버 조회 지연·오프라인 시 우회 위험) | scripts/lib/jira-tracking-guard.mjs, scripts/jira-tracking-pre-push.mjs |
| scripts/lib/jira-create-field-guard.mjs | L | 없음. PreToolUse 필드 검사 | scripts/lib/jira-create-field-guard.mjs |
| scripts/lib/jira-first-development-intent.mjs | L | 없음 (훅 입력 의도 감지, advisory) | scripts/lib/jira-first-development-intent.mjs |
| scripts/prompt-routing-hook.mjs, scripts/lib/routing-status.mjs, routing-prompt-source.mjs | L+S | L: UserPromptSubmit 주입 / S: 라우팅 규칙 판정 후보 | scripts/prompt-routing-hook.mjs, scripts/lib/routing-status.mjs |
| scripts/prompt-preflight-hook.mjs | L | 없음 (위임 프롬프트 advisory 훅) | scripts/prompt-preflight-hook.mjs |
| scripts/lib/portfolio-briefing-snapshot.mjs, portfolio-briefing-mcp-adapter.mjs | S | F6 브리핑 정규화 (MCP 결과 수신은 클라이언트) | scripts/lib/portfolio-briefing-snapshot.mjs |
| scripts/lib/rpl-118-capability-preflight-mvp.mjs | S+L | S: 능력 판정 / L: 실제 프로브 | scripts/lib/rpl-118-capability-preflight-mvp.mjs |
| scripts/cross-runtime-codex-run.mjs, scripts/lib/cross-runtime-codex-exec.mjs, cross-runtime-codex-observe.mjs | L | 없음. 프로세스 spawn·worktree·PID 확인 | scripts/lib/cross-runtime-codex-exec.mjs |
| scripts/lib/cross-runtime-codex-runner.mjs | S+L | S: 모델 정책 게이트 (거절은 spawn 전) / L: spawn·락 | scripts/lib/cross-runtime-codex-runner.mjs |
| scripts/codex-app-server-f1.mjs, scripts/lib/app-server-live-f1.mjs | L | 없음. 실시간 App Server 관찰 | scripts/codex-app-server-f1.mjs |
| scripts/compare-pilot-observations.mjs | S | 근거 재사용 판정 (SHA 일치 여부) | scripts/compare-pilot-observations.mjs |
| scripts/lib/agent-manifest-guard.mjs, scripts/validate-agent-manifest.mjs | S | 위임 dispatch 승인 계약 판정 (fail-closed) | scripts/lib/agent-manifest-guard.mjs |
| scripts/validate-capabilities.mjs, validate-result-basic.mjs, validate-truthfulness.mjs | S+L | S: 규격 판정 규칙 / L: 로컬·CI CLI 실행 | scripts/validate-truthfulness.mjs |
| scripts/ci/check-rules-snapshot-approval.mjs | S | GitHub 승인 판정 (이미 CI에서 base 브랜치 기준으로 실행됨) | scripts/ci/check-rules-snapshot-approval.mjs |
| scripts/work-start.sh, scripts/codex-work-start-entry.sh | L | 없음. repo 파일 수집 엔진 | scripts/work-start.sh |
| scripts/lib/work-start-execution-state.mjs, scripts/work-start-skill-match.mjs | S | 작업 시작 상태 저장·스킬 매칭 판단 | scripts/lib/work-start-execution-state.mjs, scripts/work-start-skill-match.mjs |
| scripts/lib/context-checkpoint-state.mjs | S+L | S: 체크포인트 상태 판정·저장 / L: git 조회 (훅 5초 예산) | scripts/lib/context-checkpoint-state.mjs |
| scripts/lib/context-checkpoint-claude.mjs, context-checkpoint-codex.mjs | L | 없음 (훅 어댑터) | scripts/lib/context-checkpoint-codex.mjs |
| scripts/notice.mjs | S+L | S: 활성 공지 선택 / L: 렌더·로컬 lock·dismiss | scripts/notice.mjs |
| scripts/harness-event.mjs | L | 로컬 사용 로그 기록. 서버 업로드 후 집계는 S | scripts/harness-event.mjs |
| scripts/tech-hive-publish-check.mjs, scripts/lib/tech-hive-publish-check.mjs | S+L | S: 발행 게이트 판정 / L: 초안·원본 파일 읽기 | scripts/tech-hive-publish-check.mjs |
| scripts/tech-hive-publish-ledger.mjs | S+L | S: 발행 원장 기록 / L: 로컬 DB 파일 | scripts/tech-hive-publish-ledger.mjs |
| scripts/lib/hook-failure-state.mjs, scripts/lib/user-local-state.mjs | L | 없음 (로컬 상태 물리 계층) | scripts/lib/user-local-state.mjs |
| scripts/oh-my-ai.mjs, scripts/lib/oh-my-ai-facade.mjs, oh-my-ai-config.mjs, oh-my-ai-context.mjs | L | 없음 (CLI 파사드·설정 파일·훅 연결) | scripts/oh-my-ai.mjs, scripts/lib/oh-my-ai-facade.mjs |
| scripts/lib/session-start-auto-update.mjs | L | 없음 (git fetch/merge) | scripts/lib/session-start-auto-update.mjs |
| scripts/git-identity-guard.mjs, git-identity-runtime-guard.mjs, scripts/lib/git-identity-policy.mjs | L | 없음 (git 설정·훅, mistake blocker) | scripts/git-identity-runtime-guard.mjs |
| scripts/git-work-preflight.sh, scripts/lib/git-work-preflight-tree.mjs | L | 없음 (git 읽기 점검) | scripts/lib/git-work-preflight-tree.mjs |
| scripts/render-instructions.sh, render-skill-index.mjs, check-skill-exposure-links.mjs, check-skill-source-boundary.mjs, skill-pilot-check.mjs, check-work-start-runtime-contract.mjs, cascade-check.sh, fix-plugin-install-paths.sh, scripts/lib/skill-discovery.mjs, skill-frontmatter-validation.cjs, skill-invocation-policy.cjs, yaml-dependency.mjs | L | 없음 (로컬 파일 렌더·검사) | scripts/render-instructions.sh, scripts/lib/skill-discovery.mjs |
| scripts/completion-notify-*.sh, scripts/completion-notify.py | L | 없음 (OS 알림) | scripts/completion-notify-dispatcher.sh |
| scripts/communication-term-advisory.mjs, scripts/f1-report-advisory.mjs | L | 없음 (문서 advisory 검사. 규칙 본문은 T) | scripts/f1-report-advisory.mjs |
| scripts/ci/run-all-tests.mjs, test-exclusions.txt, test-timeouts.txt | L | 없음 | scripts/ci/run-all-tests.mjs |
| scripts/test-*.mjs, test-*.sh (111개), scripts/fake-codex.mjs, scripts/fixtures/ | L | 없음. 서버 판정 테스트는 서버 측 계약 테스트로 따로 옮긴다 | scripts/test-model-policy.mjs, scripts/fixtures/git-rules-section.snapshot.md (T) |

## 3) 경계 주의: 서버로 옮기면 안 되는 것

- **훅과 결정적 차단 (L).** `jira-tracking-guard`, `jira-create-field-guard`, `git-identity-runtime-guard`, `context-checkpoint-state`는 도구 호출 직전·직후에 돈다. 서버 왕복이 끼면 지연되고, 오프라인이면 차단이 풀린다. `context-checkpoint-state.mjs`는 훅 5초 예산을 쓴다. `git-identity-guard`는 스스로 "mistake blocker, not bypass-proof"라고 밝힌다. 서버화해도 이 한계는 없어지지 않는다.
- **secret과 서명 키.** `pending-handoff-secret-provider.mjs`(키 공급), `profiles/example/push-guard.sh`·`claude-settings*.json`(계정·경로)은 로컬에 둔다. `jira-ticket-g3-trusted-gate.mjs`의 검증 키는 서버 측 신뢰 앵커로 두고, 클라이언트에는 공개키만 둔다. 키를 기록하거나 옮기면 안 된다.
- **저장소 파일 본문.** git 조작, worktree, PID, 락, `docs/context/` 쓰기, `work-start.sh`의 repo 수집은 로컬이다. 서버에는 본문이 아니라 판정용 요약·SHA·관찰값만 보낸다. 본문까지 올리면 프라이버시와 비용이 함께 커진다.
- **클라이언트 MCP 호출.** Jira/GitHub 실제 호출은 클라이언트 세션의 커넥터가 한다. 서버는 "무엇을 호출할지"와 "결과가 승인 조건을 만족하는지"만 판단한다. 호출 결과를 서버가 직접 신뢰하면 위조 가능성이 생긴다. 관찰값에 서명이나 출처 기록을 붙여야 한다.
- **문안은 보호되지 않는다 (T).** 스킬 본문, `skill-index.json`, `instructions/`, `fixtures/git-rules-section.snapshot.md`는 세션 컨텍스트로 들어가므로 추출할 수 있다. 보호 대상은 판정 로직과 누적 데이터다.
- **승인 경계.** `scripts/ci/check-rules-snapshot-approval.mjs`와 `agent-manifest-guard.mjs`는 승인 판정이다. 서버로 옮기면 "승인 철회 전 초록 검사" 규칙(Git 원칙)을 재평가하는 경로도 같이 옮겨야 한다. 그렇지 않으면 기존 CI 게이트가 빈 껍데기가 된다.
- **로컬 상태 물리 계층.** `user-local-state.mjs`, `pending-handoff-store.mjs`는 lock 디렉터리와 atomic write에 의존한다. 서버 원장으로 교체할 땐 CAS·Claim 의미(중복 Claim 방지, revision 비교)를 그대로 보존해야 한다. 아니면 이전 버그가 되살아난다.

## 4) UNKNOWN (내용으로 판정 못 한 항목)

- `scripts/lib/pending-handoff-*` 중 `pending-handoff-revision-cas`에 해당하는 lib 파일이 없다. 테스트 `scripts/test-pending-handoff-revision-cas-fixtures.mjs`는 있으므로 구현 위치가 다른 모듈에 있을 가능성이 있다. 확인하지 않았다.
- `skills/kubernetes-skill/`은 외부 프로젝트 전체가 들어 있다. 문서·CI·마켓플레이스 파일이 포함돼 있어 원 출처가 맞는지 frontmatter 메타데이터만으로는 확인되지 않는다(`metadata.source` 없음).
- `scripts/validate-*.mjs` 세 개와 `scripts/f1-report-advisory.mjs`(약 1800줄)는 머리 주석만 읽었다. 규칙 본문을 정독하지 않았으므로 S/L 비율은 근사치다.
- `scripts/lib/oh-my-ai-facade.mjs`(1232줄), `scripts/lib/pending-handoff-*`의 세부 함수는 머리 주석과 import만 보고 판단했다.
- 이번 분석 범위 밖: `instructions/`, `docs/`, `Makefile`, `.github/` 워크플로. 필요하면 별도로 본다.
- 스킬 목록의 `notion-feat`는 이 레포 `skills/`에 디렉터리가 없어 분류에서 뺐다.
