// RPL-462: 세션 간 질의·응답 메시지 봉투(envelope) 검증. 순수 함수만 둔다. 파일·네트워크·시계 접근 없음(now는 호출자가 주입).
// 정본: docs/harness/communication-spec.md §7.
// Lambda 런타임이 쓰지 않는다. 런타임 소비가 생기면 scripts/lib로 올리고, 그 PR은 운영 배포 트리거에 해당한다.
//
// 원칙 (fail-closed)
// - 알 수 없는 입력, 필수 필드 누락, 해석할 수 없는 시각은 모두 거절한다.
// - 이 모듈은 승인을 만들지 않는다. ok:true는 "봉투 형식과 거절 규칙을 통과했다"는 뜻일 뿐이다.
// - withinApprovedScope·withinDelegatedScope는 호출자의 주장이다. 권한 증명이 아니므로, 호출자가 넘긴 값을 그대로 믿는 한계가 있다.
// - 중복 판정은 호출자가 seen을 관리한다. 이 함수는 seen을 바꾸지 않는다. 처리한 msg_id를 seen에 넣는 것은 호출자 몫이다.

export const MESSAGE_TYPES = Object.freeze([
  "question",
  "answer",
  "info_request",
  "info_response",
  "proposal",
  "decision_notice",
  "report",
]);

export const AUTHORITY_CLASSES = Object.freeze([
  "communication",
  "decision",
  "execution-request",
]);

export const MAX_HOPS = 3;

// 답이 필요 없는 유형. 이 유형의 reply_by는 null이어야 하고, 그 밖의 유형은 시각이 있어야 한다(RPL-466).
export const NO_REPLY_TYPES = Object.freeze(["report", "decision_notice"]);

export const REQUIRED_FIELDS = Object.freeze([
  "msg_id",
  "corr_id",
  "in_reply_to",
  "from",
  "to",
  "type",
  "sent_at",
  "expires",
  "hops",
  "wait_chain",
  "reply_by",
  "authority_class",
  "body",
]);

const fail = reason => ({ ok: false, reason });
const pass = () => ({ ok: true, reason: null });

// now: 숫자(ms), Date, 또는 ISO 문자열. 해석 못 하면 NaN.
function toMillis(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string") return Date.parse(value);
  return NaN;
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

// seen: Set 또는 배열. 그 밖의 값이면 옵션 오류로 거절한다.
function toSeenSet(seen) {
  if (seen instanceof Set) return seen;
  if (Array.isArray(seen)) return new Set(seen);
  return null;
}

// 봉투 1개를 검증한다. 규칙 순서: 형식 → 유형 → 시각 → 홉 → 순환 → 중복 → 승인 범위.
// options.withinApprovedScope === true 일 때만 execution-request를 받아들인다(수신 세션의 기존 승인 범위 안).
export function validateEnvelope(env, options) {
  if (!options || typeof options !== "object") return fail("invalid_options");

  const now = toMillis(options.now);
  if (!Number.isFinite(now)) return fail("invalid_options");
  if (!isNonEmptyString(options.self)) return fail("invalid_options");
  const seen = toSeenSet(options.seen);
  if (!seen) return fail("invalid_options");

  if (!env || typeof env !== "object" || Array.isArray(env)) return fail("invalid_envelope");

  for (const field of REQUIRED_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(env, field) || env[field] === undefined) {
      return fail(`missing_field:${field}`);
    }
  }

  // in_reply_to는 첫 질문에서 null이 정상이다. 나머지는 빈 문자열을 허용하지 않는다.
  for (const field of ["msg_id", "corr_id", "from", "to", "sent_at", "expires", "body"]) {
    if (!isNonEmptyString(env[field])) return fail(`invalid_field:${field}`);
  }
  if (env.in_reply_to !== null && !isNonEmptyString(env.in_reply_to)) return fail("invalid_field:in_reply_to");

  if (!MESSAGE_TYPES.includes(env.type)) return fail("unknown_type");
  if (NO_REPLY_TYPES.includes(env.type)) {
    if (env.reply_by !== null) return fail("invalid_field:reply_by");
  } else if (!isNonEmptyString(env.reply_by)) {
    return fail("invalid_field:reply_by");
  }
  if (!AUTHORITY_CLASSES.includes(env.authority_class)) return fail("unknown_authority_class");
  // decision_notice는 위임 결정이므로 decision 등급이어야 한다(RPL-466 F4).
  if (env.type === "decision_notice" && env.authority_class !== "decision") return fail("type_class_mismatch");

  // 받는 세션은 이 세션이어야 한다. 자기 자신에게 보낸 메시지도 거절한다.
  if (env.to !== options.self) return fail("wrong_recipient");
  if (env.from === options.self) return fail("self_message");

  // 답(answer·info_response)은 무엇에 대한 답인지 적혀 있어야 한다.
  if ((env.type === "answer" || env.type === "info_response") && env.in_reply_to === null) {
    return fail("missing_in_reply_to");
  }

  const expires = toMillis(env.expires);
  const replyBy = env.reply_by === null ? NaN : toMillis(env.reply_by);
  const sentAt = toMillis(env.sent_at);
  const replyOk = env.reply_by === null || Number.isFinite(replyBy);
  if (!Number.isFinite(expires) || !replyOk || !Number.isFinite(sentAt)) {
    return fail("invalid_time");
  }
  if (expires < now) return fail("expired");

  if (!Number.isInteger(env.hops) || env.hops < 0) return fail("invalid_hops");
  if (env.hops > MAX_HOPS) return fail("hop_limit");

  if (!Array.isArray(env.wait_chain) || !env.wait_chain.every(isNonEmptyString)) {
    return fail("invalid_field:wait_chain");
  }
  if (env.wait_chain.includes(options.self)) return fail("cycle");

  if (seen.has(env.msg_id)) return fail("duplicate");

  if (env.authority_class === "execution-request" && options.withinApprovedScope !== true) {
    return fail("execution_requires_owner_decision");
  }
  if (env.authority_class === "decision" && options.withinDelegatedScope !== true) {
    return fail("decision_requires_owner_decision");
  }

  return pass();
}

// 교착 판정: reply_by가 지났으면 대기를 끝내고 상위 세션 또는 Owner에게 올린다.
// 반환값은 판정만 한다. 실제 상승 전송은 호출자가 한다(이 모듈은 I/O 없음).
export function checkDeadlock(env, now) {
  // 답이 필요 없는 유형의 null만 교착 대상이 아니다. 답을 기다리는 유형의 null은 상위 보고로 올린다(RPL-466 F5).
  if (env && NO_REPLY_TYPES.includes(env.type) && env.reply_by === null) return { escalate: false, reason: "no_reply_expected" };
  const nowMs = toMillis(now);
  const replyBy = toMillis(env && env.reply_by);
  if (!Number.isFinite(nowMs) || !Number.isFinite(replyBy)) {
    return { escalate: true, reason: "invalid_time" };
  }
  if (replyBy < nowMs) return { escalate: true, reason: "reply_deadline_passed" };
  return { escalate: false, reason: null };
}
