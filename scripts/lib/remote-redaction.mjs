// 원격 저장소 주소를 화면·JSON·로그에 내기 전에 인증정보를 지우는 공통 규칙 (RPL-608).
// 비밀번호에 @ / ? # 공백이 그대로 들어 있으면 어디까지가 인증정보인지 프로그램마다 다르게 읽는다.
// 그런 주소는 일부만 지우려 하지 않고 통째로 숨긴다. 주소가 아닌 비밀값을 찾는 도구가 아니다.

export const HIDDEN_REMOTE = "(인증 정보가 섞여 있을 수 있어 표시하지 않음)";

// '@' 가 있어도 뜻이 하나뿐인 모양.
const CLEAR_WITH_AT = [
  /^[a-z][a-z0-9+.-]*:\/\/[^@/?#\s\\]*@[^@\s\\]*$/i, // https://user:pw@host/path — '@' 하나, host 바로 앞
  /^[^@:/?#\s\\]+@[^@:/?#\s\\]+:[^@\s\\]*$/, // git@host:path — 비밀번호 없는 scp 형식
];
const LOCAL_PATH = /^(?:file:\/\/)?(?:\/(?!\/)|\.\.?\/|~[^/@:]*\/)/i; // user@host 자리가 없는 로컬 경로

const isLocalPath = s => LOCAL_PATH.test(s) && !s.replace(/^file:\/\//i, "").includes("://");

export function isAmbiguousRemote(raw) {
  const s = String(raw ?? "").trim();
  return s.includes("@") && !isLocalPath(s) && !CLEAR_WITH_AT.some(re => re.test(s));
}

// 주소 하나: 사용자정보(토큰·비밀번호)와 쿼리를 지운다. 모호하면 HIDDEN_REMOTE.
export function sanitizeUrl(raw) {
  const s = String(raw ?? "").trim();
  if (isAmbiguousRemote(s)) return HIDDEN_REMOTE;
  return s.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1").replace(/[?#][\s\S]*$/, "");
}

// git 오류 같은 자유 문장: 뜻이 분명한 주소만 정리해서 남긴다.
// 설명되지 않는 '@' 가 남으면 주소가 어디서 끝나는지 알 수 없으므로 그 주소부터 끝까지 숨긴다.
// 줄바꿈이 든 비밀번호도 있으므로 한 줄로 자르기 전에 전체 문장을 넘겨야 한다.
export function redactText(raw) {
  const text = String(raw ?? "");
  const start = text.search(/[a-z][a-z0-9+.-]{0,30}:\/\//i);
  const head = start < 0 ? text : text.slice(0, start);
  // 주소 앞부분의 '@' 는 이메일, git@host, 로컬 경로일 때만 그대로 둔다.
  const plainAt = word => /^[^@:/?#\\]+@[^@:/?#\\]+(?::[^@?#\\]*)?$/.test(word) || isLocalPath(word);
  if (head.split(/[\s'"]+/).some(word => word.includes("@") && !plainAt(word))) return HIDDEN_REMOTE;
  if (start < 0) return text;
  const tail = text.slice(start);
  const URL_RE = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s'"]*/gi;
  const unexplained = tail.replace(URL_RE, url => (isAmbiguousRemote(url) ? url : ""));
  return head + (unexplained.includes("@") ? HIDDEN_REMOTE : tail.replace(URL_RE, sanitizeUrl));
}
