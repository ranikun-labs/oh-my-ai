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
- 구현: `scripts/lib/readonly-agent-bash-guard.mjs`. 진입점은 `scripts/oh-my-ai.mjs`의 Claude PreToolUse 훅(Agent 모델 가드 다음, 병합 경계 가드 전)이다. 통과면 아무것도 내지 않고, 거부면 deny만 낸다. allow는 내지 않는다.
- 판정: 따옴표 밖의 연결자(`|`, `&&`, `;`)로 나눠 각 명령을 판정한다. 치환·백그라운드·glob·브레이스·서브셸·대입 접두어·예약어·줄바꿈은 거부한다. 리디렉션은 `2>&1`, `2>/dev/null`, `>/dev/null`만 허용한다. 명령 이름은 bare 이름만 허용한다. `cd`는 목록에 없다(명령마다 훅 입력 cwd 기준).
- 허용 목록(옵션까지 목록으로 본다, 모르는 옵션은 거부): git 조회(show·diff·log·status·rev-parse·ls-tree·ls-files·grep·merge-base·cat-file·blame·rev-list·branch 목록·tag 목록·worktree list·remote 목록·check-ignore·range-diff·설정된 remote 이름의 ls-remote), gh 읽기(`gh api` GET, `gh pr view`·`checks`, `gh run view`·`list`), 파일 읽기 명령(cat·head·tail·wc·ls·cmp·basename·dirname·pwd·printf·date·jq·sort·grep·rg·sed -n·find(실행·삭제 옵션 없이)·test -f/-d/-e·echo), `node --version`, `node --check <파일>`.
- 제외(목록에 없음): clone, checkout, fetch, merge-tree(인자 두 개면 쓰기가 기본이므로 전부 제외), 시험·스크립트 실행(`node`·`bash`·`python3`), `diff`·`stat`·`file`·`nl`·`cut`·`uniq`·`sha256sum`·`realpath`(판정이 애매해 뺌, 파일 비교는 `git diff`와 `cmp`로 한다), `git diff --no-index`, `cd`. 상태를 바꾸는 명령과 코드를 실행하는 명령이 목록에 없으므로, 한 줄에 이어 쓴 명령도 판정 시점과 실행 시점의 상태가 같다.
- 저장소: 대상 폴더(`-C` 또는 훅 입력 cwd)의 realpath에 `.git`이 직접 있어야 저장소다. 위로 올라가며 찾지 않는다. `.git`이 심볼릭 링크면 거부한다. `.git` 파일(worktree)이면 가리키는 폴더와 commondir까지 해석하고, 그 설정을 함께 검사한다. HEAD가 심볼릭 링크면 거부한다. 임시 폴더 안의 저장소는 거부한다.
- 저장소 설정: 설정 파일은 git을 띄우지 않고 텍스트로만 읽는다. 해석할 수 없는 줄, 머리글과 같은 줄의 항목, 줄 이어 쓰기, include 류, 실행형 항목(명령·프로그램·도우미·드라이버·외부 도구·주소 바꿈·별칭 등)이 하나라도 있으면 그 저장소를 거부한다. 설정에 적힌 명령은 실행하지 않는다.
- git 위치 인자: 경로로 풀리는 인자는 정규화한 뒤 저장소 밖이면 거부한다(`..`, 절대 경로, 저장소 밖을 가리키는 심볼릭 링크 포함). `rev:path`의 path 쪽도 같은 규칙을 따른다. `.git` 안의 경로는 거부한다.
- 읽기 경로: realpath로 풀어 판정한다. 허용 범위는 임시 폴더 안, 또는 `.git`이 직접 있는 저장소 안(홈 폴더 자체가 저장소이면 제외)이다. `/dev`는 `/dev/null`만, `/proc`·`/sys`는 전부 거부한다. 저장소 안 심볼릭 링크가 밖을 가리키면 거부한다. `-R`·`-L`·`--follow`는 거부한다.
- 재귀 읽기(rg, grep -r, find): 대상 안에 비밀 후보 이름의 파일이 있으면 거부한다. grep -r과 find는 대상 아래에 `.git`이 있으면 거부한다(`.git`을 읽지 않는다). rg도 대상 아래(기본 대상이면 현재 폴더 아래)에 `.git`이 있으면 거부한다. -g 패턴과 `.ignore` 같은 무시 파일이 있어도 `.git`을 출력하지 않는다는 보장으로 쓰지 않는다. 비밀 후보 검사는 rg가 볼 수 있는 모든 파일(숨김·무시 포함)을 기준으로 한다. 거부 안내는 `git grep`이나 하위 폴더 지정을 권한다. `.git` 아래 직접 읽기는 HEAD 파일만 허용한다.
- 비밀: 토큰·정책·환경 변수·인증 노출 경로를 거부한다. 비밀 후보 이름은 경로의 모든 구간에서 검사한다. `env`, `printenv`, `gh auth`, `.env*`, `.npmrc`, `.netrc`, `.git-credentials`, `.pypirc`, `id_*` 키, `*.pem`·`*.key`·`*.p12`, `~/.config/gh`, `~/.config/oh-my-ai/model-policy.json`, `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.docker/config.json`, `.ssh`·`.gnupg`·`.aws` 계열, `.git` 안 경로, `rev:.env` 형태의 git 인자.
- git 전역 옵션: `-C`는 한 번만, 절대 경로로만 받는다(붙임 형태와 하위 명령 뒤의 `-C`는 거부).
- git 위치 인자는 명령별 모드로 본다. 리비전 인자는 `/`·`~`·`.`로 시작하거나 `..` 경로 구간이 있으면 거부한다(범위 표기 A..B, A...B는 허용). 경로 인자는 `--` 뒤에서 받고(경로 전용 명령 ls-files·status·blame·check-ignore는 앞에서도 받고, ls-tree는 첫 인자(트리 리비전) 뒤의 인자를 앞에서 받는다), 정규화와 realpath가 저장소 안일 때만 허용한다. 절대 경로는 어느 위치에서도 거부한다. `.`·`..` 구간과 `~`로 시작하는 경로는 거부하고, `.github`·`.claude` 같은 이름은 허용한다. `rev:path`는 앞부분이 리비전 문자 규칙이고 뒷부분이 상대 경로일 때만 허용한다. git grep은 `-e`가 없으면 첫 인자를 패턴으로 보고 경로 규칙에서 뺀다.
- 여러 파일을 받는 읽기 명령(cat·head·tail·wc·cmp·sort·jq·sed 등)은 폴더 인자를 거부한다(일반 파일과 /dev/null만). `ls`는 폴더를 받는다.
- 명령 길이: 16KB 초과는 판정 없이 거부한다.
- 거부 메시지: 막힌 명령 이름, 사유, 허용 대안 한 줄, "우회하지 말고 확인하지 못함(UNKNOWN/BLOCKED)으로 보고"만 쓴다. 명령 전문과 비밀은 쓰지 않는다. 이 거부 문구는 가드 코드의 문자열이며, 시험이 필요한 검수자의 절차는 아래 시험 항목처럼 실행 요청을 먼저 Main에 돌려주는 것이다.
- 시험·재현 실행 불가: 두 역할은 시험이나 스크립트를 실행하지 못한다. 시험이 필요하면 검수자는 실행 요청을 Main에 돌려주고, Main이 1회 실행한 원출력과 종료 코드로 최종 판정한다. 실행할 수 없을 때만 UNKNOWN 또는 BLOCKED로 보고한다. CI(`scripts/ci/run-all-tests.mjs`가 `scripts/test-*` 패턴을 자동으로 찾는다)와 Writer 기록은 보조 근거다.
- 한계: 사용자가 설치한 전역 git 설정(~/.gitconfig)과 RIPGREP_CONFIG_PATH는 보지 않는다. Main이 다른 종류의 Agent에게 맡긴 조회, Codex, 내장 조사 Agent, 가드 설치 전 세션은 대상이 아니다. 재귀 읽기는 대상 아래 `.git`이 있으면 거부하므로 `.git` 안 내용을 읽지 않는다(추적 파일 검색은 `git grep`을 쓴다). git 조회는 상태 파일 갱신(index 등)을 할 수 있다. 비밀 이름 규칙 밖의 추적 파일 내용은 막지 못한다.
- 시험: `make test-readonly-agent-bash-guard` (`scripts/test-readonly-agent-bash-guard.mjs`, 시험 저장소는 `/var/tmp` 아래에 만든다).

