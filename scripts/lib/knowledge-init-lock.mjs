// RPL-506 동시 실행 잠금: knowledge_init 쓰기 전에 레포 하나를 한 실행만 잡도록 하는 인터페이스와 키 규칙.
// 이 파일은 실제 저장소를 만들지 않는다. 실제 구현(DynamoDB, RPL-284 몫)은 아래 요구 조건을 지키는 client를 주입한다.
//
// client 계약(주입받는 객체, 메서드 3개):
//   acquire(key, { ttlMs }) -> Promise<{ acquired: boolean, token?: number }>
//   assertHeld(key, token)  -> Promise<boolean>     // 지금 이 token이 잠금을 쥐고 있는가
//   release(key, token)     -> Promise<void>        // 이 token이 쥐고 있을 때만 푼다. 다른 token이면 아무 일도 없다
//
// 실제 구현이 지켜야 할 요구 조건(코드로 검증하지 않는다, 구현 PR에서 확인):
//   1) 원자적 조건부 쓰기: 항목이 없거나 만료됐을 때만 소유권을 준다(DynamoDB ConditionExpression).
//   2) 단조 증가 token: 획득할 때마다 더 큰 값을 준다(예: 카운터 ADD). 오래된 소유자의 늦은 쓰기를 구분하는 근거다.
//   3) 해제는 token 조건부로만 한다. 만료 뒤 다른 실행이 잡은 잠금을 지우지 않는다.
//   4) ttl은 "목록 조회 + 객체 쓰기 + ref 생성 + PR 생성"의 최대 소요보다 길어야 한다. 실측 전 값은 [UNKNOWN: 실측 필요].
//
// 한계(숨기지 않는다): GitHub는 token을 검사하지 않는다. assertHeld 확인과 실제 쓰기 요청 사이의 짧은 틈에
// 잠금이 만료·탈취되면 쓰기가 나갈 수 있다. 이 틈은 client 쪽 펜싱으로 줄일 수 있을 뿐 0이 되지 않는다.

export const DEFAULT_LOCK_TTL_MS = 600_000;
const REPO_PART_RE = /^[a-z0-9][a-z0-9._-]{0,99}$/;

/** 레포 잠금 키: owner/repo를 소문자로 정규화한다. 사용자·plan과 무관하다. */
export function repoLockKey(target) {
  if (target === null || typeof target !== "object") throw new TypeError("knowledge-init lock: target required");
  const owner = typeof target.owner === "string" ? target.owner.toLowerCase() : "";
  const name = typeof target.name === "string" ? target.name.toLowerCase() : "";
  if (!REPO_PART_RE.test(owner) || !REPO_PART_RE.test(name)) throw new TypeError("knowledge-init lock: invalid target");
  return `${owner}/${name}`;
}

/** 잠금 client가 필요한 메서드를 갖췄는지 확인한다. 없으면 쓰기 전에 throw 한다. */
export function assertLockClient(lock) {
  for (const name of ["acquire", "assertHeld", "release"]) {
    if (typeof lock?.[name] !== "function") throw new TypeError(`knowledge-init lock: client lacks ${name}`);
  }
}
