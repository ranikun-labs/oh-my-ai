// RPL-541 deep output cap: Messages API 스트리밍(SSE) 응답을 비스트리밍 응답과 같은 모양으로 모은다. 네트워크를 호출하지 않는다.
// 원칙:
// - 결과 모양은 {model, stop_reason, content:[{type:"text", text}|{type}], usage} 다. 이 모양을 parseReviewResponse 에 그대로 넘긴다.
// - thinking 내용은 저장하지 않는다(블록 종류만 남기고 글은 버린다). 추론 토큰 수만 usage.output_tokens_details.thinking_tokens 로 받는다.
// - 이벤트 순서를 검사한다: message_start 가 먼저 한 번, 블록은 message_delta 전에만 열고 닫고, message_delta 는 모든 블록이 닫힌 뒤,
//   message_stop 은 블록이 모두 닫히고 message_delta 에서 문자열 stop_reason 을 받은 뒤 한 번(message_start 의 값만으로는 안 된다). 어기면 ERROR(이벤트 순서 오류)다.
// - ping·주석·빈 줄·모르는 이벤트는 무시한다. 알려진 이벤트의 필드가 없거나 형식이 틀리면 형식 오류다(조용히 넘기지 않는다).
// - error 이벤트, message_stop 없는 종료, 읽기 실패·시간 초과, 크기 상한 초과는 실패(ok:false)다.
// - 실패 결과에도 그때까지 받은 모델·종료 사유·토큰 수(partial)를 돌려준다. 부분 답 텍스트는 돌려주지 않는다.
// - 오류 사유에는 응답 원문·토큰 값을 넣지 않는다. 고정 종류 이름만 준다.
// - 종료 사유(stop_reason)는 문자열로 한 번 정해지면 다른 문자열로 바뀌지 않는다(바뀌면 순서 오류). null·누락은 정해진 값을 지우지 않는다.
// - UTF-8 이 깨지면(글자 중간에서 끝나거나 잘못된 바이트) 형식 오류다. 연결 끊김과 구분한다.
export const STREAM_MAX_BYTES = 8 * 1024 * 1024;
// 블록 index 상한. 이 값을 넘는 index 는 형식 오류다. index 가 순서대로 오지 않는 것만으로는 막지 않는다.
export const STREAM_MAX_INDEX = 1000;
export const STREAM_KIND = Object.freeze({
  ERROR_EVENT: "오류 이벤트",
  NO_MESSAGE_STOP: "message_stop 없음",
  DISCONNECTED: "연결 끊김",
  TIMED_OUT: "시간 초과",
  TOO_LARGE: "크기 상한 초과",
  MALFORMED: "형식 오류",
  ORDER: "이벤트 순서 오류",
  KIND_MISMATCH: "이벤트 종류 불일치",
});

const TOKEN_FIELDS = ["input_tokens", "output_tokens"];
const KNOWN_EVENTS = new Set(["message_start", "content_block_start", "content_block_delta", "content_block_stop", "message_delta", "message_stop", "error"]);
const isInt = (v) => Number.isInteger(v) && v >= 0;
const validIndex = (v) => Number.isInteger(v) && v >= 0 && v <= STREAM_MAX_INDEX;

// usage 는 원래 모양(input_tokens·output_tokens·output_tokens_details.thinking_tokens)으로 누적한다. message_delta 의 값은 누적값이라 덮어쓴다.
function mergeUsage(usage, u) {
  if (!u || typeof u !== "object") return;
  for (const k of TOKEN_FIELDS) if (isInt(u[k])) usage[k] = u[k];
  const thinking = u.output_tokens_details?.thinking_tokens;
  if (isInt(thinking)) usage.output_tokens_details = { thinking_tokens: thinking };
}

