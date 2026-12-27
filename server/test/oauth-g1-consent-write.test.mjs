// RPL-447 G1 2단계 · 동의 저장 조건 시험(계약 §10.2 (f)·(f1)·(f2)·(f3)·(k), 동의 유효성, DEC-141).
// 가짜 DynamoDB만 쓴다. AWS를 호출하지 않는다. 실패한 쓰기는 어떤 행도 바꾸지 않아야 한다(한 TransactWrite).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createHandoffStep2, Step2RejectedError } from "../oauth/handoff-step2.mjs";
import { authTxKey, clientEpochKey, consentKey, consentTtl } from "../oauth/consent-store.mjs";
import { pkFor } from "../oauth/dynamo-adapter.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";
import { loginDepsFromEnv, OAUTH_ENV_NAMES, OAUTH_OPTIONAL_ENV_NAMES } from "../oauth/assemble.mjs";

const STATE = "g1w-oauth-state";
const CONS = "g1w-consent";
const CLIENT = "claude-client-w";
const ACC = "acct-w-1";
const TX = "tx-g1w-0000000001";
const UID = "uid-g1w-1";
const NOW = 1_000_000;
const REF = "ref-w-1";

function setup({ consent } = {}) {
  const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
  ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read" });
  ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
  if (consent) ddb.rawPut(CONS, { pk: consentKey(ACC, CLIENT), accountId: ACC, clientId: CLIENT, ...consent });
  // 시험 시계는 fixture의 NOW와 같은 축을 쓴다(기본 Date.now를 쓰면 1.7e9초 기준과 어긋나 전부 거부된다).
  const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW });
  return { ddb, step2 };
}
const args = (over = {}) => ({ cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: ACC, clientId: CLIENT,
  consentedAt: NOW - 3, consentRef: REF, resource: "https://mcp.example.test/mcp", scope: "mcp:read", now: NOW, ...over });

// 거부 뒤에는 어떤 행도 바뀌지 않아야 한다.
function assertNoWrite(ddb, before) {
  assert.deepEqual(ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }), before.consent, "동의 행이 그대로다");
  assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, undefined, "인가 트랜잭션을 닫지 않는다");
  assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined, "상호작용을 소비하지 않는다");
}

describe("G1 2단계 · 동의 저장 조건(f1·f2·f3·S6·TTL)", () => {
  test("새 Consent에 TTL을 설정한다(consentTtl(consentedAt))", async () => {
    const { ddb, step2 } = setup();
    await step2.commit(args());
    const row = ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) });
    assert.equal(row.ttl, consentTtl(NOW - 3), "새 동의 행에 보관 TTL을 쓴다");
    assert.equal(row.backlinkTracked, true, "record()와 같은 백링크 추적 표식");
  });

  test("기존 Consent를 재동의로 갱신하면 TTL도 새 consentedAt 기준으로 갱신한다", async () => {
    const { ddb, step2 } = setup({ consent: { consentRef: "ref-old", consentedAt: NOW - 100, consentVersion: "v-old", ttl: 1 } });
    await step2.commit(args());
    const row = ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) });
    assert.equal(row.consentedAt, NOW - 3);
    assert.equal(row.ttl, consentTtl(NOW - 3), "갱신 뒤 TTL은 새 동의 기준이다");
  });

  test("기존보다 오래된 핸드오프는 저장을 거부한다(f1 단조 증가)", async () => {
    const { ddb, step2 } = setup({ consent: { consentRef: "ref-old", consentedAt: NOW - 10, consentVersion: "v-old" } });
    const before = { consent: ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }) };
    await assert.rejects(step2.commit(args({ consentedAt: NOW - 20 })), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("기존과 같은 시각의 핸드오프도 거부한다(f1 엄격한 <)", async () => {
    const { ddb, step2 } = setup({ consent: { consentRef: "ref-old", consentedAt: NOW - 10, consentVersion: "v-old" } });
    const before = { consent: ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }) };
    await assert.rejects(step2.commit(args({ consentedAt: NOW - 10 })), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("해제 마커가 있으면 재동의를 거부한다(S6 fail-closed, 확인 경로 미연결)", async () => {
    const { ddb, step2 } = setup({ consent: { consentRef: "ref-old", consentedAt: NOW - 100, consentVersion: "v-old", disconnectedAt: NOW - 50 } });
    const before = { consent: ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }) };
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("신선도 70초 경계: now − 70은 거부(경계 포함 거부), now − 69는 저장한다(f3)", async () => {
    const a = setup();
    await assert.rejects(a.step2.commit(args({ consentedAt: NOW - 70 })), Step2RejectedError);
    assert.equal(a.ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }), undefined, "거부 뒤 동의 행이 없다");
    const b = setup();
    assert.equal((await b.step2.commit(args({ consentedAt: NOW - 69 }))).ok, true, "70초 안이면 저장한다");
  });

  test("쓰기 직전 재검사(f3): 판정 때는 69초(통과), 전송 직전 시계는 70초가 되면 거부하고 아무것도 쓰지 않는다", async () => {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read" });
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    let calls = 0;
    // 판정은 요청의 now(NOW)로 한다: consentedAt = NOW−69 는 통과한다.
    // 쓰기 직전 재검사는 주입 시계를 읽는다. 그 시점에 시계가 NOW+1(=70초 경과)이면 거부해야 한다.
    const clock = () => { calls++; return NOW + 1; };
    const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock });
    await assert.rejects(step2.commit(args({ consentedAt: NOW - 69 })), Step2RejectedError);
    assert.equal(calls, 1, "쓰기 직전에 주입 시계를 한 번 다시 읽는다");
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }), undefined, "재검사에서 거부되면 동의 행을 만들지 않는다");
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined);
  });

  test("연결 해제와 2단계가 겹치면 에폭 보호가 거부한다: 읽은 뒤 에폭이 바뀌면 아무것도 쓰지 않는다", async () => {
    const { ddb, step2 } = setup();
    let fired = false;
    ddb.client.hook = async (name) => {
      if (name === "TransactWriteCommand" && !fired) {
        fired = true;
        ddb.rawPut(CONS, { pk: clientEpochKey(CLIENT), epoch: 1 }); // 해제 쓰기가 읽기와 쓰기 사이에 에폭을 올렸다
      }
    };
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }), undefined, "실패한 트랜잭션은 동의 행을 만들지 않는다");
    assert.equal(ddb.rawGet(STATE, { pk: pkFor("Interaction", UID) }).handoffConsumedAt, undefined);
  });
});

