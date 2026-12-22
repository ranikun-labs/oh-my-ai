// 반복 실패 장부 테스트 (RPL-534). 계약: docs/contracts/f4-execution-capability.md "반복 실패 장부".
// 테스트 상태 루트는 임시 디렉터리 아래에 두고, 저장소 밖에 있음을 확인한 뒤 사용한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  checkCodeRetry,
  evaluateFailure,
  LEDGER_FILE,
  MAX_EVENTS_PER_SCOPE,
  recordApproachChange,
  checkReleaseBlocker,
  evaluateScopeFailures,
  recordClear,
  recordFailure,
  renderCriticalReport,
} from "./lib/failure-ledger.mjs";
import {
  publishUserLocalStateAtomically,
  readUserLocalState,
  resolveUserLocalStateLocation,
} from "./lib/user-local-state.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const cli = path.join(here, "failure-ledger.mjs");
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oh-my-ai-failure-ledger."));
const repository = path.join(temporaryRoot, "repository");
const stateRoot = path.join(temporaryRoot, "state-root");
process.env.OH_MY_AI_STATE_ROOT = stateRoot;

const results = [];

function check(name, fn) {
  results.push({ name, fn });
}

function runCli(args) {
  const result = spawnSync(process.execPath, [cli, ...args, "--cwd", repository], {
    encoding: "utf8",
    env: process.env,
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function ledgerLocation() {
  return resolveUserLocalStateLocation(repository, LEDGER_FILE, { stateRootOverride: stateRoot });
}

function readEvents() {
  const text = readUserLocalState(ledgerLocation());
  return text === null ? [] : JSON.parse(text).events;
}

function readRawLedger() {
  return readUserLocalState(ledgerLocation());
}

function recordCli(scope, key, strategy, extra = []) {
  return runCli([
    "record", "--scope", scope, "--source", "writer",
    "--invariant-key", key, "--strategy", strategy,
    ...extra,
  ]);
}

// 여러 CLI 호출을 한 체인으로 묶어 순차 실행한다.
function spawnCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, "--cwd", repository], {
      env: process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", status => resolve({ status, stderr }));
  });
}

check("[기존 상태 실패 시나리오] 같은 키 2회째 실패는 STOP과 CRITICAL_REPORT를 낸다", () => {
  const first = recordCli("RPL-534-T1", "scope-leak:flag-default", "플래그 기본값 변경", ["--head-sha", "abcdef1"]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /ALLOW/);

  const second = recordCli("RPL-534-T1", "scope-leak:flag-default", "다른 파일에서 같은 값 재작성", [
    "--pr", "486", "--task", "RPL-534", "--impact", "미확인",
  ]);
  assert.equal(second.status, 2, second.stdout);
  for (const expected of [
    "CRITICAL_REPORT",
    "판정: STOP",
    "- PR: 486",
    "- Task: RPL-534",
    "반복 횟수: 2회 (invariant_key: scope-leak:flag-default)",
    "source=writer head_sha=abcdef1 strategy=플래그 기본값 변경",
    "기존 수정 전략: 플래그 기본값 변경 / 다른 파일에서 같은 값 재작성",
    "- 영향: 미확인",
    "- 새 해결 전략: 미정 — 다음 위임 전 approach-change 필요",
    "- Owner 결정 필요: false",
    "이 보고는 Owner 승인 요청이 아닙니다",
  ]) {
    assert.ok(second.stdout.includes(expected), `missing in report: ${expected}`);
  }
});

check("[기존 상태 실패 시나리오] 다른 invariant_key와 다른 scope는 서로 세지 않는다", () => {
  const a = recordCli("RPL-534-T2", "key-a", "전략 A");
  const b = recordCli("RPL-534-T2", "key-b", "전략 B");
  assert.equal(a.status, 0);
  assert.equal(b.status, 0, b.stdout);
  const otherScope = recordCli("RPL-534-T2-other", "key-a", "다른 scope의 같은 키");
  assert.equal(otherScope.status, 0, otherScope.stdout);
  const evaluated = evaluateFailure(repository, { scope: "RPL-534-T2", invariantKey: "key-b" }, { stateRootOverride: stateRoot });
  assert.equal(evaluated.status, "ALLOW");
  assert.equal(evaluated.occurrences, 1);
});

check("[기존 상태 실패 시나리오] approach-change 후에는 카운트가 새 전략 기준으로 리셋된다", () => {
  const scope = "RPL-534-T3";
  recordCli(scope, "reset-key", "1차 전략");
  const stopped = recordCli(scope, "reset-key", "1차 전략 재시도");
  assert.equal(stopped.status, 2);

  const change = runCli([
    "approach-change", "--scope", scope, "--invariant-key", "reset-key",
    "--by", "owner-test", "--reason", "같은 원인 반복", "--new-strategy", "새 전략 A",
    "--ref", "https://example.invalid/RPL-534",
  ]);
  assert.equal(change.status, 0, change.stderr);

  const afterChange = evaluateFailure(repository, { scope, invariantKey: "reset-key" }, { stateRootOverride: stateRoot });
  assert.equal(afterChange.status, "ALLOW");
  assert.equal(afterChange.code, "NO_FAILURE_RECORDED");

  const firstUnderNew = recordCli(scope, "reset-key", "새 전략 A 적용");
  assert.equal(firstUnderNew.status, 0, firstUnderNew.stdout);
  assert.match(firstUnderNew.stdout, /ALLOW \(FIRST_OCCURRENCE\): 기록 1회/);
});

check("[기존 상태 실패 시나리오] 새 전략에서도 같은 키가 2회째면 CHECKPOINT로 올린다", () => {
  const scope = "RPL-534-T4";
  recordCli(scope, "checkpoint-key", "전략 0");
  assert.equal(recordCli(scope, "checkpoint-key", "전략 0 재시도").status, 2);
  assert.equal(runCli([
    "approach-change", "--scope", scope, "--invariant-key", "checkpoint-key",
    "--by", "owner-test", "--reason", "전략 교체", "--new-strategy", "전략 1",
    "--ref", "https://example.invalid/RPL-534-T4",
  ]).status, 0);
  assert.equal(recordCli(scope, "checkpoint-key", "전략 1 적용").status, 0);

  const checkpoint = recordCli(scope, "checkpoint-key", "전략 1 재시도");
  assert.equal(checkpoint.status, 2, checkpoint.stdout);
  assert.ok(checkpoint.stdout.includes("CHECKPOINT (STRATEGY_REPEATED_CHECKPOINT)"));
  assert.ok(checkpoint.stdout.includes("- 새 해결 전략: 전략 1"));
  assert.ok(checkpoint.stdout.includes("이 보고는 Owner 승인 요청이 아닙니다"));
});

check("[기존 상태 실패 시나리오] invariant_key 누락은 STOP이 아니라 UNKNOWN이고 저장하지 않는다", () => {
  const scope = "RPL-534-T5";
  const before = readEvents().length;
  const recorded = runCli(["record", "--scope", scope, "--source", "ci", "--strategy", "키 없음"]);
  assert.equal(recorded.status, 0, recorded.stderr);
  assert.ok(recorded.stdout.includes("UNKNOWN(키 누락)"));
  assert.equal(readEvents().length, before, "키가 없는 실패는 장부에 쓰지 않아야 한다");

  const evaluated = runCli(["evaluate", "--scope", scope]);
  assert.equal(evaluated.status, 0);
  assert.ok(evaluated.stdout.includes("UNKNOWN(키 누락)"));

  const library = recordFailure(repository, { scope, source: "ci", strategy: "키 없음" }, { stateRootOverride: stateRoot });
  assert.equal(library.status, "UNKNOWN");
  assert.equal(library.recorded, false);
});

check("[기존 926c16f 시나리오] by 문자열만으로는 clear가 장부를 비우지 못하고 기록도 남기지 않는다", () => {
  // 기존 코드는 clear가 성공해 STOP 이력을 리셋했다. 수정 후에는 lib와 CLI 모두 종료 1로 거부한다.
  const scope = "RPL-534-T6";
  recordCli(scope, "clear-key", "전략 X");
  assert.equal(recordCli(scope, "clear-key", "전략 X 재시도").status, 2);
  const beforeCount = readEvents().length;

  const cleared = runCli(["clear", "--scope", scope, "--by", "owner-test", "--reason", "테스트용 초기화"]);
  assert.equal(cleared.status, 1, cleared.stdout);
  assert.ok(cleared.stderr.includes("clear_owner_recovery_required"));
  assert.ok(cleared.stderr.includes("Owner 수동 복구"));
  assert.throws(() => recordClear(repository, { scope, by: "owner-test", reason: "x" }, { stateRootOverride: stateRoot }),
    error => error.code === "clear_owner_recovery_required");
  assert.equal(readEvents().length, beforeCount, "거부된 clear는 어떤 이벤트도 남기지 않는다");

  const stillStopped = recordCli(scope, "clear-key", "초기화 시도 후 재실패");
  assert.equal(stillStopped.status, 2, "초기화가 거부됐으므로 같은 키는 계속 정지 판정을 받는다");
});

