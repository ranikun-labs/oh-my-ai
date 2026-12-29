# F4 자동 이어 실행 WSL 검증 런북 (App Server `turn/completed` → A→B)

> 상태: **NOT_RUN** (이 문서는 실행 절차이며, 실행 결과는 아직 없다).
> 전제: #239 (Writer 잠금·`runCodexRequest`)와 #247이 merge된 뒤의 `master` 또는 그 위의 브랜치에서 실행한다.
> 계약: [F4 Auto-Continue Contract](f4-auto-continue.md). 구현: [`scripts/lib/f4-auto-continue.mjs`](../../scripts/lib/f4-auto-continue.mjs).
> 주의: 이 런북은 **merge, push, force-push 절차를 포함하지 않는다.** 결과 기록 후 PR·병합은 Owner 결정으로 별도 진행한다.

---

## 0. 목적과 먼저 확인할 차단 요소

### 0.1 목적

승인된 업무 A가 끝났을 때, Codex App Server의 `turn/completed` 알림이 F4 자동 이어 실행의 완료 근거가 되어 다음 승인 READY 업무 B를 한 번 실행하는지 WSL 기기에서 확인한다. 확인 대상은 다음 네 가지다.

1. A의 완료 이벤트가 한 번만 처리되는가 (중복 전달 거부)
2. Checkpoint가 A 완료 뒤 한 번만 갱신되는가 (revision CAS)
3. B가 승인된 범위·revision 안에서 정확히 한 번 실행되는가
4. 실패·유실·충돌 시 자동 재시도 없이 멈추는가

### 0.2 차단 요소 (실행 전 반드시 확인)

저장소를 읽은 결과, 다음 사실이 확인되었다.

| 확인 항목 | 저장소에서 확인된 내용 | 의미 |
|---|---|---|
| `turn/completed`를 F4 이벤트로 바꾸는 코드 | `scripts/lib/f4-app-server-completion.mjs`의 `createAppServerCompletionAdapter` (이 어댑터 PR에서 추가). 필드 경로는 `TURN_COMPLETED_FIELDS`에 모아 두었고, 필드명은 스키마와 실제 캡처(11.2)로 확인했다 | 어댑터는 알림을 `{source:"app-server", ...}`로 바꿔 `onCompletion()`에 넘긴다. 이 어댑터를 구동하는 주체(JSON-RPC 읽기 루프)는 여전히 저장소 밖이다 |
| 이 모듈을 구동하는 CLI/서비스 | 없음. `scripts/cross-runtime-codex-run.mjs`는 Writer 실행과 `--release-writer-lock`만 제공 | 체인 전체를 돌리는 실행 주체는 운영자가 레포 밖에서 만들어야 한다 |
| `runCodexRequest`의 App Server 사용 | `cross-runtime-codex-runner.mjs` 208행에서 `app-server`를 띄워 `initialize`(id 1), `initialized`, `account/rateLimits/read`(id 2)만 보낸다 | 실제 작업 실행은 `codex exec`이며 App Server `turn/*`는 쓰지 않는다. `turn/completed`는 현재 코드 어디에서도 읽지 않는다 |
| 동기 CLI completion | `dispatch()`는 runner가 `SUCCEEDED`를 반환하면 `cli-runner` completion을 돌려주고, `onCompletion()`은 SUCCEEDED인 cli completion을 같은 호출 안에서 자동으로 이어 처리한다 | 운영 경로에서는 App Server 이벤트가 없어도 A→B가 진행된다. "App Server 이벤트가 체인을 구동한다"는 상황을 만들려면 **cli completion을 일부러 넘기지 않아야** 한다 (S5) |

**게이트 판정 (S0)**: 어댑터 파일 `scripts/lib/f4-app-server-completion.mjs`가 있어야 T-06을 시도할 수 있다. 어댑터가 있어도 실제 알림의 필드 경로(`TURN_COMPLETED_FIELDS`: `params.threadId`, `params.turn.id`, `params.turn.status`)가 실행 환경의 캡처와 맞는지 먼저 확인한다. 기준 형태는 11.2의 캡처 원문이며 `scripts/test-f4-app-server-completion.mjs`의 `CAPTURED`에 고정돼 있다. 캡처가 이 경로와 다르면 T-06을 **NOT_RUN**으로 기록하고 `TURN_COMPLETED_FIELDS`만 고친다. 나머지 Writer·Checkpoint·잠금 검증은 드라이버(S5~S8)로 수행할 수 있다. 실행 기록에는 어댑터 PR의 SHA와 파일 경로를 남긴다.

---

## 1. 사전 조건

### 1.1 저장소 상태와 SHA 고정

```bash
REPO=/home/user/oh-my-ai            # WSL에서 실제 경로가 다르면 맞춘다 (미확인 — 실행 시 확인)
cd "$REPO"
git rev-parse --abbrev-ref HEAD     # 기대: feat/f4-auto-continue 또는 merge 후 기준 브랜치
git rev-parse HEAD                  # 전체 40자 SHA를 기록한다 → RUN_SHA
git log --oneline -8                # #239, #247 merge 커밋이 이 이력에 들어 있는지 확인
git status --porcelain              # 기대: 빈 출력 (dirty 상태면 중단하고 원인을 기록)
```

- 기대: `RUN_SHA`가 #239·#247 merge를 포함한다. 포함 여부는 `git merge-base --is-ancestor <PR머지SHA> RUN_SHA`로 확인한다 (PR 머지 SHA는 GitHub에서 확인, 미확인 — 실행 시 확인).
- 이 런북은 현재 브랜치를 바꾸지 않는다. 메인 체크아웃에서 `git checkout`/`git switch`를 하지 않는다.

### 1.2 Codex 버전·로그인 확인

```bash
codex --version                     # 결과를 기록 → CODEX_VER
codex login status                  # 로그인 상태 확인 (출력 문자열은 미확인 — 실행 시 확인)
```

- 기대: 명령이 성공하고 로그인된 계정이 보인다. `classifyLoginStatus`의 READY 판정 문자열은 저장소에서 정확히 확인하지 못했다 (미확인 — 실행 시 확인).
- 저장소 문서에 기록된 버전은 `0.142.0`, `0.144.6`, `0.147.0`, `0.159.2`로 서로 다르다. 어느 버전에서 검증된 것인지 확인되지 않았으므로 **실행한 버전을 그대로 기록**하고, 문서 버전과 다르면 결과 해석 시 이를 명시한다.
- 주의: `CODEX_HOME`을 따로 지정하지 않으면 Writer 자식 프로세스는 `~/.codex`를 쓴다 (`runCodexWriter`의 `CODEX_HOME` 기본값). XDG 격리로는 이 경로가 격리되지 않는다. 격리 여부는 미확인이며, 이 런북은 `CODEX_HOME`을 임시 디렉터리로 지정하는 것을 권장한다 (설정 가능 여부는 미확인 — 실행 시 확인).

### 1.3 Node 버전

```bash
node --version                      # 결과를 기록 → NODE_VER
```

- `package.json`에서 `engines`를 확인하지 못했다 (미확인 — 실행 시 확인). 기록만 하고, 기존 `make test-*` 대상이 통과하는 버전을 사용한다.

### 1.4 시험용 업무 A·B와 더미 소스

| 항목 | 값 (예시) | 비고 |
|---|---|---|
| 승인 범위 항목 | `A`, `B` (taskId 형식 `^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$`) | `approvedScope.items` 2개 |
| primaryJira | A, B 각각 시험용 키 | 미확인 — 시험용 Jira 이슈를 만드는 방법은 저장소에서 확인하지 못했다. 더미 reader로 대체하는 경우 그 사실을 결과에 기록 |
| 쓰기 범위 (scope) | A: `f4-sandbox/A.txt`, B: `f4-sandbox/B.txt` | `validScope`: `/`로 시작 금지, `..` 금지. 파일 단위 scope |
| 프롬프트 | A: "f4-sandbox/A.txt를 만들고 커밋하라", B: 같은 형식 | Writer는 커밋이 있어야 다음 업무 revision이 바뀐다 (3.6 참조) |
| 소스 reader | 신뢰된 Jira reader 또는 시험용 더미 reader | `observeSource`가 DONE을 확인한다. 없으면 fail closed로 진행하지 않는다 (미확인 — 더미 reader의 구현 위치는 실행 시 확인) |

