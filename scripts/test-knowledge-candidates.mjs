#!/usr/bin/env node
// RPL-608 knowledge candidates 테스트: 기본 꺼짐, 제외 규칙, 상태 표시, 종료 코드를 확인한다(knowledge-mcp-tools.md §13).
// 임시 bare 원격과 클론만 쓴다(네트워크 없음). 실제 docs 레포를 건드리지 않는다. 명령은 이 시험 안에서만 켠다.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BodyTally, bodyWords } from "./lib/knowledge-candidates.mjs";
import { isRetiredText } from "./lib/knowledge-core.mjs";
import { createLocalSource, createSnapshotSource } from "./lib/knowledge-local.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-candidates-test-")));
const GIT = ["-c", "user.name=test", "-c", "user.email=test@example.com"];
const NOTE = /후보가 있어도 답이 있다는 뜻은 아니다\. 후보가 없어도 문서가 없다는 뜻은 아니다/;
let failed = 0;

function git(cwd, args) {
  const r = spawnSync("git", [...GIT, "-C", cwd, ...args], { encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const configFor = root => `${root}.repos.json`;

function run(root, args, { sub = "candidates", env = {}, online = false } = {}) {
  const full = { ...process.env, OHMYAI_KNOWLEDGE_CANDIDATES: "on", OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(root), ...env };
  for (const k of Object.keys(full)) if (full[k] === undefined) delete full[k];
  const r = spawnSync(process.execPath, [CLI, "knowledge", sub, ...args, "--root", root, ...(online ? [] : ["--offline"])], { encoding: "utf8", env: full });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

function json(root, args, o) {
  const r = run(root, args, o);
  assert.equal(r.code, 0, r.err);
  return { ...JSON.parse(r.out), raw: r.out, err: r.err };
}

const paths = d => d.candidates.map(c => c.path);
const byPath = (d, p) => d.candidates.find(c => c.path === p);

function doc(fields, title, body = "본문") {
  return ["---", ...Object.entries(fields).map(([k, v]) => `${k}: ${v}`), "---", `# ${title}`, "", body].join("\n") + "\n";
}

// docs 레포 한 개: 작업 트리 → manifest 생성(실제 generator) → bare 원격 → 루트의 클론.
// links: 심볼릭 링크 { 경로: 대상 }. after: manifest 를 만든 뒤 더하는 파일(drift). manifest=false 면 목록을 지운다.
function makeRepo(root, id, files, { links = {}, after = {}, manifest = true } = {}) {
  const work = path.join(base, `work-${path.basename(root)}-${id}`);
  const bare = path.join(base, `remote-${path.basename(root)}-${id}.git`);
  const put = (rel, content) => {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  };
  fs.mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(files)) put(rel, content);
  for (const [rel, target] of Object.entries(links)) fs.symlinkSync(target, path.join(work, rel));
  const g = spawnSync(process.execPath, [CLI, "knowledge", "manifest", work, "--apply"], { encoding: "utf8" });
  assert.equal(g.status, 0, `generator failed: ${g.stderr}`);
  if (!manifest) fs.rmSync(path.join(work, "knowledge-manifest.json"));
  for (const [rel, content] of Object.entries(after)) put(rel, content);
  // -f: .gitignore 대상이 커밋된 레포를 만든다.
  git(work, ["add", "-A", "-f"]);
  git(work, ["commit", "-q", "-m", "fixture"]);
  assert.equal(spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare]).status, 0);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["push", "-q", "origin", "main"]);
  fs.mkdirSync(root, { recursive: true });
  const prev = fs.existsSync(configFor(root)) ? JSON.parse(fs.readFileSync(configFor(root), "utf8")).repos : [];
  fs.writeFileSync(configFor(root), JSON.stringify({ repos: [...prev, { id, remote: bare, branch: "main" }] }));
  assert.equal(spawnSync("git", ["clone", "-q", bare, path.join(root, id)]).status, 0);
  return { work, bare, clone: path.join(root, id) };
}

function test(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    console.log(`FAIL ${name}\n${e.stack}`);
  }
}

