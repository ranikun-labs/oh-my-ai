REPO    := $(shell pwd)
PROFILE ?=
# Completion Notification management commands require Python 3.11+ (tomllib).
# Override when the default python3 resolves to an older interpreter, e.g.:
#   make install-completion-notify PYTHON=/opt/homebrew/bin/python3.11
PYTHON  ?= python3

.PHONY: install install-shared install-dev-main-flow doctor-dev-main-flow install-completion-notify completion-notify-status test-completion-notify doctor-completion-notify uninstall-completion-notify init-profile install-profile doctor doctor-strict instructions update work-start test-install-fixtures test-install-fixtures-sigpipe test-user-local-state-fixtures test-dev-main-flow-install-fixtures test-completion-notify-fixtures test-routing-fixtures test-work-start-fixtures test-notice-fixtures test-capability-fixtures test-result-fixtures test-truthfulness-fixtures test-jira-ticket-fixtures test-jira-work-fixtures test-git-work-preflight-fixtures test-context-checkpoint-codex-fixtures test-context-checkpoint-fixtures test-pending-handoff-core-fixtures test-pending-handoff-identity-fixtures test-pending-handoff-secret-provider-fixtures test-pending-handoff-identity-composition-fixtures test-pending-handoff-candidate-fixtures test-pending-handoff-store-fixtures test-pending-handoff-integrity-fixtures test-pending-handoff-revision-cas-fixtures test-pending-handoff-claim-lease-fixtures test-pending-handoff-delivery-consumption-fixtures test-pending-handoff-session-resolution-fixtures test-pending-handoff-manual-resume-fixtures test-pending-handoff-codex-runtime-adapter-fixtures test-pending-handoff-claude-runtime-adapter-fixtures test-pending-handoff-manual-resume-attempt-outcome-fixtures test-pending-handoff-manual-resume-attempt-outcome-store-adapter-fixtures test-pending-handoff-manual-resume-runtime-composition-fixtures test-portfolio-briefing-fixtures test-portfolio-briefing-mcp-adapter-fixtures test-v1-fixtures test-v1x-fixtures test-agent-manifest-fixtures test-git-identity-guard test-skill-discovery test-oh-my-ai-cli test-claude-session-usage test-model-policy test-agent-model-guard test-one-command-install-fixtures test-session-start-auto-update-fixtures test-cloud-install-wiring test-git-rules-contract test-rules-snapshot-approval test-jira-tracking-guard test-owner-decision-queue test-design-evidence-check

instructions:
	./scripts/render-instructions.sh

doctor:
	./setup.sh --doctor

doctor-dev-main-flow:
	./setup.sh --doctor-dev-main-flow

install-dev-main-flow:
	$(if $(or $(filter-out 0 1,$(or $(DRY_RUN),0)),$(filter-out 1,$(words $(or $(DRY_RUN),0))),$(filter-out 0 1,$(or $(WITH_HANDOFF),0)),$(filter-out 1,$(words $(or $(WITH_HANDOFF),0))),$(filter-out 0 1,$(or $(WITH_RECORD_SYNC),0)),$(filter-out 1,$(words $(or $(WITH_RECORD_SYNC),0))),$(filter-out 0 1,$(or $(WITH_SPEC),0)),$(filter-out 1,$(words $(or $(WITH_SPEC),0)))),$(error DRY_RUN, WITH_HANDOFF, WITH_RECORD_SYNC, and WITH_SPEC must each be 0 or 1),)
	./setup.sh --install-dev-main-flow $(if $(filter 1,$(WITH_HANDOFF)),--with-handoff) $(if $(filter 1,$(WITH_RECORD_SYNC)),--with-record-sync) $(if $(filter 1,$(WITH_SPEC)),--with-spec) $(if $(filter 1,$(DRY_RUN)),--dry-run)

# Owner 프로필 (RPL-205): 명시 옵트인 전용. make install / install-shared 에서 호출되지 않는다.
install-owner-skills:
	./setup.sh --install-owner-skills $(if $(filter 1,$(DRY_RUN)),--dry-run) $(if $(filter 1,$(FORCE)),--force)

