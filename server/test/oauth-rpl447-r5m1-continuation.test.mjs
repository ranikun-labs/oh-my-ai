// RPL-447 R5-m1 (ii) 시험: 로그인 2단계가 옛 AuthTx를 닫고 연속 AuthTx를 한 번의 조건부 쓰기로 연다(A안, Owner 2026-12-17).
// (1) 연속 AuthTx는 인증된 계정·클라이언트·resource·scope에 고정된다. (2) 옛 AuthTx와 옛 1회 표식은 다시 쓸 수 없다.
// (5) 다른 사용자의 Grant·ClientEpoch는 건드리지 않는다. (6) 닫힌 옛 AuthTx로 2단계를 다시 하면 거부한다.
// (7) 연속 AuthTx 쓰기가 실패하면 옛 AuthTx 닫기·동의 세대 갱신도 함께 저장되지 않는다(한 쓰기 원자성).
// 가짜 DynamoDB만 쓴다. 실제 provider 왕복(resume 뒤 code)과 두 계정 E2E는 이 파일 범위 밖이다(NOT_RUN).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2, Step2RejectedError } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey, clientEpochKey, continuationTxId } from "../oauth/consent-store.mjs";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "r5m1-state";
const CONS = "r5m1-consent";
const CLIENT = "r5m1-client";
const RES = "https://mcp.example.test/mcp";
const NOW = 1_900_000_000;
const HOUR = 3600;

const UID_A = "uid-r5m1-a";
const TX_A = "tx-r5m1-a-000001";
const UID_B = "uid-r5m1-b";
const TX_B = "tx-r5m1-b-000001";
const CONT_A = continuationTxId(TX_A);

// A는 8시간을 넘긴 옛 동의(재동의 경로), B는 인가를 시작해 둔 상태다. B의 Grant 행을 함께 둬 '건드리지 않음'을 본다.
function setup({ aConsentedAt = NOW - 9 * HOUR } = {}) {
  const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_A), scope: "mcp:read" });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_B), scope: "mcp:read" });
  ddb.rawPut(CONS, { pk: authTxKey(TX_A), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  ddb.rawPut(CONS, { pk: authTxKey(TX_B), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  ddb.rawPut(CONS, {
    pk: consentKey("acct-a", CLIENT), accountId: "acct-a", clientId: CLIENT, resource: RES, scope: "mcp:read",
    consentRef: "ref-a-old", consentedAt: aConsentedAt, consentVersion: "v-a-old",
  });
  ddb.rawPut(CONS, {
    pk: consentKey("acct-b", CLIENT), accountId: "acct-b", clientId: CLIENT, resource: RES, scope: "mcp:read",
    consentRef: "ref-b-old", consentedAt: NOW - 100, consentVersion: "v-b-old",
  });
  ddb.rawPut(CONS, { pk: pkFor("Grant", "grant-b-1"), accountId: "acct-b", clientId: CLIENT, revoked: false });
  const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  return { ddb, step2 };
}

function argsFor(uid, tx, accountId, over = {}) {
  return { cookieUid: uid, interactionUid: uid, transactionId: tx, accountId, clientId: CLIENT, consentedAt: NOW - 3, consentRef: sha256Hex(`nonce-${uid}`), resource: RES, scope: "mcp:read", now: NOW, ...over };
}

describe("R5-m1 (ii) · 연속 AuthTx는 인증된 계정·클라이언트·resource·scope에 고정된다", () => {
  // 테스트 1: 브라우저에 남은 A 세션으로 시작한 흐름이 A 명의 연속 AuthTx를 만들 때, 그 바인딩은 A에만 맞는다.
  // 수정 전(a81a846b)에는 연속 AuthTx가 없어 이 시험은 FAIL이다. 수정 후 PASS.
  test("1 · 로그인 2단계 뒤 연속 AuthTx는 parentCid·계정·클라이언트·resource·scope를 고정하고, 다른 계정 값과 맞지 않는다", async () => {
    const { ddb, step2 } = setup();
    const a = await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    assert.equal(a.ok, true, "A는 2단계를 통과한다");
    const cont = ddb.rawGet(CONS, { pk: authTxKey(CONT_A) });
    assert.ok(cont, "연속 AuthTx가 같은 쓰기에서 만들어진다");
    assert.equal(cont.parentCid, TX_A, "옛 AuthTx를 부모로 기록한다");
    assert.equal(cont.accountId, "acct-a", "인증된 계정에 고정한다");
    assert.equal(cont.clientId, CLIENT);
    assert.equal(cont.resource, RES);
    assert.equal(cont.scope, "mcp:read");
    assert.notEqual(cont.accountId, "acct-b", "다른 계정 세션으로 읽으면 바인딩이 맞지 않는다");
  });

  test("2 · 옛 AuthTx와 옛 1회 표식(LoginOnce#)은 다시 쓸 수 없고, 표식으로 재사용하는 항목이 만들어지지 않는다", async () => {
    const { ddb, step2 } = setup();
    await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX_A) }).closedAt, NOW, "옛 AuthTx는 닫힌다");
    const dump = ddb.dump().map((r) => String(r.item.pk ?? ""));
    assert.equal(dump.some((pk) => pk.startsWith("LoginOnce#")), false, "1회 표식 항목을 만들지 않는다");
    await assert.rejects(() => step2.commit(argsFor(UID_A, TX_A, "acct-a", { consentRef: sha256Hex("nonce-replay") })), Step2RejectedError, "닫힌 옛 AuthTx는 다시 2단계를 통과하지 못한다");
  });
});

