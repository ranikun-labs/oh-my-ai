// RPL-574 평가 러너의 순수 로직. 파일 시스템·네트워크를 쓰지 않는다.
// eval-set.json은 읽기만 하고, 실행 시점에 args의 --root 값만 바꾼다(문항·기대값은 그대로).
import path from 'node:path';

// eval-set.json에 기록된 원래 docs 루트. 이 값을 가진 문항만 실행 시 --root 재지정 대상이다.
export const RECORDED_ROOT = '/home/user';

// --root/OHMYAI_EVAL_ROOT 값을 실행 시점 cwd 기준 절대 경로로 한 번만 정규화한다.
// 자식 프로세스는 repoRoot를 cwd로 실행하므로, 상대 경로를 그대로 넘기면 확인 위치와 읽기 위치가 달라진다.
export function resolveRootOverride(value, cwd) {
  return path.resolve(cwd, value);
}

// args 배열에서 --root 값을 찾아 override로 바꾼 새 배열을 돌려준다.
// 반환값: { args, targetsRoot } — targetsRoot는 이 문항이 재지정 대상(RECORDED_ROOT)인지 여부.
// 의도적으로 다른 root를 가진 문항(예: Q19 접근 불가 시험)은 건드리지 않는다.
export function applyRootOverride(args, override) {
  const i = args.indexOf('--root');
  if (i === -1 || i + 1 >= args.length) return { args: [...args], targetsRoot: false };
  const recorded = args[i + 1];
  if (recorded !== RECORDED_ROOT || !override) {
    return { args: [...args], targetsRoot: recorded === RECORDED_ROOT };
  }
  const next = [...args];
  next[i + 1] = override;
  return { args: next, targetsRoot: true };
}

// 결과를 낼 수 있었던 상태. ok는 최신 결과, offline·stale_clone은 로컬 기준 결과다(일시적 연결 문제, 결과는 있음).
// 코어는 그 밖의 상태(unreachable·remote_mismatch·drift·structure_error·manifest_missing 등)의 레포를 결과에서 뺀다.
const RESULT_STATES = new Set(['ok', 'offline', 'stale_clone']);

// 접근 불가로 셀 coverage.state. 코어(scripts/lib/knowledge-resolve.mjs)가 실제로 unreachable을 쓰는 경우만 해당한다.
// offline·stale_clone(일시적 연결 문제)·drift·remote_mismatch 등은 접근 불가가 아니다.
const ACCESS_UNREACHABLE_STATE = 'unreachable';

function parseCoverageStates(stdout) {
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return null;
  }
  const states = Object.values(doc?.coverage ?? {}).map(c => c?.state);
  return states.length === 0 ? null : states;
}

// resolve stdout(JSON)의 coverage를 보고, 모든 docs 레포가 접근 불가(unreachable)인지 판정한다.
// JSON이 아니거나 coverage가 없으면 null(판정 불가)을 돌려준다. 결과 0건 문항(정상)과 구분하려고 coverage만 본다.
export function allReposUnreachable(stdout) {
  const states = parseCoverageStates(stdout);
  if (states === null) return null;
  return states.every(s => s === ACCESS_UNREACHABLE_STATE);
}

// 결과를 낸 레포가 하나도 없는지 판정한다(실패 기준). coverage의 모든 레포가 RESULT_STATES 밖이면 true.
// 접근 불가뿐 아니라 remote_mismatch·drift 등으로 전부 제외된 실행도 결과 0건이므로 같이 실패로 본다.
// JSON이 아니거나 coverage가 없으면 null(판정 불가).
export function noRepoProducedResults(stdout) {
  const states = parseCoverageStates(stdout);
  if (states === null) return null;
  return states.every(s => !RESULT_STATES.has(s));
}

// 접근 불가는 아니지만 결과를 그대로 믿기 어려운 레포 상태(offline, stale_clone, drift, remote_mismatch 등)를 중복 없이 돌려준다.
// 경고 요약용이며 실행 실패 판정에는 쓰지 않는다. 판정 불가면 빈 배열.
export function nonAccessStates(stdout) {
  const states = parseCoverageStates(stdout) ?? [];
  return [...new Set(states.filter(s => s !== 'ok' && s !== ACCESS_UNREACHABLE_STATE))].sort();
}
