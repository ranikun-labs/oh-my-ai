#!/usr/bin/env node
// 반복 실패 장부 CLI (RPL-534). 계약: docs/contracts/f4-execution-capability.md "반복 실패 장부".
//
// 종료 코드: 0 = ALLOW/UNKNOWN, 2 = STOP/CHECKPOINT(CRITICAL_REPORT 출력), 1 = 사용법·입력·장부 오류.
import path from "node:path";
import process from "node:process";
import {
  checkCodeRetry,
  evaluateFailure,
  FailureLedgerError,
  LEDGER_FILE,
  recordApproachChange,
  recordClear,
  recordFailure,
  renderCriticalReport,
  renderSameKeyScopeWarning,
  resolveLedgerAnchor,
} from "./lib/failure-ledger.mjs";
import { resolveUserLocalStateLocation } from "./lib/user-local-state.mjs";

const USAGE = `사용법:
  node scripts/failure-ledger.mjs record --scope <task|RPL-키> --source <writer|review|ci> --invariant-key <key> --strategy "<수정 전략 한 줄>" [--class <class>] [--head-sha <sha>] [--pr <번호>] [--task <task>] [--impact "<영향>"] [--owner-decision-required <true|false>] [--release-blocker] [--cwd <dir>]
  node scripts/failure-ledger.mjs evaluate --scope <scope> --invariant-key <key> [--pr <번호>] [--task <task>] [--impact "<영향>"] [--owner-decision-required <true|false>] [--cwd <dir>]
  node scripts/failure-ledger.mjs approach-change --scope <scope> --invariant-key <key> --by <담당> --reason "<사유>" --new-strategy "<새 전략>" --ref <근거 링크> [--cwd <dir>]
  node scripts/failure-ledger.mjs retry-check --scope <scope> --invariant-key <key> --candidate-head-sha <다음 시도 tree sha> [--cwd <dir>]
  node scripts/failure-ledger.mjs clear --scope <scope> --by <담당> --reason "<사유>" [--cwd <dir>]
  review 기록의 --invariant-key에는 지적 번호(finding:f-1, F-07 등)를 쓸 수 없습니다. 깨진 불변조건을 적으세요(예: review:major:scope-gate). --release-blocker 기록은 경고만 하고 저장합니다.`;

const BOOLEAN_VALUES = new Set(["true", "false"]);
// 값 없이 쓰는 표식 플래그. 주면 "true"로 저장한다.
const BARE_FLAGS = new Set(["release-blocker"]);

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const values = {};
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    if (!flag.startsWith("--")) throw new UsageError(`알 수 없는 인자: ${flag}`);
    const name = flag.slice(2);
    if (BARE_FLAGS.has(name)) {
      values[name] = "true";
      continue;
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`값이 필요합니다: ${flag}`);
    values[name] = value;
    index += 1;
  }
  return { command, values };
}

class UsageError extends Error {}

function requireValue(values, name) {
  const value = values[name];
  if (value === undefined || value === "") throw new UsageError(`--${name} 값이 필요합니다.`);
  return value;
}

function ownerDecisionRequired(values) {
  const raw = values["owner-decision-required"] ?? "false";
  if (!BOOLEAN_VALUES.has(raw)) throw new UsageError("--owner-decision-required는 true 또는 false여야 합니다.");
  return raw === "true";
}

function reportMeta(values) {
  return {
    pr: values.pr,
    task: values.task,
    impact: values.impact,
    ownerDecisionRequired: ownerDecisionRequired(values),
  };
}

function reportDecision(result, values) {
  if (result.status === "STOP" || result.status === "CHECKPOINT") {
    process.stdout.write(`${renderCriticalReport(result, reportMeta(values))}\n`);
    return 2;
  }
  if (result.status === "UNKNOWN") {
    process.stdout.write(
      "UNKNOWN(키 누락): invariant_key가 없어 반복 판정을 할 수 없습니다. 저장하지 않았습니다. 정지 판정은 내리지 않습니다.\n",
    );
    return 0;
  }
  process.stdout.write(`${result.status} (${result.code}): 기록 ${result.occurrences ?? 0}회\n`);
  return 0;
}

const isBlocked = result => result.status === "STOP" || result.status === "CHECKPOINT";

// 기록·조회 위치. anchor는 저장소의 모든 worktree가 함께 쓰는 장부이고, legacy는 예전 CLI가 지금 worktree에
// 따로 남긴 장부다(main worktree에서는 같은 파일이라 null). 위치를 정할 수 없으면 예외로 멈춘다.
function resolveLedgers(cwdValue) {
  // git hook이 넘긴 GIT_DIR 등이 남아 있으면 anchor에서도 원래 worktree로 읽혀 장부가 다시 갈라진다.
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR"]) delete process.env[name];
  const cwd = path.resolve(cwdValue ?? process.cwd());
  const anchor = resolveLedgerAnchor(cwd);
  const fileOf = dir => resolveUserLocalStateLocation(dir, LEDGER_FILE).filePath;
  return { anchor, legacy: fileOf(anchor) === fileOf(cwd) ? null : cwd };
}

