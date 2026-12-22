// RPL-574 docs 레포 SHA 잠금 파일의 순수 로직. 파일 시스템·git·네트워크를 쓰지 않는다.
// 잠금 파일: evals/knowledge-resolve/docs-lock.json

const SHA_RE = /^[0-9a-f]{40}$/;
const REMOTE_RE = /^https:\/\/github\.com\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// 잠금 객체의 형식을 검사한다. 문제 목록을 돌려준다(빈 배열이면 정상).
export function validateLock(lock) {
  const problems = [];
  if (!lock || typeof lock !== 'object') return ['잠금 파일이 객체가 아니다'];
  if (lock.schema_version !== 1) problems.push(`schema_version은 1이어야 한다(현재: ${lock.schema_version})`);
  if (!Array.isArray(lock.repos) || lock.repos.length === 0) return [...problems, 'repos 배열이 비어 있다'];
  const seen = new Set();
  for (const r of lock.repos) {
    const id = r?.id;
    if (typeof id !== 'string' || !/^[a-z0-9-]+$/.test(id)) problems.push(`id 형식 오류: ${JSON.stringify(id)}`);
    else if (seen.has(id)) problems.push(`id 중복: ${id}`);
    else seen.add(id);
    if (typeof r?.remote !== 'string' || !REMOTE_RE.test(r.remote)) problems.push(`${id}: remote 형식 오류(https://github.com/<owner>/<repo>만 허용)`);
    if (typeof r?.branch !== 'string' || !r.branch || r.branch.startsWith('-') || /\s/.test(r.branch)) problems.push(`${id}: branch 형식 오류`);
    if (typeof r?.sha !== 'string' || !SHA_RE.test(r.sha)) problems.push(`${id}: sha는 소문자 40자리 전체 SHA여야 한다`);
  }
  return problems;
}

// resolver가 한 번 실행에서 조회한 레포(coverage의 키 전체)를 잠금과 대조한다.
// 반환: { mismatches, resolved }. resolved는 레포 id → resolver가 본 manifest_sha(없으면 null)다.
// 조회한 레포 중 하나라도 잠금에 없거나, 결과 상태가 아니거나(접근 불가 등), SHA가 다르면 mismatch다.
// 잠금에만 있고 이번 실행에서 조회하지 않은 레포는 대조 대상이 아니다.
export function checkCoverageAgainstLock(lock, coverage) {
  const lockById = new Map(lock.repos.map(r => [r.id, r]));
  const mismatches = [];
  const resolved = {};
  if (Object.keys(coverage ?? {}).length === 0) mismatches.push({ id: '(없음)', reason: '조회 결과 coverage가 비어 있어 검증된 레포가 없다' });
  for (const [id, c] of Object.entries(coverage ?? {})) {
    resolved[id] = c?.manifest_sha ?? null;
    const r = lockById.get(id);
    if (!r) {
      mismatches.push({ id, reason: '잠금 파일에 없는 레포를 조회했다' });
      continue;
    }
    if (!RESULT_STATES.has(c?.state)) {
      mismatches.push({ id, reason: `대조 불가: 상태 ${c?.state ?? '(없음)'}` });
      continue;
    }
    if (c.manifest_sha !== r.sha) mismatches.push({ id, reason: `잠금 ${r.sha.slice(0, 12)} ≠ 실제 ${c.manifest_sha ? c.manifest_sha.slice(0, 12) : '(없음)'}` });
  }
  return { mismatches, resolved };
}

// 결과 상태로 볼 수 있는 coverage 상태. offline·stale_clone은 로컬 기준이지만 SHA는 확인된다.
const RESULT_STATES = new Set(['ok', 'offline', 'stale_clone']);

// 임시 루트 준비 단계에서 원본 클론의 잠긴 SHA 존재를 확인하는 판단. 없으면 명확한 사유 문자열, 있으면 null.
export function missingShaMessage(id, sha) {
  return `${id}: 잠긴 SHA ${sha}가 클론에 없다. 원본 클론에서 해당 커밋을 받은 뒤 다시 실행한다(네트워크 fetch는 하지 않는다).`;
}
