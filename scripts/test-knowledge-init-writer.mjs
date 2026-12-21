#!/usr/bin/env node
// RPL-506 B단계: knowledge_init 쓰기 순서 테스트. 메모리 가짜 GitHub 클라이언트만 쓴다(네트워크·토큰 없음).
// 시나리오: (1) 새로 생성 (2) 열린 PR → existing_pr (3) outcome_unknown 뒤 재실행 → 422 + 소유권·내용 일치 → 재사용
// (4) 422 + plan_hash 불일치 → ref_conflict, 브랜치·PR 쓰기 0 (5) 422 + 부모 SHA 불일치 (6) 422 + 내용(tree) 불일치
// (7) 422 + ref 이름 불일치 (8) ref 생성 500 → outcome_unknown, 재시도 없음 (9) PR 생성 422 + 경합 PR → existing_pr
// (10) 허용 목록 밖 메서드 거부 (11) 기록된 호출에 기본 브랜치·PATCH·병합 0건 (12) 잘못된 입력은 호출 전에 거부.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import { planToResponse } from "./lib/knowledge-init-contract.mjs";
import { WRITE_CLIENT_METHODS, invokeAllowed, writeInitPlan } from "./lib/knowledge-init-writer.mjs";

const SRC = "3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c";
const PARENT_OTHER = "b".repeat(40);
const BASE_TREE = "c".repeat(40);
const BASE_BRANCH = "main";
const FORBIDDEN_METHODS = ["updateRef", "patchRef", "deleteRef", "mergePull", "mergeCommit"];
const fakeId = s => crypto.createHash("sha1").update(s).digest("hex");
const sha256 = s => crypto.createHash("sha256").update(s, "utf8").digest("hex");

const CREATE_CONTENT = "# ADR\n";
const CREATES = [{ path: "adr/README.md", content: CREATE_CONTENT }];
const makePlan = () => planToResponse(
  {
    actions: [
      { kind: "exists", path: ".", note: "정본: 현재 위치 유지" },
      { kind: "create", path: "adr/README.md", note: "adr 칸 신설", content: CREATE_CONTENT },
      { kind: "manual", path: "README.md", note: "첫 줄 추가 필요" },
    ],
    errors: [],
    warnings: [],
  },
  { repo: "docs-two", sourceKind: "git", sourceRevision: SRC, manifest: { errors: [] } },
);

const http = (status, msg) => Object.assign(new Error(msg ?? `http ${status}`), { status });

// 가짜 GitHub. store는 여러 실행이 공유한다(재실행 시나리오). opts는 실행 사이에 바꿀 수 있다.
function newStore() {
  const store = { commits: new Map(), trees: new Map(), refs: new Map(), pulls: [], forbidden: [], calls: [] };
  store.commits.set(SRC, { sha: SRC, tree: { sha: BASE_TREE }, parents: [{ sha: PARENT_OTHER }], message: "base" });
  return store;
}

function seedCommit(store, { parents, tree, message }) {
  const sha = fakeId(`${parents.join(",")}|${tree}|${message}`);
  store.commits.set(sha, { sha, tree: { sha: tree }, parents: parents.map(p => ({ sha: p })), message });
  return sha;
}

function makeFake(store, opts = {}) {
  const client = {
    async listOpenPulls({ head_prefix }) {
      return store.pulls.filter(p => p.state === "open" && p.head.ref.startsWith(head_prefix));
    },
    async getRef({ ref }) {
      if (opts.getRefOverride) return opts.getRefOverride;
      const r = store.refs.get(ref);
      if (!r) throw http(404);
      return r;
    },
    async getCommit({ sha }) {
      const c = store.commits.get(sha);
      if (!c) throw http(404);
      return c;
    },
    async createBlob({ content }) {
      return { sha: sha256(`blob:${content}`).slice(0, 40) };
    },
    async createTree({ base_tree, entries }) {
      const sha = fakeId(JSON.stringify({ base_tree, entries }));
      store.trees.set(sha, entries);
      return { sha };
    },
    async createCommit({ message, tree, parents }) {
      return { sha: seedCommit(store, { parents, tree, message }) };
    },
    async createRef({ ref, sha }) {
      if (opts.createRefError) throw opts.createRefError;
      if (store.refs.has(ref)) throw http(422, "Reference already exists");
      const r = { ref, object: { sha, type: "commit" } };
      store.refs.set(ref, r);
      return r;
    },
    async createPull({ head, base }) {
      if (opts.createPullError) throw opts.createPullError;
      const pr = { number: store.pulls.length + 1, state: "open", head: { ref: head }, base: { ref: base }, html_url: `https://example.invalid/pull/${store.pulls.length + 1}` };
      if (opts.createPullRaceOpen) {
        store.pulls.push(pr);
        throw http(422, "A pull request already exists");
      }
      store.pulls.push(pr);
      return pr;
    },
  };
  // 허용 목록 밖 쓰기 메서드. 호출되면 기록만 남기고 실패한다. 정상 흐름에서는 호출되면 안 된다.
  for (const name of FORBIDDEN_METHODS) {
    client[name] = async args => {
      store.forbidden.push({ method: name, args });
      throw http(500, "forbidden");
    };
  }
  return client;
}