// 예전 장부가 막고 있으면 공유 장부가 ALLOW여도 막는다(cross-runtime-codex-run.mjs의 게이트와 같은 방식).
function strictest(anchorResult, legacyResult) {
  return !isBlocked(anchorResult) && legacyResult && isBlocked(legacyResult) ? legacyResult : anchorResult;
}

function legacyRetry(legacy, input, anchorResult) {
  const result = checkCodeRetry(legacy, input);
  // 최신 실패가 공유 장부에 있으면, 예전 실패의 tree를 모른다는 이유만으로는 계속 막지 않는다.
  return result.code === "CODE_TREE_UNKNOWN" && anchorResult.code !== "FIRST_ATTEMPT"
    ? evaluateFailure(legacy, input) : result;
}

function warnSameKeyScopes(ledgers, input) {
  try {
    const warning = renderSameKeyScopeWarning([ledgers.anchor, ledgers.legacy].filter(Boolean), input);
    if (warning) process.stderr.write(`경고: ${warning}\n`);
  } catch {
    // 기록은 이미 끝났다. 안내를 만들지 못해도 판정과 종료 코드는 바꾸지 않는다.
  }
}

function run(argv) {
  const { command, values } = parseArgs(argv);
  ownerDecisionRequired(values); // 모든 명령에서 플래그 형식을 먼저 검증한다.
  const ledgers = () => resolveLedgers(values.cwd);
  switch (command) {
    case "record": {
      const input = {
        scope: requireValue(values, "scope"),
        source: requireValue(values, "source"),
        invariantKey: values["invariant-key"],
        class: values.class,
        strategy: values.strategy,
        headSha: values["head-sha"],
        releaseBlocker: values["release-blocker"] === "true",
      };
      const target = ledgers();
      // 예전 장부를 먼저 읽는다. 손상됐으면 기록하기 전에 멈춰 다시 실행해도 두 번 세지 않는다.
      const legacyResult = target.legacy && evaluateFailure(target.legacy, input);
      const result = recordFailure(target.anchor, input);
      if (result.warning) process.stderr.write(`경고: ${result.warning}\n`);
      if (result.recorded) warnSameKeyScopes(target, input);
      return reportDecision(strictest(result, legacyResult), values);
    }
    case "evaluate": {
      const input = {
        scope: requireValue(values, "scope"),
        invariantKey: values["invariant-key"],
      };
      const { anchor, legacy } = ledgers();
      return reportDecision(strictest(evaluateFailure(anchor, input), legacy && evaluateFailure(legacy, input)), values);
    }
    case "retry-check": {
      const input = {
        scope: requireValue(values, "scope"),
        invariantKey: values["invariant-key"],
        candidateHeadSha: requireValue(values, "candidate-head-sha"),
      };
      const { anchor, legacy } = ledgers();
      const result = checkCodeRetry(anchor, input);
      return reportDecision(strictest(result, legacy && legacyRetry(legacy, input, result)), values);
    }
    case "approach-change": {
      const input = {
        scope: requireValue(values, "scope"),
        invariantKey: values["invariant-key"],
        by: requireValue(values, "by"),
        reason: requireValue(values, "reason"),
        newStrategy: values["new-strategy"],
        ref: requireValue(values, "ref"),
      };
      const { anchor, legacy } = ledgers();
      // 예전 장부가 막고 있으면 거기에도 전략 변경을 남겨야 풀린다. CHECKPOINT·중복 전략은 그쪽 규칙대로 거부된다.
      // 공유 장부가 CHECKPOINT면 아래 기록이 거부되므로 예전 장부는 건드리지 않는다.
      if (legacy && evaluateFailure(anchor, input).status !== "CHECKPOINT" && isBlocked(evaluateFailure(legacy, input))) {
        recordApproachChange(legacy, input);
      }
      const result = recordApproachChange(anchor, input);
      process.stdout.write(`approach-change 기록 완료 (seq ${result.seq}, key ${result.invariant_key})\n`);
      return 0;
    }
    case "clear": {
      const result = recordClear(values.cwd, {
        scope: requireValue(values, "scope"),
        by: requireValue(values, "by"),
        reason: requireValue(values, "reason"),
      });
      process.stdout.write(`clear 감사 기록 완료 (seq ${result.seq}, scope ${result.scope})\n`);
      return 0;
    }
    default:
      throw new UsageError(`알 수 없는 명령: ${command ?? "(없음)"}`);
  }
}

try {
  process.exitCode = run(process.argv.slice(2));
} catch (error) {
  if (error instanceof UsageError) {
    process.stderr.write(`${error.message}\n${USAGE}\n`);
    process.exitCode = 1;
  } else if (error instanceof FailureLedgerError) {
    process.stderr.write(`장부 오류 [${error.code}]: ${error.message}\n`);
    process.exitCode = 1;
  } else {
    process.stderr.write(`장부 오류: ${error?.code ?? "unknown"}\n`);
    process.exitCode = 1;
  }
}
