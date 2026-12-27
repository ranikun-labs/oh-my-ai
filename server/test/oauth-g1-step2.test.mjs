// RPL-447 G1 2단계 시험(계약 §10.2 G1 2단계, 발효본 4427d5c). 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다.
// 실패 경로마다 시험을 둔다. 실패한 쓰기는 어떤 행도 바꾸지 않아야 한다(한 TransactWrite).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2, Step2RejectedError } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey, clientEpochKey } from "../oauth/consent-store.mjs";
import { pkFor } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "g1-oauth-state";
const CONS = "g1-consent";
const CLIENT = "claude-client";
const TX = "tx-g1-0000000001";
const UID = "uid-g1-1";
const NOW = 1_000_000;
const HANDOFF_CONSENTED = NOW - 3;
const REF = "ref-h-1"; // 핸드오프 nonce 해시(§10.2.a (f)·(i)) 자리표시

function setup({ interactionAcct, pinned, consentPresent = false, consentVersion = "v-cur", epochAtStart = 0, epoch = 0 } = {}) {
  const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read", ...(interactionAcct ? { accountId: interactionAcct } : {}) });
  ddb.rawPut(CONS, {
    pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart,
    ...(pinned ? { boundVersion: pinned, boundRef: "ref-1", boundAt: NOW - 100 } : {}),
  });
  if (epoch > 0) ddb.rawPut(CONS, { pk: clientEpochKey(CLIENT), epoch });
  if (consentPresent) ddb.rawPut(CONS, { pk: consentKey("acct-1", CLIENT), accountId: "acct-1", clientId: CLIENT, consentRef: "ref-1", consentedAt: NOW - 100, consentVersion });
  const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  return { ddb, step2 };
}

function args(over = {}) {
  return { cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: "acct-1", clientId: CLIENT, consentedAt: HANDOFF_CONSENTED, consentRef: REF, resource: "https://mcp.example.test/mcp", scope: "mcp:read", now: NOW, ...over };
}

// 실패 뒤 행이 그대로인지 본다: 상호작용에 소비 표식이 없고, AuthTx가 열려 있고, 동의 행이 있으면 그 값 그대로다.
function assertUnchanged(ddb, { consentPresent = false, consentVersion = "v-cur", epoch } = {}) {
  const it = ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) });
  assert.equal(it.handoffConsumedAt, undefined, "상호작용에 소비 표식이 남으면 안 된다");
  const tx = ddb.rawGet(CONS, { pk: authTxKey(TX) });
  assert.equal(tx.closedAt, undefined, "실패하면 인가 트랜잭션을 닫지 않는다");
  const consent = ddb.rawGet(CONS, { pk: consentKey("acct-1", CLIENT) });
  if (consentPresent) assert.equal(consent.consentVersion, consentVersion);
  else assert.equal(consent, undefined, "실패하면 동의 행을 만들지 않는다");
  assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) })?.epoch, epoch, "실패하면 에폭을 올리지 않는다");
}