check("[기존 926c16f 시나리오] CHECKPOINT 상태에서는 approach-change가 거부되고 CHECKPOINT가 유지된다", () => {
  // 기존 코드는 approach-change로 CHECKPOINT를 풀 수 있었다. 수정 후에는 거부한다.
  const scope = "RPL-534-T14";
  recordCli(scope, "cp-hold", "전략 P");
  assert.equal(recordCli(scope, "cp-hold", "전략 P 재시도").status, 2);
  assert.equal(runCli(["approach-change", "--scope", scope, "--invariant-key", "cp-hold", "--by", "o", "--reason", "r", "--new-strategy", "전략 Q", "--ref", "ref"]).status, 0);
  assert.equal(recordCli(scope, "cp-hold", "전략 Q 적용").status, 0);
  assert.equal(recordCli(scope, "cp-hold", "전략 Q 재시도").status, 2);

  const blocked = runCli(["approach-change", "--scope", scope, "--invariant-key", "cp-hold", "--by", "o", "--reason", "r", "--new-strategy", "전략 R", "--ref", "ref"]);
  assert.equal(blocked.status, 1, blocked.stdout);
  assert.ok(blocked.stderr.includes("approach_change_checkpoint_active"));

  const evaluated = runCli(["evaluate", "--scope", scope, "--invariant-key", "cp-hold"]);
  assert.equal(evaluated.status, 2);
  assert.ok(evaluated.stdout.includes("CHECKPOINT (STRATEGY_REPEATED_CHECKPOINT)"));
});

check("[기존 926c16f 시나리오] STOP 후 approach-change라도 직전 전략과 정규화하면 같으면 거부한다", () => {
  // 기존 코드는 같은 전략을 새 전략으로 받아들여 카운트만 리셋했다. 수정 후에는 공백·대소문자 차이를 무시하고 거부한다.
  const scope = "RPL-534-T15";
  recordCli(scope, "dup-key", "  전략   Z ");
  assert.equal(recordCli(scope, "dup-key", "전략 z 재시도").status, 2);
  const duplicate = runCli(["approach-change", "--scope", scope, "--invariant-key", "dup-key", "--by", "o", "--reason", "r", "--new-strategy", "전략 Z", "--ref", "ref"]);
  assert.equal(duplicate.status, 1, duplicate.stdout);
  assert.ok(duplicate.stderr.includes("approach_change_duplicate_strategy"));
  const fresh = runCli(["approach-change", "--scope", scope, "--invariant-key", "dup-key", "--by", "o", "--reason", "r", "--new-strategy", "완전히 다른 전략", "--ref", "ref"]);
  assert.equal(fresh.status, 0, fresh.stderr);
});

check("[기존 926c16f 시나리오] 손상 이벤트(키 누락·알 수 없는 kind·추가 필드)는 거짓 ALLOW가 아니라 손상으로 멈춘다", () => {
  // 기존 코드는 invariant_key가 없는 이벤트를 조용히 무시해 ALLOW를 냈다. 수정 후에는 전체 파일을 거부한다.
  const original = readRawLedger() ?? JSON.stringify({ version: 1, events: [] });
  const base = JSON.parse(original);
  const seqBase = base.events.length;
  const injections = [
    { seq: seqBase + 1, ts: new Date().toISOString(), scope: "rpl-534-t16", kind: "failure", source: "ci", class: null, strategy: "키 없음", head_sha: null },
    { seq: seqBase + 1, ts: new Date().toISOString(), scope: "rpl-534-t16", kind: "allow", invariant_key: "x", strategy: "y" },
    { seq: seqBase + 1, ts: new Date().toISOString(), scope: "rpl-534-t16", kind: "failure", invariant_key: "x", source: "ci", class: null, strategy: "y", head_sha: null, extra: "unexpected" },
  ];
  try {
    for (const injected of injections) {
      publishUserLocalStateAtomically(ledgerLocation(), JSON.stringify({ version: 1, events: [...base.events, injected] }));
      const before = readRawLedger();
      const outcome = recordCli("RPL-534-T16", "dmg-key", "손상 주입 후 기록");
      assert.equal(outcome.status, 1, `손상 이벤트가 거부되지 않았다: ${JSON.stringify(injected)}`);
      assert.ok(outcome.stderr.includes("ledger_corrupt"));
      assert.equal(readRawLedger(), before, "손상된 파일을 덮어쓰면 안 된다");
    }
  } finally {
    publishUserLocalStateAtomically(ledgerLocation(), original);
  }
});

check("scope 정규화: 대문자 Jira 키는 그대로, 소문자 Jira 형태는 거부, 그 밖은 소문자로 저장한다", () => {
  assert.throws(() => recordFailure(repository, { scope: "rpl-534", source: "ci", invariantKey: "scope-norm-a", strategy: "x" },
    { stateRootOverride: stateRoot }), error => error.code === "scope_invalid");
  const jira = recordFailure(repository, { scope: "RPL-534", source: "ci", invariantKey: "scope-norm-b", strategy: "x" },
    { stateRootOverride: stateRoot });
  assert.equal(jira.scope, "RPL-534");
  const task = recordFailure(repository, { scope: "Task.A", source: "ci", invariantKey: "scope-norm-c", strategy: "x" },
    { stateRootOverride: stateRoot });
  assert.equal(task.scope, "task.a");
});

check("[기존 상태 실패 시나리오] 두 프로세스가 동시에 record해도 기록이 유실되지 않는다", async () => {
  const before = readEvents().length;
  const perProcess = 12;
  const chain = scope => (async () => {
    for (let index = 0; index < perProcess; index += 1) {
      const outcome = await spawnCli([
        "record", "--scope", scope, "--source", "writer",
        "--invariant-key", `par-${index}`, "--strategy", `병렬 기록 ${index}`,
      ]);
      assert.equal(outcome.status, 0, outcome.stderr);
    }
  })();
  await Promise.all([chain("RPL-534-T7a"), chain("RPL-534-T7b")]);

  const events = readEvents();
  assert.equal(events.length, before + perProcess * 2, "동시 기록 중 일부가 유실됐다");
  const seqs = new Set(events.map(event => event.seq));
  assert.equal(seqs.size, events.length, "seq가 중복되면 안 된다");
});

check("[기존 상태 실패 시나리오] 비밀처럼 보이는 전략과 저장 대상이 아닌 필드는 저장하지 않는다", () => {
  const before = readEvents().length;
  const rejected = runCli([
    "record", "--scope", "RPL-534-T8", "--source", "writer",
    "--invariant-key", "secret-key", "--strategy", "api_key=abc123 로 재시도",
  ]);
  assert.equal(rejected.status, 1);
  assert.ok(rejected.stderr.includes("sensitive_text_rejected"));
  assert.equal(readEvents().length, before);

  recordFailure(repository, {
    scope: "RPL-534-T8",
    source: "ci",
    invariantKey: "prompt-leak-key",
    strategy: "정상 전략",
    prompt: "PROMPT_MARKER_ZZ",
    output: "OUTPUT_MARKER_ZZ",
  }, { stateRootOverride: stateRoot });
  const raw = readRawLedger();
  assert.equal(raw.includes("PROMPT_MARKER_ZZ"), false, "프롬프트는 저장하지 않는다");
  assert.equal(raw.includes("OUTPUT_MARKER_ZZ"), false, "명령 출력은 저장하지 않는다");
});

check("invariant_key 형식 위반은 저장 전에 거부한다", () => {
  const before = readEvents().length;
  const rejected = runCli(["record", "--scope", "RPL-534-T9", "--source", "writer", "--invariant-key", "Bad Key!", "--strategy", "x"]);
  assert.equal(rejected.status, 1);
  assert.ok(rejected.stderr.includes("invariant_key_invalid"));
  assert.equal(readEvents().length, before);
});

check("approach-change는 invariant_key가 필요하다", () => {
  assert.throws(() => recordApproachChange(repository, {
    scope: "RPL-534-T10", by: "o", reason: "r", newStrategy: "n", ref: "ref",
  }, { stateRootOverride: stateRoot }), error => error.code === "invariant_key_missing");
});

