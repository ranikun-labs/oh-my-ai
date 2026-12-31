// RPL-633: 문서 허브 도구 처리기 시험. 진짜 허브 대신 메모리에 만든 가짜 허브를 쓴다.
// 가짜 허브의 결과는 실제 저장소의 정합성을 증명하지 않는다.
// CI에서는 scripts/test-server-modules.mjs가 이 파일을 찾아 실행한다.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import { describe, test } from "node:test";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import { createDocumentHubHandlers } from "../document-hub/tools.mjs";

const contract = JSON.parse(fs.readFileSync(new URL("../../contracts/document-hub-tools.schema.json", import.meta.url), "utf8"));
const errorValid = new AjvJsonSchemaValidator().getValidator(contract.error);
const ALL = "mcp:read documents:read documents:create";
const ALICE = { accountId: "5a1e0c7e-0000-4000-8000-00000000a11c", clientId: "client", grantId: "grant", scope: ALL };
const BOB = { ...ALICE, accountId: "5a1e0c7e-0000-4000-8000-0000000000b0" };
const CAT = "3f9a1c2b-4d5e-4f70-8192-a3b4c5d6e7f8";
const NOW = "2026-12-23T00:00:00.123456Z";
const MINUTE = 60_000;

/** 계약의 재전송·같은 내용 규칙을 따르는 가짜 허브. calls에 받은 요청을 남긴다. */
function fakeHub() {
  const docs = new Map(); // `${accountId}/${id}` → 문서
  const keys = new Map();
  const recent = new Map();
  const hub = { calls: [], docs, time: 0, call };
  const summary = ({ content, ...d }) => d;
  async function call(request) {
    hub.calls.push(request);
    const { operation, caller: { accountId }, requestId, body } = request;
    const own = id => docs.get(`${accountId}/${id}`);
    if (operation === "document.get") {
      const doc = own(body.documentId);
      return doc ? { ok: true, result: { document: summary(doc), content: doc.content } } : { ok: false, error: "DOCUMENT_NOT_FOUND" };
    }
    if (operation === "document.search") {
      const items = [...docs].filter(([k, d]) => k.startsWith(`${accountId}/`) && d.title.includes(body.q ?? "")).map(([, d]) => summary(d));
      return { ok: true, result: { items: items.slice(0, body.limit), nextCursor: null } };
    }
    if (operation === "document.create") {
      const print = JSON.stringify([accountId, body]);
      const key = keys.get(`${accountId}/${requestId}`);
      if (key && hub.time - key.at < 24 * 60 * MINUTE) {
        if (key.print !== print) return { ok: false, error: "IDEMPOTENCY_KEY_REUSED" };
        return own(key.id) ? { ok: true, result: { document: summary(own(key.id)), replayed: true } } : { ok: false, error: "DOCUMENT_NOT_FOUND" };
      }
      const same = recent.get(print);
      const reuse = same && hub.time - same.at < 10 * MINUTE && own(same.id)?.version === 1;
      const id = reuse ? same.id : crypto.randomUUID();
      if (!reuse) {
        docs.set(`${accountId}/${id}`, { id, ...body, sizeBytes: Buffer.byteLength(body.title + body.content), version: 1, source: "mcp", createdAt: NOW, updatedAt: NOW });
        recent.set(print, { id, at: hub.time });
      }
      keys.set(`${accountId}/${requestId}`, { id, print, at: hub.time });
      return { ok: true, result: { document: summary(own(id)), replayed: Boolean(reuse) } };
    }
    throw new Error("unsupported");
  }
  return hub;
}

const replying = reply => ({ calls: [], async call(request) { this.calls.push(request); return typeof reply === "function" ? reply(request) : reply; } });
const run = async (hub, name, args, caller = callerFor(name), options = {}) => tagged(`document_hub_${name}`, await createDocumentHubHandlers({ hub, ...options }).get(`document_hub_${name}`)(args, caller));
const newDoc = (over = {}) => ({ title: "제목", category_id: CAT, content: "본문", request_id: "req-1", ...over });
const ARGS = {
  category_list: {}, category_create: { name: "업무", request_id: "r" }, search: {},
  get: { document_id: CAT }, create: newDoc(), usage: {},
  update: { document_id: CAT, expected_version: 1, title: "새 제목" }, delete: { document_id: CAT, expected_version: 1, expected_title: "제목" },
};
const NAMES = Object.keys(ARGS);
// 보낸 뒤 일시 오류는 저장 여부를 모르므로 쓰기(생성·고치기·지우기) 전체가 결과 모름이다(RPL-633).
// 고치기·지우기는 documents:update·documents:delete 권한이 있는 연결로 시험한다(RPL-633).
const ALICE_CRUD = { ...ALICE, scope: `${ALICE.scope} documents:update documents:delete` };
const callerFor = name => (/(update|delete)$/.test(name) ? ALICE_CRUD : ALICE);
const CREATES = ["category_create", "create", "update", "delete"];
const outageCode = name => (CREATES.includes(name) ? "RESULT_UNKNOWN" : "TEMPORARILY_UNAVAILABLE");