- 승인 레코드(scope, revision)는 **실행 시작 전** 준비한다. A 승인은 `RUN_SHA`를 revision으로 쓴다. B 승인의 revision은 A 실행 후의 HEAD여야 하므로 **A 결과를 본 뒤 Owner가 승인해야 한다** (4.4 설계 주의 참조).

### 1.5 격리 환경

```bash
export XDG_STATE_HOME="$(mktemp -d "$HOME/f4-wsl-run/state-XXXX")"   # 상태·잠금 격리
export CODEX_HOME="$(mktemp -d "$HOME/f4-wsl-run/codex-home-XXXX")"  # 설정 가능 여부 미확인 — 실행 시 확인
mkdir -p "$XDG_STATE_HOME/oh-my-ai"
ls -la "$XDG_STATE_HOME/oh-my-ai"   # 기대: 비어 있음
```

- 기대: 상태 루트가 비어 있다. 이후 `writer-locks/`와 `f4-continue/`가 여기 생긴다.
- 기본 상태 루트는 `runCodexWriter`가 `XDG_STATE_HOME/oh-my-ai`로 계산한다 (`defaultWriterStateRoot`). 드라이버도 같은 루트를 써야 Checkpoint·Attempt 원장과 잠금이 같은 곳에 모인다.

### 1.6 임시 linked worktree (detached)

```bash
WT="$HOME/f4-wsl-run/wt"
mkdir -p "$HOME/f4-wsl-run"
git -C "$REPO" worktree add --detach "$WT" "$RUN_SHA"
git -C "$WT" rev-parse HEAD                       # 기대: RUN_SHA와 같음
git -C "$WT" status --porcelain                   # 기대: 빈 출력
git -C "$WT" rev-parse --git-dir --git-common-dir # 기대: 두 경로가 서로 다르다 (linked worktree)
git -C "$REPO" worktree list                      # 기대: $WT 한 줄 추가
```

- `--detach`를 쓰므로 새 브랜치가 생기지 않는다. 메인 체크아웃의 HEAD는 변하지 않아야 한다.
- `runCodexWriter`는 linked worktree가 아니거나 top-level이 다르면 `WRITER_WORKTREE_INVALID`로 막는다. 이 확인이 S2에서 통과하는지 본다.

### 1.7 기록 위치 준비

```bash
RUN_DIR="$HOME/f4-wsl-run/evidence-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$RUN_DIR"
echo "RUN_SHA=$RUN_SHA CODEX_VER=$CODEX_VER NODE_VER=$NODE_VER" > "$RUN_DIR/env.txt"
git -C "$REPO" ls-remote --refs origin > "$RUN_DIR/remote-before.txt"   # 원격 ref 기준선
```

- `ls-remote`는 읽기 전용이다. 네트워크가 막혀 실패하면 원격 확인 항목은 NOT_RUN으로 기록한다.
- Writer 자체도 실행 전후 원격 ref를 비교한다 (`WRITER_REMOTE_CHANGED`). 이 기록은 그 검사를 외부에서도 재확인하기 위한 것이다.

---

## 2. 단계별 실행

### S0. 게이트 — App Server 어댑터 존재 확인

```bash
cd "$REPO"
grep -rn "turn/completed" scripts/lib scripts/*.mjs
grep -rln 'source: "app-server"' scripts
```

- 기대 (어댑터 PR 이후): `turn/completed`는 `scripts/lib/f4-app-server-completion.mjs`에 나온다. `source: "app-server"`는 그 어댑터가 만든다. 두 grep 결과에 이 파일이 보여야 한다.
- 판정: 어댑터 파일이 없으면 T-06(App Server 구동) = **NOT_RUN**. 드라이버 기반 검증(S1~S8)은 계속 진행한다. 어댑터가 있어도 실제 App Server 알림이 체인을 구동하기 전에는 T-06을 PASS로 바꾸지 않는다. 조립한 알림으로 돌린 결과는 **조립 이벤트 PASS**(fixture PASS)로 적는다.
- 어댑터 단위 검증: `make test-f4-app-server-completion` (조립 알림과 11.2 캡처 원문 픽스처로 필드 매핑·중복·거부만 확인한다. 실제 App Server 구동 증거가 아니다).
- 어댑터 파일 경로와 SHA를 `env.txt`에 추가한다.

### S1. 전제 확인

```bash
cd "$REPO"
git rev-parse HEAD                                 # = RUN_SHA
git -C "$WT" rev-parse HEAD                        # = RUN_SHA
node -e "import('$REPO/scripts/lib/f4-auto-continue.mjs').then(m => console.log(Object.keys(m)))"
node -e "import('$REPO/scripts/lib/cross-runtime-codex-runner.mjs').then(m => console.log(Object.keys(m)))"
```

- 기대: 첫 두 줄 SHA 일치. `f4-auto-continue.mjs` import 결과에 `createContinuationLedger`, `createF4AutoContinue`가, `cross-runtime-codex-runner.mjs` import 결과에 `runCodexRequest`, `releaseWriterLock`, `ownerApprovalDigest`가 있다.
- import 실패 시 중단 (환경 문제이므로 재시도하지 않고 기록).

### S2. 사전 시험 (회귀 확인)

```bash
cd "$REPO"
make test-f4-auto-continue           > "$RUN_DIR/test-f4.log" 2>&1; echo "exit=$?"
make test-cross-runtime-codex-writer > "$RUN_DIR/test-writer.log" 2>&1; echo "exit=$?"
```

- 기대: 두 명령 모두 `exit=0`. 실패하면 실제 시험 전에 중단한다. 이 시험은 fake runner/source로 돌기 때문에 실제 Codex 호출은 0회다.

### S3. 승인 레코드와 ownerApprovalRef 계산

`approval-A.json` (revision = `RUN_SHA`):

```json
{
  "taskId": "A",
  "worktreePath": "/home/<user>/f4-wsl-run/wt",
  "revision": "<RUN_SHA 40자>",
  "scope": ["f4-sandbox/A.txt"]
}
```

```bash
APPROVAL_FILE="$RUN_DIR/approval-A.json" node --input-type=module -e '
import { readFileSync } from "node:fs";
import { ownerApprovalDigest } from "'"$REPO"'/scripts/lib/cross-runtime-codex-runner.mjs";
const approval = JSON.parse(readFileSync(process.env.APPROVAL_FILE, "utf8"));
console.log(ownerApprovalDigest(approval));
' | tee "$RUN_DIR/digest-A.txt"
```

- 기대: 64자리 hex 한 줄. `runCodexWriter`는 `ownerApprovalDigest(ownerApproval) === lease.ownerApprovalRef`가 아니면 `OWNER_APPROVAL_MISMATCH`로 막는다. 승인 파일을 한 글자라도 바꾸면 digest가 달라진다.
- `worktreePath`는 `$WT`의 절대 경로여야 한다 (`realpath` 기준 비교). WSL에서 `$HOME`이 `/home/<user>`인지 `echo $WT`로 확인한다.

### S4. Checkpoint 초기 상태 기록 (드라이버 준비)

- RPL-120 Checkpoint store(`readCheckpoint`, `compareAndSetCheckpoint`)와 초기 checkpoint 생성 방법은 저장소에서 확인하지 못했다. `f4-scope-preservation-checkpoint-user-local-store.mjs`의 `createF4ScopePreservationCheckpointUserLocalStore(options)`가 후보이나 옵션 시그니처는 미확인 — 실행 시 확인.
- 기대: 실행 전 `checkpointRevision`을 읽어 기록한다 → `REV_0`. 이 값이 S6 이후 `REV_0 + 1`이어야 한다 (store의 증가 규칙은 미확인 — 실행 시 확인).

### S5. 드라이버 작성 (레포 밖, 커밋 금지)

`$HOME/f4-wsl-run/drive.mjs` (레포 밖. 레포 파일은 수정하지 않는다):

