#!/usr/bin/env node
// RPL-541: 외부 전송 검사(scripts/lib/auto-review-outbound.mjs) 테스트. 오프라인이다. 네트워크·실제 키·유료 호출을 하지 않는다.
// 가짜 비밀값은 소스에 완성된 형태로 두지 않고 조각을 이어 만든다. 실패 메시지에도 값은 나오지 않아야 한다.
// 형태별 표(차단 표·통과 표)를 데이터로 두고 반복 실행한다. 차단 표는 "놓치면 실패", 통과 표는 "막으면 실패"다.
import assert from "node:assert/strict";
import { checkOutbound, outboundReason } from "./lib/auto-review-outbound.mjs";
import { buildReviewRequest } from "./lib/auto-review-request.mjs";
import { API_URL, OAUTH_URL, runAutoReviewCi } from "./auto-review-ci.mjs";

// ---- 가짜 값(조각 이어 붙이기). 실제 자격 증명이 아니다. V 는 형태만 맞는 예시 값이다. ----
const V = ["Qz7Lm3Vb9", "Xk2Hd5P"].join("");
const ALNUM36 = ["Qz7Lm3Vb9Xk2Hd5P", "qW8rT4yN6uJ1cA0sXY", "abcd"].join("");
const F = {
  aws: ["AKIA", "QZ7LM3VB9XK2HD5P"].join(""),
  ghp: ["ghp", "_", "Qz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0s"].join(""),
  sk: ["sk", "-ant-api03-", "Qz7Lm3Vb9Xk2Hd5PqW8rT"].join(""),
  slack: ["xox", "b-", "1234567890", "-Qz7Lm3Vb9Xk"].join(""),
  google: ["AI", "za", "SyQz7Lm3Vb9Xk2Hd5PqW8rT4yN6uJ1cA0sXY"].join(""),
  jwt: ["eyJ", "hbGciOiJIUzI1NiJ9", ".", "eyJzdWIiOiJRejdMbTNWYjkifQ", ".", "Qz7Lm3Vb9Xk2Hd5PqW8"].join(""),
  pem: ["-----BEGIN RSA ", "PRIVATE KEY-----"].join("") + "\nMIIEow" + V + "\n-----END RSA PRIVATE KEY-----",
  url: ["postgres", "://", "dbuser", ":", V, "@db.internal"].join(""),
  authHeader: ["authorization", ": ", V, "1"].join(""),
};