// 결과가 어느 도구에서 나왔는지 기록한다(run·직접 호출에서 붙인다). 기대 안내 문구를 도구별로 계산하는 데 쓴다.
const toolOf = new WeakMap();
const tagged = (fullName, result) => { toolOf.set(result, fullName); return result; };

/** 기대 안내 문구를 계약 파일에서 따로 계산한다: "코드:항목" → 도구별 코드 → 공통 문구. 제품 코드를 가져다 쓰지 않는다. */
function expectedAction(fullName, code, field) {
  const def = contract.tools.find(t => t.name === fullName);
  assert.ok(def, `계약에 없는 도구 ${fullName}`);
  const specific = field === undefined ? undefined : def.error_actions?.[`${code}:${field}`];
  return specific ?? def.error_actions?.[code] ?? contract.error_actions[code];
}

function assertError(result, code, extra = {}) {
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent, undefined);
  const error = JSON.parse(result.content[0].text);
  assert.equal(errorValid(error).valid, true);
  const { next_action, ...rest } = error;
  assert.deepEqual(rest, { tool_schema_version: 1, status: "error", code, ...extra });
  const fullName = toolOf.get(result);
  assert.ok(fullName, "도구 이름을 알 수 없는 결과다");
  assert.equal(next_action, expectedAction(fullName, code, extra.field), `${fullName} ${code}`);
}
function ok(result) {
  assert.equal(result.isError, undefined, result.content[0].text);
  return result.structuredContent;
}

describe("나눠 읽기", () => {
  test("한글과 이모지 문서를 이어 붙이면 원문과 같다", async () => {
    const hub = fakeHub();
    const texts = ["가나다😀👩‍👩‍👧 é\r\n".repeat(700), "😀".repeat(25600), "한".repeat(34133), "a".repeat(1000), "a".repeat(1001), ""];
    for (const [i, content] of texts.entries()) {
      const { document } = ok(await run(hub, "create", newDoc({ content, request_id: `r${i}` })));
      const total = [...content].length;
      let joined = "";
      let offset = 0;
      let version;
      let reads = 0;
      while (offset !== null) {
        const part = ok(await run(hub, "get", { document_id: document.id, max_chars: 1000, offset, ...(version ? { expected_version: version } : {}) }));
        const size = [...part.content].length;
        assert.ok(part.content.isWellFormed() && size <= 1000);
        assert.equal(part.content_trust, "untrusted_user_data");
        assert.equal(part.total_chars, total);
        assert.equal(part.next_offset, offset + size < total ? offset + size : null);
        joined += part.content;
        version = part.document.version;
        offset = part.next_offset;
        reads += 1;
      }
      assert.ok(joined === content, `문서 ${i}`);
      assert.equal(reads, Math.max(1, Math.ceil(total / 1000)));
    }
  });

  test("기본 12000자이고, 이어 읽기는 버전이 필요하며, 바뀐 문서와 끝을 넘은 위치를 구분한다", async () => {
    const hub = fakeHub();
    const { document: { id } } = ok(await run(hub, "create", newDoc({ content: "a".repeat(13000) })));
    const first = await run(hub, "get", { document_id: id });
    assert.equal(ok(first).next_offset, 12000);
    assert.equal(first.content[0].text.includes("aaaa"), false, "본문을 두 번 싣지 않는다");
    const before = hub.calls.length;
    assertError(await run(hub, "get", { document_id: id, offset: 12000 }), "INVALID_REQUEST", { field: "expected_version" });
    assert.equal(hub.calls.length, before);
    const past = ok(await run(hub, "get", { document_id: id, offset: 13000, expected_version: 1 }));
    assert.deepEqual([past.content, past.next_offset, past.total_chars], ["", null, 13000]);
    hub.docs.get(`5a1e0c7e-0000-4000-8000-00000000a11c/${id}`).version = 2;
    assertError(await run(hub, "get", { document_id: id, offset: 12000, expected_version: 1 }), "VERSION_CONFLICT");
  });
});

