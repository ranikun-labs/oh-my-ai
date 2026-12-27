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

// ssh 주소의 사용자 자리가 git 이 아니면 토큰일 수 있다. 가린 주소로는 같은 계정으로 접속할 수 없다.
export function hasSshSecret(raw) {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/)?([^@/]*)@/i.exec(String(raw ?? "").trim());
  return m !== null && m[1] !== "git" && !/^\s*https?:/i.test(raw);
}

// scp 모양(user@host:path)의 사용자 이름. git@ 은 비밀이 아니라 그대로 둔다.
const SCP_USER = /(?<![^\s'"])([^\s'"@:/?#\\]+)@(?=[^\s'"@:/?#\\]+:)/g;
const dropScpUser = s => s.replace(SCP_USER, (all, user) => (user === "git" ? all : ""));

// 주소 하나: 사용자정보(토큰·비밀번호)와 쿼리를 지운다. 모호하면 HIDDEN_REMOTE.
export function sanitizeUrl(raw) {
  const s = String(raw ?? "").trim();
  if (isAmbiguousRemote(s)) return HIDDEN_REMOTE;
  const shown = s.includes("://") || isLocalPath(s) ? s : dropScpUser(s);
  return shown.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i, "$1").replace(/[?#][\s\S]*$/, "");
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
  if (start < 0) return dropScpUser(text);
  const tail = text.slice(start);
  const URL_RE = /[a-z][a-z0-9+.-]{0,30}:\/\/[^\s'"]*/gi;
  const unexplained = tail.replace(URL_RE, url => (isAmbiguousRemote(url) ? url : ""));
  return dropScpUser(head) + (unexplained.includes("@") ? HIDDEN_REMOTE : tail.replace(URL_RE, sanitizeUrl));
}

// 어느 주소로 실행했는지 아는 git 명령의 오류. 문장이 아니라 그 주소부터 본다.
// git·curl·ssh 는 주소를 자기 방식으로 끊어 일부만(host, 사용자 이름, 바뀐 글자) 옮기므로 문장만 보고는 비밀값을 가려낼 수 없다.
// 그래서 모호한 주소, 쿼리·조각이 붙은 주소, 사용자 이름이 git 이 아닌 ssh 주소면 원문을 내지 않는다.
// 쿼리가 붙은 주소를 "모호"로 보지는 않는다. '@' 가 없으면 쿼리 시작이 분명해 주소 표시와 저장소 비교는 안전하다.
export function redactGitError(stderr, remote, status) {
  const s = String(remote ?? "").trim();
  if (isAmbiguousRemote(s) || (!isLocalPath(s) && (/[?#]/.test(s) || hasSshSecret(s)))) {
    return `원격 주소에 인증 정보가 섞여 있을 수 있어 git 오류 원문을 표시하지 않음 (exit ${status})`;
  }
  const text = String(stderr ?? "");
  const known = s ? text.replaceAll(s, () => sanitizeUrl(s)) : text;
  // git 은 병합을 막은 파일 이름을 탭으로 들여 한 줄씩 적는다. 그 줄의 '@'(icon@2x.png)는 주소가 아니다.
  return known.split(/^(\t.*)$/m).map((part, i) => (i % 2 && !part.includes("://") ? part : redactText(part))).join("");
}
