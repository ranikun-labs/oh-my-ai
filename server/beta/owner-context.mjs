// Owner 작업 컨텍스트 (RPL-464, Owner 결정 2026-12-15: AWS IAM 직접 호출 방식).
//
// 경계:
//   - 컨텍스트는 운영자 진입점(operator-entry.mjs)에서만 만든다. 요청 payload의 isOwner·role·accountId 같은 값은 인증 근거가 아니다.
//     진입점은 IAM Invoke 권한을 가진 주체만 도달할 수 있으므로, 도달 자체가 인증이다(Function URL·API Gateway 공개 경로를 연결하지 않는다).
//   - 공개 경로 모듈(application-store 등)은 이 파일의 isOwnerContext만 본다. operator.mjs를 import하지 않는다.
//   - WeakSet 검사는 "일반 객체 위조"만 막는다. 이 파일을 import할 수 있는 코드는 컨텍스트를 만들 수 있다.
//     그래서 운영 코드에서 createOwnerContext를 부르는 곳은 operator-entry.mjs 하나로 정적 시험(beta-operator-entry.test.mjs)이 고정한다.
import { BetaInputError } from "./common.mjs";

const ownerContexts = new WeakSet();

/** Owner 작업 컨텍스트를 만든다. approvalRef는 감사 근거 문자열(예: 요청 ID, 결정 기록 참조)이다. 인증 수단이 아니다. */
export function createOwnerContext({ approvalRef } = {}) {
  if (typeof approvalRef !== "string" || approvalRef.trim().length === 0 || approvalRef.length > 200) {
    throw new BetaInputError("Owner 승인 근거(approvalRef)가 필요하다");
  }
  const ctx = Object.freeze({ kind: "owner", approvalRef: approvalRef.trim() });
  ownerContexts.add(ctx);
  return ctx;
}

/** 이 모듈이 만든 컨텍스트인지 본다. 원시값·일반 객체·복사본은 false다. */
export function isOwnerContext(ctx) {
  return ownerContexts.has(ctx);
}

export function assertOwner(ctx) {
  if (!isOwnerContext(ctx)) throw new BetaInputError("Owner 작업 컨텍스트가 아니다");
}
