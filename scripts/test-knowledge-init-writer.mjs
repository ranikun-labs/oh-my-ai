#!/usr/bin/env node
// RPL-506 B단계: knowledge_init 쓰기 순서 테스트. 메모리 가짜 GitHub 클라이언트와 메모리 잠금만 쓴다(네트워크·토큰 없음).
// 시나리오
//  (1) 새로 생성 (2) 우리 열린 PR → existing_pr(쓰기 객체만, ref·PR 0) (3) outcome_unknown 뒤 TTL 만료 → 422 재사용
//  (4)~(7) 422 + 기존 ref 불일치 → ref_conflict (8) ref 생성 500 → outcome_unknown, 재시도 없음
//  (9) PR 생성 422 + 경합 PR → existing_pr (10) 허용 목록 (11) 기본 브랜치·PATCH·병합 0건 (12) 잘못된 입력은 호출 전에 거부
//  F2: 외부 PR·fork·작성자·base·이름·커밋 불일치는 ref_conflict이고 쓰기 0건
//  F3: plan_hash 재계산 불일치는 쓰기 전 거부, createRef 응답이 다르면 PR 없이 outcome_unknown
//  F4: 상한 초과는 쓰기 전 거부(자르지 않음)
//  F5: 위험 경로·대소문자 중복은 실제 writer 경로에서 쓰기 0건으로 거부
//  잠금: 잠금 없으면 쓰기 시작 안 함, 잠금 실패 in_progress, 저장소 오류 쓰기 0, 쓰기 직전 보유 확인, 동시 실행 PR 최대 1개
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";
import {
  CREATE_MAX_TOTAL_BYTES, NOTE_MAX_LENGTH, planToResponse,
} from "./lib/knowledge-init-contract.mjs";
import { DEFAULT_LOCK_TTL_MS, repoLockKey } from "./lib/knowledge-init-lock.mjs";
import {
  KnowledgeInitRefused, WRITE_CLIENT_METHODS, invokeAllowed, writeInitPlan,
} from "./lib/knowledge-init-writer.mjs";

const SRC = "3f9a1c2b4d5e6f708192a3b4c5d6e7f8091a2b3c";
const PARENT_OTHER = "b".repeat(40);
const BASE_TREE = "c".repeat(40);
const BASE_BRANCH = "main";
const TARGET = { owner: "Ranikun-Labs", name: "docs-two" };
const FULL_NAME = "ranikun-labs/docs-two";
const ACTOR_ID = 4242;
const FORBIDDEN_METHODS = ["updateRef", "patchRef", "deleteRef", "mergePull", "mergeCommit"];
const WRITE_NAMES = ["createBlob", "createTree", "createCommit", "createRef", "createPull"];
const fakeId = s => crypto.createHash("sha1").update(s).digest("hex");
const sha256 = s => crypto.createHash("sha256").update(s, "utf8").digest("hex");
const blobSha = content => sha256(`blob:${content}`).slice(0, 40);

const CREATE_CONTENT = "# ADR\n";
const CREATES = [{ path: "adr/README.md", content: CREATE_CONTENT }];
const planFor = content => planToResponse(
  {
    actions: [
      { kind: "exists", path: ".", note: "정본: 현재 위치 유지" },
      { kind: "create", path: "adr/README.md", note: "adr 칸 신설", content },
      { kind: "manual", path: "README.md", note: "첫 줄 추가 필요" },
    ],
    errors: [],
    warnings: [],
  },
  { repo: "docs-two", sourceKind: "git", sourceRevision: SRC, manifest: { errors: [], file: "missing" } },
);
const makePlan = () => planFor(CREATE_CONTENT);
const createsFor = content => [{ path: "adr/README.md", content }];
const branchOf = plan => `knowledge-init/${SRC.slice(0, 7)}-${plan.plan_hash.slice(0, 12)}`;
const expectedTree = (creates = CREATES) => fakeId(JSON.stringify({
  base_tree: BASE_TREE,
  entries: creates.map(c => ({ path: c.path, mode: "100644", type: "blob", sha: blobSha(c.content) })),
}));
const commitMessage = plan => `knowledge-init: 외부 저장소 정본 초기화 계획 적용\n\nplan_hash: ${plan.plan_hash}\nsource_revision: ${SRC}`;

const http = (status, msg) => Object.assign(new Error(msg ?? `http ${status}`), { status });

// 가짜 GitHub. store는 여러 실행이 공유한다(재실행·동시 실행 시나리오).
function newStore() {
  const store = { commits: new Map(), trees: new Map(), refs: new Map(), pulls: [], forbidden: [] };
  store.commits.set(SRC, { sha: SRC, tree: { sha: BASE_TREE }, parents: [{ sha: PARENT_OTHER }], message: "base" });
  return store;
}

function seedCommit(store, { parents, tree, message }) {
  const sha = fakeId(`${parents.join(",")}|${tree}|${message}|${store.commits.size}`);
  store.commits.set(sha, { sha, tree: { sha: tree }, parents: parents.map(p => ({ sha: p })), message });
  return sha;
}