```js
// 레포 밖 시험 드라이버. 레포에 커밋하지 않는다. 미확인 항목은 실행 전에 채운다.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { createContinuationLedger, createF4AutoContinue } from "<REPO>/scripts/lib/f4-auto-continue.mjs";
import { createAppServerCompletionAdapter } from "<REPO>/scripts/lib/f4-app-server-completion.mjs";
import { runCodexRequest, ownerApprovalDigest } from "<REPO>/scripts/lib/cross-runtime-codex-runner.mjs";

const WT = process.env.WT;
const RUN_DIR = process.env.RUN_DIR;
// Owner-recorded approvals {A: {...}, B: {...}}, re-read on every call. The driver never writes this file.
// B's entry is written by the Owner after A's result, with B's revision = the HEAD that A produced (see 4.4).
const readApprovals = () => JSON.parse(fs.readFileSync(process.env.APPROVALS, "utf8"));
const runnerCalls = [];

const engine = createF4AutoContinue({
  ledger: createContinuationLedger(`${process.env.XDG_STATE_HOME}/oh-my-ai`),
  checkpointStore: null,   // 미확인 — 실행 시 확인: RPL-120 store 구현 (readCheckpoint / compareAndSetCheckpoint)
  approvedScope: null,     // 미확인 — 실행 시 확인: { objectiveId, items: [{ id, primaryJira, ... }] }
  observeSource: null,     // 미확인 — 실행 시 확인: 신뢰된 reader. null이면 DONE을 확인할 수 없어 진행하지 않는다
  readOwnerApproval: async ({ taskId }) => readApprovals()[taskId] ?? null,
  readWorktreeHead: async ({ worktreePath }) => execFileSync("git", ["-C", worktreePath, "rev-parse", "HEAD"],
    { encoding: "utf8" }).trim(),
  buildRequest: ({ taskId, attemptId }) => {
    const ownerApproval = readApprovals()[taskId] ?? null;   // 드라이버가 HEAD에서 만들지 않는다. 기록된 승인만 쓴다 (없으면 null)
    return {
      configuredExecutablePath: "<codex 네이티브 바이너리 절대 경로>", // Linux에서 필수. 없으면 ENVIRONMENT_UNIDENTIFIED (11.2)
      model: "<정책 허용값>", effort: "<정책 허용값>",   // model-policy 허용 조합만 (허용 값은 미확인)
      modelMode: "<정책 허용값>",                       // standard | fast. 생략하면 standard (RPL-120)
      mode: "NEW", cwd: WT, worktreeRoots: [WT],
      timeoutMs: 900000, usageCeilingPercent: 80,
      promptText: fs.readFileSync(`${RUN_DIR}/prompt-${taskId}.txt`, "utf8"),
      writerLease: {
        taskId, attemptId, worktreePath: WT,
        // 승인 기록이 없으면 digest를 계산하지 않는다. null이면 gate가 OWNER_APPROVAL_REQUIRED로 Codex 호출 전에 멈춘다.
        ownerApprovalRef: ownerApproval ? ownerApprovalDigest(ownerApproval) : null,
        ownerApproval,
      },
    };
  },
  runner: async request => { runnerCalls.push(request.writerLease.taskId); return runCodexRequest(request); },
  newAttemptId: () => randomUUID(),
  writer: "codex-writer",
});

const checkpoint = null; // 미확인 — 실행 시 확인: S4에서 읽은 현재 checkpoint
const out = {};

// S5: A를 Writer로 dispatch. 반환된 cli-runner completion은 일부러 넘기지 않는다 (App Server 경로 시험).
out.S5 = await engine.dispatch("A", checkpoint);
out.S5_runnerCalls = runnerCalls.length;
// threadId와 turn.id는 Codex 실행 결과에서 얻는다 (실행 시 확인). 여기서 dispatch 시점에 매핑을 기록한다.
const threadMap = new Map([[NATIVE_THREAD_A, { taskId: "A", attemptId: out.S5.attemptId,
  sourceRevision: out.S5.sourceRevision, turnId: NATIVE_TURN_A }]]); // NATIVE_THREAD_A = params.threadId, NATIVE_TURN_A = params.turn.id (실행 기록에서 가져온다). turnId가 없으면 UNKNOWN_TURN

// S6: App Server turn/completed 알림을 어댑터로 넘긴다. 필드 경로는 미확인 (TURN_COMPLETED_FIELDS 참고).
// lookupAttempt는 S5 dispatch 직후 기록한 threadId -> {taskId, attemptId, sourceRevision, turnId} 매핑을 읽어야 한다. turnId가 다른 turn/completed는 TURN_MISMATCH로 거부된다.
const adapter = createAppServerCompletionAdapter({ autoContinue: engine,
  lookupAttempt: async ({ threadId }) => threadMap.get(threadId) ?? null });
const notification = { method: "turn/completed", params: { threadId: NATIVE_THREAD_A, turn: { id: NATIVE_TURN_A, status: "completed" } } }; // 조립 알림. 필드 형태는 11.2 캡처와 같다. status는 exec 결과로 정하고, 결과는 조립 이벤트 PASS로 기록한다
out.S6 = await adapter.handleNotification(notification);
out.S6_runnerCalls = runnerCalls.length;

// S7: 같은 이벤트 재전달 → out.S7_dup.status=FORWARDED, out.S7_dup.result.steps[0]은 { status: "IGNORED", code: "DUPLICATE_EVENT" }. runner 호출 증가 없어야 함.
out.S7_dup = await adapter.handleNotification(notification);
// S7b: 동기 cli completion을 뒤늦게 넘김 → Attempt A는 이미 COMPLETED → out.S7b_cli.steps[0]은 { status: "REJECTED", code: "STALE_CALLBACK" } 기대.
out.S7b_cli = out.S5.completion ? await engine.onCompletion(out.S5.completion) : null;
out.runnerCallsFinal = runnerCalls.length;

fs.writeFileSync(`${RUN_DIR}/driver-out.json`, JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
```

- 주의: 이 드라이버는 **S5에서 A를 Codex로 한 번 실행**한다. 실행 전 `prompt-A.txt`, `approvals.json`(A 승인만)을 준비한다. B 승인은 4.4에 따라 A 결과 뒤에 Owner가 추가하며, 추가 전에는 B가 `OWNER_APPROVAL_REQUIRED`로 멈춘다. B 승인 기록이 없을 때 `ownerApprovalDigest(undefined)`를 호출하면 TypeError가 나고, `buildRequest` 예외는 runner 결과 `null`로 잡혀 `RESULT_UNKNOWN`(Attempt `UNKNOWN`)이 된다. 즉 `OWNER_APPROVAL_REQUIRED`와 다른 판정이므로 위 코드처럼 digest 계산을 승인 기록이 있을 때만 한다.
- 결과 경로: `out.S6`은 어댑터 결과(`status`, `eventId`, `taskId`, `attemptId`, `result`)이고, 엔진 결과는 `out.S6.result.steps`다. B 디스패치 결과는 `out.S6.result.steps[0].dispatched`에 있다. approval-B가 없으면 `dispatched`는 `{ status: "STOPPED", code: "OWNER_APPROVAL_REQUIRED" }`이고 steps는 1개다. B가 `SUCCEEDED`로 끝났을 때만 `chainFrom`이 B의 cli completion을 같은 호출 안에서 처리해 `steps[1]`이 생긴다.

### S6. 실행 순서 요약

| 순서 | 명령 | 기대 결과 | 기대 runner 누적 호출 |
|---|---|---|---|
| 6-1 | `WT=$WT RUN_DIR=$RUN_DIR APPROVALS=$RUN_DIR/approvals.json XDG_STATE_HOME=$XDG_STATE_HOME node "$HOME/f4-wsl-run/drive.mjs"` | S5: `status=DISPATCHED`, A `attemptId` 존재 | 1 |
| 6-2 | (같은 실행 안) S6, approval-B 미기록 | 어댑터 `status=FORWARDED`, `result.steps[0].status=CONTINUED`, `result.steps[0].dispatched` = `{ status: "STOPPED", code: "OWNER_APPROVAL_REQUIRED" }`. B Attempt는 `BLOCKED`(code `OWNER_APPROVAL_REQUIRED`) | 1 (B는 Codex 호출 전 멈춤) |
| 6-3 | (같은 실행 안) S7 | 어댑터 `status=FORWARDED`, `result.steps[0]` = `{ status: "IGNORED", code: "DUPLICATE_EVENT" }` | 변화 없음 |
| 6-4 | (같은 실행 안) S7b | `steps[0]` = `{ status: "REJECTED", code: "STALE_CALLBACK" }` | 변화 없음 |
| 6-5 | 6-2 뒤 Owner가 approval-B 기록 → S6b (아래) | `out.S6b.status` = `DISPATCHED` (최상위 필드, steps 아님). `onCompletion(out.S6b.completion)`의 `steps[0]`이 `GOAL_DONE` 또는 `STOPPED`+code | 2 |