describe("R5-m1 (ii) · 다른 사용자와 옛 흐름에 간섭하지 않는다", () => {
  // 테스트 5: A의 재동의·연속 AuthTx 생성이 B의 Grant·ClientEpoch를 건드리지 않는다(사용자별 변경).
  test("5 · A 재동의는 ClientEpoch를 올리지 않고 B의 Grant를 폐기하지 않으며, B의 2단계는 그대로 통과한다", async () => {
    const { ddb, step2 } = setup();
    const a = await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    assert.equal(a.renewed, true, "A는 재동의 경로다");
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined, "ClientEpoch 행을 만들거나 올리지 않는다");
    assert.equal(ddb.rawGet(CONS, { pk: pkFor("Grant", "grant-b-1") }).revoked, false, "B의 Grant를 폐기하지 않는다");
    const b = await step2.commit(argsFor(UID_B, TX_B, "acct-b"));
    assert.equal(b.ok, true, "A의 재동의가 B의 2단계를 막지 않는다");
  });

  // 테스트 6: 닫힌 옛 AuthTx의 재개 경로는 code로 이어지지 않는다. 2단계가 옛 cid로 다시 쓰이면 거부된다.
  test("6 · 2단계가 닫힌 옛 AuthTx(cid)로 다시 열리면 거부하고, 연속 AuthTx를 새로 만들지 않는다", async () => {
    const { ddb, step2 } = setup();
    await step2.commit(argsFor(UID_A, TX_A, "acct-a"));
    const contBefore = JSON.stringify(ddb.rawGet(CONS, { pk: authTxKey(CONT_A) }));
    await assert.rejects(() => step2.commit(argsFor(UID_A, TX_A, "acct-a", { transactionId: TX_A, consentedAt: NOW - 2 })), Step2RejectedError);
    assert.equal(JSON.stringify(ddb.rawGet(CONS, { pk: authTxKey(CONT_A) })), contBefore, "연속 AuthTx는 바뀌지 않는다");
  });

  // 테스트 7: 연속 AuthTx 쓰기 한 쪽이 실패하면 전체가 저장되지 않는다(옛 AuthTx 닫기·동의 세대 갱신 모두 없음).
  test("7 · 연속 AuthTx 쓰기가 실패(같은 키 선점 주입)하면 옛 AuthTx 닫기·동의 세대 갱신·표식이 하나도 저장되지 않는다", async () => {
    const { ddb, step2 } = setup();
    // 실패 주입: 연속 AuthTx 키를 미리 차지해 조건부 Put(attribute_not_exists)을 실패시킨다.
    ddb.rawPut(CONS, { pk: authTxKey(CONT_A), startedAt: NOW - 1, expiresAt: NOW + 300, epochAtStart: 0 });
    const rowBefore = JSON.stringify(ddb.rawGet(CONS, { pk: consentKey("acct-a", CLIENT) }));
    const txBefore = JSON.stringify(ddb.rawGet(CONS, { pk: authTxKey(TX_A) }));
    await assert.rejects(() => step2.commit(argsFor(UID_A, TX_A, "acct-a")), Step2RejectedError, "한 쪽 쓰기 실패는 2단계 전체 실패다");
    assert.equal(JSON.stringify(ddb.rawGet(CONS, { pk: consentKey("acct-a", CLIENT) })), rowBefore, "동의 세대는 바뀌지 않는다");
    assert.equal(JSON.stringify(ddb.rawGet(CONS, { pk: authTxKey(TX_A) })), txBefore, "옛 AuthTx는 닫히지 않는다");
    assert.equal(ddb.dump().some((r) => String(r.item.pk ?? "").startsWith("LoginOnce#")), false, "표식을 만들지 않는다");
  });
});

// 테스트 3·4는 이 파일이 아니라 기존 시험이 맡는다(NOT_RUN 아님, 기존 통과 확인 대상):
// - 3(refresh 갱신·일반 MCP 호출은 재로그인 불필요): test/oauth-use-time-grant.test.mjs, test/oauth-consent.test.mjs
// - 4(계정 전환 정상 경로·실패 안내): test/oauth-rpl447-b-pq-account-switch.test.mjs 의 계정 전환·실패 안내 describe