// ---- 차단 표: 각 항목은 외부 전송 전에 막혀야 한다. patch 는 diff 줄이다. ----
const BLOCK_ROWS = [
  // M1 추출: 접두사·형식
  { name: "M1 diff 삭제 접두사 + 설정 대입", patch: `- DB_PASSWORD=${V}` },
  { name: "M1 diff 삭제 접두사 + YAML 키", patch: `- password: ${V}` },
  { name: "M1 Dockerfile ENV 대입", patch: `ENV DB_PASSWORD=${V}` },
  { name: "M1 Dockerfile ENV 공백 구분", patch: `ENV DB_PASSWORD ${V}` },
  { name: "M1 Dockerfile ARG 대입", patch: `ARG DB_PASSWORD=${V}` },
  { name: "M1 주석 처리된 대입", patch: `#DB_PASSWORD=${V}` },
  { name: "M1 값 뒤 주석", patch: `DB_PASSWORD=${V} # prod` },
  { name: "M1 CRLF 줄 끝", patch: `+DB_PASSWORD=${V}\r\n+other=1` },
  { name: "M1 정렬 공백 40칸", patch: `+password${" ".repeat(40)}= "${V}"` },
  { name: "M1 Go 대입 :=", patch: `+password := "${V}"` },
  { name: "M1 PHP 화살표", patch: `+"password" => "${V}"` },
  { name: "M1 타입 주석이 있는 대입", patch: `+const password: string = "${V}";` },
  { name: "M1 k8s name 다음 value", patch: `+- name: DB_PASSWORD\n+  value: "${V}"` },
  { name: "M1 HCL variable 안 default", patch: `+variable "db_password" {\n+  default = "${V}"\n+}` },
  { name: "M1 YAML 키 다음 줄 값", patch: `+password:\n+  ${V}` },
  { name: "M1 || 기본값", patch: `+const p = process.env.DB_PASSWORD || "${V}";` },
  { name: "M1 ?? 기본값", patch: `+const p = process.env.DB_PASSWORD ?? "${V}";` },
  { name: "M1 셸 기본값 :-", patch: `+password=\${DB_PASSWORD:-${V}}` },
  { name: "M1 셸 기본값 :", patch: `+\${DB_PASSWORD:${V}}` },
  { name: "M1 XML 태그 값", patch: `+<password>${V}</password>` },
  // M2 판정: 형태별 값
  { name: "M2 $$ 가 든 실제 값(따옴표)", patch: `+password = "Pa$$w0rd2024xyz"` },
  { name: "M2 $$ 가 든 실제 값(따옴표 없음)", patch: `+password=Pa$$w0rd2024xyz` },
  { name: "M2 느낌표 특수문자 값", patch: `+password = "MyTestDb2024!x"` },
  { name: "M2 예시 단어가 단어 일부인 값", patch: `+password = "Latest9Prod2024"` },
  { name: "M2 예시 단어가 단어 일부인 값(examplevalue)", patch: `+token = "examplevalue2024abc"` },
  { name: "M2 대문자·숫자만 긴 값", patch: `+token = "A1B2C3D4E5F6G7H8"` },
  { name: "M2 대문자·숫자만 긴 값(따옴표 없음)", patch: `+password: A1B2C3D4E5F6G7H8` },
  { name: "M2 점 형태 값(따옴표)", patch: `+password = "SG.abc123.def456"` },
  { name: "M2 숫자 없는 긴 혼합 대소문자 값", patch: `+password = "CorrectHorseBatteryStaple"` },
  { name: "M2 다른 종류 따옴표가 든 값", patch: `+password = "ab'${V}"` },
  // M3 형식 규칙
  { name: "M3 npm 토큰", patch: `+//registry.npmjs.org/:_authToken=npm_${ALNUM36}` },
  { name: "M3 npm 토큰 형식(단독)", patch: `+x = "npm_${ALNUM36}"` },
  { name: "M3 _authToken 실제 값", patch: `+_authToken=${V}` },
  { name: "M3 Slack 웹훅 주소", patch: `+https://hooks.slack.com/services/T0FAKE0001/B0FAKE0002/${V}` },
  { name: "M3 base64 개인키 머리", patch: `+data: LS0tLS1CRUdJTi${V}` },
  { name: "M3 dockerconfigjson 실제 값", patch: `+".dockerconfigjson": "${V}${V}"` },
  { name: "M3 auth 실제 값", patch: `+"auth": "${V}"` },
  { name: "M3 GitLab 토큰", patch: `+x = "glpat-${V}Qz7Lm"` },
  { name: "M3 Stripe 실서비스 키", patch: `+x = "sk_live_${V}Qz7"` },
  { name: "M3 Stripe 제한 키", patch: `+x = "rk_live_${V}Qz7"` },
  { name: "M3 Google OAuth 비밀", patch: `+x = "GOCSPX-${V}Qz7Lm3"` },
  { name: "M3 Slack 앱 토큰", patch: `+x = "xapp-1-A0FAKE0001-${V}Qz7"` },
  { name: "M3 Azure 저장소 계정 키", patch: `+AccountKey=${V}Qz7Lm3Vb9Xk==` },
  { name: "M3 접속 URL 사용자 이름 없음", patch: `+url = "https://:${V}@git.example.test/repo.git"` },
  { name: "M3 접속 URL 비밀번호 참조가 아님", patch: `+url = "postgres://user:${V}@db.internal"` },
  // M4 경로
  { name: "M4 .envrc 경로", path: ".envrc", patch: "+x=1" },
  { name: "M4 *.env 경로", path: "config/prod.env", patch: "+x=1" },
  { name: "M4 .npmrc 경로", path: ".npmrc", patch: "+x=1" },
  { name: "M4 .netrc 경로", path: "home/.netrc", patch: "+x=1" },
  { name: "M4 .pgpass 경로", path: ".pgpass", patch: "+x=1" },
  { name: "M4 kubeconfig 접미사 경로", path: "deploy/kubeconfig.yaml", patch: "+x=1" },
  { name: "M4 .kube/config 경로", path: "ops/.kube/config", patch: "+x=1" },
  { name: "M4 .docker/config.json 경로", path: "ci/.docker/config.json", patch: "+x=1" },
  { name: "M4 service-account 경로", path: "k8s/service-account-prod.json", patch: "+x=1" },
  { name: "M4 *.keystore 경로", path: "android/app.keystore", patch: "+x=1" },
  { name: "M4 *.ppk 경로", path: "keys/deploy.ppk", patch: "+x=1" },
  { name: "M4 settings.local.json 경로", path: "tools/settings.local.json", patch: "+x=1" },
  { name: "M4 이름 바꾸기 전 경로(rename from)", path: "notes.md", patch: "diff --git a/.env b/notes.md\nrename from .env\nrename to notes.md\n+x=1" },
  { name: "M4 경로 문자열에 형식 비밀값", path: `docs/${F.ghp}.md`, patch: "+x=1" },
  // m3 보이지 않는 문자
  { name: "m3 보이지 않는 문자가 키 가운데 든 대입", patch: `+pass\u200Bword: "${V}"` },
  // 기존 차단 항목(회귀 방지)
  { name: "기존 개인키 블록", patch: `+${F.pem}` },
  { name: "기존 서비스 토큰 sk-", patch: `+const x = "${F.sk}";` },
  { name: "기존 Authorization 값", patch: `+${F.authHeader}` },
  { name: "기존 자격 증명 URL", patch: `+url=${F.url}` },
  { name: "기존 YAML 비밀번호", patch: `+  password: "${V}"` },
  { name: "기존 JSON api_key", patch: `+  "api_key": "${V}"` },
  { name: "기존 .env 대입", patch: `+DB_PASSWORD=${V}` },
  { name: "기존 properties 대입", patch: `+db.password=${V}` },
  { name: "기존 HCL 대입", patch: `+password = "${V}"` },
  { name: "기존 삭제 줄 토큰", patch: `-const k = "${F.ghp}";` },
];

