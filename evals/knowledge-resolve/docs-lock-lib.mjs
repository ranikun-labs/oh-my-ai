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

// resolver coverage(manifest_sha)와 잠금 SHA를 비교한다. 다르면 실패 사유를 돌려준다(없으면 null).
// coverage 상태가 ok·offline·stale_clone인 레포만 SHA를 확인한다. 그 밖(접근 불가 등)은 별도 NOT_RUN으로 처리한다.
export function checkCoverageAgainstLock(lock, coverage) {
  const mismatches = [];
  for (const r of lock.repos) {
    const c = coverage?.[r.id];
    if (!c) {
      mismatches.push({ id: r.id, reason: 'coverage에 없다' });
      continue;
    }
    if (c.manifest_sha !== r.sha) mismatches.push({ id: r.id, reason: `잠금 ${r.sha.slice(0, 12)} ≠ 실제 ${c.manifest_sha ? c.manifest_sha.slice(0, 12) : '(없음)'}` });
  }
  return mismatches;
}

// 임시 루트 준비 단계에서 원본 클론의 잠긴 SHA 존재를 확인하는 판단. 없으면 명확한 사유 문자열, 있으면 null.
export function missingShaMessage(id, sha) {
  return `${id}: 잠긴 SHA ${sha}가 클론에 없다. 원본 클론에서 해당 커밋을 받은 뒤 다시 실행한다(네트워크 fetch는 하지 않는다).`;
}
