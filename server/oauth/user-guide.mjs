// 사용자에게 보이는 OAuth 호스트 오류 응답에 붙이는 재연결 안내 (RPL-447, Owner 결정).
// FE 동의 화면의 RECONNECT_GUIDE와 같은 의미다. 응답 상태 코드·보안 판정·redirect는 바꾸지 않고 본문에 안내 필드만 더한다.
export const RECONNECT_GUIDE = "연결이 완료되지 않았어요. 잠시 뒤 Claude로 돌아가 다시 연결해 주세요.";

// 브라우저가 직접 연 실패 화면(RPL-447 2차). Accept에 text/html이 있을 때만 쓴다. 상태 코드는 호출자가 정한 그대로다.
// 본문은 고정 문자열이다. 사용자 입력·식별자·오류 원문을 넣지 않는다.
export const RECONNECT_HTML = "<!doctype html><html lang=\"ko\"><head><meta charset=\"utf-8\"><title>다시 연결 필요</title></head>"
  + "<body><h1>연결이 완료되지 않았어요</h1><p>잠시 뒤 Claude로 돌아가 다시 연결해 주세요.</p></body></html>";

/** Accept 헤더가 HTML을 원하는지 본다(대소문자 무시). 헤더가 없으면 JSON을 준다. */
export function wantsHtml(headers) {
  const accept = headers?.accept;
  return typeof accept === "string" && accept.toLowerCase().includes("text/html");
}

/** 브라우저용 재연결 안내 응답. 캐시·Referer 누출을 막는다. */
export function reconnectHtmlResponse(statusCode, extraHeaders = {}) {
  return {
    statusCode,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", ...extraHeaders },
    body: RECONNECT_HTML,
  };
}
