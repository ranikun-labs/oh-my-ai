// RPL-574 보충 세트 채점기의 순수 로직. 파일 시스템·네트워크·시간을 쓰지 않는다(같은 입력이면 같은 출력).
//
// 판정 규칙 (README.md와 같게 유지한다):
//  NOT_RUN  실행하지 못함. resolver가 JSON을 내지 않았거나 종료 코드가 0이 아니거나,
//           조회한 docs 레포 중 하나라도 ok·offline·stale_clone 밖이다(일부만 읽힌 결과는 채점하지 않는다).
//  기대 문서가 있는 문항(include ≥ 1):
//    PASS     모든 include가 맞는 위치·상태로 있고, exclude 문서가 결과에 없다.
//    FAIL     include가 하나도 맞지 않는다.
//    PARTIAL  그 밖(일부만 맞거나, 맞더라도 exclude 문서가 결과에 섞였다).
//  음성 문항(include = 0):
//    PASS     exclude 문서가 결과에 없고, expect_empty이면 결과가 0건이다.
//    FAIL     그 밖(exclude 문서가 결과에 있거나, expect_empty인데 결과가 있다).
//  요약은 PASS·PARTIAL·FAIL·NOT_RUN을 따로 센다. 기존 23문항 점수와 합치지 않는다.

const RESULT_STATES = new Set(['ok', 'offline', 'stale_clone']);

// 조회한 레포 전체가 결과를 낼 수 있는 상태(ok·offline·stale_clone)인지. coverage는 문항이 조회한 레포만 담는다.
// 일부라도 제외(unreachable·drift·remote_mismatch 등)되면 false: 일부만 읽힌 결과로 채점하지 않는다.
export function allQueriedReadable(coverage) {
  const states = Object.values(coverage ?? {}).map(c => c?.state);
  return states.length > 0 && states.every(s => RESULT_STATES.has(s));
}

// 한 문항을 채점한다.
// item: eval-set-supplement.json의 문항. run: { stdout, exit, error? }
export function scoreItem(item, run) {
  const base = { id: item.id, type: item.type };
  if (run.error || run.exit !== 0) return { ...base, status: 'NOT_RUN', reason: run.error ?? `종료 코드 ${run.exit}` };
  let doc;
  try {
    doc = JSON.parse(run.stdout);
  } catch {
    return { ...base, status: 'NOT_RUN', reason: 'stdout이 JSON이 아니다' };
  }
  if (!allQueriedReadable(doc.coverage)) return { ...base, status: 'NOT_RUN', reason: '조회한 docs 레포 중 일부 이상이 결과를 낼 수 없는 상태다(접근 불가·제외 상태). 일부만 읽힌 결과로 채점하지 않는다' };

  const results = Array.isArray(doc.results) ? doc.results : [];
  const excluded = Array.isArray(doc.excluded) ? doc.excluded : [];
  const expect = item.expect ?? {};
  const include = expect.include ?? [];
  const exclude = expect.exclude ?? [];

  const missing = [];
  let hits = 0;
  for (const want of include) {
    const where = want.where === 'excluded' ? excluded : results;
    const found = where.find(r => r.repo === want.repo && r.id === want.id && (want.eligibility === undefined || r.eligibility === want.eligibility) && (want.reason === undefined || r.reason === want.reason));
    if (found) hits += 1;
    else missing.push(`${want.repo}/${want.id}${want.eligibility ? `:${want.eligibility}` : ''}${want.reason ? `:${want.reason}` : ''}`);
  }

  const unwanted = exclude.filter(x => results.some(r => r.repo === x.repo && r.id === x.id)).map(x => `${x.repo}/${x.id}`);

  let status;
  if (include.length === 0) {
    const emptyOk = expect.expect_empty !== true || results.length === 0;
    status = unwanted.length === 0 && emptyOk ? 'PASS' : 'FAIL';
  } else if (hits === include.length && unwanted.length === 0) {
    status = 'PASS';
  } else if (hits === 0) {
    status = 'FAIL';
  } else {
    status = 'PARTIAL';
  }

  return {
    ...base,
    status,
    include_hits: `${hits}/${include.length}`,
    missing,
    unwanted_in_results: unwanted,
    result_count: results.length,
    stdout_sha256: run.stdout_sha256 ?? null,
  };
}

// 문항 결과 목록을 요약한다. 정렬은 id 기준이라 입력 순서와 무관하다.
export function summarize(scored) {
  const sorted = [...scored].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const count = s => sorted.filter(x => x.status === s).length;
  return {
    total: sorted.length,
    PASS: count('PASS'),
    PARTIAL: count('PARTIAL'),
    FAIL: count('FAIL'),
    NOT_RUN: count('NOT_RUN'),
    items: sorted,
  };
}
