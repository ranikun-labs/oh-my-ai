# 런타임별 규칙 강제 범위 매트릭스 (RPL-534 AC4)

## 목적

하네스 규칙 7개가 런타임마다 **실제로 막히는지**, **문서 안내뿐인지**를 한 표에서 확인한다.
Owner와 AI가 "이 규칙은 기계가 막는가, 사람이 지켜야 하는가"를 같은 기준으로 보기 위한 표다.

## 칸 값 범례

| 값 | 뜻 |
|---|---|
| 강제 | 훅·가드·CLI가 실행 중 실제로 막는다. 강제 수단 칸에 `파일:줄 [기호]` 근거가 있다. |
| 서버 강제 | GitHub 규칙(ruleset)·필수 체크가 막는다. 어느 런타임에서 올려도 같은 결과다. |
| 안내 | 문서·스킬 지시뿐이다. 기계가 막지 않는다. |
| UNKNOWN | 이 작업에서 확인하지 못했다. 추정하지 않는다. |

## 인용 형식 (계약 테스트가 검사한다)

- 강제 수단 칸의 인용은 `파일:줄 [기호]` 형식이다. 줄 번호는 `526-549`, `19,224,235`처럼 쉼표와 범위를 쓸 수 있다.
- `[기호]`는 해당 줄 근처(±3줄)에 실제로 있어야 한다. 테스트는 파일 존재, 줄 범위, 기호 존재를 모두 본다.
- 인용 뒤의 괄호 설명은 사람이 읽는 주석이다. 테스트는 보지 않는다.

## 검증 수준 (각주)

- 이 표의 모든 칸은 **정적 분석**이다. 설정 파일과 소스 줄을 읽어 근거를 잡았다.
- 훅·CLI를 실제 실행해 차단을 관찰한 결과는 **런타임 관찰 NOT_RUN**이다. 이 작업에서는 실행하지 않았다.
- 서버 측 칸은 2026-12-17에 `gh api` GET으로 ruleset을 직접 읽어 확인했다. RPL-534 코멘트의 기록은 작업 브리프 인용이며 원문 재확인은 NOT_RUN이다.
- `protect-master-ref` ruleset은 활성 목록만 확인했고 세부 규칙은 NOT_RUN이다.

## 매트릭스