check("[기존 상태 실패 시나리오] 손상된 장부는 빈 장부로 덮어쓰지 않고 실패 닫힘으로 멈춘다", () => {
  publishUserLocalStateAtomically(ledgerLocation(), "not json");
  const outcome = recordCli("RPL-534-T11", "corrupt-key", "손상 테스트");
  assert.equal(outcome.status, 1);
  assert.ok(outcome.stderr.includes("ledger_corrupt"));
  assert.equal(readRawLedger(), "not json");
  publishUserLocalStateAtomically(ledgerLocation(), JSON.stringify({ version: 1, events: [] }));
});

check("scope당 상한을 넘기면 기록을 거부한다", () => {
  const scope = "RPL-534-T12";
  for (let index = 0; index < MAX_EVENTS_PER_SCOPE; index += 1) {
    recordFailure(repository, { scope, source: "ci", invariantKey: `cap-${index}`, strategy: "상한 테스트" }, { stateRootOverride: stateRoot });
  }
  const before = readEvents().length;
  assert.throws(() => recordFailure(repository, {
    scope, source: "ci", invariantKey: "cap-over", strategy: "상한 초과",
  }, { stateRootOverride: stateRoot }), error => error.code === "scope_entry_limit"
    && error.message.includes("CRITICAL")
    && error.message.includes("자동 삭제 없음")
    && error.message.includes("Owner 수동 복구"));
  assert.equal(readEvents().length, before, "상한 도달 시 기존 기록을 건드리면 안 된다");
});

check("[기존 926c16f 시나리오] 같은 scope·같은 키를 두 프로세스가 동시에 record하면 하나는 ALLOW, 하나는 STOP이다", async () => {
  // 기존 코드는 같은 키의 두 기록이 판정 없이 저장될 수 있었다. 락 아래 판정·기록으로 정확히 하나만 정지가 나온다.
  const scope = "RPL-534-N1";
  const outcomes = await Promise.all([
    spawnCli(["record", "--scope", scope, "--source", "writer", "--invariant-key", "n1-race", "--strategy", "경쟁 A"]),
    spawnCli(["record", "--scope", scope, "--source", "writer", "--invariant-key", "n1-race", "--strategy", "경쟁 B"]),
  ]);
  assert.deepEqual(outcomes.map(item => item.status).sort(), [0, 2], JSON.stringify(outcomes));
  const events = readEvents().filter(event => event.scope === "rpl-534-n1" && event.invariant_key === "n1-race");
  assert.equal(events.length, 2);
});

check("[기존 97328e6 시나리오] 배열·숫자 필드는 RegExp 통과로 ALLOW가 되지 않고 손상으로 멈추며 파일은 불변이다", () => {
  // 기존 코드는 RegExp.test()가 배열을 문자열로 바꿔 통과시켜, 키가 count에서 빠지고 ALLOW(종료 0)가 나왔다.
  const original = readRawLedger() ?? JSON.stringify({ version: 1, events: [] });
  const base = JSON.parse(original);
  const common = { seq: base.events.length + 1, ts: new Date().toISOString(), scope: "rpl-534-r3a", kind: "failure" };
  const injections = [
    { ...common, invariant_key: ["repeat-key"], source: "ci", class: null, strategy: "배열 키", head_sha: null },
    { ...common, invariant_key: 12345, source: "ci", class: null, strategy: "숫자 키", head_sha: null },
    { ...common, invariant_key: "repeat-key", source: "ci", class: ["code"], strategy: "배열 class", head_sha: null },
    { ...common, invariant_key: "repeat-key", source: "ci", class: null, strategy: "숫자 sha", head_sha: 1234567 },
  ];
  try {
    for (const injected of injections) {
      publishUserLocalStateAtomically(ledgerLocation(), JSON.stringify({ version: 1, events: [...base.events, injected] }));
      const before = readRawLedger();
      const outcome = recordCli("RPL-534-R3A", "repeat-key", "배열·숫자 손상 주입 후 기록");
      assert.equal(outcome.status, 1, `손상 필드가 통과했다: ${JSON.stringify(injected)} / stdout=${outcome.stdout}`);
      assert.ok(outcome.stderr.includes("ledger_corrupt"));
      assert.equal(readRawLedger(), before, "손상된 파일을 덮어쓰면 안 된다");
    }
  } finally {
    publishUserLocalStateAtomically(ledgerLocation(), original);
  }
});

check("[기존 97328e6 시나리오] 같은 키 2건 중 하나가 배열로 손상되면 ALLOW가 아니라 종료 1이다", () => {
  const original = readRawLedger() ?? JSON.stringify({ version: 1, events: [] });
  const base = JSON.parse(original);
  const seq = base.events.length;
  const ts = new Date().toISOString();
  const scope = "rpl-534-r3b";
  const valid = { seq: seq + 1, ts, scope, kind: "failure", invariant_key: "pair-key", source: "ci", class: null, strategy: "정상 1", head_sha: null };
  const broken = { seq: seq + 2, ts, scope, kind: "failure", invariant_key: ["pair-key"], source: "ci", class: null, strategy: "손상 2", head_sha: null };
  try {
    publishUserLocalStateAtomically(ledgerLocation(), JSON.stringify({ version: 1, events: [...base.events, valid, broken] }));
    const before = readRawLedger();
    const evaluated = runCli(["evaluate", "--scope", "RPL-534-R3B", "--invariant-key", "pair-key"]);
    assert.equal(evaluated.status, 1, `손상 이벤트가 있는데 판정이 나왔다: ${evaluated.stdout}`);
    assert.ok(evaluated.stderr.includes("ledger_corrupt"));
    const recorded = recordCli("RPL-534-R3B", "pair-key", "정상 3");
    assert.equal(recorded.status, 1, `기록이 ALLOW(종료 0)로 통과했다: ${recorded.stdout}`);
    assert.equal(readRawLedger(), before, "손상된 파일을 덮어쓰면 안 된다");
  } finally {
    publishUserLocalStateAtomically(ledgerLocation(), original);
  }
});

// RPL-534 (a): SAME_CODE_TREE를 장부 게이트에 연결한다. 실패한 tree와 다음 시도 tree가 같으면 재시도를 멈춘다.
const TREE_A = "a".repeat(40);
const TREE_B = "b".repeat(40);
check("[RPL-534 (a)] 같은 tree로 다시 시도하려 하면 retry-check가 SAME_CODE_TREE로 멈춘다", () => {
  const scope = "RPL-534-SAMETREE";
  const recorded = runCli(["record", "--scope", scope, "--source", "writer", "--invariant-key", "tree-key",
    "--strategy", "첫 시도", "--head-sha", TREE_A]);
  assert.equal(recorded.status, 0, recorded.stderr);
  const same = runCli(["retry-check", "--scope", scope, "--invariant-key", "tree-key", "--candidate-head-sha", TREE_A]);
  assert.equal(same.status, 2, same.stdout);
  assert.match(same.stdout, /SAME_CODE_TREE/);
  assert.match(same.stdout, /판정: STOP \(SAME_CODE_TREE\)/);
});

check("[RPL-534 (a)] 다른 tree 후보는 retry-check를 통과(ALLOW)하고, 실패 기록이 없으면 ALLOW다", () => {
  const scope = "RPL-534-SAMETREE-DIFF";
  const none = runCli(["retry-check", "--scope", scope, "--invariant-key", "tree-key", "--candidate-head-sha", TREE_B]);
  assert.equal(none.status, 0, none.stdout);
  assert.match(none.stdout, /ALLOW/);
  runCli(["record", "--scope", scope, "--source", "writer", "--invariant-key", "tree-key",
    "--strategy", "첫 시도", "--head-sha", TREE_A]);
  const diff = runCli(["retry-check", "--scope", scope, "--invariant-key", "tree-key", "--candidate-head-sha", TREE_B]);
  assert.equal(diff.status, 0, diff.stdout);
  assert.match(diff.stdout, /ALLOW/);
});

check("[RPL-534 (a)] retry-check는 후보 tree 없이 실행할 수 없고 장부 판정 함수가 같은 결과를 준다", () => {
  const scope = "RPL-534-SAMETREE-LIB";
  const missing = runCli(["retry-check", "--scope", scope, "--invariant-key", "tree-key"]);
  assert.equal(missing.status, 1, missing.stdout);
  runCli(["record", "--scope", scope, "--source", "writer", "--invariant-key", "tree-key",
    "--strategy", "첫 시도", "--head-sha", TREE_A]);
  const lib = checkCodeRetry(repository, { scope, invariantKey: "tree-key", candidateHeadSha: TREE_A },
    { stateRootOverride: stateRoot });
  assert.equal(lib.status, "STOP");
  assert.equal(lib.code, "SAME_CODE_TREE");
  assert.equal(lib.retry_allowed, false);
});