const adr = (id, status, title, body, more = {}) => doc({ id, type: "adr", status, ...more }, title, body);
const root = path.join(base, "root");
const A = makeRepo(root, "docs-a", {
  "adr/ADR-0001-title.md": adr("ADR-0001", "accepted", "고래상어 제목", "고래상어"),
  "adr/ADR-0002-body.md": adr("ADR-0002", "accepted", "다른 제목", "여기 고래상어 비밀문장 이야기", { supersedes: '"[[ADR-0003]]"' }),
  "adr/ADR-0003-old.md": adr("ADR-0003", "superseded", "옛 결정", "고래상어", { superseded_by: '"[[ADR-0002]]"' }),
  "adr/ADR-0004-dep.md": adr("ADR-0004", "deprecated", "폐기", "고래상어"),
  "adr/ADR-0005-draft.md": adr("ADR-0005", "draft", "초안 문서", "고래상어"),
  "adr/ADR-0006-part.md": adr("ADR-0006", "accepted", "부분", "고래상어", { superseded_by: '"ADR-0007 (partial: 일부)"', superseded_scope: '["앞부분"]', remaining_valid_scope: '["뒷부분"]' }),
  "adr/ADR-0007-new.md": adr("ADR-0007", "accepted", "대체자", "내용", { supersedes: '"ADR-0006 (partial: 일부)"' }),
  "adr/ADR-0008-unknown.md": adr("ADR-0008", "승인됨", "상태 모름", "고래상어"),
  "guide/free.md": "# 안내\n\n고래상어\n",
  "guide/free-dep.md": "---\nstatus: deprecated\n---\n# 폐기한 안내\n\n고래상어\n",
});

test("상태 표시: 유효·부분 유효·불확실·초안·미등록이 json과 text에 모두 있다", () => {
  const d = json(root, ["--topic", "고래상어"]);
  assert.equal(d.coverage["docs-a"].state, "offline", d.err);
  assert.deepEqual(Object.keys(JSON.parse(d.raw)), ["schema_version", "coverage", "candidates", "note"]);
  const want = {
    "adr/ADR-0002-body.md": ["effective", /유효\(질문과 관련 있다는 뜻은 아님\)/],
    "adr/ADR-0006-part.md": ["partial", /부분 유효/],
    "adr/ADR-0008-unknown.md": ["uncertain", /자동 인용 금지/],
    "adr/ADR-0005-draft.md": ["draft", /확정 결정으로 인용 금지/],
    "guide/free.md": ["unregistered", /현재 유효성 미확인/],
  };
  assert.deepEqual(paths(d).sort(), Object.keys(want).sort());
  const text = run(root, ["--topic", "고래상어", "--format", "text"]).out;
  for (const [p, [status, meaning]] of Object.entries(want)) {
    assert.equal(byPath(d, p).status, status);
    assert.match(byPath(d, p).meaning, meaning);
    const line = text.split("\n").find(l => l.includes(p));
    assert.match(line, meaning);
    assert.match(line, /verified: false/);
  }
  assert.deepEqual(byPath(d, "adr/ADR-0006-part.md").effective_scope, ["뒷부분"]);
  assert.deepEqual(byPath(d, "adr/ADR-0006-part.md").superseded_by, ["ADR-0007"]);
  assert.equal(byPath(d, "adr/ADR-0008-unknown.md").reason, "unmapped_status");
  assert.match(text, /남은 범위: 뒷부분.*대체 문서: ADR-0007/);
  assert.match(text, /사유: unmapped_status/);
});

test("같은 조건의 results와 폐기·전체 대체 문서는 후보에 없다", () => {
  for (const extra of [[], ["--include-draft"], ["--no-partial"], ["--types", "spec"]]) {
    const d = json(root, ["--topic", "고래상어", ...extra]);
    const res = JSON.parse(run(root, ["--topic", "고래상어", ...extra], { sub: "resolve" }).out).results.map(r => r.path);
    assert.deepEqual(paths(d).filter(p => res.includes(p)), []);
    for (const p of ["adr/ADR-0003-old.md", "adr/ADR-0004-dep.md", "guide/free-dep.md"]) assert.ok(!paths(d).includes(p), p);
  }
  // --types spec 이면 results 에 없는 유효 ADR 이 후보로 나온다(후보의 종류는 거르지 않는다).
  assert.ok(paths(json(root, ["--topic", "고래상어", "--types", "spec"])).includes("adr/ADR-0001-title.md"));
  assert.ok(!paths(json(root, ["--topic", "초안 고래상어", "--include-draft"])).includes("adr/ADR-0005-draft.md"));
});

