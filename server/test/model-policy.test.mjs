// model_policy 로컬 뼈대 테스트 (node:test). 실제 HTTP 서버를 임시 포트(127.0.0.1:0)로 띄워 검사한다.
// 실제 HOME·XDG 설정은 읽지 않는다. 환경은 모두 임시 디렉터리로 명시한다.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  readPolicyFile, resolveModelSelection, selectDefault,
} from "../../scripts/lib/model-policy.mjs";
import { checkServerBoundary } from "../../scripts/ci/check-server-boundary.mjs";
import { createHttpServer } from "../src/http.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

// 서버가 가진 능력 표를 흉내 낸 값 (테스트 전용 주입). 실제 서버 기본값은 빈 표다.
const CAPS = {
  example: { models: ["example-large"], efforts: ["high"], modes: ["standard"] },
};

const FIXTURE_POLICY = {
  schema_version: 1,
  policy_version: "FIXTURE-1",
  previous_version: null,
  status: "ACTIVE",
  approved_by: "fixture-owner",
  approved_at: "2026-11-25T00:00:00Z",
  models: [{
    provider: "example", family: "fixture", version: "1", id: "example-large", enabled: true,
    efforts: { low: false, medium: false, high: true, xhigh: false, max: false },
    modes: { standard: true, fast: false },
  }],
  roles: {
    review: {
      allowed: [{ provider: "example", model: "example-large", effort: "high", mode: "standard" }],
      default: [{ runtime: "codex", risk: "high", provider: "example", model: "example-large", effort: "high", mode: "standard" }],
    },
  },
};

let sandbox;
let policyPath;
let env;
let httpServer;
let baseUrl;

const mcpHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", "MCP-Protocol-Version": "2025-06-18" };

async function rpc(method, params, id = 1) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: "POST",
    headers: mcpHeaders,
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
  return { status: res.status, headers: res.headers, body: res.status === 202 ? null : await res.json() };
}

async function callTool(args) {
  const out = await rpc("tools/call", { name: "model_policy", arguments: args }, 7);
  return out.body.result;
}

function writePolicy(policy) {
  fs.mkdirSync(path.dirname(policyPath), { recursive: true });
  fs.writeFileSync(policyPath, JSON.stringify(policy, null, 2));
}

