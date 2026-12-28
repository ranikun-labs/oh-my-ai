# Agent Manifest & Dispatch Evidence Contract (RPL-116)

> **Status:** Draft PR candidate, **standalone guard only**. Not wired to a Codex/Claude agent-spawn API, not installed, not a proven Runtime E2E. Private model policy and credentials stay outside this public repository.

## Problem and boundary

A parent Writer's requested model, reasoning effort, or Fast mode must not silently carry into an independent Reviewer. Free-text prompt instructions are not reliable proof of effective runtime settings. New, temporary, and research agents require the same explicit manifest preflight. This public module supplies deterministic checks; **the caller/adapter must enforce them at every actual dispatch boundary**.

- `scripts/lib/agent-manifest-guard.mjs`: pure `validateAgentManifest`, `preflightDispatch`, `verifyDispatchEvidence`.
- `scripts/validate-agent-manifest.mjs`: JSON **shape-only** CLI. Exit 0 means a well-formed manifest, **not approved/supported/dispatched**.
- `scripts/test-agent-manifest-fixtures.mjs`: 67 synthetic `FX-AGM-*` cases (RPL-482 research authority: 070 and 087 allowed, 071–095 denials). Positive callback stubs are **not real runtime attestations**.
- `make test-agent-manifest-fixtures`: run just these fixtures. Existing `FX-CAP-*` checks cover **static** runtime declarations and are intentionally separate.
- Optional model-policy gate: `preflightDispatch(manifest, capability, { modelPolicy, modelPolicyEnv, requireModelPolicy, runtimeModelCapabilities })`. Inactive by default. `modelPolicy` takes a policy object the trusted caller already loaded. `modelPolicyEnv` makes the guard read only the execution location via `loadExecutionPolicy` (drafts blocked as `POLICY_NOT_APPROVED`). No separate loader exists. The gate applies to writer, reviewer, and research manifests. Coordinator is blocked before this gate. A model-policy pass (including `roles.research`) never grants dispatch by itself; research also needs the RPL-482 authority conditions. Details in `docs/contracts/model-policy.md`.
- `compareEffective({ requested, effective })`: MATCH / MISMATCH / UNKNOWN for model, effort, mode. UNKNOWN is reported as `UNVERIFIED_CONFIG`, never as a match.

## Manifest input (public generic role contract)

```json
{
  "agent_id": "writer-a",
  "role": "writer",
  "task": "Implement the approved bounded change",
  "permissions": "scoped-write",
  "requested": { "model": "example-model", "reasoning": "high", "fast": true },
  "runtime": { "id": "example-runtime" },
  "authorization": {
    "status": "approved",
    "scope": "approved bounded change",
    "evidence_ref": "owner-approved-scope-reference"
  },
  "target": {
    "repo": "example/example-repository",
    "branch": "feature/approved-scope",
    "primary_jira": "EXAMPLE-123"
  }
}
```

A research manifest (RPL-482 Role Target/Authority contract) is allowed only when all of these hold. Any miss returns `CAPABILITY_BLOCKED` with the unmet reasons:

- `permissions` is `read-only`, and `authorization.scope` is exactly `read-only`.
- `authorization.evidence_ref` is the Owner-approved Jira key of the dispatch order (`RPL-<number>`). The field name stays `evidence_ref` (existing contract field), not `ref`.
- `target` has `repo` (`owner/name`) and `read_paths` (non-empty list of relative paths, no absolute path, no `..` segment). No `branch` or `primary_jira` is needed, because a read-only agent does not write to a branch.
- `agent_definition` names a `research-*` agent. Its `.claude/agents/<name>.md` frontmatter is parsed strictly and fails closed: only the keys `name`, `description`, `model`, `effort`, `tools`, `disallowedTools`, `color` are allowed; each key appears once; `tools` is a single line whose list is non-empty and only `Read`, `Grep`, `Glob`, `WebSearch`, `WebFetch`. An indented continuation line, a duplicate key, an unknown key (for example `hooks`, `mcpServers`, `permissionMode`), a missing file, or malformed frontmatter blocks.
- `target.repo`, `target.read_paths` entries, `agent_definition`, and `evidence_ref` must be strings. Arrays or other types are rejected, not coerced.
- Check scope: the definition checked is the oh-my-ai canonical definition. Whether the runtime resolves a spawned agent to that same file is confirmed in Slice 4.
- A model-policy source is supplied (`modelPolicy`, `modelPolicyEnv`, or `requireModelPolicy: true`). This is stricter than the three Owner conditions: research never gets a model permission without a policy check (fail-closed).

