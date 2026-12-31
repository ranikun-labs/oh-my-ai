#!/usr/bin/env node
// RPL-633: 문서 허브 도구 8개(찾기·읽기·만들기 + 고치기·지우기)의 계약 구조 시험. 네트워크·설치 패키지 없이 CI에서 돈다.
// 1) 도구·권한·표시 고정, 2) 수정·삭제·이동·계정 입력 없음, 3) 모든 객체가 모르는 항목을 거부,
// 4) 신뢰하지 않는 자료 표시, 5) 오류 코드, 6) 기본은 꺼짐이고 공개 권한은 그대로이며, MCP 서버 묶음에만 있음.
// 실제 값으로 하는 스키마 검사와 tools/list 비교는 server/test/document-hub-tools-contract.test.mjs가 한다.
// 등록 여부와 배포 묶음은 설치 패키지 없이도 드러나도록 여기서도 확인한다.
// (scripts/는 server/를 import하지 않는다. 여기서는 server 파일을 글로만 읽는다).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = rel => fs.readFileSync(path.join(repoRoot, rel), "utf8");
const contract = JSON.parse(read("contracts/document-hub-tools.schema.json"));
const byName = Object.fromEntries(contract.tools.map(t => [t.name, t]));

// 도구별 [권한, 생성 여부, 입력 이름 전체]. 입력을 늘리려면 이 표도 함께 바꿔야 한다.
// 세 번째 값은 "read"·"create"·"update"·"delete" 중 하나다. 생성 여부는 create만 true로 본다.
const EXPECTED = {
  document_hub_category_list: ["documents:read", "read", []],
  document_hub_category_create: ["documents:create", "create", ["name", "request_id"]],
  document_hub_search: ["documents:read", "read", ["category_id", "cursor", "limit", "query"]],
  document_hub_get: ["documents:read", "read", ["document_id", "expected_version", "max_chars", "offset"]],
  document_hub_create: ["documents:create", "create", ["category_id", "content", "request_id", "title"]],
  document_hub_usage: ["documents:read", "read", []],
  document_hub_update: ["documents:update", "update", ["category_id", "content", "document_id", "expected_version", "new_text", "old_text", "title"]],
  document_hub_delete: ["documents:delete", "delete", ["document_id", "expected_title", "expected_version"]],
};
// 쓰기 도구(생성·고치기·지우기)는 저장 여부를 모를 수 있다. 생성 도구만 같은 request_id를 쓴다.
const WRITES = Object.keys(EXPECTED).filter(n => EXPECTED[n][1] !== "read");

/** 스키마 안의 모든 하위 스키마를 [경로, 스키마]로 돌려준다. */
function walk(schema, where, out = []) {
  out.push([where, schema]);
  for (const [key, sub] of Object.entries(schema.properties ?? {})) walk(sub, `${where}.${key}`, out);
  if (schema.items) walk(schema.items, `${where}[]`, out);
  return out;
}
const allSchemas = () => [
  ...walk(contract.error, "error"),
  ...contract.tools.flatMap(t => [...walk(t.input, `${t.name}.input`), ...walk(t.output, `${t.name}.output`)]),
];

test("도구는 정해진 8개뿐이고 이름은 규칙과 길이를 지킨다. 옮기기·덮어쓰기·여러 건 도구는 없다", () => {
  assert.deepEqual(contract.tools.map(t => t.name), Object.keys(EXPECTED));
  for (const { name } of contract.tools) {
    assert.match(name, /^[a-z]+(?:_[a-z]+)+$/);
    assert.ok(name.length <= 64);
    assert.doesNotMatch(name, /rename|move|overwrite|replace|upsert|bulk|batch/);
  }
  assert.equal(contract.status, "draft_not_registered");
});

test("권한과 도구 표시가 조회·생성 구분과 맞는다", () => {
  assert.deepEqual(Object.keys(contract.scopes), ["documents:read", "documents:create", "documents:update", "documents:delete"]);
  for (const [name, [scope, kind]] of Object.entries(EXPECTED)) {
    const t = byName[name];
    assert.deepEqual(t.required_scopes, [scope], name);
    assert.ok(t.title.length > 0 && t.description.length > 0 && t.description.length <= 1024, name);
    const destructive = kind === "update" || kind === "delete";
    assert.deepEqual(t.annotations, {
      title: t.title, readOnlyHint: kind === "read", destructiveHint: destructive, idempotentHint: kind === "read" || kind === "create", openWorldHint: false,
    }, name);
  }
});