const run = (store, opts, extra = {}) => {
  const log = [];
  const client = makeFake(store, opts);
  return writeInitPlan({ plan: makePlan(), creates: CREATES, client, base: BASE_BRANCH, log, ...extra }).then(result => ({ result, log }));
};
const methods = log => log.map(e => e.method);
const count = (log, name) => log.filter(e => e.method === name).length;
const branchOf = plan => `knowledge-init/${SRC.slice(0, 7)}-${plan.plan_hash.slice(0, 12)}`;

function assertNoForbiddenOrDefaultWrites(store, log) {
  assert.deepEqual(store.forbidden, [], "PATCH·병합·삭제 호출은 0건이어야 한다");
  for (const e of log) {
    assert.ok(WRITE_CLIENT_METHODS.includes(e.method), `허용 목록 밖 호출: ${e.method}`);
  }
  for (const e of log.filter(x => x.method === "createRef")) {
    assert.ok(e.args.ref.startsWith(`refs/heads/${"knowledge-init/"}`), "ref 생성은 knowledge-init/ 접두사만");
    assert.notEqual(e.args.ref, `refs/heads/${BASE_BRANCH}`);
  }
  for (const e of log.filter(x => x.method === "createPull")) {
    assert.equal(e.args.base, BASE_BRANCH);
    assert.ok(e.args.head.startsWith("knowledge-init/"));
  }
}

test("(1) 새로 생성: 열린 PR 없음, ref 생성 성공 → created, PR 1건", async () => {
  const store = newStore();
  const { result, log } = await run(store, {});
  assert.equal(result.status, "created");
  assert.equal(result.reused_ref, false);
  assert.equal(result.branch, branchOf(makePlan()));
  assert.equal(result.pr.number, 1);
  assert.equal(count(log, "createRef"), 1);
  assert.equal(count(log, "createPull"), 1);
  assert.equal(store.pulls.length, 1);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(2) 같은 레포에 열린 knowledge-init/ PR이 있으면 existing_pr, 새 ref·객체를 만들지 않는다", async () => {
  const store = newStore();
  store.pulls.push({ number: 7, state: "open", head: { ref: "knowledge-init/0000000-aaaaaaaaaaaa" }, base: { ref: BASE_BRANCH }, html_url: "https://example.invalid/pull/7" });
  const { result, log } = await run(store, {});
  assert.equal(result.status, "existing_pr");
  assert.equal(result.pr.number, 7);
  assert.equal(count(log, "createRef"), 0);
  assert.equal(count(log, "createBlob"), 0);
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(3) outcome_unknown 뒤 재실행: 422 → 소유권·내용 일치 확인 후 재사용해 PR만 생성", async () => {
  const store = newStore();
  const opts = { createPullError: http(500, "network") };
  const first = await run(store, opts);
  assert.equal(first.result.status, "outcome_unknown");
  assert.equal(first.result.reason, "create_pull_failed");
  assert.equal(store.refs.size, 1, "첫 실행은 ref를 만들었다");

  opts.createPullError = null;
  const second = await run(store, opts);
  assert.equal(second.result.status, "created");
  assert.equal(second.result.reused_ref, true);
  assert.equal(count(second.log, "createRef"), 1, "ref 생성을 시도해 422를 받았다");
  assert.equal(count(second.log, "getRef"), 1, "422 뒤 ref를 읽었다");
  assert.equal(count(second.log, "getCommit"), 2, "기준 커밋과 기존 ref 커밋을 읽었다");
  assert.equal(store.pulls.length, 1);
  assertNoForbiddenOrDefaultWrites(store, second.log);
});