// RPL-534 사례 5: 출시 핵심 경로 차단(release_blocker)은 묶음 종료를 기다리지 않고 즉시 CRITICAL_REPORT로 보고한다.
check("[RPL-534 사례 5] --release-blocker 기록은 CRITICAL_REPORT를 내고 exit 2로 끝나며 표식을 저장한다", () => {
  const scope = "RPL-534-RB1";
  const result = recordCli(scope, "rb-key-1", "출시 차단 원인 기록", ["--release-blocker", "--pr", "451", "--impact", "출시 핵심 경로 차단"]);
  assert.equal(result.status, 2, result.stdout + result.stderr);
  for (const expected of [
    "CRITICAL_REPORT",
    "판정: STOP (RELEASE_BLOCKER)",
    "- PR: 451",
    "- 영향: 출시 핵심 경로 차단",
    "- 근본 원인 확인: UNKNOWN",
  ]) {
    assert.ok(result.stdout.includes(expected), `${expected} 누락: ${result.stdout}`);
  }
  const stored = readEvents().find(event => event.scope === scope.toLowerCase());
  assert.equal(stored.release_blocker, true, "표식이 저장 항목에 남아야 한다");
});

check("[RPL-534 사례 5] 표식이 없는 기록은 기존대로 exit 0이고 표식 필드를 남기지 않는다", () => {
  const scope = "RPL-534-RB0";
  const result = recordCli(scope, "rb-key-0", "일반 실패 기록");
  assert.equal(result.status, 0, result.stdout);
  assert.ok(!result.stdout.includes("CRITICAL_REPORT"));
  const stored = readEvents().find(event => event.scope === scope.toLowerCase());
  assert.ok(!("release_blocker" in stored), "표식 없는 기록에 필드가 생기면 안 된다");
});

check("[RPL-534 사례 5] 표식이 남은 키는 retry-check가 다른 tree 후보여도 RELEASE_BLOCKER로 STOP하고 CRITICAL_REPORT를 낸다", () => {
  const scope = "RPL-534-RB2";
  const recorded = recordCli(scope, "rb-key-2", "출시 차단 기록", ["--release-blocker"]);
  assert.equal(recorded.status, 2, recorded.stdout);
  const retry = runCli(["retry-check", "--scope", scope, "--invariant-key", "rb-key-2", "--candidate-head-sha", TREE_B]);
  assert.equal(retry.status, 2, retry.stdout);
  assert.match(retry.stdout, /CRITICAL_REPORT/);
  assert.match(retry.stdout, /판정: STOP \(RELEASE_BLOCKER\)/);
});

check("[RPL-534 사례 5] checkReleaseBlocker는 scope에 표식이 있을 때만 RELEASE_BLOCKER를 돌려준다", () => {
  const scope = "RPL-534-RB3";
  const before = checkReleaseBlocker(repository, { scope }, { stateRootOverride: stateRoot });
  assert.equal(before.code, "NO_RELEASE_BLOCKER");
  recordCli(scope, "rb-key-3", "출시 차단 기록", ["--release-blocker"]);
  const after = checkReleaseBlocker(repository, { scope }, { stateRootOverride: stateRoot });
  assert.equal(after.status, "STOP");
  assert.equal(after.code, "RELEASE_BLOCKER");
  const other = checkReleaseBlocker(repository, { scope: "RPL-534-RB3-OTHER" }, { stateRootOverride: stateRoot });
  assert.equal(other.status, "ALLOW");
});

// RPL-534 사례 6: 사전 게이트(evaluateScopeFailures)는 scope에 남은 출시 차단을 실행 전에 STOP으로 막는다.
// 같은 scope의 approach-change로 풀리지 않고, CHECKPOINT가 함께 있으면 CHECKPOINT가 우선한다.
const gateOptions = { stateRootOverride: stateRoot };
function recordGateFailure(scope, key, strategy, extra = {}) {
  return recordFailure(repository, { scope, source: "writer", invariantKey: key, strategy, ...extra }, gateOptions);
}

check("[RPL-534 사례 6] 출시 차단이 기록된 scope는 사전 게이트 판정이 RELEASE_BLOCKER STOP이다", () => {
  const scope = "RPL-534-G1";
  recordGateFailure(scope, "g1-key", "출시 차단 기록", { releaseBlocker: true });
  const decision = evaluateScopeFailures(repository, { scope }, gateOptions);
  assert.equal(decision.status, "STOP");
  assert.equal(decision.code, "RELEASE_BLOCKER");
  assert.equal(decision.scope, "rpl-534-g1", "scope는 정규화(소문자)되어 판정에 실린다");
});

check("[RPL-534 사례 6] approach-change를 기록해도 출시 차단 STOP은 풀리지 않는다", () => {
  const scope = "RPL-534-G2";
  recordGateFailure(scope, "g2-key", "출시 차단 기록", { releaseBlocker: true });
  recordApproachChange(repository, { scope, invariantKey: "g2-key", by: "owner", reason: "새 전략",
    newStrategy: "새 접근", ref: "RPL-534" }, gateOptions);
  const decision = evaluateScopeFailures(repository, { scope }, gateOptions);
  assert.equal(decision.status, "STOP");
  assert.equal(decision.code, "RELEASE_BLOCKER");
});

check("[RPL-534 사례 6] 출시 차단과 CHECKPOINT가 함께 있으면 CHECKPOINT가 우선한다", () => {
  const scope = "RPL-534-G3";
  recordGateFailure(scope, "g3-key", "전략 A");
  recordGateFailure(scope, "g3-key", "전략 B");
  recordApproachChange(repository, { scope, invariantKey: "g3-key", by: "owner", reason: "새 전략",
    newStrategy: "전략 C", ref: "RPL-534" }, gateOptions);
  recordGateFailure(scope, "g3-key", "전략 D");
  recordGateFailure(scope, "g3-key", "전략 E");
  recordGateFailure(scope, "g3-rb", "출시 차단 기록", { releaseBlocker: true });
  const decision = evaluateScopeFailures(repository, { scope }, gateOptions);
  assert.equal(decision.status, "CHECKPOINT");
  assert.equal(decision.code, "STRATEGY_REPEATED_CHECKPOINT");
});

check("[RPL-534 사례 6] 출시 차단이 없는 기존 판정은 바뀌지 않는다", () => {
  const scope = "RPL-534-G4";
  recordGateFailure(scope, "g4-key", "전략 A");
  recordGateFailure(scope, "g4-key", "전략 B");
  const stop = evaluateScopeFailures(repository, { scope }, gateOptions);
  assert.equal(stop.status, "STOP");
  assert.notEqual(stop.code, "RELEASE_BLOCKER");
  const none = evaluateScopeFailures(repository, { scope: "RPL-534-G4-EMPTY" }, gateOptions);
  assert.equal(none.status, "ALLOW");
  assert.equal(none.code, "NO_ACTIVE_STOP");
});

// RPL-534 요구 3: 출시 차단 보고는 반복 실패 문구 대신 출시 차단 문구를 쓴다. 일반 STOP 보고는 그대로다.
check("[RPL-534 요구 3] 출시 차단 보고는 반복 문구 없이 차단 사실·Writer 금지·재시도 금지를 말한다", () => {
  const blocked = { status: "STOP", code: "RELEASE_BLOCKER", scope: "RPL-REPORT-1", invariant_key: "rb-report",
    occurrences: 1, evidence: [{ seq: 1, ts: "2026-12-19T00:00:00.000Z", source: "ci", head_sha: null, strategy: "차단" }],
    approach_change: null, retry_allowed: false };
  const text = renderCriticalReport(blocked, {});
  assert.match(text, /출시 차단\(RELEASE_BLOCKER\)/);
  assert.match(text, /Owner 결정 전까지 Writer 실행 금지/);
  assert.match(text, /AI는 재시도하지 않는다/);
  assert.doesNotMatch(text, /같은 원인\(invariant_key: rb-report\)의 반복 실패/);
  assert.doesNotMatch(text, /반복 횟수/);
  const repeat = { ...blocked, code: "STOP", retry_allowed: undefined };
  const plain = renderCriticalReport(repeat, {});
  assert.match(plain, /같은 원인\(invariant_key: rb-report\)의 반복 실패/);
  assert.match(plain, /반복 횟수: 1회/);
});

// RPL-534: 검수 지적 번호는 라운드마다 바뀌므로 원인 키로 쓰면 반복이 세어지지 않는다. 새 검수 기록에서만 거부한다.
function recordSource(scope, source, key) {
  return recordFailure(repository, { scope, source, invariantKey: key, strategy: "키 규칙" }, gateOptions);
}

