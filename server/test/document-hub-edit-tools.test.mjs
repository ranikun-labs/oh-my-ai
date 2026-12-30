// RPL-633 2단계: 문서 고치기·지우기 처리기와 권한 단계 시험. 허브는 가짜다(실제 저장소를 증명하지 않는다).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createDocumentHubHandlers, documentHubToolDefinitions } from "../document-hub/tools.mjs";
import { documentScopesLevel, documentScopesSince, supportedScopes, withoutDocumentScopes, DOCUMENT_SCOPES_ON, DOCUMENT_SCOPES_CRUD } from "../oauth/document-scopes.mjs";

const DOC = "3f9a1c2b-4d5e-4f70-8192-a3b4c5d6e7f8";
const CAT = "b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e";
const READ_CREATE = "mcp:read documents:read documents:create";
const CRUD = `${READ_CREATE} documents:update documents:delete`;
const callerWith = scope => ({ accountId: "acct-1", clientId: "c", grantId: "g", scope });
const hubReplying = reply => {
  const calls = [];
  return { calls, async call(request) { calls.push(request); return typeof reply === "function" ? reply(request) : reply; } };
};
const handlers = hub => createDocumentHubHandlers({ hub });
const parse = result => JSON.parse(result.content[0].text);
const DOC_REPLY = { id: DOC, title: "새 제목", categoryId: CAT, sizeBytes: 10, version: 4 };

describe("고치기 처리기", () => {
  test("허브에 document.update로 보내고 requestId는 보내지 않는다. 바뀐 version을 돌려준다", async () => {
    const hub = hubReplying({ ok: true, result: { document: DOC_REPLY } });
    const result = await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, title: "새 제목", old_text: "가", new_text: "나" }, callerWith(CRUD));
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(hub.calls[0].body)), { documentId: DOC, expectedVersion: 3, title: "새 제목", oldText: "가", newText: "나" }); // 빈 항목은 JSON에서 빠진다
    assert.equal(hub.calls[0].operation, "document.update");
    assert.equal("requestId" in hub.calls[0], false);
    assert.deepEqual(result.structuredContent.document, { id: DOC, title: "새 제목", category_id: CAT, size_bytes: 10, version: 4 });
  });

  test("new_text가 빈 문자열이면 부분 지우기로 허브에 보낸다", async () => {
    const hub = hubReplying({ ok: true, result: { document: DOC_REPLY } });
    await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, old_text: "가", new_text: "" }, callerWith(CRUD));
    assert.equal(hub.calls[0].body.newText, "");
  });

  test("입력 짝과 바꿀 것을 허브 전에 막는다", async () => {
    const hub = hubReplying({ ok: true, result: { document: DOC_REPLY } });
    const h = handlers(hub).get("document_hub_update");
    const base = { document_id: DOC, expected_version: 3 };
    const cases = [
      [{ ...base, content: "전체", old_text: "가", new_text: "나" }, "content"],
      [{ ...base, title: "x", old_text: "가" }, "new_text"],
      [{ ...base, title: "x", new_text: "나" }, "old_text"],
      [base, undefined],
    ];
    for (const [args, field] of cases) {
      const result = await h(args, callerWith(CRUD));
      assert.equal(result.isError, true);
      const body = parse(result);
      assert.equal(body.code, "INVALID_REQUEST");
      assert.equal(body.field, field);
    }
    assert.equal(hub.calls.length, 0, "잘못된 조합은 허브에 보내지 않는다");
  });

  test("고치기 권한이 없으면 허브를 부르지 않고 다시 연결하라고 한다", async () => {
    const hub = hubReplying({ ok: true, result: { document: DOC_REPLY } });
    const result = await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, title: "x" }, callerWith(READ_CREATE));
    assert.equal(parse(result).code, "RECONNECT_REQUIRED");
    assert.equal(hub.calls.length, 0);
  });

  test("허브가 항목 이름을 camelCase로 주면 도구 입력 이름으로 바꾼다", async () => {
    const hub = hubReplying({ ok: false, error: "INVALID_REQUEST", field: "oldText" });
    const body = parse(await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, old_text: "가", new_text: "나" }, callerWith(CRUD)));
    assert.equal(body.code, "INVALID_REQUEST");
    assert.equal(body.field, "old_text");
    assert.match(body.next_action, /old_text/);
  });

  test("버전이 틀리면 VERSION_CONFLICT이고 다시 읽으라고 안내한다", async () => {
    const hub = hubReplying({ ok: false, error: "VERSION_CONFLICT" });
    const body = parse(await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, title: "x" }, callerWith(CRUD)));
    assert.equal(body.code, "VERSION_CONFLICT");
  });

  test("보낸 뒤 일시 오류면 결과 모름이고 자동 재전송을 권하지 않는다", async () => {
    const hub = hubReplying({ ok: false, error: "TEMPORARILY_UNAVAILABLE" });
    const body = parse(await handlers(hub).get("document_hub_update")({ document_id: DOC, expected_version: 3, title: "x" }, callerWith(CRUD)));
    assert.equal(body.code, "RESULT_UNKNOWN");
    assert.match(body.next_action, /자동으로 다시 보내지 마세요/);
  });
});