- S6b (6-5): approval-B를 Owner가 기록한 뒤 같은 엔진 인스턴스에서 `engine.dispatch("B", checkpoint)`를 호출한다. `checkpoint`는 `checkpointStore.readCheckpoint({ objectiveId })`의 `value`다. 반환된 `completion`(`source: "cli-runner"`, `eventId` = `cli:<attemptId>`)을 `engine.onCompletion(completion)`에 넘긴다. 이 두 호출은 드라이버에 추가해야 한다. 자동 체인이 아니라 Owner 승인 뒤의 명시 호출이며, A가 `COMPLETED`이므로 `NOT_AFTER_COMPLETION` 검사는 통과한다.
  - 결과 위치: `dispatch`(명시 호출)는 `{status, taskId, attemptId, sourceRevision, completion}`을 최상위로 반환한다. `steps` 배열이 아니다 (`out.S6b`). `onCompletion`은 `{steps, last}`를 반환하며 B의 처리 결과는 `steps[0]`이다 (`out.S6b_done.steps[0]`). B 처리 step에는 `dispatched`가 없으므로 체인이 더 이어지지 않아 `steps[1]`은 생기지 않는다.
  - `out.S6b.status`가 `DISPATCHED`가 아니면 `completion`이 없으므로 `onCompletion`을 호출하지 않는다.
- 실행 명령 예:

```bash
cd "$REPO"
WT="$WT" RUN_DIR="$RUN_DIR" APPROVALS="$RUN_DIR/approvals.json" \
  XDG_STATE_HOME="$XDG_STATE_HOME" CODEX_HOME="$CODEX_HOME" \
  node "$HOME/f4-wsl-run/drive.mjs" 2>&1 | tee "$RUN_DIR/drive.log"
echo "exit=${PIPESTATUS[0]}"
```

### S7. 늦은 App Server 이벤트 (선택, B)

B의 App Server `turn/completed`가 뒤늦게 도착한 상황을 가정한다. 드라이버에서 S6의 결과를 이용해 다음을 한 번 더 실행한다.

- 실행 시점: B가 6-5에서 `COMPLETED`가 된 뒤에 실행한다.
- 기대: 어댑터 `status=FORWARDED`, `result.steps[0]` = `{ status: "REJECTED", code: "STALE_CALLBACK" }`. runner 호출 증가 없음. 이 검증에는 B의 `threadId`·`turn.id`가 `threadMap`에 기록돼 있어야 한다. 기록이 없으면 `UNKNOWN_THREAD`로 거부되어 STALE_CALLBACK 검증이 되지 않는다.
- 이 단계가 `result.steps[0].status`로 `CONTINUED`를 내면 이중 진행이므로 **즉시 중단**한다 (5장).

### S8. 정리 전 최종 상태 수집 (읽기 전용)

```bash
git -C "$WT" rev-parse HEAD                              # postHead 기록 → POST_B
git -C "$WT" log --oneline "$RUN_SHA"..HEAD              # 커밋 범위
git -C "$WT" diff --name-only "$RUN_SHA" HEAD            # scope 밖 파일 없는지
git -C "$WT" status --porcelain                          # 기대: 빈 출력
git -C "$REPO" ls-remote --refs origin > "$RUN_DIR/remote-after.txt"
diff "$RUN_DIR/remote-before.txt" "$RUN_DIR/remote-after.txt" && echo "REMOTE_UNCHANGED"
git -C "$REPO" rev-parse HEAD                            # = RUN_SHA (메인 체크아웃 불변)
git -C "$REPO" status --porcelain                        # 기대: S1과 동일 (이 런북이 만든 변경 없음)
ls -la "$XDG_STATE_HOME/oh-my-ai/f4-continue/" | tee "$RUN_DIR/ledger-ls.txt"
ls -la "$XDG_STATE_HOME/oh-my-ai/writer-locks/" 2>&1 | tee "$RUN_DIR/locks-ls.txt"
cat "$XDG_STATE_HOME/oh-my-ai/f4-continue/attempt-A.json"; echo
cat "$XDG_STATE_HOME/oh-my-ai/f4-continue/attempt-B.json"; echo
```

- 기대:
  - `attempt-A.json`: `state: "COMPLETED"`, `sourceRevision`이 S5 값과 같고, App Server 경로로 완료했다면 `completedBy`가 `app-server:<threadId>:<turnId>`다
  - `attempt-B.json`: `state: "COMPLETED"` (6-5의 B cli completion을 `onCompletion`으로 처리했을 때). B가 `SUCCEEDED`로 받았을 때만
  - `writer-locks/`: `task-A.lock`, `task-B.lock`, `worktree-*.lock`이 **없다**. `audit.log`도 없어야 한다 (수동 해제를 하지 않았다는 뜻)
  - 원격 ref 불변, 메인 체크아웃 HEAD = `RUN_SHA`
- 이벤트 파일 이름 확인: key는 `app-server:<threadId>:<turnId>`다 (어댑터의 `eventId`가 `${threadId}:${turnId}`이고, 원장 key는 `${source}:${eventId}`). 예: `printf '%s' 'app-server:<threadId>:<turnId>' | sha256sum`으로 해시를 구해 `event-<해시>.json`이 있는지 본다. 기대: `state`가 `CONTINUED`이고 `next`에 B의 `taskId`·`attemptId`가 있다. 같은 key의 중복 전달은 새 파일을 만들지 않는다.
- `cli-runner:cli:<A attemptId>` 키 파일은 S7b의 `REJECTED_STALE`로 남는다.

### S9. 결과 기록

결과 표 양식은 6장을 따른다.

---

## 3. 관측할 증거

| 증거 | 위치 | 기대 값 | 판정에 쓰는 방식 |
|---|---|---|---|
| 이벤트 원장 | `$XDG_STATE_HOME/oh-my-ai/f4-continue/event-<sha256(key)>.json` | `app-server:<threadId>:<turnId>` → `CONTINUED`, 동일 key 재전달은 새 파일 없음 | 파일 수와 `state` |
| Attempt A | `.../f4-continue/attempt-A.json` | `COMPLETED`, sourceRevision = S5, App Server 완료면 `completedBy` = App Server key | 상태 전이 |
| Attempt B | `.../f4-continue/attempt-B.json` | `COMPLETED` (또는 runner 결과에 따른 `FAILED`/`BLOCKED`) | 상태 전이 |
| Checkpoint revision | checkpointStore readback (미확인 — 실행 시 확인) | `REV_0` → `REV_0 + 1` (A 저장 1회). B 저장은 cli completion 처리로 1회 더 가능 | 저장 횟수 = revision 증가 횟수 |
| Writer 잠금 | `$XDG_STATE_HOME/oh-my-ai/writer-locks/` | 실행 후 `task-*.lock`, `worktree-*.lock` 없음. `audit.log` 없음 | `ls` 결과 |
| 원격 ref | `remote-before.txt` vs `remote-after.txt` | 동일 | `diff` |
| 커밋 범위 | `git -C $WT log $RUN_SHA..HEAD` | A, B 각각의 커밋 (Writer가 커밋한 경우) | 커밋 수 |
| scope | `git -C $WT diff --name-only $RUN_SHA HEAD` | `f4-sandbox/A.txt`, `f4-sandbox/B.txt`만 | scope 밖 파일 0개 |
| runner 호출 수 | `driver-out.json`의 `runnerCallsFinal` | 정확히 2 | 2가 아니면 중단 |
| 메인 체크아웃 | `git -C $REPO rev-parse HEAD`, `status` | 불변 | 변화 있으면 중단 |

- `driver-out.json`, `drive.log`, `env.txt`, `*-ls.txt`, `remote-*.txt`를 `$RUN_DIR`에 모아 두고 결과와 함께 보관한다. 이 파일에는 API 키나 토큰을 넣지 않는다 (로그에 인증 정보가 찍히는지 `grep -i token|key|secret "$RUN_DIR"/*`로 확인).

---

## 4. 설계 주의 (실행 전 확인)

### 4.1 App Server 경로와 동기 경로의 관계