check("[RPL-534 지적 번호 키] 검수 기록의 지적 번호 키는 저장하지 않고 안내와 함께 거부한다", () => {
  const before = readRawLedger();
  for (const key of ["finding:f-1", "finding:scope-gate", "f-01", "f_12", "f-123", "finding-3", "finding12",
    "review:f-07", "oauth:f-07:callback", "f-07-callback", "review:major:m-01", "b-2", "n-3", "p-1"]) {
    assert.throws(() => recordSource("RPL-534-FID1", "review", key),
      error => error.code === "invariant_key_unstable" && /review:major:scope-gate/.test(error.message), key);
  }
  assert.equal(readRawLedger(), before, "거부한 기록은 장부를 바꾸지 않는다");
});

check("[RPL-534 지적 번호 키] 안정적인 검수 키와 검수가 아닌 source의 키는 그대로 기록한다", () => {
  for (const key of ["review:major:scope-gate", "oauth:consent-binding", "f4:auto-continue", "utf-8", "pdf-1",
    "n-1-query", "crypto:p-256", "findings-count", "auto-review:request:400", "rpl-534"]) {
    assert.equal(recordSource("RPL-534-FID2", "review", key).recorded, true, key);
  }
  for (const source of ["writer", "ci"]) {
    for (const key of ["finding:f-1", "f-1", "m-01"]) {
      assert.equal(recordSource(`RPL-534-FID2-${source}`, source, key).recorded, true, `${source} ${key}`);
    }
  }
  assert.equal(recordFailure(repository, { scope: "RPL-534-FID2", source: "review", strategy: "키 없음" }, gateOptions).status,
    "UNKNOWN", "키 누락은 기존대로 UNKNOWN이다");
});

check("[RPL-534 지적 번호 키] 하이픈 없이 붙여 쓴 지적 번호도 검수 원인 키로 받지 않는다", () => {
  const scope = "task:finding-id-compact";
  const accepted = [];
  for (const key of ["f07", "f7", "f123", "m01", "b2", "n1", "p1", "b64", "review:f07", "review:major:m01", "review:m1",
    "auto-review:minor:n2", "oauth:f07:callback"]) {
    try {
      recordFailure(repository, { scope, source: "review", invariantKey: key, strategy: "수정" }, gateOptions);
      accepted.push(key);
    } catch (error) {
      assert.equal(error.code, "invariant_key_unstable", key);
    }
  }
  assert.deepEqual(accepted, []);
  // 대문자는 키 형식 검사에서 먼저 거부된다.
  assert.throws(() => recordFailure(repository, { scope, source: "review", invariantKey: "F7", strategy: "수정" }, gateOptions),
    (error) => error.code === "invariant_key_invalid");
});

check("[RPL-534 지적 번호 키] 번호처럼 보여도 설명이 붙은 원인 이름은 그대로 기록한다", () => {
  for (const [index, key] of ["p256-key-mismatch", "m1-mac-path", "b64-decode", "f16-overflow", "n1-query", "p256",
    "crypto:p256", "crypto:b64", "latency:p99", "dtype:f16", "review:major:b64-decode", "review:f16-overflow"].entries()) {
    const result = recordFailure(repository, { scope: `task:named-cause-${index}`, source: "review", invariantKey: key,
      strategy: "수정" }, gateOptions);
    assert.equal(result.warning ?? null, null, key);
  }
});

check("[RPL-534 지적 번호 키] 출시 차단 표식은 지적 번호 키여도 저장하고 STOP하며 안정적인 키를 쓰라고 경고한다", () => {
  const scope = "RPL-534-FID4";
  const result = recordFailure(repository, { scope, source: "review", invariantKey: "finding:f-1", strategy: "출시 차단",
    releaseBlocker: true }, gateOptions);
  assert.deepEqual([result.status, result.code, result.recorded], ["STOP", "RELEASE_BLOCKER", true]);
  assert.match(result.warning, /review:major:scope-gate/);
  assert.equal(evaluateScopeFailures(repository, { scope }, gateOptions).code, "RELEASE_BLOCKER");
  const stable = recordFailure(repository, { scope, source: "review", invariantKey: "review:major:scope-gate",
    strategy: "출시 차단", releaseBlocker: true }, gateOptions);
  assert.ok(!("warning" in stable), "안정적인 키에는 경고가 없다");
});

check("[RPL-534 지적 번호 키] CLI도 출시 차단은 저장·STOP·경고하고, 일반 검수 기록은 계속 거부한다", () => {
  const scope = "RPL-534-FID5";
  const args = ["record", "--scope", scope, "--source", "review", "--invariant-key", "f-07", "--strategy", "수정"];
  const rejected = runCli(args);
  assert.equal(rejected.status, 1, rejected.stdout);
  assert.match(rejected.stderr, /invariant_key_unstable/);
  assert.equal(readEvents().filter(event => event.scope === scope.toLowerCase()).length, 0);
  const blocked = runCli([...args, "--release-blocker"]);
  assert.equal(blocked.status, 2, blocked.stdout + blocked.stderr);
  assert.match(blocked.stdout, /판정: STOP \(RELEASE_BLOCKER\)/);
  assert.match(blocked.stderr, /경고.*f-07.*review:major:scope-gate/);
  const stored = readEvents().filter(event => event.scope === scope.toLowerCase());
  assert.equal(stored.length, 1);
  assert.equal(stored[0].release_blocker, true);
});

check("[RPL-534 지적 번호 키] 이미 저장된 지적 번호 기록은 손상으로 보지 않고 판정과 전략 변경이 그대로 된다", () => {
  const scope = "rpl-534-fid3";
  const original = readRawLedger() ?? JSON.stringify({ version: 1, events: [] });
  const { events } = JSON.parse(original);
  const old = [1, 2].map(number => ({ seq: events.length + number, ts: new Date().toISOString(), scope, kind: "failure",
    invariant_key: "finding:f-1", source: "review", class: null, strategy: `옛 전략 ${number}`, head_sha: null }));
  try {
    publishUserLocalStateAtomically(ledgerLocation(), JSON.stringify({ version: 1, events: [...events, ...old] }));
    assert.equal(evaluateFailure(repository, { scope, invariantKey: "finding:f-1" }, gateOptions).status, "STOP");
    assert.equal(evaluateScopeFailures(repository, { scope }, gateOptions).status, "STOP");
    assert.equal(recordApproachChange(repository, { scope, invariantKey: "finding:f-1", by: "owner", reason: "새 전략",
      newStrategy: "새 접근", ref: "RPL-534" }, gateOptions).status, "RECORDED");
    assert.equal(recordSource(scope, "review", "review:major:scope-gate").recorded, true, "옛 기록 뒤에도 새 기록이 된다");
  } finally {
    publishUserLocalStateAtomically(ledgerLocation(), original);
  }
});

function cliAt(cwd, args, env = process.env) {
  return spawnSync(process.execPath, [cli, ...args, "--cwd", cwd], { encoding: "utf8", env });
}