doctor-owner-skills:
	./setup.sh --doctor-owner-skills $(if $(filter 1,$(STRICT)),--strict)

test-owner-skills-fixtures:
	./scripts/test-owner-skills-fixtures.sh

doctor-strict:
	./setup.sh --doctor --strict

work-start:
	./scripts/work-start.sh

.PHONY: test-tech-hive-publish-ledger
test-tech-hive-publish-ledger:
	node ./scripts/test-tech-hive-publish-ledger.mjs

test-tech-hive-publish-check:
	node ./scripts/test-tech-hive-publish-check.mjs

test-jira-create-field-guard:
	node ./scripts/test-jira-create-field-guard.mjs

test-routing-fixtures:
	./scripts/test-routing-fixtures.sh
	bash ./scripts/test-f1-shared-routing.sh
	node ./scripts/test-weekly-report-routing.mjs
	node ./scripts/test-spec-advisory-routing.mjs
	node ./scripts/test-render-skill-index-symlink.mjs
	node ./scripts/test-skill-discovery.mjs
	node ./skills/research/evals/check-routing.mjs
	node ./scripts/test-natural-routing-regression.mjs
	node ./skills/research/evals/check-routing.mjs ./skills/tech-hive/evals/cases.json
	node ./skills/research/evals/check-routing.mjs ./skills/design/evals/cases.json
	node ./skills/research/evals/check-delegation.mjs
	node ./scripts/test-writer-agent-tools.mjs
	node ./scripts/test-strategy-skill-contract.mjs
	node ./scripts/test-strategy-routing-eval.mjs

.PHONY: test-communication-spec
test-communication-spec:
	node ./scripts/test-communication-spec-contract.mjs
	node ./scripts/test-session-message-contract.mjs

# BASE_SHA: PR 기준 커밋. 주면 그 커밋의 노출 링크가 모두 남아 있어야 PASS (링크 유실 검출). 없으면 SKIP 사유를 찍고 구조만 검사.
test-skill-discovery:
	node ./scripts/test-skill-discovery.mjs
	node ./scripts/check-skill-source-boundary.mjs
	@if [ -n "$(BASE_SHA)" ] && git cat-file -e "$(BASE_SHA)^{commit}" 2>/dev/null; then \
		node ./scripts/check-skill-exposure-links.mjs --baseline "$(BASE_SHA)"; \
	else \
		echo "SKIP: exposure-link baseline check (BASE_SHA $(if $(BASE_SHA),'$(BASE_SHA)' not present in this clone,not set)); running structure-only check"; \
		node ./scripts/check-skill-exposure-links.mjs; \
	fi

test-owner-decision-queue:
	node ./scripts/test-owner-decision-queue.mjs

.PHONY: test-design-evidence-check
test-design-evidence-check:
	node ./scripts/test-design-evidence-check.mjs

test-oh-my-ai-cli:
	node ./scripts/test-oh-my-ai-cli.mjs
	node ./scripts/test-oh-my-ai-cli-update.mjs
	node ./scripts/test-oh-my-ai-cli-doctor.mjs
	node ./scripts/test-oh-my-ai-cli-doctor-hook-path.mjs
	node ./scripts/test-oh-my-ai-cli-doctor-docs.mjs
	node ./scripts/test-oh-my-ai-cli-doctor-install.mjs
	node ./scripts/test-oh-my-ai-cli-update-models.mjs
	node ./scripts/test-update-channel.mjs
	node ./scripts/test-knowledge-in-review.mjs

# Skill 문서 크기·중복·사용 기록 읽기 전용 보고 (파일을 쓰지 않음, 종료 코드는 읽기 실패일 때만 1).
#   make skill-report                         Markdown 화면 출력
#   make skill-report ARGS="--json"           JSON 출력
#   make skill-report ARGS="--oversize-bytes 15000"   큰 Skill 참고 기준 변경 (기본 20000 바이트)
.PHONY: skill-report test-skill-size-report
skill-report:
	node ./scripts/skill-size-report.mjs $(ARGS)