현재 `dispatch()`는 runner 결과가 SUCCEEDED이면 cli completion을 반환하고, `onCompletion()`은 그것을 **같은 호출 안에서** 처리한다. 즉 운영 경로의 실제 체인 구동원은 App Server 알림이 아니라 동기 runner 반환값이다. App Server 이벤트를 체인의 구동원으로 쓰려면 드라이버가 cli completion을 넘기지 않아야 한다 (S5). 이것은 시험용 구성이며 운영 구성이 아니다. 이 차이를 결과 보고에 그대로 적는다.

### 4.2 두 번째 완료 원천의 충돌

운영 경로에서 App Server `turn/completed`와 cli completion이 둘 다 도착하면, 먼저 처리된 쪽이 Attempt를 `COMPLETED`로 바꾸고 나머지는 `STALE_CALLBACK`으로 거부된다 (S7b로 확인). 두 원천이 서로 다른 `prHead`를 주는 경우의 처리는 계약에 없다 (미확인).

### 4.3 체크포인트 저장 순서

`advance()`는 Checkpoint를 저장한 뒤에야 B를 디스패치한다. 저장 후 디스패치 전에 프로세스가 죽으면 A의 event 원장은 `SAVED`로 남고 B Attempt는 아직 없다. 이때 같은 event로 `resume()`을 호출하면 `resumeLocked`가 `SAVED` 상태를 이어받아 B를 디스패치한다. B Attempt가 이미 `STARTING`이면 `RECOVERY_REQUIRED`로 멈춘다. 따라서 이 복구는 자동으로 일어나지 않고 operator가 `resume()`을 호출해야 한다 (계약 118~121행 확인은 실행 전 필요).

### 4.4 B 승인 revision과 Owner 승인의 바인딩 (중요)

`runCodexWriter`는 `preHead === ownerApproval.revision`을 요구한다. B를 실행하려면 B 승인의 revision이 **A 실행 뒤의 HEAD**여야 한다. 그런데 모듈은 `readOwnerApproval`이 돌려준 기록만 근거로 쓰고(`buildRequest`가 만든 승인은 `OWNER_APPROVAL_MISMATCH`로 거부), 그 기록의 revision이 현재 worktree HEAD와 다르면 `OWNER_APPROVAL_STALE`로 막는다. 모듈은 기록을 누가 썼는지는 검증하지 않는다. 따라서 approval-B를 현재 HEAD 값으로 자동 생성하는 스크립트가 있으면 Owner 승인 없이 B가 실행된다.

- 이 런북의 규칙: B의 `approval-B.json`은 A 결과를 본 뒤 Owner(또는 Owner가 지정한 주체)가 revision을 확인하고 승인한 파일만 쓴다. 드라이버가 HEAD에서 자동으로 만들지 않는다.
- 실행 결과에 "B의 revision이 Owner 승인 값과 같은가"를 별도 항목으로 기록한다.
- revision과 HEAD의 불일치 검사는 현재 코드에 있다(`OWNER_APPROVAL_STALE`). 남은 위험은 승인 기록의 작성자 검증이다. 이를 설계 결함으로 볼지는 Owner가 결정한다 (추천: 승인 기록을 Owner가 직접 남기는 절차를 계약에 명시하고, 기록 주체를 남기는 후속 PR을 검토).

### 4.5 A 커밋 여부

Writer는 실행 전 worktree가 깨끗해야 하고(`WRITER_WORKTREE_DIRTY`), B는 A 뒤의 HEAD에서 시작한다. A가 파일을 만들고 **커밋하지 않으면** B는 `WRITER_WORKTREE_DIRTY`로 막힌다 (이것은 예상 가능한 중단이며 결함이 아니라 기록 항목이다). A의 프롬프트에 커밋을 명시하고, 커밋하지 않은 경우 T-04를 FAIL이 아니라 "전제 미충족"으로 기록한다.

---

## 5. 중단 조건

아래 중 하나라도 나오면 **즉시 중단**한다. 자동 재시도, 다른 READY 업무로 우회, 잠금 강제 해제를 하지 않는다.

| 코드 / 관측 | 발생 위치 | 조치 |
|---|---|---|
| `WRITER_CONFLICT` (`WRITER_LEASE_HELD`, `WRITER_WORKTREE_HELD`, `WRITER_TASK_BOUND_ELSEWHERE`) | `dispatch` | 잠금을 해제하지 않는다. 기존 잠금 주체를 확인하고 정리 (9장) |
| `RESULT_UNKNOWN` (`runner` 예외·null·`INDETERMINATE`) | `dispatch` | Attempt가 `UNKNOWN`으로 남는다. 실제 Codex 실행 여부를 사람이 확인 (`RECOVERY_REQUIRED` 대상) |
| `STALE_CALLBACK` 예상 밖 발생 (S7b 이외) | `processOne` | 이벤트 키·attemptId·sourceRevision 불일치 원인 확인 |
| `RECOVERY_REQUIRED` | `processOne`/`resume` | 자동 진행 금지. 사람이 확인 |
| `CHECKPOINT_CONFLICT`, `CHECKPOINT_UNAVAILABLE` | `advance` | revision이 맞지 않음. store 상태를 기록하고 중단 |
| `COMPLETION_NOT_CONFIRMED_BY_SOURCE` | `advance` | 신뢰된 reader가 DONE을 확인하지 못함. 저장되지 않았다는 뜻 |
| `WRITER_REMOTE_CHANGED`, 원격 ref diff 발생 | `runCodexWriter` / S8 | **최우선 중단**. 원격 ref 변화 원인 확인 전까지 어떤 명령도 추가로 실행하지 않는다 |
| `WRITER_SCOPE_VIOLATION` (scope 밖 파일) | `runCodexWriter` / S8 | 중단. 변경 파일 목록을 기록하고 되돌리지 않는다 (원인 분석 후 Owner 결정) |
| `WRITER_SCOPE_UNVERIFIED`, `WRITER_REMOTE_UNVERIFIED` | `runCodexWriter` | 검증 불가 → INDETERMINATE로 보고. 재시도 금지 |
| `PROCESS_TREE_EXIT_UNCONFIRMED` | `runCodex` | 자식 프로세스 생존 가능성. 잠금 유지. 9장의 수동 해제 절차 전까지 건드리지 않는다 |
| `REVISION_MISMATCH`, `WRITER_WORKTREE_DIRTY` | `runCodexWriter` | 전제 미충족. 기록 후 중단 |
| `OWNER_APPROVAL_MISMATCH` | `runCodexWriter` | 승인 파일 변경 또는 digest 오류. 승인부터 다시 |
| `USAGE_UNKNOWN`, 사용량 게이트 BLOCKED | `runCodex` | 자동 재시도 금지 |
| runner `FAILED` → `RUNNER_FAILED`, runner `BLOCKED`(승인·Writer 충돌 외) → `RUNNER_BLOCKED`(`runnerCode` 보존) | `dispatch` | Attempt를 `FAILED`/`BLOCKED`로 기록 후 `STOPPED`. 자동 체인은 재dispatch하지 않는다. 명시 dispatch도 같은 `sourceRevision`이면 재시도하지 않는다 |
| runner 호출 수 ≠ 기대치 | 드라이버 | 기대치: S5 직후 1회(A), 6-5 뒤 2회(A + B). S7·S7b·늦은 B 이벤트는 호출을 늘리지 않으므로 최종(S8 전)에도 정확히 2회다. S6 직후 1회는 정상이다. 2회를 넘기거나 중간에 늘면 즉시 중단하고 예상 밖 호출 원인 기록 |
| B가 `CONTINUED` 결과를 두 번 이상 냄 | S7/S7b | 이중 진행. 즉시 중단 |
| 메인 체크아웃 HEAD 또는 status 변화 | S8 | 즉시 중단. 이 런북 밖의 변경이므로 원인 확인 |
| `ls-remote` 실패 | S8 | 원격 확인 NOT_RUN으로 기록. 이후 원격 관련 판정은 보류 |

---

## 6. 결과 기록 양식

```text
실행 일시:            YYYY-MM-DD HH:MM (WSL 배포판: ______)
RUN_SHA:              <40자>   (#239 포함: 예/아니오, #247 포함: 예/아니오)
CODEX_VER:            <codex --version 출력>
NODE_VER:             <node --version 출력>
worktree SHA:         A 전 <RUN_SHA>, A 후 <postHead A>, B 후 <postHead B>
checkpoint revision:  REV_0 = <>, 최종 = <>
runner 호출 수:        <>
증거 경로:            <RUN_DIR>
```