// body: 웹 ReadableStream(getReader 가 있는 객체). 예외를 던지지 않고 구조화된 실패를 돌려준다.
export async function readSseMessage(body, { maxBytes = STREAM_MAX_BYTES } = {}) {
  const st = { started: false, stopped: false, msgDelta: false, msgDeltaStop: false, model: null, stop_reason: null, usage: {}, blocks: new Map() };
  const partial = () => ({ model: st.model, stop_reason: st.stop_reason, usage: { ...st.usage } });
  const fail = (kind) => ({ ok: false, kind, partial: partial() });
  const allClosed = () => [...st.blocks.values()].every((b) => b.closed);
  if (!body || typeof body.getReader !== "function") return fail(STREAM_KIND.DISCONNECTED);
  let reader;
  try {
    reader = body.getReader();
  } catch {
    return fail(STREAM_KIND.DISCONNECTED);
  }
  // 잘못된 UTF-8 은 fatal 디코더로 잡아 형식 오류로 돌린다(바깥 catch 의 연결 끊김과 구분한다). 글자 중간의 바이트 분할은 stream 옵션으로 허용한다.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const decodeSafe = (...args) => {
    try {
      return { text: decoder.decode(...args) };
    } catch {
      return null;
    }
  };
  // 정해진 종료 사유는 한 번 정해지면 다른 문자열로 바꿀 수 없다. 같은 값 반복은 허용하고, 바뀌면 순서 오류다.
  const setStopReason = (v) => {
    if (st.stop_reason !== null && st.stop_reason !== v) return STREAM_KIND.ORDER;
    st.stop_reason = v;
    return null;
  };
  let bytes = 0;
  let buf = "";
  let eventName = null;
  let dataLines = [];

  // 알려진 이벤트 하나를 상태 기계에 넣는다. 실패 종류를 돌려주거나 null 이다.
  const dispatch = (ev, data) => {
    let obj;
    try {
      obj = JSON.parse(data);
    } catch {
      return STREAM_KIND.MALFORMED;
    }
    if (!obj || typeof obj !== "object" || Array.isArray(obj)) return STREAM_KIND.MALFORMED;
    // 이벤트 이름(event 줄, 빈 값 제외)과 JSON type 이 둘 다 있으면 같아야 한다. 다르면 종류 불일치다(모르는 이름도 같다).
    // type 이 있는데 문자열이 아니거나 비었으면 형식 오류, 둘 다 없으면 형식 오류다.
    const nameGiven = typeof ev === "string" && ev !== "";
    const typeGiven = obj.type !== undefined;
    if (typeGiven && (typeof obj.type !== "string" || obj.type === "")) return STREAM_KIND.MALFORMED;
    if (!nameGiven && !typeGiven) return STREAM_KIND.MALFORMED;
    if (nameGiven && typeGiven && ev !== obj.type) return STREAM_KIND.KIND_MISMATCH;
    const type = typeGiven ? obj.type : ev;
    if (type === "ping") return null;
    if (type === "error") return STREAM_KIND.ERROR_EVENT;
    if (!KNOWN_EVENTS.has(type)) return null; // 모르는 이벤트는 무시한다.
    if (st.stopped) return STREAM_KIND.ORDER; // message_stop 뒤의 알려진 이벤트는 순서 오류다.
    switch (type) {
      case "message_start": {
        if (st.started) return STREAM_KIND.ORDER;
        if (!obj.message || typeof obj.message !== "object") return STREAM_KIND.MALFORMED;
        st.started = true;
        if (typeof obj.message.model === "string" && obj.message.model.trim() !== "") st.model = obj.message.model;
        if (typeof obj.message.stop_reason === "string") {
          const bad = setStopReason(obj.message.stop_reason);
          if (bad) return bad;
        }
        mergeUsage(st.usage, obj.message.usage);
        return null;
      }
      case "content_block_start": {
        if (!st.started || st.msgDelta) return STREAM_KIND.ORDER;
        if (!validIndex(obj.index)) return STREAM_KIND.MALFORMED;
        const cb = obj.content_block;
        if (!cb || typeof cb !== "object" || typeof cb.type !== "string") return STREAM_KIND.MALFORMED;
        if (st.blocks.has(obj.index)) return STREAM_KIND.ORDER; // 같은 index 를 두 번 시작할 수 없다.
        st.blocks.set(obj.index, { type: cb.type, text: cb.type === "text" && typeof cb.text === "string" ? cb.text : "", closed: false });
        return null;
      }
      case "content_block_delta": {
        if (!st.started) return STREAM_KIND.ORDER;
        if (!validIndex(obj.index)) return STREAM_KIND.MALFORMED;
        if (!obj.delta || typeof obj.delta !== "object" || typeof obj.delta.type !== "string") return STREAM_KIND.MALFORMED;
        const b = st.blocks.get(obj.index);
        if (!b || b.closed) return STREAM_KIND.ORDER; // 시작 안 한 block 이나 닫힌 block 에는 delta 를 받을 수 없다.
        if (obj.delta.type === "text_delta") {
          if (typeof obj.delta.text !== "string") return STREAM_KIND.MALFORMED;
          if (b.type !== "text") return STREAM_KIND.ORDER; // text 가 아닌 block 에 text_delta 가 오면 순서 오류다.
          b.text += obj.delta.text;
        }
        // 모르는 delta 종류(thinking_delta, signature_delta 등)는 무시한다.
        return null;
      }
      case "content_block_stop": {
        if (!st.started) return STREAM_KIND.ORDER;
        if (!validIndex(obj.index)) return STREAM_KIND.MALFORMED;
        const b = st.blocks.get(obj.index);
        if (!b || b.closed) return STREAM_KIND.ORDER;
        b.closed = true;
        return null;
      }
      case "message_delta": {
        if (!st.started) return STREAM_KIND.ORDER;
        if (!obj.delta || typeof obj.delta !== "object") return STREAM_KIND.MALFORMED;
        const sr = obj.delta.stop_reason;
        if (sr !== undefined && sr !== null && typeof sr !== "string") return STREAM_KIND.MALFORMED;
        if (obj.usage !== undefined && (obj.usage === null || typeof obj.usage !== "object")) return STREAM_KIND.MALFORMED;
        if (!allClosed()) return STREAM_KIND.ORDER; // 열린 block 이 있으면 message_delta 를 받을 수 없다.
        if (typeof sr === "string") {
          const bad = setStopReason(sr);
          if (bad) return bad;
          st.msgDeltaStop = true;
        }
        mergeUsage(st.usage, obj.usage);
        st.msgDelta = true;
        return null;
      }
      case "message_stop": {
        if (!st.started || !allClosed()) return STREAM_KIND.ORDER;
        // message_start 의 stop_reason 은 뒤의 값과 충돌하는지만 본다. message_stop 은 message_delta 에서 문자열 stop_reason 을 받은 뒤에만 허용한다.
        if (!st.msgDeltaStop) return STREAM_KIND.ORDER;
        st.stopped = true;
        return null;
      }
      default:
        return null;
    }
  };

  // 한 줄을 처리한다. 빈 줄이면 쌓인 이벤트를 보낸다. 실패 종류를 돌려주거나 null 이다.
  const onLine = (raw) => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "") {
      if (dataLines.length === 0) {
        const name = eventName;
        eventName = null;
        // data 줄 없이 끝난 알려진 이벤트(ping 제외)는 형식 오류다. 모르는 이벤트와 ping 은 그대로 무시한다.
        if (typeof name === "string" && name !== "" && KNOWN_EVENTS.has(name)) return STREAM_KIND.MALFORMED;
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
      const r = await reader.read();
      if (!r || typeof r !== "object") throw new TypeError("read 결과 형식 오류");
      if (r.done) break;
      if (!(r.value instanceof Uint8Array)) throw new TypeError("read 값 형식 오류");
      bytes += r.value.byteLength;
      if (bytes > maxBytes) {
        stopReading();
        return fail(STREAM_KIND.TOO_LARGE);
      }
      const d = decodeSafe(r.value, { stream: true });
      if (d === null) {
        stopReading();
        return fail(STREAM_KIND.MALFORMED);
      }
      const bad = feed(d.text);
      if (bad) {
        stopReading();
        return fail(bad);
      }
    }
    // 끝까지 받은 뒤 남은 글자와 줄을 처리한다(마지막 빈 줄이 없어도 쌓인 이벤트는 보낸다). 끝에서 글자가 잘렸으면 형식 오류다.
    const last = decodeSafe();
    if (last === null) return fail(STREAM_KIND.MALFORMED);
    const tail = feed(last.text);
    if (tail) return fail(tail);
    if (buf !== "") {
      const rest = onLine(buf);
      buf = "";
      if (rest) return fail(rest);
    }
    const flushed = onLine("");
    if (flushed) return fail(flushed);
  } catch (e) {
    return fail(e?.name === "TimeoutError" || e?.name === "AbortError" ? STREAM_KIND.TIMED_OUT : STREAM_KIND.DISCONNECTED);
  }
  if (!st.stopped) return fail(STREAM_KIND.NO_MESSAGE_STOP);
  const content = [...st.blocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, b]) => (b.type === "text" ? { type: "text", text: b.text } : { type: b.type }));
  return { ok: true, message: { model: st.model, stop_reason: st.stop_reason, content, usage: { ...st.usage } } };
}