before(async () => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), "rh-server-test-"));
  env = { HOME: path.join(sandbox, "home"), XDG_CONFIG_HOME: path.join(sandbox, "xdg") };
  policyPath = path.join(env.XDG_CONFIG_HOME, "oh-my-ai", "model-policy.json");
  writePolicy(FIXTURE_POLICY);
  httpServer = createHttpServer({ env, runtimeCapabilities: CAPS });
  await new Promise(resolve => httpServer.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${httpServer.address().port}`;
});

after(async () => {
  await new Promise(resolve => httpServer.close(resolve));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe("(a) initialize -> tools/list", () => {
  test("initialize은 세션 ID 없이 프로토콜 버전을 돌려준다", async () => {
    const out = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
    assert.equal(out.status, 200);
    assert.equal(out.body.result.serverInfo.name, "dev-ai");
    assert.equal(out.body.result.serverInfo.title, "Dev AI");
    assert.ok(out.body.result.capabilities.tools);
    assert.equal(out.headers.get("mcp-session-id"), null);
    assert.equal(out.headers.get("cache-control"), "no-store");
  });

  test("tools/list에 model_policy가 읽기 전용으로 있다", async () => {
    const out = await rpc("tools/list", {}, 2);
    const tool = out.body.result.tools.find(t => t.name === "model_policy");
    assert.ok(tool, "model_policy 도구가 없다");
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.deepEqual(tool.inputSchema.required, ["operation", "role", "runtime", "risk"]);
    assert.ok(tool.outputSchema.required.includes("decision"));
  });

  test("연결한 고객이 받는 initialize·tools/list 응답에 내부 이름과 저장소 경로가 없다 (RPL-527)", async () => {
    // 기본·공개 베타·내부 검증(knowledge_resolve 켬) 노출 구성을 모두 본다.
    const configs = { base: {}, beta: { OH_MY_AI_BETA_MODE: "1" }, knowledge: { OHMYAI_KNOWLEDGE_TOOL: "on" } };
    const internal = /oh-my-ai|remote-harness|ranikun-labs|(?:^|[^\w])(?:docs|scripts|server|contracts|skills|instructions|config)\/[\w.-]/i;
    const leaks = [];
    for (const [label, extra] of Object.entries(configs)) {
      const server = createHttpServer({ env: { ...env, ...extra }, runtimeCapabilities: CAPS });
      await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
      try {
        for (const [method, params] of [
          ["initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } }],
          ["tools/list", {}],
        ]) {
          const res = await fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
            method: "POST", headers: mcpHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
          });
          const text = await res.text();
          const { result } = JSON.parse(text);
          assert.ok(method === "initialize" ? result?.serverInfo : result?.tools?.length > 0, `${label} ${method}: 정상 응답이 아니다`);
          const index = text.includes(repoRoot) ? text.indexOf(repoRoot) : text.search(internal);
          if (index >= 0) leaks.push(`${label} ${method}: ${text.slice(Math.max(0, index - 40), index + 60)}`);
        }
      } finally {
        await new Promise(resolve => server.close(resolve));
      }
    }
    assert.deepEqual(leaks, []);
  });

  test("GET /mcp와 DELETE /mcp는 405", async () => {
    const get = await fetch(`${baseUrl}/mcp`, { method: "GET", headers: { Accept: "text/event-stream" } });
    const del = await fetch(`${baseUrl}/mcp`, { method: "DELETE" });
    assert.equal(get.status, 405);
    assert.equal(del.status, 405);
  });

  test("루프백이 아닌 Host 헤더는 403", async () => {
    // fetch는 Host 헤더를 바꿀 수 없으므로 node:http로 직접 보낸다.
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port: httpServer.address().port,
        path: "/mcp",
        method: "POST",
        headers: { ...mcpHeaders, Host: "evil.example" },
      }, res => { res.resume(); resolve(res.statusCode); });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list", params: {} }));
    });
    assert.equal(status, 403);
  });
});

describe("(b) tools/call 결과 = scripts/lib 직접 호출 결과", () => {
  const policy = readPolicyFile(policyPath).policy;

  test("default 선택: 같은 입력의 selectDefault와 status·code·selection·rule이 같다", async () => {
    const args = { operation: "default", role: "review", runtime: "codex", risk: "high" };
    const direct = selectDefault({ policy, role: args.role, runtime: args.runtime, risk: args.risk });
    const result = await callTool(args);
    assert.notEqual(result.isError, true);
    const sc = result.structuredContent;
    assert.equal(sc.decision.status, direct.status);
    assert.equal(sc.decision.code, direct.code);
    assert.deepEqual(sc.selection, direct.selection);
    assert.deepEqual(sc.rule, direct.rule);
    assert.equal(sc.policy_version, direct.policy_version);
    assert.equal(sc.source, "server");
    assert.equal(sc.tool_schema_version, 1);
  });

  test("default 차단: 규칙 없는 런타임은 NO_DEFAULT이고 대체하지 않는다", async () => {
    const args = { operation: "default", role: "review", runtime: "claude", risk: "high" };
    const direct = selectDefault({ policy, role: args.role, runtime: args.runtime, risk: args.risk });
    const sc = (await callTool(args)).structuredContent;
    assert.equal(direct.code, "NO_DEFAULT");
    assert.equal(sc.decision.status, "DENY");
    assert.equal(sc.decision.code, "NO_DEFAULT");
    assert.equal(sc.selection, null);
  });

  test("check 허용: ALLOW이고 선택 조합이 lib의 resolved와 같다 (code는 계약 enum에 맞춰 null)", async () => {
    const args = {
      operation: "check", role: "review", runtime: "codex", risk: "high",
      requested: { provider: "example", model: "example-large", effort: "high", mode: "standard" },
    };
    const direct = resolveModelSelection({ policy, role: args.role, requested: args.requested, runtimeCapabilities: CAPS });
    assert.equal(direct.status, "ALLOW");
    const sc = (await callTool(args)).structuredContent;
    assert.equal(sc.decision.status, "ALLOW");
    assert.equal(sc.decision.code, null);
    assert.deepEqual(sc.selection, direct.resolved);
  });

  test("check 거부: 효과(effort) OFF 조합은 EFFORT_DISABLED", async () => {
    const args = {
      operation: "check", role: "review", runtime: "codex", risk: "high",
      requested: { provider: "example", model: "example-large", effort: "low", mode: "standard" },
    };
    const direct = resolveModelSelection({ policy, role: args.role, requested: args.requested, runtimeCapabilities: CAPS });
    const sc = (await callTool(args)).structuredContent;
    assert.equal(direct.code, "EFFORT_DISABLED");
    assert.equal(sc.decision.code, direct.code);
    assert.equal(sc.selection, null);
  });

  test("check 거부: 서버 능력 표에 없으면 RUNTIME_UNSUPPORTED (fail-closed)", async () => {
    const bare = createHttpServer({ env, runtimeCapabilities: {} });
    await new Promise(resolve => bare.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${bare.address().port}/mcp`;
      const res = await fetch(url, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0", id: 3, method: "tools/call",
          params: {
            name: "model_policy",
            arguments: {
              operation: "check", role: "review", runtime: "codex", risk: "high",
              requested: { provider: "example", model: "example-large", effort: "high", mode: "standard" },
            },
          },
        }),
      });
      const body = await res.json();
      assert.equal(body.result.structuredContent.decision.code, "RUNTIME_UNSUPPORTED");
    } finally {
      await new Promise(resolve => bare.close(resolve));
    }
  });

  test("정책 파일이 없으면 POLICY_MISSING이고 응답에 로컬 경로가 없다", async () => {
    const empty = { HOME: path.join(sandbox, "home2"), XDG_CONFIG_HOME: path.join(sandbox, "xdg-empty") };
    const srv = createHttpServer({ env: empty, runtimeCapabilities: CAPS });
    await new Promise(resolve => srv.listen(0, "127.0.0.1", resolve));
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/mcp`, {
        method: "POST",
        headers: mcpHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0", id: 4, method: "tools/call",
          params: { name: "model_policy", arguments: { operation: "default", role: "review", runtime: "codex", risk: "high" } },
        }),
      });
      const text = await res.text();
      assert.ok(text.includes("POLICY_MISSING"));
      assert.ok(!text.includes(sandbox), "응답에 로컬 경로가 노출되었다");
    } finally {
      await new Promise(resolve => srv.close(resolve));
    }
  });
});

describe("(c) 잘못된 입력은 isError", () => {
  const base = { operation: "default", role: "review", runtime: "codex", risk: "high" };
  const bad = [
    ["role 누락", (({ role, ...rest }) => rest)(base)],
    ["runtime 와일드카드", { ...base, runtime: "*" }],
    ["risk 허용 밖 값", { ...base, risk: "critical" }],
    ["알 수 없는 키(경로 주입 시도)", { ...base, policy_path: "/etc/passwd" }],
    ["check인데 requested 없음", { ...base, operation: "check" }],
    ["effort 허용 밖 값", { ...base, operation: "check", requested: { provider: "example", model: "example-large", effort: "ultra", mode: "standard" } }],
  ];
  for (const [label, args] of bad) {
    test(label, async () => {
      const result = await callTool(args);
      assert.equal(result.isError, true);
      assert.ok(!JSON.stringify(result).includes("/etc/passwd"), "오류 응답이 입력 값을 되돌려 썼다");
    });
  }
});

describe("(d) 경계 검사", () => {
  test("server/ 밖 파일이 server/를 import하면 위반으로 잡는다", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "rh-boundary-"));
    try {
      fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
      fs.mkdirSync(path.join(root, "server", "src"), { recursive: true });
      fs.writeFileSync(path.join(root, "scripts", "bad.mjs"), 'import { x } from "../server/src/app.mjs";\n');
      fs.writeFileSync(path.join(root, "scripts", "dyn.mjs"), 'const m = await import("../server/src/http.mjs");\n');
      fs.writeFileSync(path.join(root, "server", "src", "ok.mjs"), 'import "../../scripts/lib/x.mjs";\n');
      const violations = checkServerBoundary({ root });
      const files = violations.map(v => v.file).sort();
      assert.deepEqual(files, [path.join("scripts", "bad.mjs"), path.join("scripts", "dyn.mjs")]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("저장소 실제 코드는 위반이 없다", () => {
    assert.deepEqual(checkServerBoundary({ root: repoRoot }), []);
  });
});

describe("(e) Origin 검사 (허용 목록 밖 Origin은 403)", () => {
  const ALLOWED = "https://allowed.example";
  let originServer;
  let originPort;

  // fetch는 Origin 헤더를 바꿀 수 없을 수 있으므로 node:http로 직접 보낸다.
  function postWithOrigin(origin) {
    const headers = { ...mcpHeaders };
    if (origin !== undefined) headers.Origin = origin;
    return new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port: originPort, path: "/mcp", method: "POST", headers }, res => {
        let text = "";
        res.on("data", chunk => { text += chunk; });
        res.on("end", () => resolve({ status: res.statusCode, text }));
      });
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }));
    });
  }

  before(async () => {
    originServer = createHttpServer({ env, runtimeCapabilities: CAPS, allowedOrigins: [ALLOWED] });
    await new Promise(resolve => originServer.listen(0, "127.0.0.1", resolve));
    originPort = originServer.address().port;
  });

  after(async () => {
    await new Promise(resolve => originServer.close(resolve));
  });

  test("허용 목록에 없는 Origin이면 403", async () => {
    const out = await postWithOrigin("https://evil.example");
    assert.equal(out.status, 403);
    assert.equal(JSON.parse(out.text).error.code, -32000);
  });

  test("Origin 헤더가 없으면 기존처럼 정상 응답한다", async () => {
    const out = await postWithOrigin(undefined);
    assert.equal(out.status, 200);
    assert.ok(JSON.parse(out.text).result.tools);
  });

  test("allowedOrigins에 있는 Origin이면 통과한다", async () => {
    const out = await postWithOrigin(ALLOWED);
    assert.equal(out.status, 200);
    assert.ok(JSON.parse(out.text).result.tools);
  });
});
