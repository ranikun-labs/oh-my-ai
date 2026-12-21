#!/usr/bin/env node
// RPL-506 A단계: knowledge_init 순수 계약 테스트. 네트워크·토큰 없음.
// 1) 해시 결정성(순서·note 무관), 2) 브랜치명 형식·길이·결정성, 3) 입력 검증 거부, 4) 경로 안전성,
// 5) 응답 변환(content 제거·해시·길이·고정 코드), 6) 계약 파일 구조, 7) 순수성(정적 검사).
// 스키마 양성·음성 검사는 server/test/beta-knowledge-init-dry-run.test.mjs가 한다(scripts/는 server/를 import하지 않는다).
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ACTION_KINDS, BRANCH_PREFIX, COVERAGE_STATES, SOURCE_KINDS,
  computePlanHash, initBranchName, isSafeRelPath, planToResponse, validateInitInput,
} from "./lib/knowledge-init-contract.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SHA = "3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c";
const SHA_OTHER = "a".repeat(40);
const sha256 = s => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const ALLOWED = ["shared-ai-architecture", "docs-two"];

const baseActions = () => [
  { kind: "exists", path: ".", note: "정본: 현재 위치 유지" },
  { kind: "create", path: "adr/README.md", note: "adr 칸 신설", content: "# ADR\n" },
  { kind: "exists", path: "decisions/", note: "decisions 칸: 기존 폴더 사용" },
  { kind: "manual", path: "README.md", note: "첫 줄 추가 필요" },
];

test("해시 결정성: 행 순서와 note 문구가 달라도 같은 계획은 같은 해시", () => {
  const a = baseActions();
  const reordered = [...a].reverse().map(x => ({ ...x, note: `${x.note} (문구 변경)` }));
  assert.equal(computePlanHash(a), computePlanHash(reordered));
});

test("해시 민감도: 경로·종류·본문 해시가 바뀌면 해시도 바뀐다", () => {
  const h0 = computePlanHash(baseActions().map(({ content, ...r }) => (content ? { ...r, content_sha256: sha256(content) } : r)));
  const changedBody = baseActions().map(a => (a.kind === "create" ? { ...a, content: "# ADR 다름\n" } : a));
  const h1 = computePlanHash(changedBody.map(({ content, ...r }) => (content ? { ...r, content_sha256: sha256(content) } : r)));
  assert.notEqual(h0, h1);
  assert.throws(() => computePlanHash([{ kind: "exists", path: "x" }, { kind: "exists", path: "x" }]), /duplicate path/);
  assert.throws(() => computePlanHash([{ kind: "delete", path: "x" }]), /invalid action kind/);
  assert.throws(() => computePlanHash([{ kind: "exists", path: "../x" }]), /unsafe path/);
});

test("브랜치명: 형식 knowledge-init/<sha7>-<hash12>, 35자, 같은 입력이면 같은 이름", () => {
  const hash = computePlanHash(baseActions().map(({ content, ...r }) => (content ? { ...r, content_sha256: sha256(content) } : r)));
  const name = initBranchName(SHA, hash);
  assert.equal(name, `${BRANCH_PREFIX}3f9a1c2-${hash.slice(0, 12)}`);
  assert.equal(name.length, 35);
  assert.match(name, /^knowledge-init\/[a-z0-9-]+$/);
  assert.equal(initBranchName(SHA, hash), name);
  assert.notEqual(initBranchName(SHA_OTHER, hash), name);
});

test("브랜치명: 대문자·짧은 SHA·비 hex·짧은 해시는 던진다", () => {
  const hash = "b".repeat(64);
  assert.throws(() => initBranchName(SHA.toUpperCase(), hash), /source_revision/);
  assert.throws(() => initBranchName(SHA.slice(0, 39), hash), /source_revision/);
  assert.throws(() => initBranchName(SHA, "G".repeat(12)), /plan_hash/);
  assert.throws(() => initBranchName(SHA, "abc"), /plan_hash/);
  assert.throws(() => initBranchName(SHA, undefined), /plan_hash/);
});