describe("G1 2단계 · 성공 경로", () => {
  test("행 부재: 상호작용 고정, 동의 행 생성(핸드오프 consentedAt 그대로, 새 세대), 인가 트랜잭션 종료", async () => {
    const { ddb, step2 } = setup();
    const out = await step2.commit(args());
    assert.equal(out.ok, true);
    assert.equal(out.renewed, false);
    const it = ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) });
    assert.equal(it.handoffConsumedAt, NOW);
    assert.equal(it.accountId, "acct-1");
    const consent = ddb.rawGet(CONS, { pk: consentKey("acct-1", CLIENT) });
    assert.equal(consent.consentedAt, HANDOFF_CONSENTED, "consentedAt은 핸드오프 값이다(:now로 덮어쓰지 않는다)");
    assert.equal(consent.consentVersion, out.consentVersion);
    assert.equal(consent.consentRef, REF, "consentRef는 핸드오프 nonce 해시다(계약 L1163)");
    assert.equal(it.consentRef, REF);
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).boundRef, REF, "AuthTx가 세대를 고정한다");
    assert.match(out.consentVersion, /^[A-Za-z0-9_-]{22}$/, "128비트 무작위 세대(base64url 16바이트)");
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, NOW);
  });

  test("계정 확정 경로: 고정 세대가 현재 동의 세대와 같으면 통과하고 세대는 바뀌지 않는다", async () => {
    const { ddb, step2 } = setup({ pinned: "v-cur", consentPresent: true, consentVersion: "v-cur" });
    const out = await step2.commit(args());
    assert.equal(out.renewed, false);
    assert.equal(out.consentVersion, "v-cur");
    assert.equal(ddb.rawGet(CONS, { pk: consentKey("acct-1", CLIENT) }).consentVersion, "v-cur");
  });

  test("재동의: 행이 있고 고정이 없으면 새 세대를 적용하고 클라이언트 에폭은 올리지 않는다(RPL-447 B-PQ)", async () => {
    const { ddb, step2 } = setup({ consentPresent: true, consentVersion: "v-old" });
    const out = await step2.commit(args());
    assert.equal(out.renewed, true);
    const consent = ddb.rawGet(CONS, { pk: consentKey("acct-1", CLIENT) });
    assert.notEqual(consent.consentVersion, "v-old");
    assert.equal(consent.consentVersion, out.consentVersion);
    assert.equal(consent.consentedAt, HANDOFF_CONSENTED);
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined, "사용자 범위 재동의는 클라이언트 에폭을 올리지 않는다");
  });
});

describe("G1 2단계 · 실패 경로(각각 행을 바꾸지 않는다)", () => {
  test("쿠키 없음: 저장소를 건드리지 않고 거부한다", async () => {
    const { ddb, step2 } = setup();
    await assert.rejects(step2.commit(args({ cookieUid: undefined })), Step2RejectedError);
    assertUnchanged(ddb);
  });

  test("uid 불일치: 쿠키 uid가 핸드오프 interactionUid와 다르면 거부한다", async () => {
    const { ddb, step2 } = setup();
    await assert.rejects(step2.commit(args({ cookieUid: "uid-other" })), Step2RejectedError);
    assertUnchanged(ddb);
  });

  test("다른 사용자: 상호작용에 이미 다른 accountId가 고정돼 있으면 거부한다", async () => {
    const { ddb, step2 } = setup({ interactionAcct: "acct-2" });
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertUnchanged(ddb);
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).accountId, "acct-2", "다른 사용자의 고정값을 바꾸지 않는다");
  });

  test("세대 불일치: 고정 세대가 저장된 동의 세대와 다르면 거부한다", async () => {
    const { ddb, step2 } = setup({ pinned: "v-old", consentPresent: true, consentVersion: "v-new" });
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertUnchanged(ddb, { consentPresent: true, consentVersion: "v-new" });
  });

  test("에폭 불일치: 시작 뒤 클라이언트 에폭이 바뀌었으면 거부하고, 다른 행도 바꾸지 않는다", async () => {
    const { ddb, step2 } = setup({ epochAtStart: 0, epoch: 1 });
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertUnchanged(ddb, { epoch: 1 });
  });

  test("경합 재소비: 같은 상호작용으로 두 번째 쓰기는 거부되고 첫 번째 결과(동의 세대)를 덮지 않는다", async () => {
    const { ddb, step2 } = setup();
    const first = await step2.commit(args());
    // 두 번째 시도: 같은 상호작용, 같은 인가 트랜잭션(이미 닫힘). 첫 번째가 상호작용 표식을 남겼다.
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assert.equal(ddb.rawGet(CONS, { pk: consentKey("acct-1", CLIENT) }).consentVersion, first.consentVersion, "두 번째 시도가 세대를 바꾸지 않는다");
  });
});
