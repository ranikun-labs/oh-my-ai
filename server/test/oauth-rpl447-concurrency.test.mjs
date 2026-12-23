// RPL-447 동시성 시험: 같은 클라이언트의 두 사용자가 동시에 움직일 때와, 같은 AuthTx를 두 번 쓸 때의 결과를 본다.
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다. 실제 저장소 경쟁(다른 Lambda 인스턴스)은 재현하지 못하므로 NOT_RUN이다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2 } from "../oauth/handoff-step2.mjs";
import { authTxKey, consentKey, clientEpochKey } from "../oauth/consent-store.mjs";
import { pkFor, sha256Hex } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const STATE = "rpl447-conc-state";
const CONS = "rpl447-conc-consent";
const CLIENT = "rpl447-conc-client";
const RES = "https://mcp.example.test/mcp";
const NOW = 1_900_000_000;
const HOUR = 3600;

const UID_A = "uid-conc-a";
const TX_A = "tx-conc-a-000001";
const UID_B = "uid-conc-b";
const TX_B = "tx-conc-b-000001";
const TX_B2 = "tx-conc-b-000002";

function setup() {
  const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_A), scope: "mcp:read" });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID_B), scope: "mcp:read" });
  for (const tx of [TX_A, TX_B, TX_B2]) {
    ddb.rawPut(CONS, { pk: authTxKey(tx), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  }
  // A는 8시간을 넘긴 기존 동의가 있어 재동의 경로를 탄다. B는 동의가 없다고 가정하지 않고 같은 클라이언트에 기존 행을 둔다.
  ddb.rawPut(CONS, {
    pk: consentKey("acct-conc-a", CLIENT), accountId: "acct-conc-a", clientId: CLIENT, resource: RES, scope: "mcp:read",
    consentRef: "ref-conc-a-old", consentedAt: NOW - 9 * HOUR, consentVersion: "v-conc-a-old",
  });
  const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  return { ddb, step2 };
}

function argsFor(uid, tx, accountId, over = {}) {
  return { cookieUid: uid, interactionUid: uid, transactionId: tx, accountId, clientId: CLIENT, consentedAt: NOW - 3, consentRef: sha256Hex(`nonce-${uid}-${tx}`), resource: RES, scope: "mcp:read", now: NOW, ...over };
}

describe("동시성 · 같은 클라이언트의 두 사용자가 동시에 움직여도 서로를 거부하지 않는다", () => {
  test("A 재동의와 B 2단계를 동시에 실행하면 둘 다 성공하고 에폭은 만들어지지 않는다", async () => {
    const { ddb, step2 } = setup();
    const [a, b] = await Promise.all([
      step2.commit(argsFor(UID_A, TX_A, "acct-conc-a")),
      step2.commit(argsFor(UID_B, TX_B, "acct-conc-b")),
    ]);
    assert.equal(a.renewed, true, "A는 재동의 경로를 탄다");
    assert.equal(b.ok, true, "A의 동시 재동의가 B의 2단계를 거부하면 안 된다");
    assert.equal(ddb.rawGet(CONS, { pk: clientEpochKey(CLIENT) }), undefined, "동시 실행에서도 에폭 행을 만들지 않는다");
  });

  test("같은 AuthTx를 동시에 두 번 완료하면 한 번만 성공하고, 나머지는 거부된다(이중 발급 없음)", async () => {
    const { ddb, step2 } = setup();
    const results = await Promise.allSettled([
      step2.commit(argsFor(UID_B, TX_B, "acct-conc-b", { consentRef: sha256Hex("ref-first") })),
      step2.commit(argsFor(UID_B, TX_B, "acct-conc-b", { consentRef: sha256Hex("ref-second") })),
    ]);
    const fulfilled = results.filter((r) => r.status === "fulfilled" && r.value?.ok === true);
    assert.equal(fulfilled.length, 1, "같은 AuthTx의 성공은 한 번뿐이어야 한다");
    assert.ok(ddb.rawGet(CONS, { pk: authTxKey(TX_B) })?.closedAt === NOW, "AuthTx는 닫힌 상태로 남는다");
  });

  test("닫힌 AuthTx를 다시 쓰면 거부된다(이전 인가 트랜잭션 재사용 차단)", async () => {
    const { step2 } = setup();
    const first = await step2.commit(argsFor(UID_B, TX_B, "acct-conc-b"));
    assert.equal(first.ok, true, "첫 완료는 성공한다");
    const again = await step2.commit(argsFor(UID_B, TX_B, "acct-conc-b")).catch((e) => ({ ok: false, error: e }));
    assert.notEqual(again.ok, true, "이미 닫힌 AuthTx로는 두 번째 코드 발급이 없어야 한다");
  });

  test("같은 로그인 상호작용(uid)으로 다른 AuthTx를 동시에 완료하면 한 번만 성공한다(상호작용 1회 소비)", async () => {
    const { step2 } = setup();
    const results = await Promise.allSettled([
      step2.commit(argsFor(UID_B, TX_B, "acct-conc-b")),
      step2.commit(argsFor(UID_B, TX_B2, "acct-conc-b")),
    ]);
    const ok = results.filter((r) => r.status === "fulfilled" && r.value?.ok === true);
    assert.equal(ok.length, 1, "같은 uid의 로그인 상호작용은 코드 한 번만 낸다");
  });
});