test("목록에 없는 문서도 스스로 폐기·전체 대체라고 적었으면 뺀다", () => {
  assert.equal(isRetiredText("---\nstatus: superseded\n---\n# x\n"), true);
  assert.equal(isRetiredText("---\nstatus: accepted\nsuperseded_by: ADR-0001\n---\n# x\n"), true);
  assert.equal(isRetiredText('---\nstatus: accepted\nsuperseded_by: ADR-0001\nremaining_valid_scope: ["a"]\n---\n# x\n'), false);
  assert.equal(isRetiredText("# x\n"), false);
});

test("본문·발췌·점수·제목은 출력에 없다", () => {
  const d = json(root, ["--topic", "고래상어"]);
  const text = run(root, ["--topic", "고래상어", "--format", "text"]).out;
  for (const o of [d.raw, text]) assert.doesNotMatch(o, /비밀문장|다른 제목|score|점수/);
  for (const c of d.candidates) for (const k of Object.keys(c)) assert.ok(["repo", "path", "status", "meaning", "verified", "effective_scope", "superseded_by", "reason"].includes(k), k);
});

test("고정 커밋만 읽는다: 클론의 미커밋 파일은 후보가 아니다", () => {
  fs.writeFileSync(path.join(A.clone, "guide", "dirty.md"), "고래상어 미커밋\n");
  assert.ok(!paths(json(root, ["--topic", "고래상어"])).includes("guide/dirty.md"));
});

test("같은 입력이면 같은 출력이다", () => {
  const args = ["--topic", "고래상어 결정"];
  assert.equal(run(root, args).out, run(root, args).out);
});

test("동점은 경로순이고 상위 10개만 낸다", () => {
  const t = new BodyTally(["x"]);
  for (let i = 14; i >= 0; i--) t.add("x", () => ({ repo: "r", path: `${String(i).padStart(2, "0")}.md` }));
  t.add("xx", () => ({ repo: "r", path: "zz.md" }));
  assert.deepEqual(t.top(10).map(c => c.path), ["zz.md", ...Array.from({ length: 9 }, (_, i) => `0${i}.md`)]);
});

test("단어 0개·특수문자·일치 없음도 정상 종료하고 안내 문구가 있다", () => {
  for (const topic of ["", "   ", "무엇", "((.*+?[\\", "없는단어뿐"]) {
    const d = json(root, ["--topic", topic]);
    assert.deepEqual(d.candidates, []);
    assert.match(d.note, NOTE);
    assert.match(run(root, ["--topic", topic, "--format", "text"]).out, NOTE);
  }
  assert.deepEqual(bodyWords("Gateway에서 물리화는 무엇인가 ADR-0013의"), ["gateway", "물리화", "adr-0013"]);
});

test("internal·.gitignore·제외 폴더·심볼릭 링크는 후보에도 점수에도 없다", () => {
  const plain = {
    ".gitignore": "private/\n",
    "a.md": "# a\n\n돌고래 하나둘\n",
    "b.md": "# b\n\n범고래 하나둘\n",
    "c.md": "# c\n\n상관없는 글\n",
  };
  const hidden = {
    "secret.md": "---\ninternal: true\n---\n돌고래\n",
    "private/ignored.md": "돌고래\n",
    "templates/t.md": "돌고래\n",
    "source-inputs/s.md": "돌고래\n",
    ".github/g.md": "돌고래\n",
  };
  const clean = path.join(base, "clean");
  const mixed = path.join(base, "mixed");
  makeRepo(clean, "docs-x", plain);
  makeRepo(mixed, "docs-x", { ...plain, ...hidden }, { links: { "link.md": "a.md", "0-link.md": "secret.md" } });
  // 두 단어의 빈도가 같아 경로순(a, b)이다. 숨긴 문서가 점수에 들어가면 돌고래의 가중치가 내려가 b 가 앞선다.
  assert.deepEqual(paths(json(clean, ["--topic", "돌고래 범고래"])), ["a.md", "b.md"]);
  assert.deepEqual(json(mixed, ["--topic", "돌고래 범고래"]).candidates, json(clean, ["--topic", "돌고래 범고래"]).candidates);
});