Shape errors still come first: an empty or missing `authorization.scope` fails `validateAgentManifest` with `F4_PROMPT_INVALID`, before the research gate runs. Coordinator stays `CAPABILITY_BLOCKED` regardless of inputs.

Runtime enforcement of the read-only tool list (the adapter must actually restrict tools at spawn) is Slice 4 and is NOT_IMPLEMENTED here. The guard only checks the declared definition.

A Reviewer needs `read-only` permission, fixed 40-hex `target.base_sha` and `target.head_sha`, and a distinct `reviewing_agent_id` (Writer being reviewed). The reviewed Base/HEAD must be inside the runtime-verified attestation; caller-supplied `observation.reviewed` is not trusted. The requester must provide an actual valid model/reasoning/Fast setting; public source **must not** hard-code a particular person's preferred model. A text `authorization.evidence_ref` or `authorization.status=approved` is only a claim: the caller must check its authority against the real permission system before dispatch.

Writer manifests require `target.repo`, `target.branch`, and `target.primary_jira`. The current requested reasoning allowlist is `low`, `medium`, `high`, and `max`; `xhigh` and `ultra` are rejected until runtime-specific semantics are defined, with no automatic mapping.

## Fail-closed outcomes

| Code | Meaning |
| --- | --- |
| `F4_PROMPT_INVALID` | Required Agent Manifest field, role, permission, or fixed HEAD is missing/invalid |
| `APPROVAL_BLOCKED` | Manifest lacks approved scope claim |
| `CAPABILITY_BLOCKED` | Verified runtime model/reasoning/Fast override or reviewer isolation support unavailable, or the coordinator Target and Authority contract is unapproved, or a research authority condition is unmet (scope, Jira ref, target, read-only definition, model policy) |
| `READY_TO_DISPATCH` | Eligible for an adapter to **attempt** dispatch, not an agent-creation or settings proof |
| `NOT_RUN`, `ROUTING_UNVERIFIED` | No actual dispatch or trusted attestation |
| `SETTING_MISMATCH` | Effective model/reasoning/Fast differs from requested; no silent fallback |
| `REVIEW_UNVERIFIED` | Reviewer independent context or fixed Base/HEAD cannot be established |
| `SETTINGS_VERIFIED` | Only possible with an **actually trusted adapter**; still `review_acceptance=NOT_EVALUATED` |

## 읽기 전용 Agent Bash 가드 (RPL-160)

