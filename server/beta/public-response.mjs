// 공개 HTTP 계층이 쓰는 응답 변환 (RPL-464). 순수 함수만 있다. 이 모듈은 아무것도 import하지 않는다.
//
// 원칙: 공개 응답은 내부 상태를 알려주지 않는다.
//   - 신청 응답은 최초 신청·재신청·이미 승인/거절된 신청 모두 같은 모양이다. 존재 여부나 상태를 추측할 수 없게 한다.
//   - 신청 ID, 이메일, 이름, 상태, 생성 시각은 응답에 넣지 않는다.
//   - 초대 확인 응답은 유효/무효 둘뿐이다. 내부 사유(invalid, replaced, consumed, expired, not_approved)는 모두 무효 하나로 묶는다.
// 공개 응답 바이트가 같은지는 JSON 직렬화 결과로 검사한다(테스트).

const RECEIVED = Object.freeze({ status: "received" });
const VALID = Object.freeze({ valid: true });
const INVALID = Object.freeze({ valid: false });

/** 신청 접수 응답. 입력(내부 결과)은 보지 않는다. 항상 같은 모양을 돌려준다. */
export function toPublicSubmitResponse(_internalResult) {
  return { ...RECEIVED };
}

/** 초대 확인 응답. 내부 결과의 ok만 본다. 사유는 응답에 넣지 않는다. */
export function toPublicInspectResponse(internalResult) {
  return internalResult?.ok === true ? { ...VALID } : { ...INVALID };
}