function addWorktree(name) {
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=ledger-test", "-c", "user.email=ledger@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { cwd: repository, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("commit", "-q", "--allow-empty", "-m", "base");
  const worktree = path.join(temporaryRoot, name);
  git("worktree", "add", "-q", "--detach", worktree);
  return worktree;
}

function recordReview(cwd, scope, key, strategy, env) {
  return cliAt(cwd, ["record", "--scope", scope, "--source", "review", "--invariant-key", key, "--strategy", strategy], env);
}

function changeAt(cwd, scope, key, strategy) {
  return cliAt(cwd, ["approach-change", "--scope", scope, "--invariant-key", key,
    "--by", "o", "--reason", "r", "--new-strategy", strategy, "--ref", "ref"]);
}

check("[RPL-534 worktree 공유] 예전 worktree별 파일의 STOP·CHECKPOINT는 계속 막고 파일은 그대로 남는다", () => {
  const worktree = addWorktree("legacy-worktree");
  const key = "legacy:cause";
  // 라이브러리를 worktree 경로로 직접 부르면 예전 CLI와 같은 worktree별 파일에 쓴다.
  const old = (scope, strategy) => recordFailure(worktree, { scope, source: "review", invariantKey: key, strategy }, gateOptions);
  for (const scope of ["legacy.stop", "legacy.checkpoint"]) {
    old(scope, "옛 1");
    old(scope, "옛 2");
  }
  recordApproachChange(worktree, { scope: "legacy.checkpoint", invariantKey: key, by: "o", reason: "r",
    newStrategy: "옛 3", ref: "ref" }, gateOptions);
  old("legacy.checkpoint", "옛 3");
  old("legacy.checkpoint", "옛 4");
  const legacyFile = resolveUserLocalStateLocation(worktree, LEDGER_FILE, gateOptions).filePath;
  const before = fs.readFileSync(legacyFile, "utf8");

  for (const [scope, status] of [["legacy.stop", "STOP"], ["legacy.checkpoint", "CHECKPOINT"]]) {
    const target = ["--scope", scope, "--invariant-key", key];
    const blocked = () => {
      for (const args of [["evaluate", ...target], ["retry-check", ...target, "--candidate-head-sha", "abcdef1"]]) {
        const result = cliAt(worktree, args);
        assert.equal(result.status, 2, result.stdout + result.stderr);
      }
    };
    blocked();
    const recorded = recordReview(worktree, scope, key, "새 기록");
    assert.equal(recorded.status, 2, recorded.stdout + recorded.stderr);
    assert.ok(recorded.stdout.includes(`판정: ${status} (`), recorded.stdout);
    assert.equal(readEvents().filter(event => event.scope === scope).length, 1, "새 기록은 공유 장부에 남는다");
    blocked();
  }
  const rejected = changeAt(worktree, "legacy.checkpoint", key, "완전히 새 전략");
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /approach_change_checkpoint_active/);
  assert.equal(changeAt(worktree, "legacy.stop", key, "옛 1").status, 1, "예전 전략의 반복은 거부한다");
  assert.equal(fs.readFileSync(legacyFile, "utf8"), before, "예전 파일은 바뀌지 않는다");

  // 예전 STOP은 기존처럼 전략 변경으로 풀 수 있어야 한다. 전략 변경은 공유 장부에만 남는다.
  const changed = changeAt(worktree, "legacy.stop", key, "완전히 새 전략");
  assert.equal(changed.status, 0, changed.stderr);
  assert.equal(cliAt(worktree, ["evaluate", "--scope", "legacy.stop", "--invariant-key", key]).status, 0);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), before);

  fs.writeFileSync(legacyFile, "{");
  const count = readEvents().length;
  assert.equal(recordReview(worktree, "legacy.stop", key, "손상 뒤 기록").status, 1);
  assert.equal(readEvents().length, count, "예전 파일이 손상되면 기록 전에 멈춘다");
});

// 예전 파일에 STOP(전략 A, B)을 만들고 그 worktree의 상태를 읽는 도구를 돌려준다.
function legacyStop(name) {
  const worktree = addWorktree(name);
  const scope = `${name}:task`;
  const key = "legacy:partial";
  for (const strategy of ["전략 A", "전략 B"]) {
    recordFailure(worktree, { scope, source: "review", invariantKey: key, strategy }, gateOptions);
  }
  const legacyFile = resolveUserLocalStateLocation(worktree, LEDGER_FILE, gateOptions).filePath;
  return {
    worktree, scope, key, legacyFile,
    legacyText: () => fs.readFileSync(legacyFile, "utf8"),
    change: strategy => changeAt(worktree, scope, key, strategy),
    evaluate: () => cliAt(worktree, ["evaluate", "--scope", scope, "--invariant-key", key]).status,
  };
}

check("[RPL-534 전략 변경] 공유 장부와 예전 파일 중 하나라도 거부하면 양쪽 모두 바뀌지 않고 계속 막는다", () => {
  const { worktree, scope, key, legacyText, change, evaluate } = legacyStop("reject-worktree");
  assert.equal(recordReview(worktree, scope, key, "전략 C").status, 2);
  const before = [readRawLedger(), legacyText()];
  // 전략 C는 공유 장부만, 전략 A는 예전 파일만 이미 시도한 전략이다.
  for (const strategy of ["전략 C", "전략 A"]) {
    const rejected = change(strategy);
    assert.equal(rejected.status, 1, rejected.stdout);
    assert.match(rejected.stderr, /approach_change_duplicate_strategy/);
    assert.equal(evaluate(), 2, `${strategy} 거부 뒤에도 막혀 있어야 한다`);
    assert.deepEqual([readRawLedger(), legacyText()], before, `${strategy} 거부는 아무것도 쓰지 않는다`);
  }
  assert.equal(change("전략 D").status, 0);
  assert.equal(evaluate(), 0);
  assert.equal(legacyText(), before[1], "정상 해제도 예전 파일을 바꾸지 않는다");
});

