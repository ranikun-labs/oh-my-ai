// D-8(콜백에 interaction 쿠키가 실리지 않음)·MINOR-B1(2단계 interaction scope 조건) 시험 (RPL-447, 로컬 E2E 3차).
// 가짜 저장소만 쓴다. AWS·Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clearInteractionCallbackCookies, interactionCallbackCookies, LOGIN_CALLBACK_PATH } from "../oauth/identity-bridge.mjs";
import { createLoginStart } from "../oauth/login-start.mjs";
import { createHandoffStep2, Step2RejectedError } from "../oauth/handoff-step2.mjs";
import { authTxKey } from "../oauth/consent-store.mjs";
import { commands, createFakeDynamo } from "./oauth/fake-dynamo.mjs";

const REQ_COOKIES = { cookie: "_interaction=uidAAAA_-1; _interaction.sig=sigBBBB_-2" };

describe("D-8: 로그인 콜백 경로 전용 interaction 쿠키 사본", () => {
  test("받은 서명 쿠키 값을 그대로 콜백 경로 한 곳에만 다시 내린다(두 쿠키, 같은 속성, Path는 콜백 경로)", () => {
    const out = interactionCallbackCookies(REQ_COOKIES, LOGIN_CALLBACK_PATH, 600);
    assert.deepEqual(out, [
      `_interaction=uidAAAA_-1; Path=${LOGIN_CALLBACK_PATH}; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
      `_interaction.sig=sigBBBB_-2; Path=${LOGIN_CALLBACK_PATH}; Max-Age=600; HttpOnly; Secure; SameSite=Lax`,
    ]);
    for (const c of out) assert.ok(!/Domain=/i.test(c) && !/SameSite=(None|Strict)/i.test(c));
  });
  test("쿠키가 없거나 한쪽만 있거나 값 형식이 이상하면 사본을 만들지 않는다(fail-closed)", () => {
    assert.deepEqual(interactionCallbackCookies({}, LOGIN_CALLBACK_PATH, 600), []);
    assert.deepEqual(interactionCallbackCookies({ cookie: "_interaction=u" }, LOGIN_CALLBACK_PATH, 600), []);
    assert.deepEqual(interactionCallbackCookies({ cookie: "_interaction=u; _interaction.sig=a+b" }, LOGIN_CALLBACK_PATH, 600), []);
    assert.deepEqual(interactionCallbackCookies({ cookie: "_interaction=u\r\nx; _interaction.sig=s" }, LOGIN_CALLBACK_PATH, 600), []);
  });
  test("삭제 쿠키는 같은 이름·같은 Path에 Max-Age=0이다", () => {
    const out = clearInteractionCallbackCookies(LOGIN_CALLBACK_PATH);
    assert.equal(out.length, 2);
    for (const c of out) assert.match(c, new RegExp(`Path=${LOGIN_CALLBACK_PATH}; Max-Age=0; HttpOnly; Secure; SameSite=Lax$`));
  });

  const make = () => {
    const store = new Map();
    const client = { send: async (cmd) => { if (cmd.kind === "get") return { Item: store.get(cmd.input.Key.pk) }; store.set(cmd.input.Item.pk, cmd.input.Item); return {}; } };
    const cmds = { GetCommand: class { constructor(input) { this.kind = "get"; this.input = input; } }, PutCommand: class { constructor(input) { this.kind = "put"; this.input = input; } } };
    return createLoginStart({ client, commands: cmds, tableName: "t", identityLoginUrl: "https://identity.example.test/login", now: () => 1000, newSecret: () => "s".repeat(43) });
  };
  const details = { cid: "tx-1", params: { client_id: "cid-1", resource: "https://mcp.example.test/mcp", scope: "mcp:read" } };

  test("로그인 시작 응답이 bind 쿠키와 함께 콜백 경로 전용 interaction 쿠키를 낸다", async () => {
    const res = await make()({ uid: "uid-1", details, headers: REQ_COOKIES });
    assert.equal(res.statusCode, 302);
    assert.equal(res.cookies.length, 3);
    assert.ok(res.cookies[0].startsWith("__Host-devai_bind="));
    assert.ok(res.cookies[1].startsWith("_interaction=") && res.cookies[1].includes(`Path=${LOGIN_CALLBACK_PATH}`));
    assert.ok(res.cookies[2].startsWith("_interaction.sig=") && res.cookies[2].includes(`Path=${LOGIN_CALLBACK_PATH}`));
  });
  test("재진입(같은 브라우저)에도 같은 사본을 낸다. 쿠키가 없으면 사본 없이 302만 한다", async () => {
    const start = make();
    const first = await start({ uid: "uid-2", details, headers: REQ_COOKIES });
    const bind = first.cookies[0].split(";")[0];
    const again = await start({ uid: "uid-2", details, headers: { cookie: `${REQ_COOKIES.cookie}; ${bind}` } });
    assert.equal(again.statusCode, 302);
    assert.equal(again.cookies.length, 2);
    const bare = await start({ uid: "uid-2", details, headers: { cookie: bind } });
    assert.deepEqual(bare.cookies, []);
  });
});

describe("MINOR-B1: 2단계는 interaction 행의 scope가 같을 때만 쓴다", () => {
  const STATE = "state-t";
  const CONS = "cons-t";
  const UID = "uid-b1";
  const TX = "tx-b1-00000000001";
  const NOW = 2_000_000;
  const setup = (rowScope) => {
    const ddb = createFakeDynamo({ schemas: { [STATE]: Object.freeze(["pk"]), [CONS]: Object.freeze(["pk"]) } });
    ddb.rawPut(STATE, { pk: `LoginInteraction#${UID}`, ...(rowScope === undefined ? {} : { scope: rowScope }) });
    ddb.rawPut(CONS, { pk: authTxKey(TX), startedAt: NOW - 5, expiresAt: NOW + 300, epochAtStart: 0 });
    const step2 = createHandoffStep2({ syncState: () => "synced", client: ddb.client, commands, stateTable: STATE, consentTable: CONS, interactionKey: (u) => `LoginInteraction#${u}`, clock: () => NOW });
    return { ddb, step2 };
  };
  const args = { cookieUid: UID, interactionUid: UID, transactionId: TX, accountId: "acct-1", clientId: "cl-1", consentedAt: NOW - 3, consentRef: "ref-b1", resource: "https://mcp.example.test/mcp", scope: "mcp:read", now: NOW };

  test("scope가 같으면 통과한다", async () => {
    const { ddb, step2 } = setup("mcp:read");
    await step2.commit(args);
    assert.equal(ddb.rawGet(STATE, { pk: `LoginInteraction#${UID}` }).handoffConsumedAt, NOW);
  });
  test("행의 scope가 다르거나 없으면 거부하고 어떤 행도 바꾸지 않는다", async () => {
    for (const rowScope of ["mcp:write", "", undefined]) {
      const { ddb, step2 } = setup(rowScope);
      await assert.rejects(step2.commit(args), (e) => e instanceof Step2RejectedError, String(rowScope));
      assert.equal(ddb.rawGet(STATE, { pk: `LoginInteraction#${UID}` }).handoffConsumedAt, undefined);
      assert.equal(ddb.rawGet(CONS, { pk: authTxKey(TX) }).closedAt, undefined);
    }
  });
});