describe("지우기 처리기", () => {
  test("허브에 document.delete로 보내고 requestId는 보내지 않는다. 지웠다는 결과만 돌려준다", async () => {
    const hub = hubReplying({ ok: true, result: { deleted: true } });
    const result = await handlers(hub).get("document_hub_delete")({ document_id: DOC, expected_version: 4, expected_title: "새 제목" }, callerWith(CRUD));
    assert.equal(result.isError, undefined);
    assert.deepEqual(hub.calls[0].body, { documentId: DOC, expectedVersion: 4, expectedTitle: "새 제목" });
    assert.equal(hub.calls[0].operation, "document.delete");
    assert.equal("requestId" in hub.calls[0], false);
    assert.deepEqual(result.structuredContent, { tool_schema_version: 1, status: "ok", document_id: DOC, deleted: true });
  });

  test("지웠다는 확인이 없는 응답은 성공으로 보지 않고 결과 모름이다", async () => {
    const hub = hubReplying({ ok: true, result: {} });
    const body = parse(await handlers(hub).get("document_hub_delete")({ document_id: DOC, expected_version: 4, expected_title: "x" }, callerWith(CRUD)));
    assert.equal(body.code, "RESULT_UNKNOWN");
  });

  test("제목이 다르면 INVALID_REQUEST:expected_title 안내를 쓴다", async () => {
    const hub = hubReplying({ ok: false, error: "INVALID_REQUEST", field: "expectedTitle" });
    const body = parse(await handlers(hub).get("document_hub_delete")({ document_id: DOC, expected_version: 4, expected_title: "틀림" }, callerWith(CRUD)));
    assert.equal(body.field, "expected_title");
    assert.match(body.next_action, /정확한 제목/);
  });

  test("지우기 권한만 있고 고치기 권한이 없어도 지우기는 된다. 반대도 마찬가지다", async () => {
    const hub = hubReplying({ ok: true, result: { deleted: true } });
    const del = handlers(hub).get("document_hub_delete");
    assert.equal((await del({ document_id: DOC, expected_version: 4, expected_title: "x" }, callerWith(`${READ_CREATE} documents:delete`))).isError, undefined);
    assert.equal(parse(await del({ document_id: DOC, expected_version: 4, expected_title: "x" }, callerWith(`${READ_CREATE} documents:update`))).code, "RECONNECT_REQUIRED");
  });

  test("요청 입력에 빠진 expected_title이면 허브를 부르지 않는다", async () => {
    const hub = hubReplying({ ok: true, result: { deleted: true } });
    const body = parse(await handlers(hub).get("document_hub_delete")({ document_id: DOC, expected_version: 4 }, callerWith(CRUD)));
    assert.equal(body.code, "INVALID_REQUEST");
    assert.equal(hub.calls.length, 0);
  });
});

describe("도구 목록과 권한 단계", () => {
  test("on(읽기·만들기)은 6개, crud는 8개다. 고치기·지우기는 crud에서만 보인다", () => {
    assert.deepEqual(documentHubToolDefinitions({ crud: false }).map(t => t.name), [
      "document_hub_category_list", "document_hub_category_create", "document_hub_search", "document_hub_get", "document_hub_create", "document_hub_usage",
    ]);
    assert.equal(documentHubToolDefinitions({ crud: true }).length, 8);
  });

  test("고치기·지우기 정의는 표시가 맞다", () => {
    const [update, del] = documentHubToolDefinitions({ crud: true }).slice(6);
    assert.deepEqual(update.annotations, { title: "Document Hub Update", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
    assert.deepEqual(del.annotations, { title: "Document Hub Delete", readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false });
  });
});

describe("권한 단계 판정", () => {
  const ENV = (value, since) => ({ OAUTH_DOCUMENT_SCOPES: value, OAUTH_DOCUMENT_SCOPES_SINCE: since });
  const NOW = 1800000000;
  test("on과 crud만 켜짐이다. 그 밖의 값과 잘못된 시각은 꺼짐이다", () => {
    assert.equal(documentScopesLevel(ENV("on", "1700000000"), NOW), "on");
    assert.equal(documentScopesLevel(ENV("crud", "1700000000"), NOW), "crud");
    assert.equal(documentScopesSince(ENV("crud", "1700000000"), NOW), 1700000000);
    for (const v of ["ON", " crud", "off", "", "true"]) assert.equal(documentScopesLevel(ENV(v, "1700000000"), NOW), null, v);
    assert.equal(documentScopesLevel(ENV("crud", "1700000000000"), NOW), null);
    assert.equal(documentScopesLevel(ENV("crud", "1900000000"), NOW), null, "미래 시각");
  });

  test("발급 목록: on은 읽기·만들기, crud는 네 권한이다. 기본은 mcp:read뿐이다", () => {
    assert.deepEqual(supportedScopes("on"), ["mcp:read", ...DOCUMENT_SCOPES_ON]);
    assert.deepEqual(supportedScopes("crud"), ["mcp:read", ...DOCUMENT_SCOPES_CRUD]);
    assert.deepEqual(supportedScopes(false), ["mcp:read"]);
    assert.deepEqual(supportedScopes(), ["mcp:read"]);
  });

  test("토큰에서 허용되지 않은 문서 권한을 뺀다", () => {
    const scope = "mcp:read documents:read documents:create documents:update documents:delete";
    assert.equal(withoutDocumentScopes(scope, DOCUMENT_SCOPES_ON), "mcp:read documents:read documents:create");
    assert.equal(withoutDocumentScopes(scope, DOCUMENT_SCOPES_CRUD), scope);
    assert.equal(withoutDocumentScopes(scope), "mcp:read");
    assert.equal(withoutDocumentScopes("mcp:read"), "mcp:read");
  });
});