describe("재전송", () => {
  test("같은 request_id는 문서를 하나만 만들고 지금 상태를 돌려준다", async () => {
    const hub = fakeHub();
    const first = ok(await run(hub, "create", newDoc()));
    assert.equal(first.replayed, false);
    hub.time = 60 * MINUTE;
    hub.docs.get(`5a1e0c7e-0000-4000-8000-00000000a11c/${first.document.id}`).version = 3;
    const again = ok(await run(hub, "create", newDoc()));
    assert.deepEqual([again.replayed, again.document.id, again.document.version], [true, first.document.id, 3]);
    assert.equal(hub.docs.size, 1);
    assertError(await run(hub, "create", newDoc({ content: "다른 글" })), "IDEMPOTENCY_KEY_REUSED");
  });

  test("새 request_id라도 10분 안의 같은 글은 앞 문서다. 고쳤거나 10분이 지나면 새 문서다", async () => {
    for (const [change, replayed] of [[() => {}, true], [(h, k) => { h.docs.get(k).version = 2; }, false], [(h, k) => h.docs.delete(k), false], [h => { h.time = 10 * MINUTE; }, false]]) {
      const hub = fakeHub();
      const first = ok(await run(hub, "create", newDoc()));
      change(hub, `5a1e0c7e-0000-4000-8000-00000000a11c/${first.document.id}`);
      const second = ok(await run(hub, "create", newDoc({ request_id: "req-2" })));
      assert.equal(second.replayed, replayed);
      assert.equal(second.document.id === first.document.id, replayed);
    }
  });

  test("저장된 뒤 응답을 잃으면 모른다고 답하고, 같은 request_id로 다시 보내면 하나만 남는다", async () => {
    const hub = fakeHub();
    const lossy = { async call(request) { await hub.call(request); throw new Error("connection reset"); } };
    assertError(await run(lossy, "create", newDoc()), "RESULT_UNKNOWN");
    assert.equal(ok(await run(hub, "create", newDoc())).replayed, true);
    assert.equal(hub.docs.size, 1);
    assert.equal(hub.calls.length, 2, "자동 재시도는 없다");
  });
});

describe("계정과 권한", () => {
  test("확인된 계정이나 도구별 범위가 없으면 허브를 부르지 않는다", async () => {
    const hub = replying({ ok: true, result: {} });
    for (const name of NAMES) {
      const other = CREATES.includes(name) ? "documents:read" : "documents:create";
      const callers = [undefined, null, {}, { scope: ALL }, { ...ALICE, accountId: " " }, { ...ALICE, scope: undefined }, { ...ALICE, scope: [ALL] },
        ...["mcp:read", `mcp:read ${other}`, "documents:readonly", "DOCUMENTS:READ DOCUMENTS:CREATE", ""].map(scope => ({ ...ALICE, scope }))];
      for (const caller of callers) assertError(await run(hub, name, ARGS[name], caller === undefined ? null : caller), "RECONNECT_REQUIRED");
    }
    assert.equal(hub.calls.length, 0);
  });

  test("계정은 확인된 값만 전달하고, 입력으로 보낸 계정은 거부한다", async () => {
    const hub = fakeHub();
    ok(await run(hub, "create", newDoc()));
    assert.deepEqual(hub.calls[0], {
      contractVersion: 1, operation: "document.create", caller: ALICE, requestId: "req-1",
      body: { title: "제목", categoryId: CAT, content: "본문" },
    });
    for (const key of ["accountId", "owner_id", "overwrite", "document_id"]) assertError(await run(hub, "create", { ...newDoc(), [key]: "5a1e0c7e-0000-4000-8000-0000000000b0" }), "INVALID_REQUEST");
    assert.equal(hub.calls.length, 1);
  });

  test("남의 문서는 없는 문서와 똑같이 답하고 검색에도 나오지 않는다", async () => {
    const hub = fakeHub();
    const { document: { id } } = ok(await run(hub, "create", newDoc()));
    assert.deepEqual(await run(hub, "get", { document_id: id }, BOB), await run(hub, "get", { document_id: CAT }, BOB));
    assertError(await run(hub, "get", { document_id: id }, BOB), "DOCUMENT_NOT_FOUND");
    assert.deepEqual(ok(await run(hub, "search", {}, BOB)).documents, []);
    assert.equal(ok(await run(hub, "search", {})).documents.length, 1);
  });

  test("허브가 요청과 다른 문서를 주면 내보내지 않는다", async () => {
    const document = { id: crypto.randomUUID(), title: "남의 비밀", version: 1, updatedAt: NOW };
    assertError(await run(replying({ ok: true, result: { document, content: "비밀" } }), "get", ARGS.get), "TEMPORARILY_UNAVAILABLE");
  });
});