test("(4) 422 + plan_hash 불일치 → ref_conflict, PR·새 ref 쓰기 0", async () => {
  const store = newStore();
  const plan = makePlan();
  const otherHash = "d".repeat(64);
  const tree = seedCommit(store, { parents: [SRC], tree: "e".repeat(40), message: `x\n\nplan_hash: ${otherHash}\nsource_revision: ${SRC}` });
  store.refs.set(`refs/heads/${branchOf(plan)}`, { ref: `refs/heads/${branchOf(plan)}`, object: { sha: tree, type: "commit" } });
  const { result, log } = await run(store, {});
  assert.equal(result.status, "ref_conflict");
  assert.equal(result.reason, "plan_hash_mismatch");
  assert.equal(count(log, "createPull"), 0);
  assert.equal(store.pulls.length, 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(5) 422 + 부모 SHA 불일치 → ref_conflict", async () => {
  const store = newStore();
  const plan = makePlan();
  const commit = seedCommit(store, { parents: [PARENT_OTHER], tree: "f".repeat(40), message: `x\n\nplan_hash: ${plan.plan_hash}\n` });
  store.refs.set(`refs/heads/${branchOf(plan)}`, { ref: `refs/heads/${branchOf(plan)}`, object: { sha: commit, type: "commit" } });
  const { result, log } = await run(store, {});
  assert.equal(result.status, "ref_conflict");
  assert.equal(result.reason, "parent_mismatch");
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(6) 422 + 부모·계획 해시는 맞지만 내용(tree)이 다르면 ref_conflict", async () => {
  const store = newStore();
  const plan = makePlan();
  const commit = seedCommit(store, { parents: [SRC], tree: "9".repeat(40), message: `x\n\nplan_hash: ${plan.plan_hash}\n` });
  store.refs.set(`refs/heads/${branchOf(plan)}`, { ref: `refs/heads/${branchOf(plan)}`, object: { sha: commit, type: "commit" } });
  const { result, log } = await run(store, {});
  assert.equal(result.status, "ref_conflict");
  assert.equal(result.reason, "content_mismatch");
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(7) 422 + getRef가 다른 ref 이름을 돌려주면 ref_conflict (접두사·이름 검사)", async () => {
  const store = newStore();
  const plan = makePlan();
  store.refs.set(`refs/heads/${branchOf(plan)}`, { ref: `refs/heads/${branchOf(plan)}`, object: { sha: SRC, type: "commit" } });
  const { result, log } = await run(store, { getRefOverride: { ref: `refs/heads/${BASE_BRANCH}`, object: { sha: SRC, type: "commit" } } });
  assert.equal(result.status, "ref_conflict");
  assert.equal(result.reason, "ref_name_mismatch");
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(8) ref 생성이 500이면 outcome_unknown, 기존 ref 확인·PR 생성 없이 멈춘다", async () => {
  const store = newStore();
  const { result, log } = await run(store, { createRefError: http(500, "boom") });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.reason, "create_ref_failed");
  assert.equal(count(log, "getRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assert.equal(count(log, "createRef"), 1, "재시도하지 않는다");
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(9) PR 생성 422이고 그 사이 경합 PR이 생겼으면 existing_pr", async () => {
  const store = newStore();
  const { result, log } = await run(store, { createPullRaceOpen: true });
  assert.equal(result.status, "existing_pr");
  assert.equal(result.pr.number, 1);
  assert.equal(count(log, "listOpenPulls"), 2);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(10) 허용 목록: 목록 밖 메서드는 호출 전에 throw, 목록은 정확히 고정된 8개", async () => {
  assert.deepEqual([...WRITE_CLIENT_METHODS], [
    "listOpenPulls", "getRef", "getCommit", "createBlob", "createTree", "createCommit", "createRef", "createPull",
  ]);
  const store = newStore();
  const client = makeFake(store, {});
  const log = [];
  for (const name of [...FORBIDDEN_METHODS, "getTree", "constructor"]) {
    assert.throws(() => invokeAllowed(client, name, {}, log), /not allowlisted/, name);
  }
  assert.equal(log.length, 0, "거부된 호출은 기록되지도 실행되지도 않는다");
  assert.equal(store.forbidden.length, 0);
  // 허용된 메서드는 기록된다.
  await invokeAllowed(client, "listOpenPulls", { head_prefix: "knowledge-init/" }, log);
  assert.equal(log.length, 1);
});

test("(11) 기록 검사: 정상 흐름의 모든 호출은 허용 목록 안이고 기본 브랜치에 쓰지 않는다", async () => {
  const store = newStore();
  const { log } = await run(store, {});
  const names = new Set(methods(log));
  for (const n of names) assert.ok(WRITE_CLIENT_METHODS.includes(n), n);
  for (const n of FORBIDDEN_METHODS) assert.equal(names.has(n), false, n);
  assert.equal(log.some(e => JSON.stringify(e.args).includes(`refs/heads/${BASE_BRANCH}"`)), false);
});

test("(12) 잘못된 입력은 GitHub 호출 전에 거부: base가 접두사이거나 형식 위반, creates가 계획과 다름", async () => {
  const plan = makePlan();
  const store = newStore();
  const client = makeFake(store, {});
  const log = [];
  await assert.rejects(writeInitPlan({ plan, creates: CREATES, client, base: "knowledge-init/x", log }), /invalid base/);
  await assert.rejects(writeInitPlan({ plan, creates: CREATES, client, base: "bad base!", log }), /invalid base/);
  await assert.rejects(writeInitPlan({ plan, creates: [{ path: "adr/README.md", content: "다른 본문" }], client, base: BASE_BRANCH, log }), /content hash mismatch/);
  await assert.rejects(writeInitPlan({ plan, creates: [], client, base: BASE_BRANCH, log }), /do not match plan/);
  await assert.rejects(writeInitPlan({ plan, creates: [{ path: "../x", content: CREATE_CONTENT }], client, base: BASE_BRANCH, log }), /create content missing/);
  assert.equal(log.length, 0, "잘못된 입력에서는 어떤 호출도 없어야 한다");
});