| 규칙 | 근거 Jira | Claude Code | Codex | ChatGPT(웹/앱, 하네스 훅 없음) | 강제 수단(파일:줄 [기호]) | 비고 |
|---|---|---|---|---|---|---|
| 1. 같은 원인 2회 반복 시 정지 (실패 장부·CRITICAL_REPORT) | RPL-534, RPL-543(App Server 장부) | 안내 | 강제 | 안내 | scripts/lib/f4-execution-capability.mjs:526-549 [decideTwoFailureStop] (같은 invariant_key 2회면 STOP) / scripts/cross-runtime-codex-run.mjs:184 [FAILURE_LEDGER_STOP] (러너가 실행 전 차단) / scripts/cross-runtime-codex-run.mjs:192 [STOP_DECISIONS] (STOP·CHECKPOINT → exit 2) | Codex 강제는 `cross-runtime-codex-run.mjs` 러너 경유 실행에만 해당한다. Claude 설정(.claude/settings.json, claude/settings.json)에는 이 판정을 부르는 훅이 없다. App Server 경로(RPL-543)는 NOT_RUN. |
| 2. 테스트 은폐 검사 (#486 테스트 계약 검사기) | #486 (Jira 키 UNKNOWN) | 서버 강제 | 서버 강제 | 서버 강제 | scripts/ci/check-test-contract-changes.mjs:450-454 [result.status === 'FAIL'] (FAIL이면 exit 1) / .github/workflows/baseline-all-tests.yml:42-47 [check-test-contract-changes.mjs] (PR 단계 실행) / .github/workflows/baseline-all-tests.yml:24 [All scripts/test-* on Node 22] (필수 체크 잡 이름) | PR 단계에서만 돈다(`if: pull_request`). 커밋 본문의 "테스트 계약 변경 근거" 자기 선언으로 우회 가능하다(check-test-contract-changes.mjs:220). 이 한계는 알려진 한계로 기록한다. 필수 체크 목록은 ruleset 28459557·29543779·29543771에서 확인했다. |
| 3. F4 시간 한도 Checkpoint | RPL-149(F4 역할 격리), RPL-534 사례 6, 시간 한도 자체 근거 UNKNOWN | 안내 | 강제 | 안내 | scripts/lib/cross-runtime-codex-runner.mjs:148 [setTimeout] (시간 한도 도달 시 프로세스 종료) / scripts/lib/cross-runtime-codex-runner.mjs:688-692 [isRecordableWriterOutcome] (시간 초과를 장부에 "시간 초과"로 기록) / scripts/cross-runtime-codex-run.mjs:196-201 [TIMEOUT_NEXT_ACTION] (exit 2 + CHECKPOINT_REQUIRED 보고) / scripts/prompt-preflight-hook.mjs:14-15,58 [시간 제한] (프롬프트에 시간 제한 문구가 없으면 경고만 한다) / scripts/lib/f4-execution-capability.mjs:611-626 [assessCheckpointResume] (재개 가능 여부 판정. 시간 한도 판정 아님) | Codex 칸의 강제는 CLI 실행 경로(`cross-runtime-codex-run.mjs`)의 Writer 실행에만 해당한다. 이 경로는 Writer 시간 초과 시 장부 기록·exit 2 (코드)다. Claude 세션 자체의 시간 한도는 여전히 안내다: 프롬프트 훅은 "차단하지 않는 안내"라고 명시한다(prompt-preflight-hook.mjs:58). 장부는 시간 초과 첫 1건을 차단하지 않는다(판정 ALLOW). 다음 실행을 막을지는 Owner 결정 대상이다. 장부 기록이 실패하면 시간 초과로 표시하지 않고 INDETERMINATE(exit 4)로 멈춘다. 실제 Codex 시간 초과 실행과 프롬프트 훅 연결 경로는 NOT_RUN. |
| 4. 병합 경계 가드 (RPL-401) | RPL-401 | 강제 | 안내 | 안내 | claude/settings.json:67 [hook claude PreToolUse] (Bash PreToolUse 등록. `$HOME/.local/bin/oh-my-ai`가 없으면 경계 판정 대신 입력에 `merge`(대소문자 무시)가 있는 호출과 읽지 못한 입력을 막고 나머지는 통과, RPL-629) / scripts/oh-my-ai.mjs:262 [evaluateMergeBoundaryGuard] (Claude PreToolUse에서 호출) / scripts/lib/merge-boundary-guard.mjs:524 [denyOutput] (deny 출력) / scripts/lib/merge-boundary-guard.mjs:621 [verifyMergeBoundary] (경계 판정 실패 시 deny) / scripts/pr-finish.mjs:148-151 [verifyBoundary] (pr-finish 병합 전 경계 검사) | Claude 등록은 `claude/settings.json`(설치용)에 있다. `.claude/settings.json`에는 이 가드가 없다(gh-merge-allow·push-guard만 등록). 실행 파일이 없을 때의 차단은 문자열 판정이라 변수·인코딩·따옴표 분할이나 별도 스크립트로 숨긴 병합은 놓칠 수 있고, `git merge`처럼 PR 병합이 아닌 호출도 막는다. `make install-shared`로 다시 설치하면 정상 판정으로 돌아온다. Codex: codex/hooks.json에 PreToolUse가 없어 Codex 훅으로는 막지 않는다. pr-finish 경유 병합은 경계 검사가 실패하면 병합하지 않는다(pr-finish.mjs:170, 240). `gh api` 직접 병합은 Codex 쪽에서 막지 않는다. 서버 측에는 이 가드가 없다(ruleset 28459557 승인 수 0). REQUIRED 판정은 가드·pr-finish 클라이언트 쪽에서만 한다. Owner 승인 병합이 꺼진 저장소에서 보호 경로 PR의 Claude 확인 창 조건과 동작은 `instructions/harness.md`를 따른다. 확인 창은 Claude 가드에만 있으며 pr-finish 경로는 확인 창 없이 거부한다. ChatGPT 웹 병합은 방식만 rebase로 제한된다. |
| 5. master/main 직접 push 차단 | RPL-185, RPL-264(dev 보호), RPL-534(ruleset) | 강제 | 서버 강제 | 서버 강제 | .claude/settings.json:25-45 [git push origin master] (deny 문자열) / .claude/settings.json:49-68 [push-guard-hook.mjs] (Bash PreToolUse 등록) / scripts/push-guard-hook.mjs:17-21 [permissionDecision] (deny 출력) / scripts/lib/push-guard.mjs:19,209,212,288 [PROTECTED_BRANCHES] (보호 브랜치 목록·차단) | Codex 로컬에는 훅이 없다. 원격 ruleset(protect-master·protect-dev·protect-main: deletion·non_fast_forward·pull_request, bypass 없음)만 적용된다. 훅은 한 줄 명령 기준이므로 스크립트 파일·alias 경유는 못 본다(push-guard.mjs:11 자체 한계 명시). |
| 6. Writer --role 검증 (RPL-542) | RPL-542 | 안내 | 강제 | 안내 | scripts/cross-runtime-codex-run.mjs:155 [modelPolicyRole] (--role → 정책 입력) / scripts/lib/model-policy.mjs:299-305 [ROLE_NOT_ALLOWED] (역할 없음·미허용 시 DENY) / scripts/lib/cross-runtime-codex-runner.mjs:206 [modelPolicyRole] (정책 판정에 role 전달) | 역할은 정책 입력일 뿐 권한을 주지 않는다(cross-runtime-codex-run.mjs:147 주석). Claude 쪽 agent-manifest 역할 검사(scripts/lib/agent-manifest-guard.mjs:11,26)는 훅에 연결되지 않고 검증 스크립트 수동 실행과 테스트에서만 쓰인다. |
| 7. 즉시 크리티컬 보고 | RPL-534 | 안내 | 강제 | 안내 | scripts/cross-runtime-codex-run.mjs:192-194 [criticalReport] (STOP·CHECKPOINT인 FAILED 실행 → exit 2 + criticalReport 생성) / scripts/failure-ledger.mjs:4 [CRITICAL_REPORT] (종료 코드 2 = CRITICAL_REPORT 출력) / scripts/lib/failure-ledger.mjs:597 [renderCriticalReport] (보고 본문 생성) | 크리티컬 보고는 승인 요청이 아니다(cross-runtime-codex-run.mjs:82·120·125). 보고를 Owner에게 전달하는 단계는 기계 강제가 아니라 안내다. 출시 차단(사례 5): 기록된 차단만 강제, 기록 안 된 차단은 안내만. 출시 차단 표식(`--release-blocker`)이 장부에 남은 대상만 장부 CLI와 F4 드라이버가 즉시 멈춘다. 표식을 달지 않은 차단은 기계가 알 수 없으므로 안내만이다. 드라이버 강제는 장부를 주입한 실행(`deps.failureLedger`)에서만 적용되며 CLI 실행 경로는 아직 장부를 연결하지 않는다(NOT_RUN). |

## 요약

- 기계가 실제로 막는 칸(강제): 규칙 1(Codex 러너 경유), 3(Codex 러너 경유 Writer 시간 초과), 4(Claude), 5(Claude), 6(Codex 러너), 7(Codex 러너).
- 서버가 막는 칸(서버 강제): 규칙 2(전 런타임), 5(Codex·ChatGPT 원격 기준).
- 안내만 있는 칸: 규칙 3(Claude·ChatGPT), 규칙 4(Codex·ChatGPT), 규칙 1·6·7의 Claude·ChatGPT 칸.
- 확인 못 한 칸(UNKNOWN): 없음. 규칙 3의 Codex 칸은 RPL-534 사례 6에서 코드 근거로 강제 칸으로 바꿨다(시간 초과 기록·exit 2는 CLI 경로만).
- 부분 강제: 규칙 4는 Claude 설치 환경과 pr-finish 경유에서만 막는다. `gh api` 직접 병합의 Codex 경로는 막지 않는다.
- Owner 결정 필요: 규칙 4의 서버 측 병합 경계 검사가 없다는 점. 필요하면 별도 티켓으로 올린다.

## 서버 측 근거 (2026-12-17 GET 확인)

| ruleset | 대상 | enforcement | bypass_actors | 필수 체크 | 병합 방식 |
|---|---|---|---|---|---|
| 28459557 protect-master | master (2026-12-17 당시 기본 브랜치. 2026-12-22 기준 기본 브랜치는 dev) | active | 없음 | validate-source, All scripts/test-* on Node 22 | rebase만 |
| 29543779 protect-dev | dev | active | 없음 | validate-source, All scripts/test-* on Node 22 | rebase만 |
| 29543771 protect-main | main | active | 없음 | validate-source, All scripts/test-* on Node 22 | merge만 |
| 29543776 protect-master-ref | master ref | active | 세부 NOT_RUN | 세부 NOT_RUN | 세부 NOT_RUN |

- 공통: required_approving_review_count 0 (승인 수 0). 승인은 서버 규칙으로 요구하지 않는다. 승인 검사는 하네스 스크립트 영역이다.
- 공통: `current_user_can_bypass`는 `never`로 응답했다.
