// 로그인 시작의 scope 정규화·저장값 사용 시험 (RPL-447, 계약 §10.2 #116 G3·G5 · 미발효 계약 의존).
// 가짜 저장소 클라이언트만 쓴다. AWS·Identity를 호출하지 않는다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createLoginStart } from "../oauth/login-start.mjs";

function make() {
  const store = new Map();
  const client = {
    send: async (cmd) => {
      if (cmd.kind === "get") return { Item: store.get(cmd.input.Key.pk) };
      store.set(cmd.input.Item.pk, cmd.input.Item);
      return {};
    },
  };
  const commands = {
    GetCommand: class { constructor(input) { this.kind = "get"; this.input = input; } },
    PutCommand: class { constructor(input) { this.kind = "put"; this.input = input; } },
  };
  const start = createLoginStart({ client, commands, tableName: "t", identityLoginUrl: "https://identity.example.test/login", now: () => 1000, newSecret: () => "s".repeat(43) });
  return { store, start };
}
const details = (scope) => ({ cid: "tx-1", params: { client_id: "cid-1", resource: "https://mcp.example.test/mcp", scope } });
const query = (res) => new URL(res.headers.location).searchParams;

describe("로그인 시작: scope (계약 #116 G3·G5)", () => {
  test("순서·중복이 다른 scope는 정규화해 저장하고 쿼리에 정규화 값을 싣는다(쿼리는 정확히 네 개)", async () => {
    const { store, start } = make();
    const res = await start({ uid: "uid-1", details: details("b:y a:x a:x"), headers: {} });
    assert.equal(res.statusCode, 302);
    assert.deepEqual([...query(res).keys()].sort(), ["bindingHash", "clientId", "interactionUid", "scope"]);
    assert.equal(query(res).get("scope"), "a:x b:y");
    assert.equal(store.get("LoginInteraction#uid-1").scope, "a:x b:y");
  });

  test("재진입은 요청 값이 아니라 저장된 rec.scope를 보내고, 저장값이 정규 형태가 아니면 거부한다", async () => {
    const { store, start } = make();
    const first = await start({ uid: "uid-2", details: details("a:x"), headers: {} });
    const cookie = first.cookies[0].split(";")[0];
    const again = await start({ uid: "uid-2", details: details("evil:other"), headers: { cookie } });
    assert.equal(again.statusCode, 302);
    assert.equal(query(again).get("scope"), "a:x");
    store.get("LoginInteraction#uid-2").scope = "b a";
    assert.equal((await start({ uid: "uid-2", details: details("a:x"), headers: { cookie } })).statusCode, 403);
  });

  test("규칙을 어긴 scope(빈 값·빈 토큰·허용 밖 문자·길이 초과·없음)는 거부하고 아무것도 저장하지 않는다", async () => {
    for (const bad of ["", "a  b", "a/b", "x".repeat(65), undefined]) {
      const { store, start } = make();
      assert.equal((await start({ uid: "uid-3", details: details(bad), headers: {} })).statusCode, 403, String(bad));
      assert.equal(store.size, 0);
    }
  });
});