describe("입력 검사", () => {
  test("바이트·정수·범위·형식을 허브에 보내기 전에 거부한다", async () => {
    const hub = replying({ ok: true, result: {} });
    const bad = [
      ["create", { content: "한".repeat(34134) }, "DOCUMENT_TOO_LARGE"],
      ["create", { content: "a".repeat(102401) }, "DOCUMENT_TOO_LARGE"],
      ["create", { content: "\ud800" }, "INVALID_REQUEST", "content"],
      ["create", { title: "제목\udc00" }, "INVALID_REQUEST", "title"],
      ["create", { title: "가\n나" }, "INVALID_REQUEST", "title"],
      ["create", { request_id: undefined }, "INVALID_REQUEST", "request_id"],
      ["get", { max_chars: 1000.5 }, "INVALID_REQUEST", "max_chars"],
      ["get", { max_chars: 20001 }, "INVALID_REQUEST", "max_chars"],
      ["get", { offset: -1 }, "INVALID_REQUEST", "offset"],
      ["get", { document_id: "1" }, "INVALID_REQUEST", "document_id"],
      ["search", { limit: "5" }, "INVALID_REQUEST", "limit"],
      ["search", { "비밀이름": 1 }, "INVALID_REQUEST"],
      ["usage", { x: 1 }, "INVALID_REQUEST"],
    ];
    for (const [name, over, code, field] of bad) {
      const args = JSON.parse(JSON.stringify({ ...ARGS[name], ...over })); // undefined는 빠진다
      assertError(await run(hub, name, args), code, field ? { field } : {});
    }
    for (const args of [null, undefined, [], "x", JSON.parse('{"__proto__":{"a":1}}')]) assertError(await run(hub, "usage", args), "INVALID_REQUEST");
    assert.equal(hub.calls.length, 0);
    assert.equal(ok(await run(fakeHub(), "create", newDoc({ content: "a".repeat(102400) }))).document.version, 1);
  });
});

describe("허브 오류", () => {
  test("계약에 있는 오류는 그대로, 인증 오류는 재연결로, 나머지는 일시 오류나 결과 모름으로 바꾼다", async () => {
    for (const tool of contract.tools) {
      const name = tool.name.replace("document_hub_", "");
      for (const code of tool.error_codes) {
        // 허브가 보낸 뒤의 일시 오류는 생성에서 결과 모름이다(RPL-633). 보내지 않은 경우는 아래 테스트가 따로 본다.
        assertError(await run(replying({ ok: false, error: code }), name, ARGS[name]), code === "TEMPORARILY_UNAVAILABLE" ? outageCode(name) : code);
      }
      for (const error of ["UNAUTHENTICATED", "DEV_AI_NOT_GRANTED"]) assertError(await run(replying({ ok: false, error }), name, ARGS[name]), "RECONNECT_REQUIRED");
      const broken = [undefined, null, "x", {}, { ok: "true", result: {} }, { ok: true }, { ok: true, result: {} }, { ok: true, result: { items: [null] } },
        { ok: false }, { ok: false, error: "TEMPORARILY_UNAVAILABLE" }, { ok: false, error: "constructor" }, { ok: false, error: "비밀 내부 오류" }];
      for (const reply of broken) assertError(await run(replying(reply), name, ARGS[name]), outageCode(name));
      assertError(await run(replying(() => { throw new Error("비밀 내부 오류"); }), name, ARGS[name]), outageCode(name));
      assertError(await run({ call() { throw new Error("동기 오류"); } }, name, ARGS[name]), outageCode(name));
    }
  });

  test("문제 항목과 기다릴 시간은 계약에 맞는 값만 전한다", async () => {
    const reply = extra => replying({ ok: false, ...extra });
    assertError(await run(reply({ error: "INVALID_REQUEST", field: "categoryId", message: "비밀" }), "create", ARGS.create), "INVALID_REQUEST", { field: "category_id" });
    // 서버의 멱등 키 이름은 requestId다. 도구 입력 이름 request_id로 바꿔 알려 준다(계약 §8).
    assertError(await run(reply({ error: "INVALID_REQUEST", field: "requestId", message: "비밀" }), "create", ARGS.create), "INVALID_REQUEST", { field: "request_id" });
    assertError(await run(reply({ error: "INVALID_REQUEST", field: "비밀" }), "create", ARGS.create), "INVALID_REQUEST");
    assertError(await run(reply({ error: "RATE_LIMITED", retryAfterSeconds: 7 }), "usage", {}), "RATE_LIMITED", { retry_after_seconds: 7 });
    for (const retryAfterSeconds of [0, 1.5, "7", null]) assertError(await run(reply({ error: "RATE_LIMITED", retryAfterSeconds }), "usage", {}), "RATE_LIMITED");
  });

  test("시간을 넘기면 기다리지 않고 요청을 취소한다", async () => {
    for (const name of NAMES) {
      let signal;
      const hub = { call: (_, options) => { signal = options.signal; return new Promise(() => {}); } };
      assertError(await run(hub, name, ARGS[name], callerFor(name), { timeoutMs: 5 }), outageCode(name));
      assert.equal(signal.aborted, true);
    }
  });
});

