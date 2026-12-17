// 반복 실패 장부 테스트 (RPL-534). 계약: docs/contracts/f4-execution-capability.md "반복 실패 장부".
// 테스트 상태 루트는 임시 디렉터리 아래에 두고, 저장소 밖에 있음을 확인한 뒤 사용한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  evaluateFailure,
  LEDGER_FILE,
  MAX_EVENTS_PER_SCOPE,
  recordApproachChange,
  recordClear,
  recordFailure,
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

check("[기존 상태 실패 시나리오] clear는 감사 기록을 남기고 카운트를 리셋하되 기존 이벤트는 지우지 않는다", () => {
  const scope = "RPL-534-T6";
  recordCli(scope, "clear-key", "전략 X");
  assert.equal(recordCli(scope, "clear-key", "전략 X 재시도").status, 2);
  const beforeCount = readEvents().length;

  const cleared = runCli(["clear", "--scope", scope, "--by", "owner-test", "--reason", "테스트용 초기화"]);
  assert.equal(cleared.status, 0, cleared.stderr);

  const events = readEvents();
  assert.equal(events.length, beforeCount + 1, "기존 이벤트를 지우면 안 된다");
  const audit = events[events.length - 1];
  assert.equal(audit.kind, "clear");
  assert.equal(audit.by, "owner-test");
  assert.equal(audit.reason, "테스트용 초기화");

  const afterClear = recordCli(scope, "clear-key", "초기화 후 첫 실패");
  assert.equal(afterClear.status, 0, afterClear.stdout);
  assert.match(afterClear.stdout, /ALLOW \(FIRST_OCCURRENCE\): 기록 1회/);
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
  assert.throws(() => recordFailure(repository, {
    scope, source: "ci", invariantKey: "cap-over", strategy: "상한 초과",
  }, { stateRootOverride: stateRoot }), error => error.code === "scope_entry_limit");
});

check("clear 인자 누락은 감사 기록 없이 실패한다", () => {
  assert.throws(() => recordClear(repository, { scope: "RPL-534-T13", by: "o" }, { stateRootOverride: stateRoot }),
    error => error.code === "field_required");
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
