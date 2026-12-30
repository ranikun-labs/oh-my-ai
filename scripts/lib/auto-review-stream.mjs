// RPL-541 deep output cap: Messages API 스트리밍(SSE) 응답을 비스트리밍 응답과 같은 모양으로 모은다. 네트워크를 호출하지 않는다.
// 원칙:
// - 결과 모양은 {model, stop_reason, content:[{type:"text", text}|{type}], usage} 다. 이 모양을 parseReviewResponse 에 그대로 넘긴다.
// - thinking 내용은 저장하지 않는다(블록 종류만 남기고 글은 버린다). 추론 토큰 수만 usage.output_tokens_details.thinking_tokens 로 받는다.
// - ping·주석·모르는 이벤트는 무시한다. error 이벤트, message_stop 없는 종료, 읽기 실패·시간 초과, 크기 상한 초과는 실패(ok:false)다.
// - 실패 결과에도 그때까지 받은 모델·종료 사유·토큰 수(partial)를 돌려준다. 부분 답 텍스트는 돌려주지 않는다.
// - 오류 사유에는 응답 원문·토큰 값을 넣지 않는다. 고정 종류 이름만 준다.
export const STREAM_MAX_BYTES = 8 * 1024 * 1024;
export const STREAM_KIND = Object.freeze({
  ERROR_EVENT: "오류 이벤트",
  NO_MESSAGE_STOP: "message_stop 없음",
  DISCONNECTED: "연결 끊김",
  TIMED_OUT: "시간 초과",
  TOO_LARGE: "크기 상한 초과",
  MALFORMED: "형식 오류",
});

const TOKEN_FIELDS = ["input_tokens", "output_tokens"];
const isInt = (v) => Number.isInteger(v) && v >= 0;

// usage 는 원래 모양(input_tokens·output_tokens·output_tokens_details.thinking_tokens)으로 누적한다. message_delta 의 값은 누적값이라 덮어쓴다.
function mergeUsage(usage, u) {
  if (!u || typeof u !== "object") return;
  for (const k of TOKEN_FIELDS) if (isInt(u[k])) usage[k] = u[k];
  const thinking = u.output_tokens_details?.thinking_tokens;
  if (isInt(thinking)) usage.output_tokens_details = { thinking_tokens: thinking };
}

// body: 웹 ReadableStream(getReader 가 있는 객체). 예외를 던지지 않는다.
export async function readSseMessage(body, { maxBytes = STREAM_MAX_BYTES } = {}) {
  const st = { model: null, stop_reason: null, usage: {}, blocks: [], done: false };
  const partial = () => ({ model: st.model, stop_reason: st.stop_reason, usage: { ...st.usage } });
  const fail = (kind) => ({ ok: false, kind, partial: partial() });
  if (!body || typeof body.getReader !== "function") return fail(STREAM_KIND.DISCONNECTED);
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let bytes = 0;
  let buf = "";
  let eventName = null;
  let dataLines = [];

  const dispatch = (ev, data) => {
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return STREAM_KIND.MALFORMED;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
    const type = typeof obj.type === "string" ? obj.type : ev;
    switch (type) {
      case "message_start":
        if (typeof obj.message?.model === "string" && obj.message.model.trim() !== "") st.model = obj.message.model;
        mergeUsage(st.usage, obj.message?.usage);
        return null;
      case "content_block_start": {
        const cb = obj.content_block;
        if (!isInt(obj.index) || !cb || typeof cb.type !== "string") return null;
        st.blocks[obj.index] = { type: cb.type, text: cb.type === "text" && typeof cb.text === "string" ? cb.text : "" };
        return null;
      }
      case "content_block_delta": {
        const b = st.blocks[obj.index];
        if (b && b.type === "text" && obj.delta?.type === "text_delta" && typeof obj.delta.text === "string") b.text += obj.delta.text;
        return null;
      }
      case "message_delta":
        if (typeof obj.delta?.stop_reason === "string" || obj.delta?.stop_reason === null) st.stop_reason = obj.delta.stop_reason;
        mergeUsage(st.usage, obj.usage);
        return null;
      case "message_stop":
        st.done = true;
        return null;
      case "error":
        return STREAM_KIND.ERROR_EVENT;
      default:
        return null; // ping, content_block_stop, 모르는 이벤트는 무시한다.
    }
  };

  // 한 줄을 처리한다. 빈 줄이면 쌓인 이벤트를 보낸다. 실패 종류를 돌려주거나 null 이다.
  const onLine = (raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") {
      if (dataLines.length === 0) {
        eventName = null;
        return null;
      }
      const ev = eventName;
      const data = dataLines.join("\n");
      eventName = null;
      dataLines = [];
      return dispatch(ev, data);
    }
    if (line.startsWith(":")) return null;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "event") eventName = value;
    else if (field === "data") dataLines.push(value);
    return null;
  };
  const feed = (text) => {
    buf += text;
    let nl = buf.indexOf("\n");
    while (nl !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const bad = onLine(line);
      if (bad) return bad;
      nl = buf.indexOf("\n");
    }
    return null;
  };
  const stopReading = () => {
    try {
      reader.cancel()?.catch?.(() => {});
    } catch {
      // 취소 실패는 무시한다(결과는 이미 정해졌다).
    }
  };

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        stopReading();
        return fail(STREAM_KIND.TOO_LARGE);
      }
      const bad = feed(decoder.decode(value, { stream: true }));
      if (bad) {
        stopReading();
        return fail(bad);
      }
    }
  } catch (e) {
    return fail(e?.name === "TimeoutError" || e?.name === "AbortError" ? STREAM_KIND.TIMED_OUT : STREAM_KIND.DISCONNECTED);
  }
  // 끝까지 받은 뒤 남은 글자와 줄을 처리한다(마지막 빈 줄이 없어도 쌓인 이벤트는 보낸다).
  const tail = feed(decoder.decode());
  if (tail) return fail(tail);
  if (buf !== "") {
    const rest = onLine(buf);
    buf = "";
    if (rest) return fail(rest);
  }
  const flushed = onLine("");
  if (flushed) return fail(flushed);
  if (!st.done) return fail(STREAM_KIND.NO_MESSAGE_STOP);
  const content = st.blocks.filter((b) => b).map((b) => (b.type === "text" ? { type: "text", text: b.text } : { type: b.type }));
  return { ok: true, message: { model: st.model, stop_reason: st.stop_reason, content, usage: { ...st.usage } } };
}