// RPL-447 m2: 해제 마커가 있을 때의 재동의 거부 경로와, 조립(loginDepsFromEnv)이 familyComplete·clock을 2단계에 넘기는지.
describe("RPL-447 m2 · 해제 마커가 있는 재동의: 확인기 결과와 조건식 거부는 아무것도 쓰지 않는다", () => {
  const DISC = NOW - 200;
  // 해제 마커가 있는 기존 동의(재동의 경로). f2 조건(#dc < :ca)은 핸드오프 consentedAt(NOW-3)과 비교한다.
  const disconnectedRow = (disconnectedAt = DISC) => ({ consentRef: "ref-old", consentedAt: NOW - 100, consentVersion: "v-old", disconnectedAt });
  function withFamily(familyComplete, consent = disconnectedRow()) {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    ddb.rawPut(STATE, { pk: pkFor("Interaction", UID), scope: "mcp:read" });
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    ddb.rawPut(CONS, { pk: consentKey(ACC, CLIENT), accountId: ACC, clientId: CLIENT, ...consent });
    const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, clock: () => NOW, familyComplete });
    return { ddb, step2, before: { consent: ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }) } };
  }

  test("확인기가 false면 거부하고 아무것도 쓰지 않는다", async () => {
    const { ddb, step2, before } = withFamily(async () => false);
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("확인기가 예외를 던지면 거부하고 아무것도 쓰지 않는다(fail-closed)", async () => {
    const { ddb, step2, before } = withFamily(async () => { throw new Error("확인기 실패"); });
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("해제 마커가 핸드오프 동의 시각 이상이면 조건식(#dc < :ca)이 거부하고 아무것도 쓰지 않는다", async () => {
    // 확인기는 통과(true)시켜 조건식 거부가 원인인지 분리한다. 해제 마커 = 핸드오프 consentedAt(NOW-3)이면 엄격 부등호가 깨진다.
    const { ddb, step2, before } = withFamily(async () => true, disconnectedRow(NOW - 3));
    await assert.rejects(step2.commit(args()), Step2RejectedError);
    assertNoWrite(ddb, before);
  });

  test("해제 마커가 핸드오프 동의 시각보다 엄격히 앞이고 확인기가 true면 재동의가 쓰인다(대조군)", async () => {
    const { ddb, step2 } = withFamily(async () => true);
    await step2.commit(args());
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }).consentedAt, NOW - 3);
  });
});

describe("RPL-447 m2 · 조립(loginDepsFromEnv)이 2단계에 familyComplete와 clock을 넘긴다", () => {
  const TOKEN = "g1w-token-table";
  const STATUS = "g1w-status-table";
  const HANDOFF = "g1w-handoff-table";
  const env = {
    [OAUTH_ENV_NAMES.tokenTable]: TOKEN,
    [OAUTH_ENV_NAMES.consentTable]: CONS,
    [OAUTH_ENV_NAMES.accountStatusTable]: STATUS,
    [OAUTH_OPTIONAL_ENV_NAMES.handoffTable]: HANDOFF,
  };

  test("해제 마커가 있는 재동의는 조립된 2단계가 확인기를 쓸 때만 성공한다(없으면 거부), 시계도 주입된 시계를 쓴다", async () => {
    const ddb = createFakeDynamo({ schemas: {
      [TOKEN]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]), [STATUS]: Object.freeze(["accountId"]), [HANDOFF]: Object.freeze(["nonceHash"]),
    } });
    // 로그인 상호작용 행과 열린 인가 트랜잭션(조립 경로의 저장소 이름을 쓴다).
    ddb.rawPut(TOKEN, { pk: `LoginInteraction#${UID}`, purpose: "login", scope: "mcp:read", clientId: CLIENT });
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    // 해제 마커가 있는 동의 행. backlinkTracked와 grantIds 부재는 "증명된 빈 Family"다(Grant 없음 → 확인 완료).
    ddb.rawPut(CONS, { pk: consentKey(ACC, CLIENT), accountId: ACC, clientId: CLIENT, consentRef: "ref-old", consentedAt: NOW - 100, consentVersion: "v-old", disconnectedAt: NOW - 200, backlinkTracked: true });
    const deps = loginDepsFromEnv(env, { client: ddb.client, commands, now: () => NOW, syncState: () => "synced" });
    assert.equal(typeof deps.loginStep2?.commit, "function", "조립이 2단계를 만든다");
    await deps.loginStep2.commit({
      cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: ACC, clientId: CLIENT,
      consentedAt: NOW - 3, consentRef: REF, resource: "https://mcp.example.test/mcp", scope: "mcp:read", now: NOW,
    });
    assert.equal(ddb.rawGet(CONS, { pk: consentKey(ACC, CLIENT) }).consentedAt, NOW - 3, "조립 경로로 재동의가 쓰인다(familyComplete·clock 주입)");
  });
});
