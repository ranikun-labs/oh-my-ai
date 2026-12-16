// 베타 신청 저장소 (RPL-464). 순수 모듈이며 HTTP·Lambda에 연결하지 않는다.
//
// 상태 전이: pending → approved | rejected 뿐이다. 되돌림(approved → pending 등)은 없다.
// - 신청 접수는 멱등이다. 같은 이메일로 다시 신청하면 기존 레코드를 돌려주고 새 레코드를 만들지 않는다.
// - 결정(승인·거절)은 "status = pending"일 때만 쓰는 조건부 UpdateItem이다.
//   같은 결정이 두 번 와도 전이는 한 번만 일어난다. 두 번째는 changed: false를 돌려준다.
//
// 범위 밖: 이메일이 같다는 이유로 기존 계정과 자동 결합하지 않는다. 계정 결합은 이 모듈이 하지 않는다.
// 초대 토큰 필드(currentTokenHash 등)는 invite-store.mjs가 같은 레코드에 쓴다. 여기서 반환하는 뷰에는 넣지 않는다.
import crypto from "node:crypto";
import { isOwnerContext } from "./owner-context.mjs";
import {
  APPLICATION_STATUS, BetaInputError, DECISION_REF_MAX_LENGTH, INTRODUCTION_MAX_LENGTH, NAME_MAX_LENGTH,
  RETENTION_SECONDS, PENDING_RETENTION_SECONDS, TTL_ATTRIBUTE, applicationPk, createTable, isPendingExpired, nowSeconds, normalizeEmail, validateText,
} from "./common.mjs";

// 신청 ID 길이(바이트). 16바이트 이상의 랜덤 값이다. 이메일에서 계산하지 않는다.
export const APPLICATION_ID_BYTES = 32;

// 신청 세대 번호 없음(R7 MAJOR-01). 신청의 정체는 랜덤 신청 ID(applicationId) 하나다.
// 세대 번호는 프로세스 로컬 시계로 만들어 Lambda 인스턴스 사이에서 순서가 뒤집혔고, 순서 비교의 근거가 되면 안 된다.
// 그래서 세대 번호를 만들지 않고, 모든 조건부 쓰기는 applicationId 일치만 본다.

