#!/usr/bin/env node
// RPL-573 2단계 전환 전 기준선: 로컬 CLI `knowledge resolve --format json` 출력의 바이트 골든.
// 스키마 v2 전환(MCP 전용)은 CLI JSON을 바꾸면 안 된다(docs/architecture/knowledge-mcp-tools.md §12.8 Q2).
// 픽스처는 고정 날짜·고정 내용으로 만들어 커밋 SHA와 출력이 실행마다 같다.
// 포함: 올바른 effective_from, 잘못된 날짜(2026-02-30), 시각이 붙은 값, 빈 값, 키 없음, draft, 대체된 문서.
// 임시 경로는 출력에 나오지 않는다. 갱신: KNOWLEDGE_GOLDEN_UPDATE=1 node scripts/test-knowledge-resolve-golden.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(repoRoot, "scripts", "oh-my-ai.mjs");
const GOLDEN_DIR = path.join(repoRoot, "scripts", "fixtures");
const UPDATE = process.env.KNOWLEDGE_GOLDEN_UPDATE === "1";
const FIXED_DATE = "2026-12-22T00:00:00Z";
const IDENT = {
  GIT_AUTHOR_NAME: "golden", GIT_AUTHOR_EMAIL: "golden@example.com",
  GIT_COMMITTER_NAME: "golden", GIT_COMMITTER_EMAIL: "golden@example.com",
  GIT_AUTHOR_DATE: FIXED_DATE, GIT_COMMITTER_DATE: FIXED_DATE,
};

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "knowledge-golden-")));
const tmpDir = path.join(base, "tmp");
fs.mkdirSync(tmpDir);

function git(cwd, args) {
  const r = spawnSync("git", ["-c", "commit.gpgsign=false", "-C", cwd, ...args], { encoding: "utf8", env: { ...process.env, ...IDENT } });
  assert.equal(r.status, 0, `git ${args.join(" ")} failed: ${r.stderr}`);
  return r.stdout.trim();
}

const FILES = {
  "README.md": "# fixture docs\n",
  "adr/ADR-0001-valid.md": "---\nid: ADR-0001\nstatus: accepted\neffective_from: 2026-08-26\n---\n# ADR-0001 retriever 결정\n\n본문\n",
  "adr/ADR-0002-bad-date.md": "---\nid: ADR-0002\nstatus: accepted\neffective_from: 2026-02-30\n---\n# ADR-0002 retriever 잘못된 날짜\n\n본문\n",
  "adr/ADR-0003-time.md": "---\nid: ADR-0003\nstatus: accepted\neffective_from: 2026-12-31T09:00:00+09:00\n---\n# ADR-0003 retriever 시각 포함\n\n본문\n",
  "adr/ADR-0004-old.md": "---\nid: ADR-0004\nstatus: superseded\n---\n# ADR-0004 retriever 이전 결정\n\n본문\n",
  "adr/ADR-0005-new.md": "---\nid: ADR-0005\nstatus: accepted\nsupersedes: [ADR-0004]\neffective_from:\n---\n# ADR-0005 retriever 새 결정\n\n본문\n",
  "spec/SPEC-1.md": "---\nid: SPEC-1\nstatus: draft\n---\n# SPEC-1 retriever 명세\n\n본문\n",
  "spec/SPEC-2.md": "---\nid: SPEC-2\nstatus: accepted\n---\n# SPEC-2 명세\n\n본문\n",
};

function makeRepo() {
  const work = path.join(base, "work");
  const bare = path.join(base, "remote.git");
  const root = path.join(base, "root");
  fs.mkdirSync(work, { recursive: true });
  git(work, ["init", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(FILES)) {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), content);
  }
  const g = spawnSync(process.execPath, [CLI, "knowledge", "manifest", work, "--apply"], { encoding: "utf8", env: { ...process.env, TMPDIR: tmpDir } });
  assert.equal(g.status, 0, `manifest generation failed: ${g.stderr}`);
  git(work, ["add", "-A"]);
  git(work, ["commit", "-q", "-m", "fixture"]);
  spawnSync("git", ["init", "-q", "--bare", "-b", "main", bare], { encoding: "utf8" });
  git(work, ["push", "-q", bare, "main"]);
  // 클론 경로 = <root>/<repo id>. 저장소 id는 아래 config의 fx-docs와 같다.
  fs.mkdirSync(root, { recursive: true });
  const cl = spawnSync("git", ["clone", "-q", bare, path.join(root, "fx-docs")], { encoding: "utf8", env: { ...process.env, ...IDENT } });
  assert.equal(cl.status, 0, `clone failed: ${cl.stderr}`);
  const cfg = path.join(base, "repos.json");
  fs.writeFileSync(cfg, JSON.stringify({ repos: [{ id: "fx-docs", remote: bare, branch: "main" }] }));
  return { root, cfg };
}

function cli(args, { root, cfg }) {
  const r = spawnSync(process.execPath, [CLI, "knowledge", "resolve", "--root", root, ...args], {
    encoding: "utf8",
    env: { ...process.env, TMPDIR: tmpDir, OHMYAI_DOCS_ROOT: "", OHMYAI_KNOWLEDGE_REPO_CONFIG: cfg },
  });
  assert.equal(r.status, 0, `resolve exit ${r.status}: ${r.stderr}`);
  return r.stdout;
}

const CASES = [
  ["default", ["--format", "json"]],
  ["include-draft", ["--format", "json", "--include-draft", "--topic", "retriever"]],
];

let failed = 0;
const fixture = makeRepo();
try {
  for (const [name, args] of CASES) {
    const out = cli(args, fixture);
    const file = path.join(GOLDEN_DIR, `knowledge-resolve-cli.${name}.golden.json`);
    if (UPDATE) {
      fs.writeFileSync(file, out);
      console.log(`updated ${path.relative(repoRoot, file)}`);
      continue;
    }
    try {
      assert.equal(out, fs.readFileSync(file, "utf8"), `CLI JSON ${name} differs from golden`);
      console.log(`PASS CLI JSON golden ${name}`);
    } catch (e) {
      failed += 1;
      console.error(`FAIL CLI JSON golden ${name}: ${e.message}`);
    }
  }
} finally {
  fs.rmSync(base, { recursive: true, force: true });
}
if (failed) process.exit(1);