test-skill-size-report:
	node ./scripts/test-skill-size-report.mjs

test-claude-session-usage:
	node ./scripts/test-claude-session-usage.mjs

test-work-start-fixtures:
	./scripts/test-work-start-fixtures.sh

test-notice-fixtures:
	./scripts/test-notice-fixtures.sh

.PHONY: test-prompt-preflight-hook-fixtures
test-prompt-preflight-hook-fixtures:
	node ./scripts/test-prompt-preflight-hook-fixtures.mjs

test-capability-fixtures:
	./scripts/test-capability-fixtures.sh

test-agent-manifest-fixtures:
	node ./scripts/test-agent-manifest-fixtures.mjs

test-git-rules-contract:
	node ./scripts/test-git-rules-contract.mjs

test-rules-snapshot-approval:
	node ./scripts/test-rules-snapshot-approval.mjs

test-git-identity-guard:
	node ./scripts/test-git-identity-guard.mjs
	node ./scripts/test-git-identity-runtime-guard.mjs
	node ./scripts/test-git-identity-native-hooks.mjs

test-model-policy:
	node ./scripts/test-model-policy.mjs

# RPL-142: 작성·검수 Agent 모델 가드(PreToolUse) 시험. 가짜 정책 fixture와 임시 HOME만 쓴다.
test-agent-model-guard:
	node ./scripts/test-agent-model-guard.mjs

.PHONY: test-readonly-agent-bash-guard
test-readonly-agent-bash-guard:
	node ./scripts/test-readonly-agent-bash-guard.mjs

# 원격 하네스 2단계 로컬 MCP 뼈대. server/ 의존성 설치(npm ci)가 필요하다.
.PHONY: test-remote-harness-server
test-remote-harness-server:
	cd server && npm ci
	cd server && npm test
	node ./scripts/ci/check-server-boundary.mjs

test-result-fixtures:
	./scripts/test-result-fixtures.sh

test-truthfulness-fixtures:
	./scripts/test-truthfulness-fixtures.sh

test-jira-ticket-fixtures:
	./scripts/test-jira-ticket-fixtures.sh
	node ./scripts/test-jira-ticket-task83-path.mjs
	node ./scripts/test-jira-ticket-epic-target-create.mjs
	node ./scripts/test-jira-ticket-web-variant.mjs
	node ./scripts/test-jira-ticket-create-jira-default.mjs
	node ./scripts/test-jira-ticket-unknown-default.mjs

test-jira-tracking-guard:
	node ./scripts/test-jira-tracking-guard.mjs
	node ./scripts/test-jira-tracking-pre-push.mjs
	node ./scripts/test-jira-tracking-unknown-owner.mjs
	node ./scripts/test-jira-first-development-intent.mjs

test-jira-work-fixtures:
	./scripts/test-jira-work-fixtures.sh

test-git-work-preflight-fixtures:
	./scripts/test-git-work-preflight-fixtures.sh

test-user-local-state-fixtures:
	node ./scripts/test-user-local-state-fixtures.mjs

test-automation-candidate-intent-fixtures:
	node ./scripts/test-automation-candidate-intent-fixtures.mjs

test-install-fixtures:
	./scripts/test-install-fixtures.sh

test-install-fixtures-sigpipe:
	./scripts/test-install-fixtures-sigpipe.sh

test-one-command-install-fixtures:
	./scripts/test-one-command-install-fixtures.sh

test-dev-main-flow-install-fixtures:
	./scripts/test-install-fixtures.sh --dev-main-flow-only

test-context-checkpoint-codex-fixtures:
	node ./scripts/test-context-checkpoint-codex-fixtures.mjs

test-session-start-auto-update-fixtures:
	node ./scripts/test-session-start-auto-update-fixtures.mjs
	node ./scripts/test-auto-update-entry-swap.mjs
	node ./scripts/test-auto-update-channel.mjs

test-cloud-install-wiring:
	node ./scripts/test-cloud-install-wiring.mjs

