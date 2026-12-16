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
  RETENTION_SECONDS, TTL_ATTRIBUTE, applicationPk, createTable, nowSeconds, normalizeEmail, validateText,
} from "./common.mjs";

// 신청 ID 길이(바이트). 16바이트 이상의 랜덤 값이다. 이메일에서 계산하지 않는다.
export const APPLICATION_ID_BYTES = 32;

// 신청 세대 번호(generation)는 신청 생성 시각(초)을 2^20으로 곱한 값이다. 같은 프로세스 안에서는 엄격히 증가한다.
// 이메일별 카운터 행을 두지 않는다(삭제 뒤에도 이메일 파생 값이 남는 것을 막기 위함). 시계가 뒤로 가거나 여러 인스턴스가 같은 초에 만들면 순서 보장이 깨진다(PR 알려진 한계).
const GENERATION_SHIFT = 2 ** 20;
let lastGeneration = 0;
export function nextGenerationFromClock(ts) {
  lastGeneration = Math.max(ts * GENERATION_SHIFT, lastGeneration + 1);
  return lastGeneration;
}

// 외부에 돌려주는 신청 뷰. 토큰 관련 필드는 제외한다.
export function toApplicationView(item) {
  if (!item) return undefined;
  const view = {
    email: item.email,
    name: item.name,
    introduction: item.introduction,
    status: item.status,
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
  async function submitApplication({ email, name, introduction }) {
    const normalized = normalizeEmail(email);
    const cleanName = validateText(name, { field: "이름", max: NAME_MAX_LENGTH, required: true });
    const cleanIntro = validateText(introduction, { field: "소개 문구", max: INTRODUCTION_MAX_LENGTH, required: false });
    const ts = now();
    // 신청 ID는 신청을 처음 만들 때 한 번 랜덤으로 뽑고 바꾸지 않는다. 이메일로는 계산할 수 없다.
    // Identity 결합은 이 값으로만 한다. 이메일 키(pk)는 레코드 조회와 멱등 판정에만 쓴다.
    // 신청 세대 번호(D475 R6 M01): 같은 이메일 안에서 단조 증가한다. 신청을 지워도 카운터는 남으므로 새 세대는 옛 세대보다 크다.
    const generation = nextGenerationFromClock(ts);
    const item = {
      pk: applicationPk(normalized),
      applicationId: randomBytes(APPLICATION_ID_BYTES).toString("base64url"),
      generation,
      email: normalized,
      name: cleanName,
      introduction: cleanIntro,
      status: APPLICATION_STATUS.PENDING,
      createdAt: ts,
      updatedAt: ts,
    };
    if (await table.putIfAbsent(item)) {
      return { created: true, applicationId: item.applicationId, application: toApplicationView(item) };
    }
    // 재신청: 기존 레코드의 신청 ID를 그대로 돌려준다(멱등).
    const existing = await table.get(item.pk);
    if (!existing) throw new Error("신청 레코드를 읽을 수 없다");
    return { created: false, applicationId: existing.applicationId, application: toApplicationView(existing) };
  }

  /**
   * 결정(approved | rejected)을 한 번만 적용한다.
   * decisionRef는 승인 근거 참조(예: Jira 키, Owner 결정 기록 링크)다. 같은 요청 재전송 판별에 쓴다.
   * 반환: changed true면 이번 호출이 전이를 일으켰다. false면 이미 결정된 상태(status)를 돌려준다.
   */
  async function decideApplication({ owner, email, decision, decisionRef }) {
    // 결정은 Owner 작업 컨텍스트(운영자 진입점에서만 만든다)가 있어야 한다. payload 값으로는 통과하지 못한다.
    if (!isOwnerContext(owner)) throw new BetaInputError("Owner 작업 컨텍스트가 아니다");
    const normalized = normalizeEmail(email);
    if (decision !== APPLICATION_STATUS.APPROVED && decision !== APPLICATION_STATUS.REJECTED) {
      throw new BetaInputError("결정은 approved 또는 rejected만 가능하다");
    }
    const ref = validateText(decisionRef, { field: "결정 근거", max: DECISION_REF_MAX_LENGTH, required: true });
    const pk = applicationPk(normalized);
    const ts = now();
    const changed = await table.updateIf({
      pk,
      condition: "#status = :pending",
      // 결정 뒤 90일 상한: 거절·미가입 신청은 이 시각 이후 TTL로 지연 삭제된다(가입 완료 시 markSignedUp이 다시 잡는다).
      update: "SET #status = :to, #decisionRef = :ref, #decidedAt = :ts, #updatedAt = :ts, #ttl = :exp",
      names: { "#status": "status", "#decisionRef": "decisionRef", "#decidedAt": "decidedAt", "#updatedAt": "updatedAt", "#ttl": TTL_ATTRIBUTE },
      values: { ":pending": APPLICATION_STATUS.PENDING, ":to": decision, ":ref": ref, ":ts": ts, ":exp": ts + RETENTION_SECONDS },
    });
    if (changed) return { changed: true, status: decision };
    const current = await table.get(pk);
    if (!current) return { changed: false, status: undefined, reason: "not_found" };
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
    return toApplicationView(item);
  }

  return { submitApplication, decideApplication, getApplication };
}