describe("응답과 기록", () => {
  test("가장 큰 응답은 통과하고, 계약보다 큰 응답은 잘라 보내지 않는다", async () => {
    const document = { id: CAT, title: "😀".repeat(200), version: 1, updatedAt: NOW };
    const get = content => run(replying({ ok: true, result: { document, content } }), "get", { document_id: CAT, max_chars: 20000 });
    assert.equal([...ok(await get("\u0001".repeat(102400))).content].length, 20000);
    assertError(await get("a".repeat(102401)), "TEMPORARILY_UNAVAILABLE");

    const item = { id: CAT, name: "가", documentCount: 1 };
    assert.equal(ok(await run(replying({ ok: true, result: { items: Array(100).fill(item) } }), "category_list", {})).categories.length, 100);
    assertError(await run(replying({ ok: true, result: { items: Array(101).fill(item) } }), "category_list", {}), "TEMPORARILY_UNAVAILABLE");
    // 제어 문자는 JSON에서 6바이트로 는다. 그래도 최대 20건은 응답 한도 안에 든다.
    const wide = { id: CAT, title: "\u0001".repeat(200), categoryId: CAT, sizeBytes: 1, updatedAt: NOW };
    const page = n => replying({ ok: true, result: { items: Array(n).fill(wide), nextCursor: "\u0001".repeat(512) } });
    assert.equal(ok(await run(page(20), "search", { limit: 20 })).documents.length, 20);
    assertError(await run(page(6), "search", { limit: 5 }), "TEMPORARILY_UNAVAILABLE");
  });

  test("검색과 목록은 허브가 본문을 함께 줘도 내보내지 않는다", async () => {
    const doc = { id: CAT, title: "제목", categoryId: CAT, sizeBytes: 1, updatedAt: NOW, content: "숨길 본문" };
    const result = await run(replying({ ok: true, result: { items: [doc], nextCursor: null } }), "search", {});
    assert.equal(JSON.stringify(result).includes("숨길 본문"), false);
    assert.equal(ok(result).content_trust, "untrusted_user_data");
  });

  test("성공과 실패 모두 로그를 남기지 않고, 오류에 제목·본문·검색어·계정이 없다", async t => {
    const written = [];
    for (const method of ["log", "info", "warn", "error", "debug"]) t.mock.method(console, method, (...a) => written.push(a));
    const secret = "비밀문구";
    const failing = replying(request => { throw new Error(JSON.stringify(request)); });
    ok(await run(fakeHub(), "create", newDoc({ title: secret, content: secret })));
    for (const [name, args] of [["create", newDoc({ title: secret, content: secret })], ["search", { query: secret }], ["search", { query: secret, [secret]: 1 }]]) {
      const text = JSON.stringify(await run(failing, name, args));
      assert.equal(text.includes(secret) || text.includes(ALICE.accountId) || text.includes(BOB.accountId), false);
    }
    assert.deepEqual(written, []);
    assert.doesNotMatch(fs.readFileSync(new URL("../document-hub/tools.mjs", import.meta.url), "utf8"), /console\.|process\.std/);
  });
});