test("경로 안전성: 절대·.. · 빈 세그먼트·역슬래시·드라이브 문자는 거부, 루트와 폴더 표기는 허용", () => {
  for (const ok of [".", "docs/", "adr/README.md", "decisions/x.md"]) assert.equal(isSafeRelPath(ok), true, ok);
  for (const bad of ["", "/etc/passwd", "../x", "a/../b", "a//b", "a/./b", "a\\b", "C:/x", "a\0b", "x".repeat(301), undefined]) {
    assert.equal(isSafeRelPath(bad), false, String(bad));
  }
});

test("입력 검증: repo 하나만 허용하고 추가 키·허용 목록 밖·형식 위반을 거부한다", () => {
  assert.deepEqual(validateInitInput({ repo: "shared-ai-architecture" }, { allowedRepoIds: ALLOWED }), []);
  for (const key of ["base", "ref", "branch", "path", "root", "offline"]) {
    const errs = validateInitInput({ repo: "docs-two", [key]: "x" }, { allowedRepoIds: ALLOWED });
    assert.deepEqual(errs, ["input.unknown_field"], key);
  }
  assert.deepEqual(validateInitInput({ repo: "other-repo" }, { allowedRepoIds: ALLOWED }), ["input.repo: not_allowed"]);
  assert.deepEqual(validateInitInput({ repo: "Bad_Repo" }, { allowedRepoIds: ALLOWED }), ["input.repo: pattern"]);
  assert.deepEqual(validateInitInput({ repo: "" }, { allowedRepoIds: ALLOWED }), ["input.repo: pattern"]);
  assert.deepEqual(validateInitInput({}, { allowedRepoIds: ALLOWED }), ["input.repo: required"]);
  assert.deepEqual(validateInitInput({ repo: 7 }, { allowedRepoIds: ALLOWED }), ["input.repo: type"]);
  assert.deepEqual(validateInitInput([], { allowedRepoIds: ALLOWED }), ["input: object_required"]);
  assert.deepEqual(validateInitInput({ repo: "docs-two" }, { allowedRepoIds: "docs-two" }), ["input.allowlist: invalid"]);
  // 오류 문구에 입력 값이 들어가지 않는다.
  const leak = validateInitInput({ repo: "SECRET-VALUE!" }, { allowedRepoIds: ALLOWED }).join(" ");
  assert.equal(leak.includes("SECRET"), false);
});

test("응답 변환: create는 content 대신 해시·길이만, 나머지는 content 없음, 고정 코드", () => {
  const plan = {
    actions: baseActions(),
    errors: ["not a directory: /abs/secret/path"],
    warnings: ["not a git work tree: skip"],
  };
  const res = planToResponse({ ...plan, errors: [] }, { repo: "docs-two", sourceKind: "git", sourceRevision: SHA, manifest: { errors: [] } });
  const json = JSON.stringify(res);
  assert.equal(json.includes("# ADR"), false, "본문이 응답에 남으면 안 된다");
  const create = res.actions.find(a => a.kind === "create");
  assert.equal(create.content_sha256, sha256("# ADR\n"));
  assert.equal(create.content_bytes, Buffer.byteLength("# ADR\n"));
  assert.equal("content" in create, false);
  assert.deepEqual(res.counts, { create: 1, exists: 2, manual: 1 });
  assert.equal(res.coverage.state, "ok");
  assert.equal(res.coverage.verified, true);
  assert.equal(res.plan_hash, computePlanHash(res.actions));
  assert.equal(res.source.kind, "git");

  const bad = planToResponse(plan, { repo: "docs-two", sourceKind: "git", sourceRevision: SHA, manifest: null });
  assert.deepEqual(bad.errors, ["root_not_directory"]);
  assert.equal(bad.coverage.state, "structure_error");
  assert.equal(bad.coverage.verified, false);
  assert.equal(JSON.stringify(bad).includes("/abs/secret/path"), false, "원문 경로가 응답에 남으면 안 된다");
  assert.deepEqual(bad.warnings, ["plan_warning"]);
});