// 우리 App이 만든 것과 같은 모양의 열린 PR을 직접 심는다. mutate로 필드를 바꿔 외부 PR을 흉내 낸다.
function seedPr(store, plan, mutate = () => {}, { commitOverrides = {} } = {}) {
  const sha = seedCommit(store, {
    parents: [SRC], tree: expectedTree(), message: commitMessage(plan), ...commitOverrides,
  });
  const number = store.pulls.length + 1;
  const pr = {
    number,
    state: "open",
    html_url: `https://example.invalid/pull/${number}`,
    head: { ref: branchOf(plan), sha, repo: { full_name: FULL_NAME } },
    base: { ref: BASE_BRANCH, repo: { full_name: FULL_NAME } },
    user: { id: ACTOR_ID },
  };
  mutate(pr);
  store.pulls.push(pr);
  return pr;
}

function makeFake(store, opts = {}) {
  const client = {
    // 실제 GitHub처럼 접두사 필터 없이 전체 열린 PR을 돌려준다. 응답 형태는 { items, complete }다.
    async listOpenPulls() {
      if (opts.listResponses?.length) return opts.listResponses.shift();
      if (opts.listResponse !== undefined) return opts.listResponse;
      return { items: store.pulls.filter(p => p.state === "open"), complete: true };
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
      if (opts.onCreateBlob) opts.onCreateBlob();
      return { sha: blobSha(content) };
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
      const r = { ref, object: { sha: opts.createRefSha ?? sha, type: "commit" } };
      store.refs.set(ref, r);
      if (opts.onCreateRef) opts.onCreateRef();
      if (opts.createRefResponse !== undefined) return opts.createRefResponse;
      return r;
    },
    async createPull({ head, base }) {
      if (opts.createPullError) throw opts.createPullError;
      if (opts.createPullResponse !== undefined) {
        store.pulls.push({ state: "open", head: { ref: head }, base: { ref: base } });
        return opts.createPullResponse;
      }
      const number = store.pulls.length + 1;
      const refSha = store.refs.get(`refs/heads/${head}`)?.object.sha ?? null;
      const pr = {
        number,
        state: "open",
        html_url: `https://example.invalid/pull/${number}`,
        head: { ref: head, sha: refSha, repo: { full_name: FULL_NAME } },
        base: { ref: base, repo: { full_name: FULL_NAME } },
        user: { id: ACTOR_ID },
      };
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

// 메모리 잠금. 키 목록과 token을 기록한다. revoke()는 보유를 빼앗아 탈취를 흉내 낸다. expire()는 TTL 만료를 흉내 낸다.
function memoryLock(opts = {}) {
  const held = new Map();
  let next = 0;
  let revoked = false;
  const lock = {
    held,
    calls: [],
    revoke() { revoked = true; },
    expire() { held.clear(); revoked = false; },
    async acquire(key, { ttlMs }) {
      lock.calls.push({ method: "acquire", key, ttlMs });
      if (opts.acquireThrows) throw new Error("lock store down");
      if (held.has(key)) return { acquired: false };
      next += 1;
      held.set(key, next);
      return { acquired: true, token: next };
    },
    async assertHeld(key, token) {
      lock.calls.push({ method: "assertHeld", key, token });
      return !revoked && held.get(key) === token;
    },
    async release(key, token) {
      lock.calls.push({ method: "release", key, token });
      if (held.get(key) === token) held.delete(key);
    },
  };
  return lock;
}

const runWith = (store, opts, { plan = makePlan(), creates = CREATES, lock = memoryLock(), target = TARGET, actorId = ACTOR_ID, extraWrite = {} } = {}) => {
  const log = [];
  const client = makeFake(store, opts);
  return writeInitPlan({ plan, creates, client, base: BASE_BRANCH, target, actorId, lock, log, ...extraWrite })
    .then(result => ({ result, log, lock }));
};
const run = (store, opts, extra) => runWith(store, opts, extra);
const count = (log, name) => log.filter(e => e.method === name).length;
const writesOf = log => WRITE_NAMES.reduce((n, name) => n + count(log, name), 0);

function assertNoForbiddenOrDefaultWrites(store, log) {
  assert.deepEqual(store.forbidden, [], "PATCH·병합·삭제 호출은 0건이어야 한다");
  for (const e of log) {
    assert.ok(WRITE_CLIENT_METHODS.includes(e.method), `허용 목록 밖 호출: ${e.method}`);
  }
  for (const e of log.filter(x => x.method === "createRef")) {
    assert.ok(e.args.ref.startsWith("refs/heads/knowledge-init/"), "ref 생성은 knowledge-init/ 접두사만");
    assert.notEqual(e.args.ref, `refs/heads/${BASE_BRANCH}`);
  }
  for (const e of log.filter(x => x.method === "createPull")) {
    assert.equal(e.args.base, BASE_BRANCH);
    assert.ok(e.args.head.startsWith("knowledge-init/"));
  }
}

// 외부 PR은 우리 것으로 인정하지 않는다: 쓰기 0건, 기존 PR은 그대로 둔다.
async function assertForeignConflict(mutate, reason, { commitOverrides, plan = makePlan() } = {}) {
  const store = newStore();
  const pr = seedPr(store, plan, mutate, { commitOverrides });
  const before = JSON.stringify(store.pulls);
  const { result, log } = await run(store, {}, { plan });
  assert.equal(result.status, "ref_conflict", JSON.stringify(result));
  assert.equal(result.reason, reason);
  // tree 비교만 객체(blob·tree) 쓰기를 동반한다. 내용 주소 객체이고 ref·commit·PR은 만들지 않는다.
  if (reason === "pr_content_mismatch") {
    assert.equal(count(log, "createCommit"), 0);
  } else {
    assert.equal(writesOf(log), 0, "외부 PR 확인 단계에서는 어떤 쓰기도 하지 않는다");
  }
  assert.equal(count(log, "createRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assert.equal(JSON.stringify(store.pulls), before, "남의 PR을 고치지 않는다");
  assert.equal(pr.state, "open");
  assertNoForbiddenOrDefaultWrites(store, log);
  return result;
}

test("(1) 새로 생성: 열린 PR 없음, ref 생성 성공 → created, PR 1건, 잠금 해제", async () => {
  const store = newStore();
  const { result, log, lock } = await run(store, {});
  assert.equal(result.status, "created");
  assert.equal(result.reused_ref, false);
  assert.equal(result.branch, branchOf(makePlan()));
  assert.equal(result.pr.number, 1);
  assert.equal(count(log, "createRef"), 1);
  assert.equal(count(log, "createPull"), 1);
  assert.equal(store.pulls.length, 1);
  assert.equal(lock.held.size, 0, "확정된 결과는 잠금을 푼다");
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(2) 같은 입력 2회: 두 번째는 우리 열린 PR을 확인하고 existing_pr, 새 ref·PR 없음", async () => {
  const store = newStore();
  const lock = memoryLock();
  const first = await run(store, {}, { lock });
  assert.equal(first.result.status, "created");
  const second = await run(store, {}, { lock });
  assert.equal(second.result.status, "existing_pr");
  assert.equal(second.result.pr.number, 1);
  assert.equal(count(second.log, "createRef"), 0);
  assert.equal(count(second.log, "createPull"), 0);
  // 소유 확인을 위해 tree는 다시 만든다(내용 주소 객체, ref·PR은 아님).
  assert.equal(count(second.log, "createBlob"), 1);
  assert.equal(count(second.log, "createTree"), 1);
  assert.equal(count(second.log, "createCommit"), 0);
  assert.equal(store.pulls.length, 1);
  assertNoForbiddenOrDefaultWrites(store, second.log);
});

test("(2a) 우리 App이 만든 열린 PR이 계획과 맞으면 existing_pr", async () => {
  const store = newStore();
  const plan = makePlan();
  seedPr(store, plan);
  const { result, log } = await run(store, {});
  assert.equal(result.status, "existing_pr");
  assert.equal(result.pr.number, 1);
  assert.equal(count(log, "createRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(2b) m1: fork에서 연 같은 이름의 PR은 후보에서 빼고 무시한다. 우리 쪽은 생성 가능, fork PR은 건드리지 않는다", async () => {
  const store = newStore();
  const fork = seedPr(store, makePlan(), pr => { pr.head.repo = { full_name: "attacker/docs-two" }; });
  const before = JSON.stringify(fork);
  const { result, log } = await run(store, {});
  assert.equal(result.status, "created");
  assert.equal(count(log, "createPull"), 1);
  assert.equal(JSON.stringify(fork), before, "fork PR은 고치지 않는다");
  assert.equal(store.pulls.length, 2);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(2b-mix) m1: fork PR 2개와 우리 PR 1개가 섞이면 우리 PR만 후보가 되어 existing_pr", async () => {
  const store = newStore();
  const plan = makePlan();
  seedPr(store, plan, pr => { pr.head.repo = { full_name: "attacker/docs-two" }; });
  seedPr(store, plan, pr => { pr.head.repo = { full_name: "other/docs-two" }; });
  const ours = seedPr(store, plan);
  const { result, log } = await run(store, {});
  assert.equal(result.status, "existing_pr");
  assert.equal(result.pr.number, ours.number);
  assert.equal(count(log, "createRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assertNoForbiddenOrDefaultWrites(store, log);
});

// M3: 레포 이름이 바뀐 뒤 옛 이름이 설정된 상태. head·base가 모두 새 이름이면 같은 레포의 PR이므로 fork로 빼면 안 된다.
// base가 대상과 다르면 목록 자체를 믿을 수 없으므로 쓰기 0건으로 멈춘다.
const OLD_TARGET = { owner: "ranikun-labs", name: "docs-old" };
test("M3: 설정은 옛 이름(o/old), PR의 head·base는 새 이름(o/new)이면 ref·PR 생성 0건, not_started(list_base_mismatch)", async () => {
  const store = newStore();
  seedPr(store, makePlan());
  const { result, log } = await run(store, {}, { target: OLD_TARGET });
  assert.equal(result.status, "not_started", JSON.stringify(result));
  assert.equal(result.reason, "list_base_mismatch");
  assert.equal(writesOf(log), 0);
  assert.equal(store.refs.size, 0);
  assert.equal(store.pulls.length, 1, "PR을 새로 만들지 않는다");
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("M3: 422 뒤 재조회에서 같은 상황이면 outcome_unknown(list_base_mismatch_after_pull), PR 성공 생성 0건, 잠금 유지", async () => {
  const store = newStore();
  const lock = memoryLock();
  const newNamePr = {
    number: 1, state: "open", html_url: "https://example.invalid/pull/1",
    head: { ref: branchOf(makePlan()), sha: "e".repeat(40), repo: { full_name: FULL_NAME } },
    base: { ref: BASE_BRANCH, repo: { full_name: FULL_NAME } },
    user: { id: ACTOR_ID },
  };
  const { result, log } = await run(store, {
    createPullError: http(422, "exists"),
    listResponses: [{ items: [], complete: true }, { items: [newNamePr], complete: true }],
  }, { target: OLD_TARGET, lock });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.reason, "list_base_mismatch_after_pull");
  assert.equal(count(log, "createPull"), 1, "재시도하지 않는다");
  assert.equal(store.pulls.length, 0, "PR은 하나도 생기지 않았다");
  assert.equal(lock.held.size, 1);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("빈 문자열 이름: head.repo.full_name이 \"\"이면 모름이므로 막는다(fork로 빼지 않음), ref_conflict(foreign_pr_fork), 쓰기 0", async () => {
  await assertForeignConflict(pr => { pr.head.repo = { full_name: "" }; }, "foreign_pr_fork");
});

// 조합표: head 이름 × base 이름(대상은 항상 ranikun-labs/docs-two). 각 행의 기대 결과를 고정한다.
//  base 같음: head 같음/대소문자만 다름 → 우리 PR로 본다(existing_pr)
//             head 다른 올바른 이름(fork) → 후보에서 뺀다(created)
//             head 빈 문자열·없음·형식 오류 → 모름이므로 막는다(ref_conflict foreign_pr_fork)
//  base 다름·빈 문자열·없음 → 목록을 믿지 않는다(not_started list_base_mismatch)
const HEAD_NAME_CASES = {
  same: FULL_NAME, sameCaseDiff: "RANIKUN-LABS/Docs-Two", fork: "other/docs-two",
  empty: "", missing: undefined, malformed: "docs-two",
};
const BASE_NAME_CASES = { same: FULL_NAME, other: "ranikun-labs/docs-old", empty: "", missing: undefined };
const COMBO_EXPECTED = {
  "same/same": { status: "existing_pr" },
  "sameCaseDiff/same": { status: "existing_pr" },
  "fork/same": { status: "created" },
  "empty/same": { status: "ref_conflict", reason: "foreign_pr_fork" },
  "missing/same": { status: "ref_conflict", reason: "foreign_pr_fork" },
  "malformed/same": { status: "ref_conflict", reason: "foreign_pr_fork" },
};
const setRepo = (obj, name) => {
  if (name === undefined) delete obj.repo;
  else obj.repo = { full_name: name };
};
test("조합표: head·base 이름(같음/대소문자만 다름/다름/빈 문자열/없음/형식 오류)별 결과를 고정한다", async () => {
  for (const [hk, hv] of Object.entries(HEAD_NAME_CASES)) {
    for (const [bk, bv] of Object.entries(BASE_NAME_CASES)) {
      const key = `${hk}/${bk}`;
      const expected = COMBO_EXPECTED[key] ?? { status: "not_started", reason: "list_base_mismatch" };
      const store = newStore();
      seedPr(store, makePlan(), pr => { setRepo(pr.head, hv); setRepo(pr.base, bv); });
      const { result, log } = await run(store, {});
      assert.equal(result.status, expected.status, `${key}: ${JSON.stringify(result)}`);
      if (expected.reason) assert.equal(result.reason, expected.reason, key);
      assert.equal(count(log, "createPull") + count(log, "createRef"), expected.status === "created" ? 2 : 0, `${key}: 쓰기 수`);
      assertNoForbiddenOrDefaultWrites(store, log);
    }
  }
});

test("(2c) F2: head 레포 정보가 null이거나 이름이 없으면 fork인지 확인되지 않으므로 막는다(fail-closed)", async () => {
  await assertForeignConflict(pr => { pr.head.repo = null; }, "foreign_pr_fork");
  await assertForeignConflict(pr => { pr.head.repo = {}; }, "foreign_pr_fork");
});

test("M2: 목록이 잘렸거나(complete 아님) complete가 없으면 not_started(list_incomplete), 쓰기 0건", async () => {
  for (const listResponse of [{ items: [], complete: false }, { items: [] }, [], null]) {
    const store = newStore();
    const { result, log } = await run(store, { listResponse });
    assert.equal(result.status, "not_started", JSON.stringify(listResponse));
    assert.equal(result.reason, "list_incomplete");
    assert.equal(writesOf(log), 0);
    assert.equal(count(log, "createRef"), 0);
    assert.equal(count(log, "createPull"), 0);
    assert.equal(store.refs.size, 0);
  }
});

test("M2: 형식이 깨진 항목이 하나라도 있으면 목록 불완전으로 쓰기 0건", async () => {
  for (const items of [[null], [{}], [{ head: null }], [{ head: { ref: 7 } }]]) {
    const store = newStore();
    const { result, log } = await run(store, { listResponse: { items, complete: true } });
    assert.equal(result.status, "not_started", JSON.stringify(items));
    assert.equal(result.reason, "list_incomplete");
    assert.equal(writesOf(log), 0);
  }
});

test("M2: createPull 422 뒤 재조회가 불완전하면 outcome_unknown(list_incomplete_after_pull), 잠금 유지", async () => {
  const store = newStore();
  const lock = memoryLock();
  const { result, log } = await run(store, {
    createPullError: http(422, "exists"),
    listResponses: [{ items: [], complete: true }, { items: [], complete: false }],
  }, { lock });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.reason, "list_incomplete_after_pull");
  assert.equal(count(log, "listOpenPulls"), 2);
  assert.equal(lock.held.size, 1, "outcome_unknown은 만료에 맡긴다");
});

test("M1: createPull 응답이 비정상이면 created가 아니라 outcome_unknown(create_pull_unexpected), 재시도 없음, 잠금 유지", async () => {
  const goodShape = (sha) => ({
    number: 1, state: "open", html_url: "https://example.invalid/pull/1",
    head: { ref: branchOf(makePlan()), sha, repo: { full_name: FULL_NAME } },
    base: { ref: BASE_BRANCH, repo: { full_name: FULL_NAME } },
    user: { id: ACTOR_ID },
  });
  const cases = [
    {}, // 번호 없음
    { status: 201, data: goodShape("0".repeat(40)) }, // 래퍼 객체: 번호 없음
  ];
  for (const createPullResponse of cases) {
    const lock = memoryLock();
    const { result, log } = await run(newStore(), { createPullResponse }, { lock });
    assert.equal(result.status, "outcome_unknown", JSON.stringify(createPullResponse));
    assert.equal(result.reason, "create_pull_unexpected");
    assert.equal(count(log, "createPull"), 1, "재시도하지 않는다");
    assert.equal(lock.held.size, 1, "잠금 유지");
  }
  // 다른 head.sha: 번호·이름은 맞아도 기대 커밋이 아니면 거부
  const store = newStore();
  const lock = memoryLock();
  const wrongSha = await run(store, { createPullResponse: goodShape("e".repeat(40)) }, { lock });
  assert.equal(wrongSha.result.status, "outcome_unknown");
  assert.equal(wrongSha.result.reason, "create_pull_unexpected");
  assert.equal(count(wrongSha.log, "createPull"), 1);
  assert.equal(lock.held.size, 1);
});

test("M1 기준선: 정상 응답이면 created", async () => {
  const { result } = await run(newStore(), {});
  assert.equal(result.status, "created");
});

test("(2d) F2: base가 기본 브랜치가 아니면 ref_conflict(base)", async () => {
  await assertForeignConflict(pr => { pr.base.ref = "dev"; }, "foreign_pr_base");
});

test("(2e) F2: 작성자가 우리 App이 아니면 ref_conflict(author), 작성자 정보가 없어도 같다", async () => {
  await assertForeignConflict(pr => { pr.user = { id: 9999 }; }, "foreign_pr_author");
  await assertForeignConflict(pr => { delete pr.user; }, "foreign_pr_author");
});

test("(2f) F2: head 이름이 knowledge-init/ 규칙과 다르면 ref_conflict(branch_name)", async () => {
  await assertForeignConflict(pr => { pr.head.ref = "knowledge-init/x"; }, "foreign_pr_branch_name");
});

test("(2g) F2: head SHA가 없거나 40자 SHA가 아니면 ref_conflict(head_sha)", async () => {
  await assertForeignConflict(pr => { pr.head.sha = "short"; }, "foreign_pr_head_sha");
});

test("(2h) F2: 커밋 부모·plan_hash·tree가 맞지 않으면 ref_conflict", async () => {
  await assertForeignConflict(() => {}, "pr_parent_mismatch", { commitOverrides: { parents: [PARENT_OTHER] } });
  await assertForeignConflict(() => {}, "pr_plan_hash_mismatch", { commitOverrides: { message: commitMessage({ plan_hash: "d".repeat(64) }) } });
  await assertForeignConflict(() => {}, "pr_content_mismatch", { commitOverrides: { tree: "9".repeat(40) } });
});

test("(2i) F2: 같은 레포에 knowledge-init/ 열린 PR이 2개면 ref_conflict(multiple)", async () => {
  const store = newStore();
  const plan = makePlan();
  seedPr(store, plan);
  seedPr(store, plan);
  const { result, log } = await run(store, {});
  assert.equal(result.status, "ref_conflict");
  assert.equal(result.reason, "multiple_open_init_prs");
  assert.equal(writesOf(log), 0);
});

test("(2j) knowledge-init/ 이름이 아닌 다른 PR은 무시하고 새로 만든다", async () => {
  const store = newStore();
  seedPr(store, makePlan(), pr => { pr.head.ref = "feature/other"; pr.head.repo = { full_name: "attacker/docs-two" }; });
  const { result } = await run(store, {});
  assert.equal(result.status, "created");
  assert.equal(store.pulls.length, 2);
});

test("(3) outcome_unknown: PR 생성 500 → 잠금을 풀지 않는다. TTL 전 재실행은 in_progress, 만료 뒤 422 재사용으로 PR만 생성", async () => {
  const store = newStore();
  const lock = memoryLock();
  const opts = { createPullError: http(500, "network") };
  const first = await run(store, opts, { lock });
  assert.equal(first.result.status, "outcome_unknown");
  assert.equal(first.result.reason, "create_pull_failed");
  assert.equal(store.refs.size, 1, "첫 실행은 ref를 만들었다");
  assert.equal(lock.held.size, 1, "outcome_unknown은 잠금을 바로 풀지 않는다(TTL에 맡긴다)");

  const blocked = await run(store, {}, { lock });
  assert.equal(blocked.result.status, "in_progress", "TTL 전에는 다른 실행이 들어오지 못한다");
  assert.equal(writesOf(blocked.log), 0);

  lock.expire();
  const second = await run(store, {}, { lock });
  assert.equal(second.result.status, "created");
  assert.equal(second.result.reused_ref, true);
  assert.equal(count(second.log, "createRef"), 1, "ref 생성을 시도해 422를 받았다");
  assert.equal(count(second.log, "getRef"), 1, "422 뒤 ref를 읽었다");
  assert.equal(count(second.log, "getCommit"), 2, "기준 커밋과 기존 ref 커밋을 읽었다");
  assert.equal(store.pulls.length, 1);
  assert.equal(lock.held.size, 0);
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

test("(8) ref 생성이 500이면 outcome_unknown, 기존 ref 확인·PR 생성 없이 멈추고 잠금은 유지해 만료에 맡긴다", async () => {
  const store = newStore();
  const { result, log, lock } = await run(store, { createRefError: http(500, "boom") });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.reason, "create_ref_failed");
  assert.equal(count(log, "getRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assert.equal(count(log, "createRef"), 1, "재시도하지 않는다");
  assert.equal(lock.held.size, 1, "outcome_unknown은 만료에 맡긴다");
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(9) PR 생성 422이고 그 사이 경합 PR이 우리 것이면 existing_pr", async () => {
  const store = newStore();
  const { result, log } = await run(store, { createPullRaceOpen: true });
  assert.equal(result.status, "existing_pr");
  assert.equal(result.pr.number, 1);
  assert.equal(count(log, "listOpenPulls"), 2);
  assertNoForbiddenOrDefaultWrites(store, log);
});

test("(9b) PR 생성 422 뒤 경합 PR이 남의 것이면 ref_conflict, 재생성 없음", async () => {
  const store = newStore();
  const client = makeFake(store, {});
  const origCreatePull = client.createPull;
  client.createPull = async args => {
    const pr = await origCreatePull(args);
    pr.user = { id: 9999 };
    throw http(422, "A pull request already exists");
  };
  const log = [];
  const out = await writeInitPlan({ plan: makePlan(), creates: CREATES, client, base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock: memoryLock(), log });
  assert.equal(out.status, "ref_conflict");
  assert.equal(out.reason, "foreign_pr_author");
  assert.equal(count(log, "createPull"), 1, "경합 뒤 재생성은 하지 않는다");
  assert.equal(count(log, "createRef"), 1);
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
  await invokeAllowed(client, "listOpenPulls", { head_prefix: "knowledge-init/" }, log);
  assert.equal(log.length, 1);
});

test("(11) 기록 검사: 정상 흐름의 모든 호출은 허용 목록 안이고 기본 브랜치에 쓰지 않는다", async () => {
  const store = newStore();
  const { log } = await run(store, {});
  const names = new Set(log.map(e => e.method));
  for (const n of names) assert.ok(WRITE_CLIENT_METHODS.includes(n), n);
  for (const n of FORBIDDEN_METHODS) assert.equal(names.has(n), false, n);
  assert.equal(log.some(e => JSON.stringify(e.args).includes(`refs/heads/${BASE_BRANCH}"`)), false);
});

test("(12) 잘못된 입력은 GitHub 호출 전에 거부: base, 대상 레포, actor, 잠금, creates 불일치", async () => {
  const plan = makePlan();
  const store = newStore();
  const client = makeFake(store, {});
  const log = [];
  const lock = memoryLock();
  const ok = { plan, creates: CREATES, client, base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock, log };
  await assert.rejects(writeInitPlan({ ...ok, base: "knowledge-init/x" }), /invalid base/);
  await assert.rejects(writeInitPlan({ ...ok, base: "bad base!" }), /invalid base/);
  await assert.rejects(writeInitPlan({ ...ok, creates: [{ path: "adr/README.md", content: "다른 본문" }] }), /content hash mismatch/);
  await assert.rejects(writeInitPlan({ ...ok, creates: [] }), /do not match plan/);
  await assert.rejects(writeInitPlan({ ...ok, creates: [{ path: "../x", content: CREATE_CONTENT }] }), /create content missing/);
  await assert.rejects(writeInitPlan({ ...ok, target: { owner: "bad owner", name: "x" } }), /invalid target/);
  await assert.rejects(writeInitPlan({ ...ok, actorId: undefined }), /actorId required/);
  await assert.rejects(writeInitPlan({ ...ok, actorId: 0 }), /actorId required/);
  await assert.rejects(writeInitPlan({ ...ok, lock: undefined }), /client lacks acquire/);
  await assert.rejects(writeInitPlan({ ...ok, lock: { acquire: async () => ({}) } }), /client lacks assertHeld/);
  assert.equal(log.length, 0, "잘못된 입력에서는 어떤 호출도 없어야 한다");
  assert.equal(lock.calls.length, 0, "잠금 획득도 시도하지 않는다");
});

test("F3: 쓰기 전에 plan_hash를 다시 계산한다. 응답의 해시가 내용과 다르면 쓰기 0건으로 거부", async () => {
  const store = newStore();
  const plan = { ...makePlan(), plan_hash: "d".repeat(64) };
  const lock = memoryLock();
  const log = [];
  await assert.rejects(
    writeInitPlan({ plan, creates: CREATES, client: makeFake(store, {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock, log }),
    err => err instanceof KnowledgeInitRefused && err.code === "plan_hash_mismatch",
  );
  assert.equal(log.length, 0);
  assert.equal(lock.calls.length, 0);
  assert.equal(store.refs.size, 0);
});

test("F3: createRef 응답의 ref 이름 또는 SHA가 요청과 다르면 PR을 만들지 않고 outcome_unknown, 재시도 없음", async () => {
  const wrongSha = await run(newStore(), { createRefSha: "e".repeat(40) });
  assert.equal(wrongSha.result.status, "outcome_unknown");
  assert.equal(wrongSha.result.reason, "create_ref_unexpected");
  assert.equal(count(wrongSha.log, "createRef"), 1, "재시도하지 않는다");
  assert.equal(count(wrongSha.log, "createPull"), 0);
  assert.equal(wrongSha.lock.held.size, 1, "outcome_unknown은 만료에 맡긴다");

  const noBody = await run(newStore(), { createRefResponse: undefined, createRefSha: undefined, onCreateRef: null });
  assert.equal(noBody.result.status, "created", "기준선: 정상 응답이면 PR까지 간다");

  const missing = await run(newStore(), { createRefResponse: null });
  assert.equal(missing.result.status, "outcome_unknown");
  assert.equal(missing.result.reason, "create_ref_unexpected");
  assert.equal(count(missing.log, "createPull"), 0);
});

test("F4: 실행 전 상한 검사. 항목 수 501은 자르지 않고 거부(쓰기 0)", async () => {
  const actions = Array.from({ length: 501 }, (_, i) => ({ kind: "exists", path: `d${i}`, note: "x", content_sha256: undefined }));
  const plan = { actions, plan_hash: "a".repeat(12), source_revision: SRC, counts: { create: 0, exists: 501, manual: 0 } };
  const store = newStore();
  const log = [];
  const lock = memoryLock();
  await assert.rejects(
    writeInitPlan({ plan, creates: [], client: makeFake(store, {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock, log }),
    err => err.code === "limit_actions",
  );
  assert.equal(log.length, 0);
  assert.equal(lock.calls.length, 0);
});

test("F4: create 본문 합계가 상한을 넘으면 쓰기 전에 거부", async () => {
  const plan = {
    actions: [{ kind: "create", path: "adr/README.md", note: "x", content_sha256: sha256("a"), content_bytes: CREATE_MAX_TOTAL_BYTES + 1 }],
    plan_hash: "a".repeat(12),
    source_revision: SRC,
    counts: { create: 1, exists: 0, manual: 0 },
  };
  const log = [];
  await assert.rejects(
    writeInitPlan({ plan, creates: [{ path: "adr/README.md", content: "a" }], client: makeFake(newStore(), {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock: memoryLock(), log }),
    err => err.code === "limit_bytes",
  );
  assert.equal(log.length, 0);
});

test("F4: 메모(note)가 상한을 넘으면 쓰기 전에 거부", async () => {
  const plan = makePlan();
  plan.actions[0].note = "x".repeat(NOTE_MAX_LENGTH + 1);
  const log = [];
  await assert.rejects(
    writeInitPlan({ plan, creates: CREATES, client: makeFake(newStore(), {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock: memoryLock(), log }),
    err => err.code === "plan_invalid",
  );
  assert.equal(log.length, 0);
});

const UNSAFE_CREATE_PATHS = [
  ".", "..", "docs/../x.md", "a//b.md", "docs/", "/abs/x.md", "C:/x.md", "a\\b.md",
  ".git/config", "docs/.GIT/hooks/x", ".github/workflows/x.yml", "docs/.github/x.md", ".GitHub/x.md",
  "README.md.", "README.md ", "x\u0001.md", "a\u0000b.md", "a\u007fb.md", "", "x".repeat(301),
];

test("F5: 위험 create 경로는 실제 writer 경로에서 거부되고 GitHub 호출·잠금 0", async () => {
  for (const p of UNSAFE_CREATE_PATHS) {
    const content = CREATE_CONTENT;
    const plan = {
      actions: [{ kind: "create", path: p, note: "n", content_sha256: sha256(content), content_bytes: Buffer.byteLength(content) }],
      plan_hash: "a".repeat(12),
      source_revision: SRC,
      counts: { create: 1, exists: 0, manual: 0 },
    };
    const store = newStore();
    const lock = memoryLock();
    const log = [];
    await assert.rejects(
      writeInitPlan({ plan, creates: [{ path: p, content }], client: makeFake(store, {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock, log }),
      err => err.code === "unsafe_path",
      JSON.stringify(p),
    );
    assert.equal(log.length, 0, `GitHub 호출 0건: ${JSON.stringify(p)}`);
    assert.equal(lock.calls.length, 0, "잠금도 잡지 않는다");
    assert.equal(store.refs.size, 0);
  }
});

test("F5: 대소문자만 다른 중복 경로는 실제 writer 경로에서 거부(쓰기 0)", async () => {
  const plan = {
    actions: [
      { kind: "create", path: "docs/A.md", note: "n", content_sha256: sha256("a"), content_bytes: 1 },
      { kind: "exists", path: "docs/a.md", note: "n" },
    ],
    plan_hash: "a".repeat(12),
    source_revision: SRC,
    counts: { create: 1, exists: 1, manual: 0 },
  };
  const log = [];
  await assert.rejects(
    writeInitPlan({ plan, creates: [{ path: "docs/A.md", content: "a" }], client: makeFake(newStore(), {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock: memoryLock(), log }),
    err => err.code === "plan_invalid",
  );
  assert.equal(log.length, 0);
});

test("F5: 계획에 본문 필드가 있으면 거부(응답 형식이 아니다)", async () => {
  const plan = makePlan();
  plan.actions[2].content = "본문";
  const log = [];
  await assert.rejects(
    writeInitPlan({ plan, creates: CREATES, client: makeFake(newStore(), {}), base: BASE_BRANCH, target: TARGET, actorId: ACTOR_ID, lock: memoryLock(), log }),
    err => err.code === "plan_has_body",
  );
  assert.equal(log.length, 0);
});

test("잠금: 잠금 키는 owner/repo 소문자이고 계획·사용자와 무관하다", () => {
  assert.equal(repoLockKey(TARGET), "ranikun-labs/docs-two");
  assert.equal(repoLockKey({ owner: "RANIKUN-LABS", name: "Docs-Two" }), "ranikun-labs/docs-two");
  assert.throws(() => repoLockKey({ owner: "a b", name: "x" }), /invalid target/);
  assert.equal(DEFAULT_LOCK_TTL_MS > 0, true);
});

test("잠금: 키는 실행 중 대소문자가 달라도 같은 키를 쓴다", async () => {
  const lock = memoryLock();
  await run(newStore(), {}, { lock, target: { owner: "RANIKUN-LABS", name: "docs-two" } });
  assert.deepEqual([...new Set(lock.calls.map(c => c.key))], ["ranikun-labs/docs-two"]);
});

test("잠금: 저장소 오류면 쓰기 0건으로 not_started", async () => {
  const store = newStore();
  const { result, log } = await run(store, {}, { lock: memoryLock({ acquireThrows: true }) });
  assert.equal(result.status, "not_started");
  assert.equal(result.reason, "lock_store_error");
  assert.equal(log.length, 0);
});

test("잠금: 다른 실행이 잡고 있으면 in_progress, 쓰기 0건", async () => {
  const lock = memoryLock();
  lock.held.set("ranikun-labs/docs-two", 99);
  const { result, log } = await run(newStore(), {}, { lock });
  assert.equal(result.status, "in_progress");
  assert.equal(result.reason, "lock_held");
  assert.equal(log.length, 0);
});

test("잠금: 쓰기 직전 보유 확인 실패(ref 전) → not_started, ref 없음", async () => {
  const store = newStore();
  const lock = memoryLock();
  const { result, log } = await run(store, { onCreateBlob: () => lock.revoke() }, { lock });
  assert.equal(result.status, "not_started");
  assert.equal(result.reason, "lock_lost");
  assert.equal(count(log, "createRef"), 0);
  assert.equal(count(log, "createPull"), 0);
  assert.equal(store.refs.size, 0);
  assert.equal(lock.held.size, 0, "확정된 결과이므로 해제 시도(이미 탈취됨)");
});

test("잠금: ref를 만든 뒤 보유를 잃으면 outcome_unknown, PR 생성 0, 잠금은 TTL에 맡김", async () => {
  const store = newStore();
  const lock = memoryLock();
  const { result, log } = await run(store, { onCreateRef: () => lock.revoke() }, { lock });
  assert.equal(result.status, "outcome_unknown");
  assert.equal(result.reason, "lock_lost_after_ref");
  assert.equal(store.refs.size, 1);
  assert.equal(count(log, "createPull"), 0, "잠금을 잃은 뒤에는 PR을 만들지 않는다");
  assert.equal(lock.held.size, 1);
});

test("잠금: 동시에 다른 plan 두 개를 실행해도 PR은 최대 1개", async () => {
  const store = newStore();
  const lock = memoryLock();
  const runs = await Promise.all([
    runWith(store, {}, { lock, plan: makePlan(), creates: CREATES }),
    runWith(store, {}, { lock, plan: planFor("# ADR B\n"), creates: createsFor("# ADR B\n") }),
  ]);
  const statuses = runs.map(r => r.result.status).sort();
  assert.deepEqual(statuses, ["created", "in_progress"]);
  assert.equal(store.pulls.length, 1);
  assert.equal(lock.held.size, 0);
  for (const r of runs) assertNoForbiddenOrDefaultWrites(store, r.log);
});

test("잠금: 순차 재실행도 레포당 열린 PR 1개를 지킨다(다른 plan은 ref_conflict, 같은 plan은 existing_pr)", async () => {
  const store = newStore();
  const lock = memoryLock();
  const a = await run(store, {}, { lock, plan: makePlan(), creates: CREATES });
  assert.equal(a.result.status, "created");
  const b = await run(store, {}, { lock, plan: planFor("# ADR B\n"), creates: createsFor("# ADR B\n") });
  assert.equal(b.result.status, "ref_conflict");
  assert.equal(b.result.reason, "pr_plan_hash_mismatch");
  assert.equal(count(b.log, "createRef"), 0);
  assert.equal(count(b.log, "createPull"), 0);
  const a2 = await run(store, {}, { lock, plan: makePlan(), creates: CREATES });
  assert.equal(a2.result.status, "existing_pr");
  assert.equal(store.pulls.length, 1);
});