// 자기 장부를 가진 새 저장소. shared는 공유 장부, legacy는 wt[0]의 예전 형식 장부를 읽고 쓴다.
function mergedRepository(name, worktreeCount = 1) {
  const main = path.join(temporaryRoot, name, "main");
  fs.mkdirSync(main, { recursive: true });
  const git = (...args) => {
    const result = spawnSync("git", ["-c", "user.name=ledger-test", "-c", "user.email=ledger@example.invalid",
      "-c", "commit.gpgsign=false", ...args], { cwd: main, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "base");
  const wt = Array.from({ length: worktreeCount }, (_, index) => path.join(temporaryRoot, name, `wt-${index}`));
  wt.forEach(worktree => git("worktree", "add", "-q", "--detach", worktree));
  const file = dir => {
    const location = resolveUserLocalStateLocation(dir, LEDGER_FILE, gateOptions);
    return {
      path: location.filePath,
      text: () => readUserLocalState(location),
      events: () => JSON.parse(readUserLocalState(location) ?? '{"events":[]}').events,
      write: events => publishUserLocalStateAtomically(location, `${JSON.stringify({ version: 1,
        events: events.map((event, index) => ({ seq: index + 1, ...event })) }, null, 2)}\n`),
    };
  };
  return { main, wt, shared: file(main), legacy: file(wt[0]) };
}

const MERGE_SCOPE = "merge:task";
const MERGE_KEY = "merge:cause";
const at = seconds => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
const failed = (seconds, strategy, scope = MERGE_SCOPE) => ({ ts: at(seconds), scope, kind: "failure",
  invariant_key: MERGE_KEY, source: "review", class: null, strategy, head_sha: null });
const changedTo = (seconds, strategy) => ({ ts: at(seconds), scope: MERGE_SCOPE, kind: "approach_change",
  invariant_key: MERGE_KEY, by: "o", reason: "r", new_strategy: strategy, ref: "ref" });
const recordMerged = (cwd, strategy) => recordReview(cwd, MERGE_SCOPE, MERGE_KEY, strategy);
const evaluateMerged = cwd => cliAt(cwd, ["evaluate", "--scope", MERGE_SCOPE, "--invariant-key", MERGE_KEY]);
const gateMerged = repo => evaluateScopeFailures(repo.main, { scope: MERGE_SCOPE },
  { ...gateOptions, legacyCwd: repo.wt[0] }).status;

function assertBlocked(result, status, count) {
  assert.equal(result.status, 2, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`판정: ${status} (`), result.stdout);
  assert.ok(result.stdout.includes(`반복 횟수: ${count}회`), result.stdout);
}

check("[RPL-534 장부 합산] 예전 1회와 신규 1회는 STOP이고, 전략 변경으로 풀린 뒤 2회 실패하면 CHECKPOINT다", () => {
  const repo = mergedRepository("merge-one-plus-one");
  const [cwd] = repo.wt;
  repo.legacy.write([failed(1, "전략 A")]);
  const before = repo.legacy.text();
  assert.equal(evaluateMerged(cwd).status, 0);
  assertBlocked(recordMerged(cwd, "전략 B"), "STOP", 2);
  assertBlocked(evaluateMerged(cwd), "STOP", 2);
  assert.equal(gateMerged(repo), "STOP", "자동 실행 게이트도 같은 판정이어야 한다");
  assert.equal(changeAt(cwd, MERGE_SCOPE, MERGE_KEY, "전략 A").status, 1);
  assert.equal(evaluateMerged(cwd).status, 2, "거부된 전략 변경은 정지를 풀지 않는다");
  assert.equal(changeAt(cwd, MERGE_SCOPE, MERGE_KEY, "전략 C").status, 0);
  assert.equal(evaluateMerged(cwd).status, 0);
  assert.equal(gateMerged(repo), "ALLOW");
  assert.equal(recordMerged(cwd, "전략 C").status, 0);
  assertBlocked(recordMerged(cwd, "전략 C 보완"), "CHECKPOINT", 2);
  assert.equal(gateMerged(repo), "CHECKPOINT");
  assert.match(changeAt(cwd, MERGE_SCOPE, MERGE_KEY, "전략 D").stderr, /approach_change_checkpoint_active/);
  assert.equal(repo.legacy.text(), before);
});

check("[RPL-534 장부 합산] 예전 전략 변경 앞의 실패는 다시 세지 않고, 변경 뒤 1회와 신규 1회는 CHECKPOINT다", () => {
  const repo = mergedRepository("merge-after-change");
  repo.legacy.write([failed(1, "A"), failed(2, "B"), changedTo(3, "C")]);
  const before = repo.legacy.text();
  assert.equal(recordMerged(repo.wt[0], "C 시도").status, 0);
  repo.legacy.write([failed(1, "A"), failed(2, "B"), changedTo(3, "C"), failed(4, "C 시도")]);
  const second = repo.legacy.text();
  assert.notEqual(second, before);
  assertBlocked(evaluateMerged(repo.wt[0]), "CHECKPOINT", 2);
  assertBlocked(recordMerged(repo.wt[0], "C 보완"), "CHECKPOINT", 3);
  assert.equal(repo.legacy.text(), second);
});

check("[RPL-534 장부 합산] 복사된 같은 기록은 한 번만 세고, 내용만 비슷한 실패는 합치지 않는다", () => {
  const repo = mergedRepository("merge-dedupe");
  repo.legacy.write([failed(1, "A")]);
  repo.shared.write([failed(1, "A")]);
  assert.match(evaluateMerged(repo.wt[0]).stdout, /ALLOW .*기록 1회/);
  assert.equal(gateMerged(repo), "ALLOW");
  // 같은 기록을 다시 보내면 기존 계약대로 새 실패로 센다(기록 요청에 중복 방지 키가 없다).
  assertBlocked(recordMerged(repo.wt[0], "A"), "STOP", 2);
  repo.shared.write([failed(2, "A")]);
  assertBlocked(evaluateMerged(repo.wt[0]), "STOP", 2);
});

check("[RPL-534 장부 합산] 같은 전략 변경이 다른 시각으로 양쪽에 있어도 그 사이의 실패가 사라지지 않는다", () => {
  const repo = mergedRepository("merge-duplicate-change");
  repo.legacy.write([failed(1, "A"), failed(2, "B"), changedTo(3, "C")]);
  repo.shared.write([failed(4, "C 시도"), changedTo(5, "C")]);
  assert.match(evaluateMerged(repo.wt[0]).stdout, /ALLOW .*기록 1회/);
  assertBlocked(recordMerged(repo.wt[0], "C 보완"), "CHECKPOINT", 2);
  // 순서를 바꿔 공유 장부의 변경이 먼저여도 같다.
  repo.legacy.write([failed(1, "A"), failed(2, "B"), failed(4, "C 시도"), changedTo(5, "C")]);
  repo.shared.write([changedTo(3, "C")]);
  assertBlocked(recordMerged(repo.wt[0], "C 보완"), "CHECKPOINT", 2);
});

check("[RPL-534 장부 합산] 시각이 같거나 뒤집혀도 덜 엄격해지지 않고, 예전 기록을 못 본 전략 변경은 CHECKPOINT를 풀지 못한다", () => {
  const repo = mergedRepository("merge-clock");
  const [cwd] = repo.wt;
  repo.legacy.write([failed(5, "A"), failed(5, "B")]);
  repo.shared.write([changedTo(5, "C")]);
  assert.equal(evaluateMerged(cwd).status, 2, "같은 시각이면 실패를 변경 뒤로 본다");
  repo.shared.write([failed(9, "X"), changedTo(4, "C")]);
  assert.equal(evaluateMerged(cwd).status, 2, "파일 안의 시각이 뒤집혀도 뒤의 실패를 버리지 않는다");

  // 예전 기록의 시각이 미래여도 지금 기록하는 실패는 그 뒤의 일이다.
  const future = Math.ceil((Date.now() - Date.UTC(2026, 0, 1)) / 1000) + 3600;
  repo.legacy.write([failed(1, "A"), failed(2, "B"), changedTo(future, "C")]);
  repo.shared.write([]);
  assert.equal(recordMerged(cwd, "C 시도").status, 0);
  assertBlocked(recordMerged(cwd, "C 보완"), "CHECKPOINT", 2);

  repo.legacy.write([failed(1, "A"), failed(2, "B"), changedTo(3, "C"), failed(4, "C 시도"), failed(5, "C 보완")]);
  repo.shared.write([]);
  // main worktree는 예전 worktree 파일을 보지 못하므로 변경이 받아들여진다. 그 worktree의 CHECKPOINT는 남아야 한다.
  assert.equal(changeAt(repo.main, MERGE_SCOPE, MERGE_KEY, "D").status, 0);
  assertBlocked(evaluateMerged(cwd), "CHECKPOINT", 2);
  assert.equal(gateMerged(repo), "CHECKPOINT");
});

check("[RPL-534 장부 합산] 어느 쪽 장부가 손상돼도 기록과 조회를 모두 거부하고 두 파일을 바꾸지 않는다", () => {
  const repo = mergedRepository("merge-corrupt");
  const target = ["--scope", MERGE_SCOPE, "--invariant-key", MERGE_KEY];
  for (const broken of ["shared", "legacy"]) {
    repo.shared.write([failed(1, "A")]);
    repo.legacy.write([failed(2, "B")]);
    fs.writeFileSync(repo[broken].path, "{");
    const before = [repo.shared.text(), repo.legacy.text()];
    for (const result of [
      recordMerged(repo.wt[0], "C"),
      evaluateMerged(repo.wt[0]),
      changeAt(repo.wt[0], MERGE_SCOPE, MERGE_KEY, "D"),
      cliAt(repo.wt[0], ["retry-check", ...target, "--candidate-head-sha", "abcdef1"]),
    ]) {
      assert.equal(result.status, 1, `${broken}: ${result.stdout}`);
      assert.match(result.stderr, /ledger_corrupt/);
    }
    assert.throws(() => gateMerged(repo), error => error.code === "ledger_corrupt");
    assert.deepEqual([repo.shared.text(), repo.legacy.text()], before);
  }
});

check("[RPL-534 장부 합산] 여러 worktree가 동시에 기록해도 유실·중복이 없고 ALLOW는 1건이며, 예전 1회가 있으면 0건이다", async () => {
  const repo = mergedRepository("merge-concurrent", 3);
  const race = async key => (await Promise.all([...repo.wt, ...repo.wt].map((cwd, index) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, "record", "--scope", MERGE_SCOPE, "--source", "review",
      "--invariant-key", key, "--strategy", `동시 ${index}`, "--cwd", cwd], { env: process.env, stdio: "ignore" });
    child.on("error", reject);
    child.on("close", status => resolve({ index, status }));
  }))));
  const plain = await race("merge:plain");
  assert.deepEqual(plain.map(item => item.status).sort(), [0, 2, 2, 2, 2, 2]);
  assert.deepEqual(repo.shared.events().map(event => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(new Set(repo.shared.events().map(event => event.strategy)).size, 6);
  repo.legacy.write([failed(1, "A")]);
  const before = repo.legacy.text();
  const withLegacy = await race(MERGE_KEY);
  assert.ok(withLegacy.filter(item => item.index % 3 === 0).every(item => item.status === 2), "예전 1회가 있는 worktree는 바로 멈춘다");
  assert.equal(repo.shared.events().length, 12);
  assert.equal(repo.legacy.text(), before);
});

check("[RPL-534 장부 합산] 다른 범위와 다른 clone의 실패는 합치지 않는다", () => {
  const repo = mergedRepository("merge-isolation");
  const other = mergedRepository("merge-isolation-other");
  repo.legacy.write([failed(1, "A", "merge:other-scope")]);
  const separate = recordMerged(repo.wt[0], "B");
  assert.equal(separate.status, 0, separate.stdout);
  assert.match(separate.stderr, /merge:other-scope/, "예전 파일의 다른 범위도 안내한다");
  const clone = recordMerged(other.wt[0], "C");
  assert.deepEqual([clone.status, clone.stderr], [0, ""]);
});

// 각 파일만 보면 이미 막힌 기록에, 다른 파일의 더 이른 전략 변경이 시각순으로 끼어드는 경우.
const ONE_FILE_CHECKPOINT = [failed(1, "A"), failed(2, "B"), changedTo(3, "C"), failed(4, "C"), failed(6, "C2")];
const PRESERVED_STOPS = [
  { name: "P1", status: "CHECKPOINT", legacy: ONE_FILE_CHECKPOINT, shared: [changedTo(5, "D")] },
  { name: "P2", status: "CHECKPOINT", legacy: [changedTo(5, "D")], shared: ONE_FILE_CHECKPOINT },
  { name: "P3", status: "STOP", legacy: [failed(2, "A"), failed(3, "B"), changedTo(4, "D")], shared: [failed(1, "X"), failed(5, "Y")] },
  { name: "P4", status: "STOP", legacy: [failed(1, "A"), failed(3, "B")], shared: [changedTo(2, "D")] },
];