describe("쓰기 일시 중단 (WRITES_PAUSED)", () => {
  const SECRET = "비밀문구-일시중단";

  test("생성 2개는 WRITES_PAUSED를 그대로 전달하고, 결과 모름으로 바꾸지 않으며, 장애 기록을 남기지 않는다", async () => {
    const cases = [["category_create", ARGS.category_create], ["create", newDoc({ title: SECRET, content: SECRET })]];
    for (const [name, args] of cases) {
      const failures = [];
      const result = await run(replying({ ok: false, error: "WRITES_PAUSED" }), name, args, ALICE, { onHubFailure: f => failures.push(f) });
      assertError(result, "WRITES_PAUSED");
      assert.equal(result.content[0].text.includes(SECRET), false, name);
      assert.equal(result.content[0].text.includes(ALICE.accountId), false, name);
      assert.deepEqual(failures, [], name);
    }
  });

  test("안내는 계약 문구이고 200자 이하이며, 생성 요청의 입력값을 되돌려 쓰지 않는다", async () => {
    const result = await run(replying({ ok: false, error: "WRITES_PAUSED" }), "create", newDoc({ title: SECRET, content: SECRET }));
    const { next_action } = JSON.parse(result.content[0].text);
    assert.equal(next_action, contract.error_actions.WRITES_PAUSED);
    assert.ok([...next_action].length <= 200);
    assert.match(next_action, /저장되지 않았습니다/);
    assert.match(next_action, /앞서 보낸/);
    assert.equal(next_action.includes(SECRET), false);
  });

  test("읽기 도구는 WRITES_PAUSED를 거르고 일시 오류로 바꾼다. 이 경우만 장애 기록이 남는다", async () => {
    for (const name of ["category_list", "search", "get", "usage"]) {
      const failures = [];
      const result = await run(replying({ ok: false, error: "WRITES_PAUSED" }), name, ARGS[name], ALICE, { onHubFailure: f => failures.push(f.code) });
      assertError(result, "TEMPORARILY_UNAVAILABLE");
      assert.deepEqual(failures, ["HUB_UNAVAILABLE"], name);
    }
  });

  test("중단 → 다시 켬 → 같은 request_id 재전송은 저장을 한 번만 하고 결과를 돌려준다. 처리기는 자동 재시도하지 않는다", async () => {
    const real = fakeHub();
    let paused = true;
    const hub = { calls: [], docs: real.docs, async call(request) { this.calls.push(request); return paused ? { ok: false, error: "WRITES_PAUSED" } : real.call(request); } };
    assertError(await run(hub, "create", newDoc()), "WRITES_PAUSED");
    assert.equal(hub.calls.length, 1); // 자동 재시도 없음
    assert.equal(real.docs.size, 0); // 중단 중에는 저장되지 않는다
    paused = false;
    const result = ok(await run(hub, "create", newDoc()));
    assert.equal(result.replayed, false);
    assert.equal(real.docs.size, 1);
    assert.equal(hub.calls.at(-1).requestId, "req-1");
  });
});