// 무시 여부를 확인하지 못하면 그 저장소만 결과에서 뺀다(knowledge-mcp-tools.md §3). resolve·show·candidates 가 같은 원천을 쓴다.
// docs-h: 목록 파일에 무시 문서가 이미 들어 있어, 거르지 못하면 목록이 맞는 것처럼 보인다.
// docs-w: 무시 문서의 머리말이 경고를 만들어, 거르지 못하면 경고에 경로가 나온다. docs-c: ':' 로 시작하는 이름이 있다.
const closedRoot = path.join(base, "closed");
const HIDDEN = /숨긴|private\/|:hidden/;
makeRepo(closedRoot, "docs-h", { "adr/ADR-0100-open.md": adr("ADR-0100", "accepted", "고래상어 h", "본문"), "private/ADR-0101-h.md": adr("ADR-0101", "accepted", "고래상어 숨긴 h", "숨긴 본문") }, { after: { ".gitignore": "private/\n" } });
makeRepo(closedRoot, "docs-w", { ".gitignore": "private/\n", "adr/ADR-0110-open.md": adr("ADR-0110", "accepted", "고래상어 w", "본문"), "private/bad.md": adr("bad id", "accepted", "고래상어 숨긴 w", "숨긴 본문") });
makeRepo(closedRoot, "docs-c", {
  ".gitignore": "private/\n:hidden.md\n",
  "adr/ADR-0120-open.md": adr("ADR-0120", "accepted", "고래상어 c", "본문"),
  ":memo.md": "# 메모\n\n고래상어\n",
  ":hidden.md": "# 숨긴 메모\n\n고래상어\n",
  "private/ADR-0121-c.md": adr("ADR-0121", "accepted", "고래상어 숨긴 c", "숨긴 본문"),
});
const three = (env = {}) => ({
  resolve: run(closedRoot, ["--topic", "고래상어", "--include-draft"], { sub: "resolve", env }),
  show: run(closedRoot, ["ADR-0101", "--format", "json"], { sub: "show", env }),
  candidates: run(closedRoot, ["--topic", "고래상어 본문"], { env }),
});
const states = r => Object.fromEntries(Object.entries(JSON.parse(r.out).coverage).map(([k, c]) => [k, c.state]));

test("':'로 시작하는 파일 이름이 있어도 무시 규칙을 바르게 적용한다", () => {
  const r = three();
  for (const [name, x] of Object.entries(r)) {
    assert.deepEqual(states(x), { "docs-h": "drift", "docs-w": "offline", "docs-c": "offline" }, name);
    assert.doesNotMatch(x.out + x.err, HIDDEN, name);
  }
  assert.deepEqual(JSON.parse(r.resolve.out).results.map(d => d.id), ["ADR-0110", "ADR-0120"]);
  assert.deepEqual(paths(JSON.parse(r.candidates.out)), [":memo.md"]);
  // 작업 폴더 목록도 같은 경로 대응을 쓴다. 추적하지 않은 파일로 본다.
  const work = path.join(base, "colon-work");
  fs.mkdirSync(path.join(work, "sub"), { recursive: true });
  git(work, ["init", "-q"]);
  fs.writeFileSync(path.join(work, ".gitignore"), ":a.md\nsub/x*.md\n 공백.md\n");
  const all = [":a.md", ":(top)b.md", "sub/:c.md", "sub/x*.md", "sub/x1.md", " 공백.md", "줄\n바꿈.md", "-d.md", "한글.md"];
  for (const f of all) fs.writeFileSync(path.join(work, f), "# x\n");
  for (const make of [createLocalSource, createSnapshotSource]) {
    const source = make(work);
    assert.deepEqual(source.listMarkdown().filter(rel => source.isIgnored(rel, (_, m) => assert.fail(m))).sort(), [" 공백.md", ":a.md", "sub/x*.md", "sub/x1.md"]);
  }
});