test("입력은 정해진 이름뿐이다: 계정·덮어쓰기·이동·여러 건 입력이 없다", () => {
  for (const [name, [, , inputs]] of Object.entries(EXPECTED)) {
    assert.deepEqual(Object.keys(byName[name].input.properties).sort(), inputs, name);
  }
  // 문서 ID나 버전을 받는 생성 도구는 곧 수정 도구가 된다.
  for (const name of ["document_hub_create", "document_hub_category_create"]) {
    for (const key of Object.keys(byName[name].input.properties)) assert.doesNotMatch(key, /^(document_id|expected_version|version|id)$/);
    assert.ok(byName[name].input.required.includes("request_id"), `${name}: request_id 필수`);
  }
  for (const [where] of allSchemas()) assert.doesNotMatch(where, /owner|account|tenant|user_?id/i);
});

test("모든 객체가 모르는 항목을 거부하고, 필수 항목은 실제로 정의돼 있다", () => {
  // 검사기마다 지원이 다른 키워드는 쓰지 않는다. 새 키워드는 실행 코드의 검사기가 지원하는지 보고 추가한다.
  const allowed = new Set(["type", "const", "enum", "minLength", "maxLength", "pattern", "format", "minimum", "maximum",
    "maxItems", "items", "properties", "required", "additionalProperties", "default", "description"]);
  for (const [where, schema] of allSchemas()) {
    for (const key of Object.keys(schema)) assert.ok(allowed.has(key), `${where}: ${key}`);
    if (schema.type === "object") {
      assert.equal(schema.additionalProperties, false, where);
      for (const key of schema.required ?? []) assert.ok(schema.properties[key], `${where}.${key}`);
    }
    if (schema.type === "array") assert.ok(schema.maxItems > 0, `${where}: maxItems`);
    if (schema.pattern) assert.doesNotThrow(() => { new RegExp(schema.pattern, "u"); new RegExp(schema.pattern); }, where);
  }
});

test("성공 출력은 버전과 상태를 갖고, 사용자 글이 있으면 믿지 않는 자료 표시가 필수다", () => {
  for (const t of contract.tools) {
    const { properties, required } = t.output;
    assert.deepEqual(properties.tool_schema_version, { const: contract.tool_schema_version });
    assert.deepEqual(properties.status, { const: "ok" });
    const hasUserText = walk(t.output, "o").some(([where]) => /\.(title|name|content)$/.test(where));
    assert.equal(hasUserText, !["document_hub_usage", "document_hub_delete"].includes(t.name), t.name);
    if (hasUserText) {
      assert.deepEqual(properties.content_trust, { const: "untrusted_user_data" }, t.name);
      assert.ok(required.includes("content_trust"), t.name);
    }
    // 본문은 조회 도구만 돌려준다.
    const hasBody = walk(t.output, "o").some(([where]) => /\.(content|body|excerpt|snippet)$/.test(where));
    assert.equal(hasBody, t.name === "document_hub_get", t.name);
    assert.ok(Number.isInteger(t.max_response_bytes), t.name);
  }
});