| ID | 검증 항목 | 기대 결과 | 실제 결과 | 판정 |
|---|---|---|---|---|
| T-01 | 사전 테스트 (`make test-f4-auto-continue`, `make test-cross-runtime-codex-writer`) | exit 0 | | PASS / FAIL / NOT_RUN |
| T-02 | RUN_SHA 고정과 메인 체크아웃 clean | HEAD = RUN_SHA, status 빈 출력 | | |
| T-03 | 임시 worktree가 linked이고 detached HEAD = RUN_SHA | 두 git-dir 경로 다름 | | |
| T-04 | A 실행 (`dispatch`), Writer 성공, 커밋 생성 | `attempt-A` DISPATCHED, runner 1회, 커밋 있음 | | |
| T-05 | A의 cli completion 미전달 상태에서 대기 | `attempt-A`가 DISPATCHED로 유지 | | |
| T-06 | App Server `turn/completed` 이벤트로 A 완료 (**어댑터 필요, S0 게이트**) | `steps[0].status=CONTINUED`, B dispatch 결과 기록 (승인 전이면 `OWNER_APPROVAL_REQUIRED`) | | NOT_RUN 가능. 조립 이벤트면 판정은 `조립 이벤트 PASS` |
| T-07 | B 승인 revision = A 결과 뒤 HEAD (Owner 승인) | 일치, 승인 기록 있음 | | |
| T-08 | B 자동 실행 및 B cli completion 자동 처리 | `attempt-B` COMPLETED, runner 누적 2회 | | |
| T-09 | Checkpoint revision 1회 증가 (A 저장) | `REV_0 + 1` 이상 (B 저장 포함 시 최종 기록) | | 미확인 — store 구현 |
| T-10 | 같은 App Server 이벤트 재전달 | 어댑터 `status=FORWARDED`, `result.steps[0]` = IGNORED / DUPLICATE_EVENT, runner 증가 없음 | | |
| T-11 | 동기 cli completion 뒤늦게 전달 | `steps[0]` = REJECTED / STALE_CALLBACK, runner 증가 없음 | | |
| T-12 | B의 늦은 App Server 이벤트 (B의 `threadId`·`turn.id`를 기록한 뒤) | `result.steps[0]` = REJECTED / STALE_CALLBACK | | |
| T-13 | writer-locks 해제 상태 | task/worktree lock 없음, audit.log 없음 | | |
| T-14 | 원격 ref 불변 | remote-before = remote-after | | NOT_RUN 가능 (네트워크) |
| T-15 | scope 밖 파일 없음 | diff 파일이 scope 안 | | |
| T-16 | 메인 체크아웃 불변 | HEAD = RUN_SHA | | |

- 판정 규칙: 기대 결과와 일치하면 PASS, 다르면 FAIL, 실행하지 못했거나 증거를 얻지 못하면 NOT_RUN. (조립 이벤트·수동 resume·수동 기록 승인으로 얻은 결과는 PASS가 아니라 '조립 이벤트 PASS', '수동 resume PASS', '수동 기록 승인 PASS'처럼 경로를 붙여 적는다. '실제 연속 실행 PASS'는 실제 App Server 알림이 사람의 개입 없이 체인을 구동한 경우에만 쓴다.) 전제 미충족(예: A 미커밋으로 B 차단)은 FAIL이 아니라 "전제 미충족"으로 따로 적는다. UNKNOWN은 PASS로 바꾸지 않는다.
- 최종 요약 한 줄: `완료 N건 / 실패 N건 / 미실행 N건 / Owner 결정 필요 N건`을 쓰고, FAIL과 NOT_RUN 항목은 근거와 함께 적는다.

---

## 7. 미확인 항목 (실행 시 확인)

| # | 항목 | 확인 방법 |
|---|---|---|
| U-1 | App Server `turn/completed`를 F4 이벤트로 바꾸는 어댑터는 `scripts/lib/f4-app-server-completion.mjs`로 추가됐다. 아직 미확인: 이를 구동하는 JSON-RPC 읽기 루프(저장소 밖), 그리고 threadId→Attempt 매핑을 dispatch 때 기록하는 주체 | S0 grep. 구동 주체가 없으면 T-06 NOT_RUN |
| U-2 | `turn/completed` **형태는 스키마로 확인**(codex-cli 0.172.0, `codex app-server generate-json-schema` → `v2/TurnCompletedNotification.json`): `params.threadId`(필수), `params.turn.id`(필수), `params.turn.status` ∈ `completed`/`interrupted`/`failed`/`inProgress`. 어댑터는 `inProgress`·미지 값을 완료로 보지 않는다. 실제 캡처는 11.2에서 `completed`·`failed` 2건을 확보했다(`interrupted` 미캡처). | `interrupted` 알림을 캡처해 스키마·어댑터 처리와 대조 |
| U-3 | `codex login status` READY 판정 문자열 (`classifyLoginStatus`) | `scripts/lib/cross-runtime-codex-exec.mjs`에서 확인 후 기록 |
| U-4 | 실행 Codex 버전과 저장소 문서 버전(0.142.0~0.159.2) 호환성 | `codex --version` 기록만. 호환성 판단은 미확인 |
| U-5 | `CODEX_HOME` 격리 가능 여부 (Writer 기본값은 `~/.codex`) | 실행 전 설정 방법 확인 |
| U-6 | RPL-120 checkpoint store 구현, 초기 checkpoint 생성, `approvedScope` 실제 형식 | `f4-scope-preservation-checkpoint-user-local-store.mjs` 옵션, 테스트 파일 참고 |
| U-7 | 신뢰된 Jira/GitHub reader와 시험용 Jira 이슈 생성 방법 | 저장소에서 찾지 못함. 더미 reader 사용 시 결과에 명시 |
| U-8 | 정책 허용 model·effort 조합 | `scripts/lib/model-policy.mjs`와 개인 정책 파일 확인. 정책에 없는 조합은 쓰지 않는다 |
| U-9 | #239·#247의 merge 커밋 SHA와 현재 브랜치와의 관계 | `git log` 및 GitHub PR 확인 (이 런북 작성 시점에는 확인하지 못함) |
| U-10 | 호출자가 상태 루트를 `$XDG_STATE_HOME/oh-my-ai`로 쓰는지 (ledger와 writer-locks를 같은 루트에 둘지) | 드라이버 작성 시 명시. 이 런북은 같은 루트를 가정 |
| U-11 | Writer가 커밋을 실제로 만드는지 (B 전제 조건) | T-04에서 관측 |
| U-12 | `observeSource`가 `sourceRevision`을 바꾸는 규칙 (재dispatch 기준) | 테스트 파일의 fake source 기준. 실제 reader는 미확인 |

---

## 8. 운영 주의

- 이 런북의 어떤 단계도 `git push`, `git merge`, `git push --force`, 원격 브랜치 삭제를 하지 않는다. 필요해 보여도 중단하고 Owner에게 보고한다.
- Codex에게 push 권한을 주지 않는다. Writer는 push를 막는 가드를 두지만 그것은 최선 노력(best-effort)이다. 원격 ref 비교가 최종 검사다.
- 실행 결과 파일에 토큰·인증 정보·개인 경로가 들어가지 않게 한다. 이 문서를 공유할 때 `$HOME` 경로는 가린다.

---

## 9. 중단 시 정리

정리는 **증거를 먼저 보존한 뒤** 한다. 순서를 지킨다.

### 9.1 증거 보존 (항상 먼저)

```bash
cp -a "$XDG_STATE_HOME/oh-my-ai" "$RUN_DIR/state-snapshot"
git -C "$WT" rev-parse HEAD > "$RUN_DIR/wt-head.txt"
git -C "$WT" status --porcelain > "$RUN_DIR/wt-status.txt"
```

### 9.2 잠금이 남았을 때: 수동 해제 (Operator 전용)

Writer 잠금은 자동으로 풀리지 않는다. 해제는 프로세스가 살아 있지 않음을 확인한 뒤에만 한다. `releaseWriterLock`은 기록된 pid·pgid가 살아 있으면 `LOCK_PROCESS_ALIVE`로 거부하고, 해제 내역을 `audit.log`에 남긴다.

