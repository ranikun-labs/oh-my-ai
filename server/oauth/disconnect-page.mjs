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
  function show(text) { status.textContent = text; }
  var params = new URLSearchParams(location.hash.replace(/^#/, ""));
  var nonce = params.get("nonce");
  var interactionUid = params.get("interactionUid");
  try { history.replaceState(null, "", location.pathname); } catch (e) { /* 지우지 못해도 아래 판정은 그대로 한다 */ }
  if (!nonce || !interactionUid || !NAME_RE.test(nonce) || !NAME_RE.test(interactionUid)) { show("미완료"); return; }
  show("진행 중");
  fetch("/disconnect/consume", {
    method: "POST",
    credentials: "same-origin",
    cache: "no-store",
    redirect: "error",
    referrerPolicy: "no-referrer",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nonce: nonce, interactionUid: interactionUid })
  }).then(function (res) {
    if (!res.ok) { show("미완료"); return null; }
    return res.json().catch(function () { return null; });
  }).then(function (body) {
    if (body && body.status === "completed") { show("완료"); } else if (body !== null) { show("미완료"); }
  }).catch(function () { show("미완료"); });
})();`;

const SCRIPT_HASH = `sha256-${createHash("sha256").update(SCRIPT, "utf8").digest("base64")}`;

export const DISCONNECT_PAGE_HTML = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<title>연결 해제</title>
</head>
<body>
<main>
<h1>연결 해제</h1>
<p id="status">진행 중</p>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;

export const DISCONNECT_PAGE_HEADERS = Object.freeze({
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'self'; script-src '${SCRIPT_HASH}'; style-src 'none'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
});

/** GET /disconnect/consume 응답. 쿼리·본문 입력을 읽지 않는다. */
export function disconnectPageResponse() {
  return { statusCode: 200, headers: { ...DISCONNECT_PAGE_HEADERS }, cookies: [], body: DISCONNECT_PAGE_HTML };
}