## Current evidence and remaining gate

Run `make test-agent-manifest-fixtures` and `node --check` for the 3 script files. These tests use synthetic adapter capability objects and an intentionally fake positive verifier; **67/67 fixtures do not prove real Codex/ChatGPT setting control**.

`preflightDispatch` returns `CAPABILITY_BLOCKED` for coordinator in every case. For research it returns READY only when the authority conditions above hold (RPL-482, Owner decision 2026-12-17). The model policy's `roles.research` still grants only a model/effort/mode selection. It never grants dispatch alone: research also needs the scope, ref, target, and definition checks. Coordinator's target/authority contract is still unapproved and remains blocked.

The repository's current V1 CLI/work-start flow does **not** itself spawn independent subagents. **Dispatch integration remains NOT_IMPLEMENTED** until a real controllable/verifiable Runtime Adapter entry point exists and the Guard is invoked before *every* agent creation path. Unknown effective model/reasoning/Fast or unsupported reviewer isolation => **do not auto-dispatch the Reviewer**; hand off fixed Base/HEAD to a separately controlled, verified Standard session. Actual Writer→Reviewer E2E and independent PR review are **NOT_RUN** for this Draft.

No automatic Jira status transition, Git Merge, global installation, private configuration publication, or production change is authorized by this document.