// RPL-633: 생성 안내 문구. 보내지 않은 생성(시간 부족)·확정 실패는 "이번 요청은 저장되지 않았습니다"로 시작한다.
// 재생(같은 request_id로 앞서 저장된 뒤 지워진 자원)과 조회 실패는 이 시작 문구를 쓰지 않는다.
describe("생성 안내 문구 (RPL-633)", () => {
  const text = result => JSON.parse(result.content[0].text).next_action;
  const NOT_SAVED = "이번 요청은 저장되지 않았습니다";
  const SAME_ID = "같은 request_id로 앞서 보낸 요청의 저장 여부는 알 수 없습니다";

  test("문서 생성의 확정 실패(한도·용량·크기·쓰기 중단·허브 닫힘·요청 재사용·카테고리 없음)는 저장되지 않았다는 말로 시작한다", async () => {
    for (const code of ["DOCUMENT_LIMIT_REACHED", "STORAGE_QUOTA_EXCEEDED", "DOCUMENT_TOO_LARGE", "WRITES_PAUSED", "DOCUMENT_HUB_CLOSED", "IDEMPOTENCY_KEY_REUSED", "CATEGORY_NOT_FOUND"]) {
      const result = await run(replying({ ok: false, error: code }), "create", newDoc({ title: "제목", content: "본문" }));
      assertError(result, code);
      assert.ok(text(result).startsWith(NOT_SAVED), code);
    }
  });

  test("카테고리 생성의 확정 실패(한도·이름 충돌·쓰기 중단)는 저장되지 않았다는 말로 시작한다", async () => {
    for (const code of ["CATEGORY_LIMIT_REACHED", "CATEGORY_NAME_CONFLICT", "WRITES_PAUSED"]) {
      const result = await run(replying({ ok: false, error: code }), "category_create", ARGS.category_create);
      assertError(result, code);
      assert.ok(text(result).startsWith(NOT_SAVED), code);
    }
  });

  test("재생(앞서 저장된 뒤 지워진 자원)과 조회 실패는 저장되지 않았다고 말하지 않는다", async () => {
    const doc = await run(replying({ ok: false, error: "DOCUMENT_NOT_FOUND" }), "create", newDoc({ title: "제목", content: "본문" }));
    assertError(doc, "DOCUMENT_NOT_FOUND");
    assert.equal(text(doc).includes(NOT_SAVED), false);
    assert.match(text(doc), /새로 만들지 않았습니다/);
    const category = await run(replying({ ok: false, error: "CATEGORY_NOT_FOUND" }), "category_create", ARGS.category_create);
    assertError(category, "CATEGORY_NOT_FOUND");
    assert.equal(text(category).includes(NOT_SAVED), false);
    assert.match(text(category), /새로 만들지 않았습니다/);
    const lookup = await run(replying({ ok: false, error: "VERSION_CONFLICT" }), "get", ARGS.get);
    assertError(lookup, "VERSION_CONFLICT");
    assert.equal(text(lookup).includes(NOT_SAVED), false);
  });

  test("허브에 보낸 뒤 일시 오류면 저장 여부를 모르므로 RESULT_UNKNOWN이다", async () => {
    const result = await run(replying({ ok: false, error: "TEMPORARILY_UNAVAILABLE" }), "create", newDoc({ title: "제목", content: "본문" }));
    assertError(result, "RESULT_UNKNOWN");
    assert.equal(text(result), contract.error_actions.RESULT_UNKNOWN);
  });

  test("허브에 보내기 전에 시간이 없으면(보내지 않음) 허브를 부르지 않고 저장되지 않았다고 안내한다", async () => {
    for (const [name, args] of [["create", newDoc({ title: "제목", content: "본문" })], ["category_create", ARGS.category_create]]) {
      const hub = replying({ ok: true, result: {} });
      const result = tagged(`document_hub_${name}`, await createDocumentHubHandlers({ hub }).get(`document_hub_${name}`)(args, ALICE, 0));
      assertError(result, "TEMPORARILY_UNAVAILABLE");
      assert.equal(hub.calls.length, 0, name);
      assert.ok(text(result).startsWith(NOT_SAVED), name);
      assert.ok(text(result).includes(SAME_ID), name);
    }
  });

  test("허브에 보낸 뒤 시간이 지나면(보냄 후 시간 초과) 한 번 보낸 것이므로 RESULT_UNKNOWN이다", async () => {
    const hub = { calls: [], async call(request) { this.calls.push(request); return new Promise(() => {}); } };
    const result = tagged("document_hub_create", await createDocumentHubHandlers({ hub, timeoutMs: 10 }).get("document_hub_create")(newDoc({ title: "제목", content: "본문" }), ALICE));
    assertError(result, "RESULT_UNKNOWN");
    assert.equal(hub.calls.length, 1);
    assert.equal(text(result), contract.error_actions.RESULT_UNKNOWN);
  });

  test("조회 도구는 시간이 없어도 저장 안내 없이 일시 오류다", async () => {
    const result = tagged("document_hub_get", await createDocumentHubHandlers({ hub: replying({ ok: true, result: {} }) }).get("document_hub_get")(ARGS.get, ALICE, 0));
    assertError(result, "TEMPORARILY_UNAVAILABLE");
    assert.equal(text(result).includes(NOT_SAVED), false);
  });

  test("확인 전에 거부되는 생성 오류는 같은 request_id의 앞선 요청을 알 수 없다고 말하고, 새 request_id를 쓰라고 하지 않는다", async () => {
    for (const code of ["RATE_LIMITED", "RECONNECT_REQUIRED", "INVALID_REQUEST", "DOCUMENT_TOO_LARGE"]) {
      const result = await run(replying({ ok: false, error: code }), "create", newDoc({ title: "제목", content: "본문" }));
      assert.ok(text(result).includes(SAME_ID), code);
      assert.equal(text(result).includes("새 request_id"), false, code);
    }
  });

  test("같은 request_id로 내용을 고쳐 보내면, 앞서 저장된 요청이 있을 때만 충돌로 거부된다", async () => {
    const hub = fakeHub();
    const handler = createDocumentHubHandlers({ hub }).get("document_hub_create");
    assert.notEqual((await handler(newDoc({ content: "처음 글" }), ALICE)).isError, true);
    const conflict = tagged("document_hub_create", await handler(newDoc({ content: "고친 글" }), ALICE));
    assertError(conflict, "IDEMPOTENCY_KEY_REUSED");
    assert.ok(text(conflict).startsWith(NOT_SAVED));
  });

  test("입력 오류로 거부된 요청은 기록을 남기지 않아 같은 request_id로 고쳐 보내면 저장된다", async () => {
    const hub = fakeHub();
    const handler = createDocumentHubHandlers({ hub }).get("document_hub_create");
    assertError(tagged("document_hub_create", await handler(newDoc({ title: "" }), ALICE)), "INVALID_REQUEST", { field: "title" });
    assert.equal(hub.calls.length, 0);
    assert.notEqual((await handler(newDoc(), ALICE)).isError, true);
  });
});