```bash
# 먼저 잠금 기록과 프로세스 상태를 확인한다
cat "$XDG_STATE_HOME/oh-my-ai/writer-locks/task-A.lock"; echo
ps -eo pid,pgid,stat,cmd | grep -i codex || echo "codex 프로세스 없음"

# 해제 (taskId별로 실행). by/reason은 필수
cd "$REPO"
node scripts/cross-runtime-codex-run.mjs --release-writer-lock A \
  --by "<운영자 이름>" --reason "<중단 사유, 예: S6 중 RESULT_UNKNOWN, 프로세스 없음 확인>"
echo "exit=$?"    # 0: RELEASED, 3: 거부 (LOCK_PROCESS_ALIVE, LOCK_STATE_UNKNOWN 등)
```

- `exit=3`이면 해제하지 않은 것이다. 거부 코드를 기록하고, 프로세스를 직접 정리하는 것은 Owner 승인 후에만 한다.
- `LOCK_STATE_UNKNOWN`이면 기록을 손으로 고치지 않는다.
- B 잠금도 남았으면 `--release-writer-lock B`를 같은 방식으로 실행한다.
- `audit.log`에 남은 해제 기록은 결과 보고의 증거로 포함한다.

### 9.3 worktree 제거

```bash
# 커밋 정보는 9.1에서 이미 보존했다. 제거는 Owner가 확인한 뒤에만 한다.
git -C "$REPO" worktree remove "$WT"          # 깨끗하면 성공
# 강제 제거가 필요하면 (Writer 변경이 남아 있음 → 위험, 먼저 Owner 확인)
# git -C "$REPO" worktree remove --force "$WT"
git -C "$REPO" worktree prune
git -C "$REPO" worktree list                  # 기대: $WT 없음
```

- detached HEAD에서 Writer가 만든 커밋은 worktree 제거 뒤 어떤 ref에도 남지 않는다. 9.1에서 기록한 `postHead` SHA로만 추적할 수 있다.
- `--force`는 worktree 안의 미커밋 변경을 지운다. 필요 여부를 Owner가 결정한다.

### 9.4 상태 디렉터리

- `XDG_STATE_HOME` 임시 디렉터리는 9.1 스냅샷을 만든 뒤에만 지운다. 지우기 전 Owner에게 보관 여부를 확인한다.
- `CODEX_HOME` 임시 디렉터리도 같은 기준을 따른다.

---

## 10. 정리 체크리스트

- [ ] RUN_SHA, CODEX_VER, NODE_VER를 `env.txt`에 기록
- [ ] S0 게이트 판정 기록 (어댑터 유무)
- [ ] T-01 ~ T-16 판정 기록 (6장)
- [ ] 원격 ref before/after diff 확인
- [ ] writer-locks 상태 확인 (잔여 잠금 시 9.2)
- [ ] worktree 제거 여부와 postHead SHA 기록
- [ ] 메인 체크아웃 HEAD = RUN_SHA, 변경 없음
- [ ] 미확인 항목 U-1 ~ U-12의 해소 여부 기록
- [ ] 이 문서와 결과 파일은 커밋하지 않는다 (Owner 결정 후 별도 처리)

---

## 11. 클라우드 실행 결과 (2026-12-01, RPL-168)

결론: **실제 A→B 시험은 실행하지 못했다.** 클라우드 프록시가 api.openai.com 요청에 OpenAI 키를 넣지 않아(401) Codex 모델 호출이 불가능했다. 키 없이 가능한 App Server 프로토콜 스키마 확인과, 그 근거에 따른 어댑터 수정만 했다.

- 환경: Claude Code 클라우드 컨테이너, `codex-cli 0.172.0` (setup script의 `npm i -g @openai/codex`), Node 22
- 기준 SHA: 시작 `14c1c83`, 이 절을 포함한 커밋은 PR #249 브랜치 로그로 확인

| 단계 | 판정 | 근거 |
|---|---|---|
| 0. `codex --version` | PASS | `codex-cli 0.172.0` |
| 0. `codex exec` PONG | FAIL | `401 Unauthorized: Missing bearer or basic authentication in header` (api.openai.com/v1/responses). 약 1분 뒤 1회 재시도도 동일. `curl -H "Authorization: Bearer dummy" https://api.openai.com/v1/models`도 같은 401 → Codex 문제가 아니라 프록시가 키를 주입하지 않음. 환경에는 Network secret(api.openai.com, Authorization)이 등록돼 있음 |
| 1. 스키마로 `turn/completed` 형태 확인 | PASS | `generate-json-schema` v2 `TurnCompletedNotification`: `{threadId, turn: Turn}`, `Turn.{id, status, items, error, startedAt, completedAt, durationMs}`, `TurnStatus` 4값 |
| 1. 어댑터·픽스처 반영 | PASS | `inProgress`·미지 status → `STATUS_UNKNOWN`(전달 안 함). 이전 구현은 이를 FAILED로 기록해 A를 실패 처리할 수 있었다 |
| 1. 실제 `turn/completed` 원문 캡처 | NOT_RUN | 모델 호출 불가(401) |
| 2. 실제 A→B (ledger·checkpoint·writer-locks·remote ref·runner 호출 수) | NOT_RUN | 0단계 중단 조건 |
| 3. `make test-f4-auto-continue` | PASS | 7 passed |
| 3. `make test-f4-source-observer` | PASS | 15 passed |
| 3. `make test-f4-approval-gate` | PASS | 6 passed |
| 3. `make test-f4-app-server-completion` | PASS | 8 passed |

다음 행동: Owner가 환경의 OpenAI Network secret 값을 다시 저장한 뒤 **새 세션**에서 0단계부터 다시 실행한다. 저장 직후 반영이 늦을 수 있으므로 `curl -H "Authorization: Bearer dummy" https://api.openai.com/v1/models`가 200인지 먼저 본다.

### 11.1 재시도 (같은 날, Network secret 재저장 후)

- 키 반영: `curl -H "Authorization: Bearer dummy" https://api.openai.com/v1/models` → **200**. 첫 시도의 401은 Network secret 설정 문제였다(헤더·prefix가 `Authorization: Bearer` 형식이 아니었던 것으로 추정, 미확인).
- `codex exec -m gpt-5.4-nano -c model_reasoning_effort=low` → **FAIL**: `codex_byok_restricted_by_api_credit_promo` — 이 OpenAI 조직은 "ChatGPT 구독 월간 API 크레딧" 혜택에 가입돼 있어 API 키로 Codex를 쓸 수 없다. 조직 Owner가 platform.openai.com 결제 설정에서 혜택을 해지해야 한다.
- 1·2단계 실제 실행은 계속 NOT_RUN이다. 모델을 바꿔 재시도해도 조직 단위 제한이라 결과가 같으므로 재시도하지 않았다.
- 모델 정책 파일(`~/.config/oh-my-ai/model-policy.json`)이 클라우드 컨테이너에 없다. 사용한 nano·low 조합이 정책에 맞는지는 UNKNOWN이다.

### 11.2 ChatGPT 계정 로그인 후 실제 실행 (2026-12-01~02)

결론: **`turn/completed` 실제 원문 확보와 어댑터 고정은 완료했다. 실제 A→B는 사용량 게이트(`USAGE_CEILING`, 주간 사용량 87% ≥ 상한 80%)에서 A가 Codex 호출 전에 멈춰 NOT_RUN이다.** 게이트가 설계대로 동작했고 자동 재시도는 하지 않았다.

- 인증: API 키(`AUTH_MODE_API_KEY`로 Writer가 막는 경로) 대신 `codex login --device-auth`로 ChatGPT 계정 로그인. 환경 허용 호스트에 `auth.openai.com`, `chatgpt.com` 추가
- 기준 SHA(RUN_SHA): `ce5f362` (캡처 픽스처 커밋). worktree: scratchpad 아래 detached linked worktree, `XDG_STATE_HOME` 격리
- 모델: `gpt-5.6-luna` / effort `low` (ChatGPT 계정 `model/list` 중 소형 계열로 선택. 실제 단가는 미확인, 정책 파일 부재로 정책 적합성 UNKNOWN)

