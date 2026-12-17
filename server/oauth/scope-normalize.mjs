// scope 정규화 (RPL-447, 계약 platform-v2-auth-contract.md §10.2 #116 통합 블록 G5 "정규화").
// 계약은 OAuth와 Identity가 "같은 함수"로 구현한다고 하고, 아래 상수는 계약상 "제안값, 구현 전 Owner 확정"이다(미발효).
//   (a) 공백으로 구분한 토큰 문자열  (b) 토큰은 1-64자, 문자 [A-Za-z0-9_.:-]  (c) 빈 토큰·빈 문자열 거부
//   (d) 중복 제거  (e) 바이트 오름차순 정렬  (f) 단일 공백으로 잇기  (g) 토큰 16개 이하, 결과 256바이트 이하
// 확정: 위 규칙의 모양. 가정(Owner 확정 전): 길이·개수 상한 숫자. 상한은 이 파일의 상수 한 곳에서만 바꾼다.
// fail-closed: 규칙을 어기면 null을 돌려준다. 고쳐서 받아들이지 않는다(공백 여러 개·앞뒤 공백도 거부).
export const SCOPE_TOKEN_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
export const SCOPE_MAX_TOKENS = 16;
export const SCOPE_MAX_BYTES = 256;

/** 정규화된 문자열을 돌려준다. 규칙 위반이면 null. 같은 집합은 입력 순서·중복과 무관하게 같은 문자열이다. */
export function normalizeScope(raw) {
  if (typeof raw !== "string" || raw === "") return null;
  const tokens = raw.split(" ");
  for (const t of tokens) if (!SCOPE_TOKEN_RE.test(t)) return null; // 빈 토큰(연속·앞뒤 공백)도 여기서 거부된다
  const uniq = [...new Set(tokens)];
  if (uniq.length > SCOPE_MAX_TOKENS) return null;
  uniq.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const out = uniq.join(" ");
  return Buffer.byteLength(out) <= SCOPE_MAX_BYTES ? out : null;
}

/** 이미 정규 형태인지(정규화해도 바뀌지 않는지). 외부에서 받은 값 검사용이다. */
export function isCanonicalScope(raw) {
  return normalizeScope(raw) === raw;
}