// ---- 통과 표: 막으면 안 되는 것(오탐 방지). 형식 규칙(가)은 이 표와 무관하게 항상 적용된다. ----
const PASS_ROWS = [
  { name: "m1 임의 참조 점 경로(대괄호)", patch: "+password = random_password.db[0].result" },
  { name: "m1 Terraform 변수 참조", patch: "+password = var.db_password" },
  { name: "m1 Terraform data 참조", patch: "+password = data.x.y.secret_string" },
  { name: "m1 secretName 키(Name 접미사)", patch: "+secretName: platform-tls-2024" },
  { name: "m1 ARN 키(_ARN 접미사)", patch: "+SECRET_ARN: arn:aws:secretsmanager:us-east-1:123456789012:secret:db-2024" },
  { name: "m1 URL 키(_url 접미사)", patch: '+token_url: "https://auth.example.test/token?v=2024"' },
  { name: "m1 secretKeyRef 의 key 값", patch: "+secretKeyRef:\n+  name: platform-secrets\n+  key: db-password-2024" },
  { name: "m1 secrets 참조", patch: "+token = secrets.X" },
  { name: "m1 숫자만 있는 tokenCount", patch: "+tokenCount: 4096" },
  { name: "m1 타입 선언 token", patch: "+token: string;" },
  { name: "m1 함수 호출", patch: "+const t = getToken(req);" },
  { name: "m1 SHA 다이제스트(키에 sha 포함)", patch: `+token_sha256: "${["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join("")}"` },
  { name: "m1 sha256 다이제스트 키", patch: `+sha256: ${["9f86d081884c7d659a2feaa0c55ad015", "a3bf4f1b2b0b822cd15d6c15b0f00a08"].join("")}` },
  { name: "m1 id-token 권한 값", patch: "+permissions:\n+  id-token: write" },
  { name: "m1 password_file 키(_file 접미사)", patch: "+password_file: /run/secrets/db_2024" },
  { name: "m1 secrets 표현식", patch: "+password: ${{ secrets.DB_PASSWORD }}" },
  { name: "m1 빈 값", patch: '+password: ""' },
  { name: "m1 placeholder 꺾쇠", patch: "+password: <placeholder-value-123>" },
  { name: "m1 예시 단어(구분자로 나뉜 단어)", patch: "+API_KEY=example-key-123456" },
  { name: "m1 예시 단어 your", patch: '+token: "your-token-here-12"' },
  { name: "m1 예시 문장(공백 포함)", patch: '+password: "Enter your password here"' },
  { name: "m1 셸 참조 $VAR", patch: "+password: $DB_PASSWORD" },
  { name: "m1 따옴표 안 셸 참조", patch: '+password: "${DB_PASSWORD}"' },
  { name: "m1 HCL 참조 %…%", patch: "+token: %TOKEN%" },
  { name: "m1 템플릿 참조 {{…}}", patch: "+token: {{ .Values.token }}" },
  { name: "m1 환경 변수 이름형(밑줄 있음, 따옴표 없음)", patch: "+password: DB_PASSWORD_2024" },
  { name: "m1 환경 변수 참조 process.env", patch: "+password = process.env.DB_PASSWORD" },
  { name: "m1 ENV 키만 있고 값 없음", patch: "+ENV DB_PASSWORD" },
  { name: "m1 공개 인증서 블록", patch: `+-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUA${V}\n-----END CERTIFICATE-----` },
  { name: "m1 sk- 가 단어 중간에 든 식별자", patch: "+const label = 'risk-management-tool-2024abc';" },
];