// 외부에 돌려주는 신청 뷰. 토큰 관련 필드는 제외한다.
// at을 주면 대기 신청의 논리 만료를 반영한다(만료된 대기 신청은 status "expired"로 보인다). 저장된 상태는 바꾸지 않는다.
export function toApplicationView(item, at) {
  if (!item) return undefined;
  const view = {
    email: item.email,
    name: item.name,
    introduction: item.introduction,
    status: at !== undefined && isPendingExpired(item, at) ? "expired" : item.status,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
  if (item.decidedAt !== undefined) view.decidedAt = item.decidedAt;
  return view;
}

export function createApplicationStore({ client, commands, tableName, now = nowSeconds, randomBytes = crypto.randomBytes }) {
  const table = createTable({ client, commands, tableName });

  /**
   * 신청 접수. 같은 이메일이 이미 있으면 기존 레코드를 돌려주고 created: false를 준다.
   * 두 번째 신청의 이름·소개 문구는 저장하지 않는다(처음 신청 내용을 보존한다).
   */
  async function submitApplication({ email, name, introduction, ageConfirmed }) {
    const normalized = normalizeEmail(email);
    const cleanName = validateText(name, { field: "이름", max: NAME_MAX_LENGTH, required: true });
    const cleanIntro = validateText(introduction, { field: "소개 문구", max: INTRODUCTION_MAX_LENGTH, required: false });
    const ts = now();
    // 신청 ID는 신청을 처음 만들 때 한 번 랜덤으로 뽑고 바꾸지 않는다. 이메일로는 계산할 수 없다.
    // Identity 결합은 이 값으로만 한다. 이메일 키(pk)는 레코드 조회와 멱등 판정에만 쓴다.
    const pendingExpiresAt = ts + PENDING_RETENTION_SECONDS;
    const item = {
      pk: applicationPk(normalized),
      applicationId: randomBytes(APPLICATION_ID_BYTES).toString("base64url"),
      email: normalized,
      name: cleanName,
      introduction: cleanIntro,
      status: APPLICATION_STATUS.PENDING,
      createdAt: ts,
      updatedAt: ts,
      // 대기 기간(최대 30일)의 논리 만료 시각. 연장하지 않는다(중복 신청은 이 값을 건드리지 않는다).
      pendingExpiresAt,
      // 물리 삭제 후보 TTL. 비동기 삭제라 논리 만료의 근거가 아니다.
      [TTL_ATTRIBUTE]: pendingExpiresAt,
      // 만 14세 이상 자기확인 시각. 생년월일은 저장하지 않는다. 확인 여부(true)만 남긴다.
      ...(ageConfirmed === true ? { ageConfirmedAt: ts } : {}),
    };
    if (await table.putIfAbsent(item)) {
      return { created: true, applicationId: item.applicationId, application: toApplicationView(item, ts) };
    }
    // 기존 레코드가 있다. 살아 있는 대기 신청이면 그대로 돌려준다(멱등, 만료 시각 연장 없음).
    const existing = await table.get(item.pk);
    if (!existing) throw new Error("신청 레코드를 읽을 수 없다");
    if (isPendingExpired(existing, ts)) {
      // 만료된 대기 신청 자리에 새 신청을 만든다. 조건부 교체: 읽은 뒤에도 여전히 대기 만료 상태일 때만 쓴다.
      const replaced = await table.putIf({
        item,
        condition: "#status = :pending AND #pendingExpiresAt <= :now",
        names: { "#status": "status", "#pendingExpiresAt": "pendingExpiresAt" },
        values: { ":pending": APPLICATION_STATUS.PENDING, ":now": ts },
      });
      if (replaced) return { created: true, applicationId: item.applicationId, application: toApplicationView(item, ts) };
      const again = await table.get(item.pk);
      if (!again) throw new Error("신청 레코드를 읽을 수 없다");
      return { created: false, applicationId: again.applicationId, application: toApplicationView(again, ts) };
    }
    return { created: false, applicationId: existing.applicationId, application: toApplicationView(existing, ts) };
  }

  /**
   * 결정(approved | rejected)을 한 번만 적용한다.
   * decisionRef는 승인 근거 참조(예: Jira 키, Owner 결정 기록 링크)다. 같은 요청 재전송 판별에 쓴다.
   * 반환: changed true면 이번 호출이 전이를 일으켰다. false면 이미 결정된 상태(status)를 돌려준다.
   */
  // applicationId가 주어지면 결정은 그 신청에만 적용한다(RPL-464 D475-R8-M01). 같은 이메일의 새 신청을 옛 요청이 결정하지 못하게 한다.
  // 운영자 진입점은 applicationId를 필수로 받는다. 이 함수 단독 호출은 기존 동작(이메일 기준)을 유지한다.
  async function decideApplication({ owner, email, decision, decisionRef, applicationId }) {
    // 결정은 Owner 작업 컨텍스트(운영자 진입점에서만 만든다)가 있어야 한다. payload 값으로는 통과하지 못한다.
    if (!isOwnerContext(owner)) throw new BetaInputError("Owner 작업 컨텍스트가 아니다");
    const normalized = normalizeEmail(email);
    if (decision !== APPLICATION_STATUS.APPROVED && decision !== APPLICATION_STATUS.REJECTED) {
      throw new BetaInputError("결정은 approved 또는 rejected만 가능하다");
    }
    const ref = validateText(decisionRef, { field: "결정 근거", max: DECISION_REF_MAX_LENGTH, required: true });
    if (applicationId !== undefined && (typeof applicationId !== "string" || applicationId === "")) {
      throw new BetaInputError("신청 ID 형식이 맞지 않다");
    }
    const bound = applicationId !== undefined;
    const pk = applicationPk(normalized);
    const ts = now();
    const changed = await table.updateIf({
      pk,
      // 승인·거절은 대기 상태이고 만료 시각 전이며 같은 신청일 때만 쓴다. 만료와 승인의 경쟁은 이 조건부 쓰기가 한쪽만 이기게 한다.
      condition: `#status = :pending AND #pendingExpiresAt > :now${bound ? " AND #applicationId = :aid" : ""}`,
      // 결정 뒤 90일 상한: 거절·미가입 신청은 이 시각 이후 TTL로 지연 삭제된다(가입 완료 시 markSignedUp이 다시 잡는다).
      update: "SET #status = :to, #decisionRef = :ref, #decidedAt = :ts, #updatedAt = :ts, #ttl = :exp",
      names: {
        "#status": "status", "#decisionRef": "decisionRef", "#decidedAt": "decidedAt", "#updatedAt": "updatedAt", "#ttl": TTL_ATTRIBUTE,
        "#pendingExpiresAt": "pendingExpiresAt",
        ...(bound ? { "#applicationId": "applicationId" } : {}),
      },
      values: {
        ":pending": APPLICATION_STATUS.PENDING, ":to": decision, ":ref": ref, ":ts": ts, ":exp": ts + RETENTION_SECONDS, ":now": ts,
        ...(bound ? { ":aid": applicationId } : {}),
      },
    });
    if (changed) return { changed: true, status: decision };
    const current = await table.get(pk);
    if (!current) return { changed: false, status: undefined, reason: "not_found" };
    // 다른 신청(같은 이메일의 새 신청)이면 상태를 알려주지 않는다. 옛 요청에 새 신청의 상태가 새지 않게 한다.
    if (bound && current.applicationId !== applicationId) return { changed: false, status: undefined, reason: "mismatch" };
    // 조건 실패 이유가 만료인지 구분한다. 만료된 대기 신청은 저장 상태가 pending이어도 결정되지 않는다.
    if (isPendingExpired(current, ts)) return { changed: false, status: "expired", reason: "expired" };
    return {
      changed: false,
      status: current.status,
      // 같은 결정 근거로 다시 온 요청인지 알려준다(재전송 판별용). 다른 근거면 충돌로 본다.
      sameDecision: current.status === decision && current.decisionRef === ref,
    };
  }

  /** 상태 조회(강한 일관성). 뷰만 돌려준다. */
  async function getApplication({ email }) {
    const item = await table.get(applicationPk(normalizeEmail(email)));
    return toApplicationView(item, now());
  }

  return { submitApplication, decideApplication, getApplication };
}
