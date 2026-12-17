// MINOR-A 회귀 시험 (RPL-447, 계약 §10.2.b 알려진 한계): 응답이 유실된 뒤 재연결이 일어나고 오래된 탭이 같은 키로 재시도하면,
// 예전 :d 범위만 "완료"로 표시되고 새 Family는 살아남았다. "완료"는 그 시점에 해제 대상 연결이 남아 있지 않다는 뜻이어야 한다.
// 새 연결(consentedAt > :d)은 재시도가 폐기하지 않는다(계약 유지). 대신 완료를 내지 않고 newerConnection으로 새 해제를 안내한다.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDisconnectService, createFamilyRevoke } from "../oauth/disconnect.mjs";
import { buildDisconnectPageHtml } from "../oauth/disconnect-page.mjs";

class PutCommand { constructor(input) { this.input = input; } }
class GetCommand { constructor(input) { this.input = input; } }
class UpdateCommand { constructor(input) { this.input = input; } }
const cmds = { PutCommand, GetCommand, UpdateCommand };
const A = "minor-a-account", C = "minor-a-client", K1 = "minor-a-key-1", K2 = "minor-a-key-2";

function memory() {
  const items = new Map();
  return { items, async send(cmd) {
    const { Key, Item } = cmd.input;
    if (cmd instanceof GetCommand) return { Item: items.get(Key?.pk) };
    if (cmd instanceof PutCommand) { if (items.has(Item.pk)) { const e = new Error("x"); e.name = "ConditionalCheckFailedException"; throw e; } items.set(Item.pk, structuredClone(Item)); return {}; }
    if (cmd instanceof UpdateCommand) { const cur = items.get(Key.pk); if (!cur || cur.status !== cmd.input.ExpressionAttributeValues[":incomplete"]) { const e = new Error("c"); e.name = "ConditionalCheckFailedException"; throw e; } cur.status = "completed"; return {}; }
    throw new Error("unexpected");
  } };
}

function setup() {
  const grants = []; const revoked = new Set(); const revokeCalls = [];
  const familyRevoke = createFamilyRevoke({
    enumerate: async () => ({ complete: true, grants: grants.map((g) => ({ ...g })) }),
    revokeGrant: async (id) => { revokeCalls.push(id); revoked.add(id); },
    confirmRevoked: async (id) => revoked.has(id),
  });
  const clock = { t: 1000 }; let n = 0;
  const consent = { disconnect: async () => ({ markerOk: true, markerWritten: true }) };
  const svc = createDisconnectService({ consent, familyRevoke, store: { client: memory(), commands: cmds, tableName: "t" }, now: () => clock.t, newId: () => `d-${++n}` });
  return { grants, revoked, revokeCalls, clock, svc, add: (id, ca) => grants.push({ grantId: id, consentedAt: ca }) };
}

describe("MINOR-A: 해제 뒤 새 연결이 남아 있으면 완료가 아니다", () => {
  test("첫 시도가 completed로 기록된 뒤(응답 유실) 재연결 → 같은 키 재시도: completed가 아니고 newerConnection이다", async () => {
    const s = setup();
    s.add("g-A", 100);
    const first = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.equal(first.status, "completed"); // 서버는 완료로 기록했지만 응답이 유실됐다고 가정한다
    s.add("g-B", 5000); // 재연결: 해제 범위(:d) 이후
    s.clock.t = 6000;
    const stale = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.notEqual(stale.status, "completed", "새 연결이 살아 있는데 완료를 내면 안 된다");
    assert.equal(stale.newerConnection, true);
    assert.equal(s.revoked.has("g-B"), false, "새 연결은 재시도가 폐기하지 않는다(범위 유지)");
    assert.deepEqual(s.revokeCalls, ["g-A"], "확인 전용 경로는 다시 폐기하지 않는다");
  });

  test("새 키로 다시 해제하면 새 연결이 폐기되고, 그 뒤 오래된 키 재시도도 completed다", async () => {
    const s = setup();
    s.add("g-A", 100);
    await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    s.add("g-B", 5000); s.clock.t = 6000;
    const fresh = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K2 });
    assert.equal(fresh.status, "completed");
    assert.equal(s.revoked.has("g-B"), true);
    const stale = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.equal(stale.status, "completed");
    assert.equal(stale.newerConnection, undefined);
  });

  test("첫 시도에서도 :d 이후 grant가 살아 있으면 completed가 아니다", async () => {
    const s = setup();
    s.add("g-A", 100); s.add("g-B", 5000);
    const r = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.equal(r.status, "incomplete");
    assert.equal(r.newerConnection, true);
    assert.equal(s.revoked.has("g-A"), true);
  });

  test("새 연결이 이미 폐기돼 있으면 완료다", async () => {
    const s = setup();
    s.add("g-A", 100); s.add("g-B", 5000); s.revoked.add("g-B");
    const r = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.equal(r.status, "completed");
  });

  test("완료 뒤 확인에서 범위 안 grant의 폐기가 확인되지 않으면 완료를 내지 않는다(fail-closed)", async () => {
    const s = setup(); s.add("g-A", 100);
    await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    s.revoked.delete("g-A");
    const r = await s.svc.consume({ accountId: A, clientId: C, disconnectKey: K1 });
    assert.equal(r.status, "incomplete");
  });
});

describe("MINOR-A: 해제 페이지는 새 연결 남음을 완료로 보이지 않는다", () => {
  test("스크립트는 newerConnection이면 별도 안내를 내고, 완료는 status=completed일 때만이다", () => {
    const html = buildDisconnectPageHtml({ returnUrl: "https://fe.example.test/disconnect" });
    assert.match(html, /newerConnection === true/);
    assert.match(html, /id="again"/);
    assert.match(html, /body\.status === "completed" \? "완료"/);
  });
});