const TEXT_BLOCK_ROWS = [
  { name: "목적 본문의 형식 비밀값", texts: [{ label: "PR 본문", text: `설명\n${F.sk}` }] },
  { name: "목적 제목의 비밀번호 할당", texts: [{ label: "PR 제목", text: `password: ${V}` }] },
];
const TEXT_PASS_ROWS = [
  { name: "목적 본문의 일반 설명", texts: [{ label: "PR 본문", text: "비밀번호 재설정 흐름을 고침. token: string 타입 정리." }] },
];

const rowResult = (row) =>
  checkOutbound({ files: [{ path: row.path ?? "src/a.mjs", patch: row.patch ?? "+x = 1" }], texts: row.texts ?? [] });

let failures = 0;
let missedBlock = 0;
let falseBlock = 0;
const missedNames = [];
const falseNames = [];
function table(title, rows, expectBlock) {
  for (const row of rows) {
    const r = rowResult(row);
    const ok = expectBlock ? r.ok === false : r.ok === true;
    if (!ok) {
      failures += 1;
      if (expectBlock) {
        missedBlock += 1;
        missedNames.push(row.name);
      } else {
        falseBlock += 1;
        falseNames.push(row.name);
      }
    }
  }
  console.log(`${title}: ${rows.length}개`);
}