test("오류 코드마다 고정 안내가 있고, 도구는 정의된 코드만 쓴다", () => {
  const codes = contract.error.properties.code.enum;
  assert.deepEqual(Object.keys(contract.error_actions), codes);
  assert.deepEqual([...new Set(contract.tools.flatMap(t => t.error_codes))].sort(), [...codes].sort(), "쓰이지 않거나 정의되지 않은 코드");
  for (const t of contract.tools) {
    for (const code of ["INVALID_REQUEST", "RECONNECT_REQUIRED", "RATE_LIMITED"]) assert.ok(t.error_codes.includes(code), t.name);
    // 저장 여부를 모른다는 오류는 생성 도구에만 있다.
    const creates = EXPECTED[t.name][1] === "create";
    const writes = WRITES.includes(t.name);
    assert.equal(t.error_codes.includes("RESULT_UNKNOWN"), writes, `${t.name} RESULT_UNKNOWN`);
    assert.equal(t.error_codes.includes("IDEMPOTENCY_KEY_REUSED"), creates, `${t.name} IDEMPOTENCY_KEY_REUSED`);
    if (writes && !creates) {
      // 고치기·지우기는 결과를 모르면 자동으로 다시 보내지 말라고 안내한다(RPL-633).
      assert.match(t.error_actions.RESULT_UNKNOWN, /자동으로 다시 보내지 마세요/, t.name);
      assert.ok(t.error_actions.TEMPORARILY_UNAVAILABLE, t.name);
    }
    // 모든 도구가 일시 오류를 가진다. 생성은 허브에 보내기 전 시간 부족이면 "저장되지 않았다"(TEMPORARILY_UNAVAILABLE 재정의)이고,
    // 보낸 뒤에는 RESULT_UNKNOWN이다(RPL-633).
    assert.ok(t.error_codes.includes("TEMPORARILY_UNAVAILABLE"), t.name);
    // 도구별 안내 재정의는 생성 도구에만 있고, 그 도구의 오류 목록 안에서만 쓴다.
    const overrides = t.error_actions ?? {};
    assert.equal(Object.keys(overrides).length > 0, writes, `${t.name} 재정의`);
    // 키는 "코드" 또는 "코드:문제항목"(예: INVALID_REQUEST:request_id)이다.
    for (const key of Object.keys(overrides)) assert.ok(t.error_codes.includes(key.split(":")[0]), `${t.name} ${key}`);
    if (creates) {
      assert.ok(overrides.TEMPORARILY_UNAVAILABLE.startsWith("이번 요청은 저장되지 않았습니다"), t.name);
      // 재생(앞서 저장된 뒤 지워진 자원)은 저장되지 않았다고 말하지 않는다.
      if (overrides.CATEGORY_NOT_FOUND && t.name === "document_hub_category_create") assert.equal(overrides.CATEGORY_NOT_FOUND.includes("저장되지 않았습니다"), false, t.name);
      // request_id 형식 오류는 앞선 요청이 있을 수 없으므로 새 request_id를 쓰라고 하고, 앞선 저장 여부 안내는 넣지 않는다.
      if (creates) {
        const formatError = overrides["INVALID_REQUEST:request_id"];
        assert.ok(formatError.startsWith("이번 요청은 저장되지 않았습니다"), t.name);
        assert.match(formatError, /새 request_id/, t.name);
        assert.equal(formatError.includes("같은 request_id로 앞서"), false, t.name);
      }
      // 확인 전에 거부되는 오류는 같은 request_id의 앞선 요청을 알 수 없다고 말하고, 새 request_id를 쓰라고 하지 않는다.
      // 이 도구의 오류 목록에 있는 확인 전 거부 코드는 도구별 문구가 반드시 있어야 한다(빠지면 공통 문구가 나간다).
      const beforeCheck = ["RATE_LIMITED", "RECONNECT_REQUIRED", "INVALID_REQUEST", "DOCUMENT_TOO_LARGE", "TEMPORARILY_UNAVAILABLE"];
      for (const code of beforeCheck.filter(c => t.error_codes.includes(c))) {
        assert.ok(overrides[code], `${t.name} ${code} 도구별 문구 없음`);
      }
      for (const code of ["RATE_LIMITED", "RECONNECT_REQUIRED", "INVALID_REQUEST", "DOCUMENT_TOO_LARGE"]) {
        if (!overrides[code]) continue;
        assert.ok(overrides[code].includes("같은 request_id로 앞서"), `${t.name} ${code}`);
        assert.equal(overrides[code].includes("새 request_id"), false, `${t.name} ${code}`);
      }
      // 재생과 확정 실패가 갈리는 찾기 실패 문구는 도구마다 있어야 한다.
      assert.ok(overrides.CATEGORY_NOT_FOUND, `${t.name} CATEGORY_NOT_FOUND 도구별 문구 없음`);
      if (t.name === "document_hub_create") assert.ok(overrides.DOCUMENT_NOT_FOUND, `${t.name} DOCUMENT_NOT_FOUND 도구별 문구 없음`);
    }
    // 쓰기 중단은 생성 도구만 받는다. 읽기 도구는 일시 오류로 거른다(RPL-633 WRITES_PAUSED).
    assert.equal(t.error_codes.includes("WRITES_PAUSED"), writes, `${t.name} WRITES_PAUSED`);
  }
});