test("F1: 매니페스트 구조 오류가 있으면 structure_error, verified false, manifest_sha null, 검사 결과 없으면 던진다", () => {
  const opts = { repo: "docs-two", sourceKind: "git", sourceRevision: SHA };
  const plan = { actions: [{ kind: "exists", path: ".", note: "x" }], errors: [], warnings: [] };
  const broken = planToResponse(plan, { ...opts, manifest: { errors: ["duplicate id \"ADR-0001\": docs/adr/a.md, docs/decisions/b.md"] } });
  assert.equal(broken.coverage.state, "structure_error");
  assert.equal(broken.coverage.verified, false);
  assert.equal(broken.coverage.manifest_sha, null);
  assert.deepEqual(broken.errors, ["manifest_structure_error"]);
  assert.equal(JSON.stringify(broken).includes("ADR-0001"), false, "구조 오류 원문이 응답에 남으면 안 된다");

  const clean = planToResponse(plan, { ...opts, manifest: { errors: [] } });
  assert.equal(clean.coverage.state, "ok");
  assert.equal(clean.coverage.verified, true);
  assert.equal(clean.coverage.manifest_sha, null, "매니페스트 파일 해시를 확인하지 않았으므로 채우지 않는다");

  assert.throws(() => planToResponse(plan, opts), /manifest check result required/, "검사 결과 없이 검증 성공을 만들면 안 된다");
  assert.throws(() => planToResponse(plan, { ...opts, manifest: { errors: "x" } }), /must be an array/);
});

test("응답 변환 거부: 잘못된 SHA·kind·repo·exists에 본문·create에 본문 없음", () => {
  const ok = { actions: [{ kind: "exists", path: ".", note: "x" }], errors: [], warnings: [] };
  const opts = { repo: "docs-two", sourceKind: "git", sourceRevision: SHA };
  assert.throws(() => planToResponse(ok, { ...opts, sourceRevision: "short" }), /source_revision/);
  assert.throws(() => planToResponse(ok, { ...opts, sourceKind: "builtin" }), /source kind/);
  assert.throws(() => planToResponse(ok, { ...opts, repo: "Bad Repo" }), /repo/);
  assert.throws(() => planToResponse({ actions: [{ kind: "create", path: "a.md", note: "n" }], errors: [], warnings: [] }, opts), /needs content/);
  assert.throws(() => planToResponse({ actions: [{ kind: "exists", path: "a.md", note: "n", content: "x" }], errors: [], warnings: [] }, opts), /only create/);
});

test("계약 상수: 종류·상태·source.kind 목록이 설계와 같다", () => {
  assert.deepEqual([...ACTION_KINDS], ["create", "exists", "manual"]);
  assert.deepEqual([...SOURCE_KINDS], ["git"]);
  assert.deepEqual([...COVERAGE_STATES], ["ok", "manifest_missing", "drift", "structure_error", "unreachable"]);
});

test("계약 파일 구조: 본문 필드 없음, source.kind enum이 SOURCE_KINDS와 같다", () => {
  const contract = JSON.parse(fs.readFileSync(path.join(repoRoot, "contracts", "knowledge-init-plan.schema.json"), "utf8"));
  assert.equal(contract.tool_name, "knowledge_init");
  assert.deepEqual(contract.output.properties.source.properties.kind.enum, [...SOURCE_KINDS]);
  assert.deepEqual(contract.output.properties.coverage.properties.state.enum, [...COVERAGE_STATES]);
  assert.equal(contract.$defs.action.properties.content, undefined, "본문 필드는 계약에 없어야 한다");
  assert.equal(contract.$defs.action.additionalProperties, false);
  assert.deepEqual(contract.input.required, ["repo"]);
  assert.equal(contract.input.additionalProperties, false);
});

test("순수성: 계약 모듈은 fs·child_process·net·http 등 I/O 모듈을 import 하지 않는다", () => {
  const src = fs.readFileSync(path.join(repoRoot, "scripts", "lib", "knowledge-init-contract.mjs"), "utf8");
  const specs = [...src.matchAll(/(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)["']([^"']+)["']/g)].map(m => m[1]);
  assert.deepEqual(specs, ["node:crypto"], "허용 import는 결정적 해시용 node:crypto 하나뿐이다");
  assert.equal(/\bfetch\s*\(|\bprocess\.env\b|\bprocess\.binding\b/.test(src), false);
});