test-context-checkpoint-fixtures:
	node ./scripts/test-context-checkpoint-fixtures.mjs
	node ./scripts/test-context-checkpoint-codex-fixtures.mjs

test-pending-handoff-core-fixtures:
	node ./scripts/test-pending-handoff-core-fixtures.mjs

test-pending-handoff-identity-fixtures:
	node ./scripts/test-pending-handoff-identity-fixtures.mjs

test-pending-handoff-secret-provider-fixtures:
	node ./scripts/test-pending-handoff-secret-provider-fixtures.mjs

test-pending-handoff-identity-composition-fixtures:
	node ./scripts/test-pending-handoff-identity-composition-fixtures.mjs

test-pending-handoff-candidate-fixtures:
	node ./scripts/test-pending-handoff-candidate-fixtures.mjs

test-pending-handoff-store-fixtures:
	node ./scripts/test-pending-handoff-store-fixtures.mjs

test-pending-handoff-integrity-fixtures:
	node ./scripts/test-pending-handoff-integrity-fixtures.mjs

test-pending-handoff-revision-cas-fixtures:
	node ./scripts/test-pending-handoff-revision-cas-fixtures.mjs

test-pending-handoff-claim-lease-fixtures:
	node ./scripts/test-pending-handoff-claim-lease-fixtures.mjs

test-pending-handoff-delivery-consumption-fixtures:
	node ./scripts/test-pending-handoff-delivery-consumption-fixtures.mjs

test-pending-handoff-session-resolution-fixtures:
	node ./scripts/test-pending-handoff-session-resolution-fixtures.mjs

test-pending-handoff-manual-resume-fixtures:
	node ./scripts/test-pending-handoff-manual-resume-fixtures.mjs

test-pending-handoff-codex-runtime-adapter-fixtures:
	node ./scripts/test-pending-handoff-codex-runtime-adapter-fixtures.mjs

test-pending-handoff-claude-runtime-adapter-fixtures:
	node ./scripts/test-pending-handoff-claude-runtime-adapter-fixtures.mjs

test-pending-handoff-manual-resume-runtime-composition-fixtures:
	node ./scripts/test-pending-handoff-manual-resume-runtime-composition-fixtures.mjs

test-pending-handoff-manual-resume-attempt-outcome-fixtures:
	node ./scripts/test-pending-handoff-manual-resume-attempt-outcome-fixtures.mjs

test-pending-handoff-manual-resume-attempt-outcome-store-adapter-fixtures:
	node ./scripts/test-pending-handoff-manual-resume-attempt-outcome-store-adapter-fixtures.mjs

test-portfolio-briefing-fixtures:
	node ./scripts/test-portfolio-briefing-snapshot.mjs

test-portfolio-briefing-mcp-adapter-fixtures:
	node ./scripts/test-portfolio-briefing-mcp-adapter.mjs

test-v1-fixtures: test-install-fixtures test-user-local-state-fixtures test-completion-notify-fixtures test-routing-fixtures test-work-start-fixtures test-notice-fixtures test-capability-fixtures test-result-fixtures test-truthfulness-fixtures test-portfolio-briefing-fixtures test-portfolio-briefing-mcp-adapter-fixtures

test-v1x-fixtures: \
	test-v1-fixtures \
	test-one-command-install-fixtures \
	test-agent-manifest-fixtures \
	test-context-checkpoint-fixtures \
	test-session-start-auto-update-fixtures \
	test-pending-handoff-core-fixtures \
	test-pending-handoff-identity-fixtures \
	test-pending-handoff-secret-provider-fixtures \
	test-pending-handoff-identity-composition-fixtures \
	test-pending-handoff-candidate-fixtures \
	test-pending-handoff-store-fixtures \
	test-pending-handoff-integrity-fixtures \
	test-pending-handoff-revision-cas-fixtures \
	test-pending-handoff-claim-lease-fixtures \
	test-pending-handoff-delivery-consumption-fixtures \
	test-pending-handoff-session-resolution-fixtures \
	test-pending-handoff-manual-resume-fixtures \
	test-pending-handoff-codex-runtime-adapter-fixtures \
	test-pending-handoff-claude-runtime-adapter-fixtures \
	test-pending-handoff-manual-resume-attempt-outcome-fixtures \
	test-pending-handoff-manual-resume-attempt-outcome-store-adapter-fixtures \
	test-pending-handoff-manual-resume-runtime-composition-fixtures