test("기본은 꺼짐이다: 문서 허브 코드는 스위치 뒤에서만 읽고 공개 권한은 그대로다", () => {
  const files = fs.readdirSync(path.join(repoRoot, "server"), { recursive: true })
    .map(f => String(f).split(path.sep).join("/"))
    .filter(f => /^(src|oauth|deploy)\//.test(f) && !f.includes("node_modules") && /\.(mjs|sh|ya?ml|json)$/.test(f));
  assert.ok(files.includes("src/app.mjs") && files.includes("oauth/provider-config.mjs"));
  // 연결하는 파일은 이것뿐이다. 배포 스크립트는 설정을 옮길 뿐 켜지 않는다(test-lambda-pilot-oauth.mjs). 묶음 목록은 아래 시험이 본다.
  const wired = ["deploy/lambda-pilot.sh", "oauth/document-scopes.mjs", "src/app.mjs", "src/document-hub-switch.mjs", "src/lambda.mjs"];
  const mentions = files.filter(f => /document[-_]?hub|documents:(read|create)/i.test(read(`server/${f}`).replace(/^PACKAGE_PATHS=\([\s\S]*?\)/m, "")));
  assert.deepEqual(mentions.sort(), wired);
  // 정적으로 읽으면 꺼져 있어도 함께 실린다. lambda.mjs가 필요할 때만 읽는다.
  assert.doesNotMatch(read("server/src/app.mjs"), /document-hub\/(tools|lambda-hub)/);
  assert.doesNotMatch(read("server/src/lambda.mjs"), /^import .*\/document-hub\//m);
  assert.match(read("server/src/document-hub-switch.mjs"), /oauthMode !== true \|\| env\?\.\[DOCUMENT_HUB_TOOLS_ENV\] !== "on"/);
  assert.match(read("server/oauth/provider-config.mjs"), /normalizeClientMetadata\(meta, \{ documentScopes = false \} = \{\}\)/);
  for (const f of ["provider-config", "protected-resource"]) assert.match(read(`server/oauth/${f}.mjs`), /^export const MCP_SCOPE = "mcp:read";$/m);
  // 문서 권한 이름은 document-scopes.mjs 한 곳에만 있다. 꺼짐(기본)이면 공개 권한은 mcp:read 하나다.
  assert.match(read("server/oauth/protected-resource.mjs"), /scopes_supported: supportedScopes\(documentScopes\)/);
  const scopes = read("server/oauth/document-scopes.mjs");
  assert.match(scopes, /value !== "on" && value !== "crud"/);
  assert.match(scopes, /export const supportedScopes = \(level = false\) => \{/);
});

test("배포 묶음: 실행에 필요한 문서 허브 파일은 MCP 서버 묶음에만 있고 로그인 서버 묶음에는 없다", () => {
  const files = ["contracts", "scripts", "server"].flatMap(dir => fs.readdirSync(path.join(repoRoot, dir), { recursive: true })
    .map(f => `${dir}/${String(f).split(path.sep).join("/")}`))
    .filter(f => !f.includes("node_modules/") && /document[-_]?hub/i.test(f) && /\.\w+$/.test(f));
  const runtime = ["contracts/document-hub-tools.schema.json", "server/document-hub/lambda-hub.mjs", "server/document-hub/tools.mjs",
    "server/src/document-hub-switch.mjs"];
  const expected = {
    "server/deploy/lambda-pilot.sh": runtime, "scripts/deploy/build-package.sh": runtime, "server/deploy/oauth-lambda-deploy.sh": [],
  };
  for (const [script, wanted] of Object.entries(expected)) {
    const block = /^PACKAGE_PATHS=\(([\s\S]*?)\)/m.exec(read(script));
    const packaged = block[1].replace(/\\\n/g, " ").split(/\s+/).filter(Boolean);
    assert.ok(packaged.includes("server/package.json"), `${script}: 묶음 목록을 읽지 못했다`);
    assert.deepEqual(files.filter(f => packaged.some(p => f === p || f.startsWith(`${p}/`))).sort(), wanted, script);
  }
});