check("[RPL-534 정지 보존] 한 파일만으로 막힌 기록은 다른 파일의 더 이른 전략 변경으로 풀리지 않는다", () => {
  const repo = mergedRepository("preserve-stops");
  const [cwd] = repo.wt;
  const wrong = [];
  for (const { name, status, legacy, shared } of PRESERVED_STOPS) {
    repo.legacy.write(legacy);
    repo.shared.write(shared);
    const before = repo.legacy.text();
    const cliResult = evaluateMerged(cwd);
    const seen = [cliResult.status, cliResult.stdout.includes(`판정: ${status} (`), gateMerged(repo)];
    if (JSON.stringify(seen) !== JSON.stringify([2, true, status])) {
      wrong.push(`${name}: ${JSON.stringify(seen)}`);
      continue;
    }
    const changed = changeAt(cwd, MERGE_SCOPE, MERGE_KEY, "E");
    if (status === "CHECKPOINT") {
      assert.match(changed.stderr, /approach_change_checkpoint_active/, name);
      assert.equal(gateMerged(repo), "CHECKPOINT", name);
    } else {
      assert.equal(changed.status, 0, `${name}: ${changed.stderr}`);
      assert.equal(evaluateMerged(cwd).status, 0, `${name}: 새 전략 변경 뒤에는 풀려야 한다`);
      assert.equal(gateMerged(repo), "ALLOW", name);
      assert.equal(recordMerged(cwd, "E").status, 0, name);
      assertBlocked(recordMerged(cwd, "E2"), "CHECKPOINT", 2);
    }
    assert.equal(repo.legacy.text(), before, name);
  }
  assert.deepEqual(wrong, []);
});

check("[RPL-534 정지 보존] 무작위로 나눈 기록에서 파일별 판정보다 느슨해지지 않고, STOP은 새 전략 변경으로 풀린다", () => {
  const repo = mergedRepository("preserve-property");
  const [cwd] = repo.wt;
  const target = { scope: MERGE_SCOPE, invariantKey: MERGE_KEY };
  const strictness = { ALLOW: 0, STOP: 1, CHECKPOINT: 2 };
  const merged = { ...gateOptions, legacyCwd: cwd };
  let state = 534;
  const random = limit => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return (state >>> 16) % limit;
  };
  // 한 파일의 전략 변경은 그 파일만 보던 이전 버전이 받아들였을 때만 만든다(CHECKPOINT 뒤에는 거부).
  const accepts = events => {
    const last = events.findLastIndex(event => event.kind === "approach_change");
    return last < 0 || events.length - last - 1 < 2;
  };
  const counts = { ALLOW: 0, STOP: 0, CHECKPOINT: 0 };
  let released = 0;
  for (let round = 0; round < 80; round += 1) {
    const files = [[], []];
    const size = 3 + random(7);
    for (let step = 1; step <= size; step += 1) {
      const file = files[random(2)];
      file.push(random(3) === 0 && accepts(file) ? changedTo(step, `변경 ${step}`) : failed(step, `수정 ${step}`));
    }
    const [legacy, shared] = files;
    repo.legacy.write(legacy);
    repo.shared.write(shared);
    const label = `round ${round}: ${JSON.stringify(files.map(file => file.map(event => `${event.kind[0]}${event.ts.slice(17, 19)}`)))}`;
    const actual = evaluateFailure(repo.main, target, merged).status;
    assert.equal(gateMerged(repo), actual, label);
    counts[actual] += 1;
    // legacyCwd 없이 한 파일만 읽으면 이전 버전의 판정과 같다.
    [[cwd, legacy, shared], [repo.main, shared, legacy]].forEach(([dir, own, other]) => {
      const alone = evaluateFailure(dir, target, gateOptions).status;
      if (strictness[actual] >= strictness[alone]) return;
      const lastFailure = own.findLast(event => event.kind === "failure").ts;
      const later = other.some(event => event.kind === "approach_change" && event.ts > lastFailure);
      assert.ok(alone === "STOP" && later, `${label}: ${alone} -> ${actual}`);
      released += 1;
    });
    const change = () => recordApproachChange(repo.main, { ...target, by: "o", reason: "r", newStrategy: "새 전략", ref: "ref" }, merged);
    if (actual === "CHECKPOINT") {
      assert.throws(change, error => error.code === "approach_change_checkpoint_active", label);
    } else {
      change();
      assert.equal(evaluateFailure(repo.main, target, merged).status, "ALLOW", `${label}: 새 전략 변경으로 풀려야 한다`);
    }
  }
  assert.ok(Math.min(released, ...Object.values(counts)) > 0, `모든 경우가 나와야 한다: ${JSON.stringify({ counts, released })}`);
});

check("[RPL-534 worktree 공유] git hook 환경 변수가 있어도 공유 장부에 기록하고, 위치를 정할 수 없으면 멈춘다", () => {
  const worktree = addWorktree("hook-worktree");
  const hookEnv = { ...process.env, GIT_DIR: path.join(repository, ".git", "worktrees", "hook-worktree") };
  assert.equal(recordReview(worktree, "hook.env", "hook:cause", "1", hookEnv).status, 0);
  assert.equal(recordReview(repository, "hook.env", "hook:cause", "2").status, 2);

  const plain = path.join(temporaryRoot, "not-git");
  fs.mkdirSync(plain);
  const separate = path.join(temporaryRoot, "separate");
  const init = spawnSync("git", ["init", "-q", "--separate-git-dir", path.join(temporaryRoot, "elsewhere"), separate]);
  assert.equal(init.status, 0);
  for (const cwd of [plain, separate]) {
    const result = recordReview(cwd, "no.anchor", "anchor:none", "1");
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /ledger_anchor_unavailable/);
    assert.match(result.stderr, /기록되지 않았습니다. 일반 clone의 작업 폴더를 --cwd로 지정하세요/);
  }
});

check("[RPL-534 다른 범위 안내] 같은 원인 키가 다른 범위에 있으면 안내만 하고 종료 코드와 판정은 그대로다", () => {
  const key = "notice:same-cause";
  const first = recordReview(repository, "notice:pr-1", key, "수정 1");
  assert.deepEqual([first.status, first.stderr], [0, ""]);
  for (const [scope, previous] of [["notice:pr-2", "notice:pr-1"], ["notice:pr-3", "notice:pr-1, notice:pr-2"]]) {
    const result = recordReview(repository, scope, key, "수정");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /^ALLOW /);
    assert.ok(result.stderr.includes(`다른 범위에도 있습니다: ${previous}.`), result.stderr);
    assert.match(result.stderr, /같은 원인이면 그 범위로 다시 기록/);
  }
  const stopped = recordReview(repository, "notice:pr-3", key, "수정 다시");
  assert.equal(stopped.status, 2);
  assert.match(stopped.stderr, /다른 범위/);
});

check("[RPL-534 다른 범위 안내] 다른 키와 Writer 일반 키는 안내하지 않고, 긴 범위 이름과 개수는 제한한다", () => {
  assert.equal(recordReview(repository, "quiet:1", "quiet:a", "1").stderr, "");
  assert.equal(recordReview(repository, "quiet:2", "quiet:b", "1").stderr, "");
  for (const key of ["writer:app_timeout", "appserver:failed"]) {
    for (const scope of ["quiet:3", "quiet:4"]) assert.equal(recordCli(scope, key, "1").stderr, "");
  }
  recordCli("quiet:5", "writer-owned:cause", "1");
  assert.match(recordCli("quiet:6", "writer-owned:cause", "1").stderr, /quiet:5/, "Writer가 적은 원인 키는 안내한다");

  const long = `A${"B".repeat(300)}-1`;
  recordReview(repository, long, "quiet:long", "1");
  for (const index of [1, 2, 3]) recordReview(repository, `long:${index}`, "quiet:long", "1");
  const { stderr } = recordReview(repository, "long:4", "quiet:long", "1");
  assert.ok(stderr.includes(`${long.slice(0, 128)}..., long:1, long:2 외 1개`), stderr);
  assert.equal(stderr.split("\n").length, 2, "한 줄이어야 한다");
});

try {
  fs.mkdirSync(repository, { recursive: true });
  const init = spawnSync("git", ["init", "-q", repository], { encoding: "utf8" });
  assert.equal(init.status, 0, init.stderr);
  assert.ok(!path.resolve(stateRoot).startsWith(path.resolve(repository) + path.sep), "상태 루트는 저장소 밖이어야 한다");

  let failed = 0;
  for (const { name, fn } of results) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed += 1;
      console.error(`not ok - ${name}`);
      console.error(error);
    }
  }
  if (failed > 0) {
    process.exitCode = 1;
  } else {
    console.log(`failure-ledger fixtures passed (${results.length})`);
  }
} finally {
  fs.rmSync(temporaryRoot, { recursive: true, force: true });
}