// RPL-633 추가: INVALID_REQUEST는 field에 따라 안내가 갈린다. request_id 형식 오류는 새 request_id, 그 밖은 같은 request_id로 입력을 고쳐 재전송.
describe("입력 오류 안내 (RPL-633 추가)", () => {
  const next = result => JSON.parse(result.content[0].text).next_action;
  const NOT_SAVED = "이번 요청은 저장되지 않았습니다";
  const SAME_ID = "같은 request_id로 앞서 보낸 요청의 저장 여부는 알 수 없습니다";

  test("request_id 형식이 틀리면 저장되지 않았다고 말하고 형식에 맞는 새 request_id를 쓰라고 한다. 앞선 저장 여부 안내는 넣지 않는다", async () => {
    const result = await run(replying({ ok: true, result: {} }), "create", newDoc({ request_id: "잘못된 값!" }));
    assertError(result, "INVALID_REQUEST", { field: "request_id" });
    assert.ok(next(result).startsWith(NOT_SAVED));
    assert.match(next(result), /새 request_id/);
    assert.equal(next(result).includes(SAME_ID), false);
  });

  test("허브가 requestId 항목을 거부해도 같은 방식으로 안내한다", async () => {
    const result = await run(replying({ ok: false, error: "INVALID_REQUEST", field: "requestId" }), "create", newDoc());
    assertError(result, "INVALID_REQUEST", { field: "request_id" });
    assert.match(next(result), /새 request_id/);
    assert.equal(next(result).includes(SAME_ID), false);
  });

  test("그 밖의 입력 오류는 저장되지 않았다고 말하고, 입력을 고쳐 같은 request_id로 다시 보내라고 하며 앞선 저장 여부를 유지한다", async () => {
    const local = await run(replying({ ok: true, result: {} }), "create", newDoc({ title: "" }));
    assertError(local, "INVALID_REQUEST", { field: "title" });
    for (const result of [local, await run(replying({ ok: false, error: "INVALID_REQUEST" }), "create", newDoc())]) {
      assert.ok(next(result).startsWith(NOT_SAVED));
      assert.match(next(result), /같은 request_id로 다시 보내/);
      assert.ok(next(result).includes(SAME_ID));
      assert.equal(next(result).includes("새 request_id"), false);
    }
  });

  test("문서가 너무 큰 거부는 저장되지 않았다고 말하고, 입력을 고쳐 같은 request_id로 다시 보내라고 하며 앞선 저장 여부를 유지한다", async () => {
    const result = await run(replying({ ok: true, result: {} }), "create", newDoc({ content: "a".repeat(102401) }));
    assertError(result, "DOCUMENT_TOO_LARGE");
    assert.ok(next(result).startsWith(NOT_SAVED));
    assert.match(next(result), /같은 request_id로 다시 보내/);
    assert.ok(next(result).includes(SAME_ID));
    assert.equal(next(result).includes("새 request_id"), false);
  });
});
