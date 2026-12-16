// 베타 초대 메일 템플릿 (RPL-464 Phase 4, 설계 ses-minimal-design.md 2.1). 순수 함수이며 발송하지 않는다.
//
// 규칙:
//   - 본문은 text/plain 하나다. 코드 안 고정 문구에 치환 값만 넣는다. HTML을 쓰지 않으므로 이스케이프 대상이 없다.
//   - 치환 값은 설정값(서비스 이름·문의처·기준 URL)과 토큰 링크뿐이다. 수신자 이름·이메일·신청 ID는 넣지 않는다.
//   - 기준 URL은 https여야 하고 쿼리·fragment가 없어야 한다. 토큰은 fragment(#t=)에만 붙는다(서버 로그·Referer에 남지 않게 한다).
//   - 제목은 한 줄이다. 줄바꿈이 들어간 서비스 이름은 헤더 주입이므로 거부한다.

const LINE_BREAK = /[\r\n]/;

function requireLine(value, field) {
  if (typeof value !== "string" || value.trim() === "" || LINE_BREAK.test(value)) {
    throw new Error(`${field}은(는) 줄바꿈이 없는 비어 있지 않은 문자열이어야 한다`);
  }
  return value.trim();
}

/** 초대 링크를 만든다. 기준 URL은 https이고 쿼리·fragment가 없어야 하며, 토큰은 #t= 뒤에만 붙는다. */
export function buildInviteLink(baseUrl, token) {
  if (typeof baseUrl !== "string") throw new Error("초대 기준 URL이 문자열이 아니다");
  let url;
  try { url = new URL(baseUrl); } catch { throw new Error("초대 기준 URL 형식이 아니다"); }
  if (url.protocol !== "https:") throw new Error("초대 기준 URL은 https여야 한다");
  if (url.search !== "" || url.hash !== "") throw new Error("초대 기준 URL에 쿼리·fragment가 없어야 한다");
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]+$/.test(token)) throw new Error("토큰 형식이 아니다");
  return `${url.origin}${url.pathname}#t=${token}`;
}

/**
 * 승인 초대 메일(T1)을 만든다.
 * 반환: { subject, text }. 본문에는 수신 주소가 없고, 링크 외에 식별자가 없다.
 */
export function renderInviteMail({ inviteUrl, expiresHours, serviceName, supportContact }) {
  if (typeof inviteUrl !== "string" || !inviteUrl.startsWith("https://") || !inviteUrl.includes("#t=")) {
    throw new Error("초대 링크는 https 기준 URL과 #t= 토큰을 가져야 한다");
  }
  if (!Number.isInteger(expiresHours) || expiresHours <= 0) throw new Error("만료 시간은 양의 정수여야 한다");
  const name = requireLine(serviceName, "서비스 이름");
  const contact = requireLine(supportContact, "문의처");
  const subject = `${name} 베타 초대 안내`;
  const text = [
    `${name} 베타 신청이 승인되었습니다.`,
    "",
    "아래 링크에서 가입을 이어서 진행해 주세요.",
    inviteUrl,
    "",
    `이 링크는 ${expiresHours}시간 동안 유효하며 한 번만 사용할 수 있습니다.`,
    "신청하지 않으셨다면 이 메일을 무시해 주세요.",
    "",
    `문의: ${contact}`,
  ].join("\n");
  return { subject, text };
}