test("pathspec 환경 변수가 있어도 정상 환경과 같은 결과를 낸다", () => {
  const plain = three();
  for (const env of [{ GIT_LITERAL_PATHSPECS: "1" }, { GIT_ICASE_PATHSPECS: "1" }, { GIT_GLOB_PATHSPECS: "1" }, { GIT_NOGLOB_PATHSPECS: "1" }]) {
    const r = three(env);
    for (const name of Object.keys(plain)) {
      assert.doesNotMatch(r[name].out + r[name].err, HIDDEN, `${Object.keys(env)} ${name}`);
      assert.deepEqual(r[name], plain[name], `${Object.keys(env)} ${name}`);
    }
  }
});

const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
function fakeGit(name, body) {
  const bin = path.join(base, `bin-${name}`);
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "git"), `#!/bin/sh\n${body}\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
  return { PATH: `${bin}${path.delimiter}${process.env.PATH}` };
}

test("무시 확인에 실패한 저장소는 resolve·show·candidates에서 빠지고 이유가 나온다", () => {
  const fails = {
    "check-ignore": 'for a in "$@"; do [ "$a" = check-ignore ] && exit 128; done',
    "rev-parse": 'for a in "$@"; do [ "$a" = --is-inside-work-tree ] && exit 128; done',
    signal: 'for a in "$@"; do [ "$a" = check-ignore ] && kill -9 $$; done',
  };
  for (const [name, body] of Object.entries(fails)) {
    for (const [cmd, x] of Object.entries(three(fakeGit(name, body)))) {
      assert.deepEqual(states(x), { "docs-h": "unreachable", "docs-w": "unreachable", "docs-c": "unreachable" }, `${name} ${cmd}`);
      assert.doesNotMatch(x.out + x.err, HIDDEN, `${name} ${cmd}`);
      assert.match(x.out + x.err, /무시 여부를 확인하지 못했다 \((?:git check-ignore failed|not a git work tree).*'문서 없음'이 아니다/, `${name} ${cmd}`);
      if (cmd === "candidates") assert.deepEqual(JSON.parse(x.out).candidates, []);
    }
  }
});

test("한 저장소의 무시 확인이 실패해도 나머지 저장소 결과는 그대로 나온다", () => {
  // 인자는 -C <폴더> check-ignore 순이다. docs-w 의 문서가 든 임시 트리에서만 실패시킨다.
  const r = three(fakeGit("one", 'if [ "$3" = check-ignore ] && [ -e "$2/private/bad.md" ]; then exit 128; fi'));
  for (const [name, x] of Object.entries(r)) {
    assert.deepEqual(states(x), { "docs-h": "drift", "docs-w": "unreachable", "docs-c": "offline" }, name);
    assert.doesNotMatch(x.out + x.err, HIDDEN, name);
  }
  assert.equal(r.resolve.code, 0);
  assert.deepEqual(JSON.parse(r.resolve.out).results.map(d => d.id), ["ADR-0120"]);
  assert.deepEqual(paths(JSON.parse(r.candidates.out)), [":memo.md"]);
});

test("작업 폴더를 읽는 manifest·check는 무시 확인이 실패해도 경고하고 계속한다", () => {
  const work = path.join(base, "warn-work");
  fs.mkdirSync(work);
  git(work, ["init", "-q"]);
  fs.writeFileSync(path.join(work, "ADR-0001-x.md"), adr("ADR-0001", "accepted", "x", "본문"));
  const env = { ...process.env, ...fakeGit("warn", 'for a in "$@"; do [ "$a" = check-ignore ] && exit 128; done') };
  for (const args of [["manifest", work, "--apply"], ["check", work]]) {
    const r = spawnSync(process.execPath, [CLI, "knowledge", ...args], { encoding: "utf8", env });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout + r.stderr, /git check-ignore failed \(exit 128\): \.gitignore filtering skipped/);
  }
});

// 호출한 쪽 git 의 저장소 환경이 임시 트리의 무시 확인에 섞이면 안 된다(훅·별칭에서 실행하는 경우).
const envRoot = path.join(base, "env");
const E = makeRepo(envRoot, "docs-e", {
  ".gitignore": "private/\n",
  "open.md": "# open\n\n고래상어\n",
  "private/note.md": "# 메모\n\n고래상어\n",
});
// 무시된 문서에 id 가 있으면 목록이 달라져 drift 로 빠졌다. 이제 평소처럼 판정한다.
const envIdRoot = path.join(base, "env-id");
const EID = makeRepo(envIdRoot, "docs-e", {
  ".gitignore": "private/\n",
  "open.md": "# open\n\n고래상어\n",
  "private/note.md": "---\nid: PRIV-0001\ntype: adr\nstatus: accepted\n---\n고래상어\n",
});

test("상속된 GIT_* 환경에서도 무시 규칙을 지킨다", () => {
  for (const [at, clone] of [[envRoot, E.clone], [envIdRoot, EID.clone]]) {
    const dir = path.join(clone, ".git");
    const all = { GIT_DIR: dir, GIT_WORK_TREE: clone, GIT_INDEX_FILE: path.join(dir, "index"), GIT_COMMON_DIR: dir, GIT_OBJECT_DIRECTORY: path.join(dir, "objects") };
    for (const env of [{ GIT_DIR: all.GIT_DIR }, { GIT_INDEX_FILE: all.GIT_INDEX_FILE }, { GIT_DIR: all.GIT_DIR, GIT_INDEX_FILE: all.GIT_INDEX_FILE }, all]) {
      const d = json(at, ["--topic", "고래상어"], { env });
      assert.deepEqual([d.coverage["docs-e"].state, paths(d)], ["offline", ["open.md"]], `${Object.keys(env)}: ${d.err}`);
      assert.equal(run(at, ["--topic", "고래상어"], { sub: "resolve", env }).out, run(at, ["--topic", "고래상어"], { sub: "resolve" }).out);
    }
  }
});

test("linked worktree의 git 별칭에서 실행해도 무시 규칙을 지킨다", () => {
  const linked = path.join(base, "linked");
  git(E.clone, ["worktree", "add", "-q", "--detach", linked]);
  const q = v => `'${v}'`;
  const alias = `alias.kc=!${q(process.execPath)} ${q(CLI)} knowledge candidates --topic 고래상어 --offline --root ${q(envRoot)}`;
  const r = spawnSync("git", ["-C", linked, "-c", alias, "kc"], { encoding: "utf8", env: { ...process.env, OHMYAI_KNOWLEDGE_CANDIDATES: "on", OHMYAI_KNOWLEDGE_REPO_CONFIG: configFor(envRoot) } });
  assert.equal(r.status, 0, r.stderr);
  const d = JSON.parse(r.stdout);
  assert.deepEqual([d.coverage["docs-e"].state, paths(d)], ["offline", ["open.md"]], r.stderr);
});

test("internal 표기가 변형돼도 후보와 점수에서 빼고, 명확한 거짓만 남긴다", () => {
  const front = (...l) => ["---", ...l, "---", "돌고래", ""].join("\n");
  const hide = {
    comment: front("internal: true # 주석"),
    bom: `\uFEFF${front("internal: true")}`,
    "bom-crlf": `\uFEFF${front("internal: true").replace(/\n/g, "\r\n")}`,
    quoted: front('internal: "True" # 주석'),
    upper: front("Internal: YES"),
    "key-quoted": front('"internal": true'),
    "key-space": front("internal : true"),
    unknown: front("internal: 확인 필요"),
    "next-line": front("internal:", "  true"),
    flow: front("{title: x, internal: true}"),
    repeated: front("internal: false", "internal: true"),
    unclosed: "---\ninternal: true\n돌고래\n",
    "fence-space": "--- \ninternal: true\n--- \n돌고래\n",
  };
  const keep = {
    false: front("internal: false # 공개"),
    no: front("internal: 'No'"),
    empty: front("internal:", "owner: x"),
    commented: front("# internal: true"),
    body: "# x\n\ninternal: true\n돌고래\n",
  };
  const files = o => Object.fromEntries(Object.entries(o).map(([k, v]) => [`${k}.md`, v]));
  const r = path.join(base, "internal");
  const only = path.join(base, "internal-none");
  const extra = { "b.md": "# b\n\n범고래\n" };
  makeRepo(r, "docs-i", { ...extra, ...files(keep), ...files(hide) });
  makeRepo(only, "docs-i", { ...extra, ...files(keep) });
  const d = json(r, ["--topic", "돌고래 범고래"]);
  assert.deepEqual(paths(d).filter(p => p !== "b.md").sort(), Object.keys(files(keep)).sort());
  assert.deepEqual(d.candidates, json(only, ["--topic", "돌고래 범고래"]).candidates);
});

test("manifest 없음·drift·클론 없음 레포에서는 후보가 없고 나머지는 계속한다", () => {
  const r = path.join(base, "states");
  const word = { "x.md": "# x\n\n고래상어\n" };
  makeRepo(r, "docs-ok", word);
  makeRepo(r, "docs-none", word, { manifest: false });
  makeRepo(r, "docs-drift", word, { after: { "adr/ADR-0001-x.md": adr("ADR-0001", "accepted", "목록 밖", "고래상어") } });
  const gone = makeRepo(r, "docs-gone", word);
  fs.rmSync(gone.clone, { recursive: true });
  const d = json(r, ["--topic", "고래상어"]);
  assert.deepEqual(Object.fromEntries(Object.entries(d.coverage).map(([k, c]) => [k, c.state])), { "docs-ok": "offline", "docs-none": "manifest_missing", "docs-drift": "drift", "docs-gone": "unreachable" });
  assert.deepEqual(d.candidates.map(c => c.repo), ["docs-ok"]);
  assert.match(d.err, /git clone -- /);
});

test("verified: 원격과 대조하면 true, --offline과 stale_clone이면 false", () => {
  const r = path.join(base, "verify");
  const v = makeRepo(r, "docs-v", { "x.md": "# x\n\n고래상어\n" });
  const online = json(r, ["--topic", "고래상어"], { online: true });
  assert.deepEqual([online.coverage["docs-v"].state, online.candidates[0].verified], ["ok", true]);
  assert.equal(json(r, ["--topic", "고래상어"]).candidates[0].verified, false);
  fs.rmSync(v.bare, { recursive: true });
  const stale = json(r, ["--topic", "고래상어"], { online: true });
  assert.deepEqual([stale.coverage["docs-v"].state, stale.candidates[0].verified], ["stale_clone", false]);
});

test("종료 코드: 사용 오류 2, 설정 오류 1, 임시 폴더 없음 3. 오류는 stderr로만 낸다", () => {
  const cases = [
    [2, [], {}, /--topic/],
    [2, ["--topic", "x", "--sort", "relevance"], {}, /--sort/],
    [2, ["--topic", "x", "--nope"], {}, /unknown argument/],
    [2, ["--topic", "x", "--repos", "nope"], {}, /목록에 없는 repo id/],
    [1, ["--topic", "x"], { OHMYAI_KNOWLEDGE_REPO_CONFIG: path.join(base, "no-such.json") }, /error:/],
    [3, ["--topic", "x"], { TMPDIR: path.join(base, "no-such-dir") }, /임시 폴더/],
  ];
  for (const [code, args, env, message] of cases) {
    const r = run(root, args, { env });
    assert.equal(r.code, code, `${args.join(" ")}: ${r.err}`);
    assert.equal(r.out, "");
    assert.match(r.err, message);
  }
});

test("기본 꺼짐: on이 아니면 레포도 설정도 읽지 않고 2로 끝나며 켜는 법을 알리지 않는다", () => {
  for (const value of [undefined, "", "ON", "On", "1", "true", " on"]) {
    // 설정 파일이 없어도 1이 아니라 2다: 읽기 전에 끝난다는 증거다. 인자 오류도 보지 않는다.
    for (const args of [["--topic", "고래상어"], ["--nope"], ["--help"]]) {
      const r = run(root, args, { env: { OHMYAI_KNOWLEDGE_CANDIDATES: value, OHMYAI_KNOWLEDGE_REPO_CONFIG: path.join(base, "no-such.json") } });
      assert.deepEqual([r.code, r.out, r.err], [2, "", "아직 제공하지 않는 명령이다\n"]);
    }
  }
  const help = spawnSync(process.execPath, [CLI, "knowledge", "help"], { encoding: "utf8" });
  assert.doesNotMatch(help.stdout + help.stderr, /candidates/i);
});

test("의존 방향: resolve·core는 candidates를 import하지 않는다", () => {
  for (const f of ["knowledge-resolve.mjs", "knowledge-core.mjs"]) {
    assert.doesNotMatch(fs.readFileSync(path.join(repoRoot, "scripts", "lib", f), "utf8"), /from "\.\/knowledge-candidates/);
  }
});

fs.rmSync(base, { recursive: true, force: true });
if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("knowledge candidates tests passed");