install: install-shared
	@if [ "$(ENABLE_COMPLETION_NOTIFY)" = "1" ]; then ENABLE_COMPLETION_NOTIFY=1 $(PYTHON) ./scripts/completion-notify.py install --yes; else printf '%s\n' 'completion notify: skipped (explicit ENABLE_COMPLETION_NOTIFY=1 required)'; fi

# RPL-502: record-managed-head 는 Cloud detached 체크아웃만 자동 갱신 대상으로 기록한다(그 밖에는 아무것도 쓰지 않음).
# Cloud 세션에서만 승인된 모델 정책을 설치한다. 스크립트는 건너뛸 때도 0으로 끝나 세션 시작을 막지 않는다.
install-shared: instructions
	./setup.sh --install-shared
	node ./scripts/lib/session-start-auto-update.mjs record-managed-head || true
	@if [ "$$CLAUDE_CODE_REMOTE" = "true" ]; then ./scripts/cloud-setup-model-policy.sh; else echo 'model policy install: skipped (not a Cloud session)'; fi

install-completion-notify:
	@if [ "$(ENABLE_COMPLETION_NOTIFY)" = "1" ]; then ENABLE_COMPLETION_NOTIFY=1 $(PYTHON) ./scripts/completion-notify.py install --yes; else printf '%s\n' 'completion notify: consent required; rerun with ENABLE_COMPLETION_NOTIFY=1' >&2; exit 2; fi

completion-notify-status:
	$(PYTHON) ./scripts/completion-notify.py status

test-completion-notify:
	$(PYTHON) ./scripts/completion-notify.py test

doctor-completion-notify:
	$(PYTHON) ./scripts/completion-notify.py doctor

uninstall-completion-notify:
	$(PYTHON) ./scripts/completion-notify.py uninstall

test-completion-notify-fixtures:
	PYTHON="$(PYTHON)" ./scripts/test-completion-notify-fixtures.sh

init-profile:
	@if [ -z "$(PROFILE)" ]; then echo "usage: make init-profile PROFILE=<name>" >&2; exit 2; fi
	./setup.sh --init-profile --profile "$(PROFILE)"

install-profile:
	@if [ -z "$(PROFILE)" ]; then echo "usage: make install-profile PROFILE=<name>" >&2; exit 2; fi
	./setup.sh --install-profile --profile "$(PROFILE)"

update:
	git pull
	$(MAKE) install-shared
.PHONY: test-cross-runtime-codex-exec
test-cross-runtime-codex-exec:
	node ./scripts/test-cross-runtime-codex-exec.mjs
.PHONY: test-cross-runtime-codex-runner
test-cross-runtime-codex-runner:
	node ./scripts/test-cross-runtime-codex-runner.mjs
.PHONY: test-cross-runtime-codex-writer
test-cross-runtime-codex-writer:
	node ./scripts/test-cross-runtime-codex-writer.mjs
.PHONY: test-f4-auto-continue
test-f4-auto-continue:
	node ./scripts/test-f4-auto-continue.mjs

.PHONY: test-f4-status
test-f4-status:
	node ./scripts/test-f4-status.mjs

.PHONY: test-f4-source-observer
test-f4-source-observer:
	node ./scripts/test-f4-source-observer.mjs

.PHONY: test-f4-approval-gate
test-f4-approval-gate:
	node ./scripts/test-f4-approval-gate.mjs

.PHONY: install-owner-skills doctor-owner-skills test-owner-skills-fixtures test-f4-app-server-completion
test-f4-app-server-completion:
	node ./scripts/test-f4-app-server-completion.mjs
