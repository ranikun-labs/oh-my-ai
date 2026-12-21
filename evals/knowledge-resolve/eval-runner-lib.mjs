// RPL-574 평가 러너의 순수 로직. 파일 시스템·네트워크를 쓰지 않는다.
// eval-set.json은 읽기만 하고, 실행 시점에 args의 --root 값만 바꾼다(문항·기대값은 그대로).

// eval-set.json에 기록된 원래 docs 루트. 이 값을 가진 문항만 실행 시 --root 재지정 대상이다.
export const RECORDED_ROOT = '/home/user';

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

// resolve stdout(JSON)의 coverage를 보고, 모든 docs 레포가 접근 불가인지 판정한다.
// JSON이 아니거나 coverage가 없으면 null(판정 불가)을 돌려준다. 결과 0건 문항(정상)과 구분하려고 coverage만 본다.
export function allReposUnreachable(stdout) {
  let doc;
  try {
    doc = JSON.parse(stdout);
  } catch {
    return null;
  }
  const states = Object.values(doc?.coverage ?? {}).map(c => c?.state);
  if (states.length === 0) return null;
  return states.every(s => s !== 'ok');
}