- 대상: 역할 이름 `ops-runner`, `independent-reviewer`인 Agent가 보낸 Bash 호출(PreToolUse 입력의 agent_type). 이름 비교는 `subagentRoleOf`와 같은 정규화를 쓴다(콜론 마지막 구간, 대소문자·구분자 무시). 다른 Agent·Main·작성 Agent·agent_type 없는 호출은 통과한다.
- 구현: `scripts/lib/readonly-agent-bash-guard.mjs`. 진입점은 `scripts/oh-my-ai.mjs`의 Claude PreToolUse 훅(Agent 모델 가드 다음, 병합 경계 가드 전)이다. 허용이면 아무것도 내지 않고 거부면 deny만 낸다. allow는 내지 않는다.
- 판정: 따옴표 밖의 연결자(`|`, `&&`, `;`)로 나눠 각 명령을 판정한다. 치환·백그라운드·glob·브레이스·서브셸·대입 접두어·예약어·줄바꿈은 거부한다. 리디렉션은 `2>&1`, `2>/dev/null`, `>/dev/null`만 허용한다. 명령 이름은 bare 이름만 허용한다(절대 경로·`command`·`env` 접두어는 거부).
- 허용 목록(옵션까지 목록으로 본다, 모르는 옵션은 거부): git 조회(show·diff·log·status·rev-parse·ls-tree·ls-files·ls-remote·grep·merge-base·cat-file·blame·rev-list·branch 목록·worktree list·remote -v·이름 있는 remote의 fetch·merge-tree), 임시 폴더 안으로 가는 clone(원본은 임시 폴더 밖 로컬 저장소의 최상위 절대 경로만, 원격 URL 거부)과 그 안의 `checkout --detach <SHA>`(정상 `.git` 폴더인 임시 clone만), gh api GET(`decideGhApiRead` 재사용), gh pr view·pr checks·run view·run list, 파일 읽기 명령(cat·head·tail·wc·ls·stat·file·nl·cut·tr·uniq·diff·cmp·sha256sum·basename·dirname·realpath·pwd·echo·printf·true·date(+형식만)·jq(env와 달러 기호 거부)·sort·grep·rg·sed -n(주소+p)·find(exec·삭제·출력 파일 옵션 거부)), `scripts/test-*.mjs`·`.sh`와 `scripts/(validate|test)-*.py`를 `node`·`bash`·`python3 -I`로 실행하는 것은 다음 조건을 모두 맞출 때만 허용한다: 시험 파일이 추적되고 내용이 HEAD와 같다, 작업 폴더가 깨끗하다(추적 안 된 파일 포함), HEAD가 훅 입력 cwd 저장소의 origin/dev·origin/master·origin/main 중 하나의 조상이다. PR HEAD 코드는 이 조건에서 빠진다. `node --check <파일>`과 `node --version`은 허용한다.
- 읽기 경로: realpath로 풀어 판정한다. 허용 범위는 임시 폴더 또는 정상 `.git`을 가진 저장소 안이다(홈 폴더 자체가 저장소이면 제외). 저장소 안 심볼릭 링크가 밖을 가리키면 거부하고, `/dev`는 `/dev/null`만, `/proc`·`/sys`는 전부 거부한다. 재귀 읽기(grep -r, rg, diff -r, find)는 대상 안에 비밀 후보가 있으면 거부하고, `-R`·`-L`·`--follow`는 거부한다.
- 비밀: 토큰·정책·환경 변수·인증 노출 경로를 거부한다. `env`, `printenv`, `gh auth`, `.env*`, `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`, `id_*` 키, `*.pem`, `~/.config/gh`, `~/.config/oh-my-ai/model-policy.json`, `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.docker/config.json`, `.ssh`·`.gnupg`·`.aws` 계열과 `rev:.env` 형태의 git 인자.
- 저장소 설정: 가드의 git 호출은 `safe.bareRepository=explicit`, `core.fsmonitor=false`, hook 경로 끔, pager 끔과 GIT_* 환경 정리를 쓰고, 저장소 설정은 git을 띄우지 않고 텍스트로 읽는다. 실행형 설정(fsmonitor·pager·hooksPath·외부 diff·필터·alias·include·remote의 uploadpack 등)이 있으면 그 저장소를 거부한다. `.git` 없이 HEAD·objects·refs만 있는 폴더(bare 모양)는 거부한다.
- 명령 길이: 16KB 초과는 판정 없이 거부한다.
- cd: 파이프 밖에서 `&&` 또는 단독으로만 허용하고, 대상이 실제 디렉터리여야 한다.
- 거부 메시지: 막힌 명령 이름, 사유, 허용 대안 한 줄, "우회하지 말고 확인하지 못함(UNKNOWN/BLOCKED)으로 보고"만 쓴다. 명령 전문과 비밀은 쓰지 않는다.
- 한계: 허용된 시험 파일 자체가 실행 중 쓰는 것, Main이 다른 종류의 Agent에게 맡긴 조회, Codex, 내장 조사 Agent, 가드 설치 전 세션은 막지 못한다. 추적된 파일 내용을 git로 읽는 것도 비밀 이름 규칙 밖이면 막지 못한다.
- 시험: `make test-readonly-agent-bash-guard` (`scripts/test-readonly-agent-bash-guard.mjs`).

## Current evidence and remaining gate

Run `make test-agent-manifest-fixtures` and `node --check` for the 3 script files. These tests use synthetic adapter capability objects and an intentionally fake positive verifier; **67/67 fixtures do not prove real Codex/ChatGPT setting control**.

`preflightDispatch` returns `CAPABILITY_BLOCKED` for coordinator in every case. For research it returns READY only when the authority conditions above hold (RPL-482, Owner decision 2026-12-17). The model policy's `roles.research` still grants only a model/effort/mode selection. It never grants dispatch alone: research also needs the scope, ref, target, and definition checks. Coordinator's target/authority contract is still unapproved and remains blocked.

The repository's current V1 CLI/work-start flow does **not** itself spawn independent subagents. **Dispatch integration remains NOT_IMPLEMENTED** until a real controllable/verifiable Runtime Adapter entry point exists and the Guard is invoked before *every* agent creation path. Unknown effective model/reasoning/Fast or unsupported reviewer isolation => **do not auto-dispatch the Reviewer**; hand off fixed Base/HEAD to a separately controlled, verified Standard session. Actual Writer→Reviewer E2E and independent PR review are **NOT_RUN** for this Draft.

No automatic Jira status transition, Git Merge, global installation, private configuration publication, or production change is authorized by this document.
