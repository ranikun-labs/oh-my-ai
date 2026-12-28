// 해제 완료 페이지 (RPL-448, 계약 §10.2.b 4단계). 정적 HTML 하나다. 서버 값이 들어가지 않는다.
//
// 흐름: /disconnect/start가 303으로 FE(DISCONNECT_RETURN_URL)에 돌려준 뒤, FE가 이 페이지로 보내면
//   인라인 스크립트가 URL fragment(nonce, interactionUid)를 읽고 history.replaceState로 지운 다음
//   같은 origin으로 POST /disconnect/consume을 한 번 보낸다.
//   - fragment는 서버 로그에 남지 않는다(브라우저가 요청에 싣지 않는다).
//   - 표시 상태는 세 가지다: 진행 중 / 완료 / 미완료.
//   - "완료"는 서버가 status=completed(Family 논리적 폐기 완료)를 돌려준 경우에만 표시한다.
//     오류·형식 불량·네트워크 실패는 모두 "미완료"다.
//
// CSP는 스크립트를 sha256 해시로만 허용한다(nonce는 요청마다 달라서 쓰지 않는다). 인라인 스타일은 없다.
import { createHash } from "node:crypto";

// nonce와 interactionUid 형식(base64url 43자). 서버 판정과 같은 정규식이다.
const SCRIPT = `(function () {
  var NAME_RE = /^[A-Za-z0-9_-]{43}$/;
  var status = document.getElementById("status");
  var retry = document.getElementById("retry");
  var again = document.getElementById("again");
  var NEWER = "해제한 뒤 새로 연결된 항목이 남아 있습니다. 새로 해제해 주세요";
  function show(text) {
    status.textContent = text;
    if (retry) retry.hidden = text !== "미완료"; // "다시 시도"는 미완료일 때만 보인다
    if (again) again.hidden = text !== NEWER; // 새 연결이 남은 경우에만 "새로 해제" 링크를 보인다
  }
  var params = new URLSearchParams(location.hash.replace(/^#/, ""));
  var nonce = params.get("nonce");
  var interactionUid = params.get("interactionUid");
  try { history.replaceState(null, "", location.pathname); } catch (e) { /* 지우지 못해도 아래 판정은 그대로 한다 */ }
  if (!nonce || !interactionUid || !NAME_RE.test(nonce) || !NAME_RE.test(interactionUid)) { show("미완료"); return; }
  show("진행 중");
  // 응답이 없으면 시간 초과로 미완료 처리한다(진행 중에 머물지 않는다). 한 번만 상태를 정한다.
  var settled = false;
  var ctrl = typeof AbortController === "function" ? new AbortController() : null;
  var timer = setTimeout(function () { if (ctrl) ctrl.abort(); finish("미완료"); }, 15000);
  function finish(text) { if (settled) return; settled = true; clearTimeout(timer); show(text); }
  fetch("/disconnect/consume", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce: nonce, interactionUid: interactionUid }),
    signal: ctrl ? ctrl.signal : undefined
  }).then(function (res) {
    if (!res.ok) return null;
    return res.json().then(function (body) { return body; }, function () { return null; });
  }).then(function (body) {
    // 완료는 서버가 status=completed를 준 경우에만. 나머지(형식 불량·오류 응답 포함)는 미완료다.
    // 해제 뒤 새 연결이 남아 있으면(newerConnection) 완료가 아니다. 같은 키 재시도는 효과가 없으므로 새 해제를 안내한다.
    finish(body && body.status === "completed" ? "완료" : (body && body.newerConnection === true ? NEWER : "미완료"));
  }).catch(function () { finish("미완료"); });
})();`;

const SCRIPT_HASH = `sha256-${createHash("sha256").update(SCRIPT, "utf8").digest("base64")}`;

// 본문 HTML. returnUrl은 설정값(OAUTH_DISCONNECT_RETURN_URL)이고, fragment 없이 그대로 href에 넣는다. 요청값은 쓰지 않는다.
// "다시 시도" 링크는 설정된 경우에만 있고, 기본은 숨김이다. 스크립트가 "미완료"일 때만 보이게 한다.
const escapeAttr = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
export function buildDisconnectPageHtml({ returnUrl } = {}) {
  const link = typeof returnUrl === "string" && returnUrl !== "" && !returnUrl.includes("#")
    ? `\n<p><a id="retry" href="${escapeAttr(returnUrl)}#retry" hidden>다시 시도</a></p>`
    : "";
  const again = typeof returnUrl === "string" && returnUrl !== "" && !returnUrl.includes("#")
    ? `\n<p><a id="again" href="${escapeAttr(returnUrl)}" hidden>새로 해제하기</a></p>`
    : "";
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>연결 해제</title>
</head>
<body>
<main>
<h1>연결 해제</h1>
<p id="status">진행 중</p>${link}${again}
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

export const DISCONNECT_PAGE_HTML = buildDisconnectPageHtml({});

export const DISCONNECT_PAGE_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'self'; script-src '${SCRIPT_HASH}'; style-src 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
});

/** GET /disconnect/consume 응답. 쿼리·본문 입력을 읽지 않는다. returnUrl은 설정값만 받는다. */
export function disconnectPageResponse({ returnUrl } = {}) {
  return { statusCode: 200, headers: { ...DISCONNECT_PAGE_HEADERS }, cookies: [], body: buildDisconnectPageHtml({ returnUrl }) };
}

// 시작 거부 안내 HTML (RPL-644). /disconnect/start가 거부될 때(503 DisconnectUnavailable)만 쓴다.
// 최상위 이동(Sec-Fetch-Mode navigate, Sec-Fetch-Dest document)이고 Accept가 text/html인 요청에만 낸다. 그 밖의 요청은 JSON을 그대로 낸다.
// 요청 값(query·헤더 값)은 HTML에 넣지 않는다. 계정 상태와 거부 사유에 따라 문구를 달리하지 않는다.
export function wantsHtmlNavigation(headers) {
  const h = headers ?? {};
  if (h["sec-fetch-mode"] !== "navigate" || h["sec-fetch-dest"] !== "document") return false;
  return typeof h.accept === "string" && h.accept.toLowerCase().includes("text/html");
}

// 복귀 주소가 설정돼 있고 쿼리·fragment가 없을 때만 연결 관리 링크를 둔다(설정값만 쓴다).
const exitLinkable = (returnUrl) => typeof returnUrl === "string" && returnUrl !== "" && !/[?#]/.test(returnUrl);

export function buildStartRefusedHtml({ returnUrl } = {}) {
  const exit = exitLinkable(returnUrl) ? `\n<p><a href="${escapeAttr(returnUrl)}">연결 관리로 돌아가기</a></p>` : "";
  return `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="no-referrer">
<title>연결을 해제하지 못했어요</title>
</head>
<body>
<main>
<h1>연결을 해제하지 못했어요</h1>
<p>아직 연결이 남아 있을 수 있어요.</p>${exit}
</main>
</body>
</html>
`;
}

export const START_REFUSED_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; script-src 'none'; style-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
});

/** 시작 거부 503 HTML 응답. 상태 코드는 JSON 응답과 같은 503이다. */
export function startRefusedHtmlResponse({ returnUrl } = {}) {
  return { statusCode: 503, headers: { ...START_REFUSED_HEADERS }, cookies: [], body: buildStartRefusedHtml({ returnUrl }) };
}