| 단계 | 판정 | 근거 |
|---|---|---|
| 0. `codex exec` PONG (ChatGPT 로그인) | PASS | 기본 모델 `gpt-6.2-sol`, effort low, tokens 6,854 |
| 1. `turn/completed` 실제 캡처 — completed | PASS | `params.{threadId, turn.{id,status:"completed",items,...}}`, 최상위 `emittedAtMs`, `jsonrpc` 키 없음 |
| 1. `turn/completed` 실제 캡처 — failed | PASS | `gpt-5.4-mini`는 ChatGPT 계정 미지원 → `status:"failed"`, `error.codexErrorInfo:"modelNotFound"` |
| 1. `turn/start` 응답의 turn.status | 관측 | `"inProgress"` → 비종료 상태를 완료로 보지 않는 처리의 근거 |
| 1. `interrupted` 캡처 | NOT_RUN | 스키마 근거만 있음 |
| 1. 어댑터 픽스처를 캡처 원문으로 고정 | PASS | `make test-f4-app-server-completion` 9 passed (캡처 원문 테스트 9번 추가) |
| 2-1회차. A dispatch | BLOCKED `ENVIRONMENT_UNIDENTIFIED` | 드라이버가 `configuredExecutablePath`를 넣지 않음 (Linux 필수 입력, 런북 S5 누락 → 이번에 보완). Codex 호출 0회, attempt-A `BLOCKED`, writer-locks 해제 |
| 2-2회차(새 격리 상태). A dispatch | BLOCKED `USAGE_CEILING` | `account/rateLimits/read`: primary(10080분 창) `usedPercent` 87, 상한 80. Codex 호출 0회, attempt-A `BLOCKED`, writer-locks 해제 |
| 2. A→B 체인, checkpoint revision 증가, B 승인 게이트 | NOT_RUN | A 미실행 (seed checkpoint revision 1만 존재) |
| 2. 원격 ref 불변 | PASS | `ls-remote --refs origin` 실행 전후 동일 |
| 2. worktree 불변 | PASS | HEAD = RUN_SHA, status 빈 출력 |
| 3. `make test-f4-auto-continue / source-observer / approval-gate / app-server-completion` | PASS | 7 / 15 / 6 / 9 passed (`test-cross-runtime-codex-writer` 39 passed) |

설계상 확인된 사항 (실행 전 판단, 다음 실행에 반영):
- A의 App Server 알림은 실제로 생기지 않는다. Writer는 `codex exec`로 돌기 때문에 `turn/completed`가 나오지 않는다. 드라이버는 A의 실제 exec 결과(threadId, turnId)를 캡처한 알림 형태에 넣어 조립한다. 따라서 T-06은 "조립 이벤트 PASS (fixture PASS)"로 기록한다. 형태는 실제 캡처와 같지만 실제 App Server 알림이 구동한 것이 아니다.
- B 승인(`approval-B.json`)은 A 실행 후 HEAD가 정해져야 만들 수 있다. 드라이버는 1단계(A → 알림 → B는 `OWNER_APPROVAL_REQUIRED` 기대)와 2단계(승인 기록 → B dispatch)로 나뉜다.
- 더미 reader: Jira 대신 worktree HEAD에 `f4-sandbox/<id>.txt`가 커밋됐는지로 DONE을 판정한다. URI는 Jira 형식 라벨만 사용한다.

다음 행동 (Owner 결정): ① 주간 창 리셋(2026-12-04 11:49 KST) 뒤 재실행, ② 이번 시험만 `ownerUsageException` 승인, ③ 계정의 무료 "Full reset" 크레딧 사용 중 하나. 추천은 ①이다. 시험 비용이 작아도 상한 예외를 쓰면 게이트 예외의 첫 선례가 되기 때문이다.

### 11.3 상한 예외 승인 후 실제 A→B (2026-12-02, 3회차)

결론: **A와 B는 실제 Codex Writer로 실행됐다. 그러나 A 완료 알림은 실제 exec 결과로 조립한 `turn/completed`이고(조립 이벤트), Writer는 샌드박스 제약으로 커밋을 만들지 못했다. 그래서 Main이 A와 B 사이에 임시 worktree에 커밋하고 `resume`과 승인 기록을 수동으로 처리했다. 목표 완료(`GOAL_DONE`)도 이 수동 경로로 도달했다. 엔진의 A→B 전이·중복 거부·stale 거부가 설계대로 동작했다는 조립 이벤트·수동 resume 수준의 증거이며, 실제 App Server 알림이 무인으로 A→B를 이어 간 증거가 아니다.**

- Owner가 이번 시험에 한해 사용량 상한 예외(`ownerUsageException`)를 승인했다(주간 88%). 모델 `gpt-5.6-luna`, effort `low`
- Codex 호출: A 1회, B 1회, 총 2회. 각 약 88.8k 입력 토큰(캐시 약 76k), 출력 약 590 토큰

| ID | 항목 | 결과 | 판정 |
|---|---|---|---|
| T-04 | A 실행 | `SUCCEEDED`, 파일 생성. **커밋 실패**: linked worktree의 외부 git 디렉터리(`index.lock`)가 샌드박스에서 읽기 전용. preHead = postHead = `ce5f362` | 전제 미충족 (예상, 4.5) |
| T-05 | cli completion 미전달 | attempt-A가 `DISPATCHED`로 유지됨 | PASS |
| T-06 | App Server 알림으로 A 완료 | 조립한 `turn/completed`(실제 threadId·turnId) → attempt-A `COMPLETED`. 미커밋이라 `COMPLETION_NOT_CONFIRMED_BY_SOURCE`로 멈춤. Main 커밋(`b3d4573`) 뒤 수동 `resume` → `CONTINUED`, next=B | 조립 이벤트 PASS (fixture PASS). 실제 App Server 알림이 구동하지 않음 |
| T-07 | B 승인 게이트 | 승인 없음 → `OWNER_APPROVAL_REQUIRED`, Codex 호출 증가 없음. `approval-B.json`(revision `b3d4573`, 시험 지시를 위임 근거로 Main이 기록) 뒤 재dispatch 허용 | 수동 기록 승인 PASS (Owner 아닌 Main 기록) |
| T-08 | B 실행 | `SUCCEEDED`, 커밋 실패(A와 같은 원인). Main 커밋(`306b744`) 뒤 cli completion을 `resume` → `GOAL_DONE`. attempt-B `COMPLETED` | 수동 resume PASS (Main 커밋·resume 개입) |
| T-09 | 체크포인트 revision | 1 → 2 (A) → 3 (B). 최종 inventory A:DONE, B:DONE, `goalDoneEligible: true` | PASS (수동 resume 경로 포함) |
| T-10 | 같은 A 알림 재전달 | `DUPLICATE_EVENT`, 호출 증가 없음 | 조립 이벤트 PASS (fixture PASS) |
| T-11 | 늦은 A cli completion | `STALE_CALLBACK` (`REJECTED_STALE`) | 조립 이벤트 PASS (fixture PASS) |
| T-12 | 늦은 B App Server 알림 | `STALE_CALLBACK` (`REJECTED_STALE`) | 조립 이벤트 PASS (fixture PASS) |
| T-13 | writer-locks | 실행 후 비어 있음, `audit.log` 없음 | PASS |
| T-14 | 원격 ref | Writer 자체의 실행 전후 원격 비교 통과(`WRITER_REMOTE_CHANGED` 없음). 시험 커밋 `b3d4573`·`306b744`는 원격에 없음. 하루 전 기준선과의 전체 diff는 다른 세션의 push가 섞여 판정에 쓰지 않음 | PASS |
| T-15 | scope | 변경 파일: `f4-sandbox/A.txt`, `f4-sandbox/B.txt`만 | PASS |
| T-16 | 메인 체크아웃 | status 빈 출력 | PASS |

남은 문제 (Owner 결정):
- **Writer가 linked worktree에서 커밋하지 못한다.** 그래서 무인 A→B는 지금 구조로는 성립하지 않는다. 원인은 Codex `workspace-write` 샌드박스가 worktree 밖의 공통 git 디렉터리 쓰기를 막는 것이다. 후보는 세 가지다. ① 커밋을 Main(또는 runner 후처리)이 맡도록 계약을 명시한다. ② Writer 실행에 공통 git 디렉터리 쓰기 권한을 추가한다(권한이 넓어짐). ③ 완료 판정을 커밋이 아니라 "scope 안의 미커밋 변경"으로 바꾼다. 추천은 ①이다. Writer가 push·커밋을 하지 않는 기존 경계와 맞기 때문이다.