table("차단 표", [...BLOCK_ROWS, ...TEXT_BLOCK_ROWS.map((r) => ({ ...r, patch: "+x = 1" }))], true);
table("통과 표", [...PASS_ROWS, ...TEXT_PASS_ROWS.map((r) => ({ ...r, patch: "+x = 1" }))], false);
console.log(`놓친 차단 ${missedBlock}건${missedNames.length ? `: ${missedNames.join(" | ")}` : ""}`);
console.log(`오탐 차단 ${falseBlock}건${falseNames.length ? `: ${falseNames.join(" | ")}` : ""}`);

// ---- 대표 판정: 기존 계약(판정 불가·사유·목적·CI 0회) ----
let checks = 0;
async function check(name, fn) {
  try {
    await fn();
    checks += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${String(e?.message ?? e).split("\n")[0]}`);
  }
}

await check("(다) 비공개 자료 경로(기존): 내용과 무관하게 막는다", () => {
  for (const path of [".env", "config/.env.production", "certs/server.pem", "certs/server.key", "certs/a.p12", "certs/a.pfx", "certs/a.jks", "infra/prod.tfvars", "infra/terraform.tfstate.backup", "profiles/local/settings.json", "config/credentials.json", "home/id_rsa"]) {
    const r = checkOutbound({ files: [{ path, patch: "+x = 1" }], texts: [] });
    assert.equal(r.ok, false, path);
    assert.equal(r.kind, "비공개 자료 파일");
  }
});
await check(".env.example·.env.sample·.env.template 은 경로만 허용, 내용은 검사", () => {
  for (const path of [".env.example", ".env.sample", ".env.template"]) {
    assert.deepEqual(checkOutbound({ files: [{ path, patch: "+DB_PASSWORD=changeme" }], texts: [] }), { ok: true }, path);
    assert.equal(checkOutbound({ files: [{ path, patch: `+DB_PASSWORD=${V}` }], texts: [] }).ok, false, path);
  }
});
await check("비슷한 이름의 일반 파일은 막지 않는다", () => {
  assert.deepEqual(checkOutbound({ files: [{ path: "src/token-utils.mjs", patch: "+export const a = 1;" }], texts: [] }), { ok: true });
  assert.deepEqual(checkOutbound({ files: [{ path: "docs/credentials-guide.md", patch: "+# guide" }], texts: [] }), { ok: true });
});
await check("판정 불가: 입력 형식이 이상하면 ok:false, kind 판정 불가", () => {
  const bad = [undefined, null, {}, { files: "x", texts: [] }, { files: [], texts: undefined }, { files: [{ path: "a.mjs" }], texts: [] }, { files: [{ path: 3, patch: "+x" }], texts: [] }, { files: [], texts: [{ label: "PR 제목" }] }, { files: [], texts: [null] }];
  for (const input of bad) {
    const r = checkOutbound(input);
    assert.equal(r.ok, false);
    assert.equal(r.kind, "판정 불가");
  }
});
await check("판정 불가: 검사 중 예외(getter 가 던짐)도 ok:false", () => {
  const evil = {};
  Object.defineProperty(evil, "path", { get() { throw new Error("boom"); }, enumerable: true });
  const r = checkOutbound({ files: [evil], texts: [] });
  assert.equal(r.ok, false);
  assert.equal(r.kind, "판정 불가");
});
await check("빈 입력은 통과한다", () => {
  assert.deepEqual(checkOutbound({ files: [], texts: [] }), { ok: true });
});
await check("사유 문구: 값·길이·줄 내용이 없고 경로가 정리된다", () => {
  const dirty = `path\u0007${F.sk}/x`;
  const r = checkOutbound({ files: [{ path: dirty, patch: `+${F.sk}` }], texts: [] });
  const reason = outboundReason(r);
  assert.ok(reason.startsWith("외부 전송 차단: 서비스 토큰·키 의심("), reason);
  assert.ok(!reason.includes(V) && !reason.includes(F.sk), "사유에 값이 나왔다");
  assert.ok(!/[\u0000-\u001F]/.test(reason), "제어 문자가 남았다");
});

const HEAD = "a".repeat(40);
const baseReq = (over = {}) => ({ pr: 541, headSha: HEAD, files: [{ path: "src/a.mjs", patch: "+x = 1" }], model: "review-model-fake", effort: "high", maxInputBytes: 100000, maxTokens: 2000, ...over });

await check("buildReviewRequest: 패치의 비밀값이면 blocked, 사유에 값이 없다", () => {
  const r = buildReviewRequest(baseReq({ files: [{ path: "src/a.mjs", patch: `+k = "${F.ghp}"` }] }));
  assert.equal(r.blocked, true);
  assert.ok(r.reason.startsWith("외부 전송 차단"), r.reason);
  assert.ok(!r.reason.includes(F.ghp));
  assert.notEqual(r.overLimit, true);
});
await check("buildReviewRequest: 목적(제목·본문)의 비밀값이면 blocked", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: `본문 ${F.aws}`, truncated: false } }));
  assert.equal(r.blocked, true);
  assert.ok(!r.reason.includes(F.aws));
});
await check("buildReviewRequest: 안전한 입력은 요청을 만든다", () => {
  const r = buildReviewRequest(baseReq({ purpose: { title: "제목", body: "본문", truncated: false } }));
  assert.equal(r.blocked, false);
  assert.ok(r.request.messages[0].content.includes("제목"));
});
await check("CI: 막힌 요청은 인증 교환과 Messages 호출 0회로 끝난다", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    throw new Error("호출되면 안 됨");
  };
  const patch = `+const k = "${F.sk}";`;
  const git = (args) => (args.includes("--name-only") ? "src/a.mjs\0" : args.includes("merge-base") ? "" : patch);
  const env = {
    ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?api-version=2.0",
    ACTIONS_ID_TOKEN_REQUEST_TOKEN: "REQ-FAKE-0001",
    ANTHROPIC_FEDERATION_RULE_ID: "fdrl_FAKE",
    ANTHROPIC_ORGANIZATION_ID: "org-FAKE",
    AI_REVIEW_MODEL: "claude-test-model",
  };
  const r = await runAutoReviewCi({ repo: "ranikun-labs/oh-my-ai", pr: 541, headSha: HEAD, baseSha: "b".repeat(40), env, fetchImpl, git });
  assert.equal(calls.filter((c) => c.url === API_URL || c.url === OAUTH_URL).length, 0);
  assert.equal(calls.length, 0);
  assert.equal(r.status, "BLOCKED");
  assert.ok(String(r.reason).startsWith("외부 전송 차단"), String(r.reason));
  assert.ok(!JSON.stringify(r).includes(F.sk));
});

// ---- 큰 입력: 정상 종료 ----
await check("큰 입력: 200KB 한 줄·여러 줄·같은 키워드 반복에도 정상 종료", () => {
  const big = [
    "token".repeat(40000),
    "a".repeat(200000),
    "x://".repeat(50000),
    "authorization:".repeat(15000),
    "password=" + "b".repeat(190000),
    ("password = \"" + V + "\"\n").repeat(3000),
    "password\n".repeat(30000),
    ("token: ").repeat(30000),
  ];
  for (const text of big) {
    const r = checkOutbound({ files: [{ path: "a.mjs", patch: text }], texts: [] });
    assert.equal(typeof r.ok, "boolean");
  }
  assert.equal(checkOutbound({ files: [{ path: "a.mjs", patch: "a".repeat(200000) }], texts: [] }).ok, true);
});

console.log(`\n대표 판정 ${checks}개 통과`);
if (failures > 0) {
  console.log(`\n${failures}개 실패(차단 놓침 ${missedBlock}, 오탐 ${falseBlock}, 그 밖 대표 판정 실패 포함)`);
  process.exit(1);
}
console.log("\n외부 전송 검사 시험 모두 통과");
